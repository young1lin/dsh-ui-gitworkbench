// @vitest-environment happy-dom
import { EditorView } from '@codemirror/view'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SideBySideView } from '../src/client/DiffViews.tsx'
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
  const fetchFileSides = vi.fn<WorkbenchProps['fetchFileSides']>(async () => {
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
    props, fetchFileDiff, fetchFileSides, openDock, reopenChanges, runGitOp, render, emit, change,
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

const changesRow = (name: string) => document.querySelector<HTMLButtonElement>(`#workbench [data-gs-part="tree"] button[title="${name}"]`)!
const tickFor = (name: string) => changesRow(name).closest('li')!.querySelector<HTMLButtonElement>('[role="checkbox"]')!

it('rolls back a tick and reports the error when the Git request rejects', async () => {
  const app = fixture(0, [main])
  app.runGitOp.mockRejectedValueOnce(new Error('Git connection interrupted'))
  await app.start()
  await click(tickFor(main.path))
  expect(tickFor(main.path).getAttribute('aria-checked')).toBe('false')
  expect(content('workbench')).toContain('Git connection interrupted')
  await click(tickFor(main.path))
  expect(app.runGitOp.mock.calls.map(([action]) => action)).toEqual(['stage', 'stage'])
})

it('releases a dirty gitlink after a successful parent add leaves the index unchanged', async () => {
  const { app, name } = changedCheckout()
  await app.start()
  const win = document.getElementById('workbench')!
  const refresh = Promise.withResolvers<WorkbenchStats>()
  app.fetchStats.mockReturnValueOnce(refresh.promise)
  await click(tickFor('backend'))
  expect(app.runGitOp).toHaveBeenCalledWith('stage', path, { paths: ['backend'] }, expect.any(AbortSignal))
  expect(tickFor('backend').getAttribute('aria-checked')).toBe('true')
  await act(async () => refresh.resolve(stats([main, { ...main, path: 'backend' }])))
  expect(tickFor('backend').getAttribute('aria-checked')).toBe('false')
  expect(win.querySelector<HTMLSelectElement>('[data-gs-part="module-picker"]')!.disabled).toBe(false)
  expect(win.textContent).not.toContain(en.submoduleParent)
  await click(changesRow('backend'))
  await advance()
  expect(tickFor(name)).toBeTruthy()
})

it.each([false, true])('retains the last click behind a busy Git operation, initially staged %s', async staged => {
  const other = { ...main, path: 'other.ts', staged, unstaged: !staged }
  const app = fixture(0, [main, other])
  const first = Promise.withResolvers<{ ok: true }>()
  app.runGitOp.mockReturnValueOnce(first.promise)
  await app.start()
  await click(tickFor(main.path))
  for (let i = 0; i < 3; i++) await click(tickFor(other.path))
  expect(tickFor(other.path).getAttribute('aria-checked')).toBe(String(!staged))
  expect(app.runGitOp).toHaveBeenCalledOnce()
  await act(async () => { first.resolve({ ok: true }) })
  expect(app.runGitOp.mock.calls.map(([action, , payload]) => [action, payload.paths])).toEqual([
    ['stage', [main.path]], [staged ? 'unstage' : 'stage', [other.path]],
  ])
})

it('keeps the newest pending tick when an older call for the same action fails', async () => {
  const app = fixture(0, [main])
  const first = Promise.withResolvers<{ ok: false; failure: 'unknown'; error: string }>()
  const retry = Promise.withResolvers<{ ok: true }>()
  app.runGitOp.mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise)
  await app.start()
  for (let i = 0; i < 3; i++) await click(tickFor(main.path))
  await act(async () => { first.resolve({ ok: false, failure: 'unknown', error: 'busy' }) })
  expect(tickFor(main.path).getAttribute('aria-checked')).toBe('true')
  expect(app.runGitOp.mock.calls.map(([action]) => action)).toEqual(['stage', 'stage'])
  await act(async () => { retry.resolve({ ok: true }) })
})

it('keeps a queued tick over matching and conflicting background reads until Git finishes', async () => {
  const other = { ...main, path: 'other.ts' }
  const app = fixture(0, [main, other])
  const first = Promise.withResolvers<{ ok: true }>()
  const second = Promise.withResolvers<{ ok: true }>()
  app.runGitOp.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  await app.start()
  await click(tickFor(other.path))
  await click(tickFor(main.path))
  app.setFiles({ ...main, staged: true, unstaged: false }, other)
  await app.change([main.path])
  await advance(MIN_AUTO_INTERVAL_MS + REFRESH_BATCH_MS)
  await act(async () => { first.resolve({ ok: true }) })
  app.setFiles(main, other)
  await app.change([main.path])
  await advance(MIN_AUTO_INTERVAL_MS + REFRESH_BATCH_MS)
  expect(tickFor(main.path).getAttribute('aria-checked')).toBe('true')
  app.setFiles({ ...main, staged: true, unstaged: false }, other)
  await act(async () => { second.resolve({ ok: true }) })
  app.setFiles(main, other)
  await app.change([main.path])
  await advance(MIN_AUTO_INTERVAL_MS + REFRESH_BATCH_MS)
  expect(tickFor(main.path).getAttribute('aria-checked')).toBe('false')
})

it('discards the old worktree queue and preserves a new tick for the same path after a late failure', async () => {
  const app = fixture(0, [main, { ...main, path: 'old.ts' }])
  const first = Promise.withResolvers<{ ok: false; failure: 'unknown'; error: string }>()
  const second = Promise.withResolvers<{ ok: true }>()
  app.runGitOp.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  await app.start()
  await click(tickFor(main.path))
  await click(tickFor('old.ts'))
  await changeBinding(app)
  await click(tickFor(main.path))
  await act(async () => { first.resolve({ ok: false, failure: 'unknown', error: 'busy' }) })
  expect(app.runGitOp.mock.calls.map(([action, root, payload]) => [action, root, payload.paths])).toEqual([
    ['stage', path, [main.path]], ['stage', otherRoot, [main.path]],
  ])
  expect(tickFor(main.path).getAttribute('aria-checked')).toBe('true')
  await act(async () => { second.resolve({ ok: true }) })
})

it('keeps nested gitlink patches and commit IDs in a frozen Compare range', async () => {
  const app = fixture()
  const head = 'a'.repeat(40), index = 'b'.repeat(40)
  const file = { ...main, path: 'lib[1]' }
  app.fetchCompare.mockResolvedValue({ ...stats([file]), referenceRange: { base: head, head: index } })
  app.fetchFileDiff.mockResolvedValue(`diff --git a/lib[1] b/lib[1]\nindex aaa..bbb 160000\n--- a/lib[1]\n+++ b/lib[1]\n@@ -1 +1 @@\n-Subproject commit ${head}\n+Subproject commit ${index}\n`)
  const read = vi.fn<NonNullable<WorkbenchProps['fetchSubmoduleChanges']>>(async (_, request) => {
    const { path, file, target } = request
    if (file === undefined) return { kind: 'files', files: path === 'lib[1]' ? [
      { path: 'one.txt', status: 'M' }, { path: 'two.txt', status: 'M' },
      { path: 'inner', status: 'M', submodule: { path: 'lib[1]/inner', base: head, target } },
    ] : [{ path: 'child.txt', status: 'M' }] }
    return { kind: 'diff', diff: `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-old value\n+${file} revision change\n` }
  })
  Object.assign(app.props, { fetchSubmoduleChanges: read })
  await app.start()
  await openCompare()
  await click(changesRow('lib[1]'))
  const pane = document.getElementById('workbench')!
  expect(pane.textContent).toContain('one.txt revision change')
  expect(pane.textContent).toContain('old value')
  expect(pane.querySelector('.cm-editor')).toBeNull()
  await click(buttonNamed(pane, en.submoduleCommits))
  expect(pane.textContent).toContain(index)
  expect(pane.textContent).not.toContain('one.txt revision change')
  await click(buttonNamed(pane, en.submoduleFiles))
  expect(read).toHaveBeenLastCalledWith(path, { path: 'lib[1]', base: head, target: index, file: 'one.txt' }, expect.any(AbortSignal))
  expect(read.mock.calls.some(([, req]) => req.file === 'two.txt')).toBe(false)
  const select = (name: string) => click(pane.querySelector<HTMLElement>(`button[title="${name}"]`)!)
  await select('two.txt')
  expect(pane.textContent).toContain('two.txt revision change')
  expect(pane.textContent).not.toContain('one.txt revision change')
  await select('inner')
  expect(pane.textContent).toContain('child.txt revision change')
  expect(read).toHaveBeenLastCalledWith(path, { path: 'lib[1]/inner', base: head, target: index, file: 'child.txt' }, expect.any(AbortSignal))
  expect(app.runGitOp).not.toHaveBeenCalled()
})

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

it('shows the correct submodule commits in inline and split views without text actions', async () => {
  const app = fixture(0, [{ ...main, path: 'lib', staged: true }])
  const head = 'a'.repeat(40)
  const index = 'b'.repeat(40)
  app.fetchFileSides.mockImplementation(async (_, path, layer) => {
    const staged = layer === 'staged'
    const targetText = `Subproject commit ${index}${staged ? '' : '-dirty'}\n`
    const diff = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-Subproject commit ${staged ? head : index}\n+${targetText}`
    return { diff, diffSha: layer, targetText, targetSha: index, submodule: true, binary: false, tooLarge: false }
  })
  await app.start()
  const pane = document.getElementById('workbench')!
  expect(EditorView.findFromDOM(pane.querySelector('.cm-editor')!)!.state.readOnly).toBe(true)
  expect(pane.textContent).toContain(index + '-dirty')
  expect(pane.textContent).toContain(en.submoduleReadOnly)
  expect(pane.textContent).not.toContain('LF')
  await openMenu(en.editorActions)
  for (const label of [en.editFile, en.fileSave, en.blockStage, en.blockDiscard]) {
    expect(buttonNamed(document, label)).toBeUndefined()
  }
  await click(buttonNamed(document, en.splitDiff))
  const right = pane.querySelector<HTMLElement>('[data-block] [data-quote-side="new"]')!
  expect(right.textContent).toContain(index + '-dirty')
  await act(async () => { right.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true })) })
  expect(pane.querySelector(`[aria-label="${en.blockStage}"]`)).toBeNull()
  expect(pane.querySelector(`[aria-label="${en.blockDiscard}"]`)).toBeNull()
  await click(right)
  expect(pane.querySelector('.cm-editor')).toBeNull()
  await click(buttonNamed(pane, en.tabStaged))
  expect(pane.textContent).toContain(head)
  expect(pane.textContent).toContain(index)
  expect(pane.textContent).not.toContain('-dirty')
  expect(pane.textContent).toContain(en.submoduleReadOnly)
  await openMenu(en.editorActions)
  expect(buttonNamed(document, en.inlineDiff)).toBeDefined()
  expect(buttonNamed(document, en.fileUnstage)).toBeUndefined()
  expect(buttonNamed(document, en.blockUnstage)).toBeUndefined()
})

it('shows a staged deletion as a read-only gitlink without an intermediate file browser', async () => {
  const oid = 'd'.repeat(40)
  const deletion = `diff --git a/lib b/lib\ndeleted file mode 160000\n--- a/lib\n+++ /dev/null\n@@ -1 +0,0 @@\n-Subproject commit ${oid}\n`
  await act(async () => root.render(createElement(SideBySideView, {
    t, path: 'lib', palette: 'github-dark', wrap: false, preferInline: true, fileHeader: 'lib',
    statsPath: path, scopeKey: path, gen: 0, fallbackSegment: '', fallbackLoading: false, phantomListed: false,
    fetchSides: async (_, __, layer) => ({
      diff: layer === 'staged' ? deletion : '', diffSha: layer, targetText: '', targetSha: '',
      submodule: true, binary: false, tooLarge: false,
    }),
    writeChecked: vi.fn(), onBlockAction: vi.fn(), onSaved: vi.fn(), onDirtyChange: vi.fn(),
  })))
  await click(buttonNamed(document, en.tabStaged))
  expect(document.body.textContent).toContain(oid)
  expect(document.body.textContent).not.toContain(en.finalNewlineRemoved)
  expect(buttonNamed(document, en.submoduleFiles)).toBeUndefined()
  expect(buttonNamed(document, en.submoduleCommits)).toBeUndefined()
  expect(document.querySelector(`[aria-label="${en.blockUnstage}"]`)).toBeNull()
})

it('uses the patch from fileSides without a second whole-file request', async () => {
  const app = fixture(0, [main])
  await app.start()
  expect(app.fetchFileSides).toHaveBeenCalled()
  expect(content('workbench')).toContain('first_revision')
  expect(app.fetchFileDiff).not.toHaveBeenCalled()
})

it('fetches the fallback when the first side read fails', async () => {
  const app = fixture(0, [main])
  app.fetchFileSides.mockResolvedValue(null)
  app.fetchFileDiff.mockResolvedValue('diff --git a/main.go b/main.go\n--- a/main.go\n+++ b/main.go\n@@ -1 +1 @@\n-old\n+fallback text\n')
  await app.start()
  expect(app.fetchFileDiff).toHaveBeenCalledOnce()
  expect(content('workbench')).toContain('fallback text')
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

it('shows the initial branch before the watcher is ready and reconciles intervening writes', async () => {
  const app = fixture()
  const start = new Set<(frame: WorktreeFrame) => void>()
  const subscribeToChanges: WorkbenchProps['subscribeToChanges'] = (_scope, notify) => {
    start.add(notify)
    return () => { start.delete(notify) }
  }
  Object.assign(app.props, { subscribeToChanges })
  await app.start()
  expect(document.querySelector('#workbench [data-gs-part="header"]')?.textContent).toContain(branch)
  expect(app.fetchWorktreeStatus).toHaveBeenCalledOnce()
  expect(app.fetchStats).toHaveBeenCalledOnce()
  app.setFiles(main)
  await act(async () => { for (const notify of start) notify({ type: 'ready' }) })
  await advance(MIN_AUTO_INTERVAL_MS + REFRESH_BATCH_MS)
  expect(content('workbench')).toContain(main.path)
  expect(app.fetchStats).toHaveBeenCalledTimes(2)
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

function submoduleFixture(initialized = true) {
  const app = fixture()
  const root = path + '/backend'
  const read = app.fetchWorktreeStatus.getMockImplementation()!
  app.fetchWorktreeStatus.mockImplementation(async (...args) => {
    const normal = await read(...args)
    return args[1] !== root || !initialized ? normal : {
      ...normal!, repoRoot: root, mainWorktreePath: root, branches: ['child-dev', 'main'],
      remoteBranches: ['origin/child-release'], worktrees: [{ path: root, branch: 'child-dev', head: '1234567' }],
    }
  })
  app.fetchStats.mockImplementation(async dir => ({
    ...stats([], 0, dir), branch: dir === root ? 'child-dev' : branch,
  }))
  app.fetchCompare.mockImplementation(async dir => stats([{ ...main, path: 'inner.go' }], 0, dir))
  const tree = vi.fn(async (dir: string) => ({ paths: dir === root ? ['src/server.go', 'README.md'] : ['backend', 'frontend'], truncated: false }))
  Object.assign(app.props, { fetchRepoTree: tree, fetchSubmoduleChanges: vi.fn() })
  app.fetchFileSides.mockImplementation(async (_, name) => {
    const module = name === 'backend' || name === 'frontend'
    const text = name === '.gitmodules' ? '[submodule "BE"]\n\tpath = backend\n[submodule "FE"]\npath = frontend\n'
      : module ? 'Subproject commit ' + 'b'.repeat(40) + '\n' : 'child file contents\n'
    return { targetText: text, targetSha: 'b'.repeat(40), diff: '', diffSha: '', binary: false, tooLarge: false, ...(module ? { submodule: true as const } : {}) }
  })
  return { ...app, root, tree }
}

async function pickModule(name: string, panel = '#workbench') {
  const selector = document.querySelector<HTMLSelectElement>(panel + ' [data-gs-part="module-picker"]')!
  expect(selector?.textContent).toContain(name)
  await act(async () => { selector.value = name; selector.dispatchEvent(new Event('change', { bubbles: true })) })
  await advance()
}

it('prepares the first changed checkout and shows its file read-only while live Changes loads', async () => {
  const app = submoduleFixture()
  const child = path + '/frontend'
  const head = 'd'.repeat(40)
  const entry = vi.fn(async () => ({ kind: 'module', root: child, head, branch: 'dev', hasManifest: false }))
  Object.assign(app.props, { fetchModuleEntry: entry })
  const getStatus = app.fetchWorktreeStatus.getMockImplementation()!
  app.fetchWorktreeStatus.mockImplementation(async (...args) => args[1] !== child ? getStatus(...args) : {
    ...(await getStatus(...args))!, repoRoot: child, mainWorktreePath: child, worktrees: [{ path: child, branch: 'dev', head }],
  })
  const ready = Promise.withResolvers<void>()
  const first = { ...main, path: 'ui.ts' }
  const second = { ...main, path: 'spec.ts' }
  let loading = false
  app.fetchStats.mockImplementation(async root => {
    if (root !== child) return stats([main, { ...main, path: 'frontend' }], 0, root)
    if (loading) await ready.promise
    return { ...stats([first, second], 0, root), branch: 'dev' }
  })
  const original = app.fetchFileSides.getMockImplementation()!
  app.fetchFileSides.mockImplementation(async (...args) => {
    if (args[0] !== child) return original(...args)
    if (loading) await ready.promise
    const text = loading ? 'updated on disk' : 'prepared contents'
    return { targetText: text + '\n', targetSha: 'b'.repeat(40), binary: false, tooLarge: false, diffSha: 'c'.repeat(40),
      diff: 'diff --git a/ui.ts b/ui.ts\n--- a/ui.ts\n+++ b/ui.ts\n@@ -1 +1 @@\n-old\n+' + text + '\n' }
  })
  await app.start()
  await advance(600)
  expect(entry).toHaveBeenCalledExactlyOnceWith(path, 'frontend', expect.any(AbortSignal))
  expect(app.fetchFileSides.mock.calls.filter(([dir]) => dir === child).map(([, name]) => name)).toEqual(['ui.ts'])
  expect(content('workbench')).not.toContain('prepared contents')
  loading = true
  await pickModule('frontend')
  expect(content('workbench')).toContain('prepared contents')
  expect(content('workbench')).toContain('spec.ts')
  expect(document.querySelector('#workbench [data-editable]')).toBeNull()
  expect(app.fetchStats.mock.calls.filter(([dir]) => dir === child)).toHaveLength(2)
  await act(async () => { ready.resolve() })
  await advance()
  expect(content('workbench')).toContain('updated on disk')
  expect(content('workbench')).not.toContain('prepared contents')
  expect(app.runGitOp).not.toHaveBeenCalled()
})

it('takes over a verified Changes list already in flight, then reads fresh data on refresh', async () => {
  const app = submoduleFixture()
  const first = Promise.withResolvers<void>()
  const entry = { kind: 'module', root: app.root, head: 'a'.repeat(40), branch: 'child-dev', hasManifest: false }
  Object.assign(app.props, { fetchModuleEntry: async () => entry })
  app.fetchStats.mockImplementation(async dir => {
    if (dir !== app.root) return stats([])
    await first.promise
    return { ...stats([main], 0, dir), branch: entry.branch }
  })
  const reads = () => app.fetchStats.mock.calls.filter(([dir]) => dir === app.root)
  await app.start()
  await advance(500)
  expect(reads()).toHaveLength(1)
  await pickModule('backend')
  expect(reads()).toHaveLength(1)
  expect(reads()[0]![1].aborted).toBe(false)
  await act(async () => first.resolve())
  await advance()
  expect(tickFor(main.path)).toBeTruthy()
  expect(app.fetchFileSides.mock.calls.filter(([dir, file]) => dir === app.root && file === main.path)).toHaveLength(1)
  await click(document.querySelector<HTMLButtonElement>(`#workbench button[aria-label="${en.refresh}"]`)!)
  await advance()
  expect(reads().length).toBeGreaterThan(1)
})

it('finishes a slow preview while an expired checkout is being checked again', async () => {
  const app = submoduleFixture()
  const loading = Promise.withResolvers<void>()
  const checking = Promise.withResolvers<void>()
  const entry = { kind: 'module', root: app.root, head: 'a'.repeat(40), branch: 'child-dev', hasManifest: false }
  const verify = vi.fn().mockResolvedValueOnce(entry).mockImplementation(async () => {
    await checking.promise
    return { kind: 'unavailable' }
  })
  Object.assign(app.props, { fetchModuleEntry: verify })
  app.fetchStats.mockImplementation(async dir => {
    if (dir !== app.root) return stats([])
    await loading.promise
    return { ...stats([main], 0, dir), branch: entry.branch }
  })
  await app.start()
  await advance(2600)
  const first = app.fetchStats.mock.calls.find(([dir]) => dir === app.root)!
  await pickModule('backend')
  expect(verify).toHaveBeenCalledTimes(2)
  expect(first[1].aborted).toBe(false)
  await act(async () => loading.resolve())
  await advance()
  const win = document.getElementById('workbench')!
  expect(win.querySelector('[data-gs-part="module-verifying"]')).toBeTruthy()
  expect(win.textContent).toContain('child file contents')
  expect(win.querySelector('[data-editable]')).toBeNull()
  expect(tickFor(main.path).closest('[inert]')).toBeTruthy()
  await act(async () => checking.resolve())
  await advance()
  expect(win.textContent).toContain(en.submoduleUnavailable)
  expect(win.textContent).not.toContain('child file contents')
  expect(app.runGitOp).not.toHaveBeenCalled()
})

it('shows the confirmed checkout and starts Changes before the full worktree list arrives', async () => {
  const app = submoduleFixture()
  const read = app.fetchWorktreeStatus.getMockImplementation()!
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  app.fetchWorktreeStatus.mockImplementation(async (...args) => {
    if (args[1] === app.root) await waiting
    return read(...args)
  })
  const fetchModuleEntry = vi.fn(async () => ({ kind: 'module', root: app.root, head: 'a'.repeat(40), branch: 'child-dev' }))
  Object.assign(app.props, { fetchModuleEntry })
  await app.start()
  await pickModule('backend')
  expect(fetchModuleEntry).toHaveBeenCalledWith(path, 'backend', expect.any(AbortSignal))
  expect(app.fetchStats.mock.calls.some(([dir]) => dir === app.root)).toBe(true)
  expect(content('workbench')).toContain('child-dev')
  expect(app.fetchFileSides.mock.calls.some(([, name]) => name === 'backend')).toBe(false)
  expect(app.fetchWorktreeStatus.mock.calls.some(([, dir]) => dir === app.root)).toBe(true)
  await act(async () => { release() })
  await advance()
  await openCompare()
  expect(app.fetchCompare).toHaveBeenLastCalledWith(app.root, 'main', 'child-dev', expect.any(AbortSignal))
})

it('keeps a failed module check closed and falls back only for an older host', async () => {
  const app = submoduleFixture()
  const fetchModuleEntry = vi.fn().mockResolvedValueOnce({ kind: 'unavailable' }).mockResolvedValue(undefined)
  Object.assign(app.props, { fetchModuleEntry })
  await app.start()
  await pickModule('backend')
  expect(app.fetchStats.mock.calls.some(([dir]) => dir === app.root)).toBe(false)
  expect(app.fetchFileSides.mock.calls.some(([, name]) => name === 'backend')).toBe(false)
  await pickModule('backend')
  expect(app.fetchStats.mock.calls.some(([dir]) => dir === app.root)).toBe(true)
})

it('lists clean modules in Compare, reads child branches and returns to the parent without changing the session', async () => {
  const app = submoduleFixture()
  await app.start()
  const summary = content('summary')
  await openCompare()
  await pickModule('backend')
  expect(app.fetchCompare).toHaveBeenLastCalledWith(app.root, 'main', 'child-dev', expect.any(AbortSignal))
  expect(content('workbench')).toContain('inner.go')
  expect(content('summary')).toBe(summary)
  await click(buttonNamed(document.getElementById('workbench')!, en.submoduleParent))
  await advance()
  expect(app.fetchCompare.mock.calls.at(-1)?.[0]).toBe(path)
  expect(app.runGitOp).not.toHaveBeenCalled()
})

it('switches directly between siblings, keeps the tab and goes back one level without rereading the parent manifest', async () => {
  const app = submoduleFixture()
  const frontend = path + '/frontend'
  const read = app.fetchWorktreeStatus.getMockImplementation()!
  app.fetchStats.mockImplementation(async dir => ({ ...stats([], 0, dir), branch: dir === path ? branch : 'child-dev' }))
  app.fetchWorktreeStatus.mockImplementation(async (...args) => args[1] !== frontend ? read(...args) : {
    ...(await read('', app.root, args[2], true))!, repoRoot: frontend, mainWorktreePath: frontend,
    worktrees: [{ path: frontend, branch: 'child-dev', head: '2345678' }],
  })
  await app.start()
  await openCompare()
  await pickModule('backend')
  const win = document.getElementById('workbench')!
  app.fetchCompare.mockClear()
  const sibling = win.querySelector<HTMLButtonElement>('button[data-gs-part="module-sibling"]')
  expect(sibling?.textContent).toContain('frontend')
  await act(async () => { sibling!.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })) })
  await advance(200)
  expect(app.fetchCompare).not.toHaveBeenCalled()
  await click(sibling!)
  await advance()
  expect(app.fetchCompare).toHaveBeenCalledExactlyOnceWith(frontend, 'main', 'child-dev', expect.any(AbortSignal))
  expect(app.fetchWorktreeStatus.mock.calls.filter(([, dir]) => dir === frontend)).toHaveLength(1)
  expect(app.fetchFileSides.mock.calls.filter(([dir, file]) => dir === path && file === 'frontend')).toHaveLength(1)
  expect(win.querySelector('button[data-gs-part="module-sibling"]')?.textContent).toContain('backend')
  await click(buttonNamed(win, en.submoduleParent))
  await advance()
  expect(win.textContent).not.toContain(en.submoduleParent)
  expect(app.fetchCompare.mock.calls.at(-1)?.[0]).toBe(path)
  const manifests = () => app.fetchFileSides.mock.calls.filter(([dir, file]) => dir === path && file === '.gitmodules')
  expect(manifests()).toHaveLength(1)
  await click(win.querySelector<HTMLButtonElement>(`button[aria-label="${en.refresh}"]`)!)
  await advance()
  expect(manifests()).toHaveLength(2)
})

