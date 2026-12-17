// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { useHistoryList, type CommitsPage, type FetchCommits } from '../src/client/use-history-list.ts'
import type { GitCommit } from '../src/client/git-workbench-types.ts'

afterEach(() => vi.unstubAllGlobals())

it('retires pagination on navigation, close and unmount without letting late answers unlock a new page', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.createElement('div'))
  const page = (hash: string): CommitsPage => ({ commits: [{ hash } as GitCommit], hasMore: true })
  const waiting: { signal: AbortSignal; finish: (page: CommitsPage) => void }[] = []
  const fetchCommits: FetchCommits = async (dir, ref, skip, _limit, _filter, signal) => skip === 0
    ? page(dir + ref) : new Promise(finish => waiting.push({ signal, finish }))
  const dropSelection = vi.fn()
  let list!: ReturnType<typeof useHistoryList>
  function View({ statsPath, open, refName }: { statsPath: string; open: boolean; refName: string }) {
    list = useHistoryList({ statsPath, open, refName, gen: 0, fetchCommits, dropSelection })
    return null
  }
  const show = (statsPath: string, open = true, refName = 'main') => act(async () => {
    root.render(createElement(View, { statsPath, open, refName }))
  })
  const more = () => act(async () => { list.loadMoreCommits() })
  try {
    await show('A')
    await more()
    expect(list.loadingMore).toBe(true)
    await show('B')
    expect(waiting[0].signal.aborted).toBe(true)
    expect(list.loadingMore).toBe(false)
    await more()
    expect(waiting).toHaveLength(2)
    await act(async () => { waiting[0].finish(page('wrong')) })
    expect(list.loadingMore).toBe(true)
    await more()
    expect(waiting).toHaveLength(2)
    await act(async () => { waiting[1].finish(page('B2')) })
    expect(list.historyCommits.map(c => c.hash)).toEqual(['Bmain', 'B2'])
    await more()
    await show('B', true, 'release')
    expect(waiting[2].signal.aborted).toBe(true)
    await more()
    await show('B', false)
    expect(waiting[3].signal.aborted).toBe(true)
    await show('A')
    await more()
  } finally {
    await act(async () => { root.unmount() })
  }
  expect(waiting[4].signal.aborted).toBe(true)
})
