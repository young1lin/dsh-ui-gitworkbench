// @vitest-environment happy-dom
import { EditorView } from '@codemirror/view'
import { act, createElement, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FileActionsProvider } from '../src/client/FileActions.tsx'
import { FileBrowser } from '../src/client/FileBrowser.tsx'
import { AnnotationsPanel } from '../src/client/AnnotationsPanel.tsx'
import { AnnotationStore } from '../src/client/annotations.ts'
import { en, zh } from '../src/client/locales.ts'
import { NO_PLACE } from '../src/client/files-place.ts'
import { NO_IGNORED_READS, rememberDir } from '../src/client/ignored-cache.ts'
import type { FileSides, Translate } from '../src/client/git-workbench-types.ts'
import type { WorktreeFrame } from '../src/workbench-change.ts'

vi.mock('../src/client/GitWorkbenchPanel.module.css', () => ({ default: {} }))

let root: Root
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const row = (path: string) => document.querySelector<HTMLButtonElement>('[data-gs-part="fileTree"] button[title="' + path + '"]')!
const click = (button: HTMLElement) => act(async () => { button.click() })
const scope = '/repo/backend'
const update = (paths: string[] | null): WorktreeFrame => ({ type: 'change', change: { paths, metadata: false } })

async function browser({ open = null, query = '', hints = true, enabled = true, docked = false, t = key => key }: {
  open?: string | null; query?: string; hints?: boolean; enabled?: boolean; docked?: boolean; t?: Translate
} = {}) {
  const onOpenSubmodule = vi.fn()
  const onCancelSubmodule = vi.fn()
  const onPlace = vi.fn()
  const onDirtyChange = vi.fn()
  const annotations = new AnnotationStore()
  const fetchRepoTree = vi.fn(async () => ({ paths: ['backend', 'plain.txt', 'vendor/deep'], truncated: false }))
  const onTree = vi.fn()
  let listener: ((frame: WorktreeFrame) => void) | undefined
  const subscribeToChanges = vi.fn((_dir: string, notify: (frame: WorktreeFrame) => void) => {
    listener = notify
    notify({ type: 'ready' })
    return () => { listener = undefined }
  })
  const emit = (frame: WorktreeFrame) => act(async () => { listener?.(frame) })
  const fetchFileSides = vi.fn(async (_root: string | undefined, path: string): Promise<FileSides | null> => ({
    diff: '', diffSha: 'patch', binary: false, tooLarge: false, targetSha: 'a'.repeat(40),
    ...path === 'backend' ? { targetText: 'Subproject commit ' + 'a'.repeat(40) + '\n', submodule: true } : { targetText: 'text\n' },
  }))
  type Props = ComponentProps<typeof FileBrowser>
  const props: Props = {
    t, docked, statsPath: scope, palette: 'light', gen: 0, extraPaths: [], subscribeToChanges, onCancelSubmodule,
    treeStyle: undefined, treeRef: { current: null }, divider: null, wrap: false,
    place: { ...NO_PLACE, open, query }, onPlace, onDirtyChange,
    cached: {
      paths: ['backend', 'plain.txt', 'vendor/deep'], truncated: false,
      ignored: [], ignoredTruncated: false, children: NO_IGNORED_READS,
    },
    onTree, fetchRepoTree, fetchIgnoredDir: async () => null,
    fetchFileSides, writeChecked: vi.fn(), fetchBlame: vi.fn(), fetchFileImage: vi.fn(),
    onSaved: vi.fn(), onShowHistory: vi.fn(),
    ...enabled ? { onOpenSubmodule, submodulePaths: hints ? new Set(['backend', 'vendor/deep']) : undefined } : {},
  }
  const render = (overrides: Partial<Props> = {}) => act(async () => {
    root.render(createElement(FileActionsProvider, {
      children: [createElement(FileBrowser, { ...props, ...overrides, key: 'browser' }), createElement(AnnotationsPanel, { t, key: 'notes' })],
      t, sessionId: 'session', worktreePath: scope, repoRoot: scope, view: { kind: 'working' }, annotations,
      bridge: { getInput: () => null, resolve: vi.fn() }, draftActions: undefined, beforeAdd: vi.fn(), onAdded: vi.fn(),
    }))
  })
  await render()
  return { onOpenSubmodule, onCancelSubmodule, onPlace, onDirtyChange, fetchFileSides, fetchRepoTree, subscribeToChanges, emit, render, annotations, onTree, cached: props.cached }
}

