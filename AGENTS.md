# AGENTS.md

This file provides guidance to coding agents working in this repository. Claude Code reads it through the `CLAUDE.md` symlink that points here; other agent tools (Codex, Gemini CLI, …) read `AGENTS.md` directly.

## What this is

`@young1lin/dsh-ui-gitworkbench` — an out-of-tree web UI plugin for dsh (DeepSeek Harness): a git-workbench chip in every session header, opening a drawer with the file tree, per-file diff, history, and compare views, plus staging, commit, and fetch/pull/push sync. Ticks in the tree are real `git add` / `git restore --staged` calls. The dsh host itself lives in the sibling checkout `../deepseek-harness` and must never be modified.

`README.md` is the deep handoff document (Chinese). §6 「踩坑实录」 is a catalog of pitfalls confirmed by real debugging — read it before non-trivial work.

## pstack workflow

Start with the repository's [poteto-mode](.agents/skills/poteto-mode/SKILL.md)
when a change spans source files or alters a callable interface, the task
involves an architecture decision or performance, or a bug's cause is unknown.
Apply the [Git Workbench playbook](.agents/playbooks/gitworkbench.md) for
features and bug fixes. Handle small, well-understood edits and read-only
questions directly. Follow the user's choice when they name a workflow.

Use [gitworkbench-prose](.agents/skills/gitworkbench-prose/SKILL.md) for
pstack's writing, pre-commit cleanup, and review preparation. Preserve
comments that explain protocol contracts. Use the performance rules below
to review benchmark evidence.

For local changes, stop after verification. Continue through commit, PR, or
release steps when the task includes that action.

## Commands

```bash
npm run typecheck          # both tsconfigs (host + client), no emit
npm test                   # = npx vitest run, full suite
npx vitest run tests/stage-tree.test.ts   # single file
npx tsdown                 # rebuild ONLY the client bundle
npm run bundle             # full build: host tsc + client tsc + tsdown
```

Live app: dsh web runs at http://127.0.0.1:3080. Client-half changes take effect after `npx tsdown` + browser refresh (the server reads `lib/client.js` from disk per request); host-half changes require restarting dsh web.

## Two halves, two build paths

This split shapes everything else:

| Half | Sources | Build | Why |
| --- | --- | --- | --- |
| Host | `src/index.ts`, `src/worktree.ts`, `src/style-store.ts`, `src/atomic-json.ts`, `src/git-ops.ts`, `src/git-log.ts`, `src/commit-cache.ts` | `tsc` → `lib/index.js` | tsdown/rolldown does NOT transpile stage-3 decorators (`@Remote`); its output is a Node SyntaxError |
| Client | `src/client/**` | `tsdown` → `lib/client.js` | closure-factory bundle required by dsh's ClientModuleSystem; CSS Modules inlined by a vendored lightningcss plugin |

- Host RPCs: `class GitWorkbenchService extends TypertRemoteService` with `@Remote('name')` markers; the Typert gateway discovers them by reflecting the markers — no descriptors, no monorepo edits. Browser calls go through `connection.rpc.call('/api', 'gitWorkbench/<method>', {args})` from the slot registration's `inject` factory in `src/client/index.ts`.
- `@Remote` method params must be bare identifiers with `signal` last (the gateway reads `Function.prototype.toString`), and return values must be JSON-safe — no `undefined` property values, omit the key entirely.
- Host git calls use `ctx.subprocess.spawn` with `stdout: 'pipe'`, accumulating chunks manually — never `ctx.shell` (PTY scrollback silently truncates large output: lost branch headers, lost files).

## Performance first, and no leaks

This is the drawer's first requirement, ahead of features. It reads
repositories that are large, files that are long, and diffs that are dense, and
every one of those has, at some point, frozen it for seconds. The rules below
are what those freezes cost to find.

- **Nothing may be proportional to the file, the diff, or the repository.**
  Work is proportional to the VIEWPORT: the rows on screen, plus a bounded
  overscan. `row-window.ts` decides which rows are in the DOM; `token-cache.ts`
  decides which lines get tokenized. A new pane wires into both — it does not
  invent a third answer, and it does not render "just this once" over
  everything.
- **A cap that turns a feature off is not a fix.** The Files tab used to stop
  colouring past 2,000 lines and print a notice about it; that is a freeze
  traded for a missing feature. Bound the WORK, keep the feature.
- **Never put an O(document) pass on the keystroke path.** The live diff tint
  cost 709ms per keystroke at 4,000 lines. Map what is already computed through
  the change and recompute when the typing stops (`IdleLayer` in
  `CodeEditor.tsx`).
- **Caches are bounded, evicting, and able to report their own size**, so a
  test can prove the bound instead of trusting it — `ChunkedTokens.size()`,
  `LineTokens.size()`, `CommitPayloadCache`. An unbounded cache is a leak with
  a nicer name.
- **Everything acquired is released**: `addEventListener` /
  `removeEventListener`, `setInterval` / `clearInterval`, every observer
  `disconnect()`ed, every timer cleared in the view's `destroy()` or the
  effect's cleanup. `tests/no-leaks.test.ts` counts the pairs per file, so an
  unbalanced one fails the suite.
