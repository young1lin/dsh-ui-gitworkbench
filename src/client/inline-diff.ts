import { Change } from '@codemirror/merge'
import type { FilePatch } from '../patch-model.ts'
import type { LineEnding } from './line-endings.ts'

export interface SavedPatchDiff {
  readonly original: string
  readonly oldText: string
  readonly newText: string
  readonly newEnding: LineEnding | null
  readonly changes: readonly Change[]
}

export function finalNewlineChange(original: string, current: string): 'finalNewlineAdded' | 'finalNewlineRemoved' | null {
  return original.endsWith('\n') === current.endsWith('\n') ? null : current.endsWith('\n') ? 'finalNewlineAdded' : 'finalNewlineRemoved'
}
/** Git already aligned the saved versions. Keep that alignment in the inline editor. */
export function savedPatchDiff(patch: FilePatch | null): SavedPatchDiff | null {
  const hunk = patch?.hunks[0]
  if (!hunk || patch.hunks.length !== 1 || hunk.oldStart > 1 || hunk.newStart > 1) return null
  const original: string[] = [], old: string[] = [], next: string[] = []
  const changes: Change[] = []
  let oldOffset = 0, newOffset = 0
  let newEnding: LineEnding | null = null
  let start: { old: number; next: number } | null = null
  const flush = (): void => {
    if (start === null) return
    changes.push(new Change(start.old, oldOffset, start.next, newOffset))
    start = null
  }
  for (let i = 0; i < hunk.lines.length; i++) {
    const line = hunk.lines[i]!
    if (line.kind === 'nonewline') continue
    if (line.kind === 'context') flush()
    else start ??= { old: oldOffset, next: newOffset }
    const raw = line.text + (hunk.lines[i + 1]?.kind === 'nonewline' ? '' : '\n')
    const text = raw.endsWith('\r\n') ? raw.slice(0, -2) + '\n' : raw
    if (line.kind !== 'add') {
      original.push(raw)
      old.push(text)
      oldOffset += text.length
    }
    if (line.kind !== 'del') {
      next.push(text)
      newOffset += text.length
      const ending = raw.endsWith('\r\n') ? 'CRLF' : raw.endsWith('\n') ? 'LF' : null
      if (ending) newEnding = newEnding === null || newEnding === ending ? ending : 'mixed'
    }
  }
  flush()
  if (old.length !== hunk.oldCount || next.length !== hunk.newCount) return null
  return { original: original.join(''), oldText: old.join(''), newText: next.join(''), newEnding, changes }
}

/** A caret follows the closest saved hunk without scanning the file on a keypress. */
export function inlineBlockAt(starts: readonly number[], line: number): number | null {
  if (starts.length === 0) return null
  let low = 0
  let high = starts.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (starts[mid]! <= line) low = mid + 1
    else high = mid
  }
  return Math.max(0, low - 1)
}
