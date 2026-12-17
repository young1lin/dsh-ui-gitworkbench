// @vitest-environment happy-dom
import { EditorView } from '@codemirror/view'
import { act, createElement, Profiler, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SideBySideView } from '../src/client/DiffViews.tsx'
import { SidePreviewCache } from '../src/client/side-preview-cache.ts'
import type { FileSides } from '../src/client/git-workbench-types.ts'

vi.mock('../src/client/GitWorkbenchPanel.module.css', () => ({ default: {} }))
vi.mock('../src/client/highlight.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/client/highlight.ts')>(), warmHighlighter: vi.fn(),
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

const file = (text: string): FileSides => ({
  diff: `diff --git a/file.go b/file.go\n--- a/file.go\n+++ b/file.go\n@@ -1 +1 @@\n-original\n+${text}\n`,
  diffSha: 'diff-' + text, targetText: text + '\n', targetSha: 'blob-' + text, binary: false, tooLarge: false,
})

type Props = ComponentProps<typeof SideBySideView>
function fixture(verifyFile?: ConstructorParameters<typeof SidePreviewCache>[0]) {
  const previewCache = new SidePreviewCache(verifyFile)
  const fetchSides = vi.fn<Props['fetchSides']>(async () => file('remote_content'))
  const writeChecked = vi.fn(), onBlockAction = vi.fn(), onSelectionRead = vi.fn(), onNeedFallback = vi.fn()
  const onSaved = vi.fn(), onDirtyChange = vi.fn()
  const props: Props = {
    t: key => key, path: 'file.go', palette: 'github-dark', preferInline: true, wrap: false, previewCache,
    statsPath: '/backend', scopeKey: 'worktree', gen: 0, fallbackSegment: '', fallbackLoading: false,
    phantomListed: false, fetchSides, writeChecked, onBlockAction, onSelectionRead, onNeedFallback, onSaved, onDirtyChange,
  }
  const render = async (overrides: Partial<Props> = {}, paints?: string[]) => act(async () => {
    const pane = createElement(SideBySideView, { ...props, ...overrides })
    root.render(paints ? createElement(Profiler, { id: 'diff', onRender: () => paints.push(visible()) }, pane) : pane)
  })
  return { previewCache, fetchSides, writeChecked, onBlockAction, onSelectionRead, onNeedFallback, onSaved, onDirtyChange, render }
}
const visible = () => document.body.textContent
const editor = () => document.querySelector('.cm-editor')
const view = () => EditorView.findFromDOM(editor()!)!
const button = (label: string) => Array.from(document.querySelectorAll('button'))
  .find(el => el.textContent === label || el.getAttribute('aria-label') === label)!

function returning(payload = file('cached')) {
  const check = Promise.withResolvers<boolean>()
  const full = Promise.withResolvers<FileSides | null>()
  const verify = vi.fn(() => check.promise)
  const ui = fixture(verify)
  ui.previewCache.put('/backend', 'file.go', 'unstaged', payload)
  ui.fetchSides.mockReturnValueOnce(full.promise)
  return { ...ui, check, full, verify }
}

it('edits only after both checkout and file checks, preserving a guarded draft over a late changed patch', async () => {
  const ui = returning()
  await ui.render({ previewOnly: true })
  expect(ui.verify).not.toHaveBeenCalled()
  await ui.render()
  expect(ui.fetchSides).toHaveBeenCalledOnce()
  expect(ui.verify).toHaveBeenCalledExactlyOnceWith('/backend', 'file.go', 'blob-cached', expect.any(AbortSignal))
  expect(view().state.readOnly).toBe(true)
  await act(async () => { ui.check.resolve(true) })
  expect(view().state.readOnly).toBe(false)
  await act(async () => { view().dispatch({ changes: { from: 0, insert: 'local_' } }) })
  expect(ui.onDirtyChange).toHaveBeenLastCalledWith(true)
  await act(async () => button('tabStaged').click())
  expect(document.querySelector('[role=alertdialog]')).toBeTruthy()
  await act(async () => button('unsavedStay').click())
  await act(async () => { ui.full.resolve(file('another_writer')) })
  expect(view().state.doc.toString()).toBe('local_cached\n')
  expect(visible()).toContain('staleTitle')
  expect(ui.onDirtyChange).toHaveBeenLastCalledWith(true)
  expect(ui.previewCache.get('/backend', 'file.go', 'unstaged')?.targetText).toBe('another_writer\n')
})

