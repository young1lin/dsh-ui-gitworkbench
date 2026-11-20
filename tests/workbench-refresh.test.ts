// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GitWorkbenchPanel, type WorkbenchProps } from '../src/client/GitWorkbenchPanel.tsx'
import type { GitFile, Translate, WorkbenchStats, WorktreeBinding, WorktreeStatus } from '../src/client/git-workbench-types.ts'
import { en } from '../src/client/locales.ts'
import { MIN_AUTO_INTERVAL_MS, REFRESH_BATCH_MS, WorkbenchQuery } from '../src/client/workbench-query.ts'
import type { WorktreeFrame } from '../src/workbench-change.ts'

vi.mock('../src/client/GitWorkbenchPanel.module.css', () => ({ default: {} }))
vi.mock('../src/client/highlight.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/client/highlight.ts')>(), warmHighlighter: vi.fn(),
}))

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

const path = 'C:/repo'
const branch = 'feature/example-workbench-change'
const main: GitFile = { path: 'main.go', status: 'modified', addedLines: 1, deletedLines: 1, binary: false, unstaged: true }
const stats = (files: readonly GitFile[], ahead = 0): WorkbenchStats => ({
  worktreePath: path, repoRoot: path, branch, files, diff: '', commits: [],
  ahead, behind: 0, detached: false, modifiedFiles: files.length, addedFiles: 0, deletedFiles: 0,
  addedLines: files.length, deletedLines: files.length,
})
const t: Translate = (key, vars = {}) => en[key].replace(/\{(\w+)\}/g, (match, field) => String(vars[field] ?? match))
const content = (id: string) => document.getElementById(id)!.textContent
const click = (button: HTMLElement) => act(async () => { button.click() })
const advance = (ms = REFRESH_BATCH_MS) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

function fixture(initialAhead = 0, initialFiles: readonly GitFile[] = []) {
  let files = initialFiles
  let text = 'first_revision'
  let ahead = initialAhead
  let binding: WorktreeBinding | null = null
  let visible = true
  const statsQuery = new WorkbenchQuery<WorkbenchStats>()
  const worktreeQuery = new WorkbenchQuery<WorktreeStatus>()
  const listeners = new Map<(frame: WorktreeFrame) => void, string>()
  const emit = (frame: WorktreeFrame, scope = path) => act(async () => {
    for (const [notify, target] of listeners) if (target === scope) notify(frame)
  })
  const change = (paths: readonly string[] | null, metadata = false) => emit({ type: 'change', change: { paths, metadata } })
  const openDock = vi.fn(() => true)
  const fetchStats = vi.fn<WorkbenchProps['fetchStats']>(async () => stats(files, ahead))
  const fetchWorktreeStatus = vi.fn<WorkbenchProps['fetchWorktreeStatus']>(async () => ({
    binding, branches: [branch], branchesTruncated: false, remoteBranches: [], remoteBranchesTruncated: false,
    mainWorktreePath: path, repoRoot: path, worktrees: [{ path, branch, head: 'abc123' }],
  }))
  const fetchCommits = vi.fn(async () => ({ commits: [], hasMore: false }))
  const runGitOp = vi.fn<WorkbenchProps['runGitOp']>(async op => {
    if (op === 'discardFile') files = []
    if (op === 'push') ahead = 0
    return { ok: true }
  })
  const fetchFileSides = vi.fn(async () => {
    const diff = `diff --git a/main.go b/main.go\n--- a/main.go\n+++ b/main.go\n@@ -1 +1 @@\n-original\n+${text}\n`
    return { diff, diffSha: text, targetText: text + '\n', targetSha: text, binary: false, tooLarge: false }
  })
  const reopenChanges = vi.fn()
  const props = {
    sessionId: 'session-a', t, statsQuery, worktreeQuery,
    useSessions: selector => selector({ byId: { 'session-a': { cwd: path } } }),
    subscribeToChanges: (scope, notify) => {
      listeners.set(notify, scope)
      notify({ type: 'ready' })
      return () => { listeners.delete(notify) }
    },
    reopenChanges, fetchStats, runGitOp, fetchWorktreeStatus,
    fetchDiscardPlan: async () => ({ kind: 'plan', plan: { effect: 'restore', irreversible: true } }),
    fetchSync: async () => ({ branch, ahead, behind: 0, upstream: `origin/${branch}`, hasRemote: true, detached: false }),
    fetchStyle: async () => null, fetchCommits, fetchFileDiff: async () => '', fetchFileSides,
  } as WorkbenchProps
  const render = () => act(async () => {
    root.render(createElement('div', null,
      createElement('div', { id: 'summary' }, createElement(GitWorkbenchPanel, { ...props, openDock })),
      createElement('div', { id: 'workbench' }, createElement(GitWorkbenchPanel, { ...props, dock: { visible, bindClose: () => () => {}, close: vi.fn() } })),
    ))
  })
  return {
    fetchStats, fetchWorktreeStatus, fetchCommits, fetchFileSides, openDock, reopenChanges, runGitOp, render, emit, change,
    start: async () => { await render(); await advance() },
    setText: (next: string) => { text = next },
    setFiles: (...next: GitFile[]) => { files = next },
    setBinding: (next: WorktreeBinding) => { binding = next },
    setVisible: (next: boolean) => { visible = next; return render() },
  }
}

