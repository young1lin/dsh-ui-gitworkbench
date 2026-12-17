import { expect, it } from 'vitest'
import { SidePreviewCache } from '../src/client/side-preview-cache.ts'
import type { FileSides } from '../src/client/git-workbench-types.ts'

const payload: FileSides = {
  diff: '-old\n+new', diffSha: 'hash', targetText: 'new', targetSha: 'blob', binary: false, tooLarge: false,
}

it('isolates roots, file names and layers and expires previews without extending their lifetimes', () => {
  const cache = new SidePreviewCache()
  cache.put('C:/app', 'api.go', 'unstaged', payload, 10)
  expect(cache.get('C:/app', 'api.go', 'unstaged', 44_000)).toBe(payload)
  expect(cache.get('C:/other', 'api.go', 'unstaged', 44_000)).toBeUndefined()
  expect(cache.get('C:/app', 'new.go', 'unstaged', 44_000)).toBeUndefined()
  expect(cache.get('C:/app', 'api.go', 'staged', 44_000)).toBeUndefined()
  expect(cache.get('C:/app', 'api.go', 'unstaged', 45_010)).toBeUndefined()
  expect(cache.size()).toBe(0)
})

it('evicts the oldest entries and enforces a total memory budget across replacements and roots', () => {
  const cache = new SidePreviewCache()
  for (let i = 0; i < 40; i++) cache.put('/app/' + i, 'a', 'staged', payload)
  expect(cache.size()).toBe(8)
  expect(cache.get('/app/0', 'a', 'staged')).toBeUndefined()
  const large = { ...payload, targetText: 'x'.repeat(1_500_000) }
  for (let i = 0; i < 4; i++) cache.put('/app/' + i, 'a', 'staged', large)
  expect(cache.size()).toBe(2)
  expect(cache.bytes()).toBeLessThanOrEqual(8 * 1024 * 1024)
  cache.put('/app/3', 'a', 'staged', { ...payload, diff: 'y'.repeat(4_194_305) })
  expect(cache.get('/app/3', 'a', 'staged')).toBeUndefined()
  expect(cache.size()).toBe(1)
  cache.clear()
  expect(cache.size()).toBe(0)
  expect(cache.bytes()).toBe(0)
})
