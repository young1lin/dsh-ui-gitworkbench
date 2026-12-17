// @vitest-environment happy-dom
import { getSearchQuery, openSearchPanel, SearchQuery, setSearchQuery } from '@codemirror/search'
import { EditorView } from '@codemirror/view'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CodeEditor } from '../src/client/CodeEditor.tsx'
import { DiffView } from '../src/client/DiffViews.tsx'

vi.mock('../src/client/GitWorkbenchPanel.module.css', () => ({ default: { findHit: 'hit', findHitCurrent: 'current' } }))

let root: Root
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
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

async function press(target: HTMLElement, key: string, other: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', {
    key, code: 'Key' + key.toUpperCase(), altKey: true, bubbles: true, cancelable: true, ...other,
  })
  // happy-dom reports every Alt key as AltGraph, including left Alt.
  const modifierState = event.getModifierState.bind(event)
  event.getModifierState = key => key === 'AltGraph' ? other.modifierAltGraph === true : modifierState(key)
  await act(async () => { target.dispatchEvent(event) })
  return event.defaultPrevented
}

const recount = () => act(async () => { await vi.advanceTimersByTimeAsync(200) })

it.each(['inline', 'external'] as const)('toggles search options in the %s panel and editor only while find is open', async mode => {
  const seat = document.createElement('div')
  document.body.append(seat)
  const onChange = vi.fn()
  await act(async () => root.render(createElement(CodeEditor, {
    value: 'dto DTO dtoId', original: '', paint: null, indent: '  ', ariaLabel: 'example.txt',
    onChange, onSave: vi.fn(), autoFocus: false, inlineDiff: mode === 'inline',
    panelHost: mode === 'external' ? { current: seat } : undefined,
  })))
  const view = EditorView.findFromDOM(document.querySelector('.cm-editor')!)!
  expect(await press(view.contentDOM, 'v')).toBe(false)
  await act(async () => {
    openSearchPanel(view)
    view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: 'dto', regexp: true, replace: 'model' })) })
  })
  const host = mode === 'external' ? seat : view.dom
  const field = (name: string) => host.querySelector<HTMLInputElement>('.cm-search input[name=' + name + ']')!
  const search = field('search')
  search.focus()
  expect(await press(search, 'c')).toBe(true)
  expect(field('case').checked).toBe(true)
  expect(field('case').getAttribute('aria-keyshortcuts')).toBe('Alt+C')
  expect(document.activeElement).toBe(search)
  expect(await press(search, 'c', { repeat: true })).toBe(true)
  expect(await press(search, 'v', { ctrlKey: true })).toBe(false)
  expect(await press(search, 'v', { modifierAltGraph: true })).toBe(false)
  expect(await press(search, 'v', { isComposing: true })).toBe(false)
  expect(await press(search, 'w')).toBe(false)
  expect(field('word').checked).toBe(false)
  view.focus()
  expect(await press(view.contentDOM, 'v')).toBe(true)
  expect(field('word').checked).toBe(true)
  expect(field('word').getAttribute('aria-keyshortcuts')).toBe('Alt+V')
  expect(getSearchQuery(view.state)).toMatchObject({
    search: 'dto', regexp: true, replace: 'model', caseSensitive: true, wholeWord: true,
  })
  await recount()
  expect(host.querySelector('.cm-gwSearchCount')!.textContent).toBe('1/1')
  expect(await press(field('replace'), 'c')).toBe(true)
  expect(field('case').checked).toBe(false)
  // Pasting from the context menu fires input before CodeMirror sees a
  // keyup or a change. A shortcut must keep both live field values.
  search.value = 'service'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  field('replace').value = 'model2'
  field('replace').dispatchEvent(new Event('input', { bubbles: true }))
  expect(await press(field('replace'), 'v')).toBe(true)
  expect(getSearchQuery(view.state)).toMatchObject({
    search: 'service', replace: 'model2', regexp: true, wholeWord: false,
  })
  expect(search.value).toBe('service')
  expect(onChange).not.toHaveBeenCalled()
})

it('updates the windowed diff controls, highlights and deferred count without eating other key combinations', async () => {
  await act(async () => root.render(createElement(DiffView, {
    segment: '@@ -1 +1 @@\n-DTO\n+dto dtoId\n', path: 'example.txt', palette: 'light', t: key => key, wrap: false,
  })))
  const pane = document.querySelector<HTMLElement>('pre')!
  expect(await press(pane, 'c')).toBe(false)
  await press(pane, 'f', { ctrlKey: true, altKey: false })
  const input = document.querySelector<HTMLInputElement>('[role=search] input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'dto')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await recount()
  const count = () => document.querySelector('[role=search] [aria-live]')!.textContent
  const button = (key: string) => document.querySelector<HTMLButtonElement>('[role=search] [aria-keyshortcuts="Alt+' + key + '"]')!
  expect(count()).toBe('1/3')
  const otherField = document.createElement('textarea')
  pane.parentElement!.append(otherField)
  expect(await press(otherField, 'c')).toBe(false)
  expect(await press(input, 'c', { shiftKey: true })).toBe(false)
  expect(await press(input, 'v', { metaKey: true })).toBe(false)
  expect(await press(input, 'c')).toBe(true)
  expect(await press(input, 'v')).toBe(true)
  expect(button('C').getAttribute('aria-pressed')).toBe('true')
  expect(button('V').getAttribute('aria-pressed')).toBe('true')
  expect(document.activeElement).toBe(input)
  expect(document.querySelectorAll('.hit,.current')).toHaveLength(1)
  await recount()
  expect(count()).toBe('1/1')
  await act(async () => button('C').click())
  await recount()
  expect(count()).toBe('1/2')
  expect(await press(pane, 'v')).toBe(true)
  await recount()
  expect(count()).toBe('1/3')
})
