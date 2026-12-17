import { expect, it } from 'vitest'
import { SubmodulePreviewCache } from '../src/client/submodule-preview-cache.ts'

const root = '/project'
const range = { path: 'backend', base: 'a'.repeat(40), target: null }
const file = { ...range, file: 'src/main.ts' }
const files = { kind: 'files', files: [{ path: file.file, status: 'M' }] } as const
const patch = { kind: 'diff', diff: '+current' } as const

it('keeps a selected patch inside the exact checkout, gitlink and commit pair', () => {
  const cache = new SubmodulePreviewCache()
  cache.put(root, range, files)
  cache.put(root, file, patch)
  expect(cache.get(root, range)).toBe(files)
  expect(cache.get(root, file)).toBe(patch)
  expect(cache.selected(root, range)).toBe(file.file)
  expect(cache.get('/elsewhere', file)).toBeUndefined()
  expect(cache.get(root, { ...file, path: 'frontend' })).toBeUndefined()
  expect(cache.get(root, { ...file, base: 'b'.repeat(40) })).toBeUndefined()
  expect(cache.get(root, { ...file, target: '' })).toBeUndefined()
  expect(cache.get(root, { ...file, file: 'src/other.ts' })).toBeUndefined()
  cache.put(root, file, { kind: 'unavailable' })
  expect(cache.get(root, file)).toBeUndefined()
})

it('expires pins and previews without extending their lifetimes on a hit', () => {
  let now = 0
  const cache = new SubmodulePreviewCache(() => now)
  cache.pin(root, 'main', range.base)
  cache.put(root, range, files)
  cache.put(root, file, patch)
  now = 44_999
  expect(cache.tip(root, 'main')).toBe(range.base)
  expect(cache.tip(root, 'dev')).toBeUndefined()
  expect(cache.tip('/elsewhere', 'main')).toBeUndefined()
  expect(cache.get(root, file)).toBe(patch)
  now = 45_000
  expect(cache.tip(root, 'main')).toBeUndefined()
  expect(cache.selected(root, range)).toBeUndefined()
  expect(cache.get(root, file)).toBeUndefined()
})

it('bounds the entry count and retained patch weight and drops oversize replacements', () => {
  const cache = new SubmodulePreviewCache()
  for (let i = 0; i < 80; i++) cache.put(root, { ...file, file: String(i) }, patch)
  expect(cache.size()).toBe(32)
  expect(cache.get(root, { ...file, file: '0' })).toBeUndefined()
  expect(cache.get(root, { ...file, file: '79' })).toBe(patch)
  cache.clear()
  expect(cache.size()).toBe(0)
  const big = { kind: 'diff', diff: '+'.repeat(1_000_000) } as const
  for (let i = 0; i < 10; i++) cache.put(root, { ...file, file: String(i) }, big)
  expect(cache.size()).toBe(4)
  cache.put(root, file, patch)
  cache.put(root, file, { kind: 'diff', diff: '+'.repeat(5_000_000) })
  expect(cache.get(root, file)).toBeUndefined()
  expect(cache.size()).toBe(4)
})
