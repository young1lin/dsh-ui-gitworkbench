// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GitWorkbenchPanel, type WorkbenchProps } from '../src/client/GitWorkbenchPanel.tsx'
import type { GitCommit, GitFile, Translate, WorkbenchStats, WorktreeBinding, WorktreeStatus } from '../src/client/git-workbench-types.ts'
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
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const path = 'C:/repo'
const branch = 'feature/example-workbench-change'
const heldBranch = 'feature/other-worktree'
const otherRoot = `${path}/.agents/worktrees/other`
const main: GitFile = { path: 'main.go', status: 'modified', addedLines: 1, deletedLines: 1, binary: false, unstaged: true }
const stats = (files: readonly GitFile[], ahead = 0, root = path): WorkbenchStats => ({
  worktreePath: root, repoRoot: root, branch, files, diff: '', commits: [],
  ahead, behind: 0, detached: false, modifiedFiles: files.length, addedFiles: 0, deletedFiles: 0,
  addedLines: files.length, deletedLines: files.length,
})
const t: Translate = (key, vars = {}) => en[key].replace(/\{(\w+)\}/g, (match, field) => String(vars[field] ?? match))
const content = (id: string) => document.getElementById(id)!.textContent
const click = (button: HTMLElement) => act(async () => { button.click() })
const contextMenu = (element: HTMLElement) => act(async () => {
  element.dispatchEvent(new window.MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true }))
})
const buttonNamed = (root: ParentNode, label: string) => Array.from(root.querySelectorAll('button'))
  .find(button => button.textContent === label)!
const openMenu = (label: string) => act(async () => {
  document.querySelector<HTMLButtonElement>(`#workbench button[aria-label="${label}"]`)!
    .dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
})
const advance = (ms = REFRESH_BATCH_MS) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

