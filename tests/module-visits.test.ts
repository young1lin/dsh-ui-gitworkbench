import { it, expect } from 'vitest'
import { ModuleVisits } from '../src/client/module-visits.ts'
import type { WorktreeStatus } from '../src/client/git-workbench-types.ts'
import { checkoutStatus } from '../src/client/submodule-paths.ts'

const root = '/r/backend'
const entry = { kind: 'module', root, head: 'a'.repeat(40), branch: 'main', hasManifest: false } as const
const partial = checkoutStatus(entry)
const full = {
  ...partial, partial: undefined, branchesTruncated: false, remoteBranchesTruncated: false, remoteBranches: ['origin/release'],
}

it('keeps Compare refs across same-tip checkout checks without extending their original lifetime', () => {
  let now = 0
  const visits = new ModuleVisits(() => now)
  visits.remember('/r', root, full)
  now = 40_000
  visits.remember('/r', root, partial)
  expect(visits.get('/r', root)?.status).toBe(partial)
  expect(visits.compareStatus('/r', root, partial)).toMatchObject({ branches: ['main'], remoteBranches: ['origin/release'] })
  expect(visits.compareStatus('/other', root, partial)).toBeUndefined()
  now = 45_000
  expect(visits.get('/r', root)?.status).toBe(partial)
  expect(visits.compareStatus('/r', root, partial)).toBeUndefined()
  visits.remember('/r', root, { ...full, remoteBranches: [] })
  visits.remember('/r', root, partial)
  expect(visits.compareStatus('/r', root, partial)?.remoteBranches).toEqual([])
})

it('never reuses Compare refs across branch, HEAD or checkout changes', () => {
  const visits = new ModuleVisits()
  for (const changed of [{ branch: 'release' }, { head: 'b'.repeat(40) }]) {
    visits.remember('/r', root, full)
    const next = checkoutStatus({ ...entry, ...changed })
    expect(visits.compareStatus('/r', root, next)).toBeUndefined()
    visits.remember('/r', root, next)
    expect(visits.compareStatus('/r', root, next)).toBeUndefined()
    expect(visits.compareStatus('/r', root, partial)).toBeUndefined()
  }
  visits.remember('/r', root, full)
  expect(visits.compareStatus('/r', root, { ...partial, repoRoot: '/r' })).toBeUndefined()
  expect(visits.compareStatus('/r', root, { ...partial, worktrees: [] })).toBeUndefined()
})

it('drops preview data when Git reports a different branch or commit', () => {
  const visits = new ModuleVisits()
  const root = '/r/backend'
  const status = (branch: string, head: string) => ({
    repoRoot: root, worktrees: [{ path: root, branch, head }],
  }) as WorktreeStatus
  visits.remember('/r', root, status('main', '123'))
  const old = visits.get('/r', root)!
  old.history = { ref: 'main', filter: '', page: { commits: [], hasMore: false } }
  visits.remember('/r', root, status('main', '123'))
  expect(visits.get('/r', root)?.history).toBe(old.history)
  visits.remember('/r', root, status('main', '456'))
  expect(visits.get('/r', root)?.history).toBeUndefined()
  visits.get('/r', root)!.history = old.history
  visits.remember('/r', root, status('release', '456'))
  expect(visits.get('/r', root)?.history).toBeUndefined()
})

it('keeps short-lived snapshots separate by parent and checkout, even for nested paths', () => {
  let now = 0
  const visits = new ModuleVisits(() => now)
  const status = { repoRoot: '/r/s/lib' } as WorktreeStatus
  visits.remember('/r', '/r/s/lib', status)
  expect(visits.get('/r/s', '/r/s/lib')).toBeUndefined()
  expect(visits.get('/r', '/r/s/lib')?.status).toBe(status)
  now = 46000
  expect(visits.get('/r', '/r/s/lib')).toBeUndefined()
  for (let i = 0; i < 80; i++) visits.remember('/r', '/r/' + i, { repoRoot: '/r/' + i } as WorktreeStatus)
  expect(visits.size()).toBe(4)
  expect(visits.get('/r', '/r/3')).toBeUndefined()
  visits.drop('/r', '/r/79')
  expect(visits.get('/r', '/r/79')).toBeUndefined()
  visits.clear()
  expect(visits.size()).toBe(0)
})
