import { BLAME_BATCH_LINES, type BlameRange, type LocatedBlameLine, type RevisionBlameRequest } from '../blame.ts'
import type { ReferenceRange } from '../reference-contract.ts'
import type { Row } from './diff-model.ts'

export type FetchRevisionBlame = (
  worktreePath: string | undefined, request: RevisionBlameRequest, signal: AbortSignal,
) => Promise<readonly LocatedBlameLine[] | 'host-outdated' | null>

export interface CompareBlameSource extends ReferenceRange {
  readonly worktreePath: string | undefined
  readonly path: string
  readonly oldPath: string
  readonly fetch: FetchRevisionBlame
}

export const COMPARE_BLAME_SIDES = ['base', 'head'] as const
export type CompareBlameSide = (typeof COMPARE_BLAME_SIDES)[number]

export function blameSide(row: Row): CompareBlameSide {
  return row.kind === 'del' ? 'base' : 'head'
}

export function blameLineNumber(row: Row): number {
  return row.kind === 'del' ? row.oldL : row.newL
}

/** The window can span disjoint hunks. Ask Git for only the displayed lines. */
export function compareBlameRanges(rows: readonly Row[], side: CompareBlameSide): BlameRange[][] {
  const batches: BlameRange[][] = []
  let ranges: BlameRange[] = []
  let count = 0
  for (const row of rows) {
    const line = blameLineNumber(row)
    if (line <= 0 || blameSide(row) !== side) continue
    const previous = ranges.at(-1)
    if (previous && previous[1] + 1 === line) ranges[ranges.length - 1] = [previous[0], line]
    else ranges.push([line, line])
    count += 1
    if (count === BLAME_BATCH_LINES) {
      batches.push(ranges)
      ranges = []
      count = 0
    }
  }
  if (ranges.length > 0) batches.push(ranges)
  return batches
}
