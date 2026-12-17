/**
 * The file browser's row list: which rows a repository tree renders, given
 * which directories the reader has opened.
 *
 * This sits on top of {@link buildDirTree}, which the history filter's path
 * picker already uses, and adds the two things a BROWSER needs that a picker
 * did not. First, root-level files: `buildDirTree` returns the root's child
 * directories, so a file living on no directory — `package.json`, `README.md`
 * — never appears in it. A picker could leave those to its search; a browser
 * that cannot open `package.json` is not a browser. Second, a flat row list
 * with depth, because the tree renders as rows and the component should not
 * be walking a recursive structure while it also handles clicks.
 *
 * Search results are FILE rows only. The picker lists directories too, since
 * a directory is a tickable pathspec there; here a row is something to open,
 * and a directory does not open.
 *
 * Pure: no React, no DOM, no git. `tests/file-rows.test.ts` loads it directly.
 *
 * @module @young1lin/dsh-ui-gitworkbench/client/file-rows
 */

import type { DirEntry } from './dir-tree.ts'

/** One rendered row of the browser's tree. */
export interface FileRow {
  readonly kind: 'dir' | 'file'
  /** Repo-relative path — for a file row, what gets opened. */
  readonly path: string
  /** What the row shows: the last segment, or the whole path in a search. */
  readonly name: string
  readonly depth: number
  readonly open: boolean
}

/** The scroller needs a total height, but only the visible rows need objects. */
export interface FileRows {
  readonly length: number
  slice(start: number, end: number): readonly FileRow[]
}

/**
 * The files that live directly in the repository root, sorted by name.
 * @param paths - repo-relative paths, exactly as `repoTree` returned them.
 */
export function rootFiles(paths: readonly string[]): readonly string[] {
  return paths.filter(path => path.length > 0 && !path.includes('/')).sort((a, b) => a.localeCompare(b))
}

/** Find the first position matching a monotone predicate, or the list's end. */
function lowerBound(length: number, matches: (i: number) => boolean): number {
  let low = 0
  let high = length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (matches(mid)) high = mid
    else low = mid + 1
  }
  return low
}

/** Both buildDirTree and attachReads order children by localeCompare. Two
 * distinct paths can collate equally, so confirm the exact name in that run. */
function childIndex(dirs: readonly DirEntry[], name: string): number {
  const first = lowerBound(dirs.length, i => dirs[i]!.name.localeCompare(name) >= 0)
  for (let i = first; i < dirs.length && dirs[i]!.name.localeCompare(name) === 0; i++) {
    if (dirs[i]!.name === name) return i
  }
  return -1
}

/**
 * Keep consecutive siblings as a single range. An expanded child splits that
 * range to insert its contents. Even in a directory of thousands of entries
 * this only visits expanded branches, then materialises the requested slice.
 */
export function treeRows(
  tree: readonly DirEntry[],
  roots: readonly string[],
  expanded: ReadonlySet<string>,
): FileRows {
  const byParent = new Map<string, string[]>()
  for (const path of expanded) {
    const slash = path.lastIndexOf('/')
    const parent = slash === -1 ? '' : path.slice(0, slash)
    const names = byParent.get(parent) ?? []
    names.push(path.slice(slash + 1))
    byParent.set(parent, names)
  }

  const ranges: { start: number; end: number; row: (offset: number) => FileRow }[] = []
  let length = 0
  function range(count: number, row: (offset: number) => FileRow): void {
    if (!count) return
    ranges.push({ start: length, end: length + count, row })
    length += count
  }
  function walk(dirs: readonly DirEntry[], files: readonly string[], parent: string, depth: number): void {
    const open = (byParent.get(parent) ?? []).map(name => childIndex(dirs, name))
      .filter(i => i >= 0).sort((a, b) => a - b)
    const siblings = (start: number, end: number) => range(end - start, offset => {
      const { path, name } = dirs[start + offset]!
      return { kind: 'dir', path, name, depth, open: expanded.has(path) }
    })
    let start = 0
    for (const index of open) {
      siblings(start, index + 1)
      const child = dirs[index]!
      walk(child.children, child.files, child.path, depth + 1)
      start = index + 1
    }
    siblings(start, dirs.length)
    range(files.length, offset => {
      const name = files[offset]!
      return { kind: 'file', path: parent ? `${parent}/${name}` : name, name, depth, open: false }
    })
  }
  walk(tree, roots, '', 0)
  return {
    length,
    slice(start, end) {
      const out: FileRow[] = []
      let i = lowerBound(ranges.length, index => ranges[index]!.end > start)
      for (let n = start; n < Math.min(end, length); n++) {
        if (n >= ranges[i]!.end) i++
        const part = ranges[i]!
        out.push(part.row(n - part.start))
      }
      return out
    },
  }
}