it('does not enable block operations until the index side is fresh', async () => {
  const ui = returning()
  await ui.render({ preferInline: false })
  await act(async () => { ui.check.resolve(true) })
  const cell = document.querySelector('[data-block] [data-quote-side="new"]')!
  await act(async () => { cell.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })) })
  expect(button('blockStage').disabled).toBe(true)
  expect(button('blockDiscard').disabled).toBe(true)
  await act(async () => { ui.full.resolve({ ...file('cached'), diffSha: 'fresh-patch' }) })
  expect(button('blockStage').disabled).toBe(false)
  expect(button('blockDiscard').disabled).toBe(false)
  await act(async () => button('blockStage').click())
  expect(ui.onBlockAction).toHaveBeenCalledWith('stage', expect.objectContaining({ diffSha: 'fresh-patch' }))
})

it.each(['success', 'null', 'error'] as const)('keeps early edits and their checked save basis after a late %s', async outcome => {
  const ui = returning()
  await ui.render()
  await act(async () => { ui.check.resolve(true) })
  expect(view().state.readOnly).toBe(false)
  await act(async () => { view().dispatch({ changes: { from: 0, insert: 'local_' } }) })
  await act(async () => {
    if (outcome === 'error') ui.full.reject(new Error('unavailable'))
    else ui.full.resolve(outcome === 'null' ? null : file('cached'))
  })
  expect(ui.onNeedFallback).not.toHaveBeenCalled()
  expect(ui.onDirtyChange).toHaveBeenLastCalledWith(true)
  expect(view().state.doc.toString()).toBe('local_cached\n')
  ui.writeChecked.mockResolvedValue({ ok: true, sha: 'saved' })
  await act(async () => { editor()!.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true })) })
  expect(ui.writeChecked).toHaveBeenCalledExactlyOnceWith('/backend', 'file.go', 'local_cached\n', 'blob-cached', expect.any(AbortSignal))
})

it('ignores a positive file check after the full answer has won and editing has begun', async () => {
  const ui = returning()
  await ui.render()
  expect(ui.verify).toHaveBeenCalledOnce()
  await act(async () => { ui.full.resolve(file('fresh')) })
  await act(async () => { view().dispatch({ changes: { from: 0, insert: 'local_' } }) })
  await act(async () => { ui.check.resolve(true) })
  expect(view().state.doc.toString()).toBe('local_fresh\n')
  expect(visible()).not.toContain('staleTitle')
})

it('ignores a pre-save patch that returns after the early draft is saved', async () => {
  const ui = returning()
  await ui.render()
  await act(async () => { ui.check.resolve(true) })
  await act(async () => { view().dispatch({ changes: { from: 0, insert: 'local_' } }) })
  ui.writeChecked.mockResolvedValue({ ok: true, sha: 'blob-local_cached' })
  await act(async () => { editor()!.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true })) })
  expect(ui.onSaved).toHaveBeenCalledOnce()
  await act(async () => { ui.full.resolve(file('cached')) })
  expect(view().state.doc.toString()).toBe('local_cached\n')
  expect(ui.onDirtyChange).toHaveBeenLastCalledWith(false)
  ui.fetchSides.mockResolvedValueOnce(file('local_cached'))
  await ui.render({ gen: 1 })
  expect(ui.fetchSides).toHaveBeenCalledTimes(2)
  expect(view().state.doc.toString()).toBe('local_cached\n')
})