function fixture(initialAhead = 0, initialFiles: readonly GitFile[] = []) {
  let files = initialFiles
  let text = 'first_revision'
  let ahead = initialAhead
  let binding: WorktreeBinding | null = null
  let bindingMissing = false
  let bindingInherited = false
  let visible = true
  const statsQuery = new WorkbenchQuery<WorkbenchStats>()
  const worktreeQuery = new WorkbenchQuery<WorktreeStatus>()
  const listeners = new Map<(frame: WorktreeFrame) => void, string>()
  const emit = (frame: WorktreeFrame, scope = path) => act(async () => {
    for (const [notify, target] of listeners) if (target === scope) notify(frame)
  })
  const change = (paths: readonly string[] | null, metadata = false) => emit({ type: 'change', change: { paths, metadata } })
  const openDock = vi.fn(() => true)
  const fetchStats = vi.fn<WorkbenchProps['fetchStats']>(async root => stats(files, ahead, root))
  const fetchWorktreeStatus = vi.fn<WorkbenchProps['fetchWorktreeStatus']>(async () => ({
    binding, bindingMissing, bindingInherited, branches: [branch, heldBranch, 'free-branch'], branchesTruncated: false, remoteBranches: [], remoteBranchesTruncated: false,
    mainWorktreePath: path, repoRoot: path, worktrees: [{ path, branch, head: 'abc123' }, { path: otherRoot, branch: heldBranch, head: 'def456' }],
  }))
  const fetchCommits = vi.fn<WorkbenchProps['fetchCommits']>(async () => ({ commits: [], hasMore: false }))
  const fetchCommitStats = vi.fn<WorkbenchProps['fetchCommitStats']>(async () => null)
  const fetchCompare = vi.fn<WorkbenchProps['fetchCompare']>(async () => null)
  const searchBranches = vi.fn<WorkbenchProps['searchBranches']>(async () => null)
  const clearMissingWorktreeBinding = vi.fn<WorkbenchProps['clearMissingWorktreeBinding']>(async () => {
    binding = null
    bindingMissing = false
    return true
  })
  const fetchFileDiff = vi.fn<WorkbenchProps['fetchFileDiff']>(async () => '')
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
    fetchStyle: async () => null, fetchCommits, fetchCommitStats, fetchCompare, searchBranches, clearMissingWorktreeBinding,
    fetchFileDiff, fetchFileSides,
  } as WorkbenchProps
  const render = () => act(async () => {
    root.render(createElement('div', null,
      createElement('div', { id: 'summary' }, createElement(GitWorkbenchPanel, { ...props, openDock })),
      createElement('div', { id: 'workbench' }, createElement(GitWorkbenchPanel, { ...props, dock: { visible, bindClose: () => () => {}, close: vi.fn() } })),
    ))
  })
  return {
    fetchStats, fetchWorktreeStatus, fetchCommits, fetchCommitStats, fetchCompare, searchBranches, clearMissingWorktreeBinding,
    fetchFileDiff, fetchFileSides, openDock, reopenChanges, runGitOp, render, emit, change,
    start: async () => { await render(); await advance() },
    setText: (next: string) => { text = next },
    setFiles: (...next: GitFile[]) => { files = next },
    setBinding: (next: WorktreeBinding, missing = false, inherited = false) => {
      binding = next
      bindingMissing = missing
      bindingInherited = inherited
    },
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

it('refreshes the retained Changes diff when the dock is on the file list', async () => {
  const app = fixture(0, [main])
  await app.start()
  expect(content('workbench')).toContain('first_revision')
  await click(document.querySelector<HTMLElement>(`#workbench button[aria-label="${en.dockBackFiles}"]`)!)
  expect(document.querySelector('#workbench [data-dock-page]')?.getAttribute('data-dock-page')).toBe('files')
  app.fetchFileSides.mockClear()
  app.setText('second_revision')
  await app.change([main.path])
  expect(app.fetchFileSides).toHaveBeenCalledOnce()
  expect(content('workbench')).toContain('second_revision')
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

it('keeps the wide log beside the new commit file list and loads a diff only after a file opens', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1400)
  const app = fixture()
  const newest: GitCommit = { hash: 'a'.repeat(40), subject: 'newest change', body: '', when: 'today' }
  const older: GitCommit = { hash: 'b'.repeat(40), subject: 'older change', body: '', when: 'yesterday' }
  app.fetchCommits.mockResolvedValue({ commits: [newest, older], hasMore: false })
  app.fetchCommitStats.mockImplementation(async (_root, hash) => ({
    ...stats([{ ...main, path: hash === newest.hash ? 'newest.go' : 'older.go' }]),
    commits: [hash === newest.hash ? newest : older],
  }))
  await app.start()
  await openMenu(en.tabsLabel)
  const history = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'))
    .find(item => item.textContent === en.tabHistory)!
  await click(history)
  const dock = document.querySelector<HTMLElement>('#workbench [data-history-split]')!
  const tree = () => dock.querySelector<HTMLElement>('[data-gs-part="tree"]')!
  const diff = () => dock.querySelector('[data-gs-part="diff"]')
  expect(dock.dataset.dockPage).toBe('files')
  expect(tree().textContent).toContain('newest.go')
  expect(diff()).toBeNull()
  expect(app.fetchFileDiff).not.toHaveBeenCalled()

  await click(Array.from(tree().querySelectorAll('button')).find(button => button.textContent?.includes('newest.go'))!)
  expect(dock.dataset.dockPage).toBe('code')
  expect(diff()).not.toBeNull()
  expect(app.fetchFileDiff).toHaveBeenCalledWith(path, 'newest.go', newest.hash, undefined, expect.any(AbortSignal))

  await click(Array.from(dock.querySelectorAll<HTMLElement>('[role="option"]')).find(row => row.textContent?.includes(older.subject))!)
  expect(dock.dataset.dockPage).toBe('files')
  expect(tree().textContent).toContain('older.go')
  expect(tree().textContent).not.toContain('newest.go')
  expect(diff()).toBeNull()
  expect(app.fetchFileDiff).toHaveBeenCalledOnce()
})

it('shortens only the session header and copies the full names from their context menus', async () => {
  const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
  const app = fixture()
  const name = 'sample-worktree-with-an-extra-long-name'
  const root = `${path}/.agents/worktrees/${name}`
  app.setBinding({ repoRoot: path, worktreePath: root, name, enteredAt: '2026-11-19T00:00:00Z' })
  await app.start()
  await advance()
  const chip = document.querySelector<HTMLButtonElement>('#summary button')!
  const source = document.querySelector<HTMLButtonElement>(`button[aria-label="${en.repositoryMenu}"]`)!
  expect(chip.textContent).toContain(`${branch.slice(0, 12)}…${branch.slice(-11)}`)
  expect(chip.textContent).toContain(`${name.slice(0, 12)}…${name.slice(-11)}`)
  expect(chip.title).toContain(name)
  expect(source.textContent).toContain(branch)
  await contextMenu(chip.querySelector<HTMLElement>(`[title="${branch}"]`)!)
  await click(buttonNamed(document, en.copyBranchName))
  expect(copy).toHaveBeenLastCalledWith(branch)
  await contextMenu(source)
  expect(source.getAttribute('aria-expanded')).toBe('false')
  await click(buttonNamed(document, en.copyBranchName))
  expect(copy).toHaveBeenLastCalledWith(branch)

  await click(source)
  expect(buttonNamed(document, en.copyBranchName)).toBeUndefined()
  const displayedPath = document.querySelector<HTMLElement>(`#workbench [title="${root}"]` )!
  for (const [label, value] of [[en.copyWorktreeName, name], [en.copyWorktreePath, root]]) {
    await contextMenu(displayedPath)
    await click(buttonNamed(document, label))
    expect(copy).toHaveBeenLastCalledWith(value)
  }
  const other = Array.from(document.querySelectorAll<HTMLElement>('#workbench [role="option"]'))
    .find(row => row.textContent === heldBranch)!
  await contextMenu(other)
  await click(buttonNamed(document, en.copyBranchName))
  expect(copy).toHaveBeenLastCalledWith(heldBranch)
  expect(other.getAttribute('aria-selected')).toBe('false')
  expect(app.runGitOp).not.toHaveBeenCalled()
})

it('previews preset and custom name rules, then applies only valid changes to the session header', async () => {
  const key = 'dsh-ui-gitworkbench:session-name-pattern'
  await fixture().start()
  const chip = document.querySelector<HTMLButtonElement>('#summary button')!
  const source = document.querySelector<HTMLButtonElement>(`button[aria-label="${en.repositoryMenu}"]`)!
  const original = localStorage.getItem(key)
  const defaultLabel = `${branch.slice(0, 12)}…${branch.slice(-11)}`
  await openMenu(en.dockMore)
  const settings = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
    .find(item => item.textContent === en.settings)!
  await click(settings)
  const popover = document.querySelector('[data-gs-part="settings"]')!
  const form = popover.querySelector('form')!
  const input = form.querySelector('input')!
  const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!
  const edit = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  expect(chip.textContent).toContain(defaultLabel)
  expect(submit.textContent).toBe(en.sessionNameApplied)
  expect(submit.disabled).toBe(true)

  await click(buttonNamed(form, en.sessionNameKeepEnd))
  expect(form.querySelector('code')?.textContent).toBe('…sample-long-branch-name')
  expect(input.value).toBe('^(.{0}).{2,}(.{23})$')
  expect(localStorage.getItem(key)).toBe(original)
  expect(chip.textContent).toContain(defaultLabel)
  expect(submit.textContent).toBe(en.sessionNameApply)
  expect(submit.disabled).toBe(false)
  await click(submit)
  expect(chip.textContent).toContain(`…${branch.slice(-23)}`)
  expect(localStorage.getItem(key)).toBe(input.value)
  expect(submit.textContent).toBe(en.sessionNameApplied)

  await edit('^(.{0}).{2,}(.{0})$')
  expect(input.getAttribute('aria-invalid')).toBe('true')
  expect(submit.disabled).toBe(true)
  const custom = '^(.{4}).{2,}(.{7})$'
  await edit(custom)
  expect(submit.disabled).toBe(false)
  await click(submit)
  expect(localStorage.getItem(key)).toBe(custom)
  expect(chip.textContent).toContain(`${branch.slice(0, 4)}…${branch.slice(-7)}`)
  expect(source.textContent).toContain(branch)

  await click(buttonNamed(form, en.sessionNameKeepBoth))
  await click(submit)
})

it('offers and persists the DeepSeek Harness palette with all three appearance modes', async () => {
  const key = 'dsh-ui-gitworkbench:appearance'
  const theme = () => document.querySelector('[data-gs-part="overlay"]')?.getAttribute('data-gs-theme')
  document.body.setAttribute('data-ds-dark-theme', '')
  try {
    await fixture().start()
    await openMenu(en.dockMore)
    const entry = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
      .find(item => item.textContent === en.settings)!
    await click(entry)
    const settings = document.querySelector('[data-gs-part="settings"]')!
    await click(buttonNamed(settings, 'DeepSeek Harness'))
    expect(theme()).toBe('dsh-dark')
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ mode: 'system', family: 'dsh' })

    await click(buttonNamed(settings, en.modeLight))
    expect(theme()).toBe('dsh-light')
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ mode: 'light', family: 'dsh' })

    await click(buttonNamed(settings, en.modeDark))
    expect(theme()).toBe('dsh-dark')
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ mode: 'dark', family: 'dsh' })
    await click(buttonNamed(settings, en.modeSystem))
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ mode: 'system', family: 'dsh' })
  } finally {
    document.body.removeAttribute('data-ds-dark-theme')
    localStorage.removeItem(key)
  }
})

