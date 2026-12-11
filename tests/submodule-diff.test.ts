/**
 * A submodule gitlink is ONE file entry, and the side pane aligns on the single
 * full-context hunk `git diff -U1000000` emits for it. A repository configured
 * `diff.submodule=diff` makes that fetch recurse into the submodule and emit one
 * hunk per inner file; `alignRows` refuses the multi-hunk shape and the throw,
 * raised in a render memo with no error boundary above it, blanks the whole app.
 * The host pins `--submodule=short` on every per-file diff so a gitlink's diff
 * stays its one `Subproject commit` hunk regardless of the reader's config.
 *
 * Two halves: the git-side fact under the failing config (a real submodule whose
 * HEAD has moved past the recorded gitlink), and a text guard that the host's
 * per-file diff sites keep the pin. `index.ts` imports its dsh peers as values,
 * so vitest reads it as TEXT — comments stripped first, the matched set asserted
 * exactly, and the guard mutation-tested, in the shape of host-rooted-paths.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { alignRows } from '../src/client/side-rows.ts'
import { SUBMODULE_SHORT_ARG } from '../src/diff-context.ts'
import { parsePatch } from '../src/patch-model.ts'

describe('a gitlink diff under diff.submodule=diff', () => {
  let root = ''
  let par = ''
  const env: Record<string, string> = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } as Record<string, string>
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env })
  const identity = (cwd: string): void => {
    git(cwd, 'config', 'user.email', 'probe@example.invalid')
    git(cwd, 'config', 'user.name', 'probe')
    git(cwd, 'config', 'core.autocrlf', 'false')
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'gw-submodule-'))
    env.GIT_CONFIG_GLOBAL = join(root, 'gitconfig')
    await writeFile(env.GIT_CONFIG_GLOBAL, '')
    const sub = join(root, 'sub')
    par = join(root, 'par')
    await mkdir(sub)
    await mkdir(par)
    for (const dir of [sub, par]) {
      git(dir, 'init', '-q', '-b', 'main')
      identity(dir)
    }
    await writeFile(join(sub, 'a.txt'), 'a1\na2\n')
    await writeFile(join(sub, 'b.txt'), 'b1\nb2\n')
    git(sub, 'add', '.')
    git(sub, 'commit', '-qm', 'init')
    git(par, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'sub')
    git(par, 'commit', '-qm', 'record gitlink')
    // submodule add CLONES the source into par/sub; the working tree the parent
    // diffs is that clone, not the source repo, and the clone carries no local
    // identity. Move ITS head past the recorded gitlink with two inner files, so
    // diff.submodule=diff recurses into a multi-hunk, multi-file patch.
    const subWt = join(par, 'sub')
    identity(subWt)
    await writeFile(join(subWt, 'a.txt'), 'a1\na2\na3\n')
    await writeFile(join(subWt, 'b.txt'), 'b1\nb2\nb3\n')
    git(subWt, 'add', '.')
    git(subWt, 'commit', '-qm', 'moved')
    git(par, 'config', 'diff.submodule', 'diff')
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('recurses to many hunks unpinned, which alignRows refuses', () => {
    const unpinned = git(par, '--no-pager', 'diff', '-U1000000', '--', 'sub')
    const patch = parsePatch(unpinned)!
    expect(patch.hunks.length).toBeGreaterThan(1)
    expect(() => alignRows(patch)).toThrow(/one hunk/)
  })

  it('stays one Subproject hunk pinned short, which alignRows aligns', () => {
    const pinned = git(par, '--no-pager', 'diff', SUBMODULE_SHORT_ARG, '-U1000000', '--', 'sub')
    const patch = parsePatch(pinned)!
    expect(patch.hunks).toHaveLength(1)
    expect(pinned).toContain('Subproject commit')
    expect(() => alignRows(patch)).not.toThrow()
    expect(alignRows(patch).length).toBeGreaterThan(0)
  })
})

/** Comments stripped before matching — prose in a comment has fooled scanners here. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

describe('the host pins the short submodule form on every per-file diff', () => {
  const source = code(readFileSync(fileURLToPath(new URL('../src/index.ts', import.meta.url)), 'utf8'))
  // The per-file diff/show arg arrays: they carry a single `'--', path` pathspec
  // (the numstat reads use `...paths` or none, hash-object is not a diff).
  const perFileDiffs = (text: string): string[] =>
    (text.match(/\[[^\[\]]*\]/g) ?? [])
      .filter(array => array.includes("'--', path]") && (array.includes("'diff'") || array.includes("'show'")))
  const pinned = (array: string): boolean => array.includes('SUBMODULE_SHORT_ARG')

  it('imports the shared pin', () => {
    expect(source).toContain("import { DIFF_CONTEXT_ARG, SUBMODULE_SHORT_ARG } from './diff-context.js'")
  })

  it('finds exactly the six per-file diff sites, all pinned', () => {
    const sites = perFileDiffs(source)
    // Vacuous-pass backstop: a regex that stops matching would hold over empty.
    expect(sites).toHaveLength(6)
    expect(sites.filter(array => !pinned(array))).toEqual([])
  })

  it('rejects a mutation that drops the pin from a site', () => {
    const sites = perFileDiffs(source)
    const mutated = sites.map((array, i) => i === 0 ? array.replace('SUBMODULE_SHORT_ARG, ', '') : array)
    expect(mutated.filter(array => !pinned(array))).toHaveLength(1)
  })
})
