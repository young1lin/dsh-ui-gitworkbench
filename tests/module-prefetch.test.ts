import { expect, it, vi } from 'vitest'
import { ModuleVisits } from '../src/client/module-visits.ts'
import { SidePreviewCache } from '../src/client/side-preview-cache.ts'
import type { FileSides, WorkbenchStats } from '../src/client/git-workbench-types.ts'
import { SubmodulePreviewCache } from '../src/client/submodule-preview-cache.ts'
import { checkoutStatus } from '../src/client/submodule-paths.ts'
import { warmChanges, warmComparison } from '../src/client/module-prefetch.ts'

const parent = '/app'
const path = 'service'
const child = parent + '/' + path
const head = 'a'.repeat(40)
const status = checkoutStatus({ kind: 'module', root: child, branch: 'main', head, hasManifest: false })
const full = { ...status, partial: undefined, branchesTruncated: false, remoteBranchesTruncated: false }
const range = { path, base: head, target: null }
const file = { ...range, file: 'main.ts' }
const list = { kind: 'files', files: [{ path: 'nested', status: 'M', submodule: range },
  { path: file.file, status: 'M' }, { path: 'other.ts', status: 'M' }] } as const
const patch = { kind: 'diff', diff: '+first' } as const

const changed = { path: file.file, status: 'modified', binary: false, addedLines: 1, deletedLines: 1, unstaged: true } as const
const tree: WorkbenchStats = {
  worktreePath: child, repoRoot: child, branch: 'main', detached: false, ahead: 0, behind: 0,
  modifiedFiles: 2, addedFiles: 0, deletedFiles: 0, addedLines: 2, deletedLines: 2, diff: '', commits: [],
  files: [changed, { ...changed, path: 'other.ts' }],
}
const content: FileSides = { diff: '-old\n+first', diffSha: 'patch', targetText: 'first', targetSha: 'blob', binary: false, tooLarge: false }

function changes(checkout = status) {
  const visits = new ModuleVisits()
  visits.remember(parent, child, checkout)
  const sides = new SidePreviewCache()
  const controller = new AbortController()
  const stats = vi.fn().mockResolvedValue(tree)
  const read = vi.fn().mockResolvedValue(content)
  const run = () => warmChanges({ parent, child, path, status: checkout, visits, signal: controller.signal, stats, sides, read })
  return { visits, sides, controller, stats, read, run }
}

it('prepares only the default unstaged file and avoids repeat Changes reads', async () => {
  const app = changes()
  await app.run()
  await app.run()
  expect(app.stats).toHaveBeenCalledExactlyOnceWith(child, app.controller.signal, false)
  expect(app.read).toHaveBeenCalledExactlyOnceWith(child, changed.path, 'unstaged', app.controller.signal)
  expect(app.visits.get(parent, child)?.stats).toBe(tree)
  expect(app.sides.get(child, changed.path, 'unstaged')).toBe(content)
  expect(app.sides.size()).toBe(1)
})

it.each([{ repoRoot: parent }, { worktreePath: parent }, { branch: 'feature' }, { detached: true }, { error: 'unavailable' }])(
  'rejects Changes stats from a different or unavailable checkout %o', async override => {
    const app = changes()
    app.stats.mockResolvedValue({ ...tree, ...override })
    await app.run()
    expect(app.read).not.toHaveBeenCalled()
    expect(app.visits.get(parent, child)?.stats).toBeUndefined()
  })

it('does not speculate with an older host or a superseded checkout check', async () => {
  const legacy = changes(full)
  const newer = changes()
  newer.visits.remember(parent, child, { ...status })
  for (const app of [legacy, newer]) {
    await app.run()
    expect(app.stats).not.toHaveBeenCalled()
  }
})

it.each([head.slice(0, 7), 'bbbbbbb'])('accepts only a detached label matching the verified tip (%s)', async branch => {
  const app = changes({ ...status, worktrees: [{ path: child, head, branch: '' }] })
  app.stats.mockResolvedValue({ ...tree, detached: true, branch })
  await app.run()
  expect(app.sides.get(child, changed.path, 'unstaged')).toBe(head.startsWith(branch) ? content : undefined)
})