it('lets an occupied branch be copied while preventing checkout from the main worktree', async () => {
  const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
  const app = fixture()
  await app.start()
  await click(document.querySelector<HTMLButtonElement>(`button[aria-label="${en.repositoryMenu}"]`)!)
  await click(document.querySelector<HTMLButtonElement>(`button[aria-label="${en.switchBranch}"]`)!)
  const switcher = document.querySelector<HTMLElement>(`[role="listbox"][aria-label="${en.switchBranch}"]`)!
  const held = Array.from(switcher.querySelectorAll<HTMLButtonElement>('[role="option"]'))
    .find(row => row.textContent === heldBranch)!
  expect(held.getAttribute('aria-disabled')).toBe('true')
  expect(held.title).toContain(otherRoot)
  await click(held)
  expect(app.runGitOp).not.toHaveBeenCalled()
  await act(async () => {
    held.focus()
    held.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }))
  })
  await click(buttonNamed(document, en.copyBranchName))
  expect(copy).toHaveBeenCalledExactlyOnceWith(heldBranch)
  expect(document.activeElement).toBe(held)
  expect(app.runGitOp).not.toHaveBeenCalled()
  await click(buttonNamed(switcher, 'free-branch'))
  expect(app.runGitOp).toHaveBeenCalledExactlyOnceWith('switchBranch', path, { branch: 'free-branch' }, expect.any(AbortSignal))
})

