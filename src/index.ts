/**
 * Host half of @young1lin/dsh-ui-gitworkbench.
 *
 * A TypertRemoteService exposed at endpoints `gitWorkbench/stats` and
 * `gitWorkbench/fileDiff`. The Typert gateway discovers methods by source-marker
 * reflection (the @Remote decorator) — no generated descriptor, no monorepo
 * edit. The browser reaches them through the generic connection RPC channel.
 *
 * `stats` computes the working-tree change picture (vs HEAD) by spawning git
 * through the subprocess capability with PIPED stdio. Pipe capture is used
 * deliberately instead of `ctx.shell`: the shell executor can run commands
 * through a PTY whose scrollback drops the head of large outputs, which loses
 * the first files of a big `git diff`. Pipes deliver every byte.
 *
 * Untracked files are enumerated per-file (`--untracked-files=all`) and their
 * diff segments are synthesized host-side from a direct file read —
 * `git diff --no-index /dev/null <f>` is NOT used because on Windows git
 * resolves `/dev/null` as a repo-relative path ("Could not access ...nul").
 * Synthesis is also cheaper: one fs read per file, no spawn.
 *
 * `fileDiff` returns one file's diff on demand (tracked: `git diff HEAD --`;
 * untracked: synthesized), so the payload cap on `stats` never hides content.
 *
 * `commitStats` and the commit branch of `fileDiff` read immutable objects, so
 * both answer from a bounded per-process cache and both spawn their git reads
 * concurrently. `stats` shares the latest working-tree snapshot while its
 * watcher version is current.
 *
 * Worktree emulation rides on the same service: `worktreeEnter` creates (or
 * reuses) `<repoRoot>/.agents/worktrees/<name>` as a real git worktree on
 * branch `wt/<name>` and binds the session to it in
 * `~/.dsh/gitworkbench-worktree-bindings.json`; `worktreeExit` unbinds (optionally
 * removing a clean worktree); `sessionWorktree`/`worktreeStatus` report the
 * binding. The session cwd itself is immutable in dsh, so the enter result
 * carries a hint telling the model how to address the worktree relatively.
 *
 * The same three operations are also registered as agent tools
 * (`worktree_enter`/`worktree_exit`/`worktree_status`) via `ctx.tools`, so the
 * model can drive them directly; each tool takes its sessionId/cwd from the
 * calling agent's session rather than model-supplied arguments.
 *
 * @module @young1lin/dsh-ui-gitworkbench
 */
import { randomBytes } from 'node:crypto'
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import type { Readable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolRunContext, type ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
// Type edge only: pulls the `subprocess` service augmentation onto cordis
// `Context` (the service itself is provided by the host at runtime).
import type {} from '@deepseek-ai/dsh-subprocess'
// Type edge only: `systemPrompt` is augmented onto cordis `Context` by this
// package and nowhere else — without the edge the member is invisible to tsc.
import type {} from '@deepseek-ai/dsh-system-prompt'
// Type edge only: dsh-agent merges `agent` onto the prompt assembly context
// at runtime and declares the matching augmentation; the assemble callback
// below reads it, so the edge must be in the program for tsc to see the field.
import type {} from '@deepseek-ai/dsh-agent'
import { runApplyBlocks, sha1Hex, type ApplyBlocksIo } from './apply-blocks.js'

/** Structural twin of @deepseek-ai/dsh-util-values' JsonValue (not re-exported by dsh-tools). */
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }
import { saveJsonAtomic } from './atomic-json.js'
import { rawBlobSha, readObjectFormat, runWriteChecked, type ObjectFormat, type WriteCheckedIo, type WriteResult } from './write-checked.js'
import { CommitPayloadCache, cacheKey } from './commit-cache.js'
import {
  NETWORK_GRACE_MS, NON_INTERACTIVE_ENV, capBranches, capStderr, classifyFailure,
  commitArgv, countBufferLines, decodesAsUtf8, fetchArgv, isBinaryPrefix, isNoMergeBaseError,
  isSafeFsRelativePath, isSafePathArg, parseNameStatus, parseNumstat, parseStatus, parseTracking,
  pullArgv, pushArgv, pushRemote, remoteOnlyBranches, stageArgv, stageStateOf, switchArgv, syncStatusOf, unstageArgv,
  type GitFile, type GitFileStatus, type MutableGitFile,
  type OpFailure, type PullMode, type Tracking,
} from './git-ops.js'
import {
  isSafeRelativePath, planFromStatus,
  type DiscardEffect, type DiscardPlan,
} from './discard-ops.js'
import { previewFolderDiscard, runFolderDiscard, type FolderDiscardAnswer } from './discard-folder.js'
import { shapeDirChildren, type DirChild } from './dir-listing.js'
import { parseBlame, parseLocatedBlame, revisionBlameArgs, type BlameLine, type LocatedBlameLine, type RevisionBlameRequest } from './blame.js'
import { exitCodeOf } from './exit-code.js'
import { runtimeDeadline, type TimerIo } from './git-deadline.js'
import { removePathInside } from './fs-remove.js'
import { resolveInside } from './path-lock.js'
import { freezeComparison, resolveFileReference } from './file-reference.js'
import { locateNativeFile, type NativeFileLocation } from './native-file.js'
import type { FileReference, ReferenceRange, ReferenceRequest } from './reference-contract.js'
import { BINARY_SNIFF_BYTES, UntrackedMeasures, type UntrackedIo, type UntrackedMeasure } from './untracked.js'
import { isMainWorktree, resolveRepoRoot, rootedDir } from './repo-root.js'
import { canonicalDirectory, repositoryLocation, RepositoryWatchHub, type RepositoryVersion } from './repository-watch.js'
import type { WorktreeFrame } from './workbench-change.js'
import { WorkbenchReadBudget, WorkbenchReads, type WorkbenchReadValue } from './workbench-reads.js'
import { diffTooLarge, targetTooLarge, SIDE_BYTE_CAP, SIDE_LINE_CAP } from './side-guard.js'
import { IMAGE_BYTE_CAP, sniffImage } from './image-sniff.js'
import { LOG_FORMAT, parseLog, type GitCommit } from './git-log.js'
import { DIFF_CONTEXT_ARG, SUBMODULE_SHORT_ARG } from './diff-context.js'
import { readModuleEntry, readSubmodule } from './submodule.js'
import type { ModuleEntry, SubmoduleRequest, SubmoduleResult } from './submodule-contract.js'
import { emptyLogFilter, logFilterArgs, type LogFilter } from './log-filter.js'
import { parseShortlog, type AuthorEntry } from './shortlog.js'
import {
  isBlankEntry, loadStyle, sanitizeEntry, stylePath,
  type StyleEntry, type StyleFile,
} from './style-store.js'
import {
  bindingNotice, bindingsPath, findRegisteredWorktree, isRefName, lineageEdgeOf, loadBindings, mainWorktreePath, parseWorktreeList, resolveEffectiveBinding, resolveEnterBranch, sanitizeName, saveBindings, worktreeDir, worktreeRel,
  type BindingsFile, type WorktreeBinding, type WorktreeEntry, type WorktreeOpResult,
} from './worktree.js'

export type { WorktreeBinding, WorktreeOpResult }
export type { GitFile, GitFileStatus }
export type { DiscardEffect }
export type { StyleEntry }
export type { WriteResult }

/** Cap the bundled unified diff so a huge change cannot blow the RPC response. */
/** How long a git run may take before it is aborted at all. Generous on
 *  purpose: an ordinary read is sub-second, a cold-cache status on a huge
 *  repository is seconds — the bound exists for the WEDGED run (a lock, a
 *  stalled disk), which had none at all. Network operations opt out: they
 *  wait on a remote, not on the disk. */
const GIT_RUNTIME_MS = 60_000
/** The host's own clock, injected so git-deadline's rules stay testable. */
const hostTimer: TimerIo = {
  setTimer: (ms, fire) => {
    const id = setTimeout(fire, ms)
    return () => { clearTimeout(id) }
  },
}
/** Untracked files larger than this are listed + counted but never diffed. */
const UNTRACKED_FILE_BYTE_CAP = 1_000_000

/** Context radius that makes `git diff` emit ONE hunk covering the whole file —
 *  the artifact the side-by-side view aligns its two columns on. */
const FULL_CONTEXT = 1_000_000
/** Untracked files measured at once. Enough to keep the disk busy, few enough
 *  that a repository with thousands of them cannot exhaust the file table. */
const UNTRACKED_READ_CONCURRENCY = 16
/** How many recent commits ride along in `stats` — the history tab's first page. */
const HISTORY_COMMITS = 20
/** How many further commits one `commits` page loads. */
const HISTORY_PAGE = 30
/** Upper bound on a caller-supplied page size. */
const HISTORY_PAGE_MAX = 200
/** Author roster cap: the busiest 500 — enough for any real project's people,
 *  and a list a popup can scroll without choking. */
const SHORTLOG_CAP = 500
/** Path list cap for the picker: a monorepo can outrun any popup; past this
 *  the tree is cut and the truncation reported, never silent. */
const TREE_PATH_CAP = 50_000
/** Cap on the ignored entry listing `repoTree` rides along. The listing is
 *  proportional to the .gitignore's coverage, not the repository (git
 *  collapses every fully-ignored directory to one line), so real repos sit in
 *  the tens; this is a reported fuse for a pathological ignore setup. */
const IGNORED_PATH_CAP = 5_000
/**
 * Maximum results sent per group. Search filters the repository's refs before
 * applying the same cap as the recent-branch list.
 */
const BRANCH_LIST_CAP = 500
/** Commit change sets held per host process before the least recently used is dropped. */
const COMMIT_CACHE_CAPACITY = 32
/** Per-file commit diffs held per host process — far more numerous, and far smaller, than a whole change set. */
const COMMIT_DIFF_CACHE_CAPACITY = 128
/** Abbreviated or full object name — rejects anything that could read as a git option. */
const COMMIT_HASH = /^[0-9a-fA-F]{4,40}$/

export type { GitCommit } from './git-log.js'

/**
 * The slice of dsh's `agent/session-start` payload this plugin reads: just the
 * session identity and its parent edge. Declared structurally (not imported
 * from `@deepseek-ai/dsh-agent`, which is not a peer of this plugin) so the
 * shape this code depends on is pinned here regardless of host-side changes.
 */
interface SessionStartEvent {
  readonly agent: {
    readonly session: {
      readonly id: string
      readonly header: { readonly parentSession?: string }
    }
  }
}

export interface WorkbenchStats {
  readonly referenceRange?: ReferenceRange
  readonly worktreePath: string
  /** Resolved root for repository-relative paths in every successful view.
   *  Optional for error payloads and older host halves. */
  readonly repoRoot?: string
  readonly branch: string
  readonly ahead: number
  readonly behind: number
  readonly detached: boolean
  readonly addedLines: number
  readonly deletedLines: number
  readonly addedFiles: number
  readonly deletedFiles: number
  readonly modifiedFiles: number
  readonly files: readonly GitFile[]
  /** Combined diff text: `git diff HEAD` plus synthesized untracked segments, capped. */
  readonly diff: string
  /**
   * Commits this view is about: the single commit for `commitStats`, the range's
   * commits for `compareRefs`. Empty for `stats` — the working tree is not a
   * log, and the history list loads its own pages through `commits` so it can
   * follow a ref of its own.
   */
  readonly commits: readonly GitCommit[]
  readonly error?: string
}

interface RepositoryBranches {
  worktrees: WorktreeEntry[]
  branches: string[]
  branchesTruncated: boolean
  remoteBranches: string[]
  remoteBranchesTruncated: boolean
  mainWorktreePath: string | null
  complete: boolean
}

interface GitResult {
  readonly stdout: string
  readonly exitCode: number
  /** Bounded stderr with both ends kept (see `capStderr`), or the spawn exception message — for error reporting. */
  readonly stderr: string
}

/**
 * `fileSides`: one layer of one file, as the side-by-side diff pane reads it.
 *
 * `diff` is the layer's full-context unified diff (index→worktree for
 * `unstaged`, HEAD→index for `staged`) — one hunk covering the whole file,
 * which is simultaneously the pane's row alignment and, through `patch-model`,
 * the patch the block actions emit. `diffSha` is sha1 of exactly the string in
 * `diff`; the block mutations echo it back to prove the file has not changed
 * since the pane rendered it.
 */
export interface FileSides {
  /** Unified diff at full context; '' when the layer has no change. */
  readonly diff: string
  /** sha1 of `diff`, echoed back by mutations to prove the same snapshot. */
  readonly diffSha: string
  /** Whole right-hand text, the editor's initial buffer. */
  readonly targetText: string
  /** Blob or submodule commit sha of the right-hand side, '' when missing. */
  readonly targetSha: string
  /** A gitlink represents a commit, never an editable text file. */
  readonly submodule?: true
  readonly binary: boolean
  /** True when the file is past the size guard; the client shows the old view. */
  readonly tooLarge: boolean
  /** True when the working-tree file is NOT valid UTF-8 — GBK, Shift JIS,
   *  Latin-1. `targetText` is then a lossy decode of it, so the pane shows the
   *  diff but withholds the editor: saving that text back would replace every
   *  non-ASCII byte in the file. `writeChecked` refuses such a save anyway. */
  readonly lossyEncoding: boolean
}

/**
 * `fileImage`: one working-tree file's bytes, when the bytes really are an
 * image a browser can draw.
 *
 * Every field is present in both outcomes rather than optional, because the
 * gateway's payloads must be JSON-safe and an absent key and a `undefined` one
 * are not the same thing over the wire. `reason` is '' exactly when `ok`.
 */
export interface FileImage {
  /** Whether `base64` holds a verified image. */
  readonly ok: boolean
  /** MIME type to label the blob with; '' when declined. */
  readonly mime: string
  /** Short label for the caption — 'PNG', 'WebP', 'SVG'; '' when declined. */
  readonly kind: string
  /** The whole file, base64. '' when declined. */
  readonly base64: string
  /** The file's size in bytes, reported either way: when the view declines,
   *  the size is usually the reason and always worth showing. */
  readonly bytes: number
  /** Why not: 'notImage', 'tooLarge', 'missing'. '' when ok. */
  readonly reason: string
}

/** A `fileImage` answer that carries no picture, only why. */
function declined(reason: string, bytes: number): FileImage {
  return { ok: false, mime: '', kind: '', base64: '', bytes, reason }
}

/** What every write operation reports back. */
export interface GitOpResult {
  readonly ok: boolean
  /** Present only on failure; `unknown` still carries `error` for the user to read. */
  readonly failure?: OpFailure
  /** git's own message on failure, trimmed to the tail. */
  readonly error?: string
  /** git's own message on success — `push` in particular says where it went. */
  readonly output?: string
}

/**
 * Narrow whatever the client sent to a list of path strings.
 *
 * This crosses the RPC boundary, so it is untyped on arrival; a non-array or a
 * list with a number in it must become an empty list and be refused by the argv
 * builder, not reach git as `[object Object]`.
 */
function asPathList(paths: unknown): string[] {
  if (!Array.isArray(paths)) return []
  return paths.filter((path): path is string => typeof path === 'string')
}

/** Binding-file IO handle (injected dependencies, so tests can substitute readers/writers). */
interface BindingsFileIo {
  readonly path: string
  load(): Promise<BindingsFile>
  save(file: BindingsFile): Promise<void>
}

/** Style-file IO handle, on the same terms as {@link BindingsFileIo}. */
interface StyleFileIo {
  readonly path: string
  load(): Promise<StyleFile>
  save(file: StyleFile): Promise<void>
}

/** A TypertRemoteService registers itself under `ctx.gitWorkbench` and is found by the gateway. */
export class GitWorkbenchService extends TypertRemoteService {
  static inject = ['subprocess', 'tools']

