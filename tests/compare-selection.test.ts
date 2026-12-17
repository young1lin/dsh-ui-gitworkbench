import { expect, it } from 'vitest'
import { compareSelection, MODULE_WORKTREE } from '../src/client/compare-selection.ts'

const module = { remotes: [], local: true }
const pinned = 'd'.repeat(40)

it('compares an initialized single-branch module to its actual checkout, including a pinned parent link', () => {
  const range = { path: 'backend', base: pinned, target: null }
  expect(compareSelection(['main'], 'main', null, null, { ...module, range }))
    .toEqual({ compareRefs: ['main', pinned], baseRef: 'main', headRef: MODULE_WORKTREE })
  expect(compareSelection([], 'HEAD', null, null, module)).toMatchObject({ headRef: MODULE_WORKTREE, baseRef: 'HEAD' })
})

it('keeps normal branch comparisons and allows explicit base vs worktree choices', () => {
  const refs = ['main', 'feature']
  expect(compareSelection(refs, 'feature', null, null, module)).toMatchObject({ baseRef: 'main', headRef: 'feature' })
  expect(compareSelection(refs, 'feature', 'main', MODULE_WORKTREE, module)).toMatchObject({ baseRef: 'main', headRef: MODULE_WORKTREE })
  expect(compareSelection(['main'], 'main', null, null, { ...module, remotes: ['origin/release'] }))
    .toMatchObject({ baseRef: 'origin/release', headRef: 'main' })
})

it('never uses the gitlink checkout to describe a different worktree or the parent', () => {
  expect(compareSelection(['other'], 'other', null, MODULE_WORKTREE, { ...module, local: false }).headRef).toBe('other')
  expect(compareSelection(['main'], 'main', null, null)).toEqual({ compareRefs: ['main'], headRef: 'main', baseRef: '' })
})

it('waits for branch hints before picking a default but honors a manual working-tree target', () => {
  const pending = { ...module, refsPending: true }
  expect(compareSelection(['main'], 'main', null, null, pending)).toMatchObject({ baseRef: '', headRef: 'main' })
  expect(compareSelection(['main'], 'main', 'origin/release', MODULE_WORKTREE, pending))
    .toMatchObject({ baseRef: 'origin/release', headRef: MODULE_WORKTREE })
})