async function openCompare() {
  await openMenu(en.tabsLabel)
  await click(Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'))
    .find(item => item.textContent === en.tabCompare)!)
}

it.each(['missing reply', 'Git failure', 'transport failure'])('shows a retryable comparison error for %s', async kind => {
  const app = fixture()
  if (kind === 'Git failure') app.fetchCompare.mockResolvedValueOnce({ ...stats([]), error: 'revision no longer exists' })
  if (kind === 'transport failure') app.fetchCompare.mockRejectedValueOnce(new Error('connection lost'))
  await app.start()
  await openCompare()

  const alert = document.querySelector('#workbench [role="alert"]')!
  expect(alert.textContent).toContain(en.compareFailed)
  expect(content('workbench')).not.toContain('found no differences')
  expect(content('workbench')).not.toContain(en.loadingCompare)

  const range = { base: 'a'.repeat(40), head: 'b'.repeat(40) }
  app.fetchCompare.mockResolvedValue({ ...stats([main]), referenceRange: range })
  await click(buttonNamed(alert, en.retryRead))
  expect(content('workbench')).toContain(main.path)
  expect(app.fetchFileDiff).not.toHaveBeenCalled()
  expect(document.querySelector('#workbench [data-gs-part="diff"]')).toBeNull()
  const file = Array.from(document.querySelectorAll<HTMLButtonElement>('#workbench [data-gs-part="tree"] button'))
    .find(button => button.textContent?.includes(main.path))!
  await click(file)
  expect(app.fetchFileDiff).toHaveBeenCalledWith(path, main.path, undefined, range, expect.any(AbortSignal))
})

