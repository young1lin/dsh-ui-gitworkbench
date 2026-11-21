/**
 * `git blame --line-porcelain`, parsed into one record per line.
 *
 * Porcelain is the only blame format worth parsing: the human format packs
 * author, date and code into fixed-width columns that shift with the longest
 * name in the file, and reading it back means guessing where the columns are.
 * The porcelain repeats a full header for every line — verbose on the wire,
 * unambiguous to read.
 *
 * A line nobody has committed yet gets the all-zero sha and git's own English
 * "Not Committed Yet" as its author. That flag is reported separately so the
 * drawer can say it in the reader's language rather than passing git's string
 * through untranslated.
 *
 * Pure: no node, no git, no React. `tests/blame.test.ts` loads it directly.
 *
 * @module @young1lin/dsh-ui-gitworkbench/blame
 */

/** One line's provenance. Every field is JSON-safe and always present. */
export interface BlameLine {
  /** Full commit sha; all zeros for a line not committed yet. */
  readonly hash: string
  readonly author: string
  /** Author time, unix seconds. 0 when git did not say. */
  readonly time: number
  /** The commit's subject line; '' when git did not say. */
  readonly summary: string
  /** Whether this line has no commit behind it yet. */
  readonly uncommitted: boolean
}

export interface LocatedBlameLine extends BlameLine {
  readonly line: number
}

export type BlameRange = readonly [first: number, last: number]

export interface RevisionBlameRequest {
  readonly path: string
  readonly revision: string
  readonly ranges: readonly BlameRange[]
}

export const BLAME_BATCH_LINES = 256
const FULL_HASH = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i
/** A header line: sha, line in the original, line in the final file, [count]. */
const ENTRY = /^([0-9a-f]{40}(?:[0-9a-f]{24})?) (\d+) (\d+)(?: (\d+))?$/

/** Validate the wire request before building Git's revision and range arguments. */
export function revisionBlameArgs(request: RevisionBlameRequest): string[] | null {
  if (typeof request.revision !== 'string' || !FULL_HASH.test(request.revision)
    || !Array.isArray(request.ranges) || request.ranges.length < 1 || request.ranges.length > BLAME_BATCH_LINES) return null
  const args = ['--literal-pathspecs', 'blame', '--line-porcelain']
  let count = 0
  let previous = 0
  for (const range of request.ranges) {
    if (!Array.isArray(range) || range.length !== 2) return null
    const [first, last] = range
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first <= previous || last < first) return null
    count += last - first + 1
    if (count > BLAME_BATCH_LINES) return null
    args.push('-L', `${first},${last}`)
    previous = last
  }
  return [...args, `${request.revision}^{commit}`, '--', request.path]
}

function readBlame(text: string, emit: (line: number, entry: BlameLine) => void): void {
  let line = 0
  let hash = ''
  let author = ''
  let time = 0
  let summary = ''

  for (const raw of text.split('\n')) {
    const head = ENTRY.exec(raw)
    if (head !== null) {
      hash = head[1]!
      line = Number.parseInt(head[3]!, 10)
      // Each entry restates its own fields; carrying the previous line's over
      // would attribute a line to whatever came before it in the stream.
      author = ''
      time = 0
      summary = ''
      continue
    }
    if (raw.startsWith('author ')) { author = raw.slice(7); continue }
    if (raw.startsWith('author-time ')) {
      const parsed = Number.parseInt(raw.slice(12), 10)
      time = Number.isFinite(parsed) ? parsed : 0
      continue
    }
    if (raw.startsWith('summary ')) { summary = raw.slice(8); continue }
    // The content line, which closes the entry. Its text is the file's own and
    // the drawer already has it, so only the provenance is kept.
    if (raw.startsWith('\t') && line > 0) {
      emit(line, {
        hash,
        author,
        time,
        summary,
        uncommitted: /^0+$/.test(hash),
      })
      line = 0
    }
  }

}

/** Read the reported line numbers directly, including ranges deep in a file. */
export function parseLocatedBlame(text: string): LocatedBlameLine[] {
  const out: LocatedBlameLine[] = []
  readBlame(text, (line, entry) => out.push({ line, ...entry }))
  return out
}

/** The working-tree gutter addresses blame by its zero-based array index. */
export function parseBlame(text: string): BlameLine[] {
  const byLine = new Map<number, BlameLine>()
  readBlame(text, (line, entry) => byLine.set(line, entry))
  // A loop, not Math.max(...keys): the spread walks the whole key set onto
  // the call stack, and V8 caps spread arguments around a hundred-something
  // thousand — blame porcelain for a large file blew it (RangeError) before
  // the caller's SIDE_LINE_CAP could decline the result. Parsing must
  // survive any size; declining is the caller's decision.
  let highest = 0
  for (const at of byLine.keys()) {
    if (at > highest) highest = at
  }
  const out: BlameLine[] = []
  for (let at = 1; at <= highest; at += 1) {
    out.push(byLine.get(at) ?? { hash: '', author: '', time: 0, summary: '', uncommitted: false })
  }
  return out
}
