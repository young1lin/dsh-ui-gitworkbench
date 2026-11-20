import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MIN_AUTO_INTERVAL_MS, REFRESH_BATCH_MS, WorkbenchQuery } from '../src/client/workbench-query.ts'

const path = 'C:/repo'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

it('coalesces reads and gives both existing and new observers the same snapshot', async () => {
  const query = new WorkbenchQuery<number>()
  const summary = vi.fn()
  const sidebar = vi.fn()
  const otherTree = vi.fn()
  query.subscribe(path, summary)
  query.subscribe(path, sidebar)
  query.subscribe('C:/other', otherTree)
  const read = vi.fn(async () => 6)

  await Promise.all([query.refresh(path, read, 'replace'), query.refresh(path, read, 'replace')])
  expect(read).toHaveBeenCalledOnce()
  expect(summary).toHaveBeenCalledOnce()
  expect(sidebar).toHaveBeenCalledOnce()
  expect(otherTree).not.toHaveBeenCalled()
  query.subscribe(path, vi.fn())
  expect(query.getSnapshot(path)).toBe(6)
})

it('publishes a fresh read after invalidation even if the earlier read returns later', async () => {
  const query = new WorkbenchQuery<number>()
  const listener = vi.fn(() => query.getSnapshot(path))
  query.subscribe(path, listener)
  let finish!: (value: number) => void
  const read = vi.fn((_signal: AbortSignal) => new Promise<number>(resolve => { finish = resolve }))

  const slow = query.refresh(path, read)
  await Promise.resolve()
  const queued = vi.fn(async () => 9)
  await query.refresh(path, queued, 'queue')
  await query.refresh(path, async () => 0, 'replace')
  expect(read.mock.calls[0]![0].aborted).toBe(true)
  finish(6)
  await slow
  await vi.advanceTimersByTimeAsync(MIN_AUTO_INTERVAL_MS * 2)
  expect(listener.mock.results.map(result => result.value)).toEqual([0])
  expect(queued).not.toHaveBeenCalled()
})

it('coalesces event invalidations during a read into one follow-up and preserves progress', async () => {
  const query = new WorkbenchQuery<number>()
  const listener = vi.fn(() => query.getSnapshot(path))
  query.subscribe(path, listener)
  let finish!: (value: number) => void
  const read = vi.fn((_signal: AbortSignal) => new Promise<number>(resolve => { finish = resolve }))
  const early = vi.fn(async () => 6)
  const latest = vi.fn(async () => 0)

  const pending = query.refresh(path, read)
  await Promise.resolve()
  await query.refresh(path, early, 'queue')
  await query.refresh(path, latest, 'queue')
  expect(latest).not.toHaveBeenCalled()
  expect(read.mock.calls[0]![0].aborted).toBe(false)
  const duration = 3_200
  await vi.advanceTimersByTimeAsync(duration)
  finish(3)
  await pending
  expect(listener.mock.results.map(result => result.value)).toEqual([3])
  await vi.advanceTimersByTimeAsync(duration - 1)
  expect(latest).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(early).not.toHaveBeenCalled()
  expect(latest).toHaveBeenCalledOnce()
  expect(listener.mock.results.map(result => result.value)).toEqual([3, 0])
})

it('limits sustained automatic reads per key and leaves no timer after the final read', async () => {
  const query = new WorkbenchQuery<number>()
  const read = vi.fn(async () => 6)
  query.subscribe(path, vi.fn())
  query.subscribe(path, vi.fn())
  const other = 'C:/other'
  const otherRead = vi.fn(async () => 1)
  query.subscribe(other, vi.fn())

  await query.refresh(path, read, 'queue')
  await vi.advanceTimersByTimeAsync(REFRESH_BATCH_MS)
  expect(read).toHaveBeenCalledOnce()
  await query.refresh(other, otherRead, 'queue')
  for (let elapsed = 0; elapsed < MIN_AUTO_INTERVAL_MS - REFRESH_BATCH_MS; elapsed += REFRESH_BATCH_MS) {
    await query.refresh(path, read, 'queue')
    await vi.advanceTimersByTimeAsync(REFRESH_BATCH_MS)
  }
  expect(otherRead).toHaveBeenCalledOnce()
  expect(read).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(REFRESH_BATCH_MS)
  expect(read).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(read).toHaveBeenCalledTimes(2)
})

it('serves the pending invalidation with an explicit reload during cooldown', async () => {
  const query = new WorkbenchQuery<number>()
  query.subscribe(path, vi.fn())
  const automatic = vi.fn(async () => 6)
  await query.refresh(path, automatic, 'queue')
  await vi.advanceTimersByTimeAsync(REFRESH_BATCH_MS)
  await query.refresh(path, automatic, 'queue')

  await query.refresh(path, async () => 0, 'replace')
  expect(query.getSnapshot(path)).toBe(0)
  await vi.advanceTimersByTimeAsync(MIN_AUTO_INTERVAL_MS * 2)
  expect(automatic).toHaveBeenCalledOnce()
  expect(query.getSnapshot(path)).toBe(0)
})

it('drops scheduled reads when the last view leaves or the plugin is disposed', async () => {
  const query = new WorkbenchQuery<number>()
  const read = vi.fn(async () => 6)
  const release = query.subscribe(path, vi.fn())
  await query.refresh(path, read, 'queue')
  release()
  query.subscribe(path, vi.fn())
  await vi.advanceTimersByTimeAsync(REFRESH_BATCH_MS)
  expect(read).not.toHaveBeenCalled()
  await query.refresh(path, read, 'queue')
  query.dispose()
  await vi.advanceTimersByTimeAsync(REFRESH_BATCH_MS)
  expect(read).not.toHaveBeenCalled()
  expect(query.size()).toBe(0)
})

it('releases a source and aborts its read when its last observer leaves', async () => {
  const query = new WorkbenchQuery<number>()
  const one = query.subscribe(path, vi.fn())
  const two = query.subscribe(path, vi.fn())
  const read = vi.fn((signal: AbortSignal) => new Promise<number>(resolve => {
    signal.addEventListener('abort', () => resolve(6), { once: true })
  }))
  const pending = query.refresh(path, read)
  await Promise.resolve()

  one()
  expect(read.mock.calls[0]![0].aborted).toBe(false)
  two()
  expect(query.size()).toBe(0)
  expect(read.mock.calls[0]![0].aborted).toBe(true)
  await pending
  expect(query.getSnapshot(path)).toBeUndefined()
})

it('keeps the last snapshot when a later read fails', async () => {
  const query = new WorkbenchQuery<number>()
  const listener = vi.fn()
  query.subscribe(path, listener)
  await query.refresh(path, async () => 6)
  await query.refresh(path, async () => { throw new Error('disconnected') })
  expect(query.getSnapshot(path)).toBe(6)
  expect(listener).toHaveBeenCalledOnce()
})
