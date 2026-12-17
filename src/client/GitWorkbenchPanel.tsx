/**
 * Session-header environment card + Codex-style changes drawer.
 *
 * The header shows a compact environment card — branch (or detached-HEAD sha),
 * ahead/behind against upstream, and +adds/−dels/file count. Clicking opens a
 * right-side drawer holding a collapsible DIRECTORY TREE (aggregated
 * per-directory counts, status-badged files with dim-directory paths) and a
 * per-file diff beside it — word-level highlights inside +/- line tints, over a
 * light per-extension syntax pass. Files whose diff did not fit the bundled
 * payload (or untracked files beyond the budget) fetch theirs on demand through
 * `fetchFileDiff`. Binary files and renames get dedicated presentation. Polls
 * every 15s while open.
 *
 * The drawer has three peer tabs. Changes is the working tree. History
 * puts a commit list left of the same tree and diff panes — three peers, each
 * scrolling on its own, which is what GitHub Desktop and the JetBrains git log
 * do; it pages by scroll sentinel rather than by a button. Compare fills
 * those panes from `base...head` between any two branches.
 *
 * A commit hash addresses content that cannot change, so a visited commit is
 * kept and re-shown with neither a round trip nor a loading flash; the working
 * tree is never cached, and selecting a commit does not refetch it.
 *
 * Source: a session is not confined to one worktree. The picker lists every
 * worktree of the repository (git allows at most one per branch, so that list is
 * also the branch list) and opens on the session's own — the bound worktree when
 * the agent entered one, else the session cwd. Expansion/selection state is NOT
 * reset on switch.
 *
 * Shell: the drawer is a card inset from every viewport edge, with a maximize
 * toggle for full bleed. Three edges drag — the card's own leading edge and the
 * dividers between the panes — each clamped so the diff keeps a readable width.
 *
 * Theme: a colour mode plus a palette family ({@link ./themes.ts}). The mode
 * defaults to `system`, which follows dsh's resolved palette
 * (`body[data-ds-dark-theme]`), not the computer's `prefers-color-scheme`.
 * Both, and the dragged widths, are browser-local preferences and live in
 * localStorage.
 *
 * Styling: a background image and a custom stylesheet, each settable for this
 * project or globally with the project winning. Those are NOT browser-local —
 * a project setting belongs to the project, so the host stores them and the
 * panel reads them per source through `fetchStyle`. The stylesheet is injected
 * as a document-level element, which is why `data-gs-part` attributes exist:
 * CSS-module class names are hashed per build and cannot be targeted.
 *
 * All copy resolves through the app's locale runtime (`t`), so the panel follows
 * the user's language preference.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import {
  DEFAULT_APPEARANCE, EMPTY_SETTINGS, DSH_DARK_ATTR, effectiveBackground, effectiveCss, hostSchemeDark,
  isAppearance, resolveTheme, withScope,
  type Appearance, type ColorMode, type StyleEntry, type StyleScope, type StyleSettings, type ThemeFamily,
} from './themes.ts'
import { clampPane, neighbourWidth } from './pane-size.ts'
import { COMMIT_ROW_H, DEFAULT_HISTORY_LAYOUT, isHistoryLayout, type HistoryLayout } from './history-layout.ts'
import { useHistoryLayout } from './use-history-layout.ts'
import {
  gateLeave, LEAVE_GUARD_CLEAR, leaveAnswered, leaveAsked, paneDirtyReport,
  type LeaveGuard, type WriteResult,
} from './side-edit.ts'
import { FileBrowser } from './FileBrowser.tsx'
import { BinaryFilePane } from './BinaryFilePane.tsx'
import { imageSourceFor } from './image-source.ts'
import { ColumnsGlyph, CommitList, LayoutButton, StackedGlyph } from './CommitHistory.tsx'
import { FileTree } from './ChangesFileTree.tsx'
import { AddFileButton, FileActionsProvider, FileMenuButton } from './FileActions.tsx'
import { AnnotationsPanel } from './AnnotationsPanel.tsx'
import type { AnnotationStore } from './annotations.ts'
import { WorkbenchChrome } from './WorkbenchChrome.tsx'
import { DockCommitPanel, DockFileNavigation, DockListHeader } from './DockNavigation.tsx'
import { EditorMenu, EditorToolbar } from './EditorToolbar.tsx'
import { SyncMenu } from './SyncMenu.tsx'
import { ReferencePreview, type ReferencePreviewState } from './ReferencePreview.tsx'
import { DOCK_PAGES, dockNavigate, dockVisiblePage } from './dock-layout.ts'
import { referenceView, type DraftActions, type ReferenceBridge } from './file-reference.ts'
import { DiffView, LeaveEditsConfirm, SideBySideView } from './DiffViews.tsx'
import { SubmoduleChanges, type FetchSubmoduleChanges } from './SubmoduleChanges.tsx'
import { SubmoduleComparison } from './SubmoduleComparison.tsx'
import { compareSelection, MODULE_WORKTREE } from './compare-selection.ts'
import { fileHistory, isModuleRoot, matchesModule, modulePlace, useModuleNavigation, type ModuleFrame, type ModuleNavigation } from './SubmoduleNavigation.tsx'
import { revisionGitlink } from './submodule-range.ts'
import { PaneDivider, usePaneDrag } from './PaneDivider.tsx'
import { EnvCard } from './EnvCard.tsx'
import {
  blockDiscardBodyText, CommitBox, CompareBar, DiscardConfirm, discardBodyText,
  FolderDiscardContents, opMessage, RefPicker, SyncBar,
} from './WorkbenchControls.tsx'
import { switchPayload } from './branch-switch.ts'
import type { BranchSearchResult, SearchBranches } from './git-workbench-types.ts'
import { decodePlaces, encodePlaces, placeAt, withPlace, type FilesPlace, type FilesPlaces } from './files-place.ts'
import { NO_IGNORED_READS, type DirRead, type IgnoredCache } from './ignored-cache.ts'
import { useIdleValue } from './idle-value.ts'
import { warmHighlighter } from './highlight.ts'
import { parseLogQuery } from './log-filter-query.ts'
import { useHistoryList } from './use-history-list.ts'
import { useCommitDraft } from './use-commit-draft.ts'
import type { DiscardAnswer } from './discard-flow.ts'
import { useDiscardConfirmation } from './use-discard-confirmation.ts'
import type { FolderDiscardAnswer } from '../discard-folder.ts'
import { isPhantomModified, splitDiff } from './diff-model.ts'
import { NO_PATHS, preferredFile } from './active-file.ts'
import type { LogFilter } from '../log-filter.ts'
import type { AuthorEntry } from '../shortlog.ts'
import {
  nextAction, nextBatch, pathsFor, settledTicks, withPendingTicks,
  type Tick, type TickAction,
} from './stage-tree.ts'
import { branchOfWorktree, pathKey, rootOfWorktree, samePath, sessionTree, showsPending, viewedPath } from './worktree-view.ts'
import css from './GitWorkbenchPanel.module.css'

export type * from './git-workbench-types.ts'
export type { IgnoredChild } from './ignored-cache.ts'
import type {
  BlameAnswer, BlockAsk, BlockMode, FileImage, FileSides, GitCommit, GitFile,
  GitOpName, GitOpPayload, GitOpResult, SideLayer, SyncStatus, Translate, WorkbenchStats,
  WorktreeBinding, WorktreeEntry, WorktreeStatus,
} from './git-workbench-types.ts'

import type { DockPresentation } from './workbench-dock.ts'
import type { WorkbenchQuery } from './workbench-query.ts'
import { useWorkbenchQuery } from './use-workbench-query.ts'
import { useModuleSnapshot, useModuleTrail, usePreviewLock } from './use-module-trail.ts'
import type { ModuleEntry } from '../submodule-contract.ts'
import type { WorktreeFrame } from '../workbench-change.ts'
import { affectsFile } from './worktree-view.ts'
import type { CompareBlameSource, FetchRevisionBlame } from './compare-blame.ts'

export type WorkbenchProps = PropsRuntime<'conversation.session.header.actions'> & {
  readonly annotations?: AnnotationStore
  readonly statsQuery: WorkbenchQuery<WorkbenchStats>
  readonly worktreeQuery: WorkbenchQuery<WorktreeStatus>
  readonly subscribeToChanges: (path: string, listener: (frame: WorktreeFrame) => void, baseline?: boolean) => () => void
  readonly reopenChanges: (path: string) => void
  readonly referencePreview?: ReferencePreviewState
  readonly dock?: DockPresentation
  readonly openDock?: (sessionId: string) => boolean
  readonly inputActions?: DraftActions
  readonly referenceBridge: ReferenceBridge
  readonly t: Translate
  readonly fetchStats: (worktreePath: string | undefined, signal: AbortSignal, fresh: boolean) => Promise<WorkbenchStats | null>
  readonly fetchFileDiff: (worktreePath: string | undefined, path: string, commit: string | undefined, range: { base: string; head: string } | undefined, signal: AbortSignal) => Promise<string>
  /** One layer of one file for the side-by-side diff pane. */
  readonly fetchFileSides: (worktreePath: string | undefined, path: string, layer: SideLayer, signal: AbortSignal) => Promise<FileSides | null>
  readonly fetchSubmoduleChanges?: FetchSubmoduleChanges
  readonly fetchModuleEntry?: (root: string, path: string, signal: AbortSignal) => Promise<ModuleEntry | undefined>
  readonly verifyModuleFile?: (root: string, path: string, sha: string, signal: AbortSignal) => Promise<boolean>
  /** Save the editor buffer, checked against the sha it opened with. */
  readonly writeChecked: (worktreePath: string | undefined, path: string, text: string, expectedSha: string, signal: AbortSignal) => Promise<WriteResult | null>
  readonly fetchBlame: (worktreePath: string | undefined, path: string, signal: AbortSignal) => Promise<BlameAnswer | null>
  readonly fetchRevisionBlame: FetchRevisionBlame
  /** One file's bytes, when they are an image. Null when the host half is
   *  older than this client: the view then falls back to the text answer. */
  readonly fetchFileImage: (worktreePath: string | undefined, path: string, signal: AbortSignal) => Promise<FileImage | null>
  /** The same for a blob — a commit's, a ref's or the index's copy of the
   *  file — so the diff pane can show a picture where the Files tab already
   *  does. Same null contract. */
  readonly fetchRevImage: (worktreePath: string | undefined, rev: string, path: string, signal: AbortSignal) => Promise<FileImage | null>
  /** Where the symbol at a zero-based protocol position is defined. */
  readonly fetchWorktreeStatus: (sessionId: string, repoPath: string | undefined, signal: AbortSignal, fresh: boolean) => Promise<WorktreeStatus | null>
  readonly fetchCommitStats: (worktreePath: string | undefined, hash: string, signal: AbortSignal) => Promise<WorkbenchStats | null>
  readonly fetchCommits: (worktreePath: string | undefined, ref: string, skip: number, limit: number, filter: LogFilter, signal: AbortSignal) => Promise<{ commits: GitCommit[]; hasMore: boolean; error?: string } | null>
  /** Author roster for the filter popup's user picker, busiest first — for the
   *  ref the history walks, so every listed author actually has commits there. */
  readonly fetchAuthors: (worktreePath: string | undefined, ref: string, signal: AbortSignal) => Promise<{ authors: readonly AuthorEntry[]; truncated: boolean } | null>
  /** Every path on HEAD — the path picker's raw material. */
  readonly fetchRepoTree: (worktreePath: string | undefined, signal: AbortSignal) => Promise<RepoTreeAnswer | null>
  /** One level of one ignored directory, read from the filesystem — the step
   *  behind expanding `node_modules/` in the Files tab. Null when the host
   *  half is older than this client, which also sends no ignored entries, so
   *  the call is never made. */
  readonly fetchIgnoredDir: (worktreePath: string | undefined, dir: string, signal: AbortSignal) => Promise<DirRead | null>
  readonly fetchCompare: (worktreePath: string | undefined, base: string, head: string, signal: AbortSignal) => Promise<WorkbenchStats | null>
  readonly searchBranches: (worktreePath: string | undefined, query: string, signal: AbortSignal) => Promise<BranchSearchResult | null>
  readonly clearMissingWorktreeBinding: (sessionId: string, path: string, enteredAt: string, signal: AbortSignal) => Promise<boolean>
  readonly fetchStyle: (worktreePath: string | undefined, signal: AbortSignal) => Promise<StyleSettings | null>
  readonly saveStyle: (worktreePath: string | undefined, scope: StyleScope, entry: StyleEntry, signal: AbortSignal) => Promise<{ ok: boolean; error?: string }>
  readonly fetchSync: (worktreePath: string | undefined, signal: AbortSignal) => Promise<SyncStatus | null>
  readonly runGitOp: (op: GitOpName, worktreePath: string | undefined, payload: GitOpPayload, signal: AbortSignal) => Promise<GitOpResult>
  /** What rolling this file back WOULD do, read fresh so the confirmation
   *  states the consequence based on the current file state. */
  readonly fetchDiscardPlan: (worktreePath: string | undefined, path: string, signal: AbortSignal) => Promise<DiscardAnswer>
  readonly fetchDiscardFolderPlan: (worktreePath: string | undefined, folder: string, signal: AbortSignal) => Promise<FolderDiscardAnswer | 'host-outdated'>
}

/**
 * Drawer tab. `changes` is the working tree, `history` a commit picked from the
 * log, `compare` two refs diffed against each other — peer surfaces rather than
 * modes with a back action, so returning to the working tree is always one click
 * (the pattern GitHub Desktop, VS Code and the JetBrains git tooling converge on).
 */
type Tab = 'changes' | 'history' | 'compare' | 'files'

/** Narrowest the drawer may be dragged: three panes at their minimums, plus a
 *  diff column still wide enough to read code in. */
const MIN_DRAWER_WIDTH = 760
/** Pane minimums. The diff's is enforced against the drawer rather than on the
 *  pane itself: it is the pane with no fallback, since code cannot reflow. */
const MIN_COMMITS_WIDTH = 190
const MIN_TREE_WIDTH = 170
const MIN_DIFF_WIDTH = 300
/** Floors for the History tab's horizontal split. The list keeps enough for a
 *  few rows to read as a list rather than as a strip; the half below keeps
 *  enough that the tree and the diff are still worth rendering. */
const MIN_COMMITS_HEIGHT = 90
const MIN_STACKED_LOWER = 200

/** Element carrying the user's custom stylesheet. One per document. */
const CUSTOM_STYLE_ID = 'dsh-ui-gitworkbench-custom-css'

/** localStorage keys. Namespaced, since the whole app shares one origin.
 *  Layout and palette live here; the background image and custom CSS do not —
 *  they are per-project state the host owns, see `styleGet`/`styleSet`. */
const STORE_APPEARANCE = 'dsh-ui-gitworkbench:appearance'
const STORE_WIDTH = 'dsh-ui-gitworkbench:width'
const STORE_PANES = 'dsh-ui-gitworkbench:panes'
/** Where the reader was in the Files tab, per worktree. View state, so it
 *  belongs here beside the layout rather than in the host's per-project store:
 *  two people on one repository should not share each other's place. */
