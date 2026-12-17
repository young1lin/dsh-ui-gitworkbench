import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { createTestHost } from './helpers/git-workbench-host.ts'

let root: string, child: string, base: string, staged: string, tip: string
let service: ReturnType<typeof createTestHost>
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '' }
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true }).trim()

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'gw-gitlink-sides-'))
  env.GIT_CONFIG_GLOBAL = join(root, 'gitconfig')
  await writeFile(env.GIT_CONFIG_GLOBAL, '[user]\nname = probe\nemail = probe@example.invalid\n[core]\nautocrlf = false\n')
  child = join(root, 'child')
  await mkdir(child)
  for (const cwd of [root, child]) git(cwd, 'init', '-q', '-b', 'main')
  const advance = async (text: string) => {
    await writeFile(join(child, 'a.txt'), text + '\n')
    git(child, 'add', 'a.txt')
    git(child, 'commit', '-qm', text)
    return git(child, 'rev-parse', 'HEAD')
  }
  base = await advance('original')
  for (const path of ['child', 'missing', 'removed', '-lib']) {
    git(root, 'update-index', '--add', '--cacheinfo', '160000,' + base + ',' + path)
  }
  git(root, 'commit', '-qm', 'record links')
  git(root, 'clone', '-q', '--', child, '-lib')
  git(join(root, '-lib'), 'checkout', '--detach', '-q')
  await writeFile(join(root, '-lib', 'new.txt'), 'only untracked\n')
  staged = await advance('in parent index')
  git(root, 'add', 'child')
  git(root, 'update-index', '--force-remove', 'removed')
  tip = await advance('at child HEAD')
  await writeFile(join(child, 'a.txt'), 'local edit\n')
  await writeFile(join(root, 'ordinary.txt'), 'Subproject commit ' + tip + '\n')
  git(root, 'add', 'ordinary.txt')
  service = createTestHost(root, env)
}, 30_000)

afterAll(async () => {
  service?.dispose()
  if (root) await rm(root, { recursive: true, force: true })
})

const read = (path: string, layer: 'staged' | 'unstaged') =>
  service.host.fileSides(root, path, layer, service.signal)

it('checks a literal index link and its local branch without reading the patch or walking up', async () => {
  const entry = (path: string) => service.host.moduleEntry(root, path, service.signal)
  expect(await entry('child')).toMatchObject({ kind: 'module', root: child.replaceAll('\\', '/'), head: tip, branch: 'main' })
  expect(await entry('-lib')).toMatchObject({ kind: 'module', head: base, branch: '', hasManifest: false })
  expect(await entry('ordinary.txt')).toEqual({ kind: 'file' })
  expect(await entry('missing')).toEqual({ kind: 'unavailable' })
  expect(await entry('../child')).toEqual({ kind: 'unavailable' })
})

it('uses the status header for the current branch and shares concurrent root discovery', async () => {
  const { host, signal } = service
  const gitCall = vi.spyOn(host as unknown as { git: (cwd: string, args: readonly string[]) => unknown }, 'git')
  try {
    const [snapshot] = await Promise.all([host.stats(child, true, signal), host.moduleFileMatches(child, 'a.txt', base, signal)])
    expect(snapshot).toMatchObject({ branch: 'main', detached: false })
    const calls = gitCall.mock.calls.map(([, args]) => args)
    expect(calls.filter(args => args.includes('--show-toplevel'))).toHaveLength(1)
    expect(calls.some(args => args.includes('--abbrev-ref'))).toBe(false)
    expect(await host.stats(join(root, '-lib'), true, signal)).toMatchObject({
      branch: git(join(root, '-lib'), 'rev-parse', '--short', 'HEAD'), detached: true,
    })
  } finally {
    gitCall.mockRestore()
  }
})

it('only revalidates exact on-disk bytes in the requested repository', async () => {
  const sha = git(child, 'hash-object', '--no-filters', 'a.txt')
  const matches = (name: string, expected = sha, dir = child) =>
    service.host.moduleFileMatches(dir, name, expected, service.signal)
  expect(await matches('a.txt')).toBe(true)
  expect(await matches('a.txt', tip)).toBe(false)
  expect(await matches('a.txt', '')).toBe(false)
  expect(await matches('missing')).toBe(false)
  expect(await matches('../child/a.txt')).toBe(false)
  expect(await matches('child', sha, root)).toBe(false)
})

it('provides the correct right side for each layer even when the child has local edits', async () => {
  const index = await read('child', 'staged')
  expect(index.diff).toContain('-Subproject commit ' + base)
  expect(index).toMatchObject({ submodule: true, targetSha: staged, targetText: 'Subproject commit ' + staged + '\n' })
  const working = await read('child', 'unstaged')
  expect(working.diff).toContain('-Subproject commit ' + staged)
  expect(working).toMatchObject({ submodule: true, targetSha: tip, targetText: 'Subproject commit ' + tip + '-dirty\n' })
})

it('keeps gitlinks read-only on an unchanged layer and on either kind of deletion', async () => {
  expect(await read('missing', 'staged')).toMatchObject({
    diff: '', submodule: true, targetSha: base, targetText: 'Subproject commit ' + base + '\n',
  })
  for (const [name, layer] of [['missing', 'unstaged'], ['removed', 'staged']] as const) {
    expect(await read(name, layer)).toMatchObject({ submodule: true, targetSha: '', targetText: '' })
  }
})

it('does not infer a gitlink from the contents of a regular file', async () => {
  for (const layer of ['staged', 'unstaged'] as const) {
    const sides = await read('ordinary.txt', layer)
    expect(sides.submodule).toBeUndefined()
    expect(sides.targetText).toBe('Subproject commit ' + tip + '\n')
  }
})

it('opens dash-leading gitlinks and reveals a child whose only change is an untracked file', async () => {
  const { host, signal } = service
  expect((await host.stats(root, true, signal)).files.map(file => file.path)).toContain('-lib')
  expect(await read('-lib', 'unstaged')).toMatchObject({ submodule: true, targetSha: base })
  expect(await host.submoduleChanges(root, { path: '-lib', base, target: null }, signal))
    .toEqual({ kind: 'files', files: [{ status: '?', path: 'new.txt' }] })
})
