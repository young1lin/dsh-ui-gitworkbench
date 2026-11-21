import { Change, diff } from '@codemirror/merge'
import type { SavedPatchDiff } from './inline-diff.ts'

/** Only the comparison ignores CRLF; documents and quote offsets stay intact. */
export function mergeDiff(a: string, b: string, saved?: SavedPatchDiff | null): readonly Change[] {
  const project = (text: string) => {
    const removed: number[] = []
    const normalized = text.replace(/\r\n/g, (_, at: number) => { removed.push(at - removed.length); return '\n' })
    return { normalized, offset: (at: number): number => {
      let lo = 0, hi = removed.length
      while (lo < hi) { const mid = (lo + hi) >>> 1; if (removed[mid]! < at) lo = mid + 1; else hi = mid }
      return at + lo
    } }
  }
  const old = project(a), next = project(b)
  if (old.normalized === next.normalized) return []
  const changes = saved && old.normalized === saved.oldText && next.normalized === saved.newText
    ? saved.changes : diff(old.normalized, next.normalized, { scanLimit: 500, timeout: 100 })
  return changes.map(change =>
    new Change(old.offset(change.fromA), old.offset(change.toA), next.offset(change.fromB), next.offset(change.toB)))
}