  /** Whole commit change sets, keyed by worktree + hash. */
  private readonly commitStatsCache = new CommitPayloadCache<WorkbenchStats>(COMMIT_CACHE_CAPACITY)
  /** Single-file commit diffs, keyed by worktree + hash + path. */
  private readonly commitDiffCache = new CommitPayloadCache<string>(COMMIT_DIFF_CACHE_CAPACITY)
  private readonly changes = new RepositoryWatchHub(bindingsPath(homedir()))
  private readonly readBudget = new WorkbenchReadBudget(2)
  private readonly statusReads = new WorkbenchReads<WorkbenchStats, RepositoryVersion>(
    this.readBudget, value => value.error === undefined, 1_000, 6, value => value.files.length, 65_536,
  )
  private readonly branchReads = new WorkbenchReads<RepositoryBranches, RepositoryVersion>(this.readBudget, value => value.complete)
  private readonly syncReads = new WorkbenchReads<Tracking & { hasRemote: boolean }, RepositoryVersion>(this.readBudget, () => true)
  private readonly sideReads = new WorkbenchReads<FileSides, RepositoryVersion>(this.readBudget, () => false)
  private readonly rootReads = new WorkbenchReads<string, never>(new WorkbenchReadBudget(4), () => false)
  private readonly diffReads = new WorkbenchReads<{ readonly diff: string }, RepositoryVersion>(this.readBudget, () => false)

  /**
   * Bindings mirrored in memory, keyed by session id. The prompt-context
   * provider is synchronous and cannot read the bindings file, so every
   * mutation updates this inside the same critical section that writes it.
   */
  private readonly bindingMirror = new Map<string, WorktreeBinding>()

  /**
   * Session id → parent session id, as `agent/session-start` delivered it. A
   * subagent header names its parent, and that edge is all the lineage walk
   * needs: a child session without a binding of its own works under its
   * nearest bound ancestor (see {@link resolveEffectiveBinding}). The map is
   * never pruned — it holds one short string per session this process has
   * seen, and a stale edge can only make a lookup walk further, never lie.
   */
  private readonly parentOf = new Map<string, string>()

  constructor(ctx: Context) {
    super(ctx, 'gitWorkbench')
    ctx.effect(() => () => {
      this.changes.dispose()
      this.statusReads.dispose()
      this.branchReads.dispose()
      this.syncReads.dispose()
      this.sideReads.dispose()
      this.rootReads.dispose()
      this.diffReads.dispose()
    })
    this.registerWorktreeTools(ctx)
    this.registerWorktreePrompt(ctx)
    // Fires for every session the process publishes — fresh subagents and
    // sessions whose loop resumes from disk. An IDLE session's edge is absent
    // until its loop (re)starts, so a lookup can simply find no ancestor right
    // after a host restart — the pre-feature behavior, fail-soft. `events.on`
    // (not the typed `ctx.on` overload) because the event is declared by
    // @deepseek-ai/dsh-agent, which this plugin does not depend on; the
    // listener lives on this ctx's fiber.
    ctx.events.on('agent/session-start', (payload: SessionStartEvent) => {
      const session = payload.agent?.session
      const parent = lineageEdgeOf(session?.header)
      if (session !== undefined && parent !== undefined) this.parentOf.set(session.id, parent)
    })
    // Hydrate the mirror through the same queue as the mutations, so a binding
    // written before hydration finishes is not overwritten by the stale read.
    // A failed read leaves the mirror empty: sessions then get no standing
    // notice, while the tools keep working straight off the file.
    void this.withBindings(async (io) => {
      const file = await io.load()
      for (const [id, binding] of Object.entries(file.bindings)) this.bindingMirror.set(id, binding)
    }).catch(() => {})
  }

  /**
   * Contribute the session's worktree binding to every model request.
   *
   * The binding is a CONVENTION, not an enforced boundary: `session.header.cwd`
   * is immutable, so the filesystem and shell tools keep resolving against the
   * directory the session opened whatever this session is bound to. A one-shot
   * hint in the `worktree_enter` result decays — compaction can prune it, and
   * the `cwd` prompt variable goes on naming that directory every turn. A
   * standing context is what keeps the convention in front of the model.
   *
   * Registered as dynamic CONTEXT rather than a stable section: the value is
   * per-session and mutable, so it belongs in the per-request runtime snapshot
   * instead of the cached prompt prefix. Mounted through `ctx.inject` so an
   * assembly without a systemPrompt registry simply skips it.
   */
  private registerWorktreePrompt(ctx: Context): void {
    ctx.inject(['systemPrompt'], (scope: Context) => {
      scope.systemPrompt.context({
        name: 'worktree:binding',
        order: 115,
        text: (context) => {
          const session = context.agent?.session
          if (session === undefined) return ''
          // First hop straight off the live header: the prompt must not depend
          // on the session-start event having been seen (a plugin reload
          // mid-session repopulates the map only through later events).
          const parent = lineageEdgeOf(session.header)
          if (parent !== undefined && !this.parentOf.has(session.id)) {
            this.parentOf.set(session.id, parent)
          }
          const effective = resolveEffectiveBinding(session.id, this.parentOf, id => this.bindingMirror.get(id))
          if (effective === undefined) return ''
          // The prefix is relative to THIS session's cwd, which may be a
          // subdirectory of the repository the worktree hangs off.
          const { binding } = effective
          return bindingNotice(binding.name, binding.branch, effective.inherited, worktreeRel(session.header?.cwd ?? binding.repoRoot, binding.worktreePath))
        },
      })
    })
  }

