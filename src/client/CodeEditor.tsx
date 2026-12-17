/**
 * The side pane's editor: a real CodeMirror 6 view, wired to the pane's
 * existing buffer state.
 *
 * What this replaces was a transparent textarea laid over its own rendered
 * lines. That kept the caret on the glyphs, but a textarea is a textarea: Tab
 * left the field, there was no undo stack of its own, no multiple selections,
 * no find-in-file. Those are not polish — they are what "editing" means to
 * anyone who has used an editor, and the pane was asking people to edit.
 *
 * CodeMirror owns editing and inline merge rendering. Shiki supplies grammar
 * tokens through PaintFn for visible rows, matching the other diff panes.
 *
 * The document is CONTROLLED by the pane, not owned here: `value` is the
 * pane's buffer, and every change is reported back through `onChange`. The
 * effect below writes an incoming `value` into the view only when it actually
 * differs from what the view holds, so a save's round trip does not fight the
 * caret.
 *
 * @module @young1lin/dsh-ui-gitworkbench/client/CodeEditor
 */

import { useCallback, useEffect, useRef, useState, type MutableRefObject, type ReactNode, type RefObject } from 'react'
import type { EditorSelection } from './editor-quote.ts'
import { AddExcerptButton, useExcerptMenu, type ActionFile } from './FileActions.tsx'
import { editorExcerpt, type CodeExcerpt, type CodeSource } from './code-excerpt.ts'
import { Annotation, Compartment, EditorState, Facet, StateEffect, StateField, Text, Transaction, type Extension, type Range } from '@codemirror/state'
import { EditorView, ViewPlugin, keymap, lineNumbers, drawSelection, highlightActiveLine, highlightSpecialChars, panels, Decoration, type DecorationSet, type PluginValue, type ViewUpdate } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { indentUnit } from '@codemirror/language'
import { getSearchQuery, openSearchPanel, search, searchKeymap, searchPanelOpen, type SearchQuery } from '@codemirror/search'

import css from './GitWorkbenchPanel.module.css'
import { blameCompartment, blameField, blameGutter, setBlame } from './blame-gutter.ts'
import { bufferDiff } from './cm-diff.ts'
import { inlineMerge } from './inline-merge.ts'
import type { SavedPatchDiff } from './inline-diff.ts'
import { virtualDeletions } from './merge-deletions.ts'
import { REMOVED_ROWS, ROW_HEIGHT, selectEditorLine } from './inline-gutter.ts'
import { SEARCH_PANEL_THEME } from './cm-search-theme.ts'
import { FIND_SHORTCUTS, findOptionShortcut } from './find-shortcuts.ts'
import { lineTokenRanges } from './cm-tokens.ts'
import { visibleLineRanges } from './cm-visible-lines.ts'
import { persistentSelection } from './cm-selection.ts'
import { domEditorExcerpt, editorSelectionExcerpt } from './cm-code-selection.ts'
import { revealEditorReference } from './cm-reference-reveal.ts'
import { useReferenceReveal } from './use-reference-reveal.tsx'
import type { HighlightRun } from './highlight.ts'
import { EMPTY_INDEX, formatCount, indexMatches, ordinalAt, type MatchIndex } from './search-count.ts'
import type { BlameLine } from './GitWorkbenchPanel.tsx'

/**
 * Tokens for the lines in a range of the buffer.
 *
 * The editor asks for what it is about to show, never for the file. Painting a
 * whole buffer cost 1,637ms on 1,837 lines of real TypeScript — a freeze on
 * every click, and the reason files past 2,000 lines used to be shown with no
 * colour at all rather than made to wait for it.
 *
 * @param lines - the buffer's lines, complete and in order.
 * @param from - first line wanted, 0-based.
 * @param to - one past the last line wanted.
 * @returns runs indexed by line, filled inside the range; undefined for "no
 *          grammar", which renders as plain text.
 */
export type PaintFn = (
  lines: readonly string[],
  from: number,
  to: number,
) => readonly (readonly HighlightRun[] | undefined)[] | undefined

/** Where the view reads its painter from. Reconfigured — through
 *  {@link paintCompartment} — when the file, the language or the theme moves. */
const repaintDeletion = StateEffect.define<void>()
const paintFacet = Facet.define<PaintFn | null, PaintFn | null>({
  combine: values => values.length > 0 ? values[0]! : null,
})
const paintCompartment = new Compartment()
/** Soft wrap, in and out without rebuilding the view — the caret, the undo
 *  stack and the selection all survive the toggle. */
const wrapCompartment = new Compartment()
const inlineCompartment = new Compartment()
const inlineFacet = Facet.define<boolean, boolean>({ combine: values => values[0] ?? false })
const editableCompartment = new Compartment()
/** Where the find panel is mounted when it is not inside the editor — see the
 *  `panelHost` prop. `null` is the library's default, the editor's own top
 *  edge. Kept in a facet so {@link SearchCount} can find the panel wherever
 *  it went. */