it('compares a single-branch submodule with its live working tree and refreshes the patch', async () => {
  const app = submoduleFixture()
  const sha = 'e'.repeat(40)
  const getStatus = app.fetchWorktreeStatus.getMockImplementation()!
  app.fetchWorktreeStatus.mockImplementation(async (...args) => {
    const status = await getStatus(...args)
    return args[1] !== app.root ? status : {
      ...status!, branches: ['main'], remoteBranches: [], worktrees: [{ path: app.root, branch: 'main', head: sha }],
    }
  })
  app.fetchStats.mockImplementation(async dir => ({ ...stats([], 0, dir), branch: dir === path ? branch : 'main' }))
  let body = 'edited inside backend'
  const read = vi.fn<NonNullable<WorkbenchProps['fetchSubmoduleChanges']>>(async (_, request) =>
    request.file ? { kind: 'diff', diff: 'diff --git a/a.go b/a.go\n--- a/a.go\n+++ b/a.go\n@@ -1 +1 @@\n-old\n+' + body + '\n' }
      : { kind: 'files', files: [{ path: 'src/a.go', status: 'M' }] })
  Object.assign(app.props, { fetchSubmoduleChanges: read })
  await app.start()
  await openCompare()
  await pickModule('backend')
  expect(content('workbench')).toContain(en.workingTree)
  expect(read).toHaveBeenLastCalledWith(path, { path: 'backend', base: sha, target: null, file: 'src/a.go' }, expect.any(AbortSignal))
  expect(content('workbench')).toContain(body)
  body = 'live comparison updated'
  await app.emit({ type: 'change', change: { paths: ['src/a.go'], metadata: false } }, app.root)
  await advance()
  expect(content('workbench')).toContain(body)
  expect(app.fetchCompare.mock.calls.every(([dir]) => dir === path)).toBe(true)
  expect(app.runGitOp).not.toHaveBeenCalled()
})

