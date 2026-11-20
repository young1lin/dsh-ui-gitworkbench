import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FULL_CHANGE, MAX_CHANGED_PATHS, mergeChanges } from '../src/workbench-change.ts'
import { gitDirectoryChange, RepositoryWatchHub, workingTreeChange } from '../src/repository-watch.ts'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

function fixture() {
  const watchers = new Map<string, { change: (kind: string, name: string | null) => void; handle: EventEmitter & { close: () => void } }>()
  const open = vi.fn((target: string, _recursive: boolean, change: (kind: string, name: string | null) => void, failed: () => void) => {
    const handle = Object.assign(new EventEmitter(), { close: () => { watchers.delete(target) } })
    handle.on('error', failed)
    watchers.set(target, { change, handle })
    return handle.close
  })
  return { watchers, open, hub: new RepositoryWatchHub('', open) }
}

it('shares worktree and common Git watchers across tabs and gives offline subscribers a new baseline', async () => {
  const { watchers, open, hub } = fixture()
  const main = { root: 'main', gitDir: 'main/.git', commonDir: 'main/.git' }
  const linked = { root: 'linked', gitDir: 'main/.git/worktrees/active', commonDir: main.commonDir }
  const signals = Array.from({ length: 3 }, () => new AbortController())
  const a = hub.follow(main, signals[0]!.signal)
  const b = hub.follow(main, signals[1]!.signal)
  const c = hub.follow(linked, signals[2]!.signal)
  for (const stream of [a, b, c]) expect((await stream.next()).value).toEqual({ type: 'ready' })
  expect(open).toHaveBeenCalledTimes(4)
  const initial = hub.version(main.root)
  const first = a.next()
  const second = b.next()
  const gitRef = c.next()
  watchers.get(main.root)!.change('change', 'nested/main.go')
  await vi.advanceTimersByTimeAsync(150)
  const expected = { type: 'change', change: { paths: ['nested/main.go'], metadata: false } }
  expect((await first).value).toEqual(expected)
  expect((await second).value).toEqual(expected)
  expect(hub.version(main.root, true)).toBe(initial)
  watchers.get(main.commonDir)!.change('rename', 'refs/remotes/origin/main')
  await vi.advanceTimersByTimeAsync(150)
  expect((await gitRef).value).toEqual({ type: 'change', change: { paths: [], metadata: true } })
  const aClose = a.next()
  for (const signal of signals) signal.abort()
  await aClose
  await Promise.all([a.return(), b.return(), c.return()])
  expect(hub.size()).toEqual({ feeds: 0, watchers: 0 })
  const reconnected = hub.follow(main, new AbortController().signal)
  expect((await reconnected.next()).value).toEqual({ type: 'ready' })
  expect(hub.version(main.root)?.epoch).not.toBe(initial?.epoch)
  await reconnected.return()
})

it('reports watcher failure and performs a new baseline after resubscribing', async () => {
  const { watchers, hub } = fixture()
  const controller = new AbortController()
  const scope = { root: 'root', gitDir: '.git', commonDir: '.git' }
  const reader = hub.follow(scope, controller.signal)
  await reader.next()
  const failure = reader.next()
  watchers.get(scope.root)!.handle.emit('error', new Error('overflow'))
  expect((await failure).value).toEqual({ type: 'unavailable' })
  expect(hub.version(scope.root)).toBeUndefined()
  const recovery = reader.next()
  await vi.advanceTimersByTimeAsync(400)
  expect((await recovery).value).toEqual({ type: 'ready' })
  expect(hub.version(scope.root)?.change).toEqual(FULL_CHANGE)
  await reader.return()
  expect(watchers.size).toBe(0)
  expect(vi.getTimerCount()).toBe(0)
})

it('lets a new subscription repair an exhausted watcher even if another tab still holds it', async () => {
  const scope = { root: 'root', gitDir: null, commonDir: null }
  let reportFailure!: () => void
  let available = true
  const open = vi.fn((_target: string, _recursive: boolean, _change: unknown, failed: () => void) => {
    if (!available) throw new Error('unavailable directory')
    reportFailure = failed
    return () => {}
  })
  const hub = new RepositoryWatchHub('', open)
  const first = hub.follow(scope, new AbortController().signal)
  await first.next()
  available = false
  const loss = first.next()
  reportFailure()
  expect((await loss).value).toEqual({ type: 'unavailable' })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(open).toHaveBeenCalledTimes(4)
  expect(vi.getTimerCount()).toBe(0)

  available = true
  const second = hub.follow(scope, new AbortController().signal)
  expect((await second.next()).value).toEqual({ type: 'ready' })
  expect(open).toHaveBeenCalledTimes(5)
  const recovery = first.next()
  expect((await recovery).value).toEqual({ type: 'unavailable' })
  const baseline = first.next()
  await vi.advanceTimersByTimeAsync(150)
  expect((await baseline).value).toEqual({ type: 'ready' })
  await Promise.all([first.return(), second.return()])
})

it('waits for asynchronously opened watchers and releases handles that arrive after cancellation', async () => {
  const stops = [vi.fn(), vi.fn()]
  const openings: ((stop: () => void) => void)[] = []
  const hub = new RepositoryWatchHub('', () => new Promise(resolve => { openings.push(resolve) }))
  const scope = { root: 'root', gitDir: '.git', commonDir: '.git' }
  const first = new AbortController()
  const reader = hub.follow(scope, first.signal)
  const next = reader.next()
  expect(hub.version(scope.root)).toBeUndefined()
  first.abort()
  expect((await next).done).toBe(true)
  openings[0]!(stops[0]!)
  openings[1]!(stops[1]!)
  await Promise.resolve()
  for (const stop of stops) expect(stop).toHaveBeenCalledOnce()

  const reopened = hub.follow(scope, new AbortController().signal)
  const ready = reopened.next()
  openings[2]!(vi.fn())
  expect(hub.version(scope.root)).toBeUndefined()
  openings[3]!(vi.fn())
  expect((await ready).value).toEqual({ type: 'ready' })
  expect(hub.version(scope.root)).toBeDefined()
  await reopened.return()
})

it('bounds batched filenames and recognizes ambiguous and metadata events', () => {
  expect(mergeChanges({ paths: Array.from({ length: MAX_CHANGED_PATHS }, (_, i) => String(i)), metadata: false }, { paths: ['new'], metadata: false }))
    .toEqual({ paths: null, metadata: false })
  expect(workingTreeChange('rename', 'oldDir')).toEqual({ paths: null, metadata: false })
  expect(workingTreeChange('change', null)).toEqual(FULL_CHANGE)
  expect(workingTreeChange('rename', '.git')).toBe('relocate')
  expect(workingTreeChange('change', 'nested/.gitignore')).toEqual(FULL_CHANGE)
  expect(gitDirectoryChange('index.lock', true)).toBeUndefined()
  expect(gitDirectoryChange('objects/12/2345', true)).toBeUndefined()
  expect(gitDirectoryChange('index', true)).toEqual({ paths: null, metadata: false })
  expect(gitDirectoryChange('info/sparse-checkout', true)).toEqual(FULL_CHANGE)
  expect(gitDirectoryChange('refs/remotes/origin/main', true)).toEqual({ paths: [], metadata: true })
  expect(gitDirectoryChange('refs/heads/main', true)).toEqual(FULL_CHANGE)
  expect(gitDirectoryChange('reftable/tables.list', true)).toEqual(FULL_CHANGE)
  expect(gitDirectoryChange('worktrees/child/gitdir', true)).toEqual(FULL_CHANGE)
  expect(gitDirectoryChange('worktrees/child/index', true)).toBeUndefined()
})