const STORE_FILES = 'dsh-ui-gitworkbench:files'
/** Which way the History tab arranges its panes. Its own key rather than a
 *  field of the appearance object: that one is about colour, and this choice
 *  has to survive a build that adds a palette. */
const STORE_HISTORY_LAYOUT = 'dsh-ui-gitworkbench:history-layout'
/** Soft wrap, on or off. A reading preference rather than a project setting:
 *  it says how THIS person wants long lines shown, so it lives beside the
 *  pane sizes in localStorage rather than in the shared style store. */
const STORE_WRAP = 'dsh-ui-gitworkbench:wrap'

/** Dragged pane sizes in px; null on any of them keeps that pane's CSS default. */
interface PaneWidths {
  readonly commits: number | null
  readonly tree: number | null
  /**
   * The commit list's HEIGHT, which is what the History tab's divider moves
   * now that the list spans the drawer's full width.
   *
   * Optional because storage is a durable boundary: values written before the
   * tab was stacked have no such field, and rejecting them outright would
   * throw away the column widths the reader had already chosen.
   */
  readonly commitsTall?: number | null
}

/** The two panes whose WIDTH a divider drags. `commitsTall` is deliberately
 *  not one of them — it is a height, with its own floors. */
type PaneWidthKey = 'commits' | 'tree'

const DEFAULT_PANES: PaneWidths = { commits: null, tree: null, commitsTall: null }

/**
 * @param value - value read back from storage.
 * @returns whether it is a pane-width pair this build can use.
 */
function isPaneWidths(value: unknown): value is PaneWidths {
  if (typeof value !== 'object' || value === null) return false
  const { commits, tree, commitsTall } = value as Partial<PaneWidths>
  const ok = (v: unknown): boolean => v === null || (typeof v === 'number' && Number.isFinite(v))
  return ok(commits) && ok(tree) && (commitsTall === undefined || ok(commitsTall))
}

/**
 * Read a persisted preference.
 *
 * Storage is a durable boundary holding values an older build wrote, so every
 * read is validated and anything unrecognized falls back rather than propagating.
 * @param key - storage key.
 * @param accept - narrows a parsed value to the expected type.
 * @param fallback - used when the key is absent, unparsable, or rejected.
 * @returns the stored value, or the fallback.
 */
function readStored<T>(key: string, accept: (value: unknown) => value is T, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    if (raw === null) return fallback
    const parsed: unknown = JSON.parse(raw)
    return accept(parsed) ? parsed : fallback
  } catch {
    // Storage can be disabled outright, and a half-written value can fail to
    // parse; a preference is never worth failing a render over.
    return fallback
  }
}

/**
 * Persist a preference, ignoring a storage that refuses writes.
 * @param key - storage key.
 * @param value - JSON-serializable value.
 */
function writeStored(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Private mode and a full quota both throw here. The session keeps the
    // choice in memory; only its durability is lost.
  }
}

/** Commit change sets kept in the browser before the least recently used is dropped. */
const COMMIT_CACHE_CAPACITY = 24

/** On-demand single-file diffs kept before the least recently used is dropped.
 *  One entry is a whole diff text — the host caps any single one, but this
 *  cache had no bound at all, so a drawer session that walked every oversized
 *  file in a repository held every diff it had ever fetched. Entries, not
 *  bytes, for the same reason COMMIT_CACHE_CAPACITY counts entries: the size
 *  stays reportable and the rule stays provable. */
const FETCHED_DIFF_CAPACITY = 32

/** Stand-in while a commit's change set is in flight — every pane renders empty. */
const EMPTY_STATS: WorkbenchStats = {
  worktreePath: '', branch: '', ahead: 0, behind: 0, detached: false,
  addedLines: 0, deletedLines: 0, addedFiles: 0, deletedFiles: 0, modifiedFiles: 0,
  files: [], diff: '', commits: [],
}

/** How long the Files place must hold still before it is written. */
const PLACES_WRITE_MS = 500

/**
 * What `repoTree` answers. The ignored fields are OPTIONAL because a host
 * half older than this client sends none of them — the browser then simply
 * has no ignored rows to show. Named rather than inlined so the panel, the
 * drawer and the browser cannot drift apart on what crosses the wire.
 */
export interface RepoTreeAnswer {
  paths: string[]
  truncated: boolean
  ignored?: string[]
  ignoredTruncated?: boolean
  /** Set when the ignored listing itself failed, so "nothing ignored" and
   *  "could not ask" are not the same silence. */
  ignoredError?: string
}

/** One worktree's last-read file list. Exported because the browser takes it
 *  whole: one shape for the cache and the update, so the two cannot drift. */
export interface FilesTree {
  readonly paths: readonly string[]
  readonly truncated: boolean
  /** Ignored entries exactly as `repoTree` sent them: full paths for ignored
   *  files, one trailing-slash line per directory a rule ignores whole. */
  readonly ignored: readonly string[]
  readonly ignoredTruncated: boolean
  /** Why the ignored listing is missing, when it is. Absent on success — an
   *  empty list then means the repository really has nothing ignored. */
  readonly ignoredError?: string
  /** Children read so far — the payload of every lazy expansion the reader
   *  has made in this worktree, bounded and evicting (`ignored-cache.ts`). */
  readonly children: IgnoredCache
}

/** A worktree nobody has opened the Files tab on yet. One instance, so an
 *  unvisited worktree does not re-render the browser on every pass. */
const EMPTY_TREE: FilesTree = {
  paths: [], truncated: false, ignored: [], ignoredTruncated: false, children: NO_IGNORED_READS,
}

/** The overlay with nothing on it — one instance, so an empty overlay never
 *  re-renders the tree that receives it. */
const EMPTY_TICKS: ReadonlyMap<string, TickAction> = new Map()

/** How often a queued tick batch re-checks whether a heavy operation has
 *  released the git lock. Short: ticks are clicks someone is watching. */
const TICK_RETRY_MS = 25