it.each([true, false])('starts a cold Compare list alongside refs without showing an unconfirmed range (single: %s)', async single => {
  const app = submoduleFixture()
  const head = 'e'.repeat(40)
  const entry = { kind: 'module', root: app.root, head, branch: 'child-dev', hasManifest: false }
  const original = app.fetchWorktreeStatus.getMockImplementation()!
  const refs = Promise.withResolvers<void>()
  app.fetchWorktreeStatus.mockImplementation(async (...args) => {
    const status = await original(...args)
    if (args[1] !== app.root) return status
    await refs.promise
    return { ...status!, branches: single ? ['child-dev'] : ['child-dev', 'main'],
      remoteBranches: [], worktrees: [{ path: app.root, branch: 'child-dev', head }] }
  })
  const read = vi.fn<NonNullable<WorkbenchProps['fetchSubmoduleChanges']>>(async (_, request) =>
    request.file ? { kind: 'diff', diff: 'diff --git a/a.go b/a.go\n--- a/a.go\n+++ b/a.go\n@@ -1 +1 @@\n-old\n+first patch\n' }
      : { kind: 'files', files: [{ path: 'working.go', status: 'M' }] })
  Object.assign(app.props, { fetchModuleEntry: async () => entry, fetchSubmoduleChanges: read })
  // Pick immediately, before the idle candidate timer can run.
  await app.render()
  await openCompare()
  await pickModule('backend')
  expect(read).toHaveBeenCalledExactlyOnceWith(path, { path: 'backend', base: head, target: null }, expect.any(AbortSignal))
  expect(app.fetchStats.mock.calls.some(([root]) => root === app.root)).toBe(false)
  expect(content('workbench')).not.toContain('working.go')
  expect(content('workbench')).not.toContain(en.comparePick)
  await act(async () => { refs.resolve() })
  await advance()
  expect(app.fetchStats.mock.calls.some(([root]) => root === app.root)).toBe(true)
  expect(read.mock.calls.map(([, request]) => request.file ?? 'list')).toEqual(single ? ['list', 'working.go'] : ['list'])
  expect(content('workbench')).toContain(single ? 'first patch' : 'inner.go')
  if (!single) expect(content('workbench')).not.toContain('working.go')
})

