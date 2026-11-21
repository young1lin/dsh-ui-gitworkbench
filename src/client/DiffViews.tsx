import {
  Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode,
} from 'react'

import { attachWordRanges, gutterSides, parseRows } from './diff-model.ts'
import { parsePatch } from '../patch-model.ts'
import { alignRows, allBlockLines, allBlockTally, blockActionsDisabled, blockCount, blockEdge, blockIsWholeFile, blockLines, blockTally, currentActionBlock, needsFirstBlockClearance, sideBodyState, type SideCell, type SideRow } from './side-rows.ts'
import { anchorFor, blockNearestTo, blockTopsFromRows, blockTopsFromSideRows, countBlocks, scrollTopFor, stepBlockIndex, unifiedBlocks } from './diff-nav.ts'
import { DIFF_GRID_PAD_TOP, DIFF_ROW_H } from './row-window.ts'
import { useChangeNav } from './use-change-nav.ts'
import { useDiffFind } from './use-diff-find.ts'
import { currentColIn, findInSides, findInTexts, rowHitRanges } from './diff-find.ts'
import { DiffFindBar, FindToggle, SideFindSeat } from './DiffFindBar.tsx'
import { ChangeNavigation, EditorMenu, EditorToolbar } from './EditorToolbar.tsx'
import { combineSelections, editorQuote, type EditorSelection } from './editor-quote.ts'
import {
  applySaveOk, applySides, armEdit, armRefusal, DISARMED, editableSides, isDirty, markConflict, reloadSides, resetSides,
  type EditState, type WriteResult,
} from './side-edit.ts'
import { LeaveEditsConfirm } from './LeaveEditsConfirm.tsx'
import { PaneDivider } from './PaneDivider.tsx'
import { SideRails } from './SideRails.tsx'
import { CodeEditor, type CodeEditorController, type PaintFn } from './CodeEditor.tsx'
import { detectIndent } from './indent.ts'
import { grammarLoadCount, highlightForRowsWindow, highlightRange, shikiLangOf, shikiThemeOf, subscribeGrammarLoaded } from './highlight.ts'
import { useRowWindow } from './use-row-window.ts'
import { rowMark, useVariableRowWindow } from './use-variable-row-window.ts'
import { NO_RANGES, renderUnifiedCode, RowSpacer, SideCells, unifiedRowClass } from './diff-cells.tsx'
import type { BlockAsk, BlockMode, FileSides, GitOpResult, SideLayer, Translate } from './git-workbench-types.ts'
import { AddExcerptButton, useExcerptMenu } from './FileActions.tsx'
import { IconActionButton } from './IconActionButton.tsx'
import { blockBounds, sideHunk, unifiedHunk } from './code-excerpt.ts'
import { useCodeSelection } from './use-code-selection.ts'
import { blameLineNumber, blameSide, type CompareBlameSource } from './compare-blame.ts'
import { blameDate, blameWhen, shortHash } from './blame-view.ts'
import type { LocatedBlameLine } from '../blame.ts'
import { useCompareBlame } from './use-compare-blame.ts'
import { finalNewlineChange, inlineBlockAt, savedPatchDiff } from './inline-diff.ts'
import { changedLineEndings, lineEndingOf, withLineEnding } from './line-endings.ts'
import css from './GitWorkbenchPanel.module.css'

const SPLIT_MIN = 0.15
const SPLIT_MAX = 0.85
const BLOCK_BAR_CLEARANCE = 31

/* ---------- diff rendering: rows, word-level ranges, syntax pass ---------- */