export function GitWorkbenchPanel({ dock, referencePreview, annotations, statsQuery, worktreeQuery, subscribeToChanges, reopenChanges, openDock, sessionId, useSessions, inputActions, referenceBridge, t, fetchStats, fetchFileDiff, fetchFileSides, fetchSubmoduleChanges, fetchModuleEntry, verifyModuleFile, writeChecked, fetchBlame, fetchRevisionBlame, fetchFileImage, fetchRevImage, fetchWorktreeStatus: readStatus, fetchCommitStats, fetchCommits, fetchAuthors, fetchRepoTree, fetchIgnoredDir, fetchCompare, searchBranches, clearMissingWorktreeBinding, fetchStyle, saveStyle, fetchSync, runGitOp, fetchDiscardPlan, fetchDiscardFolderPlan }: WorkbenchProps) {
  const sessionCwd = useSessions((state: { byId?: Record<string, { cwd?: string } | undefined> }) =>
    state?.byId?.[sessionId]?.cwd) as string | undefined

  const [floatingOpen, setOpen] = useState(false)
  const docked = dock !== undefined
  const open = dock ? dock.visible : floatingOpen
  const { moduleTrail, setModuleTrail, manifests, previews, fetchWorktreeStatus } = useModuleTrail(readStatus, fetchStyle, verifyModuleFile)
  const moduleFrame = open || docked ? moduleTrail.at(-1) : undefined
  const checking = !!moduleFrame?.verification
  const worktreePath = moduleFrame?.root ?? sessionCwd
  const repositorySession = moduleFrame ? '' : sessionId
  // The highlighter's engine is a wasm module that instantiates off-thread;
  // started as the drawer opens, it is ready long before the first click on a
  // file, so no diff is painted plain and then again in colour.
  useEffect(() => { if (open) void warmHighlighter() }, [open])
  const [selected, setSelected] = useState<string | null>(null)
  const enteringModule = useRef(false)
  const restoredCommit = useRef<string | null>(null)
  const [moduleView, setModuleView] = useState<Pick<ModuleNavigation, 'restorePath' | 'changesList'>>({})
  /** Generation counter — bumped on drawer open, manual refresh and source switch:
   *  the events after which working-tree content can genuinely differ. Tab and
   *  commit selection do NOT bump it (they change which view is shown, not the
   *  working tree), and background refreshes preserve it. */
  const [gen, setGen] = useState(0)
  const [refGen, setRefGen] = useState(0)
  /** Tree expansion state survives refreshes, source switches and drawer close/reopen. */
  const [collapsed, setCollapsed] = useState<Set<string> | undefined>(undefined)
  // Keep each worktree's Files selection and list across tab unmounts.
  const [filesPlaces, setFilesPlaces] = useState<FilesPlaces>(
    () => decodePlaces(readStored<unknown>(STORE_FILES, (value): value is unknown => true, null)),
  )
  const [filesTrees, setFilesTrees] = useState<ReadonlyMap<string, FilesTree>>(() => new Map())
  const rememberPlace = useCallback((key: string, next: FilesPlace): void => {
    setFilesPlaces(prev => withPlace(prev, key, next))
  }, [])
  // Concurrent directory reads must merge into the latest tree, or each
  // one can drop the other's children and trigger repeated disk reads.
  const rememberTree = useCallback((key: string, update: (prev: FilesTree) => FilesTree): void => {
    setFilesTrees(prev => {
      const map = new Map(prev)
      map.delete(key)
      map.set(key, update(prev.get(key) ?? EMPTY_TREE))
      if (map.size > 8) map.delete(map.keys().next().value!)
      return map
    })
  }, [])
  // Written on a pause, not on the change: expanding a folder and typing in
  // the search box both move the place, and localStorage writes synchronously.
  const settledPlaces = useIdleValue(filesPlaces, PLACES_WRITE_MS)
  useEffect(() => { writeStored(STORE_FILES, encodePlaces(settledPlaces)) }, [settledPlaces])
  /** Worktree the drawer reads, by absolute path. null = follow the session's own
   *  (the bound worktree when one exists, else the session cwd); reset on open. */
  const [sourcePath, setSourcePath] = useState<string | null>(null)
  /** Active drawer tab; the drawer always opens on the working tree. */
  const [tab, setTab] = useState<Tab>('changes')
  /** Commit selected in the history tab; null until one is picked. */
  const [commitHash, setCommitHash] = useState<string | null>(null)
  const [commitResult, setCommitResult] = useState<{ key: string; stats: WorkbenchStats | null } | null>(null)
  /**
   * Change sets already fetched, keyed by worktree + hash. A commit hash
   * addresses content that cannot change, so a hit is served with no round trip
   * AND without the null pass that blanks the panes — re-selecting a commit is
   * immediate rather than a second loading flash. Bounded; a Map's insertion
   * order is its recency order.
   */
  const commitCache = useRef(new Map<string, WorkbenchStats>())
  /** Ref the history tab walks; null follows the active worktree's own branch.
   *  A branch needs no worktree to have a log, so this is how a branch that is
   *  checked out nowhere still becomes browsable. */
  const [historyRef, setHistoryRef] = useState<string | null>(null)
  /** Drawer occupies the whole viewport. Panel-level state, so the choice holds
   *  across tab switches and reopens rather than resetting under the user. */
  const [maximized, setMaximized] = useState(false)
  /** Dragged width in px; null keeps the responsive default. */
  const [width, setWidth] = useState<number | null>(
    () => readStored(STORE_WIDTH, (value): value is number => typeof value === 'number' && Number.isFinite(value), null as number | null),
  )
  const [mode, setMode] = useState<ColorMode>(
    () => readStored(STORE_APPEARANCE, isAppearance, DEFAULT_APPEARANCE).mode,
  )
  const [family, setFamily] = useState<ThemeFamily>(
    () => readStored(STORE_APPEARANCE, isAppearance, DEFAULT_APPEARANCE).family,
  )
  /** Dragged pane widths, persisted so a layout survives a reload. */
  const [panes, setPanes] = useState<PaneWidths>(
    () => readStored(STORE_PANES, isPaneWidths, DEFAULT_PANES),
  )
  /**
   * The History tab's arrangement.
   *
   * Panel-level, beside the palette rather than inside the tab: the choice has
   * to hold across tab switches and reopens, and the drawer's own card is where
   * the row height it implies is published from.
   */
  const [historyLayout, setHistoryLayout] = useState<HistoryLayout>(
    () => readStored(STORE_HISTORY_LAYOUT, isHistoryLayout, DEFAULT_HISTORY_LAYOUT),
  )
  /** Soft wrap. Default OFF, which is what the panes have always done: code is
   *  written in columns, and wrapping it is a choice about one long file, not
   *  a better default for every file. */
  const [wrap, setWrap] = useState<boolean>(
    () => readStored(STORE_WRAP, (value): value is boolean => typeof value === 'boolean', false),
  )
  /** Per-project and global styling; both scopes, unresolved. */
  const [style, setStyle] = useState<StyleSettings>(EMPTY_SETTINGS)
  /** Whether dsh's resolved palette is currently dark. */
  const [hostDark, setHostDark] = useState(
    () => typeof document !== 'undefined' && hostSchemeDark(document.body),
  )

  // dsh can flip light/dark from Settings without remounting this panel, so
  // watch the attribute ThemePresenter toggles. A one-time read would leave
  // the drawer stranded in whichever scheme it happened to mount in.
  useEffect(() => {
    const sync = (): void => { setHostDark(hostSchemeDark(document.body)) }
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(document.body, { attributes: true, attributeFilter: [DSH_DARK_ATTR] })
    return () => observer.disconnect()
  }, [])
  /** Compare tab refs; null follows the computed default rather than pinning one,
   *  so switching worktree moves the comparison with it. */
  const [compareBase, setCompareBase] = useState<string | null>(null)
  const [compareHead, setCompareHead] = useState<string | null>(null)
  const [compareResult, setCompareResult] = useState<{ key: string; stats: WorkbenchStats | null; error?: string } | null>(null)
  const [recovering, setRecovering] = useState(false)
  const [recoveryErrorPath, setRecoveryErrorPath] = useState<string | null>(null)
  const recoveringRef = useRef(false)
  /** Divergence from the upstream; null until the first read, or outside a repo. */
  const [sync, setSync] = useState<SyncStatus | null>(null)
  /** The write operation currently running, or null. One at a time on purpose:
   *  git takes an index lock, so a second concurrent op fails on the lock rather
   *  than queueing, and a disabled button explains that better than an error. */
  const [busy, setBusy] = useState<GitOpName | null>(null)
  /** Outcome of the last write operation, shown until the next one starts. */
  const [opResult, setOpResult] = useState<{ source: string; op: GitOpName; result: GitOpResult } | null>(null)
  /** Optimistic checkboxes show the latest click per path until Git responds. */
  const [pendingTicks, setPendingTicks] = useState<ReadonlyMap<string, TickAction>>(EMPTY_TICKS)
  const tickQueueRef = useRef<Tick[]>([])
  const sendingTicks = useRef<Set<string>>(new Set())
  const beforeTickRefresh = useRef<WorkbenchStats | null>()
  const drainingRef = useRef(false)
  /** A worktree switch retires the old loop before it can send another batch. */
  const tickEpochRef = useRef(0)
  /** A retired loop passes queued clicks to the current render's loop. */
  const drainRef = useRef((): Promise<void> => Promise.resolve())
  /** The git lock, as a ref. `busy` above is state and stays for display; a
   *  drain loop issuing calls from one long-lived closure would never see a
   *  state value change under it. */
  const busyRef = useRef<GitOpName | null>(null)

  const worktreesKey = JSON.stringify([repositorySession, pathKey(worktreePath)])
  const preparation = moduleFrame?.preparation?.controller.signal.aborted ? undefined : moduleFrame?.preparation
  const readWorktrees = useCallback((signal: AbortSignal, fresh: boolean) => {
    if (preparation && worktreePath && !fresh) {
      const pending = preparation.refs.take(worktreePath)
      if (pending) return pending
    }
    return fetchWorktreeStatus(repositorySession, worktreePath, signal, fresh)
  }, [fetchWorktreeStatus, repositorySession, worktreePath, preparation])
  const readSubmodule = useMemo(() => preparation && fetchSubmoduleChanges
    ? preparation.compare(fetchSubmoduleChanges) : fetchSubmoduleChanges, [preparation, fetchSubmoduleChanges])
  const [rawStatus, refreshWorktrees] = useWorkbenchQuery(worktreeQuery, worktreesKey, readWorktrees)
  const wrongRoot = !!moduleFrame && rawStatus !== undefined && !matchesModule(rawStatus, moduleFrame.root)
  const wtStatus = wrongRoot ? undefined : rawStatus ?? moduleFrame?.status
  const binding = wtStatus?.binding ?? null
  const worktrees = wtStatus?.worktrees ?? []
  const branches = wtStatus?.branches ?? []
  const branchesTruncated = wtStatus?.branchesTruncated ?? false
  const remoteBranches = wtStatus?.remoteBranches ?? []
  const remoteBranchesTruncated = wtStatus?.remoteBranchesTruncated ?? false
  const mainWorktreePath = wtStatus?.mainWorktreePath ?? null
  /** Branches that have a worktree — what the pickers group to the top. */
  const worktreeBranches = worktrees.map(entry => entry.branch).filter(branch => branch.length > 0)
  /** The tree the session opened, as the list spells it ({@link sessionTree}). */
  const sessionRoot = moduleFrame?.root ?? sessionTree(worktreePath, wtStatus?.repoRoot ?? null)
  /** The session's own worktree: the bound one, else its tree. The default view. */
  const sessionPath = binding?.worktreePath ?? sessionRoot
  /** What everything here is about. The drawer's pin only counts while the
   *  drawer is open — see {@link viewedPath} for why that is a rule and not a
   *  reset in the close handler. */
  const statsPath = viewedPath(open || dock !== undefined, sourcePath, sessionPath)
  const statsKey = statsPath === undefined ? `session:${sessionId}` : `worktree:${pathKey(statsPath)}`
  const readStats = useCallback((signal: AbortSignal, fresh: boolean) => {
    if (preparation && statsPath && !fresh) {
      const pending = preparation.stats.take(statsPath)
      if (pending) return pending
    }
    return fetchStats(statsPath, signal, fresh)
  }, [fetchStats, statsPath, preparation])
  const [statsSnapshot, refreshStats] = useWorkbenchQuery(statsQuery, statsKey, readStats)
  const visit = useModuleSnapshot(previews, moduleFrame, statsPath, wtStatus, statsSnapshot)
  const stats = statsSnapshot ?? visit?.stats ?? {
    ...EMPTY_STATS,
    worktreePath: statsPath ?? '',
    branch: branchOfWorktree(statsPath, worktrees),
    repoRoot: rootOfWorktree(statsPath, worktrees),
  }

  const missingPath = binding !== null && wtStatus?.bindingMissing === true && samePath(statsPath, binding.worktreePath)
    ? binding.worktreePath : null
  const moduleUnavailable = !!moduleFrame?.unavailable || wrongRoot || (!!moduleFrame && statsSnapshot != null && !samePath(statsPath, statsSnapshot.repoRoot))
  const sourceFailed = missingPath !== null || stats.error !== undefined || moduleUnavailable
  const searchViewedBranches = useCallback<SearchBranches>(
    (query, signal) => searchBranches(statsPath, query, signal), [searchBranches, statsPath],
  )
  const live = open && !checking && !moduleFrame?.unavailable
  const canRefresh = live || (!docked && !moduleFrame)
  const bootstrapped = useRef<ModuleFrame>()
  const startedStats = useRef<ModuleFrame>()

  useEffect(() => {
    if (live && moduleFrame?.status.partial && rawStatus === undefined && (statsSnapshot !== undefined || tab === 'compare')) refreshWorktrees()
  }, [live, moduleFrame, rawStatus, statsSnapshot !== undefined, tab, refreshWorktrees])

  // Compare already has the checked-out tip. Let its list and refs get
  // started without competing with status and numstat on the same checkout.
  const deferStats = tab === 'compare' && moduleFrame?.status.partial && rawStatus === undefined
  useEffect(() => {
    if (!moduleFrame) { startedStats.current = undefined; return }
    if (!live || deferStats || startedStats.current === moduleFrame) return
    startedStats.current = moduleFrame
    refreshStats()
  }, [live, moduleFrame, deferStats, refreshStats])

  useEffect(() => {
    if (!canRefresh) return
    let entering = !!moduleFrame && bootstrapped.current !== moduleFrame
    bootstrapped.current = moduleFrame
    // A new session can wait seconds for its watcher. Both slots join the
    // same initial reads. Keep ready as a reconciliation point for missed edits.
    if (!moduleFrame && statsQuery.getSnapshot(statsKey) === undefined) refreshStats()
    if (!moduleFrame && worktreeQuery.getSnapshot(worktreesKey) === undefined) refreshWorktrees()
    const invalidate = (frame: WorktreeFrame): void => {
      if (entering && frame.type === 'ready') { entering = false; return }
      if (frame.type !== 'bindings') refreshStats('queue')
      if (frame.type === 'bindings' || frame.type !== 'change' || frame.change.metadata) refreshWorktrees('queue')
      if (frame.type === 'ready' || (frame.type === 'change' && frame.change.metadata)) setRefGen(value => value + 1)
    }
    const onFocus = (): void => {
      if (statsPath !== undefined) reopenChanges(statsPath)
      refreshStats('queue')
      refreshWorktrees('queue')
    }
    const unsubscribe = statsPath === undefined ? undefined : subscribeToChanges(statsPath, invalidate)
    if (unsubscribe === undefined) { refreshStats(); refreshWorktrees() }
    window.addEventListener('focus', onFocus)
    return () => {
      unsubscribe?.()
      window.removeEventListener('focus', onFocus)
    }
  }, [canRefresh, statsPath, subscribeToChanges, reopenChanges, refreshStats, refreshWorktrees, moduleFrame,
    statsQuery, statsKey, worktreeQuery, worktreesKey])

  // Remote and upstream metadata for the operation menu. Counts come from stats.
  const branch = statsSnapshot?.branch
  useEffect(() => {
    if (!live || tab !== 'changes' || branch === undefined) return
    const ctrl = new AbortController()
    fetchSync(statsPath, ctrl.signal).then(value => { if (value !== null && !ctrl.signal.aborted) setSync(value) }).catch(() => {})
    return () => ctrl.abort()
  }, [statsPath, fetchSync, gen, refGen, live, branch, tab])

  // Styling follows the source, since the project scope is keyed by repository:
  // switching to a worktree of another repo must bring that repo's background.
  // Reload when the source changes or the drawer opens.
  useEffect(() => {
    if (moduleFrame && !live) return
    const ctrl = new AbortController()
    fetchStyle(statsPath, ctrl.signal).then(value => { if (!ctrl.signal.aborted && value !== null) setStyle(value) }).catch(() => {})
    return () => ctrl.abort()
  }, [statsPath, fetchStyle, open, live, moduleFrame])

  const background = effectiveBackground(style)
  const customCss = effectiveCss(style)

  // The custom stylesheet is a document-level element rather than a <style> in
  // the tree: it must be able to reach the overlay, which React portals aside,
  // and it has to survive the drawer closing so a reopen does not reflow.
  useEffect(() => {
    if (customCss.length === 0) {
      document.getElementById(CUSTOM_STYLE_ID)?.remove()
      return
    }
    let element = document.getElementById(CUSTOM_STYLE_ID)
    if (element === null) {
      element = document.createElement('style')
      element.id = CUSTOM_STYLE_ID
      document.head.append(element)
    }
    element.textContent = customCss
  }, [customCss])

  /** Ref the history list actually walks. Empty asks the host for the worktree's
   *  own HEAD, which is right for a detached checkout too. */
  const currentRef = moduleFrame && stats.detached ? 'HEAD' : stats.branch
  const effectiveHistoryRef = historyRef ?? currentRef

  // The snapshot follows the worktree key. Reset the user selections and queued
  // operations that still belong to the previous worktree.
  useEffect(() => {
    if (!enteringModule.current) { setHistoryRef(null); setSelected(null); setModuleView({}) }
    enteringModule.current = false
    // The old worktree's ahead/behind would otherwise ride out the switch above
    // a file list that has already been emptied.
    setSync(null)
    // Retire both queued and in-flight ticks when the worktree changes.
    tickQueueRef.current = []
    sendingTicks.current = new Set()
    beforeTickRefresh.current = undefined
    tickEpochRef.current += 1
    setPendingTicks(EMPTY_TICKS)
  }, [statsPath])

  // Follow the agent across worktree_enter/exit. When the session's binding
  // moves, the work the drawer exists to show moved with it — a drawer still
  // pointed at the worktree the session just left is describing the past, and
  // the reader has no way to know without clicking the chip themselves. A
  // source the user pinned to some THIRD worktree is a deliberate choice and
  // survives; only the view of the place the session used to be follows.
  const bindingPath = binding?.worktreePath ?? null
  const lastBindingRef = useRef(bindingPath)
  useEffect(() => {
    const prevBinding = lastBindingRef.current
    lastBindingRef.current = bindingPath
    if (prevBinding === bindingPath) return
    const prevSource = prevBinding ?? sessionRoot ?? null
    if (sourcePath !== null && samePath(prevSource, sourcePath)) setSourcePath(null)
  }, [bindingPath, sourcePath, sessionRoot])

  // The history list's own state — query debounce, first page, paging — as
  // one unit (use-history-list.ts). The epoch guard there is what a filter
  // change mid-page-load needs: the first page's abort never covered the
  // paging controller, and the old query's page could append itself to the
  // new list.
  const dropHistorySelection = useCallback(() => { setCommitHash(null); setCommitResult(null) }, [])
  const {
    historyCommits, historyHasMore, historyLoading, historyError,
    historyQuery, setHistoryQuery, restoreQuery, loadingMore, loadMoreCommits,
  } = useHistoryList({
    open: live && tab === 'history' && !sourceFailed, statsPath, refName: effectiveHistoryRef, gen: gen + refGen, fetchCommits, visit,
    dropSelection: dropHistorySelection,
  })

  // Never leave the history pane empty: with a list loaded and nothing picked,
  // the newest commit is the selection.
  useEffect(() => {
    if (tab !== 'history' || commitHash !== null) return
    const chosen = historyCommits.find(item => item.hash === restoredCommit.current) ?? historyCommits[0]
    if (chosen !== undefined) { setCommitHash(chosen.hash); restoredCommit.current = null }
  }, [tab, commitHash, historyCommits])

  const commitKey = commitHash === null ? null : `${statsPath ?? ''}\x1f${commitHash}`
  const currentResult = commitResult?.key === commitKey ? commitResult : null
  const commitStats = commitKey === null ? null : commitCache.current.get(commitKey) ?? currentResult?.stats ?? null
  const commitStatsFailed = currentResult !== null && commitStats === null
  useEffect(() => {
    if (!live || tab !== 'history' || sourceFailed || commitHash === null || commitKey === null || commitCache.current.has(commitKey)) return
    const ctrl = new AbortController()
    setCommitResult(null)
    fetchCommitStats(statsPath, commitHash, ctrl.signal)
      .then(value => {
        if (ctrl.signal.aborted) return
        if (value === null || value.error !== undefined) {
          setCommitResult({ key: commitKey, stats: null })
          return
        }
        const cache = commitCache.current
        cache.set(commitKey, value)
        if (cache.size > COMMIT_CACHE_CAPACITY) {
          const oldest = cache.keys().next()
          if (!oldest.done) cache.delete(oldest.value)
        }
        setCommitResult({ key: commitKey, stats: value })
      })
      .catch(() => { if (!ctrl.signal.aborted) setCommitResult({ key: commitKey, stats: null }) })
    return () => ctrl.abort()
  }, [live, tab, sourceFailed, commitHash, commitKey, statsPath, fetchCommitStats, gen])

  /** Refs the compare tab reads. An explicit pick wins; otherwise the session's
   *  own branch is compared against the integration branch. */
  const localCompare = !!moduleFrame && wtStatus != null && !!currentRef && samePath(moduleFrame.root, statsPath)
  const hints = tab === 'compare' && localCompare && wtStatus?.partial && currentRef === (branchOfWorktree(statsPath, worktrees) || 'HEAD')
    ? previews.visits.compareStatus(moduleFrame.parentRoot, moduleFrame.root, wtStatus) : undefined
  const refsPending = !!wtStatus?.partial && !hints
  // A verified checkout already pins the possible working-tree base. Start
  // listing while refs load, but never present a guessed comparison.
  const preparingBase = live && tab === 'compare' && refsPending && localCompare && !moduleFrame.range &&
    compareBase === null && compareHead === null && currentRef === branchOfWorktree(statsPath, worktrees)
    ? currentRef : undefined
  const { compareRefs, headRef, baseRef } = compareSelection(hints?.branches ?? branches, currentRef, compareBase, compareHead,
    moduleFrame && { remotes: hints?.remoteBranches ?? remoteBranches, range: moduleFrame.range,
      local: localCompare, refsPending })
  /** A comparison needs two distinct, named refs; anything else has nothing to show. */
  const comparable = headRef !== MODULE_WORKTREE && (!moduleFrame || (wtStatus != null && !refsPending && !!currentRef))
    && baseRef.length > 0 && headRef.length > 0 && baseRef !== headRef
  // A cached ref pair can render immediately. Resolve named refs only after the new branch list arrives.
  const readPair = comparable && !wtStatus?.partial

  const compareKey = JSON.stringify([statsPath, baseRef, headRef, gen, refGen])
  const compared = compareResult?.key === compareKey ? compareResult : null
  const cachedPair = visit?.compare
  const compareStats = compared ? compared.stats : cachedPair?.base === baseRef && cachedPair.head === headRef ? cachedPair.stats : null
  useEffect(() => {
    if (!live || tab !== 'compare' || !readPair || sourceFailed) return
    const ctrl = new AbortController()
    const fail = (detail?: string): void => {
      if (!ctrl.signal.aborted) setCompareResult({ key: compareKey, stats: null, error: detail ?? '' })
    }
    fetchCompare(statsPath, baseRef, headRef, ctrl.signal)
      .then(value => {
        if (ctrl.signal.aborted) return
        if (value === null || value.error !== undefined) fail(value?.error)
        else {
          if (visit) visit.compare = { base: baseRef, head: headRef, stats: value }
          setCompareResult({ key: compareKey, stats: value })
        }
      })
      .catch(error => fail(error instanceof Error ? error.message : undefined))
    return () => ctrl.abort()
  }, [live, tab, readPair, sourceFailed, compareKey, baseRef, headRef, statsPath, fetchCompare])

  // The replace refresh cancels older reads. Its first new snapshot can
  // retire completed clicks, even when Git left the index unchanged.
  useEffect(() => {
    const afterWrite = statsSnapshot && beforeTickRefresh.current !== undefined && statsSnapshot !== beforeTickRefresh.current
    if (afterWrite) beforeTickRefresh.current = undefined
    const outstanding = new Set(sendingTicks.current)
    for (const tick of tickQueueRef.current) outstanding.add(tick.path)
    setPendingTicks(prev => {
      if (prev.size === 0) return prev
      const settled = settledTicks(stats.files, prev, afterWrite ? 'after-write' : 'background')
      if (settled.size === 0) return prev
      const next = new Map(prev)
      for (const path of settled.keys()) if (!outstanding.has(path)) next.delete(path)
      return next.size === prev.size ? prev : next
    })
  }, [statsSnapshot, stats.files])

  /** What the drawer's tree, diff and totals describe. */
  const shown = tab === 'history' ? commitStats : tab === 'compare' ? compareStats : stats
  const segments = useMemo(() => splitDiff(shown?.diff ?? ''), [shown?.diff])
  /** Names the view the per-file diff cache belongs to: one path means different
   *  content in the working tree, in each commit, and in each comparison. */
  const viewKey = tab === 'history'
    ? `commit:${commitHash ?? ''}`
    : preparingBase ? `compare:${preparingBase}...${MODULE_WORKTREE}`
    : tab === 'compare' ? `compare:${compareStats?.referenceRange?.base ?? baseRef}...${compareStats?.referenceRange?.head ?? headRef}` : 'worktree'
  /** Per-file diff fetcher bound to the active view. Stable per view, so the
   *  drawer's on-demand effect stops re-running on every render. */
  const fetchDiffForView = useCallback(
    (path: string, signal: AbortSignal): Promise<string> => {
      // Each tab asks its own question about the path. Compare used to ask
      // nothing at all — `fileDiff` had no way to take a ref range, so a file
      // the bundled payload did not carry simply had no detail, which is what
      // an added XML file past the payload cap looked like.
      const range = tab === 'compare' ? compareStats?.referenceRange ?? { base: baseRef, head: headRef } : undefined
      const commit = tab === 'history' ? commitHash ?? undefined : undefined
      return fetchFileDiff(statsPath, path, commit, range, signal)
    },
    [fetchFileDiff, statsPath, tab, commitHash, baseRef, headRef, compareStats?.referenceRange],
  )

  const { commitDraft, setCommitDraft, commitAmend, setCommitAmend } = useCommitDraft(statsKey)
  const activeSource = useRef(statsKey)
  activeSource.current = statsKey

  const knownSource = binding !== null || wtStatus?.repoRoot != null
  const waitingForSource = statsSnapshot == null && stats.branch.length === 0 && binding === null
  if (!docked && !open && (sourceFailed ? !knownSource : waitingForSource)) return null

  const refreshStatus = (): void => {
    if (statsPath !== undefined) reopenChanges(statsPath)
    refreshStats('replace')
    refreshWorktrees('replace')
  }

  const refresh = (): void => {
    manifests.invalidate(stats.repoRoot ?? statsPath)
    setRecoveryErrorPath(null)
    refreshStatus()
    setGen(g => g + 1)
  }

  const recover = async (): Promise<void> => {
    if (binding === null || missingPath === null || wtStatus?.bindingInherited || recoveringRef.current) return
    recoveringRef.current = true
    setRecovering(true)
    setRecoveryErrorPath(null)
    try {
      if (!await clearMissingWorktreeBinding(sessionId, missingPath, binding.enteredAt, new AbortController().signal)) setRecoveryErrorPath(missingPath)
    } catch {
      setRecoveryErrorPath(missingPath)
    } finally {
      refreshStatus()
      recoveringRef.current = false
      setRecovering(false)
    }
  }

  /**
   * Run one write operation, then refresh whatever it could have changed.
   *
   * The refresh is unconditional — a FAILED operation can still have changed the
   * tree. A pull that stops on a conflict has already written conflict markers
   * into the files, and a drawer still showing the pre-pull list would be
   * describing a working tree that no longer exists.
   */
  const runOp = async (op: GitOpName, payload: GitOpPayload = {}): Promise<GitOpResult> => {
    // The lock is the ref, not the `busy` state: a drain loop issues its calls
    // from one long-lived closure, and the state value captured at render
    // never changes under it. `busy` is set below for display only.
    if (checking) return { ok: false, failure: 'unknown', error: t('checkingModule') }
    if (busyRef.current !== null) return { ok: false, failure: 'unknown', error: 'another git operation is running' }
    busyRef.current = op
    setBusy(op)
    try {
      const signal = new AbortController().signal
      const result: GitOpResult = moduleFrame && (sourceFailed || !await isModuleRoot(fetchWorktreeStatus, statsPath, signal))
        ? { ok: false, failure: 'unknown', error: t('submoduleUnavailable') }
        : await runGitOp(op, statsPath, payload, signal)
      // Changing the banner moves the pane. A successful tick already shows
      // its result in the tree, so clear the previous banner only at the end.
      if (activeSource.current !== statsKey) return result
      if (result.ok && sendingTicks.current.size) beforeTickRefresh.current = statsQuery.getSnapshot(statsKey) ?? null
      if (result.ok && (op === 'stage' || op === 'unstage' || op === 'applyBlocks')) setOpResult(null)
      else setOpResult({ source: statsKey, op, result })
      return result
    } catch (error) {
      const result: GitOpResult = { ok: false, failure: 'unknown', error: error instanceof Error ? error.message : String(error) }
      if (activeSource.current === statsKey) setOpResult({ source: statsKey, op, result })
      return result
    } finally {
      busyRef.current = null
      setBusy(null)
      if (activeSource.current === statsKey) refresh()
      else refreshStatus()
    }
  }

  /**
   * Put a failure the drawer produced itself into the same banner git failures
   * use.
   *
   * Roll-back is the caller: it asks the host what a file's roll-back would do
   * before it does anything, and that question can fail on its own, with no
   * `runOp` behind it to report through. Everything else the drawer does is
   * either a git call or has a visible result of its own.
   */
  const reportOpError = (op: GitOpName, error: string): void => {
    setOpResult({ source: statsKey, op, result: { ok: false, failure: 'unknown', error } })
  }

  /** Wait for the git lock, so a queued tick batch waits out a heavy
   *  operation instead of being refused by it. */
  const waitNotBusy = async (): Promise<void> => {
    while (busyRef.current !== null) await new Promise(resolve => { setTimeout(resolve, TICK_RETRY_MS) })
  }

  /**
   * Hand queued ticks to git, one action-homogeneous batch at a time.
   *
   * One call at a time is what keeps a click from being dropped: two ticks
   * 120ms apart used to race for the lock and the loser vanished without even
   * an error. Now the second queues behind the first, and clicks arriving
   * while a batch runs join the next batch as one `git add a b c`.
   *
   * Everything the loop must see fresh it reads through a ref; the queue
   * itself is a ref because clicks arrive between the loop's awaits.
   */
  const drainTicks = async (): Promise<void> => {
    if (drainingRef.current) return
    drainingRef.current = true
    const epoch = tickEpochRef.current
    try {
      while (tickEpochRef.current === epoch) {
        // Wait for the lock before batching, not after: ticks that arrived
        // while a heavy operation held it then join one batch instead of
        // forming one per click.
        await waitNotBusy()
        if (tickEpochRef.current !== epoch) break
        const batch = nextBatch(tickQueueRef.current)
        if (batch === null) break
        const sent = new Set(batch.paths)
        sendingTicks.current = sent
        tickQueueRef.current = tickQueueRef.current.filter(tick => !sent.has(tick.path))
        const result = await runOp(batch.action, { paths: batch.paths })
        if (tickEpochRef.current !== epoch) break
        sendingTicks.current = new Set()
        if (!result.ok) {
          // A later click can request the same action again while Git is busy.
          for (const tick of tickQueueRef.current) sent.delete(tick.path)
          setPendingTicks(prev => {
            const next = new Map(prev)
            for (const path of sent) {
              if (next.get(path) === batch.action) next.delete(path)
            }
            return next
          })
        }
      }
    } finally {
      drainingRef.current = false
      // Clicks can arrive for a new source while the old loop still holds the lock.
      if (tickQueueRef.current.length) void drainRef.current()
    }
  }
  drainRef.current = drainTicks

  /** Paint the checkbox and file count together before the Git call starts. */
  const queueTicks = (action: TickAction, paths: readonly string[]): void => {
    if (paths.length === 0) return
    setPendingTicks(prev => {
      const next = new Map(prev)
      for (const path of paths) next.set(path, action)
      return next
    })
    for (const path of paths) tickQueueRef.current.push({ path, action })
    void drainRef.current()
  }

  /** Drawer source switch: the new path flips `statsPath` (the stats effect
   *  refetches); the gen bump clears on-demand diff caches, whose content is
   *  per-source. Picking the session's own worktree clears the override rather
   *  than pinning it, so a later agent enter/exit still moves the default. */
  const switchSource = (next: string): void => {
    setSourcePath(samePath(next, sessionPath) ? null : next)
    setGen(g => g + 1)
  }

  const appearance: Appearance = { mode, family }
  const theme = resolveTheme(appearance, hostDark)

  /** Persist alongside the state update, so the choice survives a reload. */
  const applyMode = (next: ColorMode): void => {
    setMode(next)
    writeStored(STORE_APPEARANCE, { mode: next, family })
  }
  const applyFamily = (next: ThemeFamily): void => {
    setFamily(next)
    writeStored(STORE_APPEARANCE, { mode, family: next })
  }

  /**
   * Apply one scope's styling, and optionally store it.
   *
   * The local update always happens first: a background is judged by looking at
   * it, and a round trip between the control and the change makes that
   * impossible. `persist` is false while a slider is being dragged — each store
   * is a file write on the host, and a range input emits one event per pixel.
   * @param scope - which scope to write.
   * @param entry - its new value.
   * @param persist - whether to send it to the host.
   * @returns the host's verdict, or a bare success when nothing was sent.
   */
  const applyStyle = async (scope: StyleScope, entry: StyleEntry, persist: boolean): Promise<{ ok: boolean; error?: string }> => {
    setStyle(prev => withScope(prev, scope, entry))
    if (!persist) return { ok: true }
    // A refusal leaves the optimistic value on screen but unsaved; re-reading
    // would silently discard what the user is looking at, so the menu says so.
    return saveStyle(statsPath, scope, entry, new AbortController().signal)
  }

  /**
   * Drag a pane divider.
   *
   * The upper bound is what keeps the diff readable: a pane may grow only into
   * space the other two do not need, so it is derived from the drawer's measured
   * width minus the neighbour's current width and the diff's minimum.
   * @param which - the pane being resized.
   * @param next - width in px the pointer implies.
   * @param measured - the drawer's inner width and the panes' current widths.
   * @param persist - whether to store it; false for intermediate drag frames.
   */
  const applyPane = (which: PaneWidthKey, next: number, measured: { drawer: number; commits: number; tree: number }, persist: boolean): void => {
    const min = which === 'commits' ? MIN_COMMITS_WIDTH : MIN_TREE_WIDTH
    const other = which === 'commits' ? measured.tree : measured.commits
    const clamped = clampPane(next, min, measured.drawer, other, MIN_DIFF_WIDTH)
    setPanes(prev => {
      const updated = { ...prev, [which]: clamped }
      if (persist) writeStored(STORE_PANES, updated)
      return updated
    })
  }

  /**
   * Drag the History tab's horizontal split.
   *
   * Clamped the same way `applyPane` clamps a width, and for the same reason:
   * a pane dragged to nothing reads as broken and offers nothing to drag back
   * out. The outer `Math.max` keeps the range from inverting in a drawer too
   * short to hold both floors — the list then simply takes its minimum.
   *
   * @param next - the height in px the pointer implies.
   * @param bodyHeight - the space the two stacked halves share.
   * @param persist - false for every intermediate frame of a drag, so a
   *   synchronous localStorage write never lands mid-resize.
   */
  const applyCommitsTall = (next: number, bodyHeight: number, persist: boolean): void => {
    const max = Math.max(MIN_COMMITS_HEIGHT, bodyHeight - MIN_STACKED_LOWER)
    const clamped = Math.min(Math.max(next, MIN_COMMITS_HEIGHT), max)
    setPanes(prev => {
      const updated = { ...prev, commitsTall: clamped }
      if (persist) writeStored(STORE_PANES, updated)
      return updated
    })
  }

  /**
   * Drag the leading edge. Clamped at both ends — below the minimum the three
   * panes stop fitting, and past the viewport there is nothing to reveal. The
   * drag itself measures from the card's own right edge, so the upper clamp
   * lands on the inset card width without restating the inset here.
   * Dragging ends maximization, since the user just chose a width.
   * @param next - width in px the pointer implies.
   * @param persist - whether to store it. False for every intermediate frame of
   *   a drag: `localStorage` writes synchronously, and one per pointermove would
   *   put a disk write in the middle of the resize.
   */
  const applyWidth = (next: number, persist: boolean): void => {
    const clamped = Math.min(Math.max(next, MIN_DRAWER_WIDTH), window.innerWidth)
    setWidth(clamped)
    setMaximized(false)
    if (persist) writeStored(STORE_WIDTH, clamped)
  }

  /**
   * Pick the History tab's arrangement.
   *
   * Written through immediately: unlike a drag this is one click, so there is
   * no intermediate frame to withhold a synchronous storage write for.
   * @param next - the arrangement to switch to.
   */
  const applyHistoryLayout = (next: HistoryLayout): void => {
    setHistoryLayout(next)
    writeStored(STORE_HISTORY_LAYOUT, next)
  }

  /**
   * Turn soft wrap on or off, and remember it.
   *
   * A plain function, like every other handler below the two guards above:
   * those `return null`s are the reason nothing past this point may be a HOOK.
   * A `useCallback` here rendered fewer hooks than the previous pass on the
   * frame the first stats arrived, which React reports as error #310 and the
   * shell reports as "slot entry crashed" — the chip simply vanishes.
   */
  const toggleWrap = (): void => {
    setWrap(prev => {
      writeStored(STORE_WRAP, !prev)
      return !prev
    })
  }

  const navigate: ModuleNavigation['navigate'] = (next, close) => {
    const restore = next ? undefined : (close ? moduleTrail[0] : moduleFrame)?.parent
    const parent = { tab, sourcePath, compareBase, compareHead, historyQuery, historyRef, commitHash, selected, collapsed }
    enteringModule.current = true
    restoredCommit.current = restore?.commitHash ?? null
    setCommitHash(null)
    setHistoryRef(restore?.historyRef ?? null)
    setSelected(next?.file ?? restore?.selected ?? null)
    setModuleView({
      restorePath: !next && !close && moduleFrame?.file ? moduleFrame.path + '/' + moduleFrame.file : undefined,
      changesList: !close && (next ?? moduleFrame)?.changesList,
    })
    if (next?.file && next.tab === 'files') {
      const key = pathKey(next.root)
      rememberPlace(key, modulePlace(placeAt(filesPlaces, key), next.file))
    }
    setModuleTrail(next ? next.sibling && moduleFrame
      ? [...moduleTrail.slice(0, -1), { ...next, parent: moduleFrame.parent }]
      : [...moduleTrail, { ...next, parent }] : close ? [] : moduleTrail.slice(0, -1))
    setTab(next?.tab ?? restore?.tab ?? 'changes')
    setSourcePath(restore?.sourcePath ?? null)
    setCompareBase(restore?.compareBase ?? null)
    setCompareHead(restore?.compareHead ?? null)
    restoreQuery(next?.tab === 'history' ? fileHistory(next.file) : restore?.historyQuery ?? '')
    setCollapsed(restore?.collapsed)
    setOpResult(null)
    setGen(g => g + 1)
  }

  const closePanel = () => {
    if (dock) return dock.close()
    if (moduleFrame) navigate(undefined, true)
    setOpen(false)
  }
  return (
    <>
      {dock ? null : <EnvCard
        stats={stats}
        unavailable={sourceFailed}
        t={t}
        wtName={binding?.name ?? null}
        title={stats.worktreePath}
        onClick={() => {
          if (openDock?.(sessionId)) { refreshStatus(); return }
          refresh()
          setOpen(true)
          setSourcePath(null)
          setTab('changes')
        }}
      />}
      {open || dock ? (
        <Drawer
          key={moduleFrame?.root ?? ''}
          modules={{ current: moduleFrame, manifests, previews, ...moduleView, navigate, fetchWorktreeStatus, fetchStats, fetchCompare, fetchModuleEntry, preparingBase }}
          docked={dock !== undefined} active={live} bindNativeClose={dock?.bindClose}
          sessionId={sessionId}
          inputActions={inputActions}
          referenceBridge={referenceBridge} referencePreview={referencePreview} annotations={annotations}
          stats={stats}
          shown={shown}
          /** Per-tab in-flight flags, so an empty pane can say "loading" instead
           *  of claiming the repository has nothing in it. */
          treeLoading={tab === 'changes' || tab === 'files' ? statsSnapshot === undefined
            : tab === 'history' ? historyLoading || (commitHash !== null && commitStats === null && !commitStatsFailed)
            : comparable && compared === null}
          treeError={tab === 'history' && commitStatsFailed ? t('commitStatsFailed') : undefined}
          compareError={tab === 'compare' ? compared?.error : undefined}
          sourceError={sourceFailed ? {
            message: moduleUnavailable ? t('submoduleUnavailable') : missingPath === null ? t('worktreeUnavailable') : t('worktreeMissing', { path: missingPath }),
            detail: missingPath !== null && samePath(recoveryErrorPath, missingPath) ? t('worktreeRecoveryFailed')
              : missingPath !== null && wtStatus?.bindingInherited ? t('worktreeMissingInherited')
              : missingPath === null ? stats.error : undefined,
            recover: missingPath !== null && !wtStatus?.bindingInherited ? recover : undefined,
            recovering,
          } : undefined}
          searchBranches={searchViewedBranches}
          historyLoading={historyLoading}
          tab={tab}
          onSwitchTab={setTab}
          commits={historyCommits}
          commitHash={commitHash}
          // The setter itself, not a wrapper: its identity is stable, which is
          // what lets the memoised commit rows skip a keystroke's re-render.
          onSelectCommit={setCommitHash}
          hasMoreCommits={historyHasMore}
          loadingMore={loadingMore}
          onLoadMoreCommits={loadMoreCommits}
          historyRef={effectiveHistoryRef}
          onHistoryRef={setHistoryRef}
          historyQuery={historyQuery}
          onHistoryQuery={tab === 'history' ? setHistoryQuery : restoreQuery}
          historyError={historyError}
          fetchAuthors={fetchAuthors}
          fetchRepoTree={fetchRepoTree}
          branches={branches} compareRefs={compareRefs}
          worktreeBranches={worktreeBranches}
          branchesTruncated={branchesTruncated}
          remoteBranches={remoteBranches}
          remoteBranchesTruncated={remoteBranchesTruncated}
          mainWorktreePath={mainWorktreePath}
          baseRef={baseRef}
          headRef={headRef}
          onBaseRef={setCompareBase}
          onHeadRef={ref => { if (moduleFrame) setCompareBase(baseRef); setCompareHead(ref) }}
          comparable={comparable}
          t={t}
          binding={binding}
          worktrees={worktrees}
          sessionPath={sessionPath}
          statsPath={statsPath}
          subscribeToChanges={subscribeToChanges}
          onOpenSource={refreshStatus}
          onSwitchSource={switchSource}
          segments={segments}
          selected={selected}
          onSelect={setSelected}
          maximized={maximized}
          onToggleMaximized={() => setMaximized(value => !value)}
          theme={theme}
          mode={mode}
          family={family}
          onMode={applyMode}
          onFamily={applyFamily}
          style={style}
          background={background}
          onStyle={applyStyle}
          width={width}
          onWidth={applyWidth}
          panes={panes}
          onPane={applyPane}
          onCommitsTall={applyCommitsTall}
          historyLayout={historyLayout}
          onHistoryLayout={applyHistoryLayout}
          onClose={closePanel}
          onRefresh={refresh}
          wrap={wrap}
          onToggleWrap={toggleWrap}
          commitDraft={commitDraft}
          onCommitDraft={setCommitDraft}
          commitAmend={commitAmend}
          onCommitAmend={setCommitAmend}
          sync={sync !== null && (sync.detached ? stats.detached : sync.branch === stats.branch)
            ? { ...sync, ahead: stats.ahead, behind: stats.behind } : null}
          busy={busy}
          opResult={opResult?.source === statsKey ? opResult : null}
          runOp={runOp}
          fetchDiscardPlan={fetchDiscardPlan}
          fetchDiscardFolderPlan={fetchDiscardFolderPlan}
          onOpError={reportOpError}
          pendingTicks={pendingTicks}
          onTick={queueTicks}
          fetchFileDiff={fetchDiffForView} fetchReferenceDiff={fetchFileDiff}
          fetchFileSides={fetchFileSides}
          fetchSubmoduleChanges={readSubmodule}
          writeChecked={!moduleFrame ? writeChecked : async (dir, path, text, sha, signal) =>
            !checking && !sourceFailed && samePath(dir, statsPath) && await isModuleRoot(fetchWorktreeStatus, dir, signal)
              ? writeChecked(dir, path, text, sha, signal) : { ok: false, error: t('submoduleUnavailable') }}
          fetchBlame={fetchBlame}
          fetchRevisionBlame={fetchRevisionBlame}
          fetchFileImage={fetchFileImage}
          fetchRevImage={fetchRevImage}
          fetchIgnoredDir={fetchIgnoredDir}
          viewKey={viewKey}
          gen={gen}
          collapsed={collapsed}
          filesPlaces={filesPlaces}
          onFilesPlace={rememberPlace}
          filesTrees={filesTrees}
          onFilesTree={rememberTree}
          onCollapsedChange={setCollapsed}
        />
      ) : null}
    </>
  )
}

