import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { SIDE_BYTE_CAP } from '../src/side-guard.ts'
import type { SubmoduleRequest } from '../src/submodule-contract.ts'
import { createTestHost } from './helpers/git-workbench-host.ts'

describe('submoduleChanges with two siblings and a nested module', () => {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' }
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8' }).trim()
  let root: string, parent: string, child: string
  let base: string, target: string, seedBase: string, deepTarget: string
  let service: ReturnType<typeof createTestHost>
  const read = (request: Partial<SubmoduleRequest> = {}) =>
    service.host.submoduleChanges(parent, { path: 'lib[1]', base, target: null, ...request }, service.signal)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'gw-inner-'))
    env.GIT_CONFIG_GLOBAL = join(root, 'config')
    await writeFile(env.GIT_CONFIG_GLOBAL, '[user]\nname = probe\nemail = probe@example.invalid\n[core]\nautocrlf = false\n')
    const seed = join(root, 'seed')
    parent = join(root, 'parent')
    child = join(parent, 'lib[1]')
    for (const dir of [seed, parent]) {
      await mkdir(dir)
      git(dir, 'init', '-q', '-b', 'main')
    }
    await mkdir(join(seed, 'src'))
    await writeFile(join(seed, '.gitignore'), 'ignored.txt\n')
    for (const name of ['tracked', 'gone', 'src/a[1]', 'src/a1', 'binary', 'large-tracked']) {
      await writeFile(join(seed, name), 'original\n')
    }
    git(seed, 'add', '.')
    git(seed, 'commit', '-qm', 'seed')
    seedBase = git(seed, 'rev-parse', 'HEAD')

    const add = (cwd: string, name: string) =>
      git(cwd, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', seed, name)
    add(parent, 'lib[1]')
    add(parent, 'lib1')
    add(child, 'vendor/deep')
    const deep = join(child, 'vendor/deep')
    git(child, 'commit', '-qm', 'link nested module')
    base = git(child, 'rev-parse', 'HEAD')
    git(parent, 'add', '.')
    git(parent, 'commit', '-qm', 'link siblings')

    await writeFile(join(deep, 'tracked'), 'nested committed\n')
    git(deep, 'commit', '-qam', 'nested change')
    deepTarget = git(deep, 'rev-parse', 'HEAD')
    await writeFile(join(child, 'tracked'), 'committed\n')
    await unlink(join(child, 'gone'))
    git(child, 'commit', '-qam', 'move nested link and edit files')
    target = git(child, 'rev-parse', 'HEAD')
    git(parent, 'add', '.')

    await writeFile(join(child, 'staged'), 'added to index\n')
    git(child, 'add', 'staged')
    await writeFile(join(child, 'tracked'), 'committed\ndirty\n')
    await writeFile(join(child, 'src/a[1]'), 'selected\n')
    await writeFile(join(child, 'src/a1'), 'other\n')
    await writeFile(join(child, 'new file'), 'untracked\n')
    await writeFile(join(child, 'binary'), '\0binary')
    await writeFile(join(child, 'binary-new'), '\0binary')
    await writeFile(join(child, 'large'), 'x'.repeat(SIDE_BYTE_CAP + 1))
    await writeFile(join(child, 'large-tracked'), 'x'.repeat(SIDE_BYTE_CAP + 1))
    await writeFile(join(child, 'ignored.txt'), 'hidden\n')
    await writeFile(join(deep, 'tracked'), 'nested dirty\n')
    await writeFile(join(parent, 'lib1/tracked'), 'sibling dirty\n')
    git(child, 'config', 'diff.submodule', 'diff')
    git(child, 'config', 'submodule.vendor/deep.ignore', 'all')
    await mkdir(join(parent, 'empty'))
    await symlink(seed, join(parent, 'outside'), 'junction')
    service = createTestHost(root, env)
  }, 60_000)

  afterAll(async () => {
    service?.dispose()
    await rm(root, { recursive: true, force: true })
  })

  it('lists committed, staged, dirty and untracked changes without leaking ignored paths', async () => {
    const result = await read()
    expect(result.kind).toBe('files')
    if (result.kind !== 'files') return
    expect(Object.fromEntries(result.files.map(f => [f.path, f.status]))).toEqual({
      tracked: 'M', gone: 'D', staged: 'A', 'src/a[1]': 'M', 'src/a1': 'M', binary: 'M',
      'new file': '?', 'binary-new': '?', large: '?', 'large-tracked': 'M', 'vendor/deep': 'M',
    })
    expect(result.files.find(f => f.path === 'vendor/deep')?.submodule).toEqual({
      path: 'lib[1]/vendor/deep', base: seedBase, target: null,
    })
  })

  it.each([
    ['tracked', '-original\n+committed\n+dirty'],
    ['gone', '-original'],
    ['staged', '+added to index'],
    ['new file', '+untracked'],
    ['src/a[1]', '+selected'],
  ])('opens only the requested file and its changed lines in %s', async (file, lines) => {
    const result = await read({ file })
    expect(result).toEqual({ kind: 'diff', diff: expect.stringContaining(lines) })
    if (result.kind === 'diff') expect(result.diff.match(/^diff --git /gm)).toHaveLength(1)
  })

  it('keeps the second sibling and nested worktree independent', async () => {
    expect(await read({ path: 'lib1', base: seedBase, file: 'tracked' }))
      .toEqual({ kind: 'diff', diff: expect.stringContaining('+sibling dirty') })
    expect(await read({ path: 'lib[1]/vendor/deep', base: seedBase, file: 'tracked' }))
      .toEqual({ kind: 'diff', diff: expect.stringContaining('+nested dirty') })
  })

  it('compares pinned commits without current edits and propagates nested object IDs', async () => {
    expect(await read({ target })).toEqual({ kind: 'files', files: [
      { path: 'gone', status: 'D' },
      { path: 'tracked', status: 'M' },
      { path: 'vendor/deep', status: 'M', submodule: { path: 'lib[1]/vendor/deep', base: seedBase, target: deepTarget } },
    ] })
    const result = await read({ target, file: 'tracked' })
    expect(result).toEqual({ kind: 'diff', diff: expect.stringContaining('+committed') })
    if (result.kind === 'diff') expect(result.diff).not.toContain('+dirty')
  })

  it('compares added and removed modules against an empty tree', async () => {
    expect(await read({ base: '', target: base, file: 'tracked' }))
      .toEqual({ kind: 'diff', diff: expect.stringContaining('+original') })
    expect(await read({ base, target: '', file: 'tracked' }))
      .toEqual({ kind: 'diff', diff: expect.stringContaining('-original') })
  })

  it.each([
    ['binary', 'binary'], ['binary-new', 'binary'], ['large', 'tooLarge'], ['large-tracked', 'tooLarge'],
  ])('declines %s without returning a patch', async (file, kind) => {
    expect(await read({ file })).toEqual({ kind })
  })

  it.each([
    { path: 'empty' }, { path: 'missing' }, { path: '../seed' }, { path: 'outside' },
    { file: '../lib1/tracked' }, { file: 'src' }, { file: 'ignored.txt' },
    { base: '--stat' }, { target: 'HEAD' }, { target: '1'.repeat(40) },
  ])('refuses missing or unsafe input %j', async request => {
    expect(await read(request)).toEqual({ kind: 'unavailable' })
  })

  it('never follows an untracked link outside the module', async () => {
    // A Windows junction exercises the intermediate directory without requiring developer mode.
    const junction = process.platform === 'win32'
    await symlink(join(parent, junction ? 'lib1' : 'lib1/tracked'), join(child, 'link'), junction ? 'junction' : 'file')
    expect(await read({ file: junction ? 'link/tracked' : 'link' })).toEqual({ kind: 'unavailable' })
  })
})