/** Windowed history/compare diff with a fixed navigation and quote toolbar. */
export function DiffView({ segment, path, palette, t, wrap, fileHeader, initialLine, blameSource, onToggleBlame }: {
  initialLine?: number
  fileHeader?: ReactNode
  blameSource?: CompareBlameSource
  onToggleBlame?: () => void
  segment: string
  path: string
  palette: string
  t: Translate
  /** Soft wrap. Changes the pane's height model, not just its white-space:
   *  the window below is exact arithmetic while every row is one line tall,
   *  and measured once they are not. */
  wrap: boolean
}): ReactNode {
  const lang = shikiLangOf(path)
  const shikiTheme = shikiThemeOf(palette)
  const grammarGen = useSyncExternalStore(subscribeGrammarLoaded, grammarLoadCount)
  const rowsWithWords = useMemo(() => attachWordRanges(parseRows(segment)), [segment])
  const endingChange = useMemo(() => changedLineEndings(rowsWithWords), [rowsWithWords])
  const sides = useMemo(() => gutterSides(rowsWithWords), [rowsWithWords])
  const scrollRef = useRef<HTMLDivElement>(null)
  const preRef = useRef<HTMLPreElement>(null)
  useEffect(() => {
    if (!initialLine || !scrollRef.current) return
    const row = rowsWithWords.findIndex(row => row.newL >= initialLine || !row.newL && row.oldL >= initialLine)
    if (row >= 0) scrollRef.current.scrollTop = Math.max(0, (row - 3) * DIFF_ROW_H)
  }, [initialLine, rowsWithWords])
  // Windowed for the same reason the side-by-side pane is: a unified diff of a
  // long file put every row in the DOM and re-lexed every one of them, so
  // opening one froze the pane in exactly the same way. Two models, one live
  // at a time: exact `i * 20px` while nothing wraps, measured once it does.
  const fixed = useRowWindow(scrollRef, rowsWithWords.length, path, !wrap)
  const texts = useMemo(() => rowsWithWords.map(row => row.text), [rowsWithWords])
  const flow = useVariableRowWindow({ scrollRef, rowsRef: preRef, texts, mountKey: path, scope: 'u', enabled: wrap })
  const win = wrap ? flow.win : fixed
  const blame = useCompareBlame(blameSource, rowsWithWords, win)
  const visibleRows = rowsWithWords.slice(win.start, win.end)
  const [pickedBlame, setPickedBlame] = useState<{ source: CompareBlameSource; index: number; entry: LocatedBlameLine } | null>(null)
  const attributedRows = blameSource ? visibleRows.map(row => blame[blameSide(row)]?.get(blameLineNumber(row))) : []
  const firstAddition = attributedRows.findIndex((entry, i) => entry && visibleRows[i]?.kind === 'add')
  const firstAttributed = firstAddition >= 0 ? firstAddition : attributedRows.findIndex(entry => entry !== undefined)
  const defaultEntry = attributedRows[firstAttributed]
  const detail = pickedBlame?.source === blameSource ? pickedBlame
    : defaultEntry && blameSource ? { source: blameSource, index: win.start + firstAttributed, entry: defaultEntry } : null
  const detailRow = detail ? rowsWithWords[detail.index] : undefined
  const showBlameColumn = blameSource !== undefined && (blame.pending || firstAttributed >= 0)
  const syntax = useMemo(
    () => highlightForRowsWindow(rowsWithWords, lang, shikiTheme, win.start, win.end),
    [rowsWithWords, lang, shikiTheme, win.start, win.end, grammarGen],
  )
  const blocks = useMemo(() => unifiedBlocks(rowsWithWords.map(row => row.kind)), [rowsWithWords])
  const changes = useMemo(() => countBlocks(blocks), [blocks])
  const bounds = useMemo(() => blockBounds(blocks), [blocks])
  const [quotePlace, setQuotePlace] = useState({ path, segment, block: 0 })
  const quoteBlock = quotePlace.path === path && quotePlace.segment === segment ? quotePlace.block : 0
  const setQuoteBlock = (block: number): void => setQuotePlace({ path, segment, block })
  const selection = useCodeSelection(preRef, segment, i => {
    const row = rowsWithWords[i]
    return row && row.kind !== 'hunk' ? { text: row.text, line: row.newL || row.oldL, side: 'unified', oldLine: row.oldL, newLine: row.newL, kind: row.kind } : null
  })
  const excerptMenu = useExcerptMenu()
  // Derived rather than measured, because a windowed pane has no element for
  // the block being walked to.
  const blocksForNav = useRef<readonly number[]>(blocks)
  blocksForNav.current = blocks
  // Same reason the blocks are held in a ref: the walk is built once, and by
  // the time it runs the pane may have been wrapped, unwrapped or re-measured.
  const placeRow = useRef<((index: number) => number) | undefined>(undefined)
  placeRow.current = wrap ? flow.rowTop : undefined
  const { goToChange } = useChangeNav(
    scrollRef,
    useCallback(
      () => blockTopsFromRows(blocksForNav.current, DIFF_ROW_H, DIFF_GRID_PAD_TOP, placeRow.current),
      [],
    ),
  )
  // Read by the key listener below, which is attached once. `goToChange` only
  // ever touches refs, but pinning it here says so rather than relying on it.
  const quoteWalk = (direction: -1 | 1): void => {
    const block = goToChange(direction)
    if (block !== null) setQuoteBlock(block)
  }
  const walk = useRef(quoteWalk)
  walk.current = quoteWalk
  // Find. History and Compare have no editor to supply a panel, and the
  // browser's own cannot see rows a windowed pane has not rendered — so the
  // pane carries its own (diff-find.ts, use-diff-find.ts).
  const find = useDiffFind(useCallback((query: string) => findInTexts(texts, query), [texts]), scrollRef, win.start, placeRow)
  const finding = find.open && find.query.trim().length > 0

  // F7 / Shift+F7, the spelling IDEA's diff viewer taught, on the same element
  // that scrolls — so the key and the buttons cannot disagree about which pane
  // they move. `tabIndex` is what makes it able to receive the key at all:
  // diff text is not focusable, and a click on it would otherwise leave focus
  // on the document body.
  useEffect(() => {
    const scroller = scrollRef.current
    if (scroller === null) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'F7') return
      event.preventDefault()
      walk.current(event.shiftKey ? -1 : 1)
    }
    scroller.addEventListener('keydown', onKey)
    return () => { scroller.removeEventListener('keydown', onKey) }
  }, [])

  return (
    <div className={css.diffWrap} onKeyDown={find.onPaneKeyDown}>
      <EditorToolbar file={fileHeader} className={css.diffNav}>
        <ChangeNavigation t={t} current={Math.min(quoteBlock, changes - 1)} total={changes} onWalk={quoteWalk} />
        {onToggleBlame ? <IconActionButton icon="blame" label={t('blameToggle')} hint={t('blameHint')}
          pressed={blameSource !== undefined} onClick={onToggleBlame} /> : null}
        {selection.available || changes > 0 ? <AddExcerptButton file={{ path }} kind={selection.available ? 'selection' : 'hunk'} capture={selection.available ? selection.capture : () => {
          const live = selection.capture()
          if (live) return live
          const bound = bounds[Math.min(quoteBlock, bounds.length - 1)]
          return bound ? unifiedHunk(rowsWithWords, ...bound) : null
        }} /> : null}
        {fileHeader ? <EditorMenu t={t} file={{ path }}>
          <IconActionButton icon="search" label={t('findInDiff')} hint={t('findHint')} onClick={find.show} />
        </EditorMenu> : <FindToggle find={find} t={t} />}
      </EditorToolbar>
      {endingChange ? <div className={`${css.sideNotice} ${css.sideReadOnly}`}>{t('diffLineEndingChange', { from: endingChange.old, to: endingChange.next })}</div> : null}
      {find.open ? <DiffFindBar find={find} t={t} /> : null}
      {blameSource ? <>
        {detail && detailRow ? <div className={css.compareBlameDetails} role="status" data-gs-part="compare-blame-details">
          <span className={css.compareBlameLocation}>{t(blameSide(detailRow) === 'base' ? 'compareBase' : 'compareHead')} · {t('blameLine', { line: detail.entry.line })}</span>
          <strong>{detail.entry.author}</strong>
          <time>{blameWhen(detail.entry.time)}</time>
          <code title={detail.entry.hash}>{shortHash(detail.entry.hash)}</code>
          <span className={css.compareBlameSummary} title={detail.entry.summary}>{detail.entry.summary}</span>
        </div> : null}
        {blame.outdated || blame.failed || !detail ? <div className={css.compareBlameStatus} role="status">
          {t(blame.outdated ? 'compareBlameHostOutdated' : blame.failed ? 'compareBlameFailed'
            : blame.pending ? 'blameLoading' : 'compareBlameEmpty')}
          {!blame.outdated && blame.failed ? <button type="button" className={css.blockBtn} onClick={blame.retry}>{t('retryRead')}</button> : null}
        </div> : null}
      </> : null}
      <div ref={scrollRef} className={css.diffScroll} tabIndex={-1} onMouseUp={selection.update} onKeyUp={selection.update}
        onContextMenu={event => excerptMenu({ path }, selection.read(), event)}>
    <pre ref={preRef} className={wrap ? `${css.diffPre} ${css.diffPreWrap}` : css.diffPre}>
      {win.padTop > 0 ? <div className={css.diffSpacer} style={{ height: `${win.padTop}px` }} aria-hidden="true" /> : null}
      {visibleRows.map((row, k) => {
        const i = win.start + k
        const entry = attributedRows[k]
        return (
        <div key={i} className={`${css.line} ${unifiedRowClass(row.kind)}`} data-quote-current={blocks[i] === quoteBlock ? '' : undefined} data-block={blocks[i]! >= 0 ? blocks[i] : undefined} onMouseDown={() => { if (blocks[i]! >= 0) setQuoteBlock(blocks[i]!) }} {...rowMark('u', i)}>
          {showBlameColumn ? <span className={css.compareBlameCell}>
            {entry && blameSource ? <button type="button" title={entry.author} aria-pressed={detail?.index === i}
              aria-label={`${t('blameLine', { line: entry.line })} · ${entry.author} · ${shortHash(entry.hash)}`}
              onMouseDown={event => event.stopPropagation()} onClick={() => setPickedBlame({ source: blameSource, index: i, entry })}>
              <span>{entry.author}</span><time>{blameDate(entry.time)}</time>
            </button> : null}
          </span> : null}
          {sides.old ? <span className={css.lnOld}>{row.kind === 'add' || row.kind === 'hunk' ? '' : row.oldL}</span> : null}
          {sides.new ? <span className={css.lnNew}>{row.kind === 'del' || row.kind === 'hunk' ? '' : row.newL}</span> : null}
          <span className={`${css.gutter} ${row.kind === 'add' ? css.signAdd : row.kind === 'del' ? css.signDel : ''}`}>
            {row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : ''}
          </span>
          <span className={css.code} data-quote-row={row.kind === 'hunk' ? undefined : i} data-quote-side="unified">{renderUnifiedCode(
            row,
            syntax[i] ?? [],
            // Per visible row: the cost is the viewport's, not the diff's.
            finding ? rowHitRanges(row.text, find.query) : NO_RANGES,
            find.currentHit !== null && find.currentHit.row === i ? find.currentHit.col : null,
          )}</span>
        </div>
        )
      })}
      {win.padBottom > 0 ? <div className={css.diffSpacer} style={{ height: `${win.padBottom}px` }} aria-hidden="true" /> : null}
    </pre>
      </div>
    </div>
  )
}