it.each([{ binary: true }, { tooLarge: true }])('keeps the draft visible if another writer changes the file to %j', async flags => {
  const ui = returning()
  await ui.render()
  await act(async () => { ui.check.resolve(true) })
  await act(async () => { view().dispatch({ changes: { from: 0, insert: 'local_' } }) })
  await act(async () => { ui.full.resolve({ ...file('other'), ...flags, diff: '', targetText: '' }) })
  expect(view().state.doc.toString()).toBe('local_cached\n')
  expect(ui.onDirtyChange).toHaveBeenLastCalledWith(true)
  expect(button('staleOverwrite').disabled).toBe(true)
})

it('does not rebase a new session on an old save after leaving and revisiting the same module', async () => {
  const ui = returning()
  const save = Promise.withResolvers<{ ok: true; sha: string }>()
  ui.writeChecked.mockReturnValue(save.promise)
  await ui.render()
  await act(async () => { ui.check.resolve(true) })
  await act(async () => { view().dispatch({ changes: { from: 0, insert: 'local_' } }) })
  await act(async () => { editor()!.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true })) })
  await ui.render({ statsPath: '/other' })
  await ui.render()
  await act(async () => { save.resolve({ ok: true, sha: 'saved' }) })
  expect(ui.onSaved).not.toHaveBeenCalled()
  expect(ui.onDirtyChange).toHaveBeenLastCalledWith(false)
})

it.each([false, 'error'])('stays read-only after a file check returns %s until fresh content arrives', async result => {
  const ui = returning()
  await ui.render()
  expect(ui.verify).toHaveBeenCalledOnce()
  await act(async () => {
    if (result === false) ui.check.resolve(false)
    else ui.check.reject(new Error('offline'))
  })
  expect(view().state.readOnly).toBe(true)
  await act(async () => { ui.full.resolve(file('fresh')) })
  expect(view().state.doc.toString()).toBe('fresh\n')
  expect(view().state.readOnly).toBe(false)
})

it.each([{ statsPath: '/other' }, { scopeKey: 'new-checkout' }, { path: 'another.go' }])('ignores late checks after switching to %j', async next => {
  const ui = returning()
  await ui.render()
  expect(ui.verify).toHaveBeenCalledOnce()
  await ui.render(next)
  await act(async () => { ui.check.resolve(true); ui.full.resolve(file('expired')) })
  expect(view().state.doc.toString()).toBe('remote_content\n')
  expect(ui.onDirtyChange).toHaveBeenLastCalledWith(false)
})

it('never verifies a staged preview or lets a late unstaged check arm it', async () => {
  const ui = returning()
  ui.previewCache.put('/backend', 'file.go', 'staged', file('index'))
  ui.fetchSides.mockReturnValueOnce(new Promise(() => {}))
  await ui.render()
  await act(async () => button('tabStaged').click())
  await act(async () => { ui.check.resolve(true); ui.full.resolve(file('expired')) })
  expect(ui.verify).toHaveBeenCalledOnce()
  expect(view().state.doc.toString()).toBe('index\n')
  expect(view().state.readOnly).toBe(true)
})

it.each([{ binary: true }, { submodule: true as const }, { lossyEncoding: true }, { targetSha: '' }, { targetText: 'a\r\nb\n' }, { targetText: 'a\r' }])('skips file checks for uneditable snapshots %j', async flags => {
  const ui = returning({ ...file('cached'), ...flags })
  await ui.render()
  expect(ui.verify).not.toHaveBeenCalled()
  expect(ui.fetchSides).toHaveBeenCalledOnce()
  expect(document.querySelector('[data-editable]')).toBeNull()
})

it('shows the exact last patch while checking, then keeps it until one fresh response lands', async () => {
  const ui = fixture()
  await ui.render()
  expect(visible()).toContain('remote_content')
  await act(async () => root.render(null))
  const next = Promise.withResolvers<FileSides>()
  ui.fetchSides.mockClear().mockReturnValue(next.promise)
  await ui.render({ previewOnly: true })
  expect(visible()).toContain('remote_content')
  expect(ui.fetchSides).not.toHaveBeenCalled()
  expect(document.querySelector('[data-editable], button[aria-label=blockStage], button[aria-label=editFile]')).toBeNull()
  await act(async () => { editor()!.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true })) })
  expect(ui.writeChecked).not.toHaveBeenCalled()
  expect(ui.onBlockAction).not.toHaveBeenCalled()
  await ui.render({ previewOnly: false, gen: 1 })
  expect(visible()).toContain('remote_content')
  expect(ui.fetchSides).toHaveBeenCalledOnce()
  await act(async () => { next.resolve(file('verified_content')) })
  expect(visible()).toContain('verified_content')
  expect(visible()).not.toContain('remote_content')
  expect(document.querySelector('[data-editable]')).toBeTruthy()
})

