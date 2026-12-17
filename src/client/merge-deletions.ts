import { getChunks, getOriginalDoc } from '@codemirror/merge'
import { EditorView, ViewPlugin, type DecorationSet, type WidgetType, type ViewUpdate } from '@codemirror/view'
import type { Extension, Text } from '@codemirror/state'
import { inlineNumbers, RemovedNumbers, REMOVED_ROWS, ROW_HEIGHT } from './inline-gutter.ts'

/** Adapt the merge library's visible deletion widgets to bounded CodeMirror views.
 *  Only public decoration/widget interfaces are used; the library still owns
 *  chunks, incremental diffing, placement, folding and unchanged-line expansion. */
export function virtualDeletions(mount: (host: HTMLElement, text: string, startLine: number, at: number, basis: string, numbers: RemovedNumbers) => EditorView): Extension {
  const wrapped = new WeakMap<WidgetType, RemovedNumbers>()
  const children = new WeakMap<HTMLElement, EditorView>()
  let heldOriginal: Text | null = null
  let heldBasis = ''
  const deletions = ViewPlugin.fromClass(class {
    constructor(readonly view: EditorView) { this.adapt() }
    update(update: ViewUpdate): void { if (update.docChanged || update.viewportChanged || update.transactions.some(tr => tr.effects.length)) this.adapt() }
    adapt(): void {
      const chunks = getChunks(this.view.state)?.chunks
      if (!chunks) return
      const original = getOriginalDoc(this.view.state)
      if (original !== heldOriginal) { heldOriginal = original; heldBasis = original.toString() }
      const source = this.view.state.facet(EditorView.decorations)
      const adapt = (from: number, _to: number, decoration: { spec: { widget?: WidgetType; block?: boolean } }): void => {
        const widget = decoration.spec.widget
        if (!widget || !decoration.spec.block || wrapped.has(widget)) return
        // Chunks are ordered by their editor position. Only visible widgets reach this callback.
        let lo = 0, hi = chunks.length
        while (lo < hi) { const mid = (lo + hi) >>> 1; if (chunks[mid]!.fromB < from) lo = mid + 1; else hi = mid }
        const chunk = chunks[lo]
        if (!chunk || chunk.fromB !== from || chunk.fromA >= chunk.toA) return
        const text = original.sliceString(chunk.fromA, chunk.endA)
        const startLine = original.lineAt(chunk.fromA).number
        const basis = heldBasis
        const numbers = new RemovedNumbers(startLine, original.lineAt(chunk.endA).number - startLine + 1)
        wrapped.set(widget, numbers)
        widget.eq = other => other === widget
        widget.toDOM = () => {
          const host = document.createElement('div')
          host.className = 'cm-gwRemoved'
          const child = mount(host, text, startLine, from, basis, numbers)
          children.set(host, child)
          numbers.bind(child)
          return host
        }
        widget.destroy = host => { numbers.bind(undefined); children.get(host)?.destroy(); children.delete(host) }
        Object.defineProperty(widget, 'estimatedHeight', { value: Math.min(REMOVED_ROWS, numbers.count) * ROW_HEIGHT })
      }
      for (const item of source) {
        if (typeof item === 'function') continue
        for (const range of this.view.visibleRanges) (item as DecorationSet).between(range.from, range.to, adapt)
      }
    }
  })
  return [deletions, inlineNumbers(wrapped)]
}
