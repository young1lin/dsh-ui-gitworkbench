/**
 * The Files tab: open any file in the repository, read it, blame it, edit it.
 *
 * The Changes tab lists what git has something to say about, which is the
 * wrong list for "who wrote this line" — that question is almost always about
 * a file nobody has touched today. So this view browses the repository itself:
 * the tracked paths `repoTree` reports, plus whatever exists in the working
 * tree but not in HEAD, because a browser that cannot open the file you just
 * created reads as broken rather than as principled.
 *
 * Nothing here needed a new host RPC. `fileSides` already carries the whole
 * working-tree text (it is the editor's initial buffer in the diff pane) along
 * with the binary, size and encoding guards attached to it; `writeChecked`
 * already refuses a save whose sha moved; `blame` already answers per line.
 * This view is those three, arranged around a tree.
 *
 * Blame renders in a CodeMirror gutter rather than a column of the pane's own
 * grid, because here the file IS the editor. It is withheld while the buffer
 * is dirty: once lines have been typed the numbers no longer match the commits
 * behind them, and an annotation quietly pointing at the wrong line is worse
 * than no annotation.
 *
 * @module @young1lin/dsh-ui-gitworkbench/client/FileBrowser
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'

import css from './GitWorkbenchPanel.module.css'
import { CodeEditor } from './CodeEditor.tsx'
import { buildDirTree } from './dir-tree.ts'
import { ancestorsOf, isIgnoredPath, mergePaths, rootFiles, splitIgnored, treeRows } from './file-rows.ts'
import { useFileSearch } from './use-file-search.ts'
import { useRowWindow } from './use-row-window.ts'
import { NO_IGNORED_READS, anyDirTruncated, attachReads, rememberDir, type DirRead } from './ignored-cache.ts'
import { NO_PLACE, openAt, reconcilePlace, toggleDir, type FilesPlace } from './files-place.ts'
import { sameList } from './stable-list.ts'
import { affectsFile } from './worktree-view.ts'
import { useRefreshQueue } from './use-refresh-queue.ts'
import { PathDirGlyph, PathFileGlyph } from './glyphs.tsx'
import { AddExcerptButton, AddFileButton, FileMenuButton, useFileActions } from './FileActions.tsx'
import { IconActionButton } from './IconActionButton.tsx'
import { DockFileNavigation, DockListHeader } from './DockNavigation.tsx'
import { EditorMenu, EditorToolbar } from './EditorToolbar.tsx'
import { editorQuote, type EditorSelection } from './editor-quote.ts'
import { ImageView, type Picture } from './ImageView.tsx'
import { decodeBase64, formatBytes, looksLikeImagePath, shouldAskForImage } from './image-view.ts'
import { IMAGE_BYTE_CAP, sniffImage } from '../image-sniff.ts'
import { blameWhen, shortHash } from './blame-view.ts'
import { emptyQueryFilter, serializeLogQuery } from './log-filter-query.ts'
import { highlightRange, shikiLangOf, shikiThemeOf, subscribeGrammarLoaded } from './highlight.ts'
import type { PaintFn } from './CodeEditor.tsx'
import { detectIndent } from './indent.ts'
import {
  DISARMED, applySaveOk, applySides, armRefusal, isDirty, markConflict, openSides,
  type EditState, type WriteResult,
} from './side-edit.ts'
import { lineEndingOf, withLineEnding } from './line-endings.ts'
import type { BlameAnswer, BlameLine, FileImage, FileSides, FilesTree, RepoTreeAnswer, SideLayer, Translate, WorkbenchProps } from './GitWorkbenchPanel.tsx'

const FILE_ROW_HEIGHT = 24 // --gs-h-compact

/** Indent per tree level, in em. Matches the changes tree's own step. */
const INDENT_EM = 0.85