const panelHostFacet = Facet.define<HTMLElement | null, HTMLElement | null>({
  combine: values => values.length > 0 ? values[0]! : null,
})

/**
 * How long after the last keystroke the editor recomputes what it paints.
 *
 * Both layers below are proportional to what they are asked for, and typing
 * asks again on every character. The decorations map through the change in the
 * meantime, so the colours and the tint ride along with the text and only the
 * recomputation waits.
 */
const REPAINT_IDLE_MS = 180

/** One span's inline style, from the shiki run that produced it. */
function styleFor(color: string | undefined, italic: boolean | undefined): string {
  const paint = color === undefined ? '' : 'color:' + color + ';'
  return italic === true ? paint + 'font-style:italic;' : paint
}

/**
 * A decoration layer that is recomputed when the view moves and DEFERRED when
 * the reader types.
 *
 * The two layers below — syntax colour and the live diff tint — differ only in
 * what they build. Both must be bounded by the viewport, both must survive a
 * keystroke without being rebuilt, and both must not leave a timer behind when
 * the view goes away.
 */
abstract class IdleLayer implements PluginValue {
  decorations: DecorationSet = Decoration.none
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(protected readonly view: EditorView) {
    this.decorations = this.build(view)
  }

  update(update: ViewUpdate): void {
    // Carry what is already painted across the edit, whatever happens next:
    // without the map, every token after the caret would smear until the
    // rebuild landed.
    if (update.docChanged) this.decorations = this.decorations.map(update.changes)
    const why = this.reason(update)
    if (why === 'now') this.decorations = this.build(update.view)
    else if (why === 'later') this.defer()
  }

  /** Clears the pending rebuild. A view is destroyed on every file switch, and
   *  a timer that outlives its view is a leak that also paints a dead editor. */
  destroy(): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
  }

  private defer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.decorations = this.build(this.view)
      // An empty transaction is how a plugin that computed something outside
      // an update cycle asks the view to read it.
      this.view.dispatch({})
    }, REPAINT_IDLE_MS)
  }

  /**
   * Whether this update calls for a rebuild, and how soon.
   *
   * `now` is for a change the reader would see as missing paint — scrolling
   * into lines nothing has coloured yet. `later` is for anything that will
   * settle: a keystroke, or a file switch, which reaches the view as two
   * transactions and is INCONSISTENT between them. Rebuilding on the first of
   * that pair is what made opening a second file cost nine seconds.
   */
  protected abstract reason(update: ViewUpdate): 'now' | 'later' | 'no'

  protected abstract build(view: EditorView): DecorationSet
}

/**
 * `3/128` beside the find field.
 *
 * `@codemirror/search` ships no count, which leaves the reader unable to tell
 * a query that found nothing from one whose matches are all below the fold.
 * The library exports no panel class to subclass either, so the label is put
 * INTO the panel it already builds — one span, mounted after the search field
 * and removed with the plugin.
 *
 * Counting walks the document, so it never happens on the keystroke path: the
 * walk is deferred by the same idle the paint layers use, and it stops at
 * `MATCH_CAP`. Moving between matches touches no document at all — the offsets
 * are kept, and the ordinal is a binary search over them.
 *
 * While a new count is pending the previous number stays up rather than
 * blanking. A query grows a character at a time, so the number it replaces is
 * a near neighbour of the one arriving; blanking instead would collapse the
 * span and shuffle the buttons beside it on every keystroke.
 */
class SearchCount implements PluginValue {
  private index: MatchIndex = EMPTY_INDEX
  private spec: string | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private readonly label = document.createElement('span')

  constructor(private readonly view: EditorView) {
    this.label.className = 'cm-gwSearchCount'
    // The count changes without the reader moving focus, which is exactly what
    // a live region is for.
    this.label.setAttribute('aria-live', 'polite')
    this.sync(view, true)
  }

  update(update: ViewUpdate): void {
    if (!searchPanelOpen(update.state)) {
      // Closed, or never opened. Forget the query so reopening recounts rather
      // than showing a number for a document that has since been edited.
      this.spec = undefined
      this.index = EMPTY_INDEX
      this.label.remove()
      return
    }
    this.sync(update.view, update.docChanged)
  }