it('never caches draft text or paints an old file in another checkout, including on a late response', async () => {
  const ui = fixture()
  await ui.render()
  const view = EditorView.findFromDOM(editor()!)!
  await act(async () => { view.dispatch({ changes: { from: 0, insert: 'unsaved' } }) })
  expect(visible()).toContain('unsaved')
  const old = Promise.withResolvers<FileSides>()
  ui.fetchSides.mockReturnValueOnce(old.promise)
  await ui.render({ gen: 1 })
  const signal = ui.fetchSides.mock.calls.at(-1)![3]
  await ui.render({ statsPath: '/frontend', previewOnly: true })
  expect(signal.aborted).toBe(true)
  expect(visible()).not.toContain('remote_content')
  expect(visible()).not.toContain('unsaved')
  await act(async () => { old.resolve(file('outdated')) })
  await ui.render({ previewOnly: true })
  expect(visible()).toContain('remote_content')
  expect(visible()).not.toContain('unsaved')
  expect(visible()).not.toContain('outdated')
  await ui.render({ path: 'other.go', previewOnly: true })
  expect(visible()).not.toContain('remote_content')
  expect(ui.fetchSides).toHaveBeenCalledTimes(2)
})

it('does not start nested readers while a gitlink is still being verified', async () => {
  const ui = fixture()
  ui.previewCache.put('/backend', 'file.go', 'unstaged', { ...file('gitlink'), submodule: true })
  await ui.render({ previewOnly: true })
  expect(ui.fetchSides).not.toHaveBeenCalled()
  expect(ui.onSelectionRead).not.toHaveBeenCalled()
})

it('does not refresh the new preview when a save from the previous module completes', async () => {
  const ui = fixture()
  const save = Promise.withResolvers<{ ok: true; sha: string }>()
  ui.writeChecked.mockReturnValue(save.promise)
  await ui.render()
  const view = EditorView.findFromDOM(editor()!)!
  await act(async () => { view.dispatch({ changes: { from: 0, insert: 'edit' } }) })
  await act(async () => { editor()!.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true })) })
  expect(ui.writeChecked).toHaveBeenCalledOnce()
  await ui.render({ statsPath: '/frontend', previewOnly: true })
  await act(async () => { save.resolve({ ok: true, sha: 'saved' }) })
  expect(ui.onSaved).not.toHaveBeenCalled()
  expect(ui.fetchSides).toHaveBeenCalledOnce()
})

it('paints the new checkout on the first split-view commit and ignores the previous fallback', async () => {
  const ui = fixture()
  const paints: string[] = []
  const old = Promise.withResolvers<FileSides | null>()
  const fresh = Promise.withResolvers<FileSides>()
  ui.fetchSides.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
  ui.previewCache.put('/backend', 'file.go', 'unstaged', file('backend_content'))
  ui.previewCache.put('/frontend', 'file.go', 'unstaged', file('frontend_content'))
  await ui.render({ preferInline: false }, paints)
  expect(paints[0]).toContain('backend_content')
  paints.length = 0
  await ui.render({ preferInline: false, statsPath: '/frontend', gen: 1 }, paints)
  expect(paints[0]).toContain('frontend_content')
  expect(paints.join('')).not.toContain('backend_content')
  await act(async () => { old.resolve(null) })
  expect(ui.onNeedFallback).not.toHaveBeenCalled()
  expect(visible()).toContain('frontend_content')
  expect(ui.fetchSides).toHaveBeenCalledTimes(2)
  await act(async () => { fresh.resolve(file('new_content')) })
  expect(visible()).toContain('new_content')
})
