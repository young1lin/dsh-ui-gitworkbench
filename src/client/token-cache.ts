/**
 * Tokenize once, keep it, and never tokenize a line twice.
 *
 * Highlighting is the drawer's whole remaining cost. Measured on 1,837 lines of
 * this plugin's own TypeScript, with the DOM already bounded by `row-window`:
 *
 *     one pass over the whole file                     1637ms
 *     one 60-row window (240 lead-in + 60 solo)         208ms
 *     scrolling ten windows                            3021ms
 *     a solo re-lex whose answer is already known       0.1ms
 *
 * The engine's options are not the lever — the JavaScript regex engine's
 * (eager compilation, `target: ES2024`, an internal cache) moved 300 lines
 * between 130ms and 180ms either way, and the Oniguruma engine `highlight.ts`
 * runs now is a constant factor over it (about five), not a change of shape.
 * A tenth of a millisecond per line of real code is the floor. So the fix that
 * scales is arithmetic: tokenize the lines on screen, and remember what came
 * back.
 *
 * Two caches, because the panes ask two different questions.
 *
 *   * {@link ChunkedTokens} answers "what are the runs for lines [from, to) of
 *     THIS document" with file-quality tokens — block comments, template
 *     literals, everything a line's context decides. The document is cut into
 *     fixed chunks; each chunk is tokenized once, continuing from the grammar
 *     state its predecessor ended in (Shiki's `grammarState`, which is exact),
 *     and kept. Scrolling back over a chunk costs nothing.
 *
 *   * {@link LineTokens} answers "what are the runs for this one line, lexed on
 *     its own" — the pass a DIFF reconstruction needs, because a hunk starting
 *     inside `export default {` would otherwise paint its added statements as
 *     object keys. That answer depends only on the text, so it is cached by it.
 *
 * Both are BOUNDED. A cache that grows with everything the reader has ever
 * opened is a leak with a nicer name: each holds a line budget, evicts the
 * least recently used entry when it is over, and reports its own size so a test
 * can prove the bound rather than trust it.
 *
 * Pure: no React, no DOM, no Shiki. The tokenizer arrives as a callback, which
 * is what lets `tests/token-cache.test.ts` drive every path — including
 * eviction — without a grammar.
 *
 * @module @young1lin/dsh-ui-gitworkbench/client/token-cache
 */

import type { HighlightRun } from './highlight.ts'

/**
 * Lines per cached chunk.
 *
 * The trade is between waste and repetition: a chunk is tokenized whole even
 * when the reader can see six of its lines, and a smaller chunk means more
 * calls into the engine for the same screen. At 128 lines a cold chunk of real
 * TypeScript measured ~113ms, and one screenful never spans more than two.
 */
export const CHUNK_LINES = 128

/**
 * Lines tokenized above a chunk that has no cached predecessor, to recover the
 * grammar state a cold jump cannot know.
 *
 * Landing in the middle of a file — clicking a diff, opening a file scrolled to
 * a hunk — there is no state to continue from, and a slice beginning inside a
 * block comment would paint as code. Reading a lead-in restores the state for
 * everything but a construct longer than this. Scrolling ON from there costs
 * nothing extra: the chunk left a real end state behind.
 */
export const LEAD_IN_LINES = 240

/** Chunk lines held across all documents before the oldest is dropped. */
export const CHUNK_LINE_BUDGET = 12_000

/** Lines held by the solo-lex cache before the oldest is dropped. */
export const SOLO_LINE_BUDGET = 4_000

/**
 * Tokenize `text` as a continuation of `state`.
 *
 * @param text - the lines to tokenize, joined with LF.
 * @param state - the grammar state the previous chunk ended in, or undefined to
 *                start cold.
 * @returns per-line runs and the state this text ends in, or undefined when no
 *          grammar applies — which every caller renders as plain text.
 */
export type ChunkTokenizer = (
  text: string,
  state: unknown,
) => { runs: HighlightRun[][]; state: unknown } | undefined

interface Chunk {
  readonly runs: HighlightRun[][]
  readonly state: unknown
  readonly version: string
  /** The first chunk has no incoming grammar state. An identical prefix can
   * reuse its colours across reopens without retaining the entire document. */
  readonly prefix?: readonly string[]
}

/**
 * A stable cache key for an array the caller already memoises.
 *
 * The panes hold their line arrays across renders — `leftLines`, `rightLines`,
 * the parsed rows — so their identity IS the document's identity, and asking
 * every call site to invent a key would be one more thing to get wrong. Held in
 * a WeakMap: an array nobody references any more takes its key with it.
 *
 * A caller that rebuilds an equal array on every render gets a fresh key each
 * time and therefore no caching — correct, but pointless. Memoise, or pass an
 * explicit key to the function that takes one.
 */
const minted = new WeakMap<object, string>()
let counter = 0

export function docKey(anchor: object): string {
  const known = minted.get(anchor)
  if (known !== undefined) return known
  counter += 1
  const fresh = `d${counter}`
  minted.set(anchor, fresh)
  return fresh
}

/**
 * File-quality runs for a range of a document, one chunk at a time.
 *
 * Not a singleton: the drawer holds one per (language, theme) pair, so a theme
 * change drops that palette's tokens instead of serving colours from the old
 * one.
 */
export class ChunkedTokens {
  /** `${key}\0${chunkIndex}` → chunk. Insertion order IS the LRU order:
   *  a hit re-inserts, and eviction takes from the front. */
  private readonly held = new Map<string, Chunk>()
  private lines = 0

  constructor(private readonly budget = CHUNK_LINE_BUDGET) {}

  /** Cached lines, for the test that proves the budget is really enforced. */
  size(): number {
    return this.lines
  }