  /** A view is destroyed on every file switch; a timer that outlives one is a
   *  leak that also writes into a panel nobody is looking at. */
  destroy(): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    this.label.remove()
  }

  private sync(view: EditorView, docChanged: boolean): void {
    this.mount(view)
    const spec = specOf(getSearchQuery(view.state))
    if (docChanged || spec !== this.spec) {
      this.spec = spec
      this.defer()
    }
    this.paint(view)
  }

  private mount(view: EditorView): void {
    const panel = (view.state.facet(panelHostFacet) ?? view.dom).querySelector('.cm-panel.cm-search')
    if (panel === null || this.label.parentElement === panel) return
    for (const { field, shortcut } of FIND_SHORTCUTS) {
      const box = panel.querySelector('input[name="' + field + '"]')
      box?.setAttribute('aria-keyshortcuts', shortcut)
      box?.parentElement?.setAttribute('title', shortcut)
    }
    // Beside the field it is about, rather than at the end of a row whose
    // width the checkboxes decide.
    const field = panel.querySelector('input[name="search"]')
    if (field === null) panel.append(this.label)
    else field.after(this.label)
  }

  private defer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      const query = getSearchQuery(this.view.state)
      this.index = query.valid
        ? indexMatches(query.getCursor(this.view.state.doc))
        : EMPTY_INDEX
      this.paint(this.view)
    }, REPAINT_IDLE_MS)
  }

  private paint(view: EditorView): void {
    // An empty or unparseable query has nothing to report, and `0/0` under a
    // field the reader has not typed in yet is noise.
    if (!getSearchQuery(view.state).valid) {
      this.label.textContent = ''
      return
    }
    const at = view.state.selection.main.from
    this.label.textContent = formatCount(this.index, ordinalAt(this.index, at))
  }
}

/** What decides the match set. `replace` is part of the query and changes none
 *  of it, so a recount on every keystroke in the replace field is waste. */
function specOf(query: SearchQuery): string {
  return [query.search, query.caseSensitive, query.regexp, query.wholeWord, query.literal].join('\u0000')
}

const searchCount = ViewPlugin.fromClass(SearchCount)

function toggleFindOption(view: EditorView, event: KeyboardEvent): boolean {
  const option = findOptionShortcut(event)
  if (!option || !searchPanelOpen(view.state)) return false
  // Let CodeMirror read the live fields. A paste can precede the keyup
  // or change that copies a new search and replacement into editor state.
  const panel = view.state.facet(panelHostFacet) ?? view.dom
  const field = FIND_SHORTCUTS.find(binding => binding.option === option)!.field
  const box = panel.querySelector<HTMLInputElement>('.cm-search input[name="' + field + '"]')
  if (!box) return false
  if (!event.repeat) box.click()
  return true
}

/** Syntax colour for the viewport, from whatever painter the pane configured. */
class PaintLayer extends IdleLayer {
  declare private heldDoc: Text | undefined
  declare private heldLines: readonly string[] | undefined
  protected build(view: EditorView): DecorationSet {
    const paint = view.state.facet(paintFacet)
    if (paint === null) return Decoration.none
    const doc = view.state.doc
    if (this.heldDoc !== doc || !this.heldLines) { this.heldDoc = doc; this.heldLines = doc.toString().split('\n') }
    const lines = this.heldLines
    const marks: Range<Decoration>[] = []
    for (const { from, to } of visibleLineRanges(doc, view.visibleRanges)) {
      const runs = paint(lines, from, to)
      if (!runs) continue
      for (let line = from; line < to; line++) {
        const start = doc.line(line + 1).from
        for (const range of lineTokenRanges(lines[line] ?? '', start, runs[line])) {
          marks.push(Decoration.mark({ attributes: { style: styleFor(range.color, range.italic) } }).range(range.from, range.to))
        }
      }
    }
    return Decoration.set(marks, true)
  }

  protected reason(update: ViewUpdate): 'now' | 'later' | 'no' {
    // Scrolling must paint at once: the lines are already on screen.
    if (update.docChanged) return 'later'
    if (update.viewportMoved) return 'now'
    // A new painter — another file, another theme, a grammar that finished
    // loading. The buffer it describes may not have arrived yet, so it waits.
    if (update.state.facet(paintFacet) !== update.startState.facet(paintFacet)) return 'later'
    return update.docChanged ? 'later' : 'no'
  }
}

const painter = ViewPlugin.fromClass(PaintLayer, { decorations: layer => layer.decorations })

/** The other side's text, kept in state so the diff layer can recompute from
 *  a transaction alone rather than from a closure over some past render. */
const setOriginal = StateEffect.define<string>()
const originalText = StateField.define<string>({
  create: () => '',
  update(held, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setOriginal)) return effect.value
    }
    return held
  },
})

/**
 * The add/delete tint, recomputed once the typing stops.
 *
 * Arming the editor used to take the diff colours away, because the pane's
 * tints come from git's diff and git has not seen a keystroke. Watching the
 * change take shape is the reason to edit inside a diff view at all, so the
 * tint is recomputed here from the text on both sides instead.
 *
 * It is a whole-document diff, and it used to run on every transaction: 55ms
 * per keystroke at 800 lines, 709ms at 4,000. So it inherits {@link IdleLayer}
 * — the tint maps through the edit and catches up when the reader pauses.
 *
 * This diff is a READING AID. No git operation uses it: the block actions
 * still send line indices against the host's own `diffSha`-stamped patch.
 */
