import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { previewFolderDiscard, runFolderDiscard } from '../src/discard-folder.ts'
import { ISOLATED_GIT_ENV } from './git-env.ts'

let repo: string
const signal = new AbortController().signal

function runGit(argv: readonly string[], indexFile?: string) {
  const result = spawnSync('git', [...argv], {
    cwd: repo, env: { ...ISOLATED_GIT_ENV, ...indexFile === undefined ? {} : { GIT_INDEX_FILE: indexFile } },
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })
  return { exitCode: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

const folderGit = async (argv: readonly string[], indexFile?: string) => runGit(argv, indexFile)

function git(...argv: string[]): string {
  const result = runGit(argv)
  if (result.exitCode !== 0) throw new Error(result.stderr)
  return result.stdout
}

async function put(path: string, contents: string): Promise<void> {
  const target = join(repo, path)
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, contents)
}

const get = (path: string) => readFile(join(repo, path), 'utf8')
const preview = (folder = 'example') => previewFolderDiscard(repo, folder, folderGit, signal)
const apply = (token: string, folder = 'example') => runFolderDiscard(repo, folder, token, folderGit, signal)

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'gw-folder-rollback-'))
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Fixture Author')
  git('config', 'user.email', 'fixture@example.invalid')
  git('config', 'core.autocrlf', 'false')
})

afterEach(async () => {
  await rm(repo, { recursive: true, force: true })
})