it('updates both views after a write and after rollback', async () => {
  const app = fixture()
  await app.start()
  expect(app.fetchStats).toHaveBeenCalledOnce()
  expect(app.fetchWorktreeStatus).toHaveBeenCalledOnce()
  app.fetchStats.mockClear()
  app.fetchWorktreeStatus.mockClear()
  app.setFiles(main)
  await app.change([main.path])
  await app.change([main.path])
  await advance(MIN_AUTO_INTERVAL_MS)
  expect(app.fetchStats).toHaveBeenCalledOnce()
  expect(app.fetchWorktreeStatus).not.toHaveBeenCalled()
  expect(content('summary')).toContain('+1')
  expect(content('workbench')).toContain(main.path)
  await click(document.querySelector<HTMLButtonElement>(`button[aria-label="${en.discardAction} ${main.path}"]`)!)
  const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
    .find(button => button.textContent === en.discardConfirm)
  await click(confirm!)
  expect(app.runGitOp).toHaveBeenCalledWith('discardFile', path, { path: main.path, expectedEffect: 'restore' }, expect.any(AbortSignal))
  expect(content('workbench')).toContain(en['op.ok.discardFile'])
  expect(content('workbench')).not.toContain(main.path)
  expect(content('summary')).not.toContain('+1')
})

it('updates the selected diff when the file counts stay the same and ignores unrelated paths', async () => {
  const app = fixture(0, [main])
  await app.start()
  const buttons = Array.from(document.querySelectorAll<HTMLElement>('#workbench button'))
  const row = buttons.find(button => button.textContent?.includes(main.path) && !button.getAttribute('aria-label'))
  if (row !== undefined) await click(row)
  expect(content('workbench')).toContain('first_revision')
  app.fetchFileSides.mockClear()
  await app.change(['other.go'])
  await advance(MIN_AUTO_INTERVAL_MS)
  expect(app.fetchFileSides).not.toHaveBeenCalled()
  app.setText('second_revision')
  await app.change(['MAIN.go'])
  expect(app.fetchFileSides).toHaveBeenCalledOnce()
  expect(content('workbench')).toContain('second_revision')
  expect(content('summary')).toContain('+1')
})

