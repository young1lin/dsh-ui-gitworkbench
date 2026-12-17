/**
 * The single-file roll-back against real git, for the names the pathspec rules
 * exist about.
 *
 * The pathspec tests exercise the individual steps: the whole-tree porcelain
 * report goes through `planFromStatus(..., true)`, each git step runs as
 * `git --literal-pathspecs <argv>`, each delete step through
 * `removePathInside`. What it pins is the empirical claim the literal mode
 * rests on — git stages, restores and unstages a name that starts with `-` or
 * carries a glob character and touches nothing else under the flag, while its
 * read side (`diff`, `log`) does read such a name as syntax without it.
 */
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { planFromStatus } from '../src/discard-ops.ts'
import { removePathInside } from '../src/fs-remove.ts'
import { stageArgv, unstageArgv } from '../src/git-ops.ts'
import { ISOLATED_GIT_ENV } from './git-env.ts'
import { createTestHost } from './helpers/git-workbench-host.ts'

let repo: string

function runGit(argv: readonly string[]): { exitCode: number; stdout: string; stderr: string } {
  const result = spawnSync('git', [...argv], {
    cwd: repo, env: ISOLATED_GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })
  return { exitCode: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function git(...argv: string[]): string {
  const result = runGit(argv)
  if (result.exitCode !== 0) throw new Error(result.stderr)
  return result.stdout
}

/** What `discardFile` does with a path: plan from a fresh whole-tree status, then carry the steps out. */
async function carryOut(path: string): Promise<string> {
  const plan = planFromStatus(status(), path, true)
  if (plan === null) return 'nothing to discard'
  for (const step of plan.steps) {
    if (step.kind === 'git') {
      const result = runGit(['--literal-pathspecs', ...step.argv])
      if (result.exitCode !== 0) throw new Error(result.stderr)
    } else {
      await removePathInside(repo, step.path)
    }
  }
  return plan.effect
}

const status = () => git('status', '--porcelain=v1', '--untracked-files=all')
const put = (path: string, contents: string) => writeFile(join(repo, path), contents)
const get = (path: string) => readFile(join(repo, path), 'utf8')

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'gw-discard-'))
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Fixture Author')
  git('config', 'user.email', 'fixture@example.invalid')
  git('config', 'core.autocrlf', 'false')
})

afterEach(async () => {
  await rm(repo, { recursive: true, force: true })
})

it('rechecks the requested restore and refuses to delete a file that is now untracked', async () => {
  const { host, signal, dispose } = createTestHost(repo, ISOLATED_GIT_ENV)
  try {
    await put('file.txt', 'committed\n')
    git('add', '--', 'file.txt')
    git('commit', '-qm', 'initial')
    await put('file.txt', 'local edit\n')
    expect((await host.discardFile(repo, 'file.txt', 'restore', signal)).ok).toBe(true)
    expect(await get('file.txt')).toBe('committed\n')

    git('rm', '--cached', '--', 'file.txt')
    git('commit', '-qm', 'stop tracking file')
    await put('file.txt', 'untracked work\n')
    expect((await host.discardFile(repo, 'file.txt', 'restore', signal)).ok).toBe(false)
    expect(await get('file.txt')).toBe('untracked work\n')
  } finally {
    dispose()
  }
})

