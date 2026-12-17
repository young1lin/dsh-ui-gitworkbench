/**
 * Browser half of @young1lin/dsh-ui-gitworkbench.
 *
 * Contributes one entry to the `conversation.session.header.actions` list slot:
 * a compact git-workbench chip. Clicking it opens a right-side drawer with the
 * file list and per-file diff. The data is fetched from the host's
 * `gitWorkbench/stats` Remote method through the generic connection RPC channel;
 * `gitWorkbench/worktreeStatus` reports the session's worktree binding so the
 * chip can badge it and the drawer can switch between bound/main sources;
 * `gitWorkbench/styleGet` and `styleSet` carry the per-project and global drawer
 * styling, which lives on the host rather than in this browser.
 *
 * The fetch callback is handed to the component through the slot registration's
 * `inject` face (the dsh pattern: business callbacks cross from apply-scope to
 * component via the inject factory, never through a global ctx).
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-slots' // SlotMap is reused, not extended
// Service type edges: each `/client` types entry augments cordis `Context`
// with its service member (`slots` lives on the renderer package) and merges
// the upstream `SlotMap` (ui-conversation owns 'conversation.session.header.actions').
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { createElement } from 'react'
import { WorkbenchCloseGuards } from './workbench-dock.ts'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { WorktreeFrame } from '../workbench-change.ts'
import type { ModuleEntry, SubmoduleRequest, SubmoduleResult } from '../submodule-contract.ts'
import type { LocatedBlameLine } from '../blame.ts'
import type { FolderDiscardAnswer } from '../discard-folder.ts'
import { watchContribution, WorkbenchEvents, type WatchStream } from './workbench-events.ts'
import { WorkbenchQuery } from './workbench-query.ts'
import { DockedWorkbench, WorkbenchTitle, WORKBENCH_TAB } from './DockedWorkbench.tsx'
import {
  GitWorkbenchPanel,
  type DiscardAnswer, type DiscardPreview, type GitCommit, type GitOpName, type GitOpPayload, type GitOpResult,
  type WorkbenchStats, type SyncStatus, type WorktreeStatus,
  type WorkbenchProps,
  type BlameAnswer, type FileImage, type FileSides, type SideLayer, type WriteResult,
} from './GitWorkbenchPanel.tsx'
import type { StyleEntry, StyleScope, StyleSettings } from './themes.ts'
import type { LogFilter } from '../log-filter.ts'
import type { AuthorEntry } from '../shortlog.ts'
import { en, zh } from './locales.ts'
import type { ReferenceBridge, ReferenceInput } from './file-reference.ts'
import type { BranchSearchResult } from './git-workbench-types.ts'
import type { FileReference, ReferenceRequest } from '../reference-contract.ts'
import { ReferenceNavigation, type ReferenceNavigationOptions } from './reference-navigation.ts'
import { WorkbenchReferenceChip } from './WorkbenchReferenceChip.tsx'
import { workbenchReferenceRule, type WorkbenchLink } from './workbench-reference.ts'
import { referencePaths } from './file-reference.ts'
import { workbenchInputSource } from './workbench-input-source.ts'
import { AnnotationStore } from './annotations.ts'
import { annotationInputSource, annotationRule } from './annotation-source.ts'
import { AnnotationBatchNode } from './AnnotationsPanel.tsx'
import { nativeFileContribution } from './native-file-menu.ts'
import type { NativeFileLocation } from '../native-file.ts'
import { GitBranchIcon } from './GitBranchIcon.tsx'
import { readHostFeature } from './host-feature.ts'

/**
 * This plugin's dictionary namespace. It is outside dsh's `LocaleNamespaceMap`
 * merge table (out-of-tree plugin), so registration uses the single-locale
 * untyped `register` overload provided for that case.
 */
const NS = 'gitworkbench'

