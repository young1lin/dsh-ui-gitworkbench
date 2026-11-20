import { expect, it, vi } from 'vitest'
import { WorkbenchReadBudget, WorkbenchReads } from '../src/workbench-reads.ts'

const signal = new AbortController().signal

it('shares an observed version between concurrent tabs and survives one tab closing', async () => {
  const reads = new WorkbenchReads<number, number>(new WorkbenchReadBudget(2), () => true)
  const value = Promise.withResolvers<number>()
  const reader = vi.fn(() => value.promise)
  const tab = new AbortController()
  const left = reads.get('root', () => 1, false, tab.signal, reader)
  const right = reads.get('root', () => 1, false, signal, reader)
  const abandoned = expect(left).rejects.toThrow()
  tab.abort()
  await abandoned
  value.resolve(42)
  expect(await right).toBe(42)
  expect(await reads.get('root', () => 1, false, signal, reader)).toBe(42)
  expect(reader).toHaveBeenCalledOnce()
  reads.dispose()
})

it('runs one successor for versions that arrived during an older scan', async () => {
  const reads = new WorkbenchReads<number, number>(new WorkbenchReadBudget(1), () => true)
  const finish = Promise.withResolvers<number>()
  const entered = Promise.withResolvers<void>()
  let revision = 1
  const reader = vi.fn(async (_: AbortSignal, version: number | undefined) => {
    if (version !== 1) return version ?? 0
    entered.resolve()
    return finish.promise
  })
  const read = (fresh = false) => reads.get('root', () => revision, fresh, signal, reader)
  const first = read()
  await entered.promise
  revision = 2
  const second = read()
  revision = 3
  const third = read(true)
  expect(reader).toHaveBeenCalledOnce()
  finish.resolve(1)
  expect(await Promise.all([first, second, third])).toEqual([1, 3, 3])
  expect(reader).toHaveBeenCalledTimes(2)
  reads.dispose()
})

it('bounds host concurrency across worktrees and removes cancelled admissions', async () => {
  const budget = new WorkbenchReadBudget(2)
  const releases = Array.from({ length: 4 }, () => Promise.withResolvers<void>())
  const started: number[] = []
  const cancel = new AbortController()
  const tasks = releases.map((release, index) => budget.run(index === 2 ? cancel.signal : signal, async () => {
    started.push(index)
    await release.promise
  }))
  expect(started).toEqual([0, 1])
  const cancellation = expect(tasks[2]).rejects.toThrow()
  cancel.abort()
  await cancellation
  releases[0]!.resolve()
  await tasks[0]
  await Promise.resolve()
  expect(started).toEqual([0, 1, 3])
  releases[1]!.resolve()
  releases[3]!.resolve()
  await Promise.allSettled(tasks)
})
