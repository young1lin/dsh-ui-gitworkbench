// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FileActionsProvider } from '../src/client/FileActions.tsx'
import { SubmoduleChanges, type FetchSubmoduleChanges, type SubmoduleMedia } from '../src/client/SubmoduleChanges.tsx'
import { AnnotationStore } from '../src/client/annotations.ts'
import type { ReferenceBridge, ReferenceInput } from '../src/client/file-reference.ts'
import type { Translate } from '../src/client/git-workbench-types.ts'
import { en } from '../src/client/locales.ts'
import type { SubmoduleRange } from '../src/submodule-contract.ts'

vi.mock('../src/client/GitWorkbenchPanel.module.css', () => ({ default: {} }))
vi.mock('../src/client/highlight.ts', async original => ({
  ...await original<typeof import('../src/client/highlight.ts')>(), warmHighlighter: vi.fn(),
}))

const base = 'a'.repeat(40)
const head = 'b'.repeat(40)
const parent = 'C:/repo'
const child = parent + '/apps/backend'
const path = 'src/report.ts'
const t: Translate = (key, vars = {}) => en[key].replace(/\{(\w+)\}/g, (part, name) => String(vars[name] ?? part))
const button = (name: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!
const menuItem = (name: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
  .find(item => item.textContent === name)!
const click = (el: HTMLElement) => act(async () => { el.click() })
const rightClick = () => act(async () => {
  document.querySelector(`button[title="${path}"]`)!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
})
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  root = createRoot(document.body.appendChild(document.createElement('div')))
})

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function mount(range: Partial<SubmoduleRange>, status = 'M', binary = false, files = [{ path, status }], initialFile?: string) {
  const annotations = new AnnotationStore()
  const insert = vi.fn<ReferenceInput['insertReference']>(() => true)
  const input = { insertReference: insert, focus: vi.fn() }
  const resolve = vi.fn<ReferenceBridge['resolve']>(async (root, request) => ({
    repoRoot: root, path: request.path, absolutePath: root + '/' + request.path, revisionPath: request.path,
    deleted: request.deleted, kind: 'file', revision: null, change: null, blob: null,
  }))
  const read: FetchSubmoduleChanges = async (_, request) => request.file === undefined
    ? { kind: 'files', files }
    : binary ? { kind: 'binary' } : { kind: 'diff', diff: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n` }
  const media = {
    fetchFileImage: vi.fn(async () => null), fetchRevImage: vi.fn(async () => null), fetchRevisionBlame: vi.fn(async () => []),
  } satisfies SubmoduleMedia
  const writeText = vi.fn(async () => undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const beforeAdd = vi.fn((act: () => void) => act())
  await act(async () => root.render(createElement(FileActionsProvider, {
    t, annotations, sessionId: 'session', worktreePath: parent, repoRoot: parent, view: null,
    bridge: { getInput: () => input, resolve }, draftActions: { captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }), insertText: vi.fn() },
    beforeAdd, onAdded: vi.fn(), children: createElement(SubmoduleChanges, {
      t, root: parent, range: { path: 'apps/backend', base, target: head, ...range }, gen: 0, read, media, initialFile, palette: 'github-dark', wrap: false,
    }),
  })))
  return { insert, resolve, beforeAdd, writeText, annotations, media }
}

it('opens the inner file menu by right-click and by button, copying paths within the child repository', async () => {
  const { writeText } = await mount({ target: null })
  await rightClick()
  expect(menuItem(en.fileCopyName)).toBeDefined()
  await click(menuItem(en.fileCopyName))
  await click(button(t('fileActionsFor', { path })))
  await click(menuItem(en.fileCopyRelative))
  await rightClick()
  await click(menuItem(en.fileCopyAbsolute))
  expect(writeText.mock.calls).toEqual([['report.ts'], [path], [child + '/' + path]])
})

it('renders action buttons only for mounted rows and reveals a restored file beyond the first window', async () => {
  const files = Array.from({ length: 600 }, (_, i) => ({ path: `src/case-${String(i).padStart(3, '0')}.ts`, status: 'M' }))
  const picked = 'src/case-550.ts'
  const { writeText } = await mount({ target: null }, 'M', false, files, picked)
  const list = document.querySelector(`[role="group"][aria-label="${en.submoduleFiles}"]`)!
  expect(list.querySelector('button[aria-pressed="true"]')?.getAttribute('title')).toBe(picked)
  expect(list.querySelectorAll('[aria-haspopup="menu"]').length).toBeLessThan(150)
  await click(list.querySelector<HTMLButtonElement>(`button[aria-label="${t('fileActionsFor', { path: picked })}"]`)!)
  await click(menuItem(en.fileCopyAbsolute))
  expect(writeText).toHaveBeenCalledWith(child + '/' + picked)
})

it.each([
  [{ target: null }, 'M', { kind: 'working' }],
  [{ base: '' }, 'A', { kind: 'commit', commit: head }],
  [{}, 'D', { kind: 'compare', base, head }],
] as const)('resolves chat files against the displayed range %j', async (range, status, view) => {
  const { resolve, beforeAdd, insert } = await mount(range, status)
  await rightClick()
  expect(menuItem(en.fileAddToChat)?.disabled).toBe(false)
  await click(menuItem(en.fileAddToChat))
  expect(resolve).toHaveBeenCalledExactlyOnceWith(child, { repoRoot: child, path, deleted: status === 'D', view }, expect.any(AbortSignal))
  expect(beforeAdd).toHaveBeenCalledOnce()
  expect(insert).toHaveBeenCalledOnce()
})

it('captures a hunk and annotation under the frozen child pair, with scoped revision blame', async () => {
  const { insert, annotations, media } = await mount({})
  expect(button(en.codeAddHunk)).not.toBeNull()
  await click(button(en.codeAddHunk))
  const metadata = { repository: child, path, absolutePath: child + '/' + path, view: { kind: 'compare', base, head } }
  const text = insert.mock.calls[0]![0].ref
  expect(JSON.parse(text.slice(text.indexOf('\n', 1) + 1, text.lastIndexOf('\n```')))).toMatchObject(metadata)
  await click(button(en.annotationWrite))
  expect(annotations.get('session').editing?.reference).toMatchObject(metadata)
  await click(button(en.blameToggle))
  await act(async () => { await vi.advanceTimersByTimeAsync(150) })
  for (const revision of [base, head]) expect(media.fetchRevisionBlame).toHaveBeenCalledWith(
    child, expect.objectContaining({ path, revision }), expect.any(AbortSignal))
})

it.each(['', null])('keeps path copying available when a deletion has no frozen target %s', async target => {
  const { resolve, writeText } = await mount({ target }, 'D')
  await rightClick()
  expect(menuItem(en.fileAddToChat)?.disabled).toBe(true)
  await click(menuItem(en.fileCopyAbsolute))
  expect(writeText).toHaveBeenCalledWith(child + '/' + path)
  expect(resolve).not.toHaveBeenCalled()
})

it.each([[null, 'M', null], [head, 'M', head], [null, 'D', base], ['', 'D', base]] as const)(
  'requests the child image from the visible side for target %s status %s', async (target, status, rev) => {
    const { media } = await mount({ target }, status, true)
    if (rev) expect(media.fetchRevImage).toHaveBeenCalledExactlyOnceWith(child, rev, path, expect.any(AbortSignal))
    else expect(media.fetchFileImage).toHaveBeenCalledExactlyOnceWith(child, path, expect.any(AbortSignal))
  })
