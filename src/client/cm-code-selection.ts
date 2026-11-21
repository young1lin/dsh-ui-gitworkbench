import type { EditorView } from '@codemirror/view'
import type { EditorState } from '@codemirror/state'
import { getChunks, getOriginalDoc } from '@codemirror/merge'
import { diffSelectionRanges, editorExcerpt, type CodeExcerpt, type CodeSource } from './code-excerpt.ts'

/** Deletion widgets are visible inside a selection but absent from the current document. */
export function editorSelectionExcerpt(state: EditorState, from: number, to: number, source: CodeSource = {}, offset = 0, lineBreak = '\n'): CodeExcerpt {
  const doc = state.doc
  const chunks = source.diffLines || offset ? null : getChunks(state)?.chunks
  if (!chunks?.length) return editorExcerpt(doc, from, to, source, offset, lineBreak)
  let low = 0, high = chunks.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (chunks[mid]!.fromB <= from) low = mid + 1
    else high = mid
  }
  let hasDeletion = false
  for (let i = low; i < chunks.length && chunks[i]!.fromB <= to; i++) {
    const chunk = chunks[i]!
    if (chunk.fromA < chunk.toA) { hasDeletion = true; break }
  }
  if (!hasDeletion) return editorExcerpt(doc, from, to, source, offset, lineBreak)

  const original = getOriginalDoc(state), first = doc.lineAt(from), last = doc.lineAt(to)
  const lines: string[] = [], diffLines: NonNullable<CodeExcerpt['diffLines']>[number][] = []
  let index = low, previous = chunks[index - 1]
  const shiftAfter = (chunk: typeof previous): number => chunk
    ? original.lineAt(Math.min(chunk.toA, original.length)).number - doc.lineAt(Math.min(chunk.toB, doc.length)).number
    : 0
  let shift = shiftAfter(previous)
  const append = (text: string, old: number, next: number, kind: 'context' | 'add' | 'del'): void => {
    lines.push(text)
    diffLines.push({ old, new: next, kind })
  }
  for (let number = first.number; number <= last.number; number++) {
    const line = doc.line(number)
    while (index < chunks.length && chunks[index]!.fromB <= line.from) {
      const chunk = chunks[index++]!
      if (chunk.fromA < chunk.toA) {
        const end = original.lineAt(chunk.endA).number
        for (let old = original.lineAt(chunk.fromA).number; old <= end; old++) append(original.line(old).text, old, 0, 'del')
      }
      previous = chunk
      shift = shiftAfter(previous)
    }
    const added = previous !== undefined && line.from >= previous.fromB && line.from < previous.toB
    const text = doc.sliceString(Math.max(from, line.from), Math.min(to, line.to))
    append(text + (lineBreak === '\r\n' && number < last.number ? '\r' : ''), added ? 0 : number + shift, number, added ? 'add' : 'context')
  }
  return { ...source, kind: 'selection', side: 'unified', text: lines.join('\n'),
    startLine: first.number, endLine: last.number, startColumn: from - first.from + 1, endColumn: to - last.from + 1,
    ...diffSelectionRanges(diffLines), diffLines }
}

/** Undefined belongs elsewhere; null is an invalid selection touching this pane. */
export function domEditorExcerpt(view: EditorView, selection: Selection | null, source: CodeSource, offset = 0, lineBreak = '\n'): CodeExcerpt | null | undefined {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return undefined
  const { startContainer: anchorNode, endContainer: focusNode, startOffset: anchorOffset, endOffset: focusOffset } = selection.getRangeAt(0)
  if (!view.contentDOM.contains(anchorNode) && !view.contentDOM.contains(focusNode)) return undefined
  const owns = (node: Node | null): boolean => {
    const element = node?.nodeType === 1 ? node as Element : node?.parentElement
    return element?.closest('.cm-content') === view.contentDOM
  }
  if (!owns(anchorNode) || !owns(focusNode)) return null
  const anchor = view.posAtDOM(anchorNode!, anchorOffset), focus = view.posAtDOM(focusNode!, focusOffset)
  if (anchor === focus) return null
  return editorSelectionExcerpt(view.state, Math.min(anchor, focus), Math.max(anchor, focus), source, offset, lineBreak)
}