it('adopts the in-flight refs and list for the verified Compare candidate and aborts a superseded checkout', async () => {
  const app = submoduleFixture()
  const head = 'f'.repeat(40)
  const entry = { kind: 'module', root: app.root, head, branch: 'child-dev', hasManifest: false }
  const getStatus = app.fetchWorktreeStatus.getMockImplementation()!
  const gate = Promise.withResolvers<void>()
  app.fetchWorktreeStatus.mockImplementation(async (...args) => {
    const status = await getStatus(...args)
    if (args[1] !== app.root) return status
    await gate.promise
    return { ...status!, branches: [entry.branch], remoteBranches: [], worktrees: [{ path: app.root, branch: entry.branch, head }] }
  })
  const read = vi.fn<NonNullable<WorkbenchProps['fetchSubmoduleChanges']>>(async () => {
    await gate.promise
    return { kind: 'files', files: [{ path: 'stale.go', status: 'M' }] }
  })
  Object.assign(app.props, { fetchModuleEntry: async () => entry, fetchSubmoduleChanges: read })
  await app.start()
  await openCompare()
  await advance(500)
  expect(read).toHaveBeenCalledOnce()
  await pickModule('backend')
  expect(app.fetchWorktreeStatus.mock.calls.filter(([, root]) => root === app.root)).toHaveLength(1)
  expect(read).toHaveBeenCalledOnce()
  const signal = read.mock.calls[0]![2]
  expect(signal.aborted).toBe(false)
  await click(buttonNamed(document.getElementById('workbench')!, en.submoduleParent))
  expect(signal.aborted).toBe(true)
  await act(async () => gate.resolve())
  await advance()
  expect(content('workbench')).not.toContain('stale.go')
})

it.each([true, false])('keeps the same-tip Compare preview visible until fresh refs arrive (single branch: %s)', async single => {
  const app = submoduleFixture()
  const head = 'e'.repeat(40)
  const entry = { kind: 'module', root: app.root, head, branch: 'child-dev', hasManifest: false }
  const original = app.fetchWorktreeStatus.getMockImplementation()!
  const refresh = Promise.withResolvers<void>()
  let returning = false
  app.fetchWorktreeStatus.mockImplementation(async (...args) => {
    const status = await original(...args)
    if (args[1] !== app.root) return status
    if (returning) await refresh.promise
    return { ...status!, branches: single && !returning ? ['child-dev'] : ['child-dev', 'main'],
      remoteBranches: [], worktrees: [{ path: app.root, branch: 'child-dev', head }] }
  })
  const read = vi.fn<NonNullable<WorkbenchProps['fetchSubmoduleChanges']>>(async (_, request) => {
    if (returning) await refresh.promise
    return request.file
      ? { kind: 'diff', diff: 'diff --git a/a.go b/a.go\n--- a/a.go\n+++ b/a.go\n@@ -1 +1 @@\n-old\n+cached child content\n' }
      : { kind: 'files', files: [{ path: 'a.go', status: 'M' }] }
  })
  Object.assign(app.props, { fetchModuleEntry: async () => entry, fetchSubmoduleChanges: read })
  await app.start()
  await openCompare()
  await pickModule('backend')
  const preview = single ? 'cached child content' : 'inner.go'
  expect(content('workbench')).toContain(preview)
  await click(buttonNamed(document.getElementById('workbench')!, en.submoduleParent))
  await advance()
  returning = true
  app.fetchWorktreeStatus.mockClear()
  app.fetchCompare.mockClear()
  await pickModule('backend')
  expect(app.fetchWorktreeStatus.mock.calls.some(([, dir]) => dir === app.root)).toBe(true)
  expect(content('workbench')).toContain(preview)
  expect(app.fetchCompare.mock.calls.some(([dir]) => dir === app.root)).toBe(false)
  await act(async () => { refresh.resolve() })
  await advance()
  expect(content('workbench')).toContain('inner.go')
  expect(content('workbench')).not.toContain('cached child content')
  expect(app.fetchCompare).toHaveBeenLastCalledWith(app.root, 'main', 'child-dev', expect.any(AbortSignal))
  expect(app.runGitOp).not.toHaveBeenCalled()
})

it('offers a working tree target alongside child branches and freezes a non-checked-out base', async () => {
  const app = submoduleFixture()
  const sha = 'd'.repeat(40)
  app.fetchCompare.mockImplementation(async (dir, base, head) => ({
    ...stats([], 0, dir), referenceRange: { base: sha, head: base === head ? sha : 'a'.repeat(40) },
  }))
  const read = vi.fn(async () => ({ kind: 'files', files: [] }))
  Object.assign(app.props, { fetchSubmoduleChanges: read })
  await app.start()
  await openCompare()
  await pickModule('backend')
  const panel = document.getElementById('workbench')!
  await click(panel.querySelector<HTMLButtonElement>('button[title="child-dev"][aria-expanded]')!)
  const option = (label: string) => panel.querySelector<HTMLButtonElement>(`[role="option"][title="${label}"]`)!
  expect(option(en.workingTree)).toBeTruthy()
  await click(option(en.workingTree))
  await advance()
  expect(app.fetchCompare).toHaveBeenLastCalledWith(app.root, 'main', 'main', expect.any(AbortSignal))
  expect(read).toHaveBeenCalledWith(path, { path: 'backend', base: sha, target: null }, expect.any(AbortSignal))
  await click(panel.querySelector<HTMLButtonElement>(`button[title="${en.workingTree}"][aria-expanded]`)!)
  await click(option('child-dev'))
  expect(app.fetchCompare).toHaveBeenLastCalledWith(app.root, 'main', 'child-dev', expect.any(AbortSignal))
})

it('keeps discovery stable when Git normalizes a Windows session path', async () => {
  const app = submoduleFixture()
  Object.assign(app.props, { useSessions: () => 'C:\\repo' })
  app.fetchStats.mockImplementation(async () => stats([], 0, path))
  await app.start()
  const reads = app.fetchFileSides.mock.calls.filter(([, name]) => name === '.gitmodules')
  expect(reads.map(([source]) => source)).toEqual([path])
})

function changedCheckout() {
  const app = submoduleFixture()
  Object.assign(app.props, { fetchSubmoduleChanges: vi.fn(async () => ({ kind: 'files', files: [] })) })
  const name = 'src/server.go'
  const parent = { ...main, path: 'backend' }
  app.fetchStats.mockImplementation(async dir => dir === app.root
    ? { ...stats([main, { ...main, path: name }], 0, dir), branch: 'child-dev' } : stats([main, parent], 0, dir))
  return { app, name, parent }
}