/* ---------- header environment card ---------- */

/* ---------- drawer ---------- */

interface DrawerProps {
  modules: ModuleNavigation
  compareRefs: readonly string[]
  annotations?: AnnotationStore
  docked: boolean
  active: boolean
  referencePreview?: ReferencePreviewState
  bindNativeClose?: DockPresentation['bindClose']
  sessionId: string
  inputActions?: DraftActions
  referenceBridge: ReferenceBridge
  /** The working tree — always the commit-list source and the header's branch. */
  stats: WorkbenchStats
  /** What the tree/diff/totals describe: the working tree, or the picked commit
   *  (null while its fetch is in flight). */
  shown: WorkbenchStats | null
  tab: Tab
  onSwitchTab: (next: Tab) => void
  /** The whole history list: the bundled first page plus every page loaded since. */
  commits: readonly GitCommit[]
  commitHash: string | null
  onSelectCommit: (hash: string) => void
  hasMoreCommits: boolean
  loadingMore: boolean
  onLoadMoreCommits: () => void
  /** Ref the history list walks. */
  historyRef: string
  onHistoryRef: (ref: string) => void
  /** The history filter box's text — the single source of the LogFilter both
   *  the box's grammar and the funnel popup write into. */
  historyQuery: string
  onHistoryQuery: (query: string) => void
  /** git's complaint when the log failed (bad pattern/date), verbatim. */
  historyError: string | null
  /** Author roster for the funnel popup's user picker. */
  fetchAuthors: (worktreePath: string | undefined, ref: string, signal: AbortSignal) => Promise<{ authors: readonly AuthorEntry[]; truncated: boolean } | null>
  /** Every path on HEAD — the path picker's raw material. */
  fetchRepoTree: (worktreePath: string | undefined, signal: AbortSignal) => Promise<RepoTreeAnswer | null>
  fetchIgnoredDir: (worktreePath: string | undefined, dir: string, signal: AbortSignal) => Promise<DirRead | null>
  /** Every local branch — the ref pickers' options, worktree or not. */
  branches: readonly string[]
  /** Branches that have a worktree, grouped to the top of every picker. */
  worktreeBranches: readonly string[]
  /** Whether the host cut the branch list short. */
  branchesTruncated: boolean
  /** The switcher's remote-only rows, and the one path it is offered at. */
  remoteBranches: readonly string[]
  remoteBranchesTruncated: boolean
  mainWorktreePath: string | null
  baseRef: string
  headRef: string
  onBaseRef: (ref: string) => void
  onHeadRef: (ref: string) => void
  /** False when the two refs are missing or identical, which has nothing to show. */
  comparable: boolean
  t: Translate
  binding: WorktreeBinding | null
  /** Every worktree of the repository — the source picker's options. */
  worktrees: readonly WorktreeEntry[]
  /** The session's own worktree (bound one, else its cwd): the default option. */
  sessionPath: string | undefined
  /** Worktree currently read; kept at the panel (it owns the fetch path). */
  statsPath: string | undefined
  subscribeToChanges: WorkbenchProps['subscribeToChanges']
  onOpenSource: () => void
  onSwitchSource: (next: string) => void
  segments: Map<string, string>
  selected: string | null
  onSelect: (path: string | null) => void
  /** Whether the drawer fills the viewport. */
  maximized: boolean
  onToggleMaximized: () => void
  /** Resolved palette name for `data-gs-theme`. */
  theme: string
  mode: ColorMode
  family: ThemeFamily
  onMode: (next: ColorMode) => void
  onFamily: (next: ThemeFamily) => void
  /** Both styling scopes, unresolved — the menu edits them separately. */
  style: StyleSettings
  /** The background actually shown, already resolved; null for none. */
  background: StyleEntry | null
  /** Applies a styling change; `persist` is false for intermediate slider frames. */
  onStyle: (scope: StyleScope, entry: StyleEntry, persist: boolean) => Promise<{ ok: boolean; error?: string }>
  /** Dragged width in px; null keeps the responsive default. */
  width: number | null
  /** Applies a dragged width; `persist` is true only for the frame that ends the drag. */
  onWidth: (next: number, persist: boolean) => void
  /** Dragged pane widths; null on either side keeps that pane's CSS default. */
  panes: PaneWidths
  onPane: (which: PaneWidthKey, next: number, measured: { drawer: number; commits: number; tree: number }, persist: boolean) => void
  /** Drag the History tab's horizontal split: the commit list's height in px. */
  onCommitsTall: (next: number, bodyHeight: number, persist: boolean) => void
  /** Which way the History tab arranges its panes. */
  historyLayout: HistoryLayout
  onHistoryLayout: (next: HistoryLayout) => void
  onClose: () => void
  onRefresh: () => void
  /** Soft wrap, shared by every pane that shows code — the Files editor and
   *  both diff views — because it is one reading preference, not three. */
  wrap: boolean
  onToggleWrap: () => void
  /** Commit draft, lifted so a tab switch cannot discard it. */
  commitDraft: string
  onCommitDraft: (next: string) => void
  commitAmend: boolean
  onCommitAmend: (next: boolean) => void
  /** Divergence from the upstream; null outside a repo or before the first read. */
  sync: SyncStatus | null
  /** Whether the tree's file list is still in flight for the view on screen.
   *  The pane says "loading" rather than rendering the empty stand-in as a
   *  "no changes" claim the data has not made yet. */
  treeLoading: boolean
  /** Why the tree's list is empty when its fetch FAILED — shown instead of
   *  the loading note, which a failed commit-stats fetch used to sit on
   *  forever (null stats read as "still fetching"). */
  treeError?: string
  compareError?: string
  sourceError?: { message: string; detail?: string; recover?: () => Promise<void>; recovering: boolean }
  searchBranches: SearchBranches
  /** Whether the history list's first page is in flight — same rule. */
  historyLoading: boolean
  /** The write operation in flight, or null. Disables the others while set. */
  busy: GitOpName | null
  /** The last write operation's outcome, or null once a new one starts. */
  opResult: { op: GitOpName; result: GitOpResult } | null
  runOp: (op: GitOpName, payload?: GitOpPayload) => Promise<GitOpResult>
  fetchDiscardPlan: (worktreePath: string | undefined, path: string, signal: AbortSignal) => Promise<DiscardAnswer>
  fetchDiscardFolderPlan: WorkbenchProps['fetchDiscardFolderPlan']
  /** Say why an operation the drawer started did nothing. */
  onOpError: (op: GitOpName, error: string) => void
  /** Ticks awaiting their git call, keyed by path — overlaid over the file
   *  list so the click is on screen before git confirms it. */
  pendingTicks: ReadonlyMap<string, TickAction>
  /** Queue the git calls for a tick batch. */
  onTick: (action: TickAction, paths: readonly string[]) => void
  fetchReferenceDiff: WorkbenchProps['fetchFileDiff']
  fetchFileDiff: (path: string, signal: AbortSignal) => Promise<string>
  /** One layer of one file for the side-by-side pane; the drawer binds the source. */
  fetchFileSides: (worktreePath: string | undefined, path: string, layer: SideLayer, signal: AbortSignal) => Promise<FileSides | null>
  fetchSubmoduleChanges?: FetchSubmoduleChanges
  /** Save the side pane's editor buffer; the drawer binds the source. */
  writeChecked: (worktreePath: string | undefined, path: string, text: string, expectedSha: string, signal: AbortSignal) => Promise<WriteResult | null>
  fetchBlame: (worktreePath: string | undefined, path: string, signal: AbortSignal) => Promise<BlameAnswer | null>
  fetchRevisionBlame: FetchRevisionBlame
  fetchFileImage: (worktreePath: string | undefined, path: string, signal: AbortSignal) => Promise<FileImage | null>
  fetchRevImage: (worktreePath: string | undefined, rev: string, path: string, signal: AbortSignal) => Promise<FileImage | null>
  /** Identifies the view the per-file diff cache belongs to (working tree, or one commit). */
  viewKey: string
  gen: number
  collapsed: Set<string> | undefined
  filesPlaces: FilesPlaces
  onFilesPlace: (key: string, next: FilesPlace) => void
  filesTrees: ReadonlyMap<string, FilesTree>
  onFilesTree: (key: string, update: (prev: FilesTree) => FilesTree) => void
  onCollapsedChange: (next: Set<string>) => void
}

