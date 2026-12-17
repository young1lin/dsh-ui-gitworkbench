// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SubmoduleChanges, type FetchSubmoduleChanges } from '../src/client/SubmoduleChanges.tsx'
import type { Translate } from '../src/client/git-workbench-types.ts'
import { en } from '../src/client/locales.ts'
import type { SubmoduleFile, SubmoduleRange } from '../src/submodule-contract.ts'

vi.mock('../src/client/GitWorkbenchPanel.module.css', () => ({ default: {} }))
vi.mock('../src/client/DiffViews.tsx', () => ({ DiffView: ({ segment }: { segment: string }) => createElement('pre', null, segment) }))

let root: Root
const range = { path: 'backend', base: 'a'.repeat(40), target: null }
const t: Translate = (key, vars = {}) => en[key].replace(/\{(\w+)\}/g, (part, key) => String(vars[key] ?? part))
const button = (title: string) => document.querySelector<HTMLButtonElement>(`button[title="${title}"]`)!
const click = (title: string) => act(async () => { button(title).click() })
const input = (text: string) => act(async () => {
  const field = document.querySelector('input')!
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, text)
  field.dispatchEvent(new Event('input', { bubbles: true }))
})

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  root = createRoot(document.body.appendChild(document.createElement('div')))
})

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

async function mount(files: readonly SubmoduleFile[], initialFile?: string) {
  const read = vi.fn<FetchSubmoduleChanges>(async (_, request) => request.file === undefined
    ? { kind: 'files', files: request.path === range.path ? files : [{ path: 'child.ts', status: 'A' }] }
    : { kind: 'diff', diff: `patch ${request.path}/${request.file}` })
  const renderActions = (module: SubmoduleRange, selected?: string, status?: string) =>
    createElement('button', { type: 'button', title: 'open-repository', 'data-selected': selected, 'data-status': status }, module.path)
  const render = (gen: number) => act(async () => root.render(createElement(SubmoduleChanges, {
    range, root: 'C:/repo', read, gen, t, palette: 'github-dark', wrap: false, renderActions, initialFile,
  })))
  await render(0)
  return { read, render }
}

it('keeps repository actions on an empty layer without issuing a fabricated comparison', async () => {
  const read = vi.fn<FetchSubmoduleChanges>()
  const renderActions = vi.fn((module: SubmoduleRange) => createElement('button', { title: 'open-repository' }, module.path))
  await act(async () => root.render(createElement(SubmoduleChanges, {
    t, root: 'C:/repo', range: null, emptyPath: 'backend', gen: 0, read, renderActions, palette: 'github-dark', wrap: false,
  })))
  expect(renderActions).toHaveBeenCalledWith({ path: 'backend', base: '', target: '' })
  expect(button('open-repository').textContent).toBe('backend')
  expect(document.body.textContent).toContain(t('submoduleNoChanges'))
  expect(read).not.toHaveBeenCalled()
})

it('groups 349 changes, compacts single branches and windows expanded rows', async () => {
  const files = Array.from({ length: 348 }, (_, i) => ({
    path: `server/src/part-${String(Math.floor(i / 6)).padStart(2, '0')}/case-${i % 6}.ts`, status: 'M',
  }))
  const { read } = await mount([{ path: 'README.md', status: '?' }, ...files])
  const folder = 'server/src'
  expect(button(folder)?.getAttribute('aria-expanded')).toBe('false')
  expect(button(folder).textContent).toContain('server/src')
  expect(button(folder).textContent).toContain('348')
  expect(button(folder).querySelector('svg')).not.toBeNull()
  expect(button('README.md').textContent).toContain('?')
  await click(folder)
  expect(button('server/src/part-00').textContent).toContain('part-00')
  expect(button(files[0]!.path).textContent).toContain('case-0.ts')
  expect(button(files[0]!.path).textContent).not.toContain('server/src')
  await click(t('collapseAll'))
  expect(button('server/src/part-00')).toBeNull()
  await click(t('expandAll'))
  const list = document.querySelector<HTMLElement>(`[aria-label="${t('submoduleFiles')}"]`)!
  expect(list.querySelectorAll('button').length).toBeLessThan(150)
  expect(button(files[347]!.path)).toBeNull()
  await act(async () => {
    list.scrollTop = 400 * 24
    list.dispatchEvent(new Event('scroll'))
  })
  expect(button(files[347]!.path)).not.toBeNull()
  expect(button(files[0]!.path)).toBeNull()
  expect(read.mock.calls.filter(([, request]) => request.file)).toHaveLength(1)
  expect(document.querySelector('[role="checkbox"]')).toBeNull()
})