it('opens a declared gitlink as a folder without using the parent file actions', async () => {
  const ui = await browser()
  const backend = row('backend')
  await click(backend)
  expect(ui.onOpenSubmodule).toHaveBeenCalledExactlyOnceWith('backend')
  expect(ui.onPlace).not.toHaveBeenCalled()
  expect(ui.fetchFileSides).not.toHaveBeenCalled()
  expect(backend.textContent).toContain('▸')
  expect(backend.parentElement!.querySelector('[aria-haspopup="menu"]')).toBeNull()
  expect(row('plain.txt').parentElement!.querySelector('[aria-haspopup="menu"]')).not.toBeNull()
})

it('passes the full repo-relative path from a search result', async () => {
  const ui = await browser({ query: 'deep' })
  await click(row('vendor/deep'))
  expect(ui.onOpenSubmodule).toHaveBeenCalledExactlyOnceWith('vendor/deep')
})

const scrollFiles = async (index: number) => {
  const list = document.querySelector<HTMLElement>('[data-gs-part="fileTree"] ul')!
  Object.defineProperty(list, 'clientHeight', { configurable: true, value: 240 })
  await act(async () => {
    list.scrollTop = index * 24
    list.dispatchEvent(new Event('scroll'))
  })
}
const drawnRows = () => document.querySelectorAll('[data-gs-part="fileTree"] ul li').length

it('opens files past the hundredth child without mounting an entire directory', async () => {
  const ui = await browser()
  const paths = Array.from({ length: 2_000 }, (_, i) => `src/${String(i).padStart(4, '0')}.ts`)
  await ui.render({ cached: { ...ui.cached, paths }, place: { ...NO_PLACE, expanded: ['src'] } })
  await scrollFiles(101)
  expect(row('src/0100.ts')).toBeTruthy()
  expect(drawnRows()).toBeLessThan(100)
  await scrollFiles(1991)
  expect(row('src/1999.ts')).toBeTruthy()
  expect(row('src/0100.ts')).toBeNull()
  await click(row('src/1999.ts'))
  expect(ui.onPlace).toHaveBeenCalledWith(expect.objectContaining({ open: 'src/1999.ts' }))
})

it('keeps every full-path match reachable, including a gitlink after the 300th result', async () => {
  const ui = await browser()
  const paths = Array.from({ length: 2_500 }, (_, i) => `src/deep/${String(i).padStart(4, '0')}.ts`)
  const cached = { ...ui.cached, paths: [...paths, 'vendor/deep'] }
  await ui.render({ cached, place: { ...NO_PLACE, query: 'DEEP' } })
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  await scrollFiles(300)
  expect(row('src/deep/0300.ts')).toBeTruthy()
  expect(drawnRows()).toBeLessThan(100)
  await scrollFiles(2491)
  expect(row('vendor/deep')).toBeTruthy()
  await click(row('vendor/deep'))
  expect(ui.onOpenSubmodule).toHaveBeenCalledExactlyOnceWith('vendor/deep')
  await ui.render({ cached, place: { ...NO_PLACE, query: 'src/deep/000' } })
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  expect(row('vendor/deep')).toBeNull()
  expect(row('src/deep/0000.ts')).toBeTruthy()
})

it('replaces an unfinished search and windows a result set smaller than the diff threshold', async () => {
  const ui = await browser()
  const paths = Array.from({ length: 319 }, (_, i) => `src/${String(i).padStart(3, '0')}.ts`)
  const cached = { ...ui.cached, paths: [...paths, 'backend'] }
  await ui.render({ cached, place: { ...NO_PLACE, query: 'backend' } })
  expect(row('backend')).toBeNull()
  await ui.render({ cached, place: { ...NO_PLACE, query: '.ts' } })
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  expect(row('backend')).toBeNull()
  expect(row('src/000.ts')).toBeTruthy()
  expect(drawnRows()).toBeLessThan(100)
  await scrollFiles(309)
  expect(row('src/318.ts')).toBeTruthy()
  expect(row('src/000.ts')).toBeNull()
  await ui.render({ cached, place: NO_PLACE })
  expect(row('backend')).toBeTruthy()
})

it('preserves lazy ignored paths and their labels in both windows', async () => {
  const ui = await browser()
  const entries = Array.from({ length: 150 }, (_, i) => ({ name: `entry-${String(i).padStart(3, '0')}`, dir: false }))
  const children = rememberDir(NO_IGNORED_READS, 'generated', { entries, truncated: false }, new Set())
  const cached = { ...ui.cached, paths: ['README.md'], ignored: ['generated/'], children }
  const place = { ...NO_PLACE, expanded: ['generated'] }
  await ui.render({ cached, place })
  await scrollFiles(142)
  const title = 'generated/entry-149 — filesIgnored'
  expect(row(title)).toBeTruthy()
  await ui.render({ cached, place: { ...place, query: 'GENERATED/entry' } })
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  await scrollFiles(140)
  expect(row(title).textContent).toContain('generated/entry-149')
  await click(row(title))
  expect(ui.onPlace).toHaveBeenCalledWith(expect.objectContaining({ open: 'generated/entry-149' }))
})

