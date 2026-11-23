import { createHash, randomUUID } from 'node:crypto'
import { copyFile, lstat, open, realpath, rename, unlink } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { GitRun } from './apply-blocks.js'
import { renameWithRetry } from './atomic-json.js'
import { isSafeFsRelativePath } from './git-ops.js'
import { planFor, type DiscardPlan } from './discard-ops.js'
import { resolveInside } from './path-lock.js'

export type FolderDiscardFile = Pick<DiscardPlan, 'path' | 'effect' | 'previousPath'>
export interface FolderDiscardPlan {
  readonly files: readonly FolderDiscardFile[]
  readonly token: string
}
export type FolderDiscardAnswer = FolderDiscardPlan | { readonly error: string }

type RunGit = (argv: readonly string[], indexFile?: string) => Promise<GitRun>

interface Entry {
  path: string
  xy: string
  metadata: string
  previousPath?: string
}

function folderEntries(stdout: string, prefix: string): Entry[] {
  const records = stdout.split('\0')
  const entries = new Map<string, Entry>()
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i]!
    if (record.startsWith('? ')) {
      const path = record.slice(2)
      if (path.startsWith(prefix) && !entries.has(path)) entries.set(path, { path, xy: '??', metadata: '' })
      continue
    }
    const type = record[0]
    if (type !== '1' && type !== '2' && type !== 'u') continue
    // Porcelain v2 has a fixed number of fields before the untouched path.
    const fields = record.split(' ', type === '1' ? 8 : type === '2' ? 9 : 10)
    const metadata = fields.join(' ')
    const path = record.slice(metadata.length + 1)
    const previousPath = type === '2' ? records[++i] : undefined
    if (!path.startsWith(prefix)) continue
    if (type === 'u') throw new Error(`Resolve the merge conflict before rolling back this folder: ${path}`)
    if (fields[2] !== 'N...') throw new Error(`Roll back submodule changes from the submodule itself: ${path}`)
    const xy = fields[1]!.replaceAll('.', ' ')
    entries.set(path, { path, xy, metadata, ...previousPath === undefined ? {} : { previousPath } })
  }
  return [...entries.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
}

async function fileStamp(root: string, path: string): Promise<string | null> {
  const target = resolveInside(root, path)
  try {
    const info = await lstat(target, { bigint: true })
    const parent = dirname(target)
    const canonical = await realpath(parent)
    if (canonical !== parent) {
      if (process.platform !== 'win32' || canonical.toLowerCase() !== parent.toLowerCase()) {
        throw new Error(`Path traverses a linked directory: ${path}`)
      }
      // Git can report the index's older spelling after a case-only rename.
      // Walk the parents in that case so a junction cannot pass as a rename.
      for (let directory = parent; directory !== root; directory = dirname(directory)) {
        if (!(await lstat(directory)).isDirectory()) throw new Error(`Path traverses a linked directory: ${path}`)
      }
    }
    if (!info.isFile() && !info.isSymbolicLink()) throw new Error(`Roll back this directory separately: ${path}`)
    return [info.dev, info.ino, info.size, info.mode, info.mtimeNs, info.ctimeNs].join(':')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return null
  }
}

async function readFolderDiscard(root: string, folder: string, git: RunGit, signal: AbortSignal) {
  if (!isSafeFsRelativePath(folder) || folder.split('/').some(part => part === '' || part === '.')) {
    throw new Error('Expected a worktree-relative folder')
  }
  const base = await realpath(root)
  resolveInside(base, folder)
  const status = await git(['--no-optional-locks', 'status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all'])
  if (status.exitCode !== 0) throw new Error((status.stderr || status.stdout).trim().slice(-1000) || 'git status failed')
  const head = /^# branch\.oid ([^\0]+)\0/.exec(status.stdout)?.[1]
  if (!head || !/^(?:\(initial\)|[a-f0-9]{40}(?:[a-f0-9]{24})?)$/.test(head)) throw new Error('Git did not report the current revision')
  const hash = createHash('sha256').update(JSON.stringify([base, folder, head]))
  const items: { plan: DiscardPlan; stamp: string | null }[] = []
  const files: FolderDiscardFile[] = []
  for (const entry of folderEntries(status.stdout, `${folder}/`)) {
    signal.throwIfAborted()
    const { path, xy, previousPath } = entry
    if (path.endsWith('/')) throw new Error(`Roll back this nested repository separately: ${path}`)
    const stamp = await fileStamp(base, path)
    // Rolling back a copy removes its destination. A deletion with a recreated
    // path replaces its local contents, so the preview must say restore.
    const plan = planFor(xy[0] === 'C' ? 'A ' : xy, path, previousPath, true)
    if (!plan) continue
    if (plan.previousPath && await fileStamp(base, plan.previousPath) !== null) {
      throw new Error(`The previous name of a renamed file is occupied: ${plan.previousPath}`)
    }
    hash.update(JSON.stringify([entry, stamp]))
    const effect = plan.effect === 'recover' && stamp !== null ? 'restore' : plan.effect
    items.push({ plan, stamp })
    files.push({ path, effect, ...plan.previousPath === undefined ? {} : { previousPath: plan.previousPath } })
  }
  return { preview: { files, token: hash.digest('hex') }, items, base, head }
}