- **Measure before and after, on real code, and put the numbers in the commit
  message.** Generated fixtures lie: 4,000 identical lines with one change
  opened in 200ms while the reporter's 800-line file took two seconds. The
  live probes under `scripts/` (`verify_perf_profile.py`,
  `verify_paint_window.py`) take a CDP CPU profile and count painted spans, so
  the answer is a function name and a span count, not an impression. A
  "performance fix" with no before/after number is a guess.
- **A fast pane that shows nothing is not fast.** Every perf probe asserts what
  is ON SCREEN as well as what it cost.

## Testing pattern

Pure rules live in React/CSS-free modules so vitest can load them — `src/client/stage-tree.ts`, `diff-model.ts`, `worktree-view.ts`, `commit-graph.ts`, `op-feedback.ts`, `themes.ts`, `highlight.ts` (client); `worktree.ts`, `style-store.ts`, `atomic-json.ts`, `commit-cache.ts`, `git-ops.ts`, `git-log.ts` (host). React state orchestration stays in `GitWorkbenchPanel.tsx` (~2000 lines); rendered features live in `ChangesFileTree.tsx`, `CommitHistory.tsx`, `DiffViews.tsx`, and `WorkbenchControls.tsx`, all sharing the root panel CSS Module contract. New behavior = pure helper + unit tests first, component wiring after.

`scripts/` holds the live probes — `probe_worktree.py` (host RPCs), `verify_worktree_ui.py` (6-step Playwright UI probe), `llm_smoke.py` (real-LLM smoke). They are local-only and git-ignored: they embed machine-local paths and need a running dsh instance.

## Conventions that bite

- **Line endings are LF.** A naive Python text write on Windows rewrites the whole file as CRLF — a thousand-line diff. From Python, open binary and normalize (`data.replace(b'\r\n', b'\n')`).
- **Playwright against the live app:** navigate with `wait_until='domcontentloaded'` and explicit waits — NEVER `networkidle` (the page holds a live WebSocket; it never fires). CSS-module classes are hashed (`P-XXXX_local`) — select with `[class*="localName"]`. Fresh headless contexts default to the **English** dictionary; match both zh and en spellings of any UI string.
- **A tick IS a git call.** Never drive ticks against a worktree someone is looking at. Use the scratch worktree `../gitworkbench-fixture/.agents/worktrees/fixture-01` (6 changed, 0 staged at rest; select-all then deselect-all returns it to 0). The drawer's source pin is per-browser, so a headless client can switch sources without moving the operator's view.
- **Source-scanning tests have twice been fooled by prose in comments.** Strip comments before scanning, and mutation-test any such guard (change the guarded code, confirm the test goes red).
- **UI copy is bilingual** (`src/client/locales.ts`, zh + en — add both keys); code comments and commit messages are English.
- **Commits:** conventional prefix, lowercase subject, a body explaining *why*, ending with a `Co-Authored-By:` trailer per model that worked on the change, ranked by token usage — credit the model(s) that actually wrote it, never a fixed name (history shows the spellings: `Claude Opus 5 (1M context) <noreply@anthropic.com>`, `GLM-5.3 <noreply@zhipuai.cn>`, `Grok-4.6 <noreply@x.ai>`). Remote is `origin` = github.com/young1lin/dsh-ui-gitworkbench; publishing is tag-driven — push `vX.Y.Z` and `.github/workflows/publish.yml` publishes to npm via Trusted Publishing (no local npm login; the workflow re-runs typecheck/tests/build itself).
- **Other agents may have uncommitted work in this tree** (e.g. `scripts/verify_worktree_ui.py`). Check `git status` first and commit with `git commit --only <paths>` — never sweep the tree, and don't touch files that aren't yours.
- `.npmrc` must keep `auto-install-peers=false` (dev-time weight control: the harness peers resolve from the web profile / linked checkout; letting pnpm auto-install the whole `@deepseek-ai/*` tree locally adds nothing). The peers are declared **optional** on purpose: every one of them is in `tsdown.config.ts`'s `CLIENT_EXTERNALS`, so the dsh shell shares them into its frozen module table at runtime and they are never meant to land in a consumer's tree — a dsh profile holds only the plugin, with `@deepseek-ai/*` one directory up. Keep the RANGES current anyway; they are what still checks compatibility when the peer is present. Do not trust the `latest` dist-tag of any `@deepseek-ai/*` package: it still points at the unusable `0.0.1-rc.1` line (README 6.14). `@deepseek-ai/*` imports in client code must be `import type` only — the bundle purity gate rejects value imports.

<!-- business-logic-skill: explore-first (managed by install_hooks.py) -->

## Explore via the business-logic knowledge base first

When asked to understand business logic, locate a feature, explain how
something works, or find the code for a given concept, **consult the
living knowledge base at `.claude/skills/business-logic/` before re-deriving the design from
source or grepping blindly.** It has one `overview.md` per business
domain, plus flow docs, call-relation graphs, DB schemas and pitfall
notes, kept in sync with the code by auto-sync git hooks -- usually
faster and more accurate than re-reading the source.

Start by listing `.claude/skills/business-logic/` to see the domain directories, then read the
relevant domain's `overview.md` and drill into its docs as needed.
Fall back to reading source only when a doc is missing or stale, and
backfill what you learned so the next exploration is current.

<!-- /business-logic-skill -->
