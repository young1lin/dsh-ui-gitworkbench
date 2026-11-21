import { expect, it, vi } from 'vitest'
import { parseTracking, syncStatusOf } from '../src/git-ops.ts'
import { WorkbenchReadBudget, WorkbenchReads } from '../src/workbench-reads.ts'

it.each(['remote', 'branch'] as const)('retries a failed %s lookup for the same repository version', async failed => {
  const reads = new WorkbenchReads<ReturnType<typeof syncStatusOf>, number>(new WorkbenchReadBudget(1), () => true)
  const tracking = parseTracking('## main...origin/main')
  const remotes = { exitCode: 0, stdout: 'origin\n', stderr: '' }
  const read = vi.fn(async () => syncStatusOf({ tracking }, remotes)).mockImplementationOnce(async () => {
    if (failed === 'branch') return syncStatusOf({ tracking, error: 'Git unavailable' }, remotes)
    return syncStatusOf({ tracking }, { exitCode: 1, stdout: '', stderr: 'Git unavailable' })
  })
  const fetch = () => reads.get('example', () => 1, false, new AbortController().signal, read)
  await expect(fetch()).rejects.toThrow('Git unavailable')
  await expect(fetch()).resolves.toMatchObject({ hasRemote: true })
  await expect(fetch()).resolves.toMatchObject({ hasRemote: true })
  expect(read).toHaveBeenCalledTimes(2)
  reads.dispose()
})