function Drawer({ docked, referencePreview, annotations, active: visible, bindNativeClose, sessionId, inputActions, referenceBridge, stats, shown, tab, onSwitchTab, commits, commitHash, onSelectCommit, hasMoreCommits, loadingMore, onLoadMoreCommits, historyRef, onHistoryRef, historyQuery, onHistoryQuery, historyError, treeError, compareError, sourceError, searchBranches, fetchAuthors, fetchRepoTree, fetchIgnoredDir, branches, worktreeBranches, branchesTruncated, remoteBranches, remoteBranchesTruncated, mainWorktreePath, baseRef, headRef, onBaseRef, onHeadRef, comparable, t, binding, worktrees, sessionPath, statsPath, subscribeToChanges, onOpenSource, onSwitchSource, modules, compareRefs, segments, selected, onSelect, maximized, onToggleMaximized, theme, mode, family, onMode, onFamily, style, background, onStyle, width, onWidth, panes, onPane, onCommitsTall, historyLayout, onHistoryLayout, onClose, onRefresh, wrap, onToggleWrap, commitDraft, onCommitDraft, commitAmend, onCommitAmend, sync, treeLoading, historyLoading, busy, opResult, runOp, fetchDiscardPlan, fetchDiscardFolderPlan, onOpError, pendingTicks, onTick, fetchFileDiff, fetchReferenceDiff, fetchFileSides, fetchSubmoduleChanges, writeChecked, fetchBlame, fetchRevisionBlame, fetchFileImage, fetchRevImage, viewKey, gen, collapsed, onCollapsedChange, filesPlaces, onFilesPlace, filesTrees, onFilesTree }: DrawerProps): ReactNode {
  // Empty stand-in while a commit's change set loads, so every hook below keeps a
  // stable shape and the panes simply render nothing.
  const body = shown ?? EMPTY_STATS
  /** The file list with ticks still awaiting git laid over them. The tree and
   *  the commit box read this, so a click moves its box and the "N ticked"
   *  counter in the click's own frame rather than a refetch later. Same
   *  reference as `body.files` whenever nothing is pending. */
  const tickedFiles = withPendingTicks(body.files, pendingTicks)
  /** Whether this view has nothing to show YET, as opposed to showing good data
   *  while a refresh lands over it. Derived once and handed to both the header
   *  and the tree: spelling it twice is what let the header get it wrong. */
  const pending = showsPending(treeLoading, body.files.length)
  /** The history filter's paths, which decide what a commit OPENS on. Only the
   *  history tab has one: the changes and compare trees are not filtered, and
   *  steering their default selection by a query the reader cannot see from
   *  there would be a spooky action. */
  const activeFilterPaths = useMemo(
    () => tab === 'history' ? parseLogQuery(historyQuery).paths : NO_PATHS,
    [tab, historyQuery],
  )
  /** Working-tree files the browser can open on top of what `repoTree` knows:
   *  `git ls-tree HEAD` cannot see an untracked file, and a browser that will
   *  not open the file you just created reads as broken. A deleted file is
   *  left out — opening it would only fail. */
  /** Which worktree the Files tab is remembering for. */
  const filesKey = pathKey(statsPath)
  const rememberPlaceHere = useCallback(
    (next: FilesPlace) => { onFilesPlace(filesKey, next) }, [onFilesPlace, filesKey])
  const rememberTreeHere = useCallback(
    (update: (prev: FilesTree) => FilesTree) => { onFilesTree(filesKey, update) }, [onFilesTree, filesKey])
  const browsablePaths = useMemo(
    () => stats.files.filter(file => file.status !== 'deleted').map(file => file.path),
    [stats.files],
  )
  // A selection the current source no longer lists (e.g. after a source or tab
  // switch) falls back to the filtered file, else the first — never a dangling
  // highlight. See `active-file.ts` for the order and the reasoning.
  const [dirtyFile, setDirtyFile] = useState<{ file: GitFile; source: string | undefined } | null>(null)
  const active = (tab === 'changes' ? dirtyFile?.file.path : undefined) ?? preferredFile(body.files, activeFilterPaths, selected)
  const activeFile = (tab === 'changes' ? dirtyFile?.file : undefined) ?? body.files.find(file => file.path === active) ?? null
  const [compareBlameOn, setCompareBlameOn] = useState(false)
  const frozenRange = tab === 'compare' ? body.referenceRange : undefined
  const compareBlameSource = useMemo<CompareBlameSource | undefined>(() => {
    if (!frozenRange || !activeFile || activeFile.binary) return undefined
    return {
      ...frozenRange, worktreePath: statsPath, path: activeFile.path,
      oldPath: activeFile.previousPath ?? activeFile.path, fetch: fetchRevisionBlame,
    }
  }, [frozenRange?.base, frozenRange?.head, statsPath, activeFile?.path, activeFile?.previousPath, activeFile?.binary, fetchRevisionBlame])
  const layoutRef = useRef<HTMLDivElement>(null)
  const commitLayout = useHistoryLayout(layoutRef, docked, historyLayout)
  const splitHistory = docked && tab === 'history' && commitLayout === 'columns'
  const [dockPages, setDockPages] = useState(() => {
    if (modules.current?.edit) return dockNavigate(DOCK_PAGES, 'files', 'code')
    return modules.changesList ? dockNavigate(DOCK_PAGES, 'changes', 'files') : DOCK_PAGES
  })
  const [openedRevisions, setOpenedRevisions] = useState<{ history: string | null; compare: string | null }>({ history: null, compare: null })
  const revisionView = `${filesKey}\x1f${viewKey}`
  const readonlyRevision = tab === 'history' || tab === 'compare'
  const showDetail = !readonlyRevision || openedRevisions[tab] === revisionView
  const showDockPage = (page: 'files' | 'code' | 'commits'): void => {
    if (readonlyRevision && page === 'code') setOpenedRevisions(prev => ({ ...prev, [tab]: revisionView }))
    setDockPages(prev => dockNavigate(prev, tab, page))
  }
  const selectHistoryCommit = useCallback((hash: string): void => {
    onSelectCommit(hash)
    setOpenedRevisions(prev => ({ ...prev, history: null }))
    setDockPages(prev => dockNavigate(prev, 'history', 'files'))
  }, [onSelectCommit])
  const openPath = tab === 'files' ? placeAt(filesPlaces, filesKey).open : active
  const detailPath = tab === 'changes' && dirtyFile !== null ? dirtyFile.source : statsPath
  const detailFile = useRef({ file: activeFile, source: detailPath })
  detailFile.current = { file: activeFile, source: detailPath }
  const [liveGen, setLiveGen] = useState(0)
  const { preview, previewFolder, askBlock, cancel, discardPending, folderDiscard, blockDiscard } = useDiscardConfirmation(
    statsPath, visible && tab === 'changes' && sourceError === undefined, fetchDiscardPlan, fetchDiscardFolderPlan,
  )
  const [fetched, setFetched] = useState<Map<string, string>>(new Map())
  const [loading, setLoading] = useState(false)
  const [diffFailure, setDiffFailure] = useState<{ key: string; gen: number } | null>(null)
  const bundled = active === null ? '' : segments.get(active) ?? ''
  // The cache spans views, so its key names one: the same path holds different
  // content in the working tree and in every commit.
  const activeKey = active === null ? null : `${viewKey}\x1f${active}`
  const diffFailed = diffFailure?.key === activeKey && diffFailure.gen === gen
  const [fallback, setFallback] = useState<string | null>(null)
  const needPatch = tab !== 'changes' || fallback === activeKey
  const segment = bundled.length > 0 ? bundled : activeKey === null ? '' : fetched.get(activeKey) ?? ''
  const revisionLink = useMemo(() => readonlyRevision && active && segment ? revisionGitlink(active, segment) : null,
    [readonlyRevision, active, segment])
  /** The CRLF phantom: listed modified, whole-file diff empty (see
   *  {@link isPhantomModified}). Changes-tab only — history and compare list
   *  files from real ref diffs, where an empty segment means a failed fetch,
   *  and the phantom notice would mislead. */
  const phantomListed = tab === 'changes' && isPhantomModified(activeFile?.status, segment)

  // On-demand diff for files absent from the bundled payload (cap-truncated
  // untracked files, oversize paths).
  useEffect(() => {
    const path = active
    if (!needPatch || tab === 'files' || !visible || sourceError !== undefined || !showDetail || diffFailed || path === null || activeKey === null || bundled.length > 0) return
    if (activeFile === null || activeFile.binary || detailPath !== statsPath) return
    if (fetched.has(activeKey)) return
    const ctrl = new AbortController()
    setLoading(true)
    fetchFileDiff(path, ctrl.signal)
      .then(diff => {
        if (ctrl.signal.aborted) return
        // delete+set refreshes the entry's recency, and the oldest entry goes
        // first — the same LRU COMMIT_CACHE_CAPACITY runs one screen up.
        setFetched(prev => {
          const next = new Map(prev)
          next.delete(activeKey)
          next.set(activeKey, diff)
          if (next.size > FETCHED_DIFF_CAPACITY) {
            const oldest = next.keys().next()
            if (!oldest.done) next.delete(oldest.value)
          }
          return next
        })
      })
      .catch(() => { if (!ctrl.signal.aborted) setDiffFailure({ key: activeKey, gen }) })
      .finally(() => { if (!ctrl.signal.aborted) setLoading(false) })
    return () => ctrl.abort()
  }, [tab, needPatch, visible, sourceError !== undefined, showDetail, diffFailed, active, activeKey, bundled, activeFile?.binary, detailPath, statsPath, fetched, fetchFileDiff, liveGen, gen])

  // Reset the on-demand cache when the generation (refresh) advances.
  useEffect(() => { setFetched(prev => prev.size ? new Map() : prev) }, [gen])

  // The side pane's dirty flag, reported upward: every gesture that would
  // drop the editor's buffer asks before it acts, and the layer tab is only
  // the rarest of them — clicking another file in the tree is this pane's
  // PRIMARY navigation. The guard is the little state machine in
  // side-edit.ts (gateLeave / leaveAsked / leaveAnswered / paneDirtyReport);
  // the PANE is the dirty flag's only writer, so the drawer never guesses
  // it — clearing the flag on a confirmed Leave is what let a no-op gesture
  // (the already-active tab, the already-shown file's row) disarm the guard
  // for every gesture after it.
  const [leaveGuard, setLeaveGuard] = useState<LeaveGuard>(LEAVE_GUARD_CLEAR)
  const [pendingLeave, setPendingLeave] = useState<(() => void) | null>(null)
  const onSideDirty = useCallback((dirty: boolean): void => {
    setLeaveGuard(prev => paneDirtyReport(prev, dirty))
    const { file, source } = detailFile.current
    setDirtyFile(prev => dirty && file !== null ? prev ?? { file, source } : null)
  }, [])
  const guardLeave = (act: () => void, same: boolean): void => {
    const gate = gateLeave(leaveGuard, same)
    if (gate.kind === 'wait') return
    if (gate.kind === 'ask') {
      setPendingLeave(() => act)
      setLeaveGuard(leaveAsked)
      return
    }
    act()
  }
  const settleLeaveAsk = (): void => {
    setPendingLeave(null)
    setLeaveGuard(leaveAnswered)
  }
  const confirmDrawerLeave = (): void => {
    const act = pendingLeave
    if (act === null) return
    // Leave closes the ask and runs the gesture; the flag keeps the pane's
    // last report. A real navigation's reset reports clean on its own; a
    // no-op gesture never should have prompted, and its Leave leaves the
    // guard armed.
    settleLeaveAsk()
    setDirtyFile(null)
    act()
  }
  const nativeClose = useRef<(close: () => void) => boolean>(() => true)
  nativeClose.current = close => {
    if (gateLeave(leaveGuard, false).kind === 'run') return true
    guardLeave(close, false)
    return false
  }
  useEffect(() => bindNativeClose?.(close => nativeClose.current(close)), [bindNativeClose])
  const closeDrawer = (): void => guardLeave(onClose, false)
  const leaveTab = (next: Tab): void => guardLeave(() => onSwitchTab(next), next === tab)
  // `active`, not `selected`: the pane's identity is the file it SHOWS, and
  // the preferred-file fallback can leave `selected` naming a file the pane
  // is not rendering — the row that changes nothing is the shown file's.
  const selectAndReveal = (path: string): void => guardLeave(() => { onSelect(path); showDockPage('code') }, path === active)
  // The source picker swaps the whole worktree under the drawer — the buffer
  // belongs to a file the new source may not even list. Picking the source
  // already on screen changes nothing, so it runs unguarded like every other
  // no-op gesture.
  const leaveSource = (next: string): void => guardLeave(() => onSwitchSource(next), samePath(next, statsPath))
  const moduleNav = useModuleNavigation({
    ...modules, t, tab, root: stats.repoRoot ?? statsPath, gen, fetchFileSides, guardLeave, searchBranches, subscribeToChanges,
    files: stats.files, activeChange: tab === 'changes' ? active ?? undefined : undefined, fetchSubmoduleChanges,
    enabled: (visible || !!modules.current?.verification) && !!fetchSubmoduleChanges && !sourceError,
    dirty: leaveGuard.dirty, busy: busy !== null || pendingTicks.size > 0,
    warmTree: async (child, signal) => {
      const key = pathKey(child)
      if (filesTrees.has(key)) return
      const tree = await fetchRepoTree(child, signal)
      if (!tree || signal.aborted) return
      onFilesTree(key, previous => previous.paths.length ? previous : {
        ...tree, ignored: tree.ignored ?? [], ignoredTruncated: tree.ignoredTruncated ?? false, children: NO_IGNORED_READS,
      })
    },
    openHere: (next, file, edit) => {
      if (file) onSelect(file)
      if (next === 'history') onHistoryQuery(fileHistory(file))
      if (file && next === 'files') rememberPlaceHere(modulePlace(placeAt(filesPlaces, filesKey), file))
      setDockPages(prev => dockNavigate(prev, next, edit ? 'code' : DOCK_PAGES[next]))
      onSwitchTab(next)
    },
  })
  // A gitlink picked as the first row has no open file to resume in the parent.
  const implicitLink = tab === 'changes' && !dirtyFile && active !== null && active !== selected && moduleNav.paths.has(active)
  const canResume = showDetail && openPath !== null && !implicitLink
  const dockPage = dockVisiblePage(tab, dockPages[tab], canResume, splitHistory)
  const media = { fetchFileImage, fetchRevImage, fetchRevisionBlame }

  // The host checks expectedEffect against fresh status for every write.
  // Only an explicitly reversible preview can run without confirmation.
  const askDiscard = async (file: GitFile): Promise<void> => {
    const next = await preview(file)
    if (!next) return
    if (next.kind === 'run') void runOp('discardFile', { path: file.path, expectedEffect: next.effect })
    else if (next.kind === 'refresh') onRefresh()
    else onOpError('discardFile', next.error)
  }

  const confirmDiscard = (): void => {
    const pending = discardPending
    if (!pending?.plan?.effect || busy !== null) return
    cancel()
    void runOp('discardFile', { path: pending.file.path, expectedEffect: pending.plan.effect })
  }

  const askFolderDiscard = async (folder: string): Promise<void> => {
    const answer = await previewFolder(folder)
    if (!answer) return
    if (answer === 'host-outdated') onOpError('discardFolder', t('discardFolderRestart'))
    else if ('error' in answer) onOpError('discardFolder', answer.error)
    else onRefresh()
  }

  const confirmFolderDiscard = (): void => {
    if (!folderDiscard?.plan || busy !== null) return
    cancel()
    const dirtyPath = dirtyFile?.source === statsPath ? dirtyFile?.file.path : undefined
    if (dirtyPath !== undefined && folderDiscard.plan.files.some(file => file.path === dirtyPath || file.previousPath === dirtyPath)) {
      onOpError('discardFolder', t('discardFolderDirty'))
      return
    }
    void runOp('discardFolder', { folder: folderDiscard.folder, token: folderDiscard.plan.token })
      .catch(error => onOpError('discardFolder', error instanceof Error ? error.message : String(error)))
  }

  /**
   * One block action from the side pane, routed the way `askDiscard` routes a
   * file's: stage and unstage are not destructive and run now, through the same
   * op machinery as every tick; discard is the irreversible one, so its click
   * only asks. The chain has no plan RPC to call — the consequence of reverting
   * THIS block's lines is fully stated by the pane's own rows — and the
   * "refuse if the answer changed" step is the host's stale check, which fires
   * on the diffSha the dialog was opened against.
   */
  const askBlockAction = (mode: BlockMode, ask: BlockAsk): Promise<GitOpResult> => {
    if (mode === 'discard') {
      askBlock(ask)
      return Promise.resolve({ ok: true })
    }
    return runOp('applyBlocks', { path: ask.path, layer: ask.layer, diffSha: ask.diffSha, lines: ask.lines, mode })
  }

  const confirmBlockDiscard = (): void => {
    const ask = blockDiscard
    if (ask === null || busy !== null) return
    cancel()
    void runOp('applyBlocks', { path: ask.path, layer: ask.layer, diffSha: ask.diffSha, lines: ask.lines, mode: 'discard' })
  }

  const drawerRef = useRef<HTMLDivElement>(null)
  const workingDetail = visible && tab === 'changes' && activeFile !== null
  const workingComparison = tab === 'compare' && (headRef === MODULE_WORKTREE || !!modules.preparingBase)
  useEffect(() => {
    if ((!workingDetail && !(workingComparison && visible)) || detailPath === undefined) return
    const prefix = 'worktree\x1f'
    let connected = false
    return subscribeToChanges(detailPath, frame => {
      if (frame.type !== 'ready' && frame.type !== 'change') return
      if (!connected && frame.type === 'ready') { connected = true; return }
      if (workingComparison) { setLiveGen(value => value + 1); return }
      const paths = frame.type === 'change' ? frame.change.paths : null
      const path = detailFile.current.file?.path
      if (path !== undefined && affectsFile(detailPath, paths, path)) setLiveGen(value => value + 1)
      setFetched(previous => {
        const next = new Map(previous)
        for (const key of previous.keys()) {
          if (key.startsWith(prefix) && affectsFile(detailPath, paths, key.slice(prefix.length))) next.delete(key)
        }
        return next.size === previous.size ? previous : next
      })
    })
  }, [detailPath, subscribeToChanges, workingDetail, workingComparison, visible])
  /** The two stacked halves' shared box, which the History split measures in. */
  const bodyRef = useRef<HTMLDivElement>(null)
  const commitsRef = useRef<HTMLDivElement>(null)
  const treeRef = useRef<HTMLDivElement>(null)
  const edgeDrag = usePaneDrag()

  /**
   * What a pane drag is clamped against: the drawer's inner width and what the
   * panes currently occupy. Read live, because the drawer itself can have been
   * resized since the last render.
   * @returns the three widths in px.
   */
  const measurePanes = (): { drawer: number; commits: number; tree: number } => {
    const commits = commitsRef.current?.getBoundingClientRect() ?? null
    const tree = treeRef.current?.getBoundingClientRect() ?? null
    return {
      drawer: drawerRef.current?.clientWidth ?? window.innerWidth,
      // Each width counts only where the pane is actually IN THE WAY of the
      // other. Stacked, the commit list spans the drawer above the row rather
      // than sitting beside the tree, and taking its width as the tree's
      // neighbour made the ceiling smaller than the floor — the tree stayed at
      // its minimum whatever the pointer did.
      commits: neighbourWidth(commits, tree),
      tree: neighbourWidth(tree, commits),
    }
  }

  /**
   * @param which - the pane a divider resizes.
   * @param ref - that pane's element, whose left edge the width is measured from.
   * @returns a drag handler for {@link PaneDivider}.
   */
  const paneDrag = (which: PaneWidthKey, ref: { current: HTMLDivElement | null }) =>
    (clientX: number, done: boolean): void => {
      const left = ref.current?.getBoundingClientRect().left
      if (left === undefined) return
      onPane(which, clientX - left, measurePanes(), done)
    }

  /** The drawer's leading edge, measured from the card's own right edge — fixed
   *  for the whole drag, so the inset between card and viewport is never
   *  restated in JS. */
  const edgeDragHandler = (clientX: number, done: boolean): void => {
    const right = drawerRef.current?.getBoundingClientRect().right ?? window.innerWidth
    onWidth(right - clientX, done)
  }

  /** A dragged pane width must beat the stylesheet's `max-width`, which was
   *  written for the undragged default. */
  const paneStyle = (px: number | null): CSSProperties | undefined =>
    px === null ? undefined : { width: `${px}px`, maxWidth: 'none' }

  /**
    * The History tab's commit list, sized by height instead. `flex: none` so
    * the height is the height — a flex child in a column would otherwise
    * stretch or shrink away from it.
    *
    * The floor and the ceiling are NOT applied here. A stored height is a
    * number of pixels, and the drag that produced it clamped against the body
    * as it stood at that moment; the window can be made shorter afterwards,
    * and then a height that was reasonable becomes taller than everything.
    * The lower half collapses to nothing and the handle is pushed past the
    * bottom edge — there is no longer anything on screen to drag back, which
    * is the one failure mode a resizable split must not have. So the clamp
    * lives in the stylesheet, against `100%` of whatever the body currently
    * is, from the same two constants the drag clamp uses. The reader's chosen
    * height is kept, not rewritten: make the window tall again and it returns.
    */
  const paneTall = (px: number | null): CSSProperties | undefined =>
    px === null ? undefined : { height: `${px}px`, flex: 'none' }

  /** The stacked split, measured from the top of the body rather than from the
   *  list: the list's own top is what the drag is moving the bottom of, and
   *  measuring from a moving edge makes the handle drift under the pointer. */
  const commitsTallDrag = (clientY: number, done: boolean): void => {
    const box = bodyRef.current?.getBoundingClientRect()
    if (box === undefined) return
    onCommitsTall(clientY - box.top, box.height, done)
  }

  /**
   * Whether the History tab is showing its stacked arrangement.
   *
   * Three things follow from it and they must agree: the body's direction, how
   * the commit list is sized, and which way its divider slides. Read from one
   * name so a fourth reader cannot be added out of step.
   */
  const stackedHistory = !docked && tab === 'history' && historyLayout === 'stacked'

  // Width and the background's three tunables are inline because both are live
  // user values; the stylesheet only says what reads them. The pane floors are
  // inline for a different reason: they belong to the drag clamp above, and
  // restating them in CSS would give one fact two homes that can disagree.
  const cardStyle: CSSProperties = {
    // `@types/react` 18's CSSProperties has no index signature for custom
    // properties, so every --gs-* group is asserted rather than declared.
    ...{
      '--gs-min-commits': `${MIN_COMMITS_WIDTH}px`,
      '--gs-min-tree': `${MIN_TREE_WIDTH}px`,
      '--gs-min-diff': `${MIN_DIFF_WIDTH}px`,
      '--gs-min-commits-tall': `${MIN_COMMITS_HEIGHT}px`,
      '--gs-min-stacked-lower': `${MIN_STACKED_LOWER}px`,
      // The commit row's height, which the lane graph also draws itself at.
      // Published rather than written into the stylesheet twice: the two
      // arrangements want different rows, and lanes only meet across the seam
      // between rows while both numbers come from `COMMIT_ROW_H`.
      '--gs-commit-row': `${COMMIT_ROW_H[commitLayout]}px`,
    } as CSSProperties,
    ...docked || maximized || width === null ? {} : { width: `${width}px` },
    ...background === null ? {} : {
      '--gs-bg-image': `url("${background.image}")`,
      '--gs-bg-blur': `${background.blur}px`,
      '--gs-veil': `${background.veil}%`,
    } as CSSProperties,
  }

  // The session header clips and masks its actions. Keep the entire overlay on
  // the document body so fixed positioning and hit testing use the viewport.
  const fileHeader = docked && activeFile ? <DockFileNavigation t={t} file={activeFile}
    version={referenceView(tab, shown, treeLoading && shown === null)} onList={() => {
      if (tab === 'changes') moduleNav.cancelSelection()
      showDockPage('files')
    }} /> : undefined
  const paneOwnsToolbar = activeFile !== null && !activeFile.binary && (tab === 'changes' || segment.length > 0)
    && !(shown === null && tab !== 'changes') && !(tab === 'compare' && !comparable)
  const previewOnly = !!modules.current?.verification
  usePreviewLock(drawerRef, previewOnly)
  const content = (
    <div
      ref={layoutRef}
      className={docked ? `${css.overlay} ${css.docked}` : maximized ? `${css.overlay} ${css.overlayMax}` : css.overlay}
      data-dock-page={docked ? dockPage : undefined}
      data-history-split={splitHistory ? '' : undefined}
      data-gs-theme={theme}
      data-gs-part="overlay"
      onClick={docked ? undefined : closeDrawer}
    >
      <FileActionsProvider
        key={`${viewKey}|${statsPath}`}
        t={t} sessionId={sessionId} worktreePath={body.worktreePath} excerptFile={activeFile} active={visible && !referencePreview}
        repoRoot={body.repoRoot ?? stats.repoRoot ?? null}
        view={referenceView(tab, shown, (tab === 'history' || tab === 'compare') && treeLoading
          || statsPath !== undefined && !samePath(body.worktreePath, statsPath))}
        bridge={referenceBridge} draftActions={inputActions} annotations={annotations}
        onReveal={() => showDockPage('code')}
        beforeAdd={act => docked ? act() : guardLeave(act, false)} onAdded={() => { if (!docked) onClose() }}
      >
      <div
        ref={drawerRef}
        className={css.drawer}
        style={cardStyle}
        data-gs-part="card"
        data-reference-preview={referencePreview ? '' : undefined}
        {...background === null ? {} : { 'data-gs-bg': '' }}
        role="dialog"
        aria-label={t('drawerLabel')}
        onClick={event => event.stopPropagation()}
      >
        {docked ? null : <div
          className={edgeDrag.dragging ? `${css.resizer} ${css.resizerActive}` : css.resizer}
          role="separator"
          aria-orientation="vertical"
          aria-label={t('resizeLabel')}
          onPointerDown={event => edgeDrag.start(event, edgeDragHandler)}
        />}
        {referencePreview ? <ReferencePreview target={referencePreview.target} onBack={referencePreview.close}
          changes={referencePreview.changes} line={referencePreview.line} batch={referencePreview.batch} select={referencePreview.select}
          t={t} palette={theme} active={visible} sessionId={sessionId} referenceBridge={referenceBridge} inputActions={inputActions}
          fetchFileDiff={fetchReferenceDiff} fetchFileSides={fetchFileSides} /> : null}
        <WorkbenchChrome
          t={t} docked={docked} tab={tab} onTab={leaveTab}
          source={{ t, worktrees, boundPath: binding?.worktreePath ?? null, sessionPath, statsPath, branch: stats.branch,
            detached: stats.detached, onOpen: onOpenSource, onSwitch: leaveSource }}
          switcher={samePath(mainWorktreePath, stats.repoRoot) && sourceError === undefined ? { t, branches, remoteBranches, worktrees,
            truncated: branchesTruncated || remoteBranchesTruncated, current: stats.detached ? '' : stats.branch,
            searchBranches, onViewWorktree: leaveSource,
            busy: busy !== null, onPick: row => { void runOp('switchBranch', switchPayload(row)) } } : null}
          settings={{ t, mode, family, onMode, onFamily, settings: style, onStyle }}
          path={stats.worktreePath} worktreeRoot={stats.repoRoot ?? stats.worktreePath}
          worktreeName={samePath(binding?.worktreePath, stats.repoRoot ?? stats.worktreePath) ? binding?.name : undefined}
          view={referenceView(tab, shown, treeLoading && shown === null)} totals={body} pending={pending}
          detached={stats.detached} wrap={wrap} onWrap={onToggleWrap} maximized={maximized} onMaximize={onToggleMaximized}
          onRefresh={onRefresh} onClose={closeDrawer}
          syncMenu={sourceError === undefined && tab === 'changes' && sync !== null && sync.hasRemote
            ? <SyncMenu t={t} sync={sync} busy={busy} onOp={(op, payload) => { void runOp(op, payload) }} /> : null}
          sync={sourceError === undefined && tab === 'changes' && sync !== null && sync.hasRemote
            ? <SyncBar t={t} sync={sync} busy={busy} onOp={(op, payload) => { void runOp(op, payload) }} /> : null}
        />
        {moduleNav.bar}
        {tab === 'compare' && sourceError === undefined ? (
          <CompareBar
            t={t}
            workingTarget={modules.current && samePath(modules.current.root, statsPath) ? MODULE_WORKTREE : undefined}
            branches={compareRefs}
            worktreeBranches={worktreeBranches}
            truncated={branchesTruncated || (!!modules.current && remoteBranchesTruncated)}
            baseRef={baseRef}
            headRef={headRef}
            searchBranches={moduleNav.searchRefs}
            onBaseRef={onBaseRef}
            onHeadRef={onHeadRef}
          />
        ) : null}
        {/* History's own toolbar: which ref is listed, and how the panes are
            arranged. The switch lives HERE rather than in the commit list's
            head because that head is about 340px wide in the column layout and
            already holds a title, a funnel and a search box — adding a fourth
            control pushed it off the pane, and the narrower the reader dragged
            the list the sooner it went. This row spans the drawer whichever
            arrangement is in force, so the control cannot be squeezed out of
            reach by the thing it controls.

            The bar renders for the whole tab, not only when there are branches
            to pick between: a repository with an unborn HEAD still has an
            arrangement, and a control that comes and goes is worse than one
            beside an empty space. */}
        {tab === 'history' ? (
          <div className={css.compareBar}>
            {compareRefs.length > 0 ? (
              <RefPicker
                t={t} label={t('historyRefLabel')} value={historyRef}
                branches={compareRefs} worktreeBranches={worktreeBranches}
                truncated={branchesTruncated || (!!modules.current && remoteBranchesTruncated)}
                searchBranches={moduleNav.searchRefs}
                onPick={onHistoryRef}
                extraLabel={t('allBranches')}
              />
            ) : null}
            {/* Two pressed-state buttons rather than one that toggles, so the
                arrangement in force is readable without knowing which way a
                toggle points. */}
            <div className={css.layoutSwitch} role="group" aria-label={t('historyLayout')}>
              <LayoutButton
                glyph={<ColumnsGlyph />}
                label={t('layoutColumns')}
                on={historyLayout === 'columns'}
                onPick={() => onHistoryLayout('columns')}
              />
              <LayoutButton
                glyph={<StackedGlyph />}
                label={t('layoutStacked')}
                on={historyLayout === 'stacked'}
                onPick={() => onHistoryLayout('stacked')}
              />
            </div>
          </div>
        ) : null}
        {/* Write operations act on the working tree, so they belong to the tab
            that shows it. A commit box under a historical diff would be asking
            which tree it commits. */}
        {opResult !== null ? (
          <div
            className={opResult.result.ok ? `${css.opBanner} ${css.opBannerOk}` : `${css.opBanner} ${css.opBannerBad}`}
            role="status"
          >{opMessage(t, opResult.op, opResult.result)}</div>
        ) : null}
        {/* History arranges itself two ways and the reader picks; see
            `history-layout.ts` for what each is good at. Stacked, the commit
            list spans the top and the tree and diff sit below it, so a subject
            is never cut; in columns the list is a pane beside them, so the log
            is as tall as the drawer. Everything else on the tab is identical,
            which is why one flag decides all three differences here. */}
        <div ref={bodyRef} className={css.body} data-stacked={stackedHistory ? '' : undefined}>
          {tab === 'history' ? (
            <>
              <CommitList
                paneRef={commitsRef}
                style={stackedHistory ? paneTall(panes.commitsTall ?? null) : paneStyle(panes.commits)}
                layout={commitLayout}
                t={t}
                loading={historyLoading}
                commits={commits}
                active={commitHash}
                onSelect={selectHistoryCommit}
                hasMore={hasMoreCommits}
                loadingMore={loadingMore}
                onLoadMore={onLoadMoreCommits}
                query={historyQuery}
                onQueryChange={onHistoryQuery}
                error={historyError}
                statsPath={statsPath}
                refName={historyRef}
                fetchAuthors={fetchAuthors}
                fetchRepoTree={fetchRepoTree}
              />
              {/* Each arrangement drags its own stored size — a width and a
                  height are separate fields, so switching back finds the pane
                  where it was left rather than reset. */}
              {stackedHistory
                ? <PaneDivider axis="y" label={t('resizeCommits')} onDrag={commitsTallDrag} />
                : <PaneDivider label={t('resizeCommits')} onDrag={paneDrag('commits', commitsRef)} />}
            </>
          ) : null}
          {sourceError !== undefined || compareError !== undefined || treeError !== undefined ? (
            <div className={`${css.opBanner} ${css.opBannerBad}`} role="alert">
              <div>{sourceError?.message ?? (compareError !== undefined ? t('compareFailed') : treeError)}</div>
              {sourceError?.detail ? <div>{sourceError.detail}</div> : compareError ? <div>{compareError}</div> : null}
              <button type="button" className={css.btn} onClick={onRefresh}>{t('retryRead')}</button>
              {sourceError?.recover ? <button type="button" className={css.btn} disabled={sourceError.recovering}
                onClick={() => guardLeave(() => { void sourceError.recover?.() }, false)}>{t('worktreeClearMissing')}</button> : null}
            </div>
          ) : null}
          {tab === 'compare' && !workingComparison && sourceError === undefined && compareError === undefined ? (
            !comparable ? <div className={css.empty}>{t('comparePick')}</div>
              : shown === null ? <div className={css.empty}>{t('loadingCompare')}</div>
              : body.files.length === 0 ? <div className={css.empty}>{t('compareEmptyHint', { base: baseRef ?? '', head: headRef ?? '' })}</div>
              : null
          ) : null}
          <div className={css.bodyRow} style={sourceError !== undefined || compareError !== undefined || treeError !== undefined
            ? { display: 'none' } : undefined}>
          {workingComparison && modules.current && fetchSubmoduleChanges && !sourceError ? (
            <SubmoduleComparison frame={modules.current} base={modules.preparingBase ?? baseRef} worktrees={worktrees}
              pendingRefs={!!modules.preparingBase}
              previewCache={modules.previews.comparison} previewOnly={previewOnly}
              media={media} renderActions={moduleNav.comparisonActions}
              read={fetchSubmoduleChanges} resolve={modules.fetchCompare} t={t} gen={gen + liveGen} palette={theme} wrap={wrap} />
          ) : tab === 'files' ? (
            <FileBrowser
              subscribeToChanges={subscribeToChanges} visible={visible} onCancelSubmodule={moduleNav.cancelOpen}
              prepareModule={moduleNav.prepare} clearIntent={moduleNav.clearIntent} openingModule={moduleNav.opening}
              submodulePaths={moduleNav.paths}
              onOpenSubmodule={fetchSubmoduleChanges ? moduleNav.openFiles : undefined}
              t={t}
              docked={docked} onShowCode={() => showDockPage('code')} onShowFiles={() => showDockPage('files')}
              palette={theme}
              statsPath={statsPath}
              extraPaths={browsablePaths}
              gen={gen}
              treeStyle={paneStyle(panes.tree)}
              treeRef={treeRef}
              divider={<PaneDivider label={t('resizeTree')} onDrag={paneDrag('tree', treeRef)} />}
              place={placeAt(filesPlaces, filesKey)}
              onPlace={rememberPlaceHere}
              cached={filesTrees.get(filesKey) ?? EMPTY_TREE}
              onTree={rememberTreeHere}
              wrap={wrap}
              fetchRepoTree={fetchRepoTree}
              fetchIgnoredDir={fetchIgnoredDir}
              fetchFileSides={fetchFileSides}
              writeChecked={writeChecked}
              fetchBlame={fetchBlame}
              fetchFileImage={fetchFileImage}
              onSaved={onRefresh}
              onDirtyChange={onSideDirty}
              onShowHistory={query => { onHistoryQuery(query); leaveTab('history') }}
            />
          ) : (
            <>
          <div ref={treeRef} className={css.treeCol} style={paneStyle(panes.tree)} data-gs-part="tree">
            {docked ? <DockListHeader t={t} history={tab === 'history' && !splitHistory} onBack={() => showDockPage('commits')}
              canResume={canResume} onResume={() => showDockPage('code')} /> : null}
            <FileTree
              t={t}
              scopeKey={viewKey}
              loading={pending}
              lead={tab === 'changes' ? t('workingTree') : undefined}
              files={tickedFiles}
              active={showDetail ? active : null}
              onSelect={tab === 'changes' && fetchSubmoduleChanges ? moduleNav.selectChange : selectAndReveal}
              collapsed={collapsed}
              onCollapsedChange={onCollapsedChange}
              // Ticks exist only for the working tree. A commit's contents were
              // decided long ago and a range's never were, so the column is
              // absent there rather than present and inert.
              //
              // A tick IS still the git call — `add` on the way in,
              // `restore --staged` on the way out, applied now rather than
              // saved up for Commit — but the call is queued, not raced: the
              // click paints itself through the overlay, the drain loop batches
              // the git calls, and a click that lands while another runs waits
              // its turn instead of being dropped. `checked` carries the
              // overlaid flags, so a second click reads the state the user is
              // looking at, not the pre-click payload.
              onCheck={tab === 'changes' ? (checked, state) => {
                const action = nextAction(state)
                const paths = pathsFor(checked, action)
                if (paths.length > 0) onTick(action, paths)
              } : undefined}
              // Rollback is available only for working-tree changes.
              onDiscard={tab === 'changes' ? askDiscard : undefined}
              onDiscardFolder={tab === 'changes' ? folder => { void askFolderDiscard(folder) } : undefined}
              footer={!docked && tab === 'changes'
                ? (
                  <CommitBox
                    t={t} files={tickedFiles} busy={busy} onOp={runOp}
                    message={commitDraft} onMessage={onCommitDraft}
                    amend={commitAmend} onAmend={onCommitAmend}
                  />
                )
                : undefined}
            />
          </div>
          <PaneDivider label={t('resizeTree')} onDrag={paneDrag('tree', treeRef)} />
          {showDetail ? <div className={css.diffPane} data-gs-part="diff">
            {activeFile === null ? null : docked ? (
              paneOwnsToolbar ? null : <EditorToolbar file={fileHeader} className={css.fileActionBar}>
                <EditorMenu t={t} file={activeFile} />
              </EditorToolbar>
            ) : (
              <div className={css.fileActionBar}>
                <code title={activeFile.path}>{activeFile.path}</code>
                <AddFileButton file={activeFile} />
                <FileMenuButton file={activeFile} />
              </div>
            )}
            {activeFile !== null && activeFile.previousPath !== undefined ? (
              <div className={css.renameLine}>{t('renamedFrom')} <code>{activeFile.previousPath}</code></div>
            ) : null}
            {(shown === null && tab !== 'changes') || (tab === 'compare' && !comparable) || (previewOnly && activeFile?.binary) ? null
              : activeFile !== null && activeFile.binary ? (
                // A picture where there is one; the "binary file" sentence
                // where there is not. Which blob holds it is the view's to
                // say (image-source.ts); the pane only asks and draws.
                <BinaryFilePane
                  t={t}
                  statsPath={statsPath}
                  path={activeFile.path}
                  source={imageSourceFor(
                    tab,
                    activeFile.status,
                    commitHash,
                    commits.find(commit => commit.hash === commitHash)?.parents ?? NO_PATHS,
                    body.referenceRange?.base ?? baseRef,
                    body.referenceRange?.head ?? headRef,
                  )}
                  gen={tab === 'changes' ? gen + liveGen : gen}
                  fetchFileImage={fetchFileImage}
                  fetchRevImage={fetchRevImage}
                />
              ) : tab === 'changes' && active !== null ? (
                <SideBySideView
                  t={t}
                  preferInline={docked}
                  fileHeader={fileHeader}
                  path={active}
                  palette={theme}
                  wrap={wrap}
                  statsPath={detailPath}
                  fetchSides={fetchFileSides}
                  previewCache={modules.current ? modules.previews.sides : undefined} previewOnly={previewOnly}
                  onSelectionRead={moduleNav.onSelectionRead}
                  onOpenSubmodule={fetchSubmoduleChanges ? moduleNav.openChanges : undefined}
                  writeChecked={writeChecked}
                  scopeKey={viewKey}
                  gen={gen + liveGen}
                  fallbackSegment={segment}
                  onNeedFallback={() => setFallback(activeKey)}
                  fallbackLoading={loading && segment.length === 0}
                  phantomListed={phantomListed}
                  onBlockAction={askBlockAction}
                  onSaved={onRefresh}
                  onDirtyChange={onSideDirty}
                />
              ) : diffFailed ? (
                <div className={css.empty} role="alert">
                  {t('fileDiffFailed')} <button type="button" className={css.btn} onClick={() => setDiffFailure(null)}>{t('retryRead')}</button>
                </div>
              ) : loading && segment.length === 0 ? (
                <div className={css.empty}>{t('loadingDiff')}</div>
              ) : revisionLink && fetchSubmoduleChanges ? (
                <SubmoduleChanges key={activeKey} t={t} palette={theme} wrap={wrap} range={revisionLink}
                  previewOnly={previewOnly} previewCache={modules.current ? modules.previews.comparison : undefined}
                  root={stats.repoRoot ?? statsPath} gen={gen} read={fetchSubmoduleChanges} renderActions={moduleNav.actions} revision={{ segment, fileHeader }}
                  media={media} initialFile={moduleNav.initialFile(revisionLink.path)} />
              ) : segment.length > 0 ? (
                <DiffView segment={segment} path={active ?? ''} palette={theme} t={t} wrap={wrap} fileHeader={fileHeader}
                  blameSource={visible && !referencePreview && compareBlameOn ? compareBlameSource : undefined}
                  onToggleBlame={compareBlameSource ? () => setCompareBlameOn(on => !on) : undefined} />
              ) : (
                <div className={css.empty}>{t('noTextDiff')}</div>
              )}
          </div> : null}
            </>
          )}
          </div>
        </div>
        <AnnotationsPanel t={t} />
        {docked && tab === 'changes' && sourceError === undefined ? <DockCommitPanel t={t} count={tickedFiles.filter(file => file.staged === true).length}>
          <CommitBox t={t} files={tickedFiles} busy={busy} onOp={runOp} message={commitDraft} onMessage={onCommitDraft}
            amend={commitAmend} onAmend={onCommitAmend} />
        </DockCommitPanel> : null}
        {discardPending !== null ? (
          <DiscardConfirm
            t={t}
            body={discardPending.plan
              ? discardBodyText(t, discardPending.file, discardPending.plan)
              : <span role="status">{t('discardChecking', { path: discardPending.file.path })}</span>}
            disabled={!discardPending.plan?.effect || busy !== null}
            onCancel={cancel}
            onConfirm={confirmDiscard}
          />
        ) : null}
        {folderDiscard !== null ? (
          <DiscardConfirm
            t={t}
            body={folderDiscard.plan
              ? <FolderDiscardContents t={t} folder={folderDiscard.folder} plan={folderDiscard.plan} />
              : <span role="status">{t('discardChecking', { path: folderDiscard.folder })}</span>}
            disabled={!folderDiscard.plan || busy !== null}
            onCancel={cancel}
            onConfirm={confirmFolderDiscard}
          />
        ) : null}
        {blockDiscard !== null ? (
          <DiscardConfirm
            t={t}
            body={blockDiscardBodyText(
              t,
              blockDiscard,
              body.files.find(file => file.path === blockDiscard.path),
            )}
            disabled={busy !== null}
            onCancel={cancel}
            onConfirm={confirmBlockDiscard}
          />
        ) : null}
        {/* The drawer-level unsaved-edits guard: the file being left is the
            one the reader was editing, and the deferred gesture — another
            file, another tab, closing — runs only on the dialog's answer. */}
        {pendingLeave !== null ? (
          <LeaveEditsConfirm
            t={t}
            path={active ?? ''}
            onCancel={settleLeaveAsk}
            onConfirm={confirmDrawerLeave}
          />
        ) : null}
      </div>
      </FileActionsProvider>
    </div>
  )
  return docked ? content : createPortal(content, document.body)
}