it.each([true, false])('offers explicit navigation for a restored gitlink, hints=%s', async hints => {
  const ui = await browser({ open: 'backend', hints, docked: true })
  expect(ui.onOpenSubmodule).not.toHaveBeenCalled()
  const view = document.querySelector('[data-gs-part="fileView"]')!
  expect(view.textContent).not.toContain('Subproject commit')
  expect(view.querySelector('.cm-editor')).toBeNull()
  expect(view.querySelector('[aria-haspopup="menu"]')).toBeNull()
  expect(row('backend').parentElement!.querySelector('[aria-haspopup="menu"]')).toBeNull()
  expect(ui.fetchFileSides).toHaveBeenCalledTimes(1)
  const action = Array.from(view.querySelectorAll('button')).find(button => button.textContent === 'openSubmodule')
  expect(action).toBeDefined()
  await click(action!)
  expect(ui.onOpenSubmodule).toHaveBeenCalledExactlyOnceWith('backend')
})

it('keeps the unsaved parent buffer until the outer leave guard accepts navigation', async () => {
  const ui = await browser({ open: 'plain.txt' })
  const editor = EditorView.findFromDOM(document.querySelector('.cm-editor')!)!
  await act(async () => { editor.dispatch({ changes: { from: 0, insert: 'draft ' } }) })
  expect(ui.onDirtyChange).toHaveBeenLastCalledWith(true)
  await click(row('backend'))
  expect(ui.onOpenSubmodule).toHaveBeenCalledExactlyOnceWith('backend')
  expect(ui.onPlace).not.toHaveBeenCalled()
  expect(ui.onDirtyChange).toHaveBeenLastCalledWith(true)
  expect(editor.state.doc.toString()).toContain('draft text')
})

it('keeps the read-only view when child navigation is unavailable', async () => {
  await browser({ open: 'backend', enabled: false })
  const editor = EditorView.findFromDOM(document.querySelector('.cm-editor')!)!
  expect(editor.state.readOnly).toBe(true)
  expect(editor.state.doc.toString()).toContain('Subproject commit')
})

it('cancels an older navigation when a later ordinary file wins', async () => {
  const ui = await browser()
  await click(row('backend'))
  await click(row('plain.txt'))
  expect(ui.onCancelSubmodule).toHaveBeenCalledOnce()
  expect(ui.onPlace).toHaveBeenCalledWith(expect.objectContaining({ open: 'plain.txt' }))
})

it('passes through a fresh gitlink confirmation instead of requesting it twice', async () => {
  const ui = await browser({ hints: false })
  await click(row('backend'))
  await ui.render({ place: ui.onPlace.mock.calls[0][0] })
  expect(ui.fetchFileSides).toHaveBeenCalledOnce()
  expect(ui.onOpenSubmodule).toHaveBeenCalledExactlyOnceWith('backend', true)
})

it('preserves cached path lists when reopening an unchanged checkout', async () => {
  const ui = await browser()
  const next = ui.onTree.mock.calls[0][0](ui.cached)
  expect(next.paths).toBe(ui.cached.paths)
  expect(next.ignored).toBe(ui.cached.ignored)
})

it('rereads the visible editor alone on a matching change and reloads the tree on a rename', async () => {
  const ui = await browser({ open: 'plain.txt' })
  await ui.emit({ type: 'ready' })
  await ui.emit(update(['other.txt']))
  await ui.emit({ type: 'change', change: { paths: [], metadata: true } })
  expect(ui.fetchRepoTree).toHaveBeenCalledOnce()
  expect(ui.fetchFileSides).toHaveBeenCalledOnce()
  ui.fetchFileSides.mockResolvedValueOnce({ targetText: 'external\n', targetSha: 'new', diff: '', diffSha: '', binary: false, tooLarge: false })
  await ui.emit(update(['plain.txt']))
  expect(ui.fetchFileSides).toHaveBeenCalledTimes(2)
  expect(ui.fetchFileSides).toHaveBeenLastCalledWith(scope, 'plain.txt', 'unstaged', expect.any(AbortSignal))
  expect(document.querySelector('.cm-content')!.textContent).toContain('external')
  expect(ui.fetchRepoTree).toHaveBeenCalledOnce()
  await ui.emit(update(null))
  expect(ui.fetchFileSides).toHaveBeenCalledTimes(3)
  expect(ui.fetchRepoTree).toHaveBeenCalledTimes(2)
  expect(ui.subscribeToChanges).toHaveBeenCalledOnce()
})