class TintLayer extends IdleLayer {
  protected build(view: EditorView): DecorationSet {
    return diffDecorations(view.state)
  }

  protected reason(update: ViewUpdate): 'now' | 'later' | 'no' {
    // The tint is line decorations over the whole document, so scrolling needs
    // nothing from it. What it must never do is run between the two
    // transactions a file switch arrives in.
    const sideMoved = update.transactions.some(tr => tr.effects.some(effect => effect.is(setOriginal)))
      || update.state.facet(inlineFacet) !== update.startState.facet(inlineFacet)
    return update.docChanged || sideMoved ? 'later' : 'no'
  }
}

const tinter = ViewPlugin.fromClass(TintLayer, { decorations: layer => layer.decorations })

function diffDecorations(state: EditorState): DecorationSet {
  if (state.facet(inlineFacet)) return Decoration.none
  const original = state.field(originalText, false) ?? ''
  const doc = state.doc.toString()
  const { changed, deletedBefore } = bufferDiff(original, doc, state.facet(inlineFacet))
  const marks: { at: number; deco: Decoration }[] = []
  const lineCount = state.doc.lines
  for (const line of changed) {
    if (line <= lineCount) marks.push({ at: state.doc.line(line).from, deco: CHANGED_LINE })
  }
  for (const line of deletedBefore) {
    if (line <= lineCount) marks.push({ at: state.doc.line(line).from, deco: DELETED_AT })
  }
  marks.sort((a, b) => a.at - b.at)
  return Decoration.set(marks.map(mark => mark.deco.range(mark.at)), true)
}

const CHANGED_LINE = Decoration.line({ class: 'cm-gwChanged' })
const DELETED_AT = Decoration.line({ class: 'cm-gwDeleted' })

/**
 * Metrics restated to match the diff columns beside this editor exactly: same
 * family, same size, same 20px rhythm, ligatures off. The pane's own CSS
 * variables carry the colours, so the editor follows the drawer's palette
 * without a CodeMirror theme per palette.
 */
const paneTheme = EditorView.theme({
  '&': { backgroundColor: 'transparent', color: 'var(--gs-fg)', height: 'auto' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    overflow: 'visible',
    fontFamily: "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace",
    fontSize: 'var(--gs-t-dense)',
    lineHeight: '20px',
    fontVariantLigatures: 'none',
  },
  '.cm-content': { padding: '0', caretColor: 'var(--gs-accent)' },
  // Opaque, and it has to be. The gutter plugin writes `position: sticky`
  // as an INLINE style, so the numbers hold the pane's left edge while the
  // code scrolls sideways underneath them — with a transparent fill that is
  // not a gutter, it is a smear of code behind the line numbers. The library
  // ships `#f5f5f5` here for the same reason; this is that fill, restated in
  // the pane's own ground so every palette clothes it. Both hosts sit on
  // `--gs-surface` (`.fbMain` in Files, `.diffPane` in Changes), and the cells
  // painted a colour of their own — the active line, a changed line — paint
  // over it exactly as they did over the transparency.
  '.cm-gutters': {
    backgroundColor: 'var(--gs-surface)',
    color: 'var(--gs-fg-faint)',
    border: 'none',
    paddingRight: '8px',
    // The fill has to reach further left than the gutter does. `left: 0` sticks
    // it to the scrollport's CONTENT box, while the pane clips at its PADDING
    // box — so the code keeps travelling through the pane's own left padding
    // and surfaces beside the numbers. The bleed covers that strip; it is the
    // ground colour, and the pane clips it, so over-reaching costs nothing.
    boxShadow: '-16px 0 0 0 var(--gs-surface)',
  },
  '.cm-activeLine': { backgroundColor: 'var(--gs-raise)' },
  // Same tints the diff columns use, so a line the reader just typed reads as
  // the same kind of thing as a line git already knows about.
  '.cm-gwChanged': { backgroundColor: 'var(--gs-add-line)' },
  '.cm-gwDeleted': { boxShadow: 'inset 0 2px 0 0 var(--gs-del-line)' },
  '&.cm-merge-b .cm-changedLine': { backgroundColor: 'var(--gs-add-line)' },
  '&.cm-merge-b .cm-changedText': { background: 'var(--gs-add-word)' },
  '.cm-deletedChunk': { backgroundColor: 'var(--gs-del-line)', borderLeft: '2px solid var(--gs-del)', padding: '0 6px' },
  '.cm-deletedChunk .cm-deletedLine': { lineHeight: '20px' },
  '.cm-deletedChunk .cm-deletedLine > del': { textDecoration: 'none' },
  '.cm-deletedChunk .cm-deletedText': { background: 'var(--gs-del-word)' },
  '.cm-deletedChunk ::selection': { background: 'var(--gs-accent-bg)' },
  '.cm-gwRemoved ::selection': { background: 'var(--gs-accent-bg)' },
  '.cm-collapsedLines': { background: 'var(--gs-raise)', color: 'var(--gs-fg-dim)', border: 'none', padding: '4px 6px' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--gs-fg-dim)' },
  '.cm-cursor': { borderLeftColor: 'var(--gs-accent)' },
  '.cm-line.cm-gwSelectedLine': { backgroundColor: 'color-mix(in srgb, var(--gs-accent) 12%, var(--gs-surface))', boxShadow: 'inset 3px 0 var(--gs-accent)' },
  '.cm-gwSelectedText': { backgroundColor: 'color-mix(in srgb, var(--gs-accent) 28%, transparent)' },
  '.cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': { backgroundColor: 'var(--gs-accent-bg)' },
  // The blame gutter. Dim and monospaced-narrow: it sits beside code the
  // reader came to read, so it must be legible without competing.
  '.cm-gwBlameGutter': {
    color: 'var(--gs-fg-faint)',
    fontSize: 'var(--gs-t-meta)',
    paddingRight: '10px',
    borderRight: '1px solid var(--gs-border)',
    marginRight: '6px',
  },
  '.cm-gwBlameCell': {
    display: 'block',
    maxWidth: '12ch',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
  },
  // Ctrl/Cmd+F. Spread rather than written here so a test can read the spec
  // without loading React and a CSS Module; see `cm-search-theme.ts`.
  ...SEARCH_PANEL_THEME,
})