/* ---------- side-by-side diff rendering (working tree only) ---------- */

/**
 * The working tree's per-file diff as IDEA shows it: one tab per layer of the
 * index, two columns with the whole file, aligned row by row.
 *
 * The rows come from `side-rows.ts` over the layer's full-context diff, so the
 * alignment is read off the diff rather than computed. A change block — a
 * maximal run of changed rows — carries its own actions: hovering any of its
 * cells outlines the whole block and floats its buttons (stage + roll back on
 * the unstaged tab, unstage on the staged one). The click carries the block's
 * hunk-line indices and the rendered diff's sha, so the host can prove the
 * file has not changed since the pane drew it.
 *
 * The unstaged tab's right column is also EDITABLE (the staged one is not, by
 * design: editing the index would mean writing a blob with no file behind it).
 * Editing arms explicitly — never per keystroke — and the buffer's whole life
 * against the file and the poll is `side-edit.ts`'s to decide: a refresh over
 * a dirty buffer keeps the buffer, a file that moved underneath raises the
 * reload-or-overwrite banner, and the one save path carries the sha the buffer
 * is based on so the host can refuse a stale write. While editing, the layout
 * trades the diff's hole-aligned grid for a dense editor column (same
 * metrics, same gutter rhythm): one grid cannot stay diff-aligned AND hold a
 * dense buffer whenever deletions outrun additions, and re-diffing per
 * keystroke is exactly the editor-library work the first cut declines.
 *
 * `tooLarge` and `binary` fall back to the unified view the pane already had
 * (history and compare keep it unconditionally), with a notice — a silently
 * different view reads as a broken one, not a guarded one.
 */
