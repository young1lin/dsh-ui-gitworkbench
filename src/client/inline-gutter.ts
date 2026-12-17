import { getChunks, getOriginalDoc } from '@codemirror/merge'
import { EditorView, GutterMarker, gutter, type BlockInfo, type WidgetType } from '@codemirror/view'

export const REMOVED_ROWS = 12
export const ROW_HEIGHT = 20

// A merge chunk may replace one old line with many new ones. Only context
// lines have both coordinates. Position deltas alone are wrong across CRLF.
function coordinates(view: EditorView, from: number): [number | null, number] {
  const { state } = view
  const current = state.doc.lineAt(from).number
  const chunks = getChunks(state)?.chunks ?? []
  let lo = 0, hi = chunks.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (chunks[mid]!.fromB <= from) lo = mid + 1
    else hi = mid
  }
  if (lo === 0) return [current, current]
  const previous = chunks[lo - 1]!
  if (from < previous.toB) return [null, current]
  const original = getOriginalDoc(state)
  const oldLine = original.lineAt(Math.min(original.length, previous.toA)).number
  return [oldLine + current - state.doc.lineAt(previous.toB).number, current]
}

function row(old: number | null, next: number | null): HTMLElement {
  const el = document.createElement('span')
  el.className = 'cm-gwRow'
  for (const value of [old, next, old === null ? '+' : next === null ? '−' : '']) {
    const col = document.createElement('span')
    col.textContent = value === null ? '' : String(value)
    el.appendChild(col)
  }
  return el
}

class LineNumbers extends GutterMarker {
  override readonly elementClass: string
  constructor(readonly old: number | null, readonly next: number) {
    super()
    this.elementClass = old === null ? 'cm-gwAddedNumber' : ''
  }
  override eq(other: LineNumbers) { return this.old === other.old && this.next === other.next }
  override toDOM() { return row(this.old, this.next) }
}

/** The deleted text is a nested, scrollable editor. Its numbers stay in
 * the parent's sticky gutter, using the child's actual wrapped line heights. */
export class RemovedNumbers extends GutterMarker {
  private node?: HTMLElement
  private editor?: EditorView
  constructor(readonly first: number, readonly count: number) { super() }

  override toDOM() {
    const node = this.node = document.createElement('div')
    node.className = 'cm-gwOldNumbers'
    for (let i = 0; i < Math.min(REMOVED_ROWS, this.count); i++) node.appendChild(row(this.first + i, null))
    this.measure()
    return node
  }

  override destroy(node: Node) { if (this.node === node) this.node = undefined }
  bind(editor: EditorView | undefined) { this.editor = editor; this.measure() }

  measure() {
    if (!this.node || !this.editor) return
    this.editor.requestMeasure({
      key: this,
      read: view => {
        const scroll = view.scrollDOM.scrollTop
        const bottom = scroll + view.scrollDOM.clientHeight
        return view.viewportLineBlocks.filter(block => block.bottom > scroll && block.top < bottom)
          .map(block => ({ line: this.first + view.state.doc.lineAt(block.from).number - 1, top: block.top - scroll }))
      },
      write: (lines, view) => {
        if (!this.node || this.editor !== view || !lines.length) return
        this.node.replaceChildren(...lines.map(({ line, top }) => {
          const element = row(line, null)
          element.style.position = 'absolute'
          element.style.top = top + 'px'
          return element
        }))
      },
    })
  }
}

export function selectEditorLine(view: EditorView, line: BlockInfo, event: Event) {
  if (!(event instanceof MouseEvent) || event.button !== 0) return false
  const text = view.state.doc.lineAt(line.from)
  view.dispatch({ selection: { anchor: text.from, head: text.to } })
  view.focus()
  return true
}

export function inlineNumbers(removed: WeakMap<WidgetType, RemovedNumbers>) {
  return gutter({
    class: 'cm-gwNumbers',
    lineMarker: (view, line) => new LineNumbers(...coordinates(view, line.from)),
    lineMarkerChange: update => getChunks(update.startState)?.chunks !== getChunks(update.state)?.chunks,
    widgetMarker: (_, widget) => removed.get(widget) ?? null,
    initialSpacer: view => new LineNumbers(getOriginalDoc(view.state).lines, view.state.doc.lines),
    updateSpacer: (spacer, update) => {
      const old = getOriginalDoc(update.state).lines, next = update.state.doc.lines
      return spacer instanceof LineNumbers && spacer.old === old && spacer.next === next ? spacer : new LineNumbers(old, next)
    },
    domEventHandlers: {
      mousedown: (view, line, event) => !line.widget && selectEditorLine(view, line, event),
    },
  })
}