export async function previewFolderDiscard(root: string, folder: string, git: RunGit, signal: AbortSignal): Promise<FolderDiscardPlan> {
  return (await readFolderDiscard(root, folder, git, signal)).preview
}

export async function runFolderDiscard(root: string, folder: string, token: string, git: RunGit, signal: AbortSignal): Promise<void> {
  const location = await git(['rev-parse', '--path-format=absolute', '--git-path', 'index'])
  const indexFile = location.stdout.replace(/\r?\n$/, '')
  if (location.exitCode !== 0 || !isAbsolute(indexFile)) throw new Error(location.stderr || 'Could not locate the Git index')
  signal.throwIfAborted()
  const lockPath = `${indexFile}.lock`
  const lock = await open(lockPath, 'wx').catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('The Git index is busy. Open a new rollback preview and try again.')
    throw error
  })
  const scratch = `${indexFile}.gw-${randomUUID()}`
  let published = false
  try {
    await lock.close()
    // Keep Git's real index locked for the entire batch. Restore commands
    // operate on a private copy, preserving entries outside the preview.
    await copyFile(indexFile, scratch).catch(ignoreMissing)
    const applyIndex = async (): Promise<void> => {
      await copyFile(scratch, lockPath)
      await renameWithRetry(rename, delay, lockPath, indexFile)
      published = true
    }
    await applyFolderDiscard(root, folder, token, git, scratch, applyIndex, signal)
  } finally {
    await Promise.all([
      unlink(scratch).catch(ignoreMissing),
      unlink(`${scratch}.lock`).catch(ignoreMissing),
      published ? undefined : unlink(lockPath).catch(ignoreMissing),
    ])
  }
}

function ignoreMissing(error: NodeJS.ErrnoException): void {
  if (error.code !== 'ENOENT') throw error
}

async function applyFolderDiscard(
  root: string, folder: string, token: string, git: RunGit, indexFile: string, publishIndex: () => Promise<void>, signal: AbortSignal,
): Promise<void> {
  const { preview, items, base, head } = await readFolderDiscard(root, folder, git, signal)
  if (token !== preview.token || items.length === 0) throw new Error('Folder changes no longer match the preview. Open a new rollback preview.')
  const verifyHead = async (): Promise<void> => {
    signal.throwIfAborted()
    const result = await git(['rev-parse', '--verify', '--quiet', 'HEAD'])
    const current = result.exitCode === 0 ? result.stdout.trim()
      : result.exitCode === 1 && !result.stderr ? '(initial)' : null
    if (current !== head) throw new Error('Could not confirm the previewed HEAD. Open a new rollback preview.')
  }
  let emptyTree: string | undefined
  let indexChanged = false
  try {
    for (const [index, { plan, stamp }] of items.entries()) {
      try {
        signal.throwIfAborted()
        if (await fileStamp(base, plan.path) !== stamp || plan.previousPath && await fileStamp(base, plan.previousPath) !== null) {
          throw new Error('File changed since the preview')
        }
        for (const step of plan.steps) {
          await verifyHead()
          if (step.kind === 'git') {
            const argv = [...step.argv]
            if (argv[1] === '--source=HEAD') argv[1] = `--source=${head}`
            if (argv[1] === '--staged') {
              if (head === '(initial)' && !emptyTree) {
                const empty = await git(['hash-object', '-t', 'tree', '--stdin'])
                emptyTree = empty.stdout.trim()
                if (empty.exitCode !== 0 || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(emptyTree)) throw new Error('Could not resolve the empty Git tree')
              }
              argv.splice(1, 0, `--source=${head === '(initial)' ? emptyTree : head}`)
            }
            const result = await git(['--literal-pathspecs', ...argv], indexFile)
            if (result.exitCode !== 0) throw new Error((result.stderr || result.stdout).trim().slice(-1000) || 'git restore failed')
            indexChanged = true
          } else if (stamp !== null) {
            if (await fileStamp(base, step.path) !== stamp) throw new Error('File changed before removal')
            await unlink(resolveInside(base, step.path))
          }
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        throw new Error(`${index}/${items.length} files completed. Stopped at ${plan.path}: ${detail}`)
      }
    }
  } finally {
    if (indexChanged && !signal.aborted) {
      await verifyHead()
      await publishIndex()
    }
  }
}