it('enters the child Changes tree on a single click and restores the parent without a nested preview', async () => {
  const { app, name } = changedCheckout()
  const entry = vi.fn(async () => ({ kind: 'module', root: app.root, head: 'e'.repeat(40), branch: 'child-dev', hasManifest: false }))
  Object.assign(app.props, { fetchModuleEntry: entry })
  await app.start()
  const win = document.getElementById('workbench')!
  await click(changesRow('backend'))
  await advance()
  expect(win.querySelector('[data-gs-part="module-bar"] code')?.textContent).toBe('backend')
  expect(win.querySelector('[data-dock-page]')?.getAttribute('data-dock-page')).toBe('files')
  expect(changesRow(name)).toBeTruthy()
  expect(changesRow('backend')).toBeNull()
  expect(entry).toHaveBeenCalledWith(path, 'backend', expect.any(AbortSignal))
  expect(app.props.fetchSubmoduleChanges).not.toHaveBeenCalled()
  expect(app.runGitOp).not.toHaveBeenCalled()
  await click(changesRow(name))
  expect(app.fetchFileSides).toHaveBeenCalledWith(app.root, name, 'unstaged', expect.any(AbortSignal))
  expect(win.querySelector('[data-dock-page]')?.getAttribute('data-dock-page')).toBe('code')
  await click(buttonNamed(win, en.submoduleParent))
  await advance(1200)
  expect(changesRow('backend')).toBeTruthy()
  expect(changesRow(name)).toBeNull()
  expect(win.querySelector('[data-dock-page]')?.getAttribute('data-dock-page')).toBe('files')
  expect(win.textContent).not.toContain(en.submoduleParent)
  expect(app.props.fetchSubmoduleChanges).not.toHaveBeenCalled()
})

it('does not enter an automatically selected gitlink on initial load, refresh or Back', async () => {
  const { app, name, parent } = changedCheckout()
  const read = app.fetchStats.getMockImplementation()!
  app.fetchStats.mockImplementation(async (...args) => args[0] === path ? stats([parent]) : read(...args))
  await app.start()
  await advance(1000)
  expect(document.querySelector('#workbench [data-dock-page]')?.getAttribute('data-dock-page')).toBe('files')
  expect(content('workbench')).not.toContain(en.submoduleParent)
  expect(app.props.fetchSubmoduleChanges).not.toHaveBeenCalled()
  await click(changesRow('backend'))
  await advance()
  expect(changesRow(name)).toBeTruthy()
  await click(buttonNamed(document.getElementById('workbench')!, en.submoduleParent))
  await app.change(['backend'])
  await advance(MIN_AUTO_INTERVAL_MS + REFRESH_BATCH_MS)
  expect(changesRow('backend')).toBeTruthy()
  expect(content('workbench')).not.toContain(en.submoduleParent)
  expect(app.props.fetchSubmoduleChanges).not.toHaveBeenCalled()
})

it('enters an unlisted gitlink even if its manifest is still loading at click time', async () => {
  const { app, name } = changedCheckout()
  const wait = Promise.withResolvers<void>()
  const read = app.fetchFileSides.getMockImplementation()!
  app.fetchFileSides.mockImplementation(async (...args) => {
    if (args[1] === '.gitmodules') await wait.promise
    return read(...args)
  })
  await app.start()
  expect(document.querySelector('#workbench [data-gs-part="module-picker"]')).toBeNull()
  await click(changesRow('backend'))
  await advance()
  expect(changesRow(name)).toBeTruthy()
  await act(async () => wait.resolve())
  await advance()
  expect(changesRow(name)).toBeTruthy()
  expect(app.props.fetchSubmoduleChanges).not.toHaveBeenCalled()
})

it('keeps a newer ordinary Changes selection when a slow module entry resolves', async () => {
  const { app } = changedCheckout()
  const pending = Promise.withResolvers<void>()
  const entry = vi.fn(async () => {
    await pending.promise
    return { kind: 'module', root: app.root, head: 'a'.repeat(40), branch: 'child-dev', hasManifest: false }
  })
  Object.assign(app.props, { fetchModuleEntry: entry })
  await app.start()
  await click(changesRow('backend'))
  expect(entry).toHaveBeenCalledWith(path, 'backend', expect.any(AbortSignal))
  await click(changesRow(main.path))
  await act(async () => pending.resolve())
  await advance()
  expect(content('workbench')).not.toContain(en.submoduleParent)
  expect(changesRow('backend')).toBeTruthy()
  expect(document.querySelector('#workbench [data-gs-part="file-navigation"]')?.textContent).toContain(main.path)
  expect(app.props.fetchSubmoduleChanges).not.toHaveBeenCalled()
})

it('cancels gitlink discovery if the user returns to the Changes list before file data arrives', async () => {
  const { app } = changedCheckout()
  const pending = Promise.withResolvers<void>()
  const read = app.fetchFileSides.getMockImplementation()!
  app.fetchFileSides.mockImplementation(async (...args) => {
    if (args[1] === 'backend') await pending.promise
    const sides = await read(...args)
    return args[1] === '.gitmodules' ? { ...sides!, targetText: '' } : sides
  })
  await app.start()
  await click(changesRow('backend'))
  await click(document.querySelector<HTMLButtonElement>('#workbench [data-gs-part="file-navigation"] button')!)
  await act(async () => pending.resolve())
  await advance()
  expect(changesRow('backend')).toBeTruthy()
  expect(content('workbench')).not.toContain(en.submoduleParent)
  expect(app.props.fetchSubmoduleChanges).not.toHaveBeenCalled()
})

it('stays in the parent when the Changes link points to an unavailable checkout', async () => {
  const { app } = changedCheckout()
  Object.assign(app.props, { fetchModuleEntry: async () => ({ kind: 'unavailable' }) })
  await app.start()
  await click(changesRow('backend'))
  await advance()
  expect(content('workbench')).toContain(en.submoduleUnavailable)
  expect(content('workbench')).not.toContain(en.submoduleParent)
  expect(app.runGitOp).not.toHaveBeenCalled()
  expect(app.fetchStats.mock.calls.some(([dir]) => dir === app.root)).toBe(false)
  expect(app.props.fetchSubmoduleChanges).not.toHaveBeenCalled()
})

it('stages selected files only in the child after entering through the Changes tree', async () => {
  const { app, name } = changedCheckout()
  await app.start()
  await click(changesRow('backend'))
  await advance()
  const tick = tickFor(name)
  const status = app.fetchStats.getMockImplementation()!
  app.fetchStats.mockImplementationOnce(async (...args) => {
    const snapshot = (await status(...args))!
    return { ...snapshot, files: snapshot.files.map(file => file.path === name ? { ...file, staged: true, unstaged: false } : file) }
  })
  await click(tick)
  await advance(1200)
  expect(app.runGitOp).toHaveBeenCalledWith('stage', app.root, { paths: [name] }, expect.any(AbortSignal))
  expect(app.props.fetchSubmoduleChanges).not.toHaveBeenCalled()
})

it('keeps unsaved parent edits until the user confirms entering a child from Changes', async () => {
  const { app, name } = changedCheckout()
  await app.start()
  const win = document.getElementById('workbench')!
  const editor = () => EditorView.findFromDOM(win.querySelector('.cm-editor')!)!
  await act(async () => { editor().dispatch({ changes: { from: 0, insert: 'unsaved_' } }) })
  await click(changesRow('backend'))
  await click(buttonNamed(win, en.unsavedStay))
  expect(editor().state.doc.toString()).toContain('unsaved_')
  expect(changesRow(name)).toBeNull()
  await click(changesRow('backend'))
  await click(buttonNamed(win, en.unsavedLeave))
  await advance()
  expect(changesRow(name)).toBeTruthy()
  expect(app.runGitOp).not.toHaveBeenCalled()
})

it('opens a nested module in place and returns one Changes tree at a time', async () => {
  const { app, parent } = changedCheckout()
  const nested = app.root + '/frontend'
  const read = app.fetchWorktreeStatus.getMockImplementation()!
  app.fetchWorktreeStatus.mockImplementation(async (...args) => args[1] !== nested ? read(...args) : {
    ...(await read(...args))!, repoRoot: nested, mainWorktreePath: nested, worktrees: [{ path: nested, branch: 'nested', head: 'abc' }],
  })
  app.fetchStats.mockImplementation(async dir => stats(dir === path ? [parent] :
    [{ ...main, path: dir === app.root ? 'frontend' : 'child.txt' }], 0, dir))
  await app.start()
  const win = document.getElementById('workbench')!
  for (const module of ['backend', 'frontend']) {
    await click(changesRow(module))
    await advance()
    expect(win.querySelector('[data-gs-part="module-bar"] code')?.textContent).toBe(module)
  }
  expect(changesRow('child.txt')).toBeTruthy()
  for (const name of ['frontend', 'backend']) {
    await click(buttonNamed(win, en.submoduleParent))
    await advance()
    expect(changesRow(name)).toBeTruthy()
    expect(win.querySelector('[data-dock-page]')?.getAttribute('data-dock-page')).toBe('files')
  }
  expect(app.props.fetchSubmoduleChanges).not.toHaveBeenCalled()
  expect(app.runGitOp).not.toHaveBeenCalled()
})

it('treats a stale manifest entry as a regular file in Changes', async () => {
  const { app } = changedCheckout()
  Object.assign(app.props, { fetchModuleEntry: async () => ({ kind: 'file' }) })
  const read = app.fetchFileSides.getMockImplementation()!
  app.fetchFileSides.mockImplementation(async (...args) => args[1] !== 'backend' ? read(...args) : {
    ...(await read(...args))!, targetText: 'a normal file\n', submodule: undefined,
  })
  await app.start()
  await click(changesRow('backend'))
  await advance()
  expect(content('workbench')).toContain('a normal file')
  expect(content('workbench')).not.toContain(en.submoduleUnavailable)
  expect(content('workbench')).not.toContain(en.submoduleParent)
  expect(app.fetchStats.mock.calls.some(([dir]) => dir === app.root)).toBe(false)
})