/** Required client services: sessions store + slot registry + connection RPC + locale. */
export const inject = ['sessions', 'slots', 'connection', 'locale', 'conversation', 'remote']

export function apply(ctx: ClientContext): void {
  // `connection` is a root service; reach it off the root context the apply runs under.
  const connection = (ctx as unknown as { connection: { rpc: { call: (channel: string, endpoint: string, payload: unknown, signal: AbortSignal) => Promise<unknown> } } }).connection
  const locale = (ctx as unknown as {
    locale: { register: (ns: string, id: string, dict: Record<string, string>) => () => void; bind(ns: string): (key: string) => string }
  }).locale
  const remote = (ctx as unknown as { remote: {
    $mount(contribution: TypertRemoteContribution): Promise<() => Promise<void>>
    $stream(options: { name: string; open(signal: AbortSignal): AsyncIterable<WorktreeFrame>; ended(): Error }): WatchStream
  } }).remote

  // One effect per locale: each register call returns its own disposer, and the
  // runtime rejects re-registering a locale a namespace already has (so a reload
  // that failed to dispose fails loudly rather than silently keeping stale copy).
  ctx.effect(() => locale.register(NS, 'zh', zh), 'dsh-ui-gitworkbench: zh dictionary')
  ctx.effect(() => locale.register(NS, 'en', en), 'dsh-ui-gitworkbench: en dictionary')

  const annotations = new AnnotationStore()
  const mounted = remote.$mount(watchContribution)
  void mounted.catch(() => {})
  const changes = new WorkbenchEvents(path => remote.$stream({
    name: 'Git workbench changes',
    async *open(signal) {
      await mounted
      signal.throwIfAborted()
      const namespace = ctx.get('remote.gitWorkbench') as {
        followChanges(path: string, signal: AbortSignal): AsyncIterable<WorktreeFrame>
      }
      yield* namespace.followChanges(path, signal)
    },
    ended: () => new Error('Git workbench change stream ended'),
  }))
  const statsQuery = new WorkbenchQuery<WorkbenchStats>()
  const worktreeQuery = new WorkbenchQuery<WorktreeStatus>()
  ctx.effect(() => () => {
    changes.dispose()
    statsQuery.dispose()
    worktreeQuery.dispose()
    void mounted.then(unmount => unmount()).catch(() => {})
  })
  ctx.effect(() => () => annotations.dispose())
  const subscribeToChanges: WorkbenchProps['subscribeToChanges'] = (path, listener, baseline) =>
    changes.subscribe(path, listener, baseline)
  const reopenChanges = (path: string): void => changes.reopen(path)
  const adapters = () => ({
        annotations,
        statsQuery,
        worktreeQuery,
        subscribeToChanges,
        reopenChanges,
        referenceBridge: {
          getInput: (sessionId: string): ReferenceInput | null => {
            const services = ctx as unknown as {
              sessions: { scope(id: string): ClientContext | undefined }
              conversation: { input: { for(scope: ClientContext): ReferenceInput } }
            }
            try {
              const scope = services.sessions.scope(sessionId)
              return scope === undefined ? null : services.conversation.input.for(scope)
            } catch { return null }
          },
          resolve: async (worktreePath: string, request: ReferenceRequest, signal: AbortSignal): Promise<FileReference> => {
            const result = await connection.rpc.call('/api', 'gitWorkbench/fileReference', { args: { worktreePath, request } }, signal) as
              { ok: true; value: FileReference } | { ok: false }
            if (!result.ok) throw new Error('file reference unavailable')
            return result.value
          },
        } satisfies ReferenceBridge,
        // Read the status snapshot on mount and invalidation. Plain args under SRC.
        fetchStats: async (worktreePath: string | undefined, signal: AbortSignal, fresh: boolean): Promise<WorkbenchStats | null> => {
          const result = await connection.rpc.call(
            '/api',
            'gitWorkbench/stats',
            worktreePath === undefined ? { args: { fresh } } : { args: { worktreePath, fresh } },
            signal,
          ) as { ok: true; value: WorkbenchStats } | { ok: false; error: { message?: string } }
          return result.ok ? result.value : null
        },
        // On-demand single-file diff. With `commit` it is that commit's change to the
        // file; without it, the working tree (tracked: git diff HEAD --; untracked: synthesized).
        fetchFileDiff: async (worktreePath: string | undefined, path: string, commit: string | undefined, range: { base: string; head: string } | undefined, signal: AbortSignal): Promise<string> => {
          const result = await connection.rpc.call(
            '/api',
            'gitWorkbench/fileDiff',
            {
              args: {
                worktreePath: worktreePath ?? '', path,
                // Omitted rather than sent as undefined: a JSON payload with an
                // undefined value is not what the gateway reads back.
                ...commit === undefined ? {} : { commit },
                ...range === undefined ? {} : { base: range.base, head: range.head },
              },
            },
            signal,
          ) as { ok: true; value: { diff: string; error?: string } } | { ok: false; error: { message?: string } }
          if (!result.ok) throw new Error(result.error.message)
          if (result.value.error !== undefined) throw new Error(result.value.error)
          return result.value.diff
        },
        // One commit's change set, in the same shape as `stats` — the drawer's tree and
        // diff panes render it through the same code path as the working tree.
        fetchCommitStats: async (worktreePath: string | undefined, hash: string, signal: AbortSignal): Promise<WorkbenchStats | null> => {
          const result = await connection.rpc.call(
            '/api',
            'gitWorkbench/commitStats',
            { args: { worktreePath: worktreePath ?? '', hash } },
            signal,
          ) as { ok: true; value: WorkbenchStats } | { ok: false; error: { message?: string } }
          return result.ok ? result.value : null
        },
        // One layer of one file for the side-by-side diff pane: that layer's
        // full-context diff, the right-hand text, and the shas block mutations
        // will check against. Null (an older host half, a failed call) makes
        // the pane fall back to the unified view rather than go blank.
        fetchFileSides: async (worktreePath: string | undefined, path: string, layer: SideLayer, signal: AbortSignal): Promise<FileSides | null> => {
          const result = await connection.rpc.call(
            '/api',
            'gitWorkbench/fileSides',
            { args: { worktreePath: worktreePath ?? '', path, layer } },
            signal,
          ) as { ok: true; value: FileSides } | { ok: false; error: { message?: string } }
          return result.ok ? result.value : null
        },
        fetchModuleEntry: async (worktreePath: string, path: string, signal: AbortSignal): Promise<ModuleEntry | undefined> => {
          const endpoint = 'gitWorkbench/moduleEntry'
          const result = await readHostFeature<ModuleEntry>(endpoint, () =>
            connection.rpc.call('/api', endpoint, { args: { worktreePath, path } }, signal), signal)
          return result === 'host-outdated' ? undefined : result.ok ? result.value : { kind: 'unavailable' }
        },
        verifyModuleFile: async (worktreePath: string, path: string, expectedSha: string, signal: AbortSignal) => {
          const result = await connection.rpc.call('/api', 'gitWorkbench/moduleFileMatches',
            { args: { worktreePath, path, expectedSha } }, signal) as { ok: boolean; value?: boolean }
          return result.ok && result.value === true
        },
        fetchSubmoduleChanges: async (worktreePath: string | undefined, request: SubmoduleRequest, signal: AbortSignal): Promise<SubmoduleResult> => {
          const result = await connection.rpc.call('/api', 'gitWorkbench/submoduleChanges',
            { args: { worktreePath: worktreePath ?? '', request } }, signal,
          ) as { ok: true; value: SubmoduleResult } | { ok: false }
          return result.ok ? result.value : { kind: 'unavailable' }
        },
        // One file's blame for the side pane's gutter. Read-only, so a
        // failure is simply no gutter: null makes the toggle report that
        // blame is unavailable rather than leaving an empty column that
        // looks like the file has no history.
        fetchBlame: async (worktreePath: string | undefined, path: string, signal: AbortSignal): Promise<BlameAnswer | null> => {
          const result = await connection.rpc.call(
            '/api',
            'gitWorkbench/blame',
            { args: { worktreePath: worktreePath ?? '', path } },
            signal,
          ) as { ok: true; value: BlameAnswer } | { ok: false; error: { message?: string } }
          return result.ok ? result.value : null
        },
        fetchRevisionBlame: async (worktreePath, request, signal) => {
          const endpoint = 'gitWorkbench/revisionBlame'
          const result = await readHostFeature<LocatedBlameLine[] | null>(endpoint, () => connection.rpc.call(
            '/api', endpoint,
            { args: { worktreePath: worktreePath ?? '', request } },
            signal,
          ), signal)
          return result === 'host-outdated' ? result : result.ok ? result.value : null
        },
        // One file's bytes, when the host's signature check confirms they are
        // an image. Asked only for a file the text side has already declined,
        // so null — an older host half with no such method, a failed call —
        // simply leaves that decline standing.
        fetchFileImage: async (worktreePath: string | undefined, path: string, signal: AbortSignal): Promise<FileImage | null> => {
          const result = await connection.rpc.call(
            '/api',
            'gitWorkbench/fileImage',
            { args: { worktreePath: worktreePath ?? '', path } },
            signal,
          ) as { ok: true; value: FileImage } | { ok: false; error: { message?: string } }
          return result.ok ? result.value : null
        },
        // The same question for a blob: a file's bytes at a commit, at a ref,
        // or in the index, for the diff pane's history, compare and staged
        // views. Same null contract as `fetchFileImage`.
        fetchRevImage: async (worktreePath: string | undefined, rev: string, path: string, signal: AbortSignal): Promise<FileImage | null> => {
          const result = await connection.rpc.call(
            '/api',
            'gitWorkbench/revImage',
            { args: { worktreePath: worktreePath ?? '', rev, path } },
            signal,
          ) as { ok: true; value: FileImage } | { ok: false; error: { message?: string } }
          return result.ok ? result.value : null
        },
        // Save the side pane's editor buffer. The buffer travels with the blob
        // sha it was opened with and the host re-derives that sha at the moment
        // of the write, so a file that moved underneath the editor comes back
        // `failure: 'stale'` with NOTHING written — null (transport failure, or
        // a host half older than this client) reads as a failed save the same
        // way every write op here folds its transport errors.
        writeChecked: async (worktreePath: string | undefined, path: string, text: string, expectedSha: string, signal: AbortSignal): Promise<WriteResult | null> => {
          try {
            const result = await connection.rpc.call(
              '/api',
              'gitWorkbench/writeChecked',
              { args: { worktreePath: worktreePath ?? '', path, text, expectedSha } },
              signal,
            ) as { ok: true; value: WriteResult } | { ok: false; error: { message?: string } }
            return result.ok ? result.value : null
          } catch {
            return null
          }
        },
        // One page of the commit log past what `stats` bundles, so the history
        // list can grow instead of stopping at the first page. The filter is
        // compiled into git log arguments host-side (IDEA-style pushdown).
        fetchCommits: async (worktreePath: string | undefined, ref: string, skip: number, limit: number, filter: LogFilter, signal: AbortSignal): Promise<{ commits: GitCommit[]; hasMore: boolean } | null> => {
          const result = await connection.rpc.call(
            '/api',
            'gitWorkbench/commits',
            { args: { worktreePath: worktreePath ?? '', ref, skip, limit, filter } },
            signal,
          ) as { ok: true; value: { commits: GitCommit[]; hasMore: boolean; error?: string } } | { ok: false; error: { message?: string } }
          return result.ok ? result.value : null
        },
        // Author roster for the ref the history walks, busiest first.
        fetchAuthors: async (worktreePath: string | undefined, ref: string, signal: AbortSignal): Promise<{ authors: AuthorEntry[]; truncated: boolean } | null> => {
          const result = await connection.rpc.call(
            '/api',
            'gitWorkbench/authors',
            { args: { worktreePath: worktreePath ?? '', ref } },
            signal,
          ) as { ok: true; value: { authors: AuthorEntry[]; truncated: boolean } } | { ok: false; error: { message?: string } }
          return result.ok ? result.value : null
        },
        // Every path on HEAD — the path picker's raw material — plus the
        // ignored entries the Files tab browses. The ignored fields are
        // optional because a host half older than this client does not send
        // them: the browser then simply has no ignored rows to show.
        fetchRepoTree: async (worktreePath: string | undefined, signal: AbortSignal): Promise<{ paths: string[]; truncated: boolean; ignored?: string[]; ignoredTruncated?: boolean; ignoredError?: string } | null> => {
          const result = await connection.rpc.call(
            '/api',
            'gitWorkbench/repoTree',
            { args: { worktreePath: worktreePath ?? '' } },
            signal,
          ) as { ok: true; value: { paths: string[]; truncated: boolean; ignored?: string[]; ignoredTruncated?: boolean; ignoredError?: string } } | { ok: false; error: { message?: string } }
          return result.ok ? result.value : null
        },
        // One level of one ignored directory, read from the filesystem: git
        // collapses ignored directories by design, so the only way into
        // `node_modules/` is to ask the disk directly (see the host method).
        fetchIgnoredDir: async (worktreePath: string | undefined, dir: string, signal: AbortSignal): Promise<{ entries: { name: string; dir: boolean }[]; truncated: boolean } | null> => {
          try {
            const result = await connection.rpc.call(
              '/api',
              'gitWorkbench/ignoredDir',
              { args: { worktreePath: worktreePath ?? '', dir } },
              signal,
            ) as { ok: true; value: { entries: { name: string; dir: boolean }[]; truncated: boolean } } | { ok: false; error: { message?: string } }
            return result.ok ? result.value : null
          } catch {
            return null
          }
        },
        // Two refs compared as `base...head`, in the same shape as every other
        // view, so the drawer's tree and diff panes render it unchanged.
        fetchCompare: async (worktreePath: string | undefined, base: string, head: string, signal: AbortSignal): Promise<WorkbenchStats | null> => {
          const result = await connection.rpc.call(
            '/api',
            'gitWorkbench/compareRefs',
            { args: { worktreePath: worktreePath ?? '', base, head } },
            signal,
          ) as { ok: true; value: WorkbenchStats } | { ok: false; error: { message?: string } }
          if (!result.ok) throw new Error(result.error.message)
          return result.value
        },
        searchBranches: async (worktreePath: string | undefined, query: string, signal: AbortSignal): Promise<BranchSearchResult | null> => {
          const result = await connection.rpc.call('/api', 'gitWorkbench/searchBranches',
            { args: { worktreePath: worktreePath ?? '', query } }, signal) as
            { ok: true; value: BranchSearchResult | null } | { ok: false }
          return result.ok ? result.value : null
        },
        clearMissingWorktreeBinding: async (sessionId: string, expectedPath: string, enteredAt: string, signal: AbortSignal): Promise<boolean> => {
          const result = await connection.rpc.call('/api', 'gitWorkbench/clearMissingWorktreeBinding',
            { args: { sessionId, expectedPath, enteredAt } }, signal) as { ok: true; value: boolean } | { ok: false }
          return result.ok && result.value
        },
        // The session's binding plus EVERY worktree of the surrounding repository.
        // Refreshed with the stats so the chip follows enter/exit tool calls.
        fetchWorktreeStatus: async (sessionId: string, repoPath: string | undefined, signal: AbortSignal, fresh: boolean): Promise<WorktreeStatus | null> => {
          const result = await connection.rpc.call(
            '/api',
            'gitWorkbench/worktreeStatus',
            { args: { sessionId, repoPath: repoPath ?? '', fresh } },
            signal,
          ) as { ok: true; value: WorktreeStatus } | { ok: false; error: { message?: string } }
          return result.ok ? result.value : null
        },
        // Drawer styling for this directory: the project's scope and the global
        // one, unresolved — the menu edits each separately, so it needs both.
        fetchStyle: async (worktreePath: string | undefined, signal: AbortSignal): Promise<StyleSettings | null> => {
          const result = await connection.rpc.call(
            '/api',
            'gitWorkbench/styleGet',
            { args: { worktreePath: worktreePath ?? '' } },
            signal,
          ) as { ok: true; value: StyleSettings } | { ok: false; error: { message?: string } }
          return result.ok ? result.value : null
        },
        // Replace one scope's styling. The host validates and clamps everything
        // in the entry, so a rejected value comes back as ok:false with a reason.
        saveStyle: async (worktreePath: string | undefined, scope: StyleScope, entry: StyleEntry, signal: AbortSignal): Promise<{ ok: boolean; error?: string }> => {
          const result = await connection.rpc.call(
            '/api',
            'gitWorkbench/styleSet',
            { args: { worktreePath: worktreePath ?? '', scope, entry } },
            signal,
          // Flat rather than a discriminated union: this package compiles with
          // `strictNullChecks` off, which cannot narrow one, and this is the only
          // caller that reads the transport's own error rather than ignoring it.
          ) as { ok: boolean; value?: { ok: boolean; error?: string }; error?: { message?: string } }
          if (result.ok && result.value !== undefined) return result.value
          return { ok: false, error: result.error?.message ?? 'rpc failed' }
        },

        // ---- write operations ----
        //
        // Each returns the host's own GitOpResult. A transport failure is folded
        // into the same shape rather than thrown: the drawer shows one banner for
        // "the operation failed", and it should not matter to that banner whether
        // git refused or the socket did.
        fetchSync: async (worktreePath: string | undefined, signal: AbortSignal): Promise<SyncStatus | null> => {
          const result = await connection.rpc.call(
            '/api',
            'gitWorkbench/syncStatus',
            { args: { worktreePath: worktreePath ?? '' } },
            signal,
          ) as { ok: true; value: SyncStatus } | { ok: false; error: { message?: string } }
          return result.ok ? result.value : null
        },
        // Deletion, rename and recovery need a fresh plan before confirmation.
        // A simple restore is checked by discardFile when the user confirms.
        fetchDiscardPlan: async (worktreePath: string | undefined, path: string, signal: AbortSignal): Promise<DiscardAnswer> => {
          // A throw here used to be nobody's: the click had already put the
          // drawer into "asking the host", and an unhandled rejection left it
          // there with no dialog and no way back except closing the drawer.
          try {
            const result = await connection.rpc.call(
              '/api',
              'gitWorkbench/discardPlan',
              { args: { worktreePath: worktreePath ?? '', path } },
              signal,
            ) as { ok: boolean; value?: DiscardPreview; error?: { message?: string } }
            if (result.ok && result.value !== undefined) return { kind: 'plan', plan: result.value }
            return { kind: 'failed', error: result.error?.message ?? '' }
          } catch (error) {
            return { kind: 'failed', error: error instanceof Error ? error.message : String(error) }
          }
        },
        fetchDiscardFolderPlan: async (worktreePath: string | undefined, folder: string, signal: AbortSignal): Promise<FolderDiscardAnswer | 'host-outdated'> => {
          const endpoint = 'gitWorkbench/discardFolderPlan'
          const result = await readHostFeature<FolderDiscardAnswer>(endpoint, () => connection.rpc.call(
            '/api', endpoint,
            { args: { worktreePath: worktreePath ?? '', folder } },
            signal,
          ), signal)
          return result === 'host-outdated' ? result : result.ok ? result.value : { error: result.error.message ?? '' }
        },
        runGitOp: async (op: GitOpName, worktreePath: string | undefined, payload: GitOpPayload, signal: AbortSignal): Promise<GitOpResult> => {
          const result = await connection.rpc.call(
            '/api',
            `gitWorkbench/${op}`,
            { args: { worktreePath: worktreePath ?? '', ...payload } },
            signal,
          ) as { ok: boolean; value?: GitOpResult; error?: { message?: string } }
          if (result.ok && result.value !== undefined) return result.value
          return { ok: false, failure: 'unknown', error: result.error?.message ?? 'rpc failed' }
        },
  })

  const closeGuards = new WorkbenchCloseGuards()
  const references = new ReferenceNavigation()
  const linkRequests = new Map<string, AbortController>()
  let openDock: ((sessionId: string) => boolean) | undefined
  const openReference = async (sessionId: string, link: WorkbenchLink, options?: ReferenceNavigationOptions): Promise<boolean> => {
    linkRequests.get(sessionId)?.abort()
    const controller = new AbortController()
    linkRequests.set(sessionId, controller)
    try {
      let target = 'reference' in link ? link.reference : null
      if (!target && 'legacyPath' in link) {
        if (!openDock?.(sessionId)) return false
        const absolute = link.legacyPath.replace(/\\/g, '/')
        const stats = await adapters().fetchStats(absolute.slice(0, absolute.lastIndexOf('/')), controller.signal, false)
        const root = stats?.repoRoot?.replace(/\\/g, '/').replace(/\/$/, '')
        if (!root || !absolute.toLowerCase().startsWith(root.toLowerCase() + '/')) return false
        const path = absolute.slice(root.length + 1)
        target = { version: 1, repository: root, path, absolutePath: referencePaths(root, path).absolute, view: { kind: 'working' }, deleted: false }
      }
      if (!target || controller.signal.aborted || !openDock?.(sessionId)) return false
      references.open(sessionId, target, options)
      return true
    } finally { if (linkRequests.get(sessionId) === controller) linkRequests.delete(sessionId) }
  }
  const openSentReference = (sessionId: string, link: WorkbenchLink): Promise<boolean> =>
    openReference(sessionId, link, {})
  const openBatch: Parameters<typeof annotationInputSource>[0] = async (sessionId, batch) => {
    if (!openDock?.(sessionId) || !batch.annotations[0]) return false
    linkRequests.get(sessionId)?.abort()
    references.open(sessionId, batch.annotations[0].reference, { batch })
    return true
  }
  ctx.inject(['contextMenus'], menu => {
    if (typeof menu.contextMenus?.register !== 'function') return
    menu.effect(() => menu.contextMenus.register(nativeFileContribution(key => locale.bind(NS)(key), async target => {
      if (!openDock?.(target.sessionId)) return false
      linkRequests.get(target.sessionId)?.abort()
      const controller = new AbortController()
      linkRequests.set(target.sessionId, controller)
      try {
        const result = await connection.rpc.call('/api', 'gitWorkbench/nativeFileLocation', { args: { path: target.path } }, controller.signal) as
          { ok: true; value: NativeFileLocation | null } | { ok: false }
        if (!result.ok || !result.value || controller.signal.aborted || !openDock?.(target.sessionId)) return false
        references.open(target.sessionId, { version: 1, ...result.value, view: { kind: 'working' } }, {
          changes: true, ...Number.isSafeInteger(target.line) && target.line! > 0 ? { line: target.line } : {},
        })
        return true
      } finally { if (linkRequests.get(target.sessionId) === controller) linkRequests.delete(target.sessionId) }
    })))
    menu.slots.inject('contextMenu.icon', () => menu.slots.register({
      name: 'contextMenu.icon', key: 'git-workbench',
    }, () => createElement(GitBranchIcon, { size: 16 })))
  })
  ctx.effect(() => () => { for (const controller of linkRequests.values()) controller.abort(); linkRequests.clear(); references.dispose() })
  ctx.inject(['uiConversation'], text => {
    if (typeof text.uiConversation?.userText?.register !== 'function') return
    text.effect(() => text.uiConversation.userText.register(workbenchReferenceRule))
    text.effect(() => text.uiConversation.userText.register(annotationRule))
    text.slots.inject('conversation.user.text.node', () => text.slots.register({
      name: 'conversation.user.text.node', key: 'git-workbench', priority: 200, locale: NS, inject: () => ({ openReference: openSentReference }),
    }, WorkbenchReferenceChip))
    text.slots.inject('conversation.user.text.node', () => text.slots.register({
      name: 'conversation.user.text.node', key: 'git-workbench-annotations', priority: 200, locale: NS, inject: () => ({ openReference: openSentReference }),
    }, AnnotationBatchNode))
  })
  ctx.inject(['inputTriggers'], input => {
    if (typeof input.inputTriggers?.registerSource !== 'function') return
    input.effect(() => input.inputTriggers.registerSource(workbenchInputSource(openReference)))
    input.effect(() => input.inputTriggers.registerSource(annotationInputSource(openBatch)))
  })
  ctx.inject(['sidebarRight', 'sidebarRightTabs'], dock => {
    if (typeof dock.sidebarRight.registerCloseHandler !== 'function') return
    dock.effect(() => dock.sidebarRightTabs.register({
      id: WORKBENCH_TAB, kind: WORKBENCH_TAB, keepMounted: true,
      title: () => locale.bind(NS)('workbenchTitle'),
      guide: [{ id: 'workbench', order: 30, title: () => locale.bind(NS)('workbenchTitle'), icon: GitBranchIcon }],
    }))
    dock.slots.inject('sidebar.right.pane.tab', () => dock.slots.register({
      name: 'sidebar.right.pane.tab', key: WORKBENCH_TAB, locale: NS, inject: () => ({ ...adapters(), closeGuards, references }),
    }, DockedWorkbench))
    dock.slots.inject('sidebar.right.pane.tab.title', () => dock.slots.register({
      name: 'sidebar.right.pane.tab.title', key: WORKBENCH_TAB, locale: NS,
    }, WorkbenchTitle))
    dock.effect(() => dock.sidebarRight.registerCloseHandler(WORKBENCH_TAB, (sessionId, tab) => {
      closeGuards.beforeClose(sessionId, tab.id, () => dock.sidebarRight.closeIn(sessionId, tab.id), () => {
        if (dock.sidebarRight.mounted.getSnapshot() !== sessionId) return
        dock.sidebarRight.focus(tab.id)
        if (!dock.sidebarRight.isExpanded()) dock.sidebarRight.toggleExpanded()
      })
    }))
    openDock = sessionId => {
      // The controller follows the foreground session. Never route a stale header to it.
      const sidebar = dock.sidebarRight as unknown as {
        mounted?: { getSnapshot(): string | undefined }
        openTab(kind: string): void
        openTabIn?: (sessionId: string, kind: string) => void
      }
      if (sidebar.mounted) {
        if (sidebar.mounted.getSnapshot() !== sessionId) return false
        sidebar.openTab(WORKBENCH_TAB)
      } else if (sidebar.openTabIn) sidebar.openTabIn(sessionId, WORKBENCH_TAB)
      else return false
      return true
    }
    dock.effect(() => () => { openDock = undefined })
  })
  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions', id: 'git-workbench', order: 30, locale: NS,
    inject: () => ({ ...adapters(), openDock: (sessionId: string) => openDock?.(sessionId) ?? false }),
  }, GitWorkbenchPanel))
}