it.each([false, true])('preserves a missing worktree entry and applies recovery permissions (inherited=%s)', async inherited => {
  const app = fixture()
  const binding = { repoRoot: path, worktreePath: otherRoot, name: 'other', enteredAt: '2026-11-19T00:00:00Z' }
  app.setBinding(binding, true, inherited)
  app.fetchStats.mockImplementation(async root => root === otherRoot
    ? { ...stats([], 0, otherRoot), branch: '', error: 'missing directory' }
    : stats([], 0, root))
  await app.start()
  expect(content('summary')).toContain(en.worktreeUnavailable)
  expect(document.querySelector('#workbench [role="alert"]')?.textContent).toContain(otherRoot)
  const clearBinding = buttonNamed(document, en.worktreeClearMissing)
  if (inherited) {
    expect(clearBinding).toBeUndefined()
    expect(content('workbench')).toContain(en.worktreeMissingInherited)
  } else {
    await click(clearBinding)
    await advance()
    expect(app.clearMissingWorktreeBinding).toHaveBeenCalledWith('session-a', otherRoot, binding.enteredAt, expect.any(AbortSignal))
    expect(content('summary')).not.toContain(en.worktreeUnavailable)
  }
  expect(app.runGitOp).not.toHaveBeenCalled()
})

it('searches beyond the shortlist and can view the worktree of an occupied branch', async () => {
  const app = fixture()
  const worktrees = [{ path, branch, head: 'abc123' }, { path: otherRoot, branch: heldBranch, head: 'def456' }]
  const names = { branches: [branch], remoteBranches: [], branchesTruncated: true, remoteBranchesTruncated: false, worktrees }
  app.fetchWorktreeStatus.mockResolvedValue({ ...names, binding: null, mainWorktreePath: path, repoRoot: path })
  app.searchBranches.mockResolvedValue({ ...names, branches: [heldBranch], branchesTruncated: false })
  await app.start()
  await click(document.querySelector<HTMLButtonElement>(`button[aria-label="${en.repositoryMenu}"]`)!)
  await click(document.querySelector<HTMLButtonElement>(`button[aria-label="${en.switchBranch}"]`)!)
  const input = document.querySelector<HTMLInputElement>(`[role="listbox"][aria-label="${en.switchBranch}"]`)!
    .parentElement!.querySelector('input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, heldBranch)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await advance(201)
  expect(app.searchBranches).toHaveBeenCalledWith(path, heldBranch, expect.any(AbortSignal))
  const option = Array.from(document.querySelectorAll('[role="option"]')).find(row => row.textContent === heldBranch)
  expect(option?.getAttribute('aria-disabled')).toBe('true')
  await click(buttonNamed(document, 'View other'))
  await advance()
  expect(app.fetchStats).toHaveBeenLastCalledWith(otherRoot, expect.any(AbortSignal), expect.any(Boolean))
  expect(app.runGitOp).not.toHaveBeenCalled()
})