describe('single-file roll-back of dash-leading names', () => {
  it('restores a modified tracked -diff.txt and leaves its neighbour alone', async () => {
    await put('-diff.txt', 'committed\n')
    await put('keep.txt', 'committed\n')
    git('add', '--', '.')
    git('commit', '-qm', 'initial')
    await put('-diff.txt', 'edited\n')
    await put('keep.txt', 'edited\n')
    expect(status()).toBe(' M -diff.txt\n M keep.txt\n')

    expect(await carryOut('-diff.txt')).toBe('restore')
    expect(await get('-diff.txt')).toBe('committed\n')
    expect(await get('keep.txt')).toBe('edited\n')
  })

  it('deletes an untracked -da.ts and an added-but-uncommitted -staged.ts', async () => {
    await put('base.txt', 'x\n')
    git('add', '--', '.')
    git('commit', '-qm', 'initial')
    await put('-da.ts', 'export {}\n')
    await put('-staged.ts', 'export {}\n')
    expect(runGit(stageArgv(['-staged.ts'])).exitCode).toBe(0)
    expect(status()).toBe('A  -staged.ts\n?? -da.ts\n')

    expect(await carryOut('-da.ts')).toBe('delete')
    expect(await carryOut('-staged.ts')).toBe('delete')
    expect(status()).toBe('')
  })

  it('recovers a deleted -diff.txt and reverses a rename onto a dash-leading name', async () => {
    await put('-diff.txt', 'committed\n')
    await put('old.txt', 'renamed\n')
    git('add', '--', '.')
    git('commit', '-qm', 'initial')
    await rm(join(repo, '-diff.txt'))
    git('mv', '--', 'old.txt', '-renamed.txt')

    expect(await carryOut('-diff.txt')).toBe('recover')
    expect(await get('-diff.txt')).toBe('committed\n')
    expect(await carryOut('-renamed.txt')).toBe('unrename')
    expect(await get('old.txt')).toBe('renamed\n')
    expect(status()).toBe('')
  })

  it('stages and unstages -da.ts through the argv builders', async () => {
    await put('base.txt', 'x\n')
    git('add', '--', '.')
    git('commit', '-qm', 'initial')
    await put('-da.ts', 'export {}\n')

    expect(runGit(stageArgv(['-da.ts'])).exitCode).toBe(0)
    expect(status()).toBe('A  -da.ts\n')
    expect(runGit(unstageArgv(['-da.ts'])).exitCode).toBe(0)
    expect(status()).toBe('?? -da.ts\n')
  })

  it('refuses traversal and blanks before anything is spawned', async () => {
    await put('base.txt', 'x\n')
    git('add', '--', '.')
    git('commit', '-qm', 'initial')
    for (const path of ['../outside.txt', 'a/../../x', '/etc/passwd', 'C:/Windows/win.ini', 'a\0b', '']) {
      expect(() => planFromStatus(status(), path, true), path).toThrow(/unsafe path/)
      expect(() => stageArgv([path]), path).toThrow(/unsafe path/)
      expect(() => unstageArgv([path]), path).toThrow(/unsafe path/)
    }
  })
})

describe('literal pathspecs are the other half of the rule', () => {
  async function globPair(): Promise<void> {
    await put('[x].txt', 'committed\n')
    await put('x.txt', 'committed\n')
    git('add', '--', '.')
    git('commit', '-qm', 'initial')
    await put('[x].txt', 'edited\n')
    await put('x.txt', 'edited\n')
  }

  it('[x].txt rolls back as a name and x.txt stays edited', async () => {
    await globPair()
    expect(await carryOut('[x].txt')).toBe('restore')
    expect(await get('[x].txt')).toBe('committed\n')
    expect(await get('x.txt')).toBe('edited\n')
  })

  it('without the flag git reads [x].txt as a pattern and names the neighbour too', async () => {
    // git matches a pathspec literally OR as a wildcard, and its read side
    // applies both: `diff` and `log` given `[x].txt` report `x.txt` as well.
    // That is the collateral `--literal-pathspecs` exists for — pinned here
    // so the flag is never dropped as "unnecessary" for a name with no dash.
    // The write side is not pinned: restore, add and commit -- <path> matched
    // only the literal name on every git this was tried on (2.34 Linux, 2.45
    // Windows), and the flag is what turns that into a documented guarantee.
    await globPair()
    expect(runGit(['diff', '--name-only', '--', '[x].txt']).stdout).toBe('[x].txt\nx.txt\n')
    expect(runGit(['--literal-pathspecs', 'diff', '--name-only', '--', '[x].txt']).stdout).toBe('[x].txt\n')

    await put('[x].txt', 'committed\n')
    await put('x.txt', 'committed\n')
    await put('x.txt', 'v2\n')
    git('commit', '-qam', 'touch x.txt only')
    expect(runGit(['log', '--format=%s', '--', '[x].txt']).stdout).toBe('touch x.txt only\ninitial\n')
    expect(runGit(['--literal-pathspecs', 'log', '--format=%s', '--', '[x].txt']).stdout).toBe('initial\n')
  })
})