/**
 * Every directory above a path, outermost first — what to expand so that
 * opening a file reveals it in the tree.
 */
export function ancestorsOf(path: string): readonly string[] {
  const parts = path.split('/')
  const out: string[] = []
  for (let i = 1; i < parts.length; i += 1) out.push(parts.slice(0, i).join('/'))
  return out
}

/** Search full paths in bounded batches, keeping only references to matching
 * paths. The caller can cancel a query between batches by dropping the scan. */
export function searchRows(paths: readonly string[], query: string) {
  const needle = query.trim().toLowerCase()
  const hits: string[] = []
  let cursor = needle ? 0 : paths.length
  return {
    scan(batch: number): FileRows | undefined {
      const end = Math.min(cursor + batch, paths.length)
      while (cursor < end) {
        const path = paths[cursor++]!
        if (path.toLowerCase().includes(needle)) hits.push(path)
      }
      if (cursor < paths.length) return undefined
      return {
        length: hits.length,
        slice: (start, end) => hits.slice(start, end)
          .map(path => ({ kind: 'file', path, name: path, depth: 0, open: false })),
      }
    },
  }
}

/** What `git ls-files --others --ignored --exclude-standard --directory`
 *  returned, split by kind: every ignored FILE (any depth, as long as no rule
 *  swallowed its whole directory) and every directory git collapsed to one
 *  line because it is ignored as a whole — the trailing slash is the only
 *  thing that tells them apart, so it is the whole test.
 *  @param entries - the listing verbatim, as `repoTree` carried it.
 */
export function splitIgnored(entries: readonly string[]): { files: readonly string[]; dirs: readonly string[] } {
  const files: string[] = []
  const dirs: string[] = []
  for (const entry of entries) {
    if (entry.length === 0) continue
    if (entry.endsWith('/')) dirs.push(entry.slice(0, -1))
    else files.push(entry)
  }
  return { files, dirs }
}

/**
 * Whether a row is gitignored territory: an ignored file itself, a directory
 * the listing collapsed, or anything living under one. Everything under a
 * collapsed directory is ignored by inheritance, which is what makes the
 * ancestor walk the whole rule.
 *
 * @param path - the row's repo-relative path.
 * @param files - ignored file paths, from {@link splitIgnored}.
 * @param dirs - collapsed directory paths, from {@link splitIgnored}.
 */
export function isIgnoredPath(
  path: string,
  files: ReadonlySet<string>,
  dirs: ReadonlySet<string>,
): boolean {
  if (files.has(path) || dirs.has(path)) return true
  for (const dir of ancestorsOf(path)) {
    if (dirs.has(dir)) return true
  }
  return false
}

/**
 * The browsable path list: everything git tracks, plus files that exist on
 * disk but not in HEAD.
 *
 * `repoTree` is `git ls-tree HEAD`, so a file created five minutes ago is not
 * in it — and a browser that cannot open the file you just wrote reads as
 * broken rather than as principled. The drawer already holds the working
 * tree's own file list, so the union costs one pass.
 *
 * @param tracked - paths from `repoTree`.
 * @param extra - paths from the working-tree status; deleted files must be
 *                filtered out by the caller, since opening one would fail.
 */
export function mergePaths(tracked: readonly string[], extra: readonly string[]): readonly string[] {
  const all = new Set(tracked)
  for (const path of extra) {
    if (path.length > 0) all.add(path)
  }
  return [...all].sort((a, b) => a.localeCompare(b))
}
