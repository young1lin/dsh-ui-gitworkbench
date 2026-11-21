import { expect, it } from 'vitest'
import { readHostFeature } from '../src/client/host-feature.ts'

const signal = new AbortController().signal

it.each(['gitWorkbench/revisionBlame', 'gitWorkbench/discardFolderPlan'])('classifies a missing host endpoint for %s', async endpoint => {
  const missing = async () => { throw new Error(`transport failure for /api/${endpoint}: HTTP 404`) }
  await expect(readHostFeature(endpoint, missing, signal)).resolves.toBe('host-outdated')
  const disconnected = AbortSignal.abort()
  await expect(readHostFeature(endpoint, missing, disconnected)).rejects.toThrow('HTTP 404')
  const unavailable = async () => { throw new Error(`transport failure for /api/${endpoint}: HTTP 503`) }
  await expect(readHostFeature(endpoint, unavailable, signal)).rejects.toThrow('HTTP 503')
  const answer = { ok: false, error: { code: 'operation/failed', message: 'Git failed' } }
  await expect(readHostFeature(endpoint, async () => answer, signal)).resolves.toEqual(answer)
})