it('refreshes after push and supersedes an older result', async () => {
  const app = fixture(6)
  await app.start()
  expect(content('summary')).toContain('↑6')
  app.fetchStats.mockClear()
  let finishRead!: (value: WorkbenchStats) => void
  app.fetchStats.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve }))
  await app.change(null, true)
  await advance(MIN_AUTO_INTERVAL_MS)
  expect(app.fetchStats).toHaveBeenCalledOnce()
  await app.change(null, true)
  const more = document.querySelector<HTMLButtonElement>(`#workbench button[aria-label="${en.dockMore}"]`)!
  await act(async () => {
    more.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  const push = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
    .find(item => item.querySelector('span')?.textContent === en.push)
  expect(push?.textContent).toBe(`${en.push}6`)
  await click(push!)
  expect(app.runGitOp).toHaveBeenCalledExactlyOnceWith('push', path, {}, expect.any(AbortSignal))
  expect(content('workbench')).toContain(en['op.ok.push'])
  expect(content('summary')).not.toContain('↑6')
  expect(app.fetchStats.mock.calls[0]![1].aborted).toBe(true)
  await act(async () => { finishRead(stats([], 6)) })
  await advance(MIN_AUTO_INTERVAL_MS * 2)
  expect(app.fetchStats).toHaveBeenCalledTimes(2)
  expect(content('summary')).not.toContain('↑6')
})

it('revalidates when branch controls open and when a retained tab becomes visible', async () => {
  const app = fixture()
  await app.start()
  app.setFiles(main)
  const chip = document.querySelector<HTMLButtonElement>(`button[aria-label="${en.repositoryMenu}"]`)!
  expect(chip.title).toContain(branch)
  app.fetchStats.mockClear()
  app.fetchCommits.mockClear()
  await click(chip)
  expect(app.fetchStats).toHaveBeenCalledExactlyOnceWith(path, expect.any(AbortSignal), true)
  expect(app.fetchCommits).not.toHaveBeenCalled()
  expect(content('workbench')).toContain(main.path)
  await click(chip)
  app.setFiles()
  await click(document.querySelector<HTMLButtonElement>('#summary button')!)
  expect(app.openDock).toHaveBeenCalledWith('session-a')
  expect(content('workbench')).not.toContain(main.path)
  await app.setVisible(false)
  app.fetchStats.mockClear()
  await advance(60_000)
  expect(app.fetchStats).not.toHaveBeenCalled()
  app.setFiles(main)
  await app.setVisible(true)
  await advance()
  expect(app.fetchStats).toHaveBeenCalledOnce()
  expect(content('workbench')).toContain(main.path)
})

it('reconciles a missed write when the change stream reopens', async () => {
  const app = fixture()
  await app.start()
  app.setFiles(main)
  await advance(60_000)
  expect(app.fetchStats).toHaveBeenCalledOnce()
  await app.emit({ type: 'ready' })
  await advance()
  expect(app.fetchStats).toHaveBeenCalledTimes(2)
  expect(content('workbench')).toContain(main.path)
})

it('follows worktree binding changes while the dock is closed', async () => {
  const app = fixture()
  await app.start()
  await app.setVisible(false)
  const bound = `${path}/.agents/worktrees/fixture`
  app.setBinding({ repoRoot: path, worktreePath: bound, name: 'fixture', enteredAt: '2026-11-19T00:00:00Z' })
  await app.emit({ type: 'bindings' })
  await advance(MIN_AUTO_INTERVAL_MS + REFRESH_BATCH_MS)
  await advance()
  expect(content('summary')).toContain('fixture')
  expect(app.fetchStats).toHaveBeenLastCalledWith(bound, expect.any(AbortSignal), false)
})

it('rechecks and attempts to reopen an unavailable watcher on focus', async () => {
  const app = fixture()
  await app.start()
  app.setFiles(main)
  app.fetchStats.mockClear()
  await act(async () => { window.dispatchEvent(new window.Event('focus')) })
  await advance(MIN_AUTO_INTERVAL_MS)
  expect(app.reopenChanges).toHaveBeenCalledWith(path)
  expect(app.fetchStats).toHaveBeenCalledOnce()
  expect(content('workbench')).toContain(main.path)
})