export function SideBySideView({ t, path, palette, wrap, preferInline = false, fileHeader, statsPath, fetchSides, writeChecked, scopeKey, gen, fallbackSegment, fallbackLoading, phantomListed, onBlockAction, onSaved, onDirtyChange }: {
  fileHeader?: ReactNode
  preferInline?: boolean
  t: Translate
  path: string
  palette: string
  /** Soft wrap. Passed through to the editor and the unified fallback; the two
   *  aligned columns are the case it costs the most, since a row's height is
   *  whichever side wrapped further. */
  wrap: boolean
  statsPath: string | undefined
  fetchSides: (worktreePath: string | undefined, path: string, layer: SideLayer, signal: AbortSignal) => Promise<FileSides | null>
  /** Save the editor buffer; the host refuses a stale sha and nothing is written. */
  writeChecked: (worktreePath: string | undefined, path: string, text: string, expectedSha: string, signal: AbortSignal) => Promise<WriteResult | null>
  /** Names the view the fetch belongs to, as `viewKey` does for the diff cache. */
  scopeKey: string
  /** Refresh generation: a new one means the tree was re-read, so refetch. */
  gen: number
  /** The working tree against HEAD, used if the selected layer cannot be rendered. */
  fallbackSegment: string
  fallbackLoading: boolean
  /** The open file is listed modified while its whole-file diff is empty —
   *  the line-ending phantom. The empty states then explain themselves
   *  instead of showing the generic "no text changes" a broken pane shows. */
  phantomListed: boolean
  /** Run one block action; a discard routes to the drawer's confirmation. */
  onBlockAction: (mode: BlockMode, ask: BlockAsk) => Promise<GitOpResult>
  /** After a successful save: refresh the tree and the pane together. */
  onSaved: () => void
  /** Reports the buffer's dirty flag outward: the drawer guards every
   *  gesture that would drop the buffer (file selection, close, main tab)
   *  on it, so it must live where those gestures are handled. */
  onDirtyChange: (dirty: boolean) => void
}): ReactNode {
  const [layer, setLayer] = useState<SideLayer>('unstaged')
  const [inline, setInline] = useState(preferInline)
  const [editorSelection, setEditorSelection] = useState<EditorSelection | null>(null)
  const editorController = useRef<CodeEditorController | null>(null)
  // How much of the pane the left column gets. Lives here rather than in the
  // drawer so it is one setting for the pane, and survives a file switch —
  // the reader sized the columns for how they read, not for one file.
  const [split, setSplit] = useState(0.5)
  const colsRef = useRef<HTMLDivElement>(null)
  /** The pane's one vertical scroller — what "next change" moves. */
  const scrollRef = useRef<HTMLDivElement>(null)
  /** Where the armed editor mounts its Ctrl/Cmd+F panel — `SideFindSeat`,
   *  over the working-tree column; see `panelHost` in CodeEditor.tsx. */
  const findHostRef = useRef<HTMLDivElement>(null)
  /** The block currently addressed by the fixed editor toolbar. Navigation and
   *  a direct click both update it; a refreshed diff is normalized by
   *  currentActionBlock before any Git action may use it. */
  const [blockSelection, setBlockSelection] = useState({ key: '', block: 0 })
  /** Side-pane navigation follows an explicit current hunk: the fixed action
   *  buttons and the counter must target the same block even after wheel
   *  scrolling. Read mode uses aligned-row geometry; Edit uses dense right-side
   *  line geometry. Both are memoized below and read only on a navigation key. */
  const goToChange = (direction: 1 | -1): void => {
    const current = blockSelection.key === rowWindowKey ? blockSelection.block : 0
    const block = stepBlockIndex(totalBlocks, current, direction)
    if (block === null) return
    if (inline) {
      editorController.current?.reveal(inlineStarts[block] ?? 1)
      setBlockSelection({ key: rowWindowKey, block })
      return
    }
    const tops = layer === 'unstaged' && edit.armed ? editorBlockTops : alignedBlockTops
    const target = tops[block]
    if (target !== undefined && scrollRef.current !== null) scrollRef.current.scrollTop = scrollTopFor(target.top)
    setBlockSelection({ key: rowWindowKey, block })
  }

  const [sides, setSides] = useState<FileSides | null>(null)
  // Set when the RPC itself failed — most plausibly a host half older than
  // this client (the two halves reload on different cycles). The unified view
  // still renders, so an old host costs the new pane, not the diff.
  const [failed, setFailed] = useState(false)
  // The block under the pointer, or null over context rows and gutters. Hover
  // names the BLOCK, not the cell: the outline and the buttons belong to a
  // whole run of rows, and a per-cell affordance would scatter them.
  const [hotBlock, setHotBlock] = useState<number | null>(null)
  // The block whose stage/unstage call is in flight, disabling its buttons.
  const [pendingBlock, setPendingBlock] = useState<number | null>(null)
  // The editable right column's state and its one save path. `saving` disables
  // the controls for the call's duration; `saveFailed` carries a non-stale
  // failure's sentence (the stale case is `edit.conflict`'s banner instead).
  const [edit, setEdit] = useState<EditState>(DISARMED)
  const [saving, setSaving] = useState(false)
  const [saveFailed, setSaveFailed] = useState<{ title: string; detail: string } | null>(null)
  // The layer a dirty-buffer tab switch is waiting on the reader to confirm.
  const [pendingLayer, setPendingLayer] = useState<SideLayer | null>(null)
  // Internal fetch generation: a stale save or the banner's reload refetch
  // without waiting for the drawer's next refresh.
  const [refetch, setRefetch] = useState(0)
  // Which edit session the fetched payload belongs to, and what a landing
  // payload may do with the buffer. The ref is read inside the fetch callback
  // (which closes over a render that may be several states old by the time the
  // answer arrives), and the adopt mode is consumed once by the next run.
  const idRef = useRef('')
  const adoptRef = useRef<'auto' | 'reload'>('auto')
  const editRef = useRef(edit)
  editRef.current = edit

  // Each layer has its own Git diff. A filesystem notification advances gen
  // even when the file is still listed with the same line counts.
  //
  // Only a NEW file/layer/scope may blank the pane and disarm the editor; a
  // refetch of the same identity keeps the current payload on screen until the
  // answer lands, because blanking it would unmount the editor mid-keystroke.
  useEffect(() => {
    const id = `${scopeKey}\x1f${path}\x1f${layer}`
    const identityChanged = idRef.current !== id
    if (identityChanged) idRef.current = id
    const adopt = identityChanged ? 'reset' : adoptRef.current
    adoptRef.current = 'auto'
    const ctrl = new AbortController()
    let alive = true
    if (identityChanged) {
      setSides(null)
      setSaveFailed(null)
      setPendingLayer(null)
    }
    if (identityChanged || !editRef.current.armed) setFailed(false)
    fetchSides(statsPath, path, layer, ctrl.signal)
      .then(value => {
        if (!alive) return
        // While armed, a failed background refetch keeps the pane as it is:
        // dropping the editor over a transient RPC failure would cost the
        // buffer's DOM (focus, IME composition) for no reader benefit.
        if (value === null) {
          if (!editRef.current.armed) setFailed(true)
          return
        }
        setSides(value)
        setEdit(prev => adopt === 'reset' ? resetSides(prev, value)
          : adopt === 'reload' ? reloadSides(prev, value)
          : applySides(prev, value))
      })
      .catch(() => { if (alive && !editRef.current.armed) setFailed(true) })
    return () => { alive = false; ctrl.abort() }
  }, [fetchSides, statsPath, path, layer, scopeKey, gen, refetch])

  const lang = shikiLangOf(path)
  const shikiTheme = shikiThemeOf(palette)
  const grammarGen = useSyncExternalStore(subscribeGrammarLoaded, grammarLoadCount)
  const patch = useMemo(() => parsePatch(sides?.diff ?? ''), [sides?.diff])
  const rows = useMemo(() => patch === null ? [] : alignRows(patch), [patch])
  /**
   * How many separate places this file changed — the count the nav walks.
   * Rows change when a diff is fetched, not when the editor buffer changes, so
   * caching here keeps the document-wide scan off the keystroke path.
   */
  const totalBlocks = useMemo(() => blockCount(rows), [rows])
  const quoteBounds = useMemo(() => blockBounds(rows.map(row => row.block)), [rows])
  const inlineStarts = useMemo(() => quoteBounds.map(([start, end]) => {
    for (let i = start; i < end; i++) if (rows[i]?.right) return rows[i]!.right!.line
    return rows[end]?.right?.line ?? rows[start - 1]?.right?.line ?? 1
  }), [rows, quoteBounds])
  const quoteSelection = useCodeSelection(colsRef, sides, (i, side) => {
    const cell = side === 'old' ? rows[i]?.left : rows[i]?.right
    return cell ? { ...cell, side } : null
  })
  const excerptMenu = useExcerptMenu()
  // A toolbar rises above its block's first row. Horizontally scrolling columns
  // clip overflow on both axes, so a file whose first row changed must reserve
  // that space INSIDE each column. This depends on row shape, not hover, so the
  // pointer cannot trigger a layout jump.
  const blockBarClearance = needsFirstBlockClearance(rows) ? BLOCK_BAR_CLEARANCE : 0
  const navOffset = DIFF_GRID_PAD_TOP + blockBarClearance
  const alignedBlockTops = useMemo(
    () => blockTopsFromRows(rows.map(row => row.block), DIFF_ROW_H, navOffset),
    [rows, navOffset],
  )
  const editorBlockTops = useMemo(
    () => blockTopsFromSideRows(rows, 'right', DIFF_ROW_H, navOffset),
    [rows, navOffset],
  )
  // Highlight each column as one file — a row is not a program, and lexing
  // fragments is what made the unified view paint keywords as plain text.
  //
  // These are UNDEFINED until a lazy grammar loads, and stay undefined for a
  // file whose extension has no grammar at all (`go.mod`, `Dockerfile`), so
  // every read below is optional-chained. `renderSideCode` already takes
  // `undefined` and renders the plain text for it; what crashes is indexing
  // the array itself, and `strict` is off in tsconfig, so the compiler will
  // not say so.
  // Only the rows the reader can see reach the DOM, and only they are re-lexed
  // line by line. Declared here because both the render and the highlighting
  // below are bounded by it.
  const rowWindowKey = `${scopeKey}\x1f${path}\x1f${layer}\x1f${sides?.diffSha ?? ''}`
  const alignedGridRef = useRef<HTMLDivElement>(null)
  const denseGridRef = useRef<HTMLDivElement>(null)
  // The two columns themselves, for the rails that scroll them — see
  // SideRails.tsx: each column's own scrollbar is drawn at the bottom of the
  // FILE, which is not a place a scrollbar can be used from.
  const leftColRef = useRef<HTMLDivElement>(null)
  const rightColRef = useRef<HTMLDivElement>(null)
  const fixedWin = useRowWindow(scrollRef, rows.length, rowWindowKey, !wrap)
  // The taller of a row's two sides is what the row is worth, so the estimate
  // is fed the longer of the two texts.
  const rowTexts = useMemo(
    () => rows.map(row => {
      const left = row.left?.text ?? ''
      const right = row.right?.text ?? ''
      return left.length >= right.length ? left : right
    }),
    [rows],
  )
  // Both columns, because a row is as tall as its taller side; the width is
  // read from one column, because that is what a line wraps inside.
  const flow = useVariableRowWindow({
    scrollRef, rowsRef: colsRef, widthRef: alignedGridRef,
    texts: rowTexts, mountKey: rowWindowKey, scope: 'a', enabled: wrap,
  })
  const win = wrap ? flow.win : fixedWin
  //
  // The file pass alone, over the rows in the window. Each column IS a whole
  // file (`-U1000000` is one hunk covering everything), so the pass that knows
  // about block comments and template literals is the exact answer here, and
  // the per-line re-lex the unified diff needs for its hunks was wrong for
  // it: a JSX `{/* … */}` whose continuation lines carry no `*` had its prose
  // painted as keywords. One Shiki call per new chunk, none on scroll-back.
  const leftLines = useMemo(() => rows.map(row => row.left === null ? '' : row.left.text), [rows])
  const rightLines = useMemo(() => rows.map(row => row.right === null ? '' : row.right.text), [rows])
  const leftSyntax = useMemo(
    () => highlightRange(rowWindowKey + '\x1fL', leftLines, lang, shikiTheme, win.start, win.end),
    [rowWindowKey, leftLines, lang, shikiTheme, win.start, win.end, grammarGen],
  )
  const rightSyntax = useMemo(
    () => highlightRange(rowWindowKey + '\x1fR', rightLines, lang, shikiTheme, win.start, win.end),
    [rowWindowKey, rightLines, lang, shikiTheme, win.start, win.end, grammarGen],
  )

  // Find, while no editor is armed: both columns, in reading order, through
  // the same bar the unified pane carries. Armed, Ctrl/Cmd+F is CodeMirror's
  // and searches the buffer alone — seated over that column by SideFindSeat.
  const placeRow = useRef<((index: number) => number) | undefined>(undefined)
  placeRow.current = wrap ? flow.rowTop : undefined
  const find = useDiffFind(useCallback((query: string) => findInSides(leftLines, rightLines, query), [leftLines, rightLines]), scrollRef, win.start, placeRow)

  /** The editor half of the pane, present only on the unstaged layer. */
  const editable = layer === 'unstaged' && edit.armed
  const dirty = isDirty(edit)
  const ending = useMemo(() => sides === null ? null : lineEndingOf(sides.targetText), [sides])
  const refusal = sides === null ? null : armRefusal(sides, ending)
  const armable = sides !== null && refusal === null
  const usesEditBuffer = editable || inline && layer === 'unstaged' && armable
  useEffect(() => {
    if (inline && layer === 'unstaged' && sides && !edit.armed && editableSides(sides)) setEdit(prev => armEdit(prev, sides))
  }, [inline, layer, sides, edit.armed])
  // The drawer guards every gesture that would drop the buffer — selecting
  // another file, closing, switching the main tab — so it needs the flag as
  // it changes, not at click time from a stale render. Reported on the FLAG
  // (not the buffer) so it fires on the transitions that matter; the cleanup
  // clears it when this pane unmounts, so no orphaned flag prompts later.
  useEffect(() => {
    onDirtyChange(dirty)
    return () => { onDirtyChange(false) }
  }, [dirty, onDirtyChange])
  // What Tab inserts, learned from the file rather than configured. Keyed on
  // the BASE text, not the buffer: re-detecting mid-edit would let a couple of
  // freshly typed lines redefine the unit under the reader's hands.
  const indentOfBuffer = useMemo(() => detectIndent(edit.baseText), [edit.baseText])
  // The index side as one text, which is what the editor tints against while
  // the reader types. It is the diff's own left column joined back up — every
  // row of a full-context diff carries a left cell unless the line is an
  // addition, which by definition is not on that side.
  const savedDiff = useMemo(() => savedPatchDiff(patch), [patch])
  const indexText = savedDiff?.original ?? sides?.targetText ?? ''
  const oldEnding = useMemo(() => lineEndingOf(indexText), [indexText])
  const displayedEnding = dirty ? edit.lineEnding : ending
  const endingLabel = displayedEnding === 'mixed' ? t('lineEndingMixed') : displayedEnding
  const endingNotice = savedDiff?.newEnding === displayedEnding && oldEnding && oldEnding !== 'mixed' && endingLabel && oldEnding !== displayedEnding
    ? t('lineEndingChange', { from: oldEnding, to: endingLabel }) : endingLabel
  const readOnlyNotice = refusal === 'encoding' ? t('encodingNotice')
    : refusal === 'mixed' ? t('mixedEndingNotice') : refusal === 'cr' ? t('crEndingNotice') : undefined
  const newlineNotice = sides ? finalNewlineChange(indexText, editable ? edit.buffer : sides.targetText) : null
  // Reuse the bounded file-token cache for both editable and removed text.
  const editPaint = useMemo<PaintFn | null>(() => {
    if (lang === undefined) return null
    const key = 'buffer:' + statsPath + ':' + path
    return (lines, from, to) => highlightRange(key, lines, lang, shikiTheme, from, to)
    // `grammarGen` changes nothing computed here; the new identity is what
    // makes the editor repaint once a lazy grammar has landed.
  }, [lang, shikiTheme, statsPath, path, grammarGen])
  const deletedPaint = useMemo<PaintFn | null>(() => lang === undefined ? null
    : (lines, from, to) => highlightRange('original:' + statsPath + ':' + path, lines, lang, shikiTheme, from, to),
  [lang, shikiTheme, statsPath, path, grammarGen])
  // The left column while editing renders dense — one row per INDEX line, no
  // holes — because the right column is now the dense buffer; a hole-aligned
  // left beside a dense right is the alignment the diff view owes, not the
  // editor. Each entry keeps its index into `rows` for its syntax tokens.
  const leftRows = useMemo(() => rows.map((row, i) => ({ row, i })).filter(entry => entry.row.left !== null), [rows])

  // Only the rows the reader can see reach the DOM. Two windows because the
  // two columns render two different row lists while the editor is armed: the
  // right side is a buffer, and the left side is then the index side DENSE,
  // one row per index line rather than one per aligned row.
  const fixedLeftWin = useRowWindow(scrollRef, leftRows.length, rowWindowKey, !wrap)
  const leftTexts = useMemo(() => leftRows.map(entry => entry.row.left?.text ?? ''), [leftRows])
  // Its own height model: the dense column's rows are the INDEX side's lines,
  // a different list from the aligned rows, so it cannot share theirs. Nothing
  // has to line up with it — the other column is a CodeMirror buffer that wraps
  // on its own — but its spacers still have to add up to what it renders.
  const leftFlow = useVariableRowWindow({
    scrollRef, rowsRef: denseGridRef,
    texts: leftTexts, mountKey: rowWindowKey, scope: 'd', enabled: wrap,
  })
  const leftWin = wrap ? leftFlow.win : fixedLeftWin

  // Arming drops the caret straight into the buffer: the click that armed the
  // editor said "I want to type here", and a second click to focus is a tax.

  /** Arm the editor from the working-tree payload on screen. */
  const arm = (block?: number): void => {
    if (sides === null || layer !== 'unstaged' || !editableSides(sides)) return
    const viewport = scrollRef.current === null ? 0 : anchorFor(scrollRef.current.scrollTop)
    setBlockSelection({ key: rowWindowKey, block: block ?? blockNearestTo(alignedBlockTops, viewport)?.block ?? 0 })
    setEdit(prev => armEdit(prev, sides))
    // The editor brings its own find; two bars for one pane would be noise.
    find.close()
  }

  /**
   * The one save path, shared by the Save button, Ctrl/Cmd+S and the banner's
   * overwrite action — they differ only in WHICH sha the host is asked to
   * check: the buffer's basis for a save, the file as it stands NOW for an
   * explicit overwrite of a concurrent writer's version.
   *
   * On success the basis moves to the sha the host read back and the drawer
   * refreshes (tree and pane together). On `stale` the banner goes up and the
   * pane refetches WITHOUT touching the buffer, so the banner's reload and
   * overwrite actions read the file's true current state. Everything else is
   * a failed save with a sentence.
   */
  const runSave = async (expectedSha: string, lineEnding = edit.lineEnding): Promise<void> => {
    if (sides === null || !dirty || saving || refusal !== null) return
    const savedText = edit.buffer
    // The edit session this save belongs to. A slow RPC can outlive a file or
    // layer switch, and applying THIS save's outcome to the NEXT file's edit
    // state would re-base that buffer onto text it never held — so every
    // pane-local effect below is gated on the session still being current.
    // The tree refresh on success is not: the file on disk did move.
    const session = idRef.current
    setSaving(true)
    try {
      const result = await writeChecked(statsPath, path, withLineEnding(savedText, lineEnding), expectedSha, new AbortController().signal)
      const stillHere = idRef.current === session
      if (result === null) {
        if (stillHere) setSaveFailed({ title: t('saveUnavailable'), detail: '' })
      } else if (result.ok) {
        if (stillHere) {
          setSaveFailed(null)
          setEdit(prev => applySaveOk(prev, savedText, result.sha ?? '', lineEnding))
        }
        onSaved()
      } else if (result.failure === 'stale') {
        if (stillHere) {
          setEdit(prev => markConflict(prev))
          setRefetch(n => n + 1)
        }
      } else {
        if (stillHere) setSaveFailed({ title: t('saveFailed'), detail: (result.error ?? '').trim() })
      }
    } finally {
      setSaving(false)
    }
  }

  /**
   * The banner's two answers to a file that moved underneath. Overwrite may
   * only run once the post-refusal refetch has landed (the fresh targetSha is
   * what the host checks the overwrite against); until then the button waits,
   * because re-sending the refused sha would just refuse again.
   */
  const canOverwrite = dirty && edit.conflict && sides !== null && refusal === null && sides.targetSha !== edit.baseSha
  const overwrite = (): Promise<void> => sides === null ? Promise.resolve()
    : runSave(sides.targetSha, ending === 'LF' || ending === 'CRLF' ? ending : edit.lineEnding)
  /** Reload: the reader chose the file over the buffer; drop the edits. */
  const reload = (): void => {
    setSaveFailed(null)
    adoptRef.current = 'reload'
    setRefetch(n => n + 1)
  }
  /** Revert the buffer to its basis, in place; the conflict flag stands. */
  const revert = (): void => {
    setSaveFailed(null)
    setEdit(prev => ({ ...prev, buffer: prev.baseText }))
  }

  /**
   * A layer tab is one click away from dropping the buffer: with unsaved
   * edits the click asks first, and only the dialog's answer switches.
   */
  const switchLayer = (next: SideLayer): void => {
    if (next === layer) return
    if (dirty) {
      setPendingLayer(next)
      return
    }
    setLayer(next)
  }
  const confirmLeave = (): void => {
    const next = pendingLayer
    setPendingLayer(null)
    if (next !== null) setLayer(next)
  }

  /** Ctrl/Cmd+S inside the pane: the editor's other save affordance. */
  const onPaneKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault()
      if (dirty && !saving) void runSave(edit.baseSha)
    }
    // F7 and Shift+F7, the spelling IDEA's diff viewer taught. Chosen over
    // Alt+Arrow because CodeMirror's default keymap binds those to moving a
    // line, and the armed editor lives inside this same pane.
    if (event.key === 'F7') {
      event.preventDefault()
      goToChange(event.shiftKey ? -1 : 1)
    }
    // Armed, the key is CodeMirror's, and it must not open both finds.
    if (!editable) find.onPaneKeyDown(event)
  }

  /**
   * One bubbling hover listener turns the cell under the pointer into its
   * block id: every changed row's code cells carry `data-block`, so `closest`
   * reads the block off whatever the pointer is over — no handler per cell,
   * and a pointer over context or a gutter simply clears the hot block.
   */
  /**
   * The divider: a ratio, not a pixel width, so the columns keep their
   * proportion when the drawer itself is resized.
   *
   * Clamped well short of either edge — a column dragged to nothing looks
   * like a broken pane, and there is no affordance to drag it back out of.
   */
  const onSplitDrag = (clientX: number): void => {
    const box = colsRef.current?.getBoundingClientRect()
    if (box === undefined || box.width === 0) return
    const ratio = (clientX - box.left) / box.width
    setSplit(Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, ratio)))
  }

  const onBodyHover = (event: ReactMouseEvent<HTMLDivElement>): void => {
    const hit = (event.target as Element).closest('[data-block]')
    const id = hit === null ? null : Number(hit.getAttribute('data-block'))
    setHotBlock(prev => (prev === id ? prev : id))
  }

  const onBodySelect = (event: ReactMouseEvent<HTMLDivElement>): void => {
    const hit = (event.target as Element).closest('[data-block]')
    if (hit === null) return
    const block = Number(hit.getAttribute('data-block'))
    if (Number.isInteger(block) && block >= 0) setBlockSelection({ key: rowWindowKey, block })
  }

  /**
   * Run one block action with the coordinates of the diff on screen.
   *
   * Discard never acts from the click — the drawer opens the confirmation,
   * and the confirmed call carries this same snapshot, so a file that moved
   * underneath the dialog is refused host-side rather than re-derived from
   * whatever the poll has fetched since. Stage and unstage run now; the
   * clicked block's buttons stay disabled until the answer lands, and the
   * drawer's op lock refuses any other block click meanwhile.
   */
  const runBlock = async (mode: BlockMode, block: number): Promise<void> => {
    if (sides === null) return
    const ask: BlockAsk = {
      path, layer, diffSha: sides.diffSha,
      lines: blockLines(rows, block),
      ...blockTally(rows, block),
      wholeFile: blockIsWholeFile(rows, block),
    }
    if (mode === 'discard') {
      void onBlockAction(mode, ask)
      return
    }
    setPendingBlock(block)
    try {
      await onBlockAction(mode, ask)
    } finally {
      setPendingBlock(null)
    }
  }

  /** Unstage the complete staged layer with the same stale-sha checked patch
   * path as a hunk action. The scan happens only on this explicit click. */
  const runAllBlocks = async (mode: 'unstage'): Promise<void> => {
    if (sides === null) return
    const ask: BlockAsk = {
      path, layer, diffSha: sides.diffSha,
      lines: allBlockLines(rows),
      ...allBlockTally(rows),
      wholeFile: false,
    }
    setPendingBlock(-1)
    try {
      await onBlockAction(mode, ask)
    } finally {
      setPendingBlock(null)
    }
  }

  /** The pane the drawer had before this view existed, notice included. */
  const placeholder = (message: string): ReactNode => <>
    {fileHeader ? <EditorToolbar file={fileHeader} className={css.sideTabs}><EditorMenu t={t} file={{ path }} /></EditorToolbar> : null}
    <div className={css.empty}>{message}</div>
  </>
  const unifiedFallback = (): ReactNode => fallbackSegment.length > 0
    ? <DiffView segment={fallbackSegment} path={path} palette={palette} t={t} wrap={wrap} fileHeader={fileHeader} />
    : placeholder(fallbackLoading ? t('loadingDiff') : phantomListed ? t('phantomNotice') : t('noTextDiff'))

  if (idRef.current !== `${scopeKey}\x1f${path}\x1f${layer}`) return placeholder(t('loadingDiff'))
  if (failed) return unifiedFallback()
  if (sides === null) return placeholder(t('loadingDiff'))
  if (sides.binary) return placeholder(t('binaryFile'))
  if (sides.tooLarge) {
    return (
      <>
        <div className={css.sideNotice}>{t('diffTooLarge')}</div>
        {unifiedFallback()}
      </>
    )
  }
  // The tabs are the pane's, not one layer's: an empty diff here (a fully
  // staged file's unstaged side, a file with nothing staged) is one click from
  // the other layer, and the Edit button still arms — the working tree is the
  // edit target even when every change in it is already staged. So the
  // no-change treatment below is a state of the BODY (`sideBodyState`), never
  // an early return for the pane: returning here is what used to blank the
  // tabs for exactly these files.
  const bodyState = sideBodyState(rows, editable || inline)
  const finding = find.open && bodyState.kind !== 'editor' && find.query.trim().length > 0
  // The fixed toolbar exists for both layers: unstaged offers Stage/Revert,
  // staged offers Unstage. Edit changes geometry and disabled state, not the
  // existence of the escape route.
  const changes = bodyState.kind === 'empty' ? 0 : totalBlocks
  const selectedBlock = blockSelection.key === rowWindowKey ? blockSelection.block : 0
  const currentBlock = currentActionBlock(totalBlocks, bodyState.kind !== 'empty', selectedBlock)
  // The hovered block's first row hosts the action bar; a del-only block has
  // no right cell, so its bar rides the left one instead. In the editor
  // layout the left column is dense, so the bar rides its first left row.
  const hotFirst = hotBlock === null ? -1 : rows.findIndex(row => row.block === hotBlock)
  const hotFirstLeft = hotBlock === null ? -1 : leftRows.findIndex(entry => entry.row.block === hotBlock)
  // Dirty buffer, disabled block actions: a patch computed from the loaded
  // diff would land on top of edits the patch knows nothing about.
  const barDisabled = blockActionsDisabled(dirty, pendingBlock)
  const blockButtons = (block: number): ReactNode => layer === 'staged' ? (
    <IconActionButton icon="unstage" label={t('blockUnstage')}
      className={css.blockBtn}
      disabled={barDisabled}
      hint={dirty ? t('blockActionsDirty') : undefined}
      onClick={() => { void runBlock('unstage', block) }}
    />
  ) : (
    <>
      <IconActionButton icon="stage" label={t('blockStage')}
        className={css.blockBtn}
        disabled={barDisabled}
        hint={dirty ? t('blockActionsDirty') : undefined}
        onClick={() => { void runBlock('stage', block) }}
      />
      <IconActionButton icon="revert" label={t('blockDiscard')}
        className={`${css.blockBtn} ${css.blockBtnDanger}`}
        disabled={barDisabled}
        hint={dirty ? t('blockActionsDirty') : undefined}
        onClick={() => { void runBlock('discard', block) }}
      />
    </>
  )
  const blockBar = (block: number): ReactNode => (
    <span className={css.blockBar} style={{ top: -BLOCK_BAR_CLEARANCE }}>
      {blockButtons(block)}
    </span>
  )
  /** Clicking the working-tree column is the arm gesture readers will try
   *  first — unless the click was really a text selection, or landed on a
   *  block button, in which case it keeps its own meaning. */
  const armFromCell = (event: ReactMouseEvent<HTMLSpanElement>): void => {
    if (edit.armed) return
    if ((event.target as Element).closest('button') !== null) return
    const selection = window.getSelection()
    if (selection !== null && !selection.isCollapsed) return
    const block = Number(event.currentTarget.dataset.block)
    arm(Number.isInteger(block) && block >= 0 ? block : undefined)
  }
  const selectedCode = !inline ? combineSelections({ path, available: quoteSelection.available, capture: () => {
    const excerpt = quoteSelection.capture()
    return excerpt ? { ...excerpt, layer, diffSha: sides?.diffSha } : null
  } }, editorSelection) : editorSelection
  const quote = editorQuote(path, selectedCode, currentBlock === null ? null : () => {
    const bound = quoteBounds[currentBlock]
    const excerpt = bound ? sideHunk(rows, ...bound) : null
    return excerpt ? { ...excerpt, layer, diffSha: sides?.diffSha } : null
  }, dirty)
  return (
    /* `tabIndex={-1}` is what makes F7 reachable. The handler below is on
       this element, so it only sees keys whose target is inside it — and
       clicking diff text, which is not focusable, otherwise leaves focus on
       the document body and the key never arrives. A negative index keeps the
       pane out of the tab order while letting a click land focus here. */
    <div className={css.sidePane} data-inline={inline ? '' : undefined} tabIndex={-1} onKeyDown={onPaneKeyDown}>
      <EditorToolbar file={fileHeader} className={css.sideTabs}>
        <span className={css.editorLayers}>
          <button type="button" aria-pressed={layer === 'unstaged'} className={layer === 'unstaged' ? css.sideTab + ' ' + css.sideTabActive : css.sideTab}
            onClick={() => switchLayer('unstaged')}>{t('tabUnstaged')}</button>
          <button type="button" aria-pressed={layer === 'staged'} className={layer === 'staged' ? css.sideTab + ' ' + css.sideTabActive : css.sideTab}
            onClick={() => switchLayer('staged')}>{t('tabStaged')}</button>
        </span>
        <ChangeNavigation t={t} current={currentBlock} total={changes} onWalk={goToChange} />
        {quote ? <AddExcerptButton file={{ path }} {...quote} /> : null}
        <EditorMenu t={t} file={fileHeader ? { path } : undefined}>
        <IconActionButton icon="search" label={t('findInDiff')} hint={t('findHint')} onClick={bodyState.kind === 'editor' ? () => editorController.current?.find() : find.show} />
        {currentBlock !== null ? (
          <span className={css.sideCurrentBlockActions}>
            {layer !== 'staged' || totalBlocks > 1 ? blockButtons(currentBlock) : null}
            {layer === 'staged' ? (
              <IconActionButton icon="unstageFile" label={t('fileUnstage')}
                className={css.blockBtn}
                disabled={barDisabled}
                onClick={() => { void runAllBlocks('unstage') }}
              />
            ) : null}
          </span>
        ) : null}
        {/* Save is explicit. Revert drops the buffer back onto its basis. */}
        {layer === 'unstaged' ? (
          <span className={`${css.sideActions}${currentBlock !== null ? ` ${css.sideActionsAdjacent}` : ''}`}>
            {edit.armed ? (
              <>
                <IconActionButton icon="save" label={t('fileSave')}
                  className={`${css.blockBtn}${dirty ? ` ${css.sideSaveReady}` : ''}`}
                  disabled={!dirty || saving || refusal !== null}
                  onClick={() => { void runSave(edit.baseSha) }}
                />
                <IconActionButton icon="revert" label={t('fileRevert')}
                  className={css.blockBtn}
                  disabled={!dirty || saving}
                  onClick={revert}
                />
              </>
            ) : armable ? (
              <IconActionButton icon="edit" label={t('editFile')} className={css.blockBtn} onClick={() => arm()} />
            ) : null}
          </span>
        ) : null}
        <IconActionButton icon={inline ? 'columns' : 'inline'} label={t(inline ? 'splitDiff' : 'inlineDiff')}
          onClick={() => setInline(value => !value)} />
        </EditorMenu>
      </EditorToolbar>
      {dirty ? <div className={css.sideNotice}>{t('editingNotice')}</div> : null}
      {(endingNotice || newlineNotice || layer === 'unstaged' && refusal !== null) ? <div className={`${css.sideNotice} ${css.sideReadOnly}`} title={layer === 'unstaged' ? readOnlyNotice : undefined}>
        <span>{[endingNotice, newlineNotice && t(newlineNotice), layer === 'unstaged' && refusal !== null
          ? t(refusal === 'encoding' ? 'encodingReadOnlyShort' : 'readOnlyShort') : null].filter(Boolean).join(' · ')}</span>
        {layer === 'unstaged' && refusal !== null ? <span className={css.sideReadOnlyHint}>{t('readOnlyDetails')}</span> : null}
      </div> : null}
      {/* §4's row: the file moved underneath a dirty buffer — by the poll's
          notice or by a refused save — and the reader chooses which version
          survives. Overwrite waits for the refetch the refusal triggered, so
          it is checked against the file as it truly stands. */}
      {dirty && edit.conflict ? (
        <div className={css.sideBanner} role="alert">
          <span className={css.sideBannerTitle}>{t('staleTitle')}</span>
          <span>{t('staleBody')}</span>
          <span className={css.sideBannerActs}>
            <button type="button" className={`${css.blockBtn} ${css.blockBtnDanger}`} disabled={saving} onClick={reload}>{t('staleReload')}</button>
            <button type="button" className={css.blockBtn} disabled={!canOverwrite || saving} onClick={() => { void overwrite() }}>{t('staleOverwrite')}</button>
          </span>
        </div>
      ) : null}
      {saveFailed !== null ? (
        <div className={css.sideBanner} role="alert">
          <span className={css.sideBannerTitle}>{saveFailed.title}</span>
          {saveFailed.detail.length > 0 ? <span>{saveFailed.detail}</span> : null}
          <span className={css.sideBannerActs}>
            <button type="button" className={css.blockBtn} disabled={!dirty || saving} onClick={() => { void runSave(edit.baseSha) }}>{t('saveRetry')}</button>
          </span>
        </div>
      ) : null}
      {/* Two columns that scroll sideways independently, with a divider the
          reader can drag. One grid spanning both sides could not do this: its
          tracks are sized by the widest line in the file, so a drag moved
          nothing on exactly the wide files where the space matters. Vertical
          alignment survives the split because both columns render one row per
          aligned row at the same line height — the diff decides the rows, the
          layout only decides how much width each side gets. */}
      {find.open && bodyState.kind === 'rows' ? <DiffFindBar find={find} t={t} /> : null}
      {bodyState.kind === 'editor' && !inline ? <SideFindSeat hostRef={findHostRef} scrollRef={scrollRef} split={split} /> : null}
      {/* Focusable so the bar can hand focus back on Escape; F7 bubbles up. */}
      <div ref={scrollRef} className={css.sideScroll} tabIndex={-1}>
      {bodyState.kind === 'empty' ? (
        <div className={css.empty}>{phantomListed ? t('phantomNotice') : t('noTextDiff')}</div>
      ) : (
      <>
      <div
        ref={colsRef}
        className={css.sideCols}
        data-inline={inline ? '' : undefined}
        onContextMenu={event => {
          const excerpt = quoteSelection.read()
          if (!inline && excerpt) excerptMenu({ path }, { ...excerpt, layer, diffSha: sides.diffSha }, event)
        }}
        onMouseUp={quoteSelection.update}
        onKeyUp={quoteSelection.update}
        onMouseOver={onBodyHover}
        onMouseDown={onBodySelect}
        onMouseLeave={() => { setHotBlock(null) }}
      >
        {inline ? null : <div key="old" ref={leftColRef} className={wrap ? `${css.sideCol} ${css.sideColWrap}` : css.sideCol} style={{ flexBasis: `${split * 100}%`, paddingTop: blockBarClearance }}>
          <div
            ref={bodyState.kind === 'editor' ? denseGridRef : alignedGridRef}
            className={wrap ? `${css.sideColGrid} ${css.sideColGridWrap}` : css.sideColGrid}
          >
            {bodyState.kind === 'editor' ? (
              /* While armed the left column renders the index side DENSE —
                 one row per index line, no diff holes — because the right
                 column is a buffer whose line count diverges from the diff
                 the moment a keystroke lands. */
              <>
              <RowSpacer height={leftWin.padTop} />
              {leftRows.slice(leftWin.start, leftWin.end).map((entry, kk) => {
                const k = leftWin.start + kk
                const { row, i } = entry
                const hot = hotBlock !== null && row.block === hotBlock
                return (
                  <SideCells
                    key={`l${i}`}
                    row={row} side="left" index={i} rows={rows}
                    current={row.block >= 0 && row.block === currentBlock}
                    tokens={leftSyntax?.[i]}
                    // Marked by its DENSE index: this column's rows are the
                    // index side's lines, not the aligned ones. Nothing to
                    // impose a height for — the buffer beside it wraps itself.
                    mark={wrap ? rowMark('d', k) : undefined}
                    bar={hot && k === hotFirstLeft ? blockBar(row.block) : null}
                  />
                )
              })}
              <RowSpacer height={leftWin.padBottom} />
              </>
            ) : (
              <>
              <RowSpacer height={win.padTop} />
              {rows.slice(win.start, win.end).map((row, k) => {
                const i = win.start + k
                const hot = hotBlock !== null && row.block === hotBlock
                return (
                  <SideCells
                    key={i}
                    row={row} side="left" index={i} rows={rows}
                    current={row.block >= 0 && row.block === currentBlock}
                    tokens={leftSyntax?.[i]}
                    hits={finding && row.left !== null ? rowHitRanges(row.left.text, find.query) : NO_RANGES}
                    currentCol={currentColIn(find.currentHit, i, 'left')}
                    mark={wrap ? rowMark('a', i) : undefined}
                    minHeight={wrap ? flow.rowHeight(i) : undefined}
                    // The block's action bar rides in this column only for a
                    // row with no right-hand side — a pure deletion, where the
                    // right column has no cell to hang it on.
                    bar={hot && i === hotFirst && row.right === null ? blockBar(row.block) : null}
                  />
                )
              })}
              <RowSpacer height={win.padBottom} />
              </>
            )}
          </div>
        </div>}
        {inline ? null : <PaneDivider key="divider" label={t('resizeSides')} onDrag={onSplitDrag} />}
        <div
          key="new"
          ref={rightColRef}
          className={wrap ? `${css.sideCol} ${css.sideColRight} ${css.sideColWrap}` : `${css.sideCol} ${css.sideColRight}`}
          style={{ paddingTop: inline ? 0 : blockBarClearance }}
        >
          {bodyState.kind === 'editor' ? (
            <CodeEditor
              reference={{ file: { path }, source: { layer, diffSha: sides?.diffSha, blob: edit.baseSha, unsaved: dirty } }}
              value={usesEditBuffer ? edit.buffer : sides.targetText}
              lineEnding={usesEditBuffer ? edit.lineEnding : undefined}
              original={indexText}
              savedDiff={savedDiff}
              onChange={next => { setEdit(prev => ({ ...prev, buffer: next })) }}
              paint={editPaint}
              paintDeleted={deletedPaint}
              inlineDiff={inline}
              autoFocus={!inline}
              readOnly={!editable}
              unchangedLabel={count => t('unchangedLines', { count })}
              oldLinesLabel={(from, to) => t('oldLineRange', { from, to })}
              controller={editorController}
              onSelectionChange={setEditorSelection}
              onCursorLine={line => { if (inline) {
                const block = inlineBlockAt(inlineStarts, line)
                if (block !== null) setBlockSelection(prev => prev.key === rowWindowKey && prev.block === block ? prev : { key: rowWindowKey, block })
              } }}
              indent={indentOfBuffer}
              ariaLabel={path}
              onSave={() => { if (dirty && !saving) void runSave(edit.baseSha) }}
              wrap={wrap}
              panelHost={inline ? undefined : findHostRef}
            />
          ) : (
            <div className={wrap ? `${css.sideColGrid} ${css.sideColGridWrap}` : css.sideColGrid}>
              <RowSpacer height={win.padTop} />
              {rows.slice(win.start, win.end).map((row, k) => {
                const i = win.start + k
                const hot = hotBlock !== null && row.block === hotBlock
                return (
                  <SideCells
                    key={i}
                    row={row} side="right" index={i} rows={rows}
                    current={row.block >= 0 && row.block === currentBlock}
                    tokens={rightSyntax?.[i]}
                    hits={finding && row.right !== null ? rowHitRanges(row.right.text, find.query) : NO_RANGES}
                    currentCol={currentColIn(find.currentHit, i, 'right')}
                    mark={wrap ? rowMark('a', i) : undefined}
                    minHeight={wrap ? flow.rowHeight(i) : undefined}
                    bar={hot && i === hotFirst && row.right !== null ? blockBar(row.block) : null}
                    armable={layer === 'unstaged' && armable}
                    onArm={layer === 'unstaged' && armable ? armFromCell : undefined}
                  />
                )
              })}
              <RowSpacer height={win.padBottom} />
            </div>
          )}
        </div>
      </div>
      {inline ? null : <SideRails leftRef={leftColRef} rightRef={rightColRef} split={split} />}
      </>
      )}
      </div>
      {pendingLayer !== null ? (
        <LeaveEditsConfirm t={t} path={path} onCancel={() => { setPendingLayer(null) }} onConfirm={confirmLeave} />
      ) : null}
    </div>
  )
}

export { LeaveEditsConfirm } from './LeaveEditsConfirm.tsx'