  /**
   * Expose the worktree RPCs to the model as three agent tools. All of them
   * derive sessionId/cwd from the calling agent's session (`exec.agent.session`)
   * — the tools are session-scoped, so a call without a session is refused.
   *
   * Output schemas follow dsh-tools' enforced JSON-Schema subset: single type
   * strings only (a `['object', 'null']` array is rejected — hence the `oneOf`
   * for `binding`), and every object node declares `additionalProperties`
   * explicitly. The status schema keeps `ok`/`error` optional-but-declared so
   * its no-session early return still validates.
   */
  private registerWorktreeTools(ctx: Context): void {
    const output = <const S extends ValueSchemaSpec>(schema: S) => ({
      schema,
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
    })
    const OP_SCHEMA = {
      type: 'object', additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true },
        worktreePath: { type: 'string' },
        branch: { type: 'string' },
        hint: { type: 'string' },
        error: { type: 'string' },
      },
    } as const
    // Every key `worktreeStatus` returns is declared here: the schema is
    // `additionalProperties: false` and dsh validates the tool's output
    // against it, so an undeclared key is INVALID_TOOL_OUTPUT on every call,
    // not an extra field (`worktree-status-schema.test.ts` pins the two lists
    // equal). Nullable strings spell `oneOf` for the same subset reason as
    // `binding`.
    const STATUS_SCHEMA = {
      type: 'object', additionalProperties: false,
      properties: {
        ok: { type: 'boolean' },
        error: { type: 'string' },
        binding: { oneOf: [{ type: 'null' }, { type: 'object', additionalProperties: true }] },
        bindingInherited: { type: 'boolean' },
        bindingMissing: { type: 'boolean' },
        worktrees: { type: 'array', items: { type: 'object', additionalProperties: true } },
        branches: { type: 'array', items: { type: 'string' } },
        branchesTruncated: { type: 'boolean' },
        remoteBranches: { type: 'array', items: { type: 'string' } },
        remoteBranchesTruncated: { type: 'boolean' },
        mainWorktreePath: { oneOf: [{ type: 'null' }, { type: 'string' }] },
        repoRoot: { oneOf: [{ type: 'null' }, { type: 'string' }] },
      },
    } as const

    ctx.tools.register(defineTool({
      name: 'worktree_enter',
      description: 'Enter (create or reuse) an isolated git worktree at <repository root>/.agents/worktrees/<name> — the directory is '
        + 'always derived from the name (there is no dir parameter), the branch defaults to the name '
        + '(or pass branch to choose one — unlike the name it may contain slashes, e.g. feature/foo), '
        + 'and the session is bound to it. After entering, address the worktree relatively from the session cwd '
        + 'using the prefix spelled in the returned hint (".agents/worktrees/<name>" from the repository root, '
        + '"../.agents/worktrees/<name>" from a subdirectory): for shell commands pass it as workdir (per-call workdir '
        + 'is supported and resolved against the session cwd); for file tools prefix every path with it. '
        + 'Call with no name to auto-generate one. Use worktree_exit to leave.',
      parameters: {
        name: { type: 'string', description: 'Optional worktree name: letters, digits, . _ - + (must start alphanumeric, max 64 chars; ".." and a trailing dot are refused). The name doubles as the default branch — pass branch to split them (no prefix is added either way). If the target directory already holds a registered worktree (e.g. one made by another tool), it is reused as-is with its own branch. Auto-generated when omitted or illegal.' },
        branch: { type: 'string', description: 'Optional branch for a NEW worktree; defaults to the name. Unlike the name it may contain slashes (feature/foo) — the one spelling a directory name cannot express. Validated and REFUSED when illegal (never auto-generated); set aside — the worktree keeps its own branch, the hint says so — when the target directory already holds a registered worktree.' },
      },
      output: output(OP_SCHEMA),
      execute: async (args: { name?: string; branch?: string }, exec: ToolRunContext) => {
        const session = exec.agent?.session
        if (session === undefined) return { ok: false, error: 'worktree tools require a calling session' }
        return this.worktreeEnter(session.id, session.header.cwd ?? '', args?.name, args?.branch, exec.signal)
      },
      presentCall: () => ({ card: 'generic', title: 'Enter worktree', kind: 'other' }),
    }))

    ctx.tools.register(defineTool({
      name: 'worktree_exit',
      description: 'Leave the session\'s bound worktree. Keeps the worktree directory on disk by default; '
        + 'pass remove: true to also delete it (refused while it has uncommitted changes).',
      parameters: {
        remove: { type: 'boolean', description: 'Also run git worktree remove (default false).' },
      },
      output: output(OP_SCHEMA),
      execute: async (args: { remove?: boolean }, exec: ToolRunContext) => {
        const session = exec.agent?.session
        if (session === undefined) return { ok: false, error: 'worktree tools require a calling session' }
        return this.worktreeExit(session.id, args?.remove, exec.signal)
      },
      presentCall: () => ({ card: 'generic', title: 'Exit worktree', kind: 'other' }),
    }))

    ctx.tools.register(defineTool({
      name: 'worktree_status',
      description: 'Show this session\'s worktree (its own, or the one its parent session entered — bindingInherited says which) '
        + 'and the repository\'s existing worktrees with branches.',
      parameters: {},
      output: output(STATUS_SCHEMA),
      execute: async (_args: Record<string, never>, exec: ToolRunContext) => {
        const session = exec.agent?.session
        if (session === undefined) return { ok: false, error: 'worktree tools require a calling session' }
        const result = await this.worktreeStatus(session.id, session.header.cwd ?? '', false, exec.signal)
        // STATUS_SCHEMA spells the two structured faces as loose object nodes
        // (additionalProperties: true) for forward compatibility; the typed
        // interfaces are plain JSON at runtime, so widening them here is
        // representation-only (the runtime wrapper casts to JsonValue anyway).
        return {
          ...result,
          binding: result.binding as Record<string, JsonValue> | null,
          worktrees: result.worktrees as unknown as Record<string, JsonValue>[],
        }
      },
      presentCall: () => ({ card: 'generic', title: 'Worktree status', kind: 'read' }),
    }))
  }

  @Remote({ mode: 'stream' })
  async *followChanges(worktreePath: string, signal: AbortSignal): AsyncGenerator<WorktreeFrame> {
    if (typeof worktreePath !== 'string' || worktreePath.length === 0) return
    const locate = async (cwd: string, lifetime: AbortSignal): Promise<string> => {
      const result = await this.git(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'], lifetime)
      return result.exitCode === 0 ? result.stdout : ''
    }
    while (!signal.aborted) {
      const location = await repositoryLocation(worktreePath, locate, signal)
      let relocated = false
      for await (const frame of this.changes.follow(location, signal)) {
        if (frame.type === 'relocate') relocated = true
        else yield frame
      }
      if (!relocated) return
    }
  }

  /** Working-tree snapshot, shared across tabs observing this canonical worktree. */
  @Remote('stats')
  async stats(worktreePath: string | undefined, fresh: boolean | undefined, signal: AbortSignal): Promise<WorkbenchStats> {
    const cwd = this.cwdOf(worktreePath)
    const root = await this.rootedDirOf(cwd, signal)
    const snapshot = await this.statusReads.get(root, () => this.changes.version(root), fresh !== false, signal,
      async (lifetime, version, previous) =>
        await this.refreshChangedFiles(root, version, previous, lifetime) ?? this.readWorktreeStats(root, lifetime))
    return { ...snapshot, worktreePath: cwd }
  }

  private async refreshChangedFiles(
    root: string, version: RepositoryVersion | undefined,
    previous: WorkbenchReadValue<WorkbenchStats, RepositoryVersion> | undefined, signal: AbortSignal,
  ): Promise<WorkbenchStats | undefined> {
    if (version === undefined || previous === undefined || version.epoch !== previous.version.epoch
      || version.number !== previous.version.number + 1 || version.change.paths === null) return
    const { paths } = version.change
    if (version.change.metadata) {
      if (paths.length !== 0) return
      const { tracking, localBranch } = await this.readTracking(root, signal)
      if (!localBranch || tracking.branch !== previous.value.branch) return
      return { ...previous.value, ahead: tracking.ahead, behind: tracking.behind }
    }
    const oldFiles = previous.value.files
    const wanted = new Set(paths)
    const existing = oldFiles.filter(file => wanted.has(file.path))
    // Pathspecs cannot infer a rename, directory replacement, submodule change
    // or a new file from a prior snapshot. Keep the narrow read to known files.
    if (existing.length !== paths.length || existing.some(file => file.status !== 'modified' && file.status !== 'untracked')) return
    const ordinary = await Promise.all(paths.map(async path => {
      try { return (await lstat(resolveInside(root, path))).isFile() } catch { return false }
    }))
    if (ordinary.some(file => !file)) return
    const [status, numstat] = await Promise.all([
      this.git(root, ['--no-optional-locks', '--literal-pathspecs', 'status', '--porcelain=v1', '--untracked-files=all', '--', ...paths], signal),
      this.git(root, ['--literal-pathspecs', 'diff', 'HEAD', '--numstat', '--', ...paths], signal),
    ])
    if (status.exitCode !== 0 || numstat.exitCode !== 0) return
    const files = parseStatus(status.stdout, parseNumstat(numstat.stdout))
    if (files.some(file => !wanted.has(file.path) || (file.status !== 'modified' && file.status !== 'untracked'))) return
    await this.fillUntracked(root, files, signal, wanted)
    const byPath = new Map(files.map(file => [file.path, file]))
    const updated = oldFiles.flatMap(file => wanted.has(file.path) ? byPath.get(file.path) ?? [] : file)
    return { ...previous.value, ...worktreeTotals(updated), files: updated }
  }

  private async readWorktreeStats(root: string, signal: AbortSignal): Promise<WorkbenchStats> {
    const [statusInfo, numstat] = await Promise.all([
      this.git(root, ['--no-optional-locks', 'status', '--porcelain=v1', '--branch', '--untracked-files=all'], signal),
      this.git(root, ['diff', 'HEAD', '--numstat'], signal),
    ])
    if (statusInfo.exitCode !== 0) {
      const detail = statusInfo.stderr.length > 0 ? `: ${statusInfo.stderr}` : ''
      return { ...emptyStats(root), error: `git status failed (exit ${statusInfo.exitCode})${detail}` }
    }
    if (numstat.exitCode !== 0 && !statusInfo.stdout.startsWith('## No commits yet on ')) {
      return { ...emptyStats(root), error: numstat.stderr || 'git diff --numstat failed' }
    }

    const counts = parseNumstat(numstat.stdout)
    const files = parseStatus(statusInfo.stdout, counts)

    // Every untracked file needs a line count and a binary flag for the tree,
    // and both come off the raw buffer with no utf8 decode. The second pass
    // that used to follow — decoding some of them and synthesizing new-file
    // segments into the payload — is gone with the payload itself; `fileDiff`
    // synthesizes the one segment the reader has actually opened.
    await this.fillUntracked(root, files, signal)

    // One porcelain header describes both the branch and its tracking
    // counts. Only a detached HEAD needs another Git call for its label.
    const tracking = parseTracking(statusInfo.stdout)
    const { ahead, behind, detached } = tracking
    const branch = detached
      ? (await this.git(root, ['rev-parse', '--short', 'HEAD'], signal)).stdout.trim()
      : tracking.branch

    return {
      // `root` is a real root here, not the cwd fallback: outside a
      // repository `git status` failed above and the error shape went out.
      worktreePath: root, repoRoot: root, branch, ahead, behind, detached,
      ...worktreeTotals(files), files, diff: '', commits: [],
    }
  }

  private async fillUntracked(root: string, files: readonly MutableGitFile[], signal: AbortSignal, fresh?: ReadonlySet<string>): Promise<void> {
    await mapPooled(files.filter(file => file.status === 'untracked'), UNTRACKED_READ_CONCURRENCY, async file => {
      signal.throwIfAborted()
      const measure = await measureUntracked(root, file.path, fresh?.has(file.path))
      file.addedLines = measure.lineCount
      file.binary = measure.binary
    })
  }

  /**
   * One file's diff on demand, for whichever view is asking.
   *
   * Three questions, because the drawer's three tabs are asking three different
   * things about the same path and only the caller knows which:
   *
   *   - with `commit`, that commit's change to the file;
   *   - with `base` and `head`, what differs between two refs — the Compare
   *     tab, which until now had no way to ask at all and showed a file with no
   *     detail whenever the bundled payload did not carry it;
   *   - with neither, the working tree against HEAD.
   *
   * The range answer is deliberately NOT cached, for the same reason
   * `compareRefs` is not: a ref name is a moving pointer, unlike a commit hash.
   *
   * Plain-identifier params, signal last.
   */
  @Remote('fileDiff')
  async fileDiff(worktreePath: string, path: string, commit: string | undefined, base: string | undefined, head: string | undefined, signal: AbortSignal): Promise<{ readonly diff: string; readonly error?: string }> {
    if (typeof path !== 'string' || path.length === 0) return { diff: '' }
    // The repository root, not the session's directory: the pathspec below
    // is repository-relative, and git resolves pathspecs against the cwd —
    // from a subdirectory `diff HEAD -- server/f` looks for
    // `server/server/f`, matches nothing, and reports an EMPTY diff with
    // exit 0. (repo-root.ts holds the whole story.)
    const root = await this.rootedDirOf(worktreePath, signal)
    if (typeof base === 'string' && base.length > 0 && typeof head === 'string' && head.length > 0) {
      if (!isRefName(base) || !isRefName(head)) return { diff: '' }
      const ranged = await this.git(root, ['--literal-pathspecs', 'diff', '--no-color', DIFF_CONTEXT_ARG, SUBMODULE_SHORT_ARG, '--no-renames', `${base}...${head}`, '--', path], signal)
      if (ranged.exitCode === 0) return { diff: ranged.stdout }
      // Unrelated histories have no merge base for `A...B` to diff from; the
      // two-tip diff still answers what differs, exactly as `compareRefs` does.
      if (!isNoMergeBaseError(ranged.stderr)) return { diff: '', error: ranged.stderr }
      const tips = await this.git(root, ['--literal-pathspecs', 'diff', '--no-color', DIFF_CONTEXT_ARG, SUBMODULE_SHORT_ARG, '--no-renames', base, head, '--', path], signal)
      return tips.exitCode === 0 ? { diff: tips.stdout } : { diff: '', error: tips.stderr }
    }
    if (typeof commit === 'string' && commit.length > 0) {
      if (!COMMIT_HASH.test(commit)) return { diff: '' }
      const key = cacheKey(root, commit, path)
      const cached = this.commitDiffCache.get(key)
      if (cached !== undefined) return { diff: cached }
      // `--first-parent` for the same reason as in `commitStats`: without it a
      // merge commit has no diff to show and the pane opens empty.
      const shown = await this.git(root, ['--literal-pathspecs', 'show', '--no-color', commit, '--first-parent', '--format=', DIFF_CONTEXT_ARG, SUBMODULE_SHORT_ARG, '--no-renames', '--', path], signal)
      if (shown.exitCode !== 0) return { diff: '', error: shown.stderr }
      // Belt and braces for the race where the signal fires as the read
      // settles: an answer nobody is waiting for anymore must not outlive the
      // request in a cache that never invalidates.
      if (signal.aborted) return { diff: shown.stdout }
      this.commitDiffCache.set(key, shown.stdout)
      return { diff: shown.stdout }
    }
    return this.diffReads.get(JSON.stringify([root, path]), () => this.changes.version(root), false, signal, async lifetime => {
      const tracked = await this.git(root, ['--literal-pathspecs', 'diff', '--no-color', DIFF_CONTEXT_ARG, SUBMODULE_SHORT_ARG, 'HEAD', '--', path], lifetime)
      if (tracked.stdout.trim().length > 0) return { diff: tracked.stdout }
      if (!await this.isUntracked(root, path, lifetime)) return { diff: '' }
      return { diff: await untrackedSegment(root, path) ?? '' }
    })
  }

  /**
   * One layer of one file for the side-by-side diff pane: the layer's
   * full-context diff, the right-hand text the editor starts from, and the
   * shas later mutations check against (plain-identifier params; signal last).
   *
   * The two layers answer different questions about the same file — `unstaged`
   * is index→worktree (the editable side), `staged` is HEAD→index (read-only:
   * editing the index would mean writing a blob with no file behind it) — so
   * the diff, the target text and the target sha each come from that layer's
   * own sources. Untracked files have no index entry, so `git diff` reports
   * nothing for them and the unstaged layer falls back to the synthesized
   * new-file segment `fileDiff` already uses.
   *
   * @param worktreePath - directory the session opened; git runs at its
   *                       repository root. Empty falls back to the host cwd.
   * @param path - repository-relative path, as the drawer lists it.
   * @param layer - `unstaged` (index→worktree) or `staged` (HEAD→index).
   * @param signal - abort signal.
   */
  @Remote('fileSides')
  async fileSides(worktreePath: string, path: string, layer: string, signal: AbortSignal): Promise<FileSides> {
    if (layer !== 'unstaged' && layer !== 'staged') {
      throw new Error(`unknown layer "${String(layer)}"; expected 'unstaged' or 'staged'`)
    }
    if (!isSafeFsRelativePath(path)) {
      throw new Error(`unsafe path argument: ${JSON.stringify(path)}`)
    }
    // Repository root, not the session's directory: every path below is
    // repository-relative (pathspecs resolve against the cwd, and so does
    // the file read for the editor's target). See repo-root.ts.
    const root = await this.rootedDirOf(worktreePath, signal)
    // The unstaged layer READS THE FILE, so its absolute path is built by the
    // lock rather than by a join — see path-lock.ts. Done here, once, so the
    // one place that resolves a client path is visible in this method.
    return this.sideReads.get(JSON.stringify([root, path, layer]), () => this.changes.version(root), false, signal, lifetime =>
      layer === 'unstaged'
        ? this.unstagedSides(root, path, resolveInside(root, path), lifetime)
        : this.stagedSides(root, path, lifetime))
  }

  @Remote('moduleEntry')
  async moduleEntry(worktreePath: string, path: string, signal: AbortSignal): Promise<ModuleEntry> {
    if (!isSafeFsRelativePath(path)) return { kind: 'unavailable' }
    try {
      const root = await this.rootedDirOf(worktreePath, signal)
      const entry = await this.indexEntry(root, path, signal)
      if (!entry) return { kind: 'unavailable' }
      if (entry.mode !== '160000') return { kind: 'file' }
      return await readModuleEntry(root, path, (cwd, args) => this.git(cwd, args, signal, undefined, undefined,
        { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' }))
    } catch {
      return { kind: 'unavailable' }
    }
  }

  /** Authorizes editing a preview only. Saving still checks the disk version again. */
  @Remote('moduleFileMatches')
  async moduleFileMatches(worktreePath: string, path: string, expectedSha: string, signal: AbortSignal): Promise<boolean> {
    if (!worktreePath || !isSafeFsRelativePath(path) || typeof expectedSha !== 'string' ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expectedSha)) return false
    try {
      const root = await this.rootedDirOf(worktreePath, signal)
      if (relative(root, worktreePath) !== '') return false
      const marker = await lstat(join(root, '.git'))
      if (!marker.isFile() && !marker.isDirectory()) return false
      const full = resolveInside(root, path)
      const info = await lstat(full)
      if (!info.isFile() || info.size > SIDE_BYTE_CAP || relative(full, await realpath(full)) !== '') return false
      const bytes = await readFile(full, { signal })
      return rawBlobSha(bytes, expectedSha.length === 40 ? 'sha1' : 'sha256') === expectedSha
    } catch {
      return false
    }
  }

  /** Read inside a gitlink without feeding a multi-file patch to the side editor. */
  @Remote('submoduleChanges')
  async submoduleChanges(worktreePath: string, request: SubmoduleRequest, signal: AbortSignal): Promise<SubmoduleResult> {
    const root = await this.rootedDirOf(worktreePath, signal)
    // Keep partial clones offline, including Git versions that predate
    // --no-lazy-fetch. No transport is needed to inspect a local checkout.
    const local = { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' }
    return readSubmodule(root, request, (cwd, args) => this.git(cwd, args, signal, undefined, undefined, local), untrackedSegment)
  }

  /** The unstaged layer: diff index→worktree, target = the working-tree file.
   *  `full` is that file's absolute path, already through the lock. */
  private async unstagedSides(root: string, path: string, full: string, signal: AbortSignal): Promise<FileSides> {
    // Size guard first, off the stat rather than a read: declining a file past
    // the cap must not mean loading a pathological one whole first. Bytes are
    // all a stat knows; the line half of the guard needs the read below.
    const info = await stat(full).catch(() => null)
    if (info?.isDirectory()) {
      const entry = await this.indexEntry(root, path, signal)
      if (entry?.mode === '160000') {
        const diff = await this.layerDiffText(root, path, 'unstaged', signal)
        return gitlinkSides(diff, entry.sha)
      }
    }
    if (info?.isFile() && targetTooLarge(info.size, 0)) return { ...emptySides(), tooLarge: true }
    const bytes = info?.isDirectory() ? null : await readFile(full).catch(() => null)
    if (bytes !== null && isBinaryPrefix(bytes, BINARY_SNIFF_BYTES)) {
      return { ...emptySides(), binary: true, targetSha: await this.worktreeBlobSha(root, bytes, signal) }
    }
    if (bytes !== null && targetTooLarge(bytes.length, countBufferLines(bytes))) {
      return { ...emptySides(), tooLarge: true }
    }
    const [diff, targetSha] = await Promise.all([
      this.layerDiffText(root, path, 'unstaged', signal),
      bytes === null ? '' : this.worktreeBlobSha(root, bytes, signal),
    ])
    if (bytes === null) {
      if (/^deleted file mode 160000$/m.test(diff)) return gitlinkSides(diff, '')
      // After staging a removal neither the index nor the working tree has
      // the gitlink. The empty unstaged tab must still refuse text edits.
      if (!diff) {
        const head = await this.git(root, ['--literal-pathspecs', 'ls-tree', '-z', 'HEAD', '--', path], signal)
        if (head.stdout.startsWith('160000 ')) return gitlinkSides('', '')
      }
    }
    if (binaryDiffOutput(diff)) {
      return { ...emptySides(), binary: true, targetSha }
    }
    // The diff half of the guard, AFTER the artifact exists: the target-side
    // checks above cannot see a worktree-deleted large file (no target to
    // measure) or a huge left side behind a small target — but the patch text
    // carries both, and it is the payload being bounded.
    if (diffTooLarge(diff)) return { ...emptySides(), tooLarge: true }
    return {
      diff,
      diffSha: sha1Hex(diff),
      targetText: bytes === null ? '' : bytes.toString('utf8'),
      targetSha,
      binary: false,
      tooLarge: false,
      // Only the unstaged layer can report this, and only it needs to: the
      // editor edits the working tree, and the staged layer is read-only.
      lossyEncoding: bytes !== null && !decodesAsUtf8(bytes),
    }
  }

  /** Keep the index mode with the object ID. A gitlink names a commit in
   * another repository, so reading it as a blob from this one is incorrect. */
  private async indexEntry(root: string, path: string, signal: AbortSignal) {
    const listed = await this.git(root, ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', path], signal)
    const match = /^(\d+) ([0-9a-f]+) 0\t/.exec(listed.stdout)
    if (match && listed.stdout.slice(match[0].length) === path + '\0') return { mode: match[1], sha: match[2] }
  }

  /** The staged layer: diff HEAD→index, target = the index entry. */
  private async stagedSides(root: string, path: string, signal: AbortSignal): Promise<FileSides> {
    const entry = await this.indexEntry(root, path, signal)
    const sha = entry?.sha ?? ''
    if (entry?.mode === '160000') return gitlinkSides(await this.layerDiffText(root, path, 'staged', signal), sha)
    const shown = sha ? await this.git(root, ['cat-file', 'blob', sha], signal) : null
    const targetText = shown?.exitCode === 0 ? shown.stdout : ''
    const targetBytes = Buffer.from(targetText, 'utf8')
    if (targetText.length > 0 && isBinaryPrefix(targetBytes, BINARY_SNIFF_BYTES)) {
      return { ...emptySides(), binary: true, targetSha: sha }
    }
    if (targetTooLarge(targetBytes.length, countBufferLines(targetBytes))) {
      return { ...emptySides(), tooLarge: true, targetSha: sha }
    }
    const diff = await this.layerDiffText(root, path, 'staged', signal)
    if (!entry && /^deleted file mode 160000$/m.test(diff)) return gitlinkSides(diff, '')
    if (binaryDiffOutput(diff)) {
      return { ...emptySides(), binary: true, targetSha: sha }
    }
    // Same reasoning as the unstaged layer's post-diff check: a huge HEAD side
    // behind a small index target passes the target guard while the patch
    // still carries the whole old file.
    if (diffTooLarge(diff)) {
      return { ...emptySides(), tooLarge: true, targetSha: sha }
    }
    return {
      diff,
      diffSha: sha1Hex(diff),
      targetText,
      targetSha: sha,
      binary: false,
      tooLarge: false,
      lossyEncoding: false,
    }
  }

  // The repository's object format is constant for the life of its watcher.
  // A new checkout at the same path must resolve its own format.
  private readonly objectFormats = new CommitPayloadCache<{ epoch: symbol; format: ObjectFormat }>(12)

  private async worktreeBlobSha(root: string, bytes: Buffer, signal: AbortSignal): Promise<string> {
    const epoch = this.changes.version(root)?.epoch
    const cached = this.objectFormats.get(root)
    if (cached && cached.epoch === epoch) return rawBlobSha(bytes, cached.format)
    const format = await readObjectFormat((cwd, argv) => this.git(cwd, argv, signal), root)
    if (epoch) this.objectFormats.set(root, { epoch, format })
    return rawBlobSha(bytes, format)
  }

  /**
   * The layer's full-context diff — the one artifact the side pane aligns its
   * rows on and `applyBlocks` re-checks its sha against.
   *
   * Both callers go through here by design: `fileSides` stamps the text it
   * returns with {@link sha1Hex} and `applyBlocks` re-derives the stamp over
   * its own fresh fetch, so the two ends of the stale comparison are over the
   * SAME text by construction, not by two fetch sites staying in step.
   */
  private async layerDiffText(root: string, path: string, layer: 'unstaged' | 'staged', signal: AbortSignal): Promise<string> {
    if (layer === 'staged') {
      return (await this.git(root, ['--literal-pathspecs', 'diff', '--no-color', '--cached', `-U${FULL_CONTEXT}`, SUBMODULE_SHORT_ARG, '--', path], signal)).stdout
    }
    const diff = (await this.git(root, ['--literal-pathspecs', 'diff', '--no-color', `-U${FULL_CONTEXT}`, SUBMODULE_SHORT_ARG, '--', path], signal)).stdout
    // Untracked files have no index entry, so `git diff` reports nothing for
    // them; the synthesized new-file segment is their unstaged diff. The
    // trailing newline is added here because every diff git prints carries
    // one: this text is what `applyBlocks` re-emits as a patch file, and a
    // patch whose last line has no LF is "corrupt patch" to `git apply` —
    // which is exactly what a real-git drive of the untracked path caught.
    if (diff.length === 0 && await this.isUntracked(root, path, signal)) {
      const segment = await untrackedSegment(root, path, SIDE_BYTE_CAP)
      return segment === null ? '' : `${segment}\n`
    }
    return diff
  }

  /**
   * Apply one change block of a side-by-side diff: stage it into the index,
   * unstage it back out, or roll it back out of the working tree
   * (plain-identifier params; signal last).
   *
   * The client sends a selection — `path`, `layer`, the `diffSha` of the diff
   * the pane rendered, and the block's hunk-line indices — never patch text.
   * The sequence itself (stale check, emission, `--check`, apply, tmpfile
   * cleanup) lives in `apply-blocks.ts`, where vitest can drive it against a
   * real git; this method only binds the host's git helper, the layer fetch
   * shared with `fileSides`, and the tmpfile pair. Every failure comes back as
   * a result — the method never throws across the RPC boundary.
   *
   * @param worktreePath - directory the session opened; git runs at its repository root.
   * @param path - repository-relative path, as the drawer lists it.
   * @param layer - the layer the block was selected on; the mode decides which
   *                one that may be.
   * @param diffSha - sha of the diff the pane rendered, re-derived and compared.
   * @param lines - hunk-line indices of the block, as `side-rows.blockLines`
   *                produced them client-side.
   * @param mode - `stage` | `unstage` | `discard`.
   * @param signal - abort signal.
   */
  @Remote('applyBlocks')
  async applyBlocks(worktreePath: string, path: string, layer: string, diffSha: string, lines: readonly number[], mode: string, signal: AbortSignal): Promise<GitOpResult> {
    // The repository root — the patch's pathspecs are repository-relative
    // and `git apply` resolves them against the cwd (repo-root.ts).
    const root = await this.rootedDirOf(worktreePath, signal)
    const io: ApplyBlocksIo = {
      git: (dir, argv) => this.git(dir, argv, signal),
      layerDiff: (file, which) => this.layerDiffText(root, file, which === 'staged' ? 'staged' : 'unstaged', signal),
      writePatch: writeTmpPatch,
      dropPatch: dropTmpPatch,
    }
    return runApplyBlocks(io, root, path, layer, String(diffSha ?? ''), lines, mode)
  }

  /**
   * Save the side-by-side editor's buffer over the working-tree file it was
   * opened from — the editable diff's one write (plain-identifier params;
   * signal last).
   *
   * The buffer travels with the blob sha the editor opened with, and the host
   * re-derives that sha from git at the moment of the write: a file that moved
   * underneath the editor — an agent's write, another session's save — makes
   * the save refuse with `failure: 'stale'` and NOTHING is written. The whole
   * sequence (path lock, sha refusal, atomic temp+rename write, the fresh sha
   * the next save checks against) lives in `write-checked.ts`, where vitest
   * drives it against a real git; this method binds the host's git helper and
   * the filesystem calls, plus the stat that keeps "file absent" from being
   * read off a hash spawn's failure. Never throws across the RPC boundary.
   *
   * This is deliberately NOT a `writeFile(path, content)` primitive: the sha
   * check and this method are one thing, and no unchecked write RPC exists or
   * may be added in this plugin.
   *
   * @param worktreePath - directory the session opened; git runs at its repository root.
   * @param path - repository-relative path, as the drawer lists it.
   * @param text - the editor buffer with its original line ending restored.
   * @param expectedSha - the `targetSha` the buffer was opened with ('' when
   *                     the file did not exist then), or the sha a successful
   *                     save last returned.
   * @param signal - abort signal.
   */
  @Remote('writeChecked')
  async writeChecked(worktreePath: string, path: string, text: string, expectedSha: string, signal: AbortSignal): Promise<WriteResult> {
    // The repository root — the save target joins the same base every
    // other path here is relative to, and that base is the root, not the
    // directory the session opened (repo-root.ts).
    const root = await this.rootedDirOf(worktreePath, signal)
    const io: WriteCheckedIo = {
      git: (dir, argv) => this.git(dir, argv, signal),
      exists: async p => {
        try {
          await stat(p)
          return true
        } catch {
          return false
        }
      },
      readBytes: p => readFile(p),
      writeBytes: async (p, bytes) => { await writeFile(p, bytes) },
      rename: async (from, to) => { await rename(from, to) },
      remove: async p => { await rm(p, { force: true }) },
      delay: ms => new Promise(resolve => { setTimeout(resolve, ms) }),
    }
    return runWriteChecked(io, root, path, typeof text === 'string' ? text : '', typeof expectedSha === 'string' ? expectedSha : '')
  }

  /**
   * One file's provenance, line by line — the side pane's blame gutter
   * (plain-identifier params; signal last).
   *
   * Blames the WORKING TREE file, which is what the reader is looking at and
   * what IDEA annotates: lines the reader has not committed come back flagged
   * rather than missing. Read-only, no index or worktree is touched, so this
   * needs none of the confirmation machinery the write paths carry.
   *
   * @param worktreePath - directory the session opened; git runs at its repository root.
   * @param path - repository-relative path, as the drawer lists it.
   * @param signal - abort signal.
   */
  @Remote('blame')
  async blame(worktreePath: string, path: string, signal: AbortSignal): Promise<{ lines: BlameLine[]; truncated: boolean; error?: string }> {
    if (typeof path !== 'string' || !isSafePathArg(path)) {
      return { lines: [], truncated: false, error: `unsafe path argument: ${JSON.stringify(path)}` }
    }
    // The repository root: blame's pathspec resolves against the cwd, and
    // from a subdirectory the repository-relative path doubles up
    // (`server/server/f`) into a fatal "no such path" (repo-root.ts).
    const root = await this.rootedDirOf(worktreePath, signal)
    // Decline by stat before spawning, the same rule as the side pane's: the
    // porcelain reprints a full header per line (5-10x the file), so a
    // pathological file is megabytes of stdout before SIDE_LINE_CAP can
    // decline the parsed result. A missing working-tree file is git's own
    // error to report, not this guard's.
    try {
      const info = await stat(resolveInside(root, path))
      if (info.isFile() && targetTooLarge(info.size, 0)) {
        return { lines: [], truncated: true }
      }
    } catch {
      // Deleted or ref-only: let git speak.
    }
    // `--` keeps a path that looks like a revision from being read as one, as
    // every other pathspec in this plugin does.
    const run = await this.git(root, ['blame', '--line-porcelain', '--', path], signal)
    if (run.exitCode !== 0) {
      // An untracked file has no blame, and git says so; that message is the
      // honest thing to show rather than an empty gutter.
      return { lines: [], truncated: false, error: (run.stderr || run.stdout).trim().slice(-500) }
    }
    const all = parseBlame(run.stdout)
    // The same line cap the side pane declines a file at: past it the gutter
    // is a payload nobody reads to the end of.
    if (all.length > SIDE_LINE_CAP) return { lines: all.slice(0, SIDE_LINE_CAP), truncated: true }
    return { lines: all, truncated: false }
  }

  /** Read a bounded set of lines from an immutable comparison side. */
  @Remote('revisionBlame')
  async revisionBlame(worktreePath: string, request: RevisionBlameRequest, signal: AbortSignal): Promise<LocatedBlameLine[] | null> {
    if (!request || !isSafeFsRelativePath(request.path)) return null
    const args = revisionBlameArgs(request)
    if (args === null) return null
    const root = await this.rootedDirOf(worktreePath, signal)
    const run = await this.git(root, args, signal)
    return run.exitCode === 0 ? parseLocatedBlame(run.stdout) : null
  }

  /**
   * One working-tree file's bytes, when those bytes really are an image.
   *
   * The Files tab's fallback for a picture used to be "binary file — no text
   * diff", which is true and useless: a repository's icons and screenshots are
   * content, and a browser is already the best image viewer on the machine.
   *
   * The EXTENSION does not decide. It cannot: a `.png` is a filename, and a
   * view that trusted it would hand the browser whatever bytes happened to be
   * under that name. {@link sniffImage} reads the signature the format's own
   * specification mandates, and a file that fails it comes back `notImage` so
   * the client falls back to the ordinary text path — a mislabelled file still
   * opens, as itself.
   *
   * The size check runs off the stat rather than the read, the same way
   * `fileSides` does it: declining an oversized file must not mean loading it
   * whole first. Base64 rather than a binary frame because the RPC channel is
   * JSON; the third it adds is why {@link IMAGE_BYTE_CAP} sits where it does.
   *
   * Read-only — nothing is spawned, nothing is written.
   *
   * @param worktreePath - directory the session opened; git runs at its repository root.
   * @param path - repository-relative path, as the drawer lists it.
   * @param signal - abort signal.
   */
  @Remote('fileImage')
  async fileImage(worktreePath: string, path: string, signal: AbortSignal): Promise<FileImage> {
    if (typeof path !== 'string' || !isSafeRelativePath(path)) {
      throw new Error(`unsafe path argument: ${JSON.stringify(path)}`)
    }
    // The repository root — the image is read from disk at the same base
    // every other path in this plugin is relative to (repo-root.ts) — and
    // through the lock, because this is a raw read with no git in the way
    // to refuse a path that leaves the repository (path-lock.ts).
    const full = resolveInside(await this.rootedDirOf(worktreePath, signal), path)
    let size = 0
    try {
      const info = await stat(full)
      if (!info.isFile()) return declined('missing', 0)
      size = info.size
    } catch {
      return declined('missing', 0)
    }
    if (size > IMAGE_BYTE_CAP) return declined('tooLarge', size)
    let bytes: Buffer
    try {
      bytes = await readFile(full)
    } catch {
      return declined('missing', 0)
    }
    // Re-checked against the bytes actually read: the stat above is a separate
    // syscall, and the file can have grown between the two.
    if (bytes.length > IMAGE_BYTE_CAP) return declined('tooLarge', bytes.length)
    const found = sniffImage(bytes)
    if (found === null) return declined('notImage', bytes.length)
    return {
      ok: true,
      mime: found.mime,
      kind: found.kind,
      base64: bytes.toString('base64'),
      bytes: bytes.length,
      reason: '',
    }
  }

  /**
   * One file's bytes AT A REVISION, when those bytes are an image — the
   * history, compare and staged-layer answer to {@link fileImage}.
   *
   * `fileImage` reads the working tree, which is the only place the Files tab
   * looks. A commit's icon, a branch's screenshot or the index's copy of
   * either is not on disk under its own name: it is a blob, reached as
   * `<rev>:<path>` and read through `git cat-file` — never through the
   * filesystem, so the path lock does not apply and git's own refusal to leave
   * the repository is the boundary. The size is asked for first (`-s`) so an
   * oversize blob is declined without being read, the way both file readers
   * decline off the stat.
   *
   * Read-only — nothing is written.
   *
   * @param worktreePath - directory the session opened; git runs at its repository root.
   * @param rev - commit hash or ref name; '' means the index (`:path`).
   * @param path - repository-relative path, as the drawer lists it.
   * @param signal - abort signal.
   */
  @Remote('revImage')
  async revImage(worktreePath: string, rev: string, path: string, signal: AbortSignal): Promise<FileImage> {
    if (typeof path !== 'string' || !isSafeRelativePath(path)) {
      throw new Error(`unsafe path argument: ${JSON.stringify(path)}`)
    }
    if (typeof rev !== 'string' || (rev.length > 0 && !isRefName(rev))) return declined('missing', 0)
    const root = await this.rootedDirOf(worktreePath, signal)
    const spec = `${rev}:${path}`
    const sized = await this.git(root, ['cat-file', '-s', spec], signal)
    const size = Number(sized.stdout.trim())
    if (sized.exitCode !== 0 || !Number.isSafeInteger(size)) return declined('missing', 0)
    if (size > IMAGE_BYTE_CAP) return declined('tooLarge', size)
    // `blob` rather than `-p`: a tree at this path is pretty-printed by the
    // latter and refused by the former, and a directory is not a picture.
    const shown = await this.gitBytes(root, ['cat-file', 'blob', spec], signal)
    if (shown.exitCode !== 0) return declined('missing', 0)
    const bytes = shown.stdout
    if (bytes.length > IMAGE_BYTE_CAP) return declined('tooLarge', bytes.length)
    const found = sniffImage(bytes)
    if (found === null) return declined('notImage', bytes.length)
    return {
      ok: true,
      mime: found.mime,
      kind: found.kind,
      base64: bytes.toString('base64'),
      bytes: bytes.length,
      reason: '',
    }
  }

  /**
   * Whether git has never seen this path: no index entry and no HEAD entry.
   * Those are the files whose diff has to be synthesized rather than asked of
   * `git diff`, which reports nothing for them.
   */
  private async isUntracked(root: string, path: string, signal: AbortSignal): Promise<boolean> {
    const listed = await this.git(root, ['--literal-pathspecs', 'ls-files', '--', path], signal)
    if (listed.exitCode !== 0 || listed.stdout.trim().length > 0) return false
    const head = await this.git(root, ['rev-parse', '--verify', '--quiet', `HEAD:${path}`], signal)
    return head.exitCode !== 0
  }

  /**
   * One commit's change set, in the SAME {@link WorkbenchStats} shape as the working-tree
   * view so the drawer's tree and diff panes render it with no separate code path.
   * `branch` carries the short hash (there is no branch to name) and `commits` the
   * single commit's metadata.
   *
   * Rename detection is off: with `--no-renames` the paths from `--numstat` and
   * `--name-status` agree exactly and match the patch text, at the cost of showing
   * a rename as a delete plus an add.
   */
  @Remote('commitStats')
  async commitStats(worktreePath: string, hash: string, signal: AbortSignal): Promise<WorkbenchStats> {
    const cwd = typeof worktreePath === 'string' && worktreePath.length > 0 ? worktreePath : process.cwd()
    if (typeof hash !== 'string' || !COMMIT_HASH.test(hash)) {
      return { ...emptyStats(cwd), error: 'not a commit hash' }
    }
    const key = cacheKey(cwd, hash)
    const cached = this.commitStatsCache.get(key)
    if (cached !== undefined) return cached

    // Read the file summary concurrently. fileDiff reads the selected patch.
    // `--first-parent` PINS what a MERGE shows. Older gits printed no diff
    // for a two-parent commit at all (there is no single "before"), so
    // selecting a merge used to open an empty pane; newer ones answer the
    // first-parent diff by default. The flag states the answer we mean on
    // every git: what this merge brought into the branch it landed on. On a
    // single-parent commit it is a no-op, byte for byte (pinned in
    // compare-refs.git.test.ts).
    // The repository root: no pathspec here today, but the cache key below
    // must describe the same repository to a later caller, and running from
    // the root is the one rule every read in this plugin follows
    // (repo-root.ts). Resolved after the cache probe so a hit spawns
    // nothing.
    const root = await this.rootedDirOf(worktreePath, signal)
    const [meta, numstat, nameStatus] = await Promise.all([
      this.git(root, ['show', hash, '--no-patch', `--format=${LOG_FORMAT}`], signal),
      this.git(root, ['show', hash, '--first-parent', '--numstat', '--format=', '--no-renames'], signal),
      this.git(root, ['show', hash, '--first-parent', '--name-status', '--format=', '--no-renames'], signal),
    ])
    const failed = [meta, numstat, nameStatus].find(result => result.exitCode !== 0)
    if (failed !== undefined) {
      const detail = failed.stderr.length > 0 ? `: ${failed.stderr}` : ''
      return { ...emptyStats(cwd), error: `git show failed (exit ${failed.exitCode})${detail}` }
    }
    const commits = parseLog(meta.stdout)
    const files = parseNameStatus(nameStatus.stdout, parseNumstat(numstat.stdout))

    let addedLines = 0
    let deletedLines = 0
    let addedFiles = 0
    let deletedFiles = 0
    let modifiedFiles = 0
    for (const file of files) {
      addedLines += file.addedLines
      deletedLines += file.deletedLines
      if (file.status === 'added') addedFiles += 1
      else if (file.status === 'deleted') deletedFiles += 1
      else modifiedFiles += 1
    }

    const value: WorkbenchStats = {
      worktreePath: cwd, repoRoot: root,
      branch: commits[0]?.hash ?? hash.slice(0, 7),
      ahead: 0, behind: 0, detached: false,
      addedLines, deletedLines, addedFiles, deletedFiles, modifiedFiles,
      files, diff: '', commits,
    }
    // Only a successful read is stored. Caching the error payloads above would
    // pin a transient condition — an aborted signal, a repository mid-fetch —
    // for the rest of the process.
    this.commitStatsCache.set(key, value)
    return value
  }

  /**
   * A page of some ref's commit log.
   *
   * The ref is a parameter because a log needs no working tree: a branch with no
   * worktree cannot be viewed as files, but its history reads exactly like any
   * other. The worktree argument only says which object store resolves the ref.
   * @param worktreePath - worktree whose object store resolves the ref; empty falls back to the host cwd.
   * @param ref - ref to walk; empty means the worktree's own HEAD.
   * @param skip - commits to skip, counting back from the ref.
   * @param limit - page size; out-of-range values fall back to the default page.
   * @param filter - history filter compiled into git log arguments (IDEA-style
   *   pushdown: matching runs over ALL history, not the loaded pages). Absent
   *   from older clients — treated as "no filter".
   * @param signal - abort signal.
   * @returns the page, and whether the log continues past it.
   */
  @Remote('commits')
  async commits(worktreePath: string, ref: string, skip: number, limit: number, filter: LogFilter, signal: AbortSignal): Promise<{ commits: GitCommit[]; hasMore: boolean; error?: string }> {
    const cwd = typeof worktreePath === 'string' && worktreePath.length > 0 ? worktreePath : process.cwd()
    // '--all' is the ALL-BRANCHES sentinel (a ref cannot begin with a dash, so
    // it collides with nothing): "who did what" must not require knowing which
    // branch holds it — IDEA's All branches, same idea.
    const target = ref === '--all' ? '--all' : (typeof ref === 'string' && ref.length > 0 ? ref : 'HEAD')
    if (target !== '--all' && !isRefName(target)) return { commits: [], hasMore: false }
    const from = Number.isInteger(skip) && skip >= 0 ? skip : 0
    const size = Number.isInteger(limit) && limit > 0 && limit <= HISTORY_PAGE_MAX ? limit : HISTORY_PAGE
    const effective = filter ?? emptyLogFilter()
    // The repository root: a filter's pathspec is repository-relative, and
    // git resolves pathspecs against the cwd — from a subdirectory a
    // filtered history silently comes back EMPTY with exit 0 (repo-root.ts).
    const root = await this.rootedDirOf(worktreePath, signal)
    // Reading one row beyond the page answers "is there more" without a second
    // traversal of the log.
    //
    // `--topo-order` is what makes the commit graph legible, and it is why the
    // list is not in date order. Default (chronological) ordering interleaves
    // commits from concurrent branches, so a branch's lane opens, sits idle for
    // a dozen unrelated rows, and closes far from where it started. Topological
    // order keeps a branch's commits contiguous — it is what `git log --graph`
    // turns on for itself, for the same reason.
    //
    // Filter args go LAST: their segment ends with `--` + pathspecs, and
    // nothing after that separator may be parsed as a flag.
    const log = await this.git(
      root,
      ['log', target, '--topo-order', `--skip=${from}`, `-${size + 1}`, `--pretty=format:${LOG_FORMAT}`, ...logFilterArgs(effective)],
      signal,
    )
    // A bad filter (unparsable regex, invalid date) dies here, and an empty
    // page is indistinguishable from "no match" unless the failure speaks —
    // §6.13: the exit code + stderr tail is the only honest answer.
    if (log.exitCode !== 0) {
      const detail = log.stderr.length > 0 ? `: ${log.stderr.slice(-160)}` : ''
      return { commits: [], hasMore: false, error: `git log failed (exit ${log.exitCode})${detail}` }
    }
    const page = parseLog(log.stdout)
    return { commits: page.slice(0, size), hasMore: page.length > size }
  }

  /**
   * Every author with commits reachable from a ref, busiest first — the
   * history filter popup's user picker.
   *
   * The roster walks the SAME ref the history list walks (`git shortlog -sne
   * <ref>`), not `--all`: a picker entry is a promise that ticking it yields
   * commits in the list below. `--all` once listed authors whose commits live
   * only on other refs — visible in the menu, invisible to every search.
   * @param worktreePath - worktree whose object store resolves the ref; empty falls back to the host cwd.
   * @param ref - ref whose history the roster counts; empty means HEAD.
   * @param signal - abort signal.
   */
  @Remote('authors')
  async authors(worktreePath: string, ref: string, signal: AbortSignal): Promise<{ authors: AuthorEntry[]; truncated: boolean }> {
    const cwd = typeof worktreePath === 'string' && worktreePath.length > 0 ? worktreePath : process.cwd()
    // Same '--all' sentinel as `commits`: when the list walks every ref, the
    // roster counts every ref — the picker and the list stay one claim.
    const target = ref === '--all' ? '--all' : (typeof ref === 'string' && ref.length > 0 ? ref : 'HEAD')
    if (target !== '--all' && !isRefName(target)) return { authors: [], truncated: false }
    const res = await this.git(cwd, ['shortlog', '-sne', target], signal)
    return parseShortlog(res.stdout, SHORTLOG_CAP)
  }

  /**
   * Every file path on HEAD — the filter popup's path picker, aggregated into
   * a directory tree client-side — plus the ignored-but-present entries the
   * Files tab browses.
   *
   * The ignored listing is `ls-files --others --ignored --exclude-standard
   * --directory`: every ignored FILE is listed verbatim (`application-local.yml`
   * is exactly the file a browser must find and `ls-tree HEAD` cannot), while
   * every directory a rule ignores as a whole collapses to ONE line with a
   * trailing slash — `node_modules/` costs one entry, not the ~40k files
   * inside it. The list therefore scales with the .gitignore's coverage, not
   * the repository: measured 54 entries / 48ms on this checkout with
   * node_modules present.
   *
   * `-z` is load-bearing on both spawns: NUL-separated output is UNQUOTED,
   * while the default would render non-ASCII names as quoted octal escapes
   * under `core.quotepath` and hand the picker garbage.
   * @param worktreePath - worktree whose HEAD is listed; empty falls back to the host cwd.
   * @param signal - abort signal.
   */
  @Remote('repoTree')
  async repoTree(worktreePath: string, signal: AbortSignal): Promise<{
    paths: string[]
    truncated: boolean
    /** Ignored entries verbatim; directories keep their trailing slash, which
     *  is the only thing that tells them from files. */
    ignored: string[]
    ignoredTruncated: boolean
    /** Present only when the ignored listing FAILED, so the browser can tell
     *  "this repository ignores nothing" from "the question could not be
     *  asked". Omitted on success — never `undefined`, which is not JSON. */
    ignoredError?: string
  }> {
    // The repository root: unlike status and numstat, `ls-tree` prints
    // cwd-RELATIVE paths — from a subdirectory every entry would lose the
    // `server/` prefix and the picker would feed the log filter pathspecs
    // that match nothing (repo-root.ts).
    const root = await this.rootedDirOf(worktreePath, signal)
    const [res, ignoredRes] = await Promise.all([
      this.git(root, ['ls-tree', '-r', '-z', '--name-only', 'HEAD'], signal),
      this.git(root, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], signal),
    ])
    const all = res.stdout.split('\0').filter(path => path.length > 0)
    const truncated = all.length > TREE_PATH_CAP
    const ignoredAll = ignoredRes.stdout.split('\0').filter(path => path.length > 0)
    const ignoredTruncated = ignoredAll.length > IGNORED_PATH_CAP
    // `ls-tree`'s exit code is deliberately NOT checked: a repository with no
    // HEAD yet fails it, and "this repository has no files" is the honest
    // answer there. The ignored listing has no such legitimate failure, so a
    // non-zero exit is reported rather than served as an empty list — the one
    // shape that is indistinguishable from a repository ignoring nothing.
    const ignoredError = ignoredRes.exitCode === 0
      ? undefined
      : (ignoredRes.stderr.trim() || `git ls-files failed (exit ${ignoredRes.exitCode})`).slice(-500)
    return {
      paths: truncated ? all.slice(0, TREE_PATH_CAP) : all,
      truncated,
      ignored: ignoredTruncated ? ignoredAll.slice(0, IGNORED_PATH_CAP) : ignoredAll,
      ignoredTruncated,
      ...(ignoredError !== undefined ? { ignoredError } : {}),
    }
  }

  /**
   * One level of one ignored directory, read from the filesystem — the step
   * behind clicking `node_modules/` open in the Files tab.
   *
   * Deliberately NOT a git listing: with `--directory`, a pathspec under an
   * ignored directory still collapses to that one directory line (probed:
   * `ls-files --others --ignored --exclude-standard --directory -- 'node_modules/*'`
   * answers `node_modules/` and nothing else), and dropping `--directory`
   * would enumerate every file inside at once — the very flood the collapsed
   * listing exists to avoid. `readdir` is one level by construction and costs
   * milliseconds. What the entries ARE is inherited anyway: everything below
   * an ignored directory is ignored by descent, so the browser owes the
   * reader the directory's contents, not git's opinion of them.
   *
   * A directory that vanished between the listing and the click answers
   * empty: nothing to browse is the honest answer, and the next refresh
   * drops the row.
   *
   * The name says what it is FOR, not what it permits: nothing here checks
   * that `dir` is ignored, so this lists any directory inside the worktree.
   * That is the same reach the reader already has through `fileSides` and
   * `fileImage`, and adding an ignore check would only make the browser ask
   * git a second question to learn what it already knows from the listing it
   * was handed. What it does NOT permit is leaving the worktree, which is
   * what the path lock below is for.
   * @param worktreePath - worktree the directory lives in; empty falls back to the host cwd.
   * @param dir - repo-relative directory path, as the collapsed listing named it.
   * @param signal - abort signal.
   */
  @Remote('ignoredDir')
  async ignoredDir(worktreePath: string, dir: string, signal: AbortSignal): Promise<{ entries: DirChild[]; truncated: boolean }> {
    // The same lock every filesystem read in this plugin passes: the browser
    // is a less trusted source of paths than git's own output, and `readdir`
    // obeys no repository boundary (path-lock.ts).
    const target = resolveInside(await this.rootedDirOf(worktreePath, signal), dir)
    let dirents
    try {
      dirents = await readdir(target, { withFileTypes: true })
    } catch {
      return { entries: [], truncated: false }
    }
    const plain = dirents
      .filter(entry => !entry.isSymbolicLink())
      .map(entry => ({ name: entry.name, dir: entry.isDirectory() }))
    // A pnpm-style layout makes every package row a symlink into the store;
    // `withFileTypes` reports the LINK, so a follow-up stat decides whether
    // the row expands. A broken link reads as a file and simply fails to
    // open, like any other dangling name.
    const links = dirents.filter(entry => entry.isSymbolicLink())
    const resolved = await Promise.all(links.map(async entry => {
      try {
        return { name: entry.name, dir: (await stat(join(target, entry.name))).isDirectory() }
      } catch {
        return { name: entry.name, dir: false }
      }
    }))
    return shapeDirChildren([...plain, ...resolved])
  }

  /**
   * Compare two refs, in the same {@link WorkbenchStats} shape as every other view.
   *
   * The diff uses `base...head`: what `head` changed since the two diverged,
   * which is what "the difference between these branches" normally means and
   * what a forge's compare view shows. A plain two-dot diff would additionally
   * report everything `base` gained in the meantime as if `head` had removed it.
   * `commits` carries the commits unique to `head` (`base..head`).
   *
   * Deliberately NOT cached: a ref name is a moving pointer, unlike the commit
   * hash {@link commitStats} is keyed by.
   * @param worktreePath - worktree whose object store resolves the refs.
   * @param base - ref the comparison starts from.
   * @param head - ref whose changes are reported.
   * @param signal - abort signal.
   * @returns the change set between the refs, or an error payload.
   */
  @Remote('compareRefs')
  async compareRefs(worktreePath: string, base: string, head: string, signal: AbortSignal): Promise<WorkbenchStats> {
    const cwd = typeof worktreePath === 'string' && worktreePath.length > 0 ? worktreePath : process.cwd()
    if (!isRefName(base) || !isRefName(head)) return { ...emptyStats(cwd), error: 'not a ref name' }
    const range = `${base}...${head}`
    const root = await this.rootedDirOf(worktreePath, signal)
    let frozen: ReferenceRange & { tipBase: string }
    try {
      frozen = await freezeComparison(args => this.git(root, args, signal), base, head)
    } catch {
      return { ...emptyStats(cwd), error: 'comparison revision unavailable' }
    }
    const diffNumstat = (args: readonly string[]) => this.git(cwd, ['diff', '--numstat', '--no-renames', ...args], signal)
    const diffNameStatus = (args: readonly string[]) => this.git(cwd, ['diff', '--name-status', '--no-renames', ...args], signal)
    const [numstat, nameStatus, log] = await Promise.all([
      diffNumstat([frozen.base, frozen.head]),
      diffNameStatus([frozen.base, frozen.head]),
      this.git(cwd, ['log', `-${HISTORY_COMMITS}`, `--pretty=format:${LOG_FORMAT}`, `${frozen.tipBase}..${frozen.head}`], signal),
    ])
    const failed = [numstat, nameStatus, log].find(result => result.exitCode !== 0)
    if (failed !== undefined) {
      const detail = failed.stderr.length > 0 ? `: ${failed.stderr}` : ''
      return { ...emptyStats(cwd), error: `comparison failed (exit ${failed.exitCode})${detail}` }
    }
    const files = parseNameStatus(nameStatus.stdout, parseNumstat(numstat.stdout))

    let addedLines = 0
    let deletedLines = 0
    let addedFiles = 0
    let deletedFiles = 0
    let modifiedFiles = 0
    for (const file of files) {
      addedLines += file.addedLines
      deletedLines += file.deletedLines
      if (file.status === 'added') addedFiles += 1
      else if (file.status === 'deleted') deletedFiles += 1
      else modifiedFiles += 1
    }

    return {
      worktreePath: cwd, repoRoot: root, branch: range,
      referenceRange: { base: frozen.base, head: frozen.head },
      ahead: 0, behind: 0, detached: false,
      addedLines, deletedLines, addedFiles, deletedFiles, modifiedFiles,
      files, diff: '', commits: parseLog(log.stdout),
    }
  }

  /** Resolve only the selected file; historical objects never become live mentions. */
  @Remote('fileReference')
  async fileReference(worktreePath: string, request: ReferenceRequest, signal: AbortSignal): Promise<FileReference> {
    if (!request || typeof request.path !== 'string' || typeof request.deleted !== 'boolean'
      || !request.view || !['working', 'commit', 'compare'].includes(request.view.kind)) throw new Error('invalid file reference')
    const root = await this.repoRootOf(this.cwdOf(worktreePath), signal)
    if (root === null) throw new Error('repository unavailable')
    return resolveFileReference(root, request, args => this.git(root, args, signal))
  }

  /** Native menu paths already resolve against the gesture's live session directory. */
  @Remote('nativeFileLocation')
  async nativeFileLocation(path: string, signal: AbortSignal): Promise<NativeFileLocation | null> {
    return locateNativeFile(path, directory => this.repoRootOf(directory, signal))
  }

  /**
   * The session's EFFECTIVE worktree binding — its own, else the nearest bound
   * ancestor's — or nulls when neither exists. This is what the chip follows,
   * so a subagent session shows the worktree its conversation works in without
   * ever holding a binding of its own (plain-identifier params; signal last).
   */
  @Remote('sessionWorktree')
  async sessionWorktree(sessionId: string, signal: AbortSignal): Promise<{ worktreePath: string | null; name: string | null; inherited: boolean }> {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return { worktreePath: null, name: null, inherited: false }
    const file = await this.bindingsIo().load()
    const effective = resolveEffectiveBinding(sessionId, this.parentOf, id => file.bindings[id])
    return effective === undefined
      ? { worktreePath: null, name: null, inherited: false }
      : { worktreePath: effective.binding.worktreePath, name: effective.binding.name, inherited: effective.inherited }
  }

  /**
   * Create (or reuse) a git worktree under `<repoRoot>/.agents/worktrees/`
   * and bind the session to it.
   *
   * The name is the identity — the directory — and the default branch.
   * branchName (optional) splits the two for the one spelling the name can
   * never express: a slash branch (`feature/foo` is a legal ref and an
   * impossible Windows directory). It applies to a FRESH create only — a
   * reused worktree keeps its own branch, and the hint says so when an
   * explicit request was set aside. An illegal branchName is refused, never
   * substituted: a branch is semantic in a way a directory label is not.
   * @param sessionId - session to bind to the worktree.
   * @param repoPath - caller's directory, used to locate the repository.
   * @param name - worktree name (directory + default branch), sanitized;
   * auto-generated when omitted or illegal.
   * @param branchName - branch for a fresh create; defaults to the name.
   * @param signal - abort signal.
   */
  @Remote('worktreeEnter')
  async worktreeEnter(sessionId: string, repoPath: string, name: string | undefined, branchName: string | undefined, signal: AbortSignal): Promise<WorktreeOpResult> {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return { ok: false, error: 'sessionId is required' }
    const cwd = typeof repoPath === 'string' && repoPath.length > 0 ? repoPath.replace(/\\/g, '/') : process.cwd()
    const repoRoot = await this.repoRootOf(cwd, signal)
    if (repoRoot === null) {
      const probe = await this.git(cwd, ['rev-parse', '--show-toplevel'], signal)
      return { ok: false, error: `not a git repository${probe.stderr.length > 0 ? `: ${probe.stderr}` : ''}` }
    }
    const wtName = sanitizeName(name, () => randomHex(6))
    const dir = worktreeDir(repoRoot, wtName)
    // A cancelled `add`, a crashed host, or a worktree directory deleted by hand all
    // leave a registration git keeps reporting (flagged `prunable`, which the list
    // parser does not read). Prune FIRST so the list below describes what is really
    // on disk — otherwise a stale entry passes for a reusable worktree and the
    // session binds to a directory that no longer exists.
    await this.git(repoRoot, ['worktree', 'prune'], signal)
    // A registered worktree already lives at the target directory -> reuse it,
    // whatever made it. The match is on real paths, not strings: junctions
    // (`.agents/worktrees` pointing at `.claude/worktrees`) and the spelling a
    // foreign tool registered under all collapse to the same directory, and
    // the worktree keeps ITS OWN branch — only the binding is new.
    const existing = await findRegisteredWorktree(
      parseWorktreeList((await this.git(repoRoot, ['worktree', 'list', '--porcelain'], signal)).stdout),
      dir,
      realpath,
    )
    // Branch point, read BEFORE `add` so a fresh worktree records exactly where it
    // started. Reuse paths recover it with merge-base instead (theirs is historical).
    const headBefore = (await this.git(repoRoot, ['rev-parse', 'HEAD'], signal)).stdout.trim()
    // The branch the session actually lands on: the reused worktree's own branch,
    // branchName when the caller asked for one (slashes allowed — a branch can
    // spell what a directory cannot), else the name VERBATIM — no forced prefix.
    const choice = resolveEnterBranch(wtName, branchName, existing?.branch)
    if (!choice.ok) return { ok: false, error: choice.error }
    const branch = choice.branch
    let reusedWorktree = false
    let reusedBranch = false
    let baseCommit: string | undefined
    if (existing === undefined) {
      const add = await this.git(repoRoot, ['worktree', 'add', '-b', branch, dir], signal)
      if (add.exitCode === 0) {
        baseCommit = headBefore.length > 0 ? headBefore : undefined
      } else {
        // `git worktree remove` keeps the branch (it may carry unmerged
        // commits), so a re-enter after remove finds the name present as a
        // branch: verify the ref and check the existing branch out instead
        // of failing on `-b`.
        const verified = await this.git(repoRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], signal)
        if (verified.exitCode !== 0) {
          return { ok: false, error: `git worktree add failed (exit ${add.exitCode})${add.stderr.length > 0 ? `: ${add.stderr}` : ''}` }
        }
        const retry = await this.git(repoRoot, ['worktree', 'add', dir, branch], signal)
        if (retry.exitCode !== 0) {
          return { ok: false, error: `git worktree add failed (exit ${retry.exitCode})${retry.stderr.length > 0 ? `: ${retry.stderr}` : ''}` }
        }
        reusedBranch = true
      }
    } else {
      reusedWorktree = true
    }
    if (baseCommit === undefined) {
      // Reused worktree or branch: its real branch point is historical, so take the
      // merge base with the repo's current HEAD. A failure leaves the field absent.
      const merged = await this.git(repoRoot, ['merge-base', branch, 'HEAD'], signal)
      if (merged.exitCode === 0) baseCommit = merged.stdout.trim() || undefined
    }
    await this.withBindings(async io => {
      const file = await io.load()
      const binding: WorktreeBinding = {
        repoRoot, worktreePath: dir, name: wtName, enteredAt: new Date().toISOString(),
        branch,
        ...baseCommit === undefined ? {} : { baseCommit },
      }
      file.bindings[sessionId] = binding
      await io.save(file)
      this.bindingMirror.set(sessionId, binding)
      this.changes.bindingsChanged()
    })
    // Relative to the SESSION cwd, not the repository root: a session opened
    // at a subdirectory reaches the worktree through `..`, and the bare
    // `.agents/worktrees/<name>` would send its file tools into the main tree.
    const rel = worktreeRel(cwd, dir)
    return {
      ok: true, worktreePath: dir, branch,
      hint: `Session bound to worktree "${wtName}" (branch ${branch}) at ${rel}/. For shell commands pass workdir "${rel}" (per-call workdir is supported and resolved against the session cwd); for file tools use paths relative to the session cwd prefixed with ${rel}/. Call worktree_exit to unbind.${reusedWorktree ? ` Note: reused the worktree already registered there; its branch ${branch} was kept.` : ''}${choice.branchOverridden ? ` Note: requested branch ${branchName} was not used; the reused worktree keeps its branch ${branch}.` : ''}${reusedBranch ? ` Note: reused existing branch ${branch} (carries its prior commits).` : ''}`,
    }
  }

  /** Unbind the session's worktree; with remove=true, delete a clean worktree from disk. */
  @Remote('worktreeExit')
  async worktreeExit(sessionId: string, remove: boolean | undefined, signal: AbortSignal): Promise<WorktreeOpResult> {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return { ok: false, error: 'sessionId is required' }
    // The whole load→save span runs under the binding mutex: a concurrent enter
    // must not save a file that still contains this session's binding.
    return this.withBindings(async io => {
      const file = await io.load()
      const binding = file.bindings[sessionId]
      if (binding === undefined) {
        // A subagent CAN see a worktree in its status while holding no binding
        // of its own (it works under its parent's). Naming that here keeps the
        // model from retrying an exit that cannot succeed.
        const inherited = resolveEffectiveBinding(sessionId, this.parentOf, id => file.bindings[id])
        return inherited === undefined
          ? { ok: false, error: 'no worktree binding for this session' }
          : { ok: false, error: 'this session has no binding of its own; its worktree is entered by a parent session — ask the parent session to call worktree_exit' }
      }
      if (remove === true) {
        const status = await this.git(binding.worktreePath, ['status', '--porcelain'], signal)
        if (status.exitCode !== 0) {
          return { ok: false, error: `cannot inspect worktree (exit ${status.exitCode})${status.stderr.length > 0 ? `: ${status.stderr}` : ''}` }
        }
        if (status.stdout.trim().length > 0) {
          return { ok: false, error: 'worktree has uncommitted changes; commit or stash first, or call worktree_exit without remove to keep it' }
        }
        const rm = await this.git(binding.repoRoot, ['worktree', 'remove', binding.worktreePath], signal)
        if (rm.exitCode !== 0) {
          return { ok: false, error: `git worktree remove failed (exit ${rm.exitCode})${rm.stderr.length > 0 ? `: ${rm.stderr}` : ''}` }
        }
      }
      delete file.bindings[sessionId]
      await io.save(file)
      this.changes.bindingsChanged()
      this.bindingMirror.delete(sessionId)
      return { ok: true, worktreePath: binding.worktreePath, hint: remove === true ? 'Worktree removed and binding cleared.' : 'Binding cleared; worktree kept on disk.' }
    })
  }

  /**
   * The session's binding, every worktree of the surrounding repo, and every
   * local branch (all empty when unbound and outside a repo).
   *
   * Worktrees and branches are BOTH reported because they answer different
   * questions: a worktree can be viewed as a working tree, while a branch with
   * no worktree has no directory to read and can only be browsed or compared.
   *
   * Branches come back most-recently-committed first. With hundreds of them the
   * order is what makes the list usable — the handful anyone is working on sit
   * at the top, so the picker is useful before a single character is typed.
   *
   * Remote-tracking branches with no local counterpart ride along for the
   * branch switcher, and so does the main worktree's path: the switcher is
   * offered only there, and a detached main worktree — which the worktree
   * list drops — is still that place.
   * @param sessionId - session whose effective binding is looked up.
   * @param repoPath - caller's directory, used when the session is unbound.
   * @param signal - abort signal.
   * @returns the effective binding (with whether an ancestor lent it), the
   * repository's worktrees, its local branches, the remote-only branches, the
   * main worktree's path (null outside a repo or for a bare one), and the
   * repository root the list was read at — the session's own tree, spelled as
   * the list spells it, for a session opened at a subdirectory.
   */
  @Remote('worktreeStatus')
  async worktreeStatus(sessionId: string, repoPath: string, fresh: boolean | undefined, signal: AbortSignal): Promise<{ binding: WorktreeBinding | null; bindingInherited: boolean; bindingMissing: boolean; worktrees: WorktreeEntry[]; branches: string[]; branchesTruncated: boolean; remoteBranches: string[]; remoteBranchesTruncated: boolean; mainWorktreePath: string | null; repoRoot: string | null }> {
    const file = await this.bindingsIo().load()
    const effective = typeof sessionId === 'string' && sessionId.length > 0
      ? resolveEffectiveBinding(sessionId, this.parentOf, id => file.bindings[id])
      : undefined
    const binding = effective?.binding ?? null
    const bindingInherited = effective?.inherited ?? false
    const bindingMissing = binding !== null && await this.missingBindingDirectory(binding.worktreePath)
    // Unbound: list the CALLER's repo. Falling back to the host's launch directory
    // would answer about whatever directory dsh was started in, not this session's.
    const caller = typeof repoPath === 'string' && repoPath.length > 0 ? repoPath.replace(/\\/g, '/') : process.cwd()
    const cwd = binding?.repoRoot ?? caller
    const directory = await canonicalDirectory(cwd)
    const resolved = this.changes.isRepository(directory) ? directory : await this.repoRootOf(cwd, signal)
    const root = resolved === null ? null : await canonicalDirectory(resolved)
    if (root === null) return { binding, bindingInherited, bindingMissing, worktrees: [], branches: [], branchesTruncated: false, remoteBranches: [], remoteBranchesTruncated: false, mainWorktreePath: null, repoRoot: null }
    const { complete: _complete, ...branchesList } = await this.branchReads.get(root, () => this.changes.version(root, true), fresh !== false, signal,
      lifetime => this.readRepositoryBranches(root, lifetime))
    return { binding, bindingInherited, bindingMissing, ...branchesList, repoRoot: root }
  }

  @Remote('clearMissingWorktreeBinding')
  async clearMissingWorktreeBinding(sessionId: string, expectedPath: string, enteredAt: string, signal: AbortSignal): Promise<boolean> {
    if (typeof sessionId !== 'string' || typeof expectedPath !== 'string') return false
    return this.withBindings(async io => {
      const file = await io.load()
      const binding = Object.hasOwn(file.bindings, sessionId) ? file.bindings[sessionId] : undefined
      if (binding?.worktreePath !== expectedPath || binding.enteredAt !== enteredAt
        || !await this.missingBindingDirectory(expectedPath)) return false
      signal.throwIfAborted()
      delete file.bindings[sessionId]
      await io.save(file)
      this.bindingMirror.delete(sessionId)
      this.changes.bindingsChanged()
      return true
    })
  }

  private async missingBindingDirectory(path: string): Promise<boolean> {
    try {
      return !(await stat(path)).isDirectory()
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      return code === 'ENOENT' || code === 'ENOTDIR'
    }
  }

  @Remote('searchBranches')
  async searchBranches(worktreePath: string, query: string, signal: AbortSignal): Promise<RepositoryBranches | null> {
    if (typeof query !== 'string') return null
    const needle = query.trim()
    if (needle === '') return null
    const root = await this.rootedDirOf(worktreePath, signal)
    const key = JSON.stringify([root, needle])
    const result = await this.branchReads.get(key, () => this.changes.version(root, true), false, signal,
      lifetime => this.readRepositoryBranches(root, lifetime, needle))
    return result.complete ? result : null
  }

  private async readRepositoryBranches(root: string, signal: AbortSignal, query = ''): Promise<RepositoryBranches> {
    const [listed, named, remote] = await Promise.all([
      this.git(root, ['worktree', 'list', '--porcelain'], signal),
      this.git(root, ['branch', '--sort=-committerdate', '--format=%(refname:short)'], signal),
      this.git(root, ['branch', '-r', '--sort=-committerdate', '--format=%(refname:short)'], signal),
    ])
    const names = (stdout: string): string[] => stdout.split('\n').map(line => line.trim()).filter(line => line.length > 0)
    const all = names(named.stdout)
    const matches = (refs: readonly string[]): readonly string[] => {
      if (query === '') return refs
      const needle = query.toLowerCase()
      const filtered = refs.filter(ref => ref.toLowerCase().includes(needle))
      const exact = filtered.indexOf(query)
      if (exact > 0) filtered.unshift(...filtered.splice(exact, 1))
      return filtered
    }
    const { branches, branchesTruncated } = capBranches(matches(all), BRANCH_LIST_CAP)
    // Filtered against EVERY local branch, not the capped list: a remote
    // branch whose local twin fell past the cap is still not remote-only.
    const remoteOnly = capBranches(matches(remoteOnlyBranches(names(remote.stdout), all)), BRANCH_LIST_CAP)
    return {
      worktrees: parseWorktreeList(listed.stdout),
      branches,
      branchesTruncated,
      remoteBranches: remoteOnly.branches,
      remoteBranchesTruncated: remoteOnly.branchesTruncated,
      mainWorktreePath: mainWorktreePath(listed.stdout),
      complete: listed.exitCode === 0 && named.exitCode === 0 && remote.exitCode === 0,
    }
  }

  /**
   * The styling that applies to a directory: its project's, and the global one.
   *
   * Both are returned rather than one resolved entry, because the menu edits
   * each scope separately and has to show what each currently holds. Resolution
   * — project wins — belongs to the client that renders it.
   * @param worktreePath - directory whose repository identifies the project.
   * @param signal - abort signal.
   * @returns the two scopes' entries (null when unset) and the resolved repo root.
   */
  @Remote('styleGet')
  async styleGet(worktreePath: string, signal: AbortSignal): Promise<{ project: StyleEntry | null; global: StyleEntry | null; repoRoot: string | null }> {
    const file = await this.styleIo().load()
    const root = await this.repoRootFor(worktreePath, signal)
    return {
      project: root === null ? null : file.projects[root] ?? null,
      global: isBlankEntry(file.global) ? null : file.global,
      repoRoot: root,
    }
  }

  /**
   * Replace one scope's styling.
   *
   * A blank entry deletes the scope's record instead of storing an empty one: a
   * stored blank project entry is indistinguishable from "cleared" to a reader,
   * but it would still shadow the global scope.
   * @param worktreePath - directory whose repository identifies the project.
   * @param scope - `project` or `global`.
   * @param entry - the styling to store; anything invalid in it is dropped.
   * @param signal - abort signal.
   * @returns whether it was stored, with the reason when it was not.
   */
  @Remote('styleSet')
  async styleSet(worktreePath: string, scope: string, entry: unknown, signal: AbortSignal): Promise<{ ok: boolean; error?: string }> {
    if (scope !== 'project' && scope !== 'global') return { ok: false, error: `unknown scope "${String(scope)}"` }
    const clean = sanitizeEntry(entry)
    const root = scope === 'project' ? await this.repoRootFor(worktreePath, signal) : null
    if (scope === 'project' && root === null) return { ok: false, error: 'not inside a git repository' }
    return this.withStyle(async io => {
      const file = await io.load()
      const projects = { ...file.projects }
      if (scope === 'project' && root !== null) {
        if (isBlankEntry(clean)) delete projects[root]
        else projects[root] = clean
      }
      await io.save({ v: 1, global: scope === 'global' ? clean : file.global, projects })
      return { ok: true }
    })
  }

  /* ------------------------------- write ops ------------------------------- */

  /**
   * Where the current branch stands against its upstream.
   *
   * @param worktreePath - directory to read; empty falls back to the host cwd.
   * @param signal - abort signal.
   * @returns the branch, its upstream, and the divergence in commits.
   */
  @Remote('syncStatus')
  async syncStatus(worktreePath: string, signal: AbortSignal): Promise<Tracking & { hasRemote: boolean }> {
    const root = await this.rootedDirOf(worktreePath, signal)
    return this.syncReads.get(root, () => this.changes.version(root, true), false, signal, async lifetime => {
      const [branch, remotes] = await Promise.all([
        this.readTracking(root, lifetime),
        this.git(root, ['remote'], lifetime),
      ])
      lifetime.throwIfAborted()
      return syncStatusOf(branch, remotes)
    })
  }

  private async readTracking(root: string, signal: AbortSignal): Promise<{ tracking: Tracking; localBranch: boolean; error?: string }> {
    const head = await this.git(root, ['symbolic-ref', '-q', 'HEAD'], signal)
    if (head.exitCode !== 0) {
      const detached = head.exitCode === 1 && head.stderr === ''
      return {
        tracking: parseTracking(detached ? '## HEAD (no branch)' : ''), localBranch: false,
        ...detached ? {} : { error: head.stderr || `git symbolic-ref failed (exit ${head.exitCode})` },
      }
    }
    const ref = head.stdout.trim()
    const result = await this.git(root, ['for-each-ref', '--format=%(refname)%00%(upstream:short)%00%(upstream:track)', ref], signal)
    // for-each-ref also matches descendants of a missing ref. Only use the
    // exact row so an unborn branch keeps its own name.
    const row = result.stdout.split(/\r?\n/).find(line => line.startsWith(`${ref}\0`))
    const [, upstream, counts] = row?.split('\0') ?? []
    const name = ref.replace(/^refs\/heads\//, '')
    const suffix = upstream ? `...${upstream}${counts ? ` ${counts}` : ''}` : ''
    return {
      tracking: parseTracking(`## ${name}${suffix}`), localBranch: result.exitCode === 0 && ref.startsWith('refs/heads/'),
      ...result.exitCode === 0 ? {} : { error: result.stderr || `git for-each-ref failed (exit ${result.exitCode})` },
    }
  }

  /**
   * Add paths to the index.
   * @param worktreePath - directory the session opened; git runs at its repository root.
   * @param paths - repository-relative paths; an empty list is refused rather
   *                than turned into a whole-tree `git add`.
   * @param signal - abort signal.
   */
  @Remote('stage')
  async stage(worktreePath: string, paths: readonly string[], signal: AbortSignal): Promise<GitOpResult> {
    // The repository root: `git add` resolves its pathspecs against the cwd,
    // and from a subdirectory a repository-relative path dies with
    // "pathspec did not match any files" (repo-root.ts).
    const root = await this.rootedDirOf(worktreePath, signal)
    return this.writeOp(root, () => stageArgv(asPathList(paths)), signal)
  }

  /**
   * Remove paths from the index, leaving the working tree untouched.
   * @param worktreePath - directory the session opened; git runs at its repository root.
   * @param paths - repository-relative paths.
   * @param signal - abort signal.
   */
  @Remote('unstage')
  async unstage(worktreePath: string, paths: readonly string[], signal: AbortSignal): Promise<GitOpResult> {
    // Same rule as `stage` — the pathspecs are repository-relative.
    const root = await this.rootedDirOf(worktreePath, signal)
    return this.writeOp(root, () => unstageArgv(asPathList(paths)), signal)
  }

  /**
   * What discarding this file WOULD do, without doing it.
   *
   * The confirmation has to state the real consequence, and only git knows it:
   * the drawer's file list may lag a just-completed write, and the difference between "this
   * goes back to its committed content" and "this file leaves the disk and
   * cannot come back" is exactly the difference the reader is being asked
   * about. So the dialog is built from this, read fresh, rather than from the
   * row that was clicked.
   * @param worktreePath - directory the session opened; git runs at its repository root.
   * @param path - repository-relative path, as the drawer lists it.
   * @param signal - abort signal.
   * @returns the effect and whether it is irreversible; `effect` is absent when
   *          git reports nothing to discard for that path.
   */
  @Remote('discardPlan')
  async discardPlan(worktreePath: string, path: string, signal: AbortSignal): Promise<{
    effect?: DiscardEffect
    irreversible?: boolean
    previousPath?: string
    error?: string
  }> {
    // The repository root — the plan's argv and delete paths are
    // repository-relative (repo-root.ts).
    const root = await this.rootedDirOf(worktreePath, signal)
    let plan: DiscardPlan | null
    try {
      plan = await this.planDiscard(root, path, signal)
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
    if (plan === null) return {}
    // JSON-safe: an absent previousPath is an omitted key, never `undefined`.
    return plan.previousPath !== undefined
      ? { effect: plan.effect, irreversible: plan.irreversible, previousPath: plan.previousPath }
      : { effect: plan.effect, irreversible: plan.irreversible }
  }

  /**
   * Take one file back to its committed state.
   *
   * The plan is re-derived here from a fresh `git status`, so a client that
   * mislabels a tracked file as untracked cannot talk the host into deleting
   * it. `expectedEffect` is what the reader was shown and agreed to: if the
   * file changed underneath the dialog — staged, edited, reverted by someone
   * else — the freshly derived effect no longer matches and nothing is done.
   * @param worktreePath - directory the session opened; git runs at its repository root.
   * @param path - repository-relative path, as the drawer lists it.
   * @param expectedEffect - the effect the confirmation stated; blank skips
   *                         the agreement check, which only the reversible
   *                         `recover` path takes (it shows no dialog).
   * @param signal - abort signal.
   * @returns the operation result, with the effect actually carried out.
   */
  @Remote('discardFile')
  async discardFile(worktreePath: string, path: string, expectedEffect: string | undefined, signal: AbortSignal): Promise<GitOpResult & { effect?: DiscardEffect }> {
    // The repository root, resolved ONCE for the plan and the steps alike:
    // every step's argv and delete path came out of a whole-tree porcelain
    // status, so they are repository-relative (repo-root.ts).
    const root = await this.rootedDirOf(worktreePath, signal)
    let plan: DiscardPlan | null
    try {
      plan = await this.planDiscard(root, path, signal)
    } catch (error) {
      return { ok: false, failure: 'unknown', error: error instanceof Error ? error.message : String(error) }
    }
    // Nothing to discard is not a failure: the row was stale, and the tree the
    // client refreshes onto will simply no longer carry it.
    if (plan === null) return { ok: true }
    if (typeof expectedEffect === 'string' && expectedEffect.length > 0 && expectedEffect !== plan.effect) {
      return {
        ok: false,
        failure: 'unknown',
        error: `this file changed since you were asked (now: ${plan.effect}); nothing was done`,
      }
    }

    for (const step of plan.steps) {
      if (step.kind === 'git') {
        // Literal pathspecs, the condition `planDiscard` plans under: the
        // pathspec after `--` is compared to names byte for byte, so a
        // leading dash or a glob character in a name is just a character.
        const result = await this.git(root, ['--literal-pathspecs', ...step.argv], signal)
        const failure = classifyFailure(result.exitCode, result.stderr, result.stdout)
        if (failure !== null) {
          return { ok: false, failure, error: (result.stderr || result.stdout).trim().slice(-1000) }
        }
        continue
      }
      try {
        await removePathInside(root, step.path)
      } catch (error) {
        return { ok: false, failure: 'unknown', error: error instanceof Error ? error.message : String(error) }
      }
    }
    return { ok: true, effect: plan.effect }
  }

  /**
   * Read the worktree's status and plan for one path.
   *
   * The status is the WHOLE tree's, deliberately: git pairs a deletion with an
   * addition to see a rename, and a pathspec that admits only one of the pair
   * reports `D` plus `??` instead — which plans as "restore one, DELETE the
   * other" where the truth is "undo the rename".
   */
  private async planDiscard(root: string, path: string, signal: AbortSignal): Promise<DiscardPlan | null> {
    // The traversal rule, not the dash rule: every git step of the plan runs
    // after `--` under `--literal-pathspecs` (see `discardFile`), so a file
    // git names `-diff.txt` is planned for like any other.
    if (typeof path !== 'string' || !isSafeFsRelativePath(path)) {
      throw new Error(`unsafe path argument: ${JSON.stringify(path)}`)
    }
    // Runs at the repository root the caller resolved: the plan's paths
    // must agree with the directory its steps execute in, and with the
    // client's `path`, which the drawer lists repository-relative.
    const status = await this.git(root, ['status', '--porcelain=v1', '--untracked-files=all'], signal)
    if (status.exitCode !== 0) {
      throw new Error((status.stderr || status.stdout).trim().slice(-1000) || 'git status failed')
    }
    return planFromStatus(status.stdout, path, true)
  }

  /** Preview the individual file effects under a folder. */
  @Remote('discardFolderPlan')
  async discardFolderPlan(worktreePath: string, folder: string, signal: AbortSignal): Promise<FolderDiscardAnswer> {
    try {
      const root = await this.rootedDirOf(worktreePath, signal)
      return await previewFolderDiscard(root, folder, argv => this.git(root, argv, signal), signal)
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }

  private readonly folderDiscards = new Set<string>()

  /** Apply a previously previewed folder plan, checking it before any writes. */
  @Remote('discardFolder')
  async discardFolder(worktreePath: string, folder: string, token: string, signal: AbortSignal): Promise<GitOpResult> {
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return { ok: false, failure: 'invalid', error: 'Expected a folder roll back preview' }
    try {
      const root = await this.rootedDirOf(worktreePath, signal)
      if (this.folderDiscards.has(root)) return { ok: false, failure: 'unknown', error: 'A folder rollback is already running' }
      this.folderDiscards.add(root)
      try {
        await runFolderDiscard(root, folder, token, (argv, indexFile) =>
          this.git(root, argv, signal, undefined, undefined, indexFile === undefined ? {} : { GIT_INDEX_FILE: indexFile }), signal)
        return { ok: true }
      } finally {
        this.folderDiscards.delete(root)
      }
    } catch (error) {
      return { ok: false, failure: 'unknown', error: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * Commit what is in the index.
   * @param worktreePath - directory to run in.
   * @param message - commit message, used verbatim; blank is refused.
   * @param amend - replace the previous commit rather than adding one.
   * @param signal - abort signal.
   */
  @Remote('commit')
  async commit(worktreePath: string, message: string, amend: boolean | undefined, signal: AbortSignal): Promise<GitOpResult> {
    // No pathspec in this argv — the session's own directory suffices.
    return this.writeOp(this.cwdOf(worktreePath), () => commitArgv(String(message ?? ''), amend === true), signal)
  }

  /**
   * Update remote-tracking refs without touching the working tree.
   * @param worktreePath - directory to run in.
   * @param signal - abort signal.
   * @returns the operation result, plus the divergence the fetch revealed.
   */
  @Remote('fetch')
  async fetch(worktreePath: string, signal: AbortSignal): Promise<GitOpResult & { tracking?: Tracking }> {
    const cwd = this.cwdOf(worktreePath)
    const result = await this.writeOp(cwd, () => fetchArgv(), signal, NETWORK_GRACE_MS)
    if (!result.ok) return result
    // The point of fetching is the count it produces, so report it in the same
    // round trip rather than making the client ask again.
    const { tracking } = await this.readTracking(cwd, signal)
    return { ...result, tracking }
  }

  /**
   * Integrate the upstream's commits.
   * @param worktreePath - directory to run in.
   * @param mode - `ff-only` (default), `rebase`, or `merge`. Always explicit, so
   *               the button's label is what actually runs.
   * @param signal - abort signal.
   */
  @Remote('pull')
  async pull(worktreePath: string, mode: string | undefined, signal: AbortSignal): Promise<GitOpResult> {
    const chosen: PullMode = mode === 'rebase' || mode === 'merge' ? mode : 'ff-only'
    return this.writeOp(this.cwdOf(worktreePath), () => pullArgv(chosen), signal, NETWORK_GRACE_MS)
  }

  /**
   * Publish the current branch.
   *
   * Never forces. A rejected push means the remote holds commits this branch
   * does not, and the answer to that is to pull, not to overwrite somebody's
   * work — the failure is classified as `diverged` so the drawer can say so.
   * @param worktreePath - directory to run in.
   * @param signal - abort signal.
   */
  @Remote('push')
  async push(worktreePath: string, signal: AbortSignal): Promise<GitOpResult> {
    const cwd = this.cwdOf(worktreePath)
    const { tracking } = await this.readTracking(cwd, signal)
    if (tracking.detached) return { ok: false, failure: 'unknown', error: 'HEAD is detached; nothing to push' }
    if (tracking.branch.length === 0) return { ok: false, failure: 'unknown', error: 'no branch to push' }
    if (tracking.upstream !== null) return this.writeOp(cwd, () => pushArgv(tracking.branch, null), signal, NETWORK_GRACE_MS)
    // A first push names its remote, and `origin` is only a convention of
    // `git clone`: the branch's own push config, then the repository's, then
    // its remotes decide (`pushRemote`). `--get` exits 1 for an unset key
    // with empty stdout, which is the "unset" spelling `pushRemote` reads.
    const [remotes, branchRemote, pushDefault] = await Promise.all([
      this.git(cwd, ['remote'], signal),
      this.git(cwd, ['config', '--get', `branch.${tracking.branch}.pushRemote`], signal),
      this.git(cwd, ['config', '--get', 'remote.pushDefault'], signal),
    ])
    const configured = branchRemote.stdout.trim() || pushDefault.stdout.trim()
    const chosen = pushRemote(remotes.stdout.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0), configured)
    if (!chosen.ok) return { ok: false, failure: 'unknown', error: chosen.error }
    return this.writeOp(cwd, () => pushArgv(tracking.branch, chosen.remote), signal, NETWORK_GRACE_MS)
  }

  /**
   * Check out another branch in the MAIN worktree.
   *
   * Refused anywhere else, on the host and not only in what the client shows:
   * a linked worktree is the agent's — it entered it and holds the branch the
   * session works on — and moving that branch from a header menu would pull
   * the tree out from under a running turn. Ask the agent instead.
   *
   * Never forces. Clean-merging local edits ride along the way `git switch`
   * carries them by default; edits the target would overwrite make git refuse,
   * and that refusal reaches the drawer as `dirty`. A branch another worktree
   * has checked out is refused by git too, in its own words.
   * @param worktreePath - directory to run in; must sit in the main worktree.
   * @param branch - the local branch to end up on.
   * @param track - for a branch that exists only on a remote, the remote ref
   *                (`origin/<branch>`) the new local branch tracks; omit for
   *                a branch that already exists locally.
   * @param signal - abort signal.
   */
  @Remote('switchBranch')
  async switchBranch(worktreePath: string, branch: string, track: string | undefined, signal: AbortSignal): Promise<GitOpResult> {
    if (!isRefName(branch)) return { ok: false, failure: 'invalid', error: `not a branch name: ${JSON.stringify(branch)}` }
    const remote = typeof track === 'string' && track.length > 0 ? track : undefined
    if (remote !== undefined && !isRefName(remote)) return { ok: false, failure: 'invalid', error: `not a remote ref: ${JSON.stringify(remote)}` }
    const dir = await this.rootedDirOf(worktreePath, signal)
    if (!await isMainWorktree((cwd, argv) => this.git(cwd, argv, signal), dir)) {
      return { ok: false, failure: 'invalid', error: 'branches are switched from the main worktree only; in a worktree, ask the agent to switch' }
    }
    return this.writeOp(dir, () => switchArgv(branch, remote), signal)
  }

  /** Shared shape for every write op: run it, classify what went wrong.
   *
   * Takes the DIRECTORY to run in, already resolved: callers carrying
   * repository-relative pathspecs pass the rooted directory
   * ({@link GitWorkbenchService.rootedDirOf}); pathspec-free operations may
   * pass the session's own directory.
   */
  private async writeOp(
    dir: string,
    build: () => readonly string[],
    signal: AbortSignal,
    graceMs?: number,
  ): Promise<GitOpResult> {
    let argv: readonly string[]
    try {
      argv = build()
    } catch (error) {
      // A rejected argument never reaches git. This is the path an empty path
      // list or a blank commit message takes.
      return { ok: false, failure: 'unknown', error: error instanceof Error ? error.message : String(error) }
    }
    // An explicit grace override means the op waits on a remote (fetch, pull,
    // push): it buys no runtime deadline. Local writes — stage, commit,
    // switch — run with the default grace and the deadline like every read.
    const result = await this.git(dir, argv, signal, graceMs, graceMs === undefined ? GIT_RUNTIME_MS : Infinity)
    const failure = classifyFailure(result.exitCode, result.stderr, result.stdout)
    if (failure === null) return { ok: true, output: result.stdout.trim().slice(-1000) }
    // The classification is a hint; the real text rides along beside it, because
    // "unknown" has to stay actionable.
    return { ok: false, failure, error: (result.stderr || result.stdout).trim().slice(-1000) }
  }

  /** A directory argument, falling back to the host's own cwd. */
  private cwdOf(worktreePath: string | undefined): string {
    return typeof worktreePath === 'string' && worktreePath.length > 0 ? worktreePath : process.cwd()
  }

  /**
   * @param worktreePath - a directory, or an empty value for the host's cwd.
   * @param signal - abort signal.
   * @returns the enclosing repository root, or null outside a repository.
   */
  private repoRootFor(worktreePath: string, signal: AbortSignal): Promise<string | null> {
    const cwd = typeof worktreePath === 'string' && worktreePath.length > 0 ? worktreePath.replace(/\\/g, '/') : process.cwd()
    return this.repoRootOf(cwd, signal)
  }

  /** Style-file IO, mirroring {@link bindingsIo}. */
  private styleIo(): StyleFileIo {
    const path = stylePath(homedir())
    return {
      path,
      load: (): Promise<StyleFile> => loadStyle(async p => readFile(p, 'utf8'), path),
      save: (file: StyleFile): Promise<void> =>
        saveJsonAtomic(async d => { await mkdir(d, { recursive: true }) }, async (p, s) => { await writeFile(p, s, 'utf8') }, async (from, to) => { await rename(from, to) }, path, file),
    }
  }

  /** Tail of the promise chain that serializes style-file critical sections. */
  private styleQueue: Promise<unknown> = Promise.resolve()

  /** Run a style load→save section to completion before the next starts, so two
   *  scopes saved at once cannot overwrite each other. */
  private withStyle<T>(section: (io: StyleFileIo) => Promise<T>): Promise<T> {
    const run = this.styleQueue.then(() => section(this.styleIo()))
    this.styleQueue = run.then(() => undefined, () => undefined)
    return run
  }

  /** Binding-file IO as injected dependencies, so tests can substitute readers/writers later. */
  private bindingsIo(): BindingsFileIo {
    const path = bindingsPath(homedir())
    return {
      path,
      load: (): Promise<BindingsFile> =>
        loadBindings(async p => readFile(p, 'utf8'), path),
      save: (file: BindingsFile): Promise<void> =>
        saveBindings(async d => { await mkdir(d, { recursive: true }) }, async (p, s) => { await writeFile(p, s, 'utf8') }, async (from, to) => { await rename(from, to) }, path, file),
    }
  }

  /** Tail of the promise chain that serializes binding-file critical sections. */
  private bindingsQueue: Promise<unknown> = Promise.resolve()

  /** Run a load→save critical section to completion before the next one starts (single host
   *  process); a failing section rejects to its caller without breaking the chain. */
  private withBindings<T>(section: (io: BindingsFileIo) => Promise<T>): Promise<T> {
    const run = this.bindingsQueue.then(() => section(this.bindingsIo()))
    this.bindingsQueue = run.then(() => undefined, () => undefined)
    return run
  }

  /** Resolve the repo root for a directory (null when not a git repo). Always forward slashes. */
  private repoRootOf(cwd: string, signal: AbortSignal): Promise<string | null> {
    return resolveRepoRoot((dir, argv) => this.git(dir, argv, signal), cwd)
  }

  /**
   * The directory to run git in and join paths against for a session's
   * `worktreePath`: the repository ROOT, falling back to the directory
   * itself outside a repository (the caller's own git run then fails the
   * way it always did, and that error is the honest one to show).
   *
   * The drawer's paths are repository-relative — porcelain status and
   * `--numstat` print them that way wherever they run — while pathspecs,
   * `:path` revisions, `hash-object` arguments and `join(dir, path)` all
   * resolve against the directory a command runs in. Those two halves only
   * agree at the root, so every method that carries a path runs there.
   * `repo-root.ts` tells the whole story, with the probes that caught it.
   */
  private async rootedDirOf(worktreePath: string | undefined, signal: AbortSignal): Promise<string> {
    const cwd = await canonicalDirectory(this.cwdOf(worktreePath))
    if (this.changes.isRepository(cwd)) return cwd
    // Join concurrent first reads before the watcher is ready. No root is
    // retained across calls, so a later git init can still change the answer.
    return this.rootReads.get(cwd, () => undefined, false, signal, async lifetime =>
      canonicalDirectory(await rootedDir((dir, argv) => this.git(dir, argv, lifetime), cwd)))
  }

  /**
   * Spawn `git <args>` in cwd with piped stdio; drains both streams and returns
   * full stdout. Never throws.
   *
   * Every call runs with credential prompting disabled, reads included. stdin is
   * ignored, which does not turn a prompt into an error — it turns it into a
   * wait nobody can end, inside the host process. A read never needs a prompt,
   * so switching them off costs nothing and closes the hang for fetch and push.
   * @param graceMs - override for network operations, which wait on a remote
   *                  rather than on the disk.
   */
  private async git(cwd: string, argv: readonly string[], signal: AbortSignal, graceMs = 30_000, runtimeMs: number = GIT_RUNTIME_MS, env: Readonly<Record<string, string>> = {}): Promise<GitResult> {
    // Compose the caller's abort with the runtime deadline: the subprocess
    // layer reacts to aborts but owns no deadline of its own, so without this
    // a wedged read ran until the browser disconnected. Whichever fires
    // first aborts the spawn.
    const deadline = runtimeDeadline(signal, runtimeMs, hostTimer)
    try {
      const handle = this.ctx.subprocess.spawn({
        // core.quotepath=false on EVERY call: with the default on, git octal-
        // escapes non-ASCII paths, which JSON unescaping cannot decode (JSON
        // has no octal escapes) — and status and numstat would then key the
        // same file under different strings, so counts silently vanish and
        // CJK paths render escaped.
        argv: ['git', '-c', 'core.quotepath=false', ...argv],
        cwd,
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
        graceMs,
        signal: deadline.signal,
        env: { ...NON_INTERACTIVE_ENV, ...env },
      })
      const [stdout, stderr, outcome] = await Promise.all([
        readAll(handle.stdout),
        readAll(handle.stderr), // drain so a chatty stderr cannot deadlock the pipe
        handle.done,
      ])
      // exitCodeOf: a death by signal (the deadline or the caller's abort
      // kills git here) must read as failure, or truncated output slips
      // through exit-0 gates into caches that never invalidate.
      //
      // A deadline kill reports as exit 1 with EMPTY stderr — the error
      // surfaces (stats header, op banner) need words, not silence.
      const expired = deadline.expired()
      return {
        stdout,
        exitCode: exitCodeOf(outcome),
        stderr: expired ? `git ${argv[0] ?? ''} exceeded the ${runtimeMs}ms runtime deadline` : capStderr(stderr).trim(),
      }
    } catch (error) {
      return { stdout: '', exitCode: 1, stderr: error instanceof Error ? error.message : String(error) }
    } finally {
      deadline.release()
    }
  }

  /**
   * {@link git} with stdout kept as BYTES. The one caller is `revImage`,
   * whose payload is a blob: `git()` decodes stdout as UTF-8, which is right
   * for every listing and diff and silently corrupts a picture.
   */
  private async gitBytes(cwd: string, argv: readonly string[], signal: AbortSignal): Promise<{ readonly stdout: Buffer; readonly exitCode: number }> {
    // Same composition as `git()`: a wedged `cat-file` is as unbounded as any
    // other read.
    const deadline = runtimeDeadline(signal, GIT_RUNTIME_MS, hostTimer)
    try {
      const handle = this.ctx.subprocess.spawn({
        argv: ['git', '-c', 'core.quotepath=false', ...argv],
        cwd,
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
        graceMs: 30_000,
        signal: deadline.signal,
        env: { ...NON_INTERACTIVE_ENV },
      })
      const [stdout, , outcome] = await Promise.all([
        readAllBytes(handle.stdout),
        readAll(handle.stderr), // drained for the same reason `git()` drains it
        handle.done,
      ])
      return { stdout, exitCode: exitCodeOf(outcome) }
    } catch {
      return { stdout: Buffer.alloc(0), exitCode: 1 }
    } finally {
      deadline.release()
    }
  }
}

export default GitWorkbenchService

/**
 * Run `task` over every item with at most `limit` of them in flight.
 *
 * @param items - inputs; results come back index-aligned with these.
 * @param limit - how many tasks may run at once.
 * @param task - work to run per item.
 * @returns each item's result, in the input's order.
 */
async function mapPooled<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    for (let index = next++; index < items.length; index = next++) {
      results[index] = await task(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

/** The stats pass's untracked measures, cached by (mtimeMs, size) — see
 *  `untracked.ts` for why the poll must not re-read what has not changed. */
const untrackedMeasures = new UntrackedMeasures(UNTRACKED_FILE_BYTE_CAP, 16_384)

const untrackedIo: UntrackedIo = {
  stat: async path => {
    try {
      const info = await stat(path)
      return { mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, size: info.size }
    } catch {
      return null
    }
  },
  readPrefix: async (path, length) => {
    try {
      const handle = await open(path, 'r')
      try {
        const into = Buffer.alloc(length)
        const { bytesRead } = await handle.read(into, 0, length, 0)
        return bytesRead === into.length ? into : into.subarray(0, bytesRead)
      } finally {
        await handle.close()
      }
    } catch {
      return null
    }
  },
  readFile: async path => {
    try {
      return await readFile(path)
    } catch {
      return null
    }
  },
}

/**
 * Count an untracked file's lines and decide whether it is binary — from the
 * cache when its bytes have not moved since the last poll. Never throws; an
 * unreadable file reports zero lines and nothing to diff.
 * @param root - repository root the path is relative to.
 * @param path - repository-relative file path.
 * @returns the file's line count, binary flag, and whether a diff may be built.
 */
async function measureUntracked(root: string, path: string, fresh?: boolean): Promise<UntrackedMeasure> {
  try {
    return await untrackedMeasures.measure(untrackedIo, resolveInside(root, path), fresh)
  } catch {
    // The contract one comment up says "never throws"; the lock can still
    // refuse a spelling this loop did not anticipate, and one odd filename
    // must not take the whole polled stats read down with it.
    return { lineCount: 0, binary: false, diffable: false }
  }
}

/**
 * Synthesize the unified-diff "new file" segment for an untracked file.
 *
 * `git diff --no-index /dev/null <f>` is NOT used: on Windows git resolves
 * `/dev/null` as a repo-relative path. Never throws.
 * @param root - repository root the path is relative to.
 * @param path - repository-relative file path.
 * @param byteCap - refuse files larger than this; defaults to the stats
 *                  payload's budget, which `fileSides` raises to its own.
 * @returns the segment, or null when the file is missing, binary, or oversized.
 */
async function untrackedSegment(root: string, path: string, byteCap: number = UNTRACKED_FILE_BYTE_CAP): Promise<string | null> {
  let bytes: Buffer
  try {
    bytes = await readFile(resolveInside(root, path))
  } catch {
    return null
  }
  if (isBinaryPrefix(bytes, BINARY_SNIFF_BYTES)) return null
  if (bytes.length > byteCap) return null
  const lines = countBufferLines(bytes)
  const text = bytes.toString('utf8')
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  return [
    `diff --git a/${path} b/${path}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${path}`,
    `@@ -0,0 +1,${lines} @@`,
    ...body.split('\n').map(line => `+${line}`),
  ].join('\n')
}

async function readAll(stream: Readable | undefined): Promise<string> {
  return (await readAllBytes(stream)).toString('utf8')
}

/** The stream's bytes as they came: a blob is not text, and a utf8 decode
 *  of a PNG is a different PNG. */
async function readAllBytes(stream: Readable | undefined): Promise<Buffer> {
  if (stream === undefined) return Buffer.alloc(0)
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array))
  return Buffer.concat(chunks)
}

/** Random hex string for generated worktree names (`wt-<hex>`). */
function randomHex(digits: number): string {
  const bytes = randomBytes(Math.ceil(digits / 2))
  return bytes.toString('hex').slice(0, digits)
}

/**
 * Park patch text where git can read it: a uniquely named file under the OS
 * temp dir, passed to `git apply` as its last argument.
 *
 * `git()` spawns with `stdin: 'ignore'`, so a tmpfile — not a pipe — is how a
 * patch reaches git without changing that helper, and the temp dir keeps patch
 * text (which can be a whole file's worth of context) out of the repository.
 * `apply-blocks.ts` deletes what this wrote from a `finally`, whichever way
 * the apply ended.
 */
async function writeTmpPatch(text: string): Promise<string> {
  const file = join(tmpdir(), `gw-apply-${process.pid}-${randomHex(8)}.patch`)
  await writeFile(file, text, 'utf8')
  return file
}

/** Remove a tmpfile `writeTmpPatch` made; a file already gone is a success. */
async function dropTmpPatch(file: string): Promise<void> {
  await rm(file, { force: true })
}

/** The `fileSides` payload for a file with nothing to show: no diff, no target. */
function emptySides(): FileSides {
  return { diff: '', diffSha: sha1Hex(''), targetText: '', targetSha: '', binary: false, tooLarge: false, lossyEncoding: false }
}

/** For a moved checkout the right-hand commit differs from the index.
 * Preserve Git's dirty marker in the summary but keep it out of the ID. */
function gitlinkSides(diff: string, indexSha: string): FileSides {
  const target = /^\+Subproject commit ([0-9a-f]+)(-dirty)?$/m.exec(diff)
  const targetSha = target?.[1] ?? indexSha
  const targetText = targetSha ? `Subproject commit ${targetSha}${target?.[2] ?? ''}\n` : ''
  return { ...emptySides(), submodule: true, diff, diffSha: sha1Hex(diff), targetSha, targetText }
}

/**
 * Whether a diff git printed says `Binary files … differ` instead of hunks.
 * The line starts at column 0 — inside a hunk every body line carries a
 * marker, so a text file that mentions "Binary files" cannot match.
 */
function binaryDiffOutput(diff: string): boolean {
  return /^Binary files /m.test(diff)
}

function emptyStats(worktreePath: string): WorkbenchStats {
  return {
    worktreePath, branch: '', ahead: 0, behind: 0, detached: false,
    addedLines: 0, deletedLines: 0, addedFiles: 0, deletedFiles: 0, modifiedFiles: 0,
    files: [], diff: '', commits: [],
  }
}

function worktreeTotals(files: readonly GitFile[]) {
  let addedLines = 0
  let deletedLines = 0
  let addedFiles = 0
  let deletedFiles = 0
  let modifiedFiles = 0
  for (const file of files) {
    addedLines += file.addedLines
    deletedLines += file.deletedLines
    if (file.status === 'added' || file.status === 'untracked') addedFiles++
    else if (file.status === 'deleted') deletedFiles++
    else modifiedFiles++
  }
  return { addedLines, deletedLines, addedFiles, deletedFiles, modifiedFiles }
}