export function FileBrowser({
  t, palette, statsPath, extraPaths, gen, treeStyle, treeRef, divider, place, onPlace, cached, onTree, wrap,
  fetchRepoTree, fetchIgnoredDir, fetchFileSides, writeChecked, fetchBlame, fetchFileImage, onSaved, onDirtyChange, onShowHistory,
  docked = false, onShowCode, onShowFiles, submodulePaths, onOpenSubmodule, onCancelSubmodule, prepareModule, clearIntent,
  visible = true, subscribeToChanges, openingModule = false,
}: {
  docked?: boolean
  onShowCode?: () => void
  onShowFiles?: () => void
  /** Gitlinks open a child repository through the drawer's unsaved-edits guard. */
  submodulePaths?: ReadonlySet<string>
  openingModule?: boolean
  prepareModule?: (path: string) => void
  clearIntent?: () => void
  onOpenSubmodule?: (path: string, confirmed?: boolean) => void | Promise<'file' | void>
  onCancelSubmodule?: () => void
  visible?: boolean
  subscribeToChanges?: WorkbenchProps['subscribeToChanges']
  t: Translate
  palette: string
  statsPath: string | undefined
  /** Working-tree paths that are not in HEAD — untracked files, which
   *  `git ls-tree` cannot know about. Deleted files are filtered out by the
   *  caller: opening one would only fail. */
  extraPaths: readonly string[]
  /** Refresh generation; a new one re-reads the tree and the open file. */
  gen: number
  treeStyle: CSSProperties | undefined
  treeRef: { current: HTMLDivElement | null }
  /** The drawer's own drag handle, passed in rather than imported, so this
   *  module does not import a value out of the panel that imports it. */
  divider: ReactNode
  fetchRepoTree: (worktreePath: string | undefined, signal: AbortSignal) => Promise<RepoTreeAnswer | null>
  /** One level of one ignored directory, read from the filesystem: git
   *  collapses ignored directories by design and cannot be asked for their
   *  contents scoped, so the expansion of a `node_modules/` row is a disk
   *  read, not a git listing. */
  fetchIgnoredDir: (worktreePath: string | undefined, dir: string, signal: AbortSignal) => Promise<DirRead | null>
  fetchFileSides: (worktreePath: string | undefined, path: string, layer: SideLayer, signal: AbortSignal) => Promise<FileSides | null>
  writeChecked: (worktreePath: string | undefined, path: string, text: string, expectedSha: string, signal: AbortSignal) => Promise<WriteResult | null>
  fetchBlame: (worktreePath: string | undefined, path: string, signal: AbortSignal) => Promise<BlameAnswer | null>
  /** One file's bytes, when the host confirms they are an image. */
  fetchFileImage: (worktreePath: string | undefined, path: string, signal: AbortSignal) => Promise<FileImage | null>
  /** After a successful save: the drawer re-reads, since the file moved. */
  onSaved: () => void
  /** The unsaved-edits flag the drawer guards its own gestures on. */
  onDirtyChange: (dirty: boolean) => void
  /** Hand a filter query to the History tab and switch to it. */
  onShowHistory: (query: string) => void
  /** Where the reader is — held above this component because this component
   *  unmounts every time the reader looks at another tab. */
  place: FilesPlace
  onPlace: (next: FilesPlace) => void
  /** The last file list read, kept for the same reason: coming back should
   *  render the tree, not blank it while the repository is re-read. The
   *  ignored fields carry the collapsed listing and every lazy directory's
   *  read children. */
  cached: FilesTree
  /** An UPDATER rather than a value: lazy directory reads land concurrently,
   *  and a write built from a tree that a sibling write already replaced
   *  drops that sibling's children on the floor. */
  onTree: (update: (prev: FilesTree) => FilesTree) => void
  /** Soft wrap for the editor. The drawer's header owns the switch, so the
   *  Files tab and the diff panes cannot disagree about it. */
  wrap: boolean
}): ReactNode {
  const { open, query, blameOn } = place
  const fileActions = useFileActions()
  const { paths, truncated, ignored, ignoredTruncated, ignoredError, children } = cached
  const expanded = useMemo(() => new Set(place.expanded), [place.expanded])
  /** A file that was open and is not in the repository any more. Reported
   *  rather than silently applied: a selection that clears itself with no
   *  explanation reads as a bug. */
  const [vanished, setVanished] = useState<string | null>(null)
  const [editorSelection, setEditorSelection] = useState<EditorSelection | null>(null)
  const [answerSides, setSides] = useState<FileSides | null>(null)
  const [loading, setLoading] = useState(false)
  const [edit, setEdit] = useState<EditState>(DISARMED)
  const [saving, setSaving] = useState(false)
  const [saveFailed, setSaveFailed] = useState<string | null>(null)
  const [blame, setBlame] = useState<BlameAnswer | null>(null)
  /**
   * The host's answer about this file's bytes, tagged with the path it is
   * about. The tag is what keeps the PREVIOUS file's picture off the screen
   * while the next one is being fetched — without it, clicking through a
   * directory of screenshots shows each one under the following one's name.
   */
  const [image, setImage] = useState<{ readonly path: string; readonly answer: FileImage | null } | null>(null)
  /** Reading an SVG's markup rather than looking at the picture it draws. */
  const [asSource, setAsSource] = useState(false)
  // "Asked and got nothing" must not render as "not asked": a toggle that
  // lights up and then shows an empty gutter reads as broken.
  const [blameFailed, setBlameFailed] = useState(false)
  /** A file click held back by unsaved edits, waiting on the reader's answer. */
  const [pending, setPending] = useState<string | null>(null)
  /** The line whose commit the reader asked to see, 1-based. */
  const [picked, setPicked] = useState<number | null>(null)
  const [refetch, setRefetch] = useState(0)
  const { revision: treeGen, refresh: refreshTree, begin: beginTree } = useRefreshQueue()
  const { revision: fileGen, refresh: refreshFile, begin: beginFile } = useRefreshQueue()
  /** Which file the buffer currently belongs to, so a refetch can be told
   *  apart from a genuine open. */
  const openRef = useRef<string | null>(null)
  // Only a click may enter a checkout. Restoring a prior selection on Back
  // must never immediately jump into the same child again.
  const requestedFile = useRef<string | null>(null)
  /**
   * Files this view has actually shown, on disk, since it mounted.
   *
   * The vanished notice means "it disappeared while you were here". A place
   * restored from a previous run carries a path that may have been deleted
   * days ago, and reporting that on the first open would be an apology for
   * something the reader does not remember doing — so a path that was never
   * successfully shown is dropped in silence instead.
   */
  const shownRef = useRef<Set<string>>(new Set())
  // A grammar loads asynchronously the first time a language is seen; this
  // counter re-renders the highlight once it lands.
  const [grammarTick, setGrammarTick] = useState(0)

  const dirty = isDirty(edit)
  const dirtyRef = useRef(dirty)
  dirtyRef.current = dirty
  const links = onOpenSubmodule ? submodulePaths : undefined
  // Never put the last file's buffer or actions under the next file's name.
  const sides = openRef.current === open ? answerSides : null
  const learnedLink = onOpenSubmodule && answerSides?.submodule ? openRef.current : null
  const showLink = !!onOpenSubmodule && !dirty && !!sides?.submodule

  useEffect(() => subscribeGrammarLoaded(() => { setGrammarTick(n => n + 1) }), [])
  useEffect(() => { onDirtyChange(dirty) }, [dirty, onDirtyChange])

  // Give a checkout switch priority over refreshing the tree being left.
  // On cancellation flush one update, scoped to the file still on screen.
  const deferred = useRef<{ root?: string; tree?: boolean; file?: string }>({})
  useEffect(() => {
    if (!visible || !statsPath || !subscribeToChanges) return
    const changes = deferred.current
    if (!openingModule && changes.root === statsPath) {
      if (changes.tree) refreshTree()
      if (changes.file === open) refreshFile()
      deferred.current = {}
    }
    return subscribeToChanges(statsPath, frame => {
      if (frame.type !== 'change') return
      const { paths } = frame.change
      const affected = open !== null && affectsFile(statsPath, paths, open)
      if (openingModule) {
        if (deferred.current.root !== statsPath) deferred.current = { root: statsPath }
        if (paths === null) deferred.current.tree = true
        if (affected) deferred.current.file = open
        return
      }
      if (paths === null) refreshTree()
      if (affected) refreshFile()
    }, false)
  }, [visible, statsPath, subscribeToChanges, open, openingModule, refreshTree, refreshFile])

  // The repository's paths.
  useEffect(() => {
    if (!visible) return
    const ctrl = new AbortController()
    let alive = true
    void fetchRepoTree(statsPath, ctrl.signal)
      .then(answer => {
        if (!alive || answer === null) return
        // A refresh starts the lazy children over: the tree they were read
        // against is gone. The ignored fields are optional against an older
        // host half, which then simply has no ignored rows to show.
        const ignored = answer.ignored ?? []
        onTree(prev => ({
          paths: sameList(prev.paths, answer.paths) ? prev.paths : answer.paths,
          truncated: answer.truncated,
          ignored: sameList(prev.ignored, ignored) ? prev.ignored : ignored,
          ignoredTruncated: answer.ignoredTruncated ?? false,
          // Omitted, not undefined: the field says WHY the listing is missing,
          // and a present-but-undefined key would read as an empty reason.
          ...(answer.ignoredError !== undefined ? { ignoredError: answer.ignoredError } : {}),
          children: NO_IGNORED_READS,
        }))
      })
      .catch(() => { /* an old host half: the tree stays empty and says so */ })
      .finally(beginTree(ctrl.signal))
    return () => { alive = false; ctrl.abort() }
  }, [visible, fetchRepoTree, statsPath, gen, treeGen, onTree, beginTree])

  // The open file's text. `unstaged` is the layer whose target is the file on
  // disk — the only one this view is about.
  useEffect(() => {
    if (!visible) return
    if (open === null) { setLoading(false); setSides(null); setEdit(DISARMED); return }
    const ctrl = new AbortController()
    let alive = true
    const failed = () => {
      if (!alive || (openRef.current === open && dirtyRef.current)) return
      setSides(null)
      setEdit(DISARMED)
    }
    setLoading(true)
    void fetchFileSides(statsPath, open, 'unstaged', ctrl.signal)
      .then(answer => {
        if (!alive) return
        const clicked = requestedFile.current === open
        requestedFile.current = null
        if (answer === null) { failed(); return }
        // A NEW file adopts the payload outright; a refetch of the SAME file
        // — the drawer's poll, a worktree switch, the refetch a refused save
        // triggers — goes through applySides, which keeps a dirty buffer and
        // only records that the file moved underneath. Without that split,
        // every poll silently threw away whatever had been typed since the
        // last one. Armed straight away because this view IS an editor and
        // there is no gesture to arm with; openSides adopts a payload it
        // must not hold disarmed, so the text is on screen under the notice.
        const fresh = openRef.current !== open
        openRef.current = open
        // A replacement binary or oversized file must not hide an unsaved editor.
        if (fresh || !dirtyRef.current) setSides(answer)
        if (clicked && answer.submodule) void acts.current.onOpenSubmodule?.(open, true)
        // An empty target sha means git has no blob for it: the path is not a
        // file on disk, so this view never showed it.
        if (answer.targetSha.length > 0 && open !== null) shownRef.current.add(open)
        setEdit(prev => fresh || !prev.armed ? openSides(answer) : applySides(prev, answer))
      })
      .catch(failed)
      .finally(beginFile(ctrl.signal))
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false; ctrl.abort() }
  }, [visible, open, fetchFileSides, statsPath, gen, refetch, fileGen, beginFile])

  useEffect(() => {
    if (!visible || !blameOn || open === null || showLink) { setBlame(null); setBlameFailed(false); return }
    const ctrl = new AbortController()
    let alive = true
    setBlameFailed(false)
    void fetchBlame(statsPath, open, ctrl.signal)
      .then(answer => {
        if (!alive) return
        setBlame(answer)
        setBlameFailed(answer === null)
      })
      .catch(() => { if (alive) { setBlame(null); setBlameFailed(true) } })
    return () => { alive = false; ctrl.abort() }
  }, [visible, blameOn, open, showLink, fetchBlame, statsPath, gen, refetch, fileGen])

  // A file the text side declined may still be worth showing. `sides` is the
  // trigger rather than the file's name because the name is not evidence:
  // asking is driven by what the TEXT path concluded, and the host decides
  // what the bytes actually are. The dependency is safe as an object because
  // `sides` gets a new identity only on a real refetch — the drawer does not
  // poll this view.
  useEffect(() => {
    if (!visible || open === null || showLink || sides === null || !shouldAskForImage(open, sides)) { setImage(null); return }
    const asked = open
    const ctrl = new AbortController()
    let alive = true
    void fetchFileImage(statsPath, asked, ctrl.signal)
      .then(answer => { if (alive) setImage({ path: asked, answer }) })
      // A host half older than this client has no such method and the call
      // throws; the text side's own verdict then stands, unchanged.
      .catch(() => { if (alive) setImage({ path: asked, answer: null }) })
    return () => { alive = false; ctrl.abort() }
  }, [visible, open, showLink, sides, fetchFileImage, statsPath])

  /**
   * The untracked paths, held at one identity for as long as they say the same
   * thing.
   *
   * They are derived from the drawer's polled `git status`, so a fresh array
   * arrives every 3-15 seconds whether or not anything changed — and it is the
   * head of the chain below: merge, then the directory tree, then the rows.
   * On a 20,000-file repository that chain is ~60ms of sorting and tree
   * building, spent to produce exactly what was already on screen, on a timer,
   * forever. Writing a ref during render is safe here because it is a cache:
   * the value it holds is always equal to the value it replaced.
   */
  const extraHeld = useRef<readonly string[]>(extraPaths)
  if (!sameList(extraHeld.current, extraPaths)) extraHeld.current = extraPaths
  const steadyExtra = extraHeld.current

  /** The ignored half of the listing, split by the trailing slash that is its
   *  only kind marker: ignored files join the browsable list (they open,
   *  edit and save through the same path untracked files already take);
   *  collapsed directories become tree hints the rows below render as
   *  expandable folders. */
  const { files: ignoredFiles, dirs: collapsedDirs } = useMemo(() => splitIgnored(ignored), [ignored])
  const ignoredFilesOf = useMemo(() => new Set(ignoredFiles), [ignoredFiles])
  const collapsedOf = useMemo(() => new Set(collapsedDirs), [collapsedDirs])

  /**
   * The list git can speak for, and the tree over it. Both change only when
   * the REPOSITORY is re-read — never when a folder is expanded, which is the
   * whole point of the split below: merging the lazy children back into this
   * list meant a fresh `Set`, a fresh `localeCompare` sort and a fresh tree
   * walk over every path in the repository on every click (140ms at 50,000
   * paths, measured, synchronously on the click).
   */
  const base = useMemo(
    () => mergePaths(mergePaths(paths, steadyExtra), ignoredFiles),
    [paths, steadyExtra, ignoredFiles],
  )
  /** Collapsed directories exist with nothing under them YET, and a path list
   *  cannot express that; tracked directories are all implied by their files
   *  and never need a hint. */
  const baseTree = useMemo(() => buildDirTree(base, collapsedOf), [base, collapsedOf])
  /** Everything read since, grafted onto the nodes it belongs to — work
   *  proportional to what was clicked, not to the repository. */
  const tree = useMemo(() => attachReads(baseTree, children), [baseTree, children])
  const roots = useMemo(() => rootFiles(base), [base])

  /** Lazy children as ordinary openable paths. The search and the
   *  open-file reconciliation both read a flat list, so they get one — a
   *  CONCATENATION, deliberately: `base` is already sorted and deduped, and
   *  nothing under a collapsed directory can appear in it (git lists neither
   *  ignored files nor untracked ones from inside a collapsed directory). */
  const lazyFiles = useMemo(() => {
    const out: string[] = []
    for (const [dir, read] of Object.entries(children.reads)) {
      for (const child of read.entries) if (!child.dir) out.push(`${dir}/${child.name}`)
    }
    return out.sort((a, b) => a.localeCompare(b))
  }, [children])
  const all = useMemo(
    () => lazyFiles.length === 0 ? base : [...base, ...lazyFiles],
    [base, lazyFiles],
  )
  /** Whether a directory the reader can still see was cut at the host's cap. */
  const dirCut = useMemo(() => anyDirTruncated(children), [children])
  const needle = query.trim().toLowerCase()
  const matches = useFileSearch(all, needle)
  const treeList = useMemo(() => treeRows(tree, roots, expanded), [tree, roots, expanded])
  const rows = needle ? matches : treeList
  const listRef = useRef<HTMLUListElement>(null)
  const listKey = `${statsPath ?? ''}\0${needle}`
  useLayoutEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0
  }, [listKey])
  const win = useRowWindow(listRef, rows?.length ?? 0, listKey, true, FILE_ROW_HEIGHT, 0)

  useEffect(() => { setPicked(null) }, [open, blameOn])
  useEffect(() => { setAsSource(false) }, [open])

  // A re-read — a worktree switch, a refresh, an agent's write — can remove
  // the file that was open. Settled only once the new list has arrived, and
  // never out from under unsaved edits: those are guarded one level up, where
  // the tab and source switches are asked about.
  // Typing into the search box changes place, but cannot remove the open file.
  const missing = useMemo(() => reconcilePlace({ ...NO_PLACE, open }, all).vanished, [open, all])
  useEffect(() => {
    if (dirty || missing === null) return
    onPlace({ ...place, open: null })
    setVanished(shownRef.current.has(missing) ? missing : null)
    setSides(null)
    setEdit(DISARMED)
  }, [missing, place, dirty, onPlace])

  const ending = useMemo(() => sides === null ? null : lineEndingOf(sides.targetText), [sides])
  const refusal = sides === null ? null : armRefusal(sides, ending)
  const readOnly = refusal !== null
  /** The commit behind the picked line, or null when nothing is picked and
   *  when the blame does not reach that far. */
  const pickedEntry: BlameLine | null =
    picked === null || blame === null ? null : blame.lines[picked - 1] ?? null
  /** The host's verdict on THIS file's bytes; null while it is in flight or
   *  when the question does not arise. */
  const shot = image !== null && image.path === open ? image.answer : null
  /** The question has been asked and not yet answered. Tracked so the pane
   *  shows a load rather than flashing "binary file" and then a picture. */
  const askingImage = open !== null && sides !== null && shouldAskForImage(open, sides)
    && (image === null || image.path !== open)

  /**
   * An SVG the text path already fetched.
   *
   * SVG is markup, so it never reaches the binary branch above — it arrives
   * as text and would otherwise open as XML, which is not what "click the
   * picture" means. The bytes are already here, so the preview costs no round
   * trip at all; it costs re-encoding the string that was decoded from them.
   *
   * The NAME is required as well as the signature, and that gate earns its
   * place: sweeping a hundred and twenty-five thousand real files turned up
   * a hundred and forty-eight `.svelte` components that begin with a literal
   * `<svg>` element. They are markup about an icon, not an icon, and their
   * author opened them to read the code.
   *
   * A lossy decode is excluded: re-encoding it would produce different bytes
   * from the ones on disk, and a picture drawn from those is a picture of
   * something that is not in the repository.
   */
  const svg: Picture | null = useMemo(() => {
    if (open === null || sides === null) return null
    if (sides.binary || sides.tooLarge || sides.lossyEncoding === true) return null
    if (!looksLikeImagePath(open)) return null
    const bytes = new TextEncoder().encode(sides.targetText)
    const found = sniffImage(bytes)
    return found === null ? null : { bytes, mime: found.mime, kind: found.kind }
  }, [open, sides])

  /** The host's picture, decoded once. Keyed on the ANSWER alone: a decode is
   *  a pass over four megabytes at the cap, and folding the SVG toggle into
   *  the same memo would re-run it every time that button is pressed. */
  const decoded: Picture | null = useMemo(
    () => shot !== null && shot.ok
      ? { bytes: decodeBase64(shot.base64), mime: shot.mime, kind: shot.kind }
      : null,
    [shot],
  )
  /** The bytes on screen as a picture, from whichever half produced them.
   *  Both operands are memoised, so this keeps a stable identity. */
  const picture: Picture | null = decoded ?? (asSource ? null : svg)

  const showingImage = picture !== null
  const showBlame = blameOn && !dirty && !showingImage
  const buffer = edit.buffer

  /**
   * What the editor paints, asked for a range at a time.
   *
   * It used to be a Shiki pass over the WHOLE buffer, debounced so the reader
   * only felt it when they paused — 1,637ms on 1,837 lines of real TypeScript,
   * and files past 2,000 lines were given no colour at all rather than made to
   * wait for it. The editor now asks for the lines it is about to show, and
   * `token-cache.ts` remembers them, so length stopped being the question and
   * the cap could go.
   *
   * Keyed on the path: an edit inside the file invalidates the chunks it
   * actually moved, which is what the chunk stamps are for.
   */
  const paint = useMemo<PaintFn | null>(() => {
    const lang = shikiLangOf(open ?? '')
    if (lang === undefined) return null
    const theme = shikiThemeOf(palette)
    const key = 'files:' + (open ?? '')
    return (lines, from, to) => highlightRange(key, lines, lang, theme, from, to)
    // `grammarTick` moves when a lazy grammar finishes loading. It changes
    // nothing this function computes; a NEW identity is the point, because that
    // is what tells the editor to repaint lines it had to render plain.
  }, [open, palette, grammarTick])
  const indent = useMemo(() => detectIndent(edit.baseText), [edit.baseText])

  /** Open a file, revealing it in the tree — and asking first if the buffer
   *  holds edits, because opening another file drops them. */
  const openFile = (path: string): void => {
    onCancelSubmodule?.()
    if (path === open) { onShowCode?.(); return }
    if (dirty) { setPending(path); onShowCode?.(); return }
    requestedFile.current = path
    setSaveFailed(null)
    setVanished(null)
    onPlace(openAt(place, path))
    onShowCode?.()
  }

  /** Directories whose children are in flight, so the effect further down
   *  does not ask twice for the same one. */
  const pendingDirs = useRef<Set<string>>(new Set())
  /**
   * How many times each directory has been expanded. A read belongs to ONE
   * attempt: fold a directory while its read is in flight, expand it again,
   * and the first read's answer — including its decision to fold the row back
   * on failure — would otherwise land on the second attempt and undo the
   * reader's click.
   */
  const attempts = useRef<Map<string, number>>(new Map())

  const foldDir = (path: string): void => {
    onCancelSubmodule?.()
    // Folding disowns whatever read is in flight for this row: its answer must
    // not land on a later expansion, and a re-expand has to be free to ask
    // again rather than wait on a read nobody will accept.
    if (place.expanded.includes(path)) {
      attempts.current.set(path, (attempts.current.get(path) ?? 0) + 1)
      pendingDirs.current.delete(path)
    }
    onPlace(toggleDir(place, path))
  }
  /** Collapse a directory only if it stands open — the failure path of a
   *  lazy read, where a plain toggle would re-open what the reader already
   *  folded while the read was in flight. */
  const foldIfOpen = (path: string): void => {
    if (place.expanded.includes(path)) onPlace(toggleDir(place, path))
  }

  const idRef = useRef(0)
  useEffect(() => { idRef.current += 1 }, [open])

  const save = async (): Promise<void> => {
    if (sides === null || !dirty || saving || readOnly) return
    const savedText = edit.buffer
    const session = idRef.current
    setSaving(true)
    try {
      const result = await writeChecked(statsPath, open ?? '', withLineEnding(savedText, edit.lineEnding), edit.baseSha, new AbortController().signal)
      const stillHere = idRef.current === session
      if (result === null) {
        if (stillHere) setSaveFailed(t('saveUnavailable'))
      } else if (result.ok) {
        if (stillHere) {
          setSaveFailed(null)
          setEdit(prev => applySaveOk(prev, savedText, result.sha ?? ''))
        }
        onSaved()
      } else if (result.failure === 'stale') {
        // The file moved under the buffer. The buffer stands; the reader
        // decides, and the refetch below makes the fresh text available.
        if (stillHere) {
          setEdit(prev => markConflict(prev))
          setSaveFailed(t('staleBody'))
          setRefetch(n => n + 1)
        }
      } else if (stillHere) {
        setSaveFailed(`${t('saveFailed')}${(result.error ?? '').trim().length > 0 ? `: ${(result.error ?? '').trim()}` : ''}`)
      }
    } finally {
      setSaving(false)
    }
  }

  /**
   * Click targets for the memoised rows.
   *
   * Both close over `place`, `open` and the dirty buffer, so the row elements
   * must not capture the ones that existed when they were built. A ref read at
   * click time always has the current pair; the alternative — depending on
   * their identity — would rebuild every row on every render, which is the
   * cost this memo exists to remove.
   */
  const acts = useRef({ foldDir, openFile, foldIfOpen, onOpenSubmodule, prepareModule, clearIntent })
  acts.current = { foldDir, openFile, foldIfOpen, onOpenSubmodule, prepareModule, clearIntent }

  /** What eviction must not touch: the directories standing open, and the
   *  ancestors of the open file — whose path has to stay in the browsable
   *  list, or the reconciliation below would report the open file vanished. */
  const keepRef = useRef<ReadonlySet<string>>(new Set())
  keepRef.current = useMemo(
    () => new Set([...place.expanded, ...(open === null ? [] : ancestorsOf(open))]),
    [place.expanded, open],
  )

  /** Read one ignored directory's children into the tree cache. A no-op when
   *  they are already there or in flight. */
  const loadDirChildren = useCallback((dir: string): void => {
    if (pendingDirs.current.has(dir)) return
    pendingDirs.current.add(dir)
    const attempt = (attempts.current.get(dir) ?? 0) + 1
    attempts.current.set(dir, attempt)
    const settle = (): boolean => {
      pendingDirs.current.delete(dir)
      return attempts.current.get(dir) === attempt
    }
    void fetchIgnoredDir(statsPath, dir, new AbortController().signal)
      .then(answer => {
        if (!settle()) return // the reader folded this row and opened it again
        if (answer === null) {
          // The read failed — the host half went dark, or refused the path. Fold
          // the row back: a folder standing open and empty forever reads as
          // broken, one that declines to open reads as "nothing to ask again".
          // The effect below retries once anything moves.
          acts.current.foldIfOpen(dir)
          return
        }
        // Merged inside the setState, against whatever tree is current: two
        // reads can land before React re-renders either, and a write built
        // from the tree this callback captured would drop the other's
        // children — which the effect would then read again, and again.
        onTree(prev => ({
          ...prev,
          children: rememberDir(prev.children, dir, answer, keepRef.current),
        }))
      })
      .catch(() => { settle() })
  }, [statsPath, fetchIgnoredDir, onTree])

  // Any expanded directory in ignored territory whose children have not been
  // read — one just clicked open, or one restored from a previous run; the
  // PLACE survives restarts while the tree does not — gets them read now. The
  // click itself is the plain folder toggle; children appear as they land,
  // one level at a time, so no click can enumerate a whole ignored tree at
  // once. A directory read while its parent is still unread grafts itself the
  // moment the parent's read creates the node for it.
  useEffect(() => {
    if (!visible) return
    for (const dir of place.expanded) {
      if (children.reads[dir] === undefined && isIgnoredPath(dir, ignoredFilesOf, collapsedOf)) {
        loadDirChildren(dir)
      }
    }
  }, [visible, place.expanded, children, ignoredFilesOf, collapsedOf, loadDirChildren])

  /**
   * `t` arrives in the host's slot props and its identity is not ours to rely
   * on, so the memo watches the STRING it produces instead: that is what has
   * to change when the language does, and it costs one lookup per render.
   */
  const openModuleLabel = t('openSubmodule')
  /** Same trick for the ignored rows' title suffix. */
  const ignoredLabel = t('filesIgnored')

  // Keep the same row elements across polls and editor updates.
  const list = useMemo(() => rows?.slice(win.start, win.end).map(row => {
    /** Ignored territory, by file or by descent from a collapsed directory.
     *  The active row is exempt in the className below: being the file on
     *  screen is the louder state, and the two must not fight. */
    const ignored = isIgnoredPath(row.path, ignoredFilesOf, collapsedOf)
    const link = row.kind === 'file' && (links?.has(row.path) || learnedLink === row.path)
    const file = row.kind === 'file' && !link
    return (
    <li key={`${row.kind}:${row.path}`} className={css.fileBrowserRow}>
      <button
        type="button"
        title={ignored ? `${row.path} — ${ignoredLabel}` : row.path}
        aria-label={link ? openModuleLabel + ' ' + row.path : undefined}
        onPointerEnter={link ? () => acts.current.prepareModule?.(row.path) : undefined}
        onPointerLeave={link ? () => acts.current.clearIntent?.() : undefined}
        aria-expanded={row.kind === 'dir' && !link ? row.open : undefined}
        {...file ? fileActions({ path: row.path }) : {}}
        className={row.kind === 'file' && row.path === open
          ? `${css.fbRow} ${css.fbRowActive}`
          : ignored
            ? `${css.fbRow} ${css.fbRowIgnored}`
            : css.fbRow}
        style={{ paddingLeft: `${0.4 + row.depth * INDENT_EM}em` }}
        onClick={() => {
          if (link) void acts.current.onOpenSubmodule?.(row.path)?.then(result => {
            if (result === 'file') acts.current.openFile(row.path)
          })
          else if (row.kind === 'dir') acts.current.foldDir(row.path)
          else acts.current.openFile(row.path)
        }}
      >
        {!file ? (
          <>
            <span className={`${css.chevron} ${row.open && !link ? css.chevronOpen : ''}`}>▸</span>
            <PathDirGlyph />
          </>
        ) : (
          <>
            <span className={css.chevron} aria-hidden="true" />
            <PathFileGlyph path={row.path} />
          </>
        )}
        <span className={file ? css.fbFileName : css.fbDirName}>{row.name}</span>
      </button>
      {file ? <FileMenuButton file={{ path: row.path }} /> : null}
    </li>
    )
  }),
  [rows, win.start, win.end, open, links, learnedLink, openModuleLabel, ignoredLabel, ignoredFilesOf, collapsedOf, fileActions])

  const quote = open === null ? null : editorQuote(open, editorSelection, null, dirty)
  const fileControls = open === null ? null : (
    <span className={css.sideActions}>
      {docked ? null : <><AddFileButton file={{ path: open }} /><FileMenuButton file={{ path: open }} /></>}
      {!readOnly && !showingImage && sides !== null && !sides.binary && !sides.tooLarge ? (
        <>
          <IconActionButton icon="save" label={t('fileSave')}
            className={`${css.blockBtn}${dirty ? ` ${css.sideSaveReady}` : ''}`}
            disabled={!dirty || saving}
            onClick={() => { void save() }}
          />
          <IconActionButton icon="revert" label={t('fileRevert')}
            className={css.blockBtn}
            disabled={!dirty || saving}
            onClick={() => {
              setSaveFailed(null)
              setEdit(prev => ({ ...prev, buffer: prev.baseText }))
              if (edit.conflict) setRefetch(n => n + 1)
            }}
          />
        </>
      ) : null}
      {svg === null ? null : (
        <IconActionButton icon={asSource ? 'image' : 'source'} label={t(asSource ? 'imagePreview' : 'imageSource')}
          className={css.blockBtn}
          pressed={asSource}
          onClick={() => { setAsSource(on => !on) }}
        />
      )}
      {showingImage ? null : (
      <IconActionButton icon="blame" label={t('blameToggle')}
        pressed={blameOn}
        hint={t('blameHint')}
        className={blameOn ? `${css.blockBtn} ${css.sideSaveReady}` : css.blockBtn}
        onClick={() => { onPlace({ ...place, blameOn: !blameOn }) }}
      />
      )}
    </span>
  )

  return (
    <>
      <div ref={treeRef} className={css.fbTree} style={treeStyle} data-gs-part="fileTree">
        {docked ? <DockListHeader t={t} canResume={open !== null} onResume={() => onShowCode?.()} /> : null}
        <input
          type="search"
          className={css.fbSearch}
          value={query}
          placeholder={t('fileSearchPlaceholder')}
          aria-label={t('fileSearchPlaceholder')}
          onChange={event => { onPlace({ ...place, query: event.target.value }) }}
        />
        {truncated || ignoredTruncated ? <div className={css.fbNote}>{t('filesTruncated')}</div> : null}
        {/* Separate from the note above because the advice differs: the search
            reads the path list, and entries a DIRECTORY read cut are not in
            it. Derived from the cache, so folding or re-reading that directory
            takes the note away instead of leaving it standing. */}
        {dirCut ? <div className={css.fbNote}>{t('filesIgnoredCut')}</div> : null}
        {ignoredError !== undefined ? <div className={css.fbNote}>{t('filesIgnoredFailed')}</div> : null}
        {!rows ? (
          <div className={css.empty}>{t('loading')}</div>
        ) : rows.length === 0 ? (
          <div className={css.empty}>{all.length === 0 ? t('filesEmpty') : t('filesNoMatch')}</div>
        ) : (
          <ul ref={listRef} className={css.fbList}>
            {win.padTop > 0 ? <li className={css.windowSpacer} style={{ height: win.padTop }} aria-hidden="true" /> : null}
            {list}
            {win.padBottom > 0 ? <li className={css.windowSpacer} style={{ height: win.padBottom }} aria-hidden="true" /> : null}
          </ul>
        )}
      </div>
      {divider}
      <div className={css.fbMain} data-gs-part="fileView">
        {open !== null ? (
          <EditorToolbar file={docked ? <DockFileNavigation t={t} file={{ path: open }} version={{ kind: 'working' }}
            onList={() => onShowFiles?.()} /> : undefined} className={css.fbHeader}>
            {docked ? null : <span className={css.fbPath} title={open}>{open}</span>}
            {!showLink && docked && quote ? <AddExcerptButton file={{ path: open }} {...quote} /> : null}
            {showLink ? null : docked ? <EditorMenu t={t} file={{ path: open }}>{fileControls}</EditorMenu> : fileControls}
          </EditorToolbar>
        ) : null}
        {open === null ? (
          <div className={css.empty}>
            {vanished === null ? t('filesPick') : t('filesVanished', { path: vanished })}
          </div>
        ) : showLink && onOpenSubmodule ? (
          <div className={css.empty}>
            <button type="button" className={css.blockBtn} onClick={() => onOpenSubmodule(open)}>{t('openSubmodule')}</button>
          </div>
        ) : (
          <>
            {pending !== null ? (
              <div className={css.sideNotice}>
                {t('filesUnsavedAsk')}
                <span className={css.sideActions}>
                  <button
                    type="button"
                    className={css.blockBtn}
                    onClick={() => {
                      const next = pending
                      setPending(null)
                      setEdit(DISARMED)
                      setSaveFailed(null)
                      setVanished(null)
                      requestedFile.current = next
                      onPlace(openAt(place, next))
                      onShowCode?.()
                    }}
                  >{t('filesDiscardOpen')}</button>
                  <button
                    type="button"
                    className={css.blockBtn}
                    onClick={() => { setPending(null) }}
                  >{t('discardCancel')}</button>
                </span>
              </div>
            ) : null}
            {sides?.submodule ? (
              <div className={css.sideNotice}>{t('submoduleReadOnly')}</div>
            ) : sides && !sides.binary && !sides.tooLarge && (ending || refusal) ? (
              <div className={`${css.sideNotice} ${css.sideReadOnly}`}
                title={refusal === 'encoding' ? t('fileReadOnlyEncoding') : refusal === 'mixed' ? t('mixedEndingNotice') : refusal === 'cr' ? t('crEndingNotice') : undefined}>
                <span>{[ending === 'mixed' ? t('lineEndingMixed') : ending, refusal && t('readOnlyShort')].filter(Boolean).join(' · ')}</span>
                {refusal ? <span className={css.sideReadOnlyHint}>{t('readOnlyDetails')}</span> : null}
              </div>
            ) : null}
            {saveFailed !== null ? <div className={css.sideNotice}>{saveFailed}</div> : null}
            {blameOn && dirty ? <div className={css.sideNotice}>{t('blameWhileEditing')}</div> : null}
            {showBlame && (blameFailed || (blame !== null && blame.error !== undefined))
              ? <div className={css.sideNotice}>{t('blameFailed')}</div> : null}
            {showBlame && blame !== null && blame.truncated
              ? <div className={css.sideNotice}>{t('blameTruncated')}</div> : null}
            {/* The strip is present for as long as blame is, so the space does
                not jump as lines are picked — and while nothing is picked it
                says that picking is a thing, which is the whole affordance:
                the gutter is names, and nothing about a name looks clickable. */}
            {showBlame ? (
              <div className={css.fbCommit}>
                {pickedEntry === null ? (
                  <span className={css.fbCommitHint}>{t('blamePick')}</span>
                ) : (
                  <>
                <span className={css.fbCommitLine}>{t('blameLine', { line: picked ?? 0 })}</span>
                {pickedEntry.uncommitted ? (
                  <span className={css.fbCommitWho}>{t('blameUncommitted')}</span>
                ) : (
                  <>
                    <span className={css.fbCommitWho}>{pickedEntry.author}</span>
                    <span className={css.fbCommitWhen}>{blameWhen(pickedEntry.time)}</span>
                    <code className={css.fbCommitHash}>{shortHash(pickedEntry.hash)}</code>
                    <span className={css.fbCommitWhat} title={pickedEntry.summary}>{pickedEntry.summary}</span>
                    {/* The question a name in the gutter raises is rarely
                        about this one line — it is "what else did they do to
                        this file". The History tab already answers that, with
                        a filter grammar that takes both halves, so the strip
                        hands it the query rather than growing a second commit
                        list of its own. */}
                    <button
                      type="button"
                      className={css.blockBtn}
                      onClick={() => {
                        onShowHistory(serializeLogQuery({
                          ...emptyQueryFilter(),
                          users: [pickedEntry.author],
                          paths: [open],
                        }))
                      }}
                    >{t('blameInHistory')}</button>
                  </>
                )}
                <button
                  type="button"
                  className={css.blockBtn}
                  onClick={() => { setPicked(null) }}
                >{t('close')}</button>
                  </>
                )}
              </div>
            ) : null}
            <div className={css.fbBody}>
              {loading && sides === null ? <div className={css.empty}>{t('loading')}</div>
                : sides === null ? <div className={css.empty}>{t('saveUnavailable')}</div>
                : picture !== null ? <ImageView picture={picture} path={open} t={t} />
                : askingImage ? <div className={css.empty}>{t('loading')}</div>
                : sides.binary ? <div className={css.empty}>{t('binaryFile')}</div>
                : sides.tooLarge ? (
                  // An image past the preview cap gets its own sentence: the
                  // diff pane's "too large" is about a patch nobody asked for
                  // here, and the size is the fact that explains the refusal.
                  shot !== null && shot.reason === 'tooLarge'
                    ? <div className={css.empty}>{t('imageTooLarge', { size: formatBytes(shot.bytes), cap: formatBytes(IMAGE_BYTE_CAP) })}</div>
                    : <div className={css.empty}>{t('diffTooLarge')}</div>
                )
                : (
                  <CodeEditor
                    key={open}
                    onSelectionChange={docked ? setEditorSelection : undefined}
                    reference={{ file: { path: open }, source: { blob: edit.baseSha, unsaved: dirty } }}
                    value={edit.buffer}
                    lineEnding={edit.armed ? edit.lineEnding : ending === 'CRLF' || ending === 'CR' ? ending : undefined}
                    original={edit.baseText}
                    onChange={next => { setEdit(prev => ({ ...prev, buffer: next })) }}
                    paint={paint}
                    indent={indent}
                    ariaLabel={open}
                    onSave={() => { void save() }}
                    blame={showBlame && blame !== null ? blame.lines : null}
                    onBlameClick={line => { setPicked(line) }}
                    notCommitted={t('blameUncommitted')}
                    readOnly={readOnly}
                    wrap={wrap}
                  />
                )}
            </div>
          </>
        )}
      </div>
    </>
  )
}