it('keeps the tree but skips file reads when a binary comes first', async () => {
  const app = changes()
  const binary = { ...tree, files: [{ ...changed, binary: true }, ...tree.files] }
  app.stats.mockResolvedValue(binary)
  await app.run()
  expect(app.visits.get(parent, child)?.stats).toBe(binary)
  expect(app.read).not.toHaveBeenCalled()
})

it('does not overwrite a live snapshot while waiting for Changes stats', async () => {
  const app = changes()
  const newer = { ...tree, files: [] }
  const task = app.run()
  app.visits.get(parent, child)!.stats = newer
  await task
  expect(app.visits.get(parent, child)?.stats).toBe(newer)
  expect(app.read).not.toHaveBeenCalled()
})

it.each(['abort', 'eviction', 'refresh', 'live file'])('drops a stale first file on %s', async reason => {
  const app = changes()
  const newer = { ...content, targetText: 'new' }
  app.read.mockImplementation(async () => {
    if (reason === 'abort') app.controller.abort()
    if (reason === 'eviction') app.visits.drop(parent, child)
    if (reason === 'refresh') app.visits.get(parent, child)!.stats = { ...tree }
    if (reason === 'live file') app.sides.put(child, changed.path, 'unstaged', newer)
    return content
  })
  await app.run()
  expect(app.read).toHaveBeenCalledOnce()
  expect(app.sides.get(child, changed.path, 'unstaged')).toBe(reason === 'live file' ? newer : undefined)
})

function setup() {
  const visits = new ModuleVisits()
  visits.remember(parent, child, status)
  const comparison = new SubmodulePreviewCache()
  const read = vi.fn().mockResolvedValueOnce(list).mockResolvedValue(patch)
  const branches = vi.fn().mockResolvedValue(full)
  const controller = new AbortController()
  const run = () => warmComparison({ parent, path, child, status, visits, comparison,
    read, branches, signal: controller.signal })
  return { visits, comparison, read, branches, controller, run }
}

it('overlaps branch discovery and the list, then prepares at most one ordinary patch', async () => {
  const app = setup()
  const result = app.run()
  expect(app.branches).toHaveBeenCalledOnce()
  expect(app.read).toHaveBeenCalledWith(parent, range, app.controller.signal)
  await result
  expect(app.read).toHaveBeenLastCalledWith(parent, file, app.controller.signal)
  expect(app.visits.get(parent, child)?.status).toBe(status)
  expect(app.visits.compareStatus(parent, child, status)?.branches).toEqual(['main'])
  expect(app.comparison.get(parent, range)).toBe(list)
  expect(app.comparison.get(parent, file)).toBe(patch)
  await app.run()
  expect(app.branches).toHaveBeenCalledOnce()
  expect(app.read).toHaveBeenCalledTimes(2)
})

it.each(['abort', 'eviction', 'branch', 'root', 'head', 'other refs'])('rejects a stale Compare preparation on %s', async reason => {
  const app = setup()
  if (reason === 'branch') app.branches.mockResolvedValue({ ...full, worktrees: [{ path: child, head, branch: 'dev' }] })
  if (reason === 'root') app.branches.mockResolvedValue({ ...full, repoRoot: parent })
  if (reason === 'head') app.branches.mockResolvedValue({ ...full, worktrees: [{ path: child, head: 'b'.repeat(40), branch: 'main' }] })
  if (reason === 'other refs') app.branches.mockResolvedValue({ ...full, remoteBranches: ['origin/dev'] })
  const result = app.run()
  if (reason === 'abort') app.controller.abort()
  if (reason === 'eviction') app.visits.drop(parent, child)
  await result
  expect(app.read).toHaveBeenCalledTimes(1)
  expect(app.comparison.size()).toBe(0)
  if (reason !== 'other refs') expect(app.visits.compareStatus(parent, child, status)).toBeUndefined()
})

it('does not overwrite a live selection with a late speculative patch', async () => {
  const app = setup()
  const other = { ...file, file: 'other.ts' }
  app.read.mockImplementation(() => {
    app.comparison.put(parent, other, patch)
    return Promise.resolve(patch)
  })
  await app.run()
  expect(app.comparison.selected(parent, range)).toBe(other.file)
  expect(app.comparison.get(parent, file)).toBeUndefined()
})
