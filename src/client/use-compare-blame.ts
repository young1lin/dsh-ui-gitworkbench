import { useEffect, useState } from 'react'
import type { LocatedBlameLine } from '../blame.ts'
import { COMPARE_BLAME_SIDES, compareBlameRanges, type CompareBlameSide, type CompareBlameSource } from './compare-blame.ts'
import type { Row } from './diff-model.ts'
import type { RowWindow } from './row-window.ts'

interface SideBlame {
  readonly lines: ReadonlyMap<number, LocatedBlameLine>
  readonly error?: 'host-outdated' | 'failed'
}

interface BlameWindow {
  readonly source: CompareBlameSource
  readonly rows: readonly Row[]
  readonly first: number
  readonly last: number
  readonly sides: readonly SideBlame[]
}

const ROW_STEP = 32

async function readBlame(source: CompareBlameSource, side: CompareBlameSide, rows: readonly Row[], signal: AbortSignal): Promise<SideBlame> {
  const lines = new Map<number, LocatedBlameLine>()
  try {
    for (const ranges of compareBlameRanges(rows, side)) {
      if (signal.aborted) break
      const result = await source.fetch(source.worktreePath, {
        revision: source[side], path: side === 'base' ? source.oldPath : source.path, ranges,
      }, signal)
      if (result === 'host-outdated') return { lines, error: result }
      if (result === null) return { lines, error: 'failed' }
      for (const entry of result) lines.set(entry.line, entry)
    }
  } catch {
    return { lines, error: 'failed' }
  }
  return { lines }
}

export function useCompareBlame(source: CompareBlameSource | undefined, rows: readonly Row[], win: RowWindow) {
  const first = Math.floor(win.start / ROW_STEP) * ROW_STEP
  const last = Math.min(rows.length, Math.ceil(win.end / ROW_STEP) * ROW_STEP)
  const [result, setResult] = useState<BlameWindow | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!source || first === last) { setResult(null); return }
    const ctrl = new AbortController()
    const timer = setTimeout(() => {
      const windowRows = rows.slice(first, last)
      void Promise.all(COMPARE_BLAME_SIDES.map(side => readBlame(source, side, windowRows, ctrl.signal))).then(sides => {
        if (!ctrl.signal.aborted) setResult({ source, rows, first, last, sides })
      })
    }, 100)
    return () => { clearTimeout(timer); ctrl.abort() }
  }, [source, rows, first, last, attempt])
  const held = result?.source === source && result?.rows === rows ? result : null
  const settled = held?.first === first && held?.last === last
  return {
    base: held?.sides[0]?.lines,
    head: held?.sides[1]?.lines,
    pending: source !== undefined && first !== last && !settled,
    outdated: settled && held.sides.some(side => side.error === 'host-outdated'),
    failed: settled && held.sides.some(side => side.error === 'failed'),
    retry: () => { setResult(null); setAttempt(value => value + 1) },
  }
}