  /** Drop everything — a theme change, or a caller that knows better. */
  clear(): void {
    this.held.clear()
    this.lines = 0
  }

  /** Drop one document's chunks, without touching the others. */
  forget(key: string): void {
    const prefix = `${key}\0`
    for (const [id, chunk] of [...this.held]) {
      if (id.startsWith(prefix)) {
        this.held.delete(id)
        this.lines -= chunk.runs.length
      }
    }
  }

  /**
   * Runs for `lines[from, to)`, tokenizing only what is not already held.
   *
   * @param key - stable file, grammar and theme identity.
   * @param lines - immutable document snapshot. A new array starts a new
   *                version, including when the line count stays the same.
   * @param from - first line wanted.
   * @param to - one past the last line wanted.
   * @param tokenize - the engine binding; see {@link ChunkTokenizer}.
   * @returns an array indexed by line over the whole document, filled only
   *          inside the requested range, or undefined when the tokenizer
   *          declines (no grammar loaded yet).
   */
  runs(
    key: string,
    lines: readonly string[],
    from: number,
    to: number,
    tokenize: ChunkTokenizer,
  ): (HighlightRun[] | undefined)[] | undefined {
    const first = Math.max(0, Math.trunc(from))
    const last = Math.min(lines.length, Math.trunc(to))
    if (last <= first) return undefined
    const firstChunk = Math.floor(first / CHUNK_LINES)
    const lastChunk = Math.floor((last - 1) / CHUNK_LINES)
    const out: (HighlightRun[] | undefined)[] = new Array<HighlightRun[] | undefined>(lines.length)
    for (let index = firstChunk; index <= lastChunk; index += 1) {
      const chunk = this.chunk(key, lines, index, tokenize)
      if (chunk === undefined) return undefined
      const start = index * CHUNK_LINES
      const stop = Math.min(start + CHUNK_LINES, lines.length)
      for (let line = Math.max(start, first); line < Math.min(stop, last); line += 1) {
        out[line] = chunk.runs[line - start]
      }
    }
    return out
  }

  /** One chunk, from the cache or freshly tokenized. */
  private chunk(
    key: string,
    lines: readonly string[],
    index: number,
    tokenize: ChunkTokenizer,
  ): Chunk | undefined {
    const start = index * CHUNK_LINES
    const stop = Math.min(start + CHUNK_LINES, lines.length)
    const id = `${key}\0${index}`
    const version = docKey(lines)
    const known = this.held.get(id)
    if (known !== undefined) {
      if (known.version === version ||
          (known.prefix?.length === stop && known.prefix.every((line, i) => line === lines[i]))) {
        // Re-insert: this chunk is now the most recently used one.
        this.held.delete(id)
        this.held.set(id, known.version === version ? known : { ...known, version })
        return known
      }
      this.held.delete(id)
      this.lines -= known.runs.length
    }

    // An edit above the viewport can open a comment or a multiline string.
    // Continue only from a state known to belong to this snapshot.
    const previous = this.held.get(`${key}\0${index - 1}`)
    const before = previous?.version === version ? previous : undefined
    const lead = before !== undefined ? start : Math.max(0, start - LEAD_IN_LINES)
    const got = tokenize(lines.slice(lead, stop).join('\n'), before?.state)
    if (got === undefined) return undefined
    const runs = got.runs.slice(start - lead, stop - lead)
    // A tokenizer that returns fewer lines than it was given (a trailing empty
    // line, a grammar that folded something) must not leave holes the callers
    // would index into: pad with the plain text, which is what they render for
    // an undefined run anyway.
    while (runs.length < stop - start) runs.push([{ text: lines[start + runs.length] ?? '', color: undefined }])
    const fresh: Chunk = { runs, state: got.state, version, ...(start === 0 ? { prefix: lines.slice(0, stop) } : {}) }
    this.held.set(id, fresh)
    this.lines += runs.length
    this.evict()
    return fresh
  }

  /** Drop least-recently-used chunks until inside the budget. */
  private evict(): void {
    while (this.lines > this.budget) {
      const oldest = this.held.keys().next()
      if (oldest.done === true) return
      const chunk = this.held.get(oldest.value)
      this.held.delete(oldest.value)
      this.lines -= chunk === undefined ? 0 : chunk.runs.length
    }
  }
}

/**
 * Runs for single lines lexed on their own, cached by the text itself.
 *
 * The diff panes re-lex every visible line alone, because a diff hunk is not a
 * real file and a slice of one paints as whatever it happens to start inside.
 * That answer depends on nothing but the text, so the same line — read again
 * after a scroll, seen again in another file, repeated within one — is free.
 */
export class LineTokens {
  private readonly held = new Map<string, HighlightRun[]>()

  constructor(private readonly budget = SOLO_LINE_BUDGET) {}

  /** Cached lines, for the test that proves the budget is really enforced. */
  size(): number {
    return this.held.size
  }

  clear(): void {
    this.held.clear()
  }

  /**
   * @param key - the line's text, plus whatever else decides its colours —
   *              language and theme. Two palettes must not share an answer.
   * @param lex - tokenizes the line; undefined means no grammar, and is NOT
   *              cached — the grammar may finish loading a moment later.
   */
  get(key: string, lex: () => HighlightRun[] | undefined): HighlightRun[] | undefined {
    const known = this.held.get(key)
    if (known !== undefined) {
      this.held.delete(key)
      this.held.set(key, known)
      return known
    }
    const fresh = lex()
    if (fresh === undefined) return undefined
    this.held.set(key, fresh)
    while (this.held.size > this.budget) {
      const oldest = this.held.keys().next()
      if (oldest.done === true) break
      this.held.delete(oldest.value)
    }
    return fresh
  }
}