describe('folder rollback', () => {
  it('rolls back tracked changes, additions, and renames while preserving other files', async () => {
    await put('.gitignore', '*.ignore\n')
    await put('example/[x].txt', 'original\n')
    await put('example/x.txt', 'untouched\n')
    await put('example/nested/removed.txt', 'recover me\n')
    await put('example-sibling/source.txt', 'renamed contents\n')
    git('add', '--', '.')
    git('commit', '-qm', 'initial')
    await put('example/[x].txt', 'staged\n')
    git('--literal-pathspecs', 'add', '--', 'example/[x].txt')
    await put('example/[x].txt', 'unstaged\n')
    await unlink(join(repo, 'example/nested/removed.txt'))
    await put('example/nested/新文件.txt', 'local\n')
    await put('example/staged.txt', 'staged addition\n')
    git('add', '--', 'example/staged.txt')
    git('mv', '--', 'example-sibling/source.txt', 'example/moved.txt')
    await put('example/kept.ignore', 'ignored\n')
    await put('example-sibling/kept.txt', 'unrelated\n')

    const plan = await preview()
    expect(plan.files).toEqual([
      { path: 'example/[x].txt', effect: 'restore' },
      { path: 'example/moved.txt', effect: 'unrename', previousPath: 'example-sibling/source.txt' },
      { path: 'example/nested/removed.txt', effect: 'recover' },
      { path: 'example/nested/新文件.txt', effect: 'delete' },
      { path: 'example/staged.txt', effect: 'delete' },
    ])
    await apply(plan.token)
    expect(await get('example/[x].txt')).toBe('original\n')
    expect(await get('example/x.txt')).toBe('untouched\n')
    expect(await get('example/nested/removed.txt')).toBe('recover me\n')
    expect(await get('example-sibling/source.txt')).toBe('renamed contents\n')
    expect(await get('example-sibling/kept.txt')).toBe('unrelated\n')
    expect(await get('example/kept.ignore')).toBe('ignored\n')
    for (const path of ['example/nested/新文件.txt', 'example/staged.txt', 'example/moved.txt']) {
      await expect(get(path)).rejects.toMatchObject({ code: 'ENOENT' })
    }
    expect(git('diff', '--cached', '--name-only')).toBe('')
    expect((await preview()).files).toEqual([])
  })

  it('requires another preview after an edit or the appearance of another file', async () => {
    await put('example/first.txt', 'previewed\n')
    const first = await preview()
    await put('example/first.txt', 'edited after preview\n')
    await expect(apply(first.token)).rejects.toThrow('no longer match')
    const second = await preview()
    await put('example/second.txt', 'added after preview\n')
    await expect(apply(second.token)).rejects.toThrow('no longer match')
    expect(await get('example/first.txt')).toBe('edited after preview\n')
    expect(await get('example/second.txt')).toBe('added after preview\n')
  })

  it('blocks concurrent Git writers and preserves staged entries outside the folder', async () => {
    await put('example/a.txt', 'original\n')
    git('add', '--', 'example/a.txt')
    git('commit', '-qm', 'initial')
    await put('example/a.txt', 'local\n')
    await put('example/b.txt', 'staged addition\n')
    await put('outside.txt', 'keep staged\n')
    git('add', '--', 'example/b.txt', 'outside.txt')
    await put('outside.txt', 'different unstaged content\n')
    const plan = await preview()
    let interrupted = false
    await runFolderDiscard(repo, 'example', plan.token, async (argv, indexFile) => {
      const result = runGit(argv, indexFile)
      if (argv.includes('restore') && !interrupted) {
        interrupted = true
        for (const args of [['add', '--', 'outside.txt'], ['commit', '-qm', 'parallel commit']]) {
          const writer = runGit(args)
          expect(writer.exitCode).not.toBe(0)
          expect(writer.stderr).toContain('index.lock')
        }
      }
      return result
    }, signal)
    expect(interrupted).toBe(true)
    expect(await get('example/a.txt')).toBe('original\n')
    await expect(get('example/b.txt')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(git('show', ':outside.txt')).toBe('keep staged\n')
    git('add', '--', 'outside.txt')
    expect(git('show', ':outside.txt')).toBe('different unstaged content\n')
  })

  it('leaves later files alone when a reference-only operation moves HEAD', async () => {
    await put('example/a.txt', 'original\n')
    git('add', '--', 'example/a.txt')
    git('commit', '-qm', 'initial')
    await put('example/a.txt', 'modified\n')
    await put('example/b.txt', 'staged addition\n')
    git('add', '--', 'example/b.txt')
    const newHead = git('commit-tree', git('write-tree').trim(), '-p', 'HEAD', '-m', 'new head').trim()
    const plan = await preview()
    await expect(runFolderDiscard(repo, 'example', plan.token, async (argv, indexFile) => {
      const result = runGit(argv, indexFile)
      if (argv.includes('restore')) git('update-ref', 'HEAD', newHead)
      return result
    }, signal)).rejects.toThrow('previewed HEAD')
    expect(await get('example/b.txt')).toBe('staged addition\n')
    expect(git('status', '--porcelain')).toBe('')
  })

  it('keeps the completed files consistent when a later file changes on disk', async () => {
    await put('example/a.txt', 'original\n')
    await put('example/b.txt', 'original\n')
    git('add', '--', 'example')
    git('commit', '-qm', 'initial')
    await put('example/a.txt', 'staged change\n')
    git('add', '--', 'example/a.txt')
    await put('example/b.txt', 'previewed change\n')
    const plan = await preview()
    await expect(runFolderDiscard(repo, 'example', plan.token, async (argv, indexFile) => {
      const result = runGit(argv, indexFile)
      if (argv.includes('restore')) await put('example/b.txt', 'change made during rollback\n')
      return result
    }, signal)).rejects.toThrow('1/2 files completed')
    expect(await get('example/a.txt')).toBe('original\n')
    expect(git('show', ':example/a.txt')).toBe('original\n')
    expect(await get('example/b.txt')).toBe('change made during rollback\n')
  })

  it.runIf(process.platform === 'win32')('rolls back a file in a directory with a case-only rename', async () => {
    await put('example/case.txt', 'original\n')
    git('add', '--', 'example/case.txt')
    git('commit', '-qm', 'initial')
    await rename(join(repo, 'example'), join(repo, 'temporary'))
    await rename(join(repo, 'temporary'), join(repo, 'EXAMPLE'))
    await put('EXAMPLE/case.txt', 'modified\n')
    const plan = await preview()
    expect(plan.files).toEqual([{ path: 'example/case.txt', effect: 'restore' }])
    await apply(plan.token)
    expect(await get('EXAMPLE/case.txt')).toBe('original\n')
  })

  it('rolls back staged additions before the first commit', async () => {
    await put('-example/staged.txt', 'staged\n')
    git('add', '--', '-example/staged.txt')
    const plan = await preview('-example')
    expect(plan.files).toEqual([{ path: '-example/staged.txt', effect: 'delete' }])
    await apply(plan.token, '-example')
    expect(git('status', '--porcelain')).toBe('')
    await expect(get('-example/staged.txt')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('refuses to descend into a nested repository', async () => {
    await put('example/nested/kept.txt', 'nested content\n')
    git('-C', 'example/nested', 'init', '-q', '-b', 'main')
    await expect(preview()).rejects.toThrow('nested repository')
    expect(await get('example/nested/kept.txt')).toBe('nested content\n')
  })
})