export interface CodeEditorController { reveal: (line: number) => void; find: () => void }

const quietCarriageReturns = highlightSpecialChars({
  specialChars: /\r/g,
  render: () => {
    const span = document.createElement('span')
    span.hidden = true
    span.setAttribute('aria-hidden', 'true')
    return span
  },
})

const externalText = Annotation.define<boolean>()

export function CodeEditor({ value, original, onChange, paint, paintDeleted, indent, ariaLabel, onSave, blame, notCommitted, readOnly, onBlameClick, wrap, panelHost, reference, inlineDiff = false, unchangedLabel, oldLinesLabel, autoFocus = true, controller, onCursorLine, onSelectionChange, lineOffset = 0, initialLine, lineEnding, savedDiff }: {
  lineEnding?: 'LF' | 'CRLF' | 'CR'
  savedDiff?: SavedPatchDiff | null
  onSelectionChange?: (selection: EditorSelection | null) => void
  inlineDiff?: boolean
  unchangedLabel?: (count: number) => string
  oldLinesLabel?: (from: number, to: number) => string
  autoFocus?: boolean
  controller?: MutableRefObject<CodeEditorController | null>
  onCursorLine?: (line: number) => void
  paintDeleted?: PaintFn | null
  lineOffset?: number
  initialLine?: number
  reference?: { file: ActionFile; source: CodeSource }
  /** The pane's buffer. The view is written to only when this really differs. */
  value: string
  /** The other side's whole text — the index side, for the unstaged layer this
   *  editor lives on. What the live tint is computed against. */
  original: string
  onChange: (next: string) => void
  /** Tokens for a range of the buffer; see {@link PaintFn}. Null paints
   *  nothing, which is what a file with no grammar gets. */
  paint: PaintFn | null
  /** One indent level, from `detectIndent` — what Tab inserts. */
  indent: string
  ariaLabel: string
  /** Ctrl/Cmd+S. Bound inside the view too: CodeMirror sees the key first, and
   *  a save shortcut that works everywhere except inside the editor is worse
   *  than none at all. */
  onSave: () => void
  /** Per-line provenance for the blame gutter, or null for "not showing".
   *  The gutter is added and removed with it, because an installed gutter with
   *  no markers still reserves its column. */
  blame?: readonly BlameLine[] | null
  /** The drawer's own wording for a line no commit covers yet. */
  notCommitted?: string
  /** The caller uses this for staged content and unsupported file formats. */
  readOnly?: boolean
  /** A click in the blame gutter, with the 1-based line number. */
  onBlameClick?: (line: number) => void
  /** Soft wrap. CodeMirror owns variable line heights natively — its height
   *  oracle measures wrapped lines and its own viewport walk stays correct —
   *  so this is the whole change here, unlike the diff panes, whose windowing
   *  assumes a fixed row height. */
  wrap?: boolean
  /** An element to mount the find panel in, when the editor's own top edge is
   *  not a place that stays on screen. CodeMirror puts the panel at the top
   *  of `.cm-editor` with `position: sticky`, and sticky resolves against the
   *  NEAREST scroll container — in the side-by-side pane that is the column
   *  (`overflow-x: auto`), which is as tall as the file and never scrolls
   *  vertically, so the panel rides away with line 1. The Files tab needs
   *  none of this: `.fbBody` is both the editor's parent and its scroller.
   *  A ref rather than an element because the host and the editor land in
   *  the same commit, and the element only exists once refs are attached —
   *  which is before the mount effect below reads it. */
  panelHost?: RefObject<HTMLElement>
}): ReactNode {
  /**
   * Editable, and SAID to be editable, from one boolean.
   *
   * Nothing about rendered code looks like a field. In the Files tab this
   * editor is live the moment a file opens — no button in between — so
   * without a mark the reader learns they may type by typing, and learns
   * they may NOT by typing into a pane that swallows it. The stylesheet
   * draws a rule down the leading edge for this attribute and lights it
   * while the caret is inside.
   *
   * Derived here rather than taken as a second prop so the mark and
   * `EditorState.readOnly` below cannot disagree: a pane that shows the
   * rule and then refuses the keystroke is worse than one with no rule.
   */
  const editable = readOnly !== true
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const [hasSelection, setHasSelection] = useState(false)
  const excerptMenu = useExcerptMenu()
  const removedSelection = useRef<(() => CodeExcerpt) | null>(null)
  const removedViews = useRef(new Map<EditorView, number>())
  const removedSources = useRef(new WeakMap<EditorView, CodeSource>())
  const selectionOwner = useRef<'old' | 'new'>('new')
  const merger = useRef<ReturnType<typeof inlineMerge> | null>(null)
  const plainNumbers = useRef<Extension>([])
  const foldLabel = unchangedLabel?.(0)
  // Read inside CodeMirror's own callbacks, which close over the render that
  // created the view — several states old by the time a key is pressed.
  const lineBreak = lineEnding === 'CRLF' ? '\r\n' : lineEnding === 'CR' ? '\r' : '\n'
  const latest = useRef({ onChange, onSave, onBlameClick, onCursorLine, original, paint, paintDeleted, reference, unchangedLabel, oldLinesLabel, wrap, lineOffset, lineBreak, savedDiff })
  latest.current = { onChange, onSave, onBlameClick, onCursorLine, original, paint, paintDeleted, reference, unchangedLabel, oldLinesLabel, wrap, lineOffset, lineBreak, savedDiff }
  // Stable across renders so reconfiguring the gutter does not depend on a
  // callback identity that changes every time the pane re-renders.
  const pick = useRef((line: number) => { latest.current.onBlameClick?.(line) }).current

  useEffect(() => {
    const parent = host.current
    if (parent === null) return
    let heldBasis: string | null = null
    let heldLines: readonly string[] = []
    merger.current = inlineMerge({
      original: () => latest.current.original,
      savedDiff: () => latest.current.savedDiff,
      label: count => latest.current.unchangedLabel?.(count) ?? String(count),
    })
    const deletions = virtualDeletions((element, text, startLine, at, basis, numbers) => {
        const source = { ...latest.current.reference?.source, blob: undefined, unsaved: false }
        if (heldBasis !== basis) { heldBasis = basis; heldLines = basis.split('\n') }
        const lines = heldLines
        const offset = startLine - 1
        const selectBlock = (): void => {
          const current = view.current
          if (current) latest.current.onCursorLine?.(current.state.doc.lineAt(current.posAtDOM(element)).number)
        }
        const deletedPaint = ViewPlugin.fromClass(class {
          decorations = Decoration.none
          constructor(readonly editor: EditorView) { this.paint() }
          update(update: ViewUpdate): void {
            if (update.viewportChanged || update.transactions.some(tr => tr.effects.some(effect => effect.is(repaintDeletion)))) this.paint()
          }
          destroy(): void { removedViews.current.delete(this.editor) }
          paint(): void {
            const marks: Range<Decoration>[] = []
            for (const { from, to } of visibleLineRanges(this.editor.state.doc, this.editor.visibleRanges)) {
              const runs = latest.current.paintDeleted?.(lines, from + offset, to + offset)
              for (let i = from; i < to; i++) {
                const line = this.editor.state.doc.line(i + 1)
                for (const range of lineTokenRanges(line.text, line.from, runs?.[i + offset])) {
                  marks.push(Decoration.mark({ attributes: { style: styleFor(range.color, range.italic) } }).range(range.from, range.to))
                }
              }
            }
            this.decorations = Decoration.set(marks, true)
          }
        }, { decorations: plugin => plugin.decorations })
        const oldDoc = Text.of(text.split('\n'))
        element.title = latest.current.oldLinesLabel?.(startLine, offset + oldDoc.lines) ?? `${startLine}–${offset + oldDoc.lines}`
        const child = new EditorView({ parent: element, state: EditorState.create({ doc: oldDoc, extensions: [
          EditorState.readOnly.of(true), EditorView.editable.of(false), paneTheme, drawSelection(), persistentSelection,
          quietCarriageReturns, deletedPaint,
          wrapCompartment.of(latest.current.wrap === true ? EditorView.lineWrapping : []),
          EditorView.contentAttributes.of({ 'aria-label': `${ariaLabel}: ${element.title}` }),
          EditorView.domEventObservers({
            mousedown: selectBlock,
            scroll: (event, editor) => { if (event.target === editor.scrollDOM) numbers.measure() },
          }),
          EditorView.updateListener.of(update => {
            if (update.geometryChanged) {
              const height = `${Math.max(ROW_HEIGHT, Math.min(REMOVED_ROWS * ROW_HEIGHT, update.view.contentHeight))}px`
              if (element.style.height !== height) { element.style.height = height; view.current?.requestMeasure() }
              numbers.measure()
            }
            if (!update.selectionSet) return
            selectBlock()
            selectionOwner.current = 'old'
            const { from, to } = update.state.selection.main
            const doc = update.state.doc
            removedSelection.current = () => editorExcerpt(doc, from, to, { ...source, side: 'old' }, offset)
            setHasSelection(!update.state.selection.main.empty)
          }),
        ] }) })
        element.style.height = `${Math.min(REMOVED_ROWS, child.state.doc.lines) * ROW_HEIGHT}px`
        removedViews.current.set(child, offset)
        removedSources.current.set(child, { ...source, side: 'old' })
        return child
      })
    merger.current.extension = [merger.current.extension, deletions]
    plainNumbers.current = lineNumbers({ formatNumber: number => {
      const row = latest.current.reference?.source.diffLines?.[number - 1]
      return String(row ? row.new || row.old : number + lineOffset)
    }, domEventHandlers: { mousedown: selectEditorLine } })
    const extensions: Extension[] = [
      inlineCompartment.of([inlineFacet.of(inlineDiff), inlineDiff ? merger.current.extension : plainNumbers.current]),
      history(),
      drawSelection(), persistentSelection,
      search({ top: true }),
      panels({ topContainer: panelHost?.current ?? undefined }),
      panelHostFacet.of(panelHost?.current ?? null),
      searchCount,
      quietCarriageReturns,
      highlightActiveLine(),
      paintCompartment.of(paintFacet.of(paint)),
      wrapCompartment.of(wrap === true ? EditorView.lineWrapping : []),
      painter,
      blameField,
      blameCompartment.of([]),
      editableCompartment.of(EditorState.readOnly.of(!editable)),
      originalText.init(() => original),
      tinter,
      paneTheme,
      keymap.of([
        { key: 'Mod-s', preventDefault: true, run: () => { latest.current.onSave(); return true } },
        { scope: 'editor search-panel', any: toggleFindOption },
        ...searchKeymap,
        ...historyKeymap,
        indentWithTab,
        ...defaultKeymap,
      ]),
      EditorView.updateListener.of(update => {
        if (update.transactions.some(tr => tr.docChanged && !tr.annotation(externalText))) {
          latest.current.onChange(update.state.doc.toString())
        }
        if (update.selectionSet || update.docChanged) {
          selectionOwner.current = 'new'
          setHasSelection(!update.state.selection.main.empty)
          if (update.selectionSet) latest.current.onCursorLine?.(update.state.doc.lineAt(update.state.selection.main.head).number)
        }
      }),
      EditorState.allowMultipleSelections.of(true),
      EditorView.contentAttributes.of({ 'aria-label': ariaLabel }),
    ]
    const created = new EditorView({ state: EditorState.create({ doc: Text.of(value.split('\n')), extensions }), parent })
    view.current = created
    // Arming dropped the caret into the buffer for the textarea too: the click
    // that armed the editor said "I want to type here".
    if (autoFocus) created.focus()
    if (controller) controller.current = { reveal: number => {
      const line = created.state.doc.line(Math.max(1, Math.min(number, created.state.doc.lines)))
      created.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: 'center' }) })
    }, find: () => { openSearchPanel(created); created.focus() } }
    return () => { created.destroy(); view.current = null; removedSelection.current = null; if (controller) controller.current = null }
    // Built once per armed session. `value` and `syntax` flow in through the
    // effects below; rebuilding the view on either would drop the caret, the
    // undo stack and the selection on every keystroke.
  }, [])

  useEffect(() => {
    const current = view.current
    if (!current || !initialLine) return
    const line = current.state.doc.line(Math.max(1, Math.min(initialLine, current.state.doc.lines)))
    current.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: 'center' }) })
  }, [initialLine])

  useReferenceReveal(reference?.file.path, reference?.source ?? {}, target => view.current !== null
    && revealEditorReference(view.current, target, inlineDiff, removedViews.current, lineOffset, lineBreak))

  useEffect(() => {
    const current = view.current
    if (!current || !merger.current) return
    current.dispatch({ effects: inlineCompartment.reconfigure([inlineFacet.of(inlineDiff), inlineDiff ? merger.current.extension : plainNumbers.current]) })
    if (inlineDiff) merger.current.collapse(current)
  }, [inlineDiff, foldLabel])
  useEffect(() => { view.current?.dispatch({ effects: editableCompartment.reconfigure(EditorState.readOnly.of(!editable)) }) }, [editable])

  // Blame arriving, changing, or being switched off. The gutter itself goes
  // in and out through the compartment; the field carries the lines.
  useEffect(() => {
    const current = view.current
    if (current === null) return
    const lines = blame ?? null
    current.dispatch({
      effects: [
        blameCompartment.reconfigure(lines === null ? [] : blameGutter(notCommitted ?? '', pick)),
        setBlame.of(lines),
      ],
    })
  }, [blame, notCommitted])

  // The other side, when a refresh brings a new one in.
  useEffect(() => {
    const current = view.current
    if (current === null) return
    if (current.state.field(originalText, false) === original) return
    removedSelection.current = null
    current.dispatch({ effects: setOriginal.of(original) })
  }, [original])

  // The indent unit can change when the pane moves to another file.
  useEffect(() => {
    const current = view.current
    if (current === null) return
    current.dispatch({ effects: StateEffect.appendConfig.of(indentUnit.of(indent)) })
  }, [indent])

  // The pane's buffer, written in only when it really differs — a save's round
  // trip hands back the same text, and rewriting it would move the caret.
  useEffect(() => {
    const current = view.current
    if (current === null) return
    const held = current.state.doc.toString()
    if (held === value) return
    current.dispatch({
      changes: { from: 0, to: held.length, insert: Text.of(value.split('\n')) },
      annotations: [externalText.of(true), Transaction.addToHistory.of(false)],
    })
  }, [value])

  // A new painter — another file, another theme, a grammar that finished
  // loading. The plugin repaints itself from the viewport; all this has to do
  // is put the new function where it reads it from.
  useEffect(() => {
    const current = view.current
    if (current === null) return
    current.dispatch({ effects: paintCompartment.reconfigure(paintFacet.of(paint)) })
  }, [paint])
  useEffect(() => { for (const child of removedViews.current.keys()) child.dispatch({ effects: repaintDeletion.of(undefined) }) }, [paintDeleted])

  // Wrap in or out. Through the compartment rather than a rebuild: the reader
  // toggles this to look at the line they are already on, and a rebuilt view
  // would drop the caret and the undo stack to show it to them.
  useEffect(() => {
    const current = view.current
    if (current === null) return
    current.dispatch({ effects: wrapCompartment.reconfigure(wrap === true ? EditorView.lineWrapping : []) })
    for (const child of removedViews.current.keys()) child.dispatch({ effects: wrapCompartment.reconfigure(wrap === true ? EditorView.lineWrapping : []) })
  }, [wrap])

  const capture = useCallback((): CodeExcerpt | null => {
    // Native selectionchange can trail the Add/context-menu gesture. Read the
    // actual owning pane before consulting the last CodeMirror notification.
    const native = window.getSelection()
    for (const [child, offset] of removedViews.current) {
      const excerpt = domEditorExcerpt(child, native, removedSources.current.get(child)!, offset)
      if (excerpt !== undefined) {
        if (excerpt) { selectionOwner.current = 'old'; removedSelection.current = () => excerpt }
        return excerpt
      }
    }
    const current = view.current
    if (current) {
      const excerpt = domEditorExcerpt(current, native, latest.current.reference?.source ?? {}, latest.current.lineOffset, latest.current.lineBreak)
      if (excerpt !== undefined) return excerpt
    }
    if (selectionOwner.current === 'old') return removedSelection.current?.() ?? null
    const state = view.current?.state
    if (!state || state.selection.main.empty) return null
    const { from, to } = state.selection.main
    return editorSelectionExcerpt(state, from, to, latest.current.reference?.source, latest.current.lineOffset, latest.current.lineBreak)
  }, [])
  const referencePath = reference?.file.path
  useEffect(() => {
    if (!onSelectionChange || !referencePath) return
    onSelectionChange({ path: referencePath, available: hasSelection, capture })
    return () => onSelectionChange(null)
  }, [onSelectionChange, referencePath, hasSelection, capture])
  return <div className={css.codeQuoteHost} data-wrap={wrap === true ? '' : undefined} onContextMenu={event => { if (reference) excerptMenu(reference.file, capture(), event) }}
    onKeyDown={event => { if (reference && (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')) excerptMenu(reference.file, capture(), event) }}>
    {reference && hasSelection && !onSelectionChange ? <div className={css.codeQuoteBar}>
      <AddExcerptButton file={reference.file} kind="selection" capture={capture} />
    </div> : null}
    <div ref={host} className={css.cmHost} data-inline={inlineDiff ? '' : undefined} data-wrap={wrap ? '' : undefined} data-editable={editable ? '' : undefined} />
  </div>
}
