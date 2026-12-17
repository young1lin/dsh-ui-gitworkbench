/**
 * A submodule gitlink is ONE file entry, and the side pane aligns on the single
 * full-context hunk `git diff -U1000000` emits for it. A repository configured
 * `diff.submodule=diff` makes that fetch recurse into the submodule and emit one
 * hunk per inner file; `alignRows` refuses the multi-hunk shape and the throw,
 * raised in a render memo with no error boundary above it, blanks the whole app.
 * The host pins `--submodule=short` on every per-file diff so a gitlink's diff
 * stays its one `Subproject commit` hunk regardless of the reader's config.
 *
 * Exercise two real submodules whose names collide as Git pathspecs. A separate
 * source guard checks the short form at every diff site, including range fallbacks.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { alignRows } from '../src/client/side-rows.ts'
import { revisionGitlink } from '../src/client/submodule-range.ts'
import { SUBMODULE_SHORT_ARG } from '../src/diff-context.ts'
import { parsePatch } from '../src/patch-model.ts'
import { createTestHost } from './helpers/git-workbench-host.ts'

describe('a gitlink diff under diff.submodule=diff', () => {
  let root = ''
  let par = ''
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' }
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env })
  const modules = ['lib[1]', 'lib1']
  let service: ReturnType<typeof createTestHost>

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'gw-submodule-'))
    env.GIT_CONFIG_GLOBAL = join(root, 'gitconfig')
    await writeFile(env.GIT_CONFIG_GLOBAL, '[user]\nname = probe\nemail = probe@example.invalid\n[core]\nautocrlf = false\n')
    const sub = join(root, 'sub')
    par = join(root, 'par')
    await mkdir(sub)
    await mkdir(par)
    for (const dir of [sub, par]) git(dir, 'init', '-q', '-b', 'main')
    await writeFile(join(sub, 'a.txt'), 'a1\na2\n')
    await writeFile(join(sub, 'b.txt'), 'b1\nb2\n')
    git(sub, 'add', '.')
    git(sub, 'commit', '-qm', 'init')
    for (const name of modules) git(par, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, name)
    await writeFile(join(par, 'note1.txt'), 'tracked sibling\n')
    git(par, 'add', 'note1.txt')
    git(par, 'commit', '-qm', 'record gitlink')
    // Keep both layers dirty in both modules. The last commit changes two inner files.
    for (const name of modules) git(join(par, name), 'commit', '--allow-empty', '-qm', 'staged ' + name)
    git(par, 'add', '--all')
    for (const name of modules) {
      const subWt = join(par, name)
      await writeFile(join(subWt, 'a.txt'), 'a1\na2\na3\n')
      await writeFile(join(subWt, 'b.txt'), 'b1\nb2\nb3\n')
      git(subWt, 'commit', '-qam', 'moved ' + name)
    }
    await writeFile(join(par, 'note[1].txt'), 'untracked content\n')
    git(par, 'config', 'diff.submodule', 'diff')
    git(par, 'config', 'color.ui', 'always')
    service = createTestHost(root, env)
  }, 60_000)

  afterAll(async () => {
    service?.dispose()
    await rm(root, { recursive: true, force: true })
  })

  it('recurses to many hunks unpinned, which alignRows refuses', () => {
    const unpinned = git(par, '--no-pager', 'diff', '--no-color', '-U1000000', '--', 'lib1')
    const patch = parsePatch(unpinned)!
    expect(patch.hunks.length).toBeGreaterThan(1)
    expect(() => alignRows(patch)).toThrow(/one hunk/)
  })

  it('stays one Subproject hunk pinned short, which alignRows aligns', () => {
    const pinned = git(par, '--no-pager', 'diff', '--no-color', SUBMODULE_SHORT_ARG, '-U1000000', '--', 'lib1')
    const patch = parsePatch(pinned)!
    expect(patch.hunks).toHaveLength(1)
    expect(pinned).toContain('Subproject commit')
    expect(() => alignRows(patch)).not.toThrow()
    expect(alignRows(patch).length).toBeGreaterThan(0)
  })

  it.each(['HEAD', 'staged', 'unstaged'] as const)('reads only lib[1] in the %s diff when lib1 also changed', async layer => {
    const { host, signal } = service
    const path = 'lib[1]'
    const { diff } = layer === 'HEAD'
      ? await host.fileDiff(par, path, undefined, undefined, undefined, signal)
      : await host.fileSides(par, path, layer, signal)
    expect(diff).not.toContain('\x1b[')
    const rows = alignRows(parsePatch(diff)!)
    const base = git(par, 'rev-parse', (layer === 'unstaged' ? ':' : 'HEAD:') + path)
    const target = layer === 'staged' ? git(par, 'rev-parse', ':' + path) : git(join(par, path), 'rev-parse', 'HEAD')
    expect(rows).toHaveLength(1)
    expect(rows[0].left?.text).toBe('Subproject commit ' + base.trim())
    expect(rows[0].right?.text).toBe('Subproject commit ' + target.trim())
  })

  it('can drill into a revision even if the parent forces ANSI colors', async () => {
    const { host, signal } = service
    const path = 'lib[1]'
    const commit = git(par, 'rev-parse', 'HEAD').trim()
    const { diff } = await host.fileDiff(par, path, commit, undefined, undefined, signal)
    expect(revisionGitlink(path, diff)).toEqual({ path, base: '', target: git(par, 'rev-parse', 'HEAD:' + path).trim() })
  })

  it('synthesizes the untracked note[1].txt even when note1.txt is tracked', async () => {
    const { host, signal } = service
    const { diff } = await host.fileDiff(par, 'note[1].txt', undefined, undefined, undefined, signal)
    expect(diff).toContain('+untracked content')
    const sides = await host.fileSides(par, 'note[1].txt', 'unstaged', signal)
    expect(sides.diff).toContain('+untracked content')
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