it('finishes the current tree and text reads before following a burst of filesystem changes once', async () => {
  const ui = await browser({ open: 'plain.txt' })
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  const tree = ui.fetchRepoTree.getMockImplementation()!
  const sides = ui.fetchFileSides.getMockImplementation()!
  ui.fetchRepoTree.mockImplementationOnce(async () => { await wait; return tree() })
  ui.fetchFileSides.mockImplementationOnce(async (...args) => { await wait; return sides(...args) })
  await ui.emit(update(null))
  for (let i = 0; i < 10; i++) await ui.emit(update(null))
  expect(ui.fetchRepoTree).toHaveBeenCalledTimes(2)
  expect(ui.fetchFileSides).toHaveBeenCalledTimes(2)
  await act(async () => { release() })
  expect(ui.fetchRepoTree).toHaveBeenCalledTimes(3)
  expect(ui.fetchFileSides).toHaveBeenCalledTimes(3)
  expect(ui.onTree).toHaveBeenCalledTimes(3)
  expect(document.querySelector('.cm-content')?.textContent).toContain('text')
})

it('preserves the local draft through remote edits and failed refreshes', async () => {
  const ui = await browser({ open: 'plain.txt' })
  const editor = EditorView.findFromDOM(document.querySelector('.cm-editor')!)!
  await act(async () => { editor.dispatch({ changes: { from: 0, insert: 'draft ' } }) })
  ui.fetchFileSides.mockResolvedValueOnce({ targetText: 'remote\n', targetSha: 'new', diff: '', diffSha: '', binary: false, tooLarge: false })
    .mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('read failed'))
  for (let i = 0; i < 3; i++) {
    await ui.emit(update(['plain.txt']))
    expect(document.querySelector('.cm-editor')).toBe(editor.dom)
    expect(editor.state.doc.toString()).toContain('draft text')
    expect(ui.onDirtyChange).toHaveBeenLastCalledWith(true)
  }
  expect(ui.fetchFileSides).toHaveBeenCalledTimes(4)
})

it('shows the new disk version after discarding a conflicting local draft', async () => {
  const ui = await browser({ open: 'plain.txt' })
  const editor = EditorView.findFromDOM(document.querySelector('.cm-editor')!)!
  await act(async () => { editor.dispatch({ changes: { from: 0, insert: 'draft ' } }) })
  ui.fetchFileSides.mockResolvedValue({ targetText: 'external\n', targetSha: 'new', diff: '', diffSha: '', binary: false, tooLarge: false })
  await ui.emit(update(['plain.txt']))
  expect(editor.state.doc.toString()).toContain('draft text')
  await click(document.querySelector<HTMLButtonElement>('button[aria-label="fileRevert"]')!)
  expect(editor.state.doc.toString()).toContain('external')
  expect(ui.onDirtyChange).toHaveBeenLastCalledWith(false)
})

it('does not show the old text under a new path while its read is pending', async () => {
  const ui = await browser({ open: 'plain.txt', hints: false })
  ui.fetchFileSides.mockImplementationOnce(() => new Promise(() => {}))
  await ui.render({ place: { ...NO_PLACE, open: 'vendor/deep' } })
  expect(document.querySelector('[data-gs-part="fileView"] .cm-editor')).toBeNull()
})

it('pauses subscriptions and reads when hidden, then catches up once', async () => {
  const ui = await browser({ open: 'plain.txt' })
  await ui.render({ visible: false })
  await ui.emit(update(null))
  await ui.render({ visible: false, gen: 1 })
  expect(ui.fetchFileSides).toHaveBeenCalledOnce()
  expect(ui.fetchRepoTree).toHaveBeenCalledOnce()
  await ui.render({ visible: true, gen: 1 })
  expect(ui.fetchFileSides).toHaveBeenCalledTimes(2)
  expect(ui.fetchRepoTree).toHaveBeenCalledTimes(2)
})

it.each([en, zh])('shows a translated cancel action for an unsaved child annotation', async dictionary => {
  const ui = await browser({ open: 'plain.txt', docked: true, t: key => dictionary[key] ?? key })
  const editor = EditorView.findFromDOM(document.querySelector('.cm-editor')!)!
  editor.contentDOM.blur()
  await act(async () => { editor.dispatch({ changes: { from: 0, insert: 'draft ' }, selection: { anchor: 0, head: 5 } }) })
  await click(document.querySelector<HTMLButtonElement>('button[aria-label="' + dictionary.annotationWrite + '"]')!)
  expect(ui.annotations.get('session').editing?.reference).toMatchObject({
    repository: scope, path: 'plain.txt', code: 'draft', displayedSnapshot: { unsaved: true },
  })
  const cancel = Array.from(document.querySelectorAll('button')).find(button => button.textContent === dictionary.discardCancel)
  expect(cancel).toBeDefined()
  await click(cancel!)
  expect(ui.annotations.get('session').editing).toBeNull()
})