it('reveals a filtered selection and preserves unrelated folds across refresh and hide/show', async () => {
  const selected = 'app/logic/Report.ts'
  const { render } = await mount([{ path: 'index.js', status: 'A' }, { path: selected, status: 'D' },
    { path: 'app/demo.ts', status: 'M' }, { path: 'lib/util.ts', status: 'A' }])
  await click(t('collapseAll'))
  await click(t('filterFiles'))
  await input('report logic')
  expect(button('app/logic').getAttribute('aria-expanded')).toBe('true')
  expect(button('index.js')).toBeNull()
  expect(button(selected).textContent).toContain('D')
  await click(selected)
  expect(button('open-repository').dataset.status).toBe('D')
  expect(document.querySelector('pre')?.textContent).toBe('patch backend/' + selected)
  await input('no-such-file')
  expect(document.body.textContent).toContain(t('filterNoMatch'))
  await click(t('filterFilesClear'))
  expect(button('app')?.getAttribute('aria-expanded')).toBe('true')
  expect(button('lib')?.getAttribute('aria-expanded')).toBe('false')
  const toggle = (label: string) => act(async () => { document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click() })
  await toggle(t('hideFileList'))
  expect(button(selected).closest('[hidden]')).not.toBeNull()
  expect(document.querySelector('pre')?.textContent).toBe('patch backend/' + selected)
  await toggle(t('showFileList'))
  await render(1)
  expect(button('lib')?.getAttribute('aria-expanded')).toBe('false')
  expect(button(selected).getAttribute('aria-pressed')).toBe('true')
})

it('uses the nested repository for header actions and restores the selected parent file on return', async () => {
  const nested = { ...range, path: 'backend/vendor/shared' }
  await mount([{ path: 'first.ts', status: 'M' }, { path: 'second.ts', status: 'A' },
    { path: 'vendor/shared', status: 'M', submodule: nested }])
  await click('second.ts')
  expect(button('open-repository').textContent).toBe('backend')
  await click('vendor/shared')
  expect(button('open-repository').textContent).toBe(nested.path)
  expect(document.querySelector('pre')?.textContent).toBe('patch backend/vendor/shared/child.ts')
  await act(async () => {
    Array.from(document.querySelectorAll('button')).find(button => button.textContent === t('submoduleBack'))!.click()
  })
  expect(button('second.ts').getAttribute('aria-pressed')).toBe('true')
  expect(document.querySelector('pre')?.textContent).toBe('patch backend/second.ts')
})

it.each([
  ['second.ts', 'backend', 'second.ts'],
  ['vendor/shared/child.ts', 'backend/vendor/shared', 'child.ts'],
  ['gone.ts', 'backend', 'first.ts'],
])('restores the selected internal file %s without requesting an unrelated patch', async (initial, module, file) => {
  const nested = { ...range, path: 'backend/vendor/shared' }
  const { read } = await mount([{ path: 'first.ts', status: 'M' }, { path: 'second.ts', status: 'A' },
    { path: 'vendor/shared', status: 'M', submodule: nested }], initial)
  expect(button('open-repository').textContent).toBe(module)
  expect(button('open-repository').dataset.selected).toBe(file)
  expect(document.querySelector('pre')?.textContent).toBe(`patch ${module}/${file}`)
  expect(read.mock.calls.filter(([, request]) => request.file)).toHaveLength(1)
})
