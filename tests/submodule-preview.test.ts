// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SubmoduleComparison } from '../src/client/SubmoduleComparison.tsx'
import { SubmodulePreviewCache } from '../src/client/submodule-preview-cache.ts'
import type { FetchSubmoduleChanges } from '../src/client/SubmoduleChanges.tsx'
import type { ModuleFrame } from '../src/client/SubmoduleNavigation.tsx'
import type { Translate, WorkbenchStats } from '../src/client/git-workbench-types.ts'
import { en } from '../src/client/locales.ts'

vi.mock('../src/client/GitWorkbenchPanel.module.css', () => ({ default: {} }))
vi.mock('../src/client/highlight.ts', async original => ({
  ...await original<typeof import('../src/client/highlight.ts')>(), warmHighlighter: vi.fn(),
}))

let root: Root
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  root = createRoot(document.body.appendChild(document.createElement('div')))
})
afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

const parentRoot = 'C:/project'
const frame = { root: parentRoot + '/backend', parentRoot, path: 'backend' } as ModuleFrame
const base = 'a'.repeat(40)
const range = { path: frame.path, base, target: null }
const file = 'src/other.ts'
const files = ['first.txt', file].map(path => ({ path, status: 'M' }))
const patch = (text: string) => ({ kind: 'diff', diff: `diff --git a/other.ts b/other.ts\n--- a/other.ts\n+++ b/other.ts\n@@ -1 +1 @@\n-before\n+${text}\n` } as const)
const t: Translate = (key, vars = {}) => en[key].replace(/\{(\w+)\}/g, (part, name) => String(vars[name] ?? part))

function fixture() {
  type Props = ComponentProps<typeof SubmoduleComparison>
  const previewCache = new SubmodulePreviewCache()
  let current = 'cached text'
  const read = vi.fn<FetchSubmoduleChanges>(async (_, request) => request.file ? patch(current) : { kind: 'files', files })
  const resolve = vi.fn<Props['resolve']>(async () => ({ referenceRange: { base, head: base } } as WorkbenchStats))
  const media = { fetchFileImage: vi.fn(), fetchRevImage: vi.fn(), fetchRevisionBlame: vi.fn() }
  const show = (overrides: Partial<Props> = {}) => act(async () => root.render(createElement(SubmoduleComparison, {
    t, frame, previewCache, base: 'main', worktrees: [{ path: frame.root, branch: 'main', head: base }],
    resolve, media, read, gen: 1, palette: 'github-dark', wrap: false, renderActions: undefined, ...overrides,
  })))
  return { previewCache, read, resolve, media, show, change: () => { current = 'fresh text' } }
}

it('restores the exact file and patch synchronously, then refreshes each once after verification', async () => {
  const ui = fixture()
  await ui.show()
  await act(async () => document.querySelector<HTMLButtonElement>(`button[title="${file}"]`)!.click())
  await act(async () => root.render(null))
  ui.read.mockClear()
  ui.change()
  await ui.show({ previewOnly: true })
  expect(document.querySelector('button[aria-pressed=true]')?.getAttribute('title')).toBe(file)
  expect(document.querySelector('pre')?.textContent).toContain('cached text')
  expect(ui.read).not.toHaveBeenCalled()
  expect(ui.resolve).not.toHaveBeenCalled()
  await ui.show({ previewOnly: false, gen: 2 })
  expect(ui.read.mock.calls.map(([, request]) => request.file).sort()).toEqual([file, undefined])
  expect(document.querySelector('pre')?.textContent).toContain('fresh text')
  await ui.show({ gen: 3 })
  expect(ui.read).toHaveBeenCalledTimes(4)
})

it('previews a previously resolved ref without querying it and never reads the old SHA when it moves', async () => {
  const ui = fixture()
  await ui.show({ worktrees: [] })
  await act(async () => root.render(null))
  ui.read.mockClear()
  ui.resolve.mockClear()
  await ui.show({ worktrees: [], previewOnly: true })
  expect(document.querySelector('pre')?.textContent).toContain('cached text')
  expect(ui.read).not.toHaveBeenCalled()
  expect(ui.resolve).not.toHaveBeenCalled()
  const next = 'b'.repeat(40)
  ui.change()
  ui.resolve.mockResolvedValue({ referenceRange: { base: next, head: next } } as WorkbenchStats)
  await ui.show({ worktrees: [] })
  expect(ui.resolve).toHaveBeenCalledOnce()
  expect(ui.read.mock.calls.map(([, request]) => request.base)).toEqual([next, next])
  expect(document.querySelector('pre')?.textContent).toContain('fresh text')
})

it('does not start image or other reads for a cached binary file while verifying', async () => {
  const ui = fixture()
  ui.previewCache.put(parentRoot, range, { kind: 'files', files })
  ui.previewCache.put(parentRoot, { ...range, file }, { kind: 'binary' })
  await ui.show({ previewOnly: true })
  expect(document.body.textContent).toContain(en.binaryFile)
  expect(ui.read).not.toHaveBeenCalled()
  expect(ui.media.fetchFileImage).not.toHaveBeenCalled()
  expect(ui.media.fetchRevImage).not.toHaveBeenCalled()
  expect(ui.previewCache.size()).toBe(2)
})

it('ignores late responses from a retired checkout and leaves the cache empty', async () => {
  const ui = fixture()
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  ui.read.mockImplementationOnce(async () => { await wait; return { kind: 'files', files } })
  await ui.show()
  await ui.show({ previewOnly: true })
  await act(async () => { release() })
  expect(ui.read.mock.calls[0]![2].aborted).toBe(true)
  expect(ui.read).toHaveBeenCalledOnce()
  expect(ui.previewCache.size()).toBe(0)
  expect(document.querySelector('button[aria-pressed=true]')).toBeNull()
})

it('replaces a cached patch with an explicit failed read and never resurrects it', async () => {
  const ui = fixture()
  await ui.show()
  await act(async () => root.render(null))
  await ui.show({ previewOnly: true })
  expect(document.querySelector('pre')?.textContent).toContain('cached text')
  ui.read.mockImplementation(async (_, request) => {
    if (request.file) throw Error('missing checkout')
    return { kind: 'files', files }
  })
  await ui.show()
  expect(document.querySelector('pre')).toBeNull()
  expect(document.body.textContent).toContain(en.submoduleUnavailable)
  await ui.show({ previewOnly: true })
  expect(document.querySelector('pre')).toBeNull()
})