async function selectWorkingComparison() {
  const { app, name } = changedCheckout()
  const status = app.fetchWorktreeStatus.getMockImplementation()!
  app.fetchWorktreeStatus.mockImplementation(async (...args) => args[1] !== app.root ? status(...args) : {
    ...(await status(...args))!, branches: ['child-dev'], remoteBranches: [],
    worktrees: [{ path: app.root, branch: 'child-dev', head: 'e'.repeat(40) }],
  })
  const read = vi.fn<NonNullable<WorkbenchProps['fetchSubmoduleChanges']>>(async (_, request) => request.file
    ? { kind: 'diff', diff: 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+' + request.file + '\n' }
    : { kind: 'files', files: [{ path: 'main.go', status: 'M' }, { path: name, status: 'M' }] })
  Object.assign(app.props, { fetchSubmoduleChanges: read })
  await app.start()
  await openCompare()
  await pickModule('backend')
  const win = document.getElementById('workbench')!
  const preview = () => win.querySelector<HTMLElement>('[data-gs-part="module-comparison"]')!
  await click(preview().querySelector<HTMLButtonElement>(`button[title="${name}"]`)!)
  return { app, name, win, preview }
}

it('opens the selected file directly for editing in its own checkout', async () => {
  const { app, name, win, preview } = await selectWorkingComparison()
  await click(buttonNamed(preview(), en.editFile))
  await advance()
  expect(win.querySelector('[data-dock-page]')?.getAttribute('data-dock-page')).toBe('code')
  expect(win.querySelector('[data-gs-part="fileView"] .cm-editor')).toBeTruthy()
  expect(app.fetchFileSides).toHaveBeenCalledWith(app.root, name, 'unstaged', expect.any(AbortSignal))
  expect(app.runGitOp).not.toHaveBeenCalled()
})

it('opens file history in the child with an exact repository-relative path', async () => {
  const { app, name, preview } = await selectWorkingComparison()
  await click(buttonNamed(preview(), en.tabHistory))
  await advance(350)
  const calls = app.fetchCommits.mock.calls.filter(([root]) => root === app.root)
  expect(calls.length).toBeGreaterThan(0)
  expect(calls.every(([, , , , filter]) => filter.paths.length === 1 && filter.paths[0] === name)).toBe(true)
  expect(app.runGitOp).not.toHaveBeenCalled()
})

it('waits for child branches before comparing a changed module', async () => {
  const { app } = changedCheckout()
  const getStatus = app.fetchWorktreeStatus.getMockImplementation()!
  const pending = Promise.withResolvers<void>()
  Object.assign(app.props, { fetchModuleEntry: async () => ({
    kind: 'module', root: app.root, branch: 'child-dev', head: 'e'.repeat(40), hasManifest: false,
  }) })
  app.fetchWorktreeStatus.mockImplementation(async (...args) => {
    if (args[1] === app.root) await pending.promise
    return getStatus(...args)
  })
  await app.start()
  await click(changesRow('backend'))
  await advance()
  await openCompare()
  expect(app.fetchCompare).not.toHaveBeenCalled()
  await act(async () => pending.resolve())
  await advance()
  expect(app.fetchCompare).toHaveBeenCalledExactlyOnceWith(app.root, 'main', 'child-dev', expect.any(AbortSignal))
})

it('starts independent checks together, shows the destination and reuses the verified status without off-tab reads', async () => {
  const app = submoduleFixture()
  const read = app.fetchFileSides.getMockImplementation()!
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  app.fetchFileSides.mockImplementation(async (...args) => {
    if (args[1] === 'backend') await wait
    return read(...args)
  })
  const sync = vi.fn(app.props.fetchSync)
  Object.assign(app.props, { fetchSync: sync })
  const statsRead = app.fetchStats.getMockImplementation()!
  app.fetchStats.mockImplementation(async dir => dir === app.root ? { ...stats([main], 0, dir), branch: 'child-dev' } :
    statsRead(dir, new AbortController().signal, false))
  await app.start()
  await openMenu(en.tabsLabel)
  await click(Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find(el => el.textContent === en.tabFiles)!)
  await pickModule('backend')
  expect(document.querySelector('#workbench [aria-busy=true]')?.textContent).toContain('backend')
  const checks = () => app.fetchWorktreeStatus.mock.calls.filter(([, dir]) => dir === app.root)
  expect(checks()).toHaveLength(1)
  expect(app.tree.mock.calls.some(([dir]) => dir === app.root)).toBe(false)
  await act(async () => { release() })
  await advance(1500)
  expect(app.tree.mock.calls.at(-1)?.[0]).toBe(app.root)
  expect(checks()).toHaveLength(1)
  expect(app.fetchFileDiff.mock.calls.some(([dir]) => dir === app.root)).toBe(false)
  expect(app.fetchCommits.mock.calls.some(([dir]) => dir === app.root)).toBe(false)
  expect(sync.mock.calls.some(([dir]) => dir === app.root)).toBe(false)
})

it('does not enter a slow submodule after a newer choice or a regular Files click', async () => {
  const app = submoduleFixture()
  const read = app.fetchFileSides.getMockImplementation()!
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  app.fetchFileSides.mockImplementation(async (...args) => {
    if (args[1] === 'backend') await wait
    return read(...args)
  })
  app.tree.mockImplementation(async () => ({ paths: ['backend','plain.txt'], truncated: false }))
  await app.start()
  await openMenu(en.tabsLabel)
  await click(Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find(el => el.textContent === en.tabFiles)!)
  const row = (name: string) => document.querySelector<HTMLButtonElement>(`#workbench [data-gs-part="fileTree"] button[title="${name}"]`)!
  await click(row('backend'))
  await app.change(null)
  await app.change(null)
  expect(app.tree).toHaveBeenCalledOnce()
  await click(row('plain.txt'))
  expect(app.tree).toHaveBeenCalledTimes(2)
  await act(async () => { release() })
  await advance()
  expect(content('workbench')).not.toContain(en.submoduleParent)
  expect(app.tree.mock.calls.some(([dir]) => dir === app.root)).toBe(false)
})

it('prepares only one Files candidate and never reads a child when the manifest points at an ordinary file', async () => {
  const app = submoduleFixture()
  const read = app.fetchFileSides.getMockImplementation()!
  app.fetchFileSides.mockImplementation(async (...args) => args[1] === 'backend' ?
    { ...(await read(...args))!, submodule: undefined } : read(...args))
  await app.start()
  await openMenu(en.tabsLabel)
  await click(Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find(el => el.textContent === en.tabFiles)!)
  await advance(1500)
  expect(app.fetchFileSides.mock.calls.filter(([, name]) => name === 'backend')).toHaveLength(1)
  expect(app.fetchFileSides.mock.calls.some(([, name]) => name === 'frontend')).toBe(false)
  expect(app.fetchWorktreeStatus.mock.calls.every(([, dir]) => dir === path)).toBe(true)
  expect(app.tree.mock.calls.every(([dir]) => dir === path)).toBe(true)
})

it('uses idle time in Files to prepare the first verified module before the first click', async () => {
  const app = submoduleFixture()
  await app.start()
  await openMenu(en.tabsLabel)
  await click(Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find(el => el.textContent === en.tabFiles)!)
  await advance(1000)
  expect(app.tree.mock.calls.filter(([dir]) => dir === app.root)).toHaveLength(1)
  expect(content('workbench')).not.toContain('README.md')
  await pickModule('backend')
  expect(document.querySelector('#workbench [data-gs-part="fileTree"] button[title="README.md"]')).toBeTruthy()
  expect(app.fetchWorktreeStatus.mock.calls.filter(([, dir]) => dir === app.root)).toHaveLength(1)
})

it('prepares the next sibling on idle and only warms the tree after verifying its gitlink and root', async () => {
  const app = submoduleFixture()
  const sibling = path + '/frontend'
  const read = app.fetchWorktreeStatus.getMockImplementation()!
  app.fetchWorktreeStatus.mockImplementation(async (...args) => args[1] === sibling ? {
    ...(await read('', app.root, args[2], true))!, repoRoot: sibling, mainWorktreePath: sibling,
    worktrees: [{ path: sibling, branch: 'client-branch', head: '456' }],
  } : read(...args))
  app.tree.mockImplementation(async dir => ({ paths: dir === path ? ['frontend', 'backend'] :
    dir === sibling ? ['client.ts'] : ['server.ts'], truncated: false }))
  await app.start()
  await openMenu(en.tabsLabel)
  await click(Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find(el => el.textContent === en.tabFiles)!)
  await pickModule('backend')
  await advance(1000)
  expect(app.tree.mock.calls.filter(([dir]) => dir === sibling)).toHaveLength(1)
  expect(app.fetchWorktreeStatus.mock.calls.filter(([, dir]) => dir === sibling)).toHaveLength(1)
  const win = document.getElementById('workbench')!
  expect(win.textContent).not.toContain('client.ts')
  const next = win.querySelector<HTMLButtonElement>('[data-gs-part="module-sibling"]')!
  await click(next)
  expect(win.textContent).toContain('client.ts')
  expect(app.fetchWorktreeStatus.mock.calls.filter(([, dir]) => dir === sibling)).toHaveLength(1)
  expect(app.runGitOp).not.toHaveBeenCalled()
  await advance(1000)
  app.fetchWorktreeStatus.mockClear()
  await click(win.querySelector<HTMLButtonElement>('[data-gs-part="module-sibling"]')!)
  expect(win.textContent).toContain('server.ts')
  expect(win.textContent).not.toContain('client.ts')
  expect(app.fetchWorktreeStatus.mock.calls.filter(([, dir]) => dir === app.root)).toHaveLength(0)
})

it('shows a prior child branch and tree immediately while validating, with no new child reads until confirmed', async () => {
  const app = submoduleFixture()
  await app.start()
  await openMenu(en.tabsLabel)
  await click(Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find(el => el.textContent === en.tabFiles)!)
  await pickModule('backend')
  const win = document.getElementById('workbench')!
  await click(buttonNamed(win, en.submoduleParent))
  await advance()
  const status = app.fetchWorktreeStatus.getMockImplementation()!
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  app.fetchWorktreeStatus.mockImplementation(async (...args) => {
    if (args[1] === app.root) await wait
    return status(...args)
  })
  app.fetchStats.mockClear()
  app.tree.mockClear()
  await pickModule('backend')
  expect(win.querySelector('[data-gs-part="header"]')?.textContent).toContain('child-dev')
  expect(win.querySelector('[data-gs-part="fileTree"] button[title="README.md"]')).toBeTruthy()
  expect(win.querySelector('[data-gs-part="module-verifying"]')).toBeTruthy()
  expect(app.tree.mock.calls.filter(([dir]) => dir === app.root)).toHaveLength(0)
  expect(app.fetchStats.mock.calls.filter(([dir]) => dir === app.root)).toHaveLength(0)
  await act(async () => { release() })
  await advance()
  expect(win.querySelector('[data-gs-part="module-verifying"]')).toBeNull()
  expect(app.tree.mock.calls.filter(([dir]) => dir === app.root)).toHaveLength(1)
})

it('drops a stale preview when the checkout disappeared and refuses writes to its parent', async () => {
  const app = submoduleFixture()
  app.fetchStats.mockImplementation(async dir => ({ ...stats([main], 0, dir), branch: dir === path ? branch : 'child-dev' }))
  const win = () => document.getElementById('workbench')!
  await app.start()
  await pickModule('backend')
  await click(buttonNamed(win(), en.submoduleParent))
  await advance()
  const normal = app.fetchWorktreeStatus.getMockImplementation()!
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  app.fetchWorktreeStatus.mockImplementation(async (...args) => {
    if (args[1] === app.root) await wait
    return normal('', path, args[2], true)
  })
  app.fetchFileSides.mockClear()
  await pickModule('backend')
  expect(win().querySelector('[data-gs-part="module-verifying"]')).toBeTruthy()
  expect(win().textContent).toContain('child file contents')
  expect(app.fetchFileSides.mock.calls.some(([dir]) => dir === app.root)).toBe(false)
  await act(async () => { release() })
  await advance()
  expect(win().textContent).toContain(en.submoduleUnavailable)
  expect(win().textContent).not.toContain('child file contents')
  expect(app.runGitOp).not.toHaveBeenCalled()
})

it('rejects a watched checkout whose fresh worktree list belongs to the parent', async () => {
  const app = submoduleFixture()
  const read = app.fetchWorktreeStatus.getMockImplementation()!
  app.fetchWorktreeStatus.mockImplementation(async (...args) => args[1] === app.root
    ? { ...(await read('', path, args[2], true))!, repoRoot: app.root } : read(...args))
  await app.start()
  await openCompare()
  await pickModule('backend')
  expect(content('workbench')).toContain(en.submoduleUnavailable)
  expect(app.fetchCompare.mock.calls.every(([dir]) => dir === path)).toBe(true)
})

it('refuses to open an uninitialized child that resolves to its parent repository', async () => {
  const app = submoduleFixture(false)
  await app.start()
  await openCompare()
  await pickModule('backend')
  expect(content('workbench')).toContain(en.submoduleUnavailable)
  expect(app.fetchCompare.mock.calls.every(([cwd]) => cwd === path)).toBe(true)
})

it('blocks an already open module when Git begins reporting parent worktrees', async () => {
  const app = submoduleFixture()
  await app.start()
  await openCompare()
  await pickModule('backend')
  expect(content('workbench')).toContain('inner.go')
  const parent = await app.fetchWorktreeStatus('', path, new AbortController().signal, true)
  app.fetchWorktreeStatus.mockResolvedValue(parent)
  await click(document.querySelector<HTMLButtonElement>(`#workbench button[aria-label="${en.refresh}"]`)!)
  await advance()
  expect(content('workbench')).toContain(en.submoduleUnavailable)
  expect(content('workbench')).not.toContain('inner.go')
  await click(buttonNamed(document.getElementById('workbench')!, en.submoduleParent))
  expect(app.fetchCompare.mock.calls.at(-1)?.[0]).toBe(path)
  expect(app.runGitOp).not.toHaveBeenCalled()
})

it('reopens the floating parent chip at the parent after closing inside a child', async () => {
  const app = submoduleFixture()
  app.openDock.mockReturnValue(false)
  await app.start()
  const open = () => click(document.querySelector<HTMLButtonElement>('#summary button')!)
  await open()
  const overlay = '[data-gs-part="overlay"]:not([data-dock-page])'
  await pickModule('backend', overlay)
  expect(document.querySelector(overlay)?.textContent).toContain(en.submoduleParent)
  await click(document.querySelector<HTMLButtonElement>(`${overlay} button[aria-label="${en.close}"]`)!)
  await open()
  await advance()
  expect(document.querySelector(overlay)?.textContent).not.toContain(en.submoduleParent)
  expect(document.querySelector(overlay)?.textContent).not.toContain('child-dev')
})

it('keeps detached HEAD and child remote branches available in History', async () => {
  const app = submoduleFixture()
  app.fetchStats.mockImplementation(async dir => ({ ...stats([], 0, dir), branch: '', detached: true }))
  await app.start()
  await openMenu(en.tabsLabel)
  await click(Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find(el => el.textContent === en.tabHistory)!)
  await pickModule('backend')
  await click(document.querySelector<HTMLButtonElement>('#workbench button[title="HEAD"][aria-expanded]')!)
  expect(content('workbench')).toContain('origin/child-release')
  expect(buttonNamed(document.getElementById('workbench')!, 'HEAD')).toBeDefined()
})

it('still opens a regular file when .gitmodules has a stale entry for it', async () => {
  const app = submoduleFixture()
  const read = app.fetchFileSides.getMockImplementation()!
  app.fetchFileSides.mockImplementation((dir, name, ...args) => read(dir, name === 'backend' ? 'plain.txt' : name, ...args))
  await app.start()
  await openMenu(en.tabsLabel)
  await click(Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find(el => el.textContent === en.tabFiles)!)
  await click(document.querySelector<HTMLButtonElement>('#workbench [data-gs-part="fileTree"] button[title="backend"]')!)
  await advance()
  expect(content('workbench')).toContain('child file contents')
  expect(content('workbench')).not.toContain(en.submoduleUnavailable)
})

it.each([true, false])('opens a clean module from Files and keeps its scope in Compare (hints ready: %s)', async hints => {
  const app = submoduleFixture()
  if (!hints) {
    const read = app.fetchFileSides.getMockImplementation()!
    app.fetchFileSides.mockImplementation((dir, name, ...args) =>
      name === '.gitmodules' ? Promise.resolve(null) : read(dir, name, ...args))
  }
  await app.start()
  await openMenu(en.tabsLabel)
  await click(Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find(el => el.textContent === en.tabFiles)!)
  const inFiles = (name: string) => document.querySelector<HTMLElement>(`#workbench [data-gs-part="fileTree"] button[title="${name}"]`)!
  await click(inFiles('backend'))
  await advance()
  expect(app.tree.mock.calls.at(-1)?.[0]).toBe(app.root)
  expect(content('workbench')).not.toContain('Subproject commit')
  await click(inFiles('README.md'))
  expect(content('workbench')).toContain('child file contents')
  await openCompare()
  expect(app.fetchCompare).toHaveBeenLastCalledWith(app.root, 'main', 'child-dev', expect.any(AbortSignal))
  expect(app.runGitOp).not.toHaveBeenCalled()
})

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

async function changeBinding(app: ReturnType<typeof fixture>, from = path, to = otherRoot) {
  app.setBinding({ repoRoot: path, worktreePath: to, name: 'other', enteredAt: '2026-11-19T00:00:00Z' })
  await app.emit({ type: 'bindings' }, from)
  await advance(MIN_AUTO_INTERVAL_MS + REFRESH_BATCH_MS)
  await advance()
  expect(app.fetchStats.mock.calls.at(-1)?.[0]).toBe(to)
}

const rollbackButton = (file: string, label = en.discardAction) =>
  document.querySelector<HTMLButtonElement>(`#workbench button[aria-label="${label} ${file}"]`)!
const rollbackDialog = () => document.querySelector<HTMLElement>('#workbench [role="alertdialog"]')

it('offers a modified file restore immediately and never reads a second status before confirmation', async () => {
  const app = fixture(0, [main])
  const read = vi.fn<WorkbenchProps['fetchDiscardPlan']>(() => new Promise(() => {}))
  Object.assign(app.props, { fetchDiscardPlan: read })
  await app.start()
  await click(rollbackButton(main.path))
  expect(rollbackDialog()?.textContent).toContain(t('discardBodyRestore', { path: main.path, added: 1, deleted: 1 }))
  expect(buttonNamed(rollbackDialog()!, en.discardConfirm).disabled).toBe(false)
  expect(read).not.toHaveBeenCalled()
  expect(app.runGitOp).not.toHaveBeenCalled()
  await click(buttonNamed(rollbackDialog()!, en.discardCancel))
  expect(rollbackDialog()).toBeNull()
  expect(app.runGitOp).not.toHaveBeenCalled()
})

it('allows cancelling a slow file check and ignores even a late automatic recovery', async () => {
  const app = fixture(0, [{ ...main, status: 'deleted' }])
  const preview = Promise.withResolvers<Awaited<ReturnType<WorkbenchProps['fetchDiscardPlan']>>>()
  const read = vi.fn<WorkbenchProps['fetchDiscardPlan']>(() => preview.promise)
  Object.assign(app.props, { fetchDiscardPlan: read })
  await app.start()
  await click(rollbackButton(main.path))
  expect(rollbackDialog()?.textContent).toContain(main.path)
  expect(buttonNamed(rollbackDialog()!, en.discardConfirm).disabled).toBe(true)
  await act(async () => { window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' })) })
  expect(read.mock.calls[0]![2].aborted).toBe(true)
  await act(async () => preview.resolve({ kind: 'plan', plan: { effect: 'recover', irreversible: false } }))
  expect(rollbackDialog()).toBeNull()
  expect(app.runGitOp).not.toHaveBeenCalled()
})

it('waits for the deletion warning before enabling a new file rollback', async () => {
  const app = fixture(0, [{ ...main, status: 'untracked' }])
  const preview = Promise.withResolvers<Awaited<ReturnType<WorkbenchProps['fetchDiscardPlan']>>>()
  Object.assign(app.props, { fetchDiscardPlan: () => preview.promise })
  await app.start()
  await click(rollbackButton(main.path))
  expect(buttonNamed(rollbackDialog()!, en.discardConfirm).disabled).toBe(true)
  await act(async () => preview.resolve({ kind: 'plan', plan: { effect: 'delete', irreversible: true } }))
  expect(rollbackDialog()?.textContent).toContain(t('discardBodyDelete', { path: main.path }))
  expect(buttonNamed(rollbackDialog()!, en.discardConfirm).disabled).toBe(false)
  expect(app.runGitOp).not.toHaveBeenCalled()
})

it('keeps folder rollback disabled until the host returns the file list and token', async () => {
  const app = fixture(0, [{ ...main, path: 'src/main.go' }])
  const preview = Promise.withResolvers<Awaited<ReturnType<WorkbenchProps['fetchDiscardFolderPlan']>>>()
  Object.assign(app.props, { fetchDiscardFolderPlan: () => preview.promise })
  await app.start()
  await click(rollbackButton('src', en.discardFolderAction))
  expect(rollbackDialog()?.textContent).toContain('src')
  expect(buttonNamed(rollbackDialog()!, en.discardConfirm).disabled).toBe(true)
  await act(async () => preview.resolve({ files: [{ path: 'src/main.go', effect: 'restore' }], token: 'verified' }))
  expect(rollbackDialog()?.textContent).toContain('src/main.go')
  expect(buttonNamed(rollbackDialog()!, en.discardConfirm).disabled).toBe(false)
  expect(app.runGitOp).not.toHaveBeenCalled()
  await click(buttonNamed(rollbackDialog()!, en.discardConfirm))
  expect(app.runGitOp).toHaveBeenCalledWith('discardFolder', path, { folder: 'src', token: 'verified' }, expect.any(AbortSignal))
})

it('does not replace a new restore dialog with a cancelled folder preview', async () => {
  const file = { ...main, path: 'src/main.go' }
  const app = fixture(0, [file])
  const preview = Promise.withResolvers<Awaited<ReturnType<WorkbenchProps['fetchDiscardFolderPlan']>>>()
  const read = vi.fn<WorkbenchProps['fetchDiscardFolderPlan']>(() => preview.promise)
  Object.assign(app.props, { fetchDiscardFolderPlan: read })
  await app.start()
  await click(rollbackButton('src', en.discardFolderAction))
  await click(buttonNamed(rollbackDialog()!, en.discardCancel))
  expect(read.mock.calls[0]![2].aborted).toBe(true)
  await click(rollbackButton(file.path))
  await act(async () => preview.resolve({ files: [{ path: 'src/late', effect: 'delete' }], token: 'stale' }))
  expect(document.querySelectorAll('#workbench [role="alertdialog"]')).toHaveLength(1)
  expect(rollbackDialog()?.textContent).toContain(file.path)
  expect(rollbackDialog()?.textContent).not.toContain('src/late')
  expect(app.runGitOp).not.toHaveBeenCalled()
})

it.each([true, false])('ignores a late file rollback preview after switching worktrees (irreversible=%s)', async irreversible => {
  const app = fixture(0, [{ ...main, status: 'untracked' }])
  const preview = Promise.withResolvers<Awaited<ReturnType<WorkbenchProps['fetchDiscardPlan']>>>()
  const request = vi.fn<WorkbenchProps['fetchDiscardPlan']>(() => preview.promise)
  Object.assign(app.props, { fetchDiscardPlan: request })
  await app.start()
  await click(document.querySelector<HTMLButtonElement>(`#workbench button[aria-label="${en.discardAction} ${main.path}"]`)!)
  expect(request).toHaveBeenCalledWith(path, main.path, expect.any(AbortSignal))
  await changeBinding(app)
  await act(async () => preview.resolve({ kind: 'plan', plan: { effect: irreversible ? 'restore' : 'recover', irreversible } }))
  expect(document.querySelector('#workbench [role="alertdialog"]')).toBeNull()
  expect(app.runGitOp).not.toHaveBeenCalled()
})

it.each(['file', 'block'])('dismisses an open %s rollback confirmation when the same file appears in another worktree', async kind => {
  const app = fixture(0, [main])
  await app.start()
  const label = kind === 'file' ? `${en.discardAction} ${main.path}` : en.blockDiscard
  if (kind === 'block') await openMenu(en.editorActions)
  await click(document.querySelector<HTMLElement>(`[aria-label="${label}"]`)!)
  expect(document.querySelector('#workbench [role="alertdialog"]')?.textContent).toContain(main.path)
  await changeBinding(app)
  expect(document.querySelector('#workbench [role="alertdialog"]')).toBeNull()
  expect(app.runGitOp).not.toHaveBeenCalled()
})

function commitFields(scope: string) {
  const message = document.querySelector<HTMLTextAreaElement>(scope + ' textarea[aria-label="' + en.commitPlaceholder + '"]')!
  const amend = message.parentElement!.querySelector<HTMLInputElement>('input[type=checkbox]')!
  return { message, amend, submit: buttonNamed(message.parentElement!, en.commit) }
}

async function typeDraft(scope: string, value: string) {
  const { message, amend } = commitFields(scope)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(message, value)
    message.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await click(amend)
  expect(commitFields(scope).submit.disabled).toBe(false)
}

it('keeps each worktree’s commit message and amend choice with its own checkout', async () => {
  const app = fixture()
  await app.start()
  await typeDraft('#workbench', 'draft in A')
  await changeBinding(app)
  expect(commitFields('#workbench').message.value).toBe('')
  expect(commitFields('#workbench').amend.checked).toBe(false)
  await typeDraft('#workbench', 'draft in B')
  await changeBinding(app, otherRoot, path)
  expect(commitFields('#workbench').message.value).toBe('draft in A')
  expect(commitFields('#workbench').amend.checked).toBe(true)
})

it.each([true, false])('keeps a late child commit result out of the reopened parent (success=%s)', async ok => {
  const app = submoduleFixture()
  app.openDock.mockReturnValue(false)
  const commit = Promise.withResolvers<Awaited<ReturnType<WorkbenchProps['runGitOp']>>>()
  app.runGitOp.mockImplementationOnce(() => commit.promise)
  await app.start()
  const open = () => click(document.querySelector<HTMLButtonElement>('#summary button')!)
  const overlay = '[data-gs-part="overlay"]:not([data-dock-page])'
  await open()
  await typeDraft(overlay, 'parent draft')
  await pickModule('backend', overlay)
  expect(commitFields(overlay).message.value).toBe('')
  await typeDraft(overlay, 'child draft')
  await click(commitFields(overlay).submit)
  expect(app.runGitOp).toHaveBeenCalledWith('commit', app.root, expect.objectContaining({ message: 'child draft', amend: true }), expect.any(AbortSignal))
  await click(document.querySelector<HTMLElement>(overlay)!)
  await open()
  await advance()
  expect(commitFields(overlay).message.value).toBe('parent draft')
  await act(async () => commit.resolve(ok ? { ok } : { ok, failure: 'unknown', error: 'child commit failed' }))
  expect(commitFields(overlay).message.value).toBe('parent draft')
  expect(commitFields(overlay).amend.checked).toBe(true)
  expect(document.querySelector(overlay)?.textContent).not.toContain(ok ? en['op.ok.commit'] : 'child commit failed')
  await pickModule('backend', overlay)
  expect(commitFields(overlay).message.value).toBe(ok ? '' : 'child draft')
  expect(commitFields(overlay).amend.checked).toBe(!ok)
})

it('leaves a completed commit banner behind when the worktree changes', async () => {
  const app = fixture()
  await app.start()
  await typeDraft('#workbench', 'completed commit')
  await click(commitFields('#workbench').submit)
  await advance()
  expect(content('workbench')).toContain(en['op.ok.commit'])
  expect(commitFields('#workbench').message.value).toBe('')
  expect(commitFields('#workbench').amend.checked).toBe(false)
  await changeBinding(app)
  expect(content('workbench')).not.toContain(en['op.ok.commit'])
})
