import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire, registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { Window } from 'happy-dom'

const packageDirectory = process.argv[2]
assert(packageDirectory, 'Pass the installed Git Workbench package directory')
const packageRoot = resolve(packageDirectory)
const tempRoot = await realpath(tmpdir())
const scratch = await mkdtemp(join(tempRoot, 'gitworkbench-smoke-'))
const repo = join(scratch, 'repo')
const linked = join(scratch, 'linked')
const gitEnvironment = { ...process.env, GIT_CONFIG_GLOBAL: join(scratch, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' }
const git = (...args) => execFileSync('git', args, { cwd: repo, env: gitEnvironment, encoding: 'utf8' }).trim()
const require = createRequire(import.meta.url)
const disposers = []
const effect = setup => disposers.push(setup())
let root
let window

try {
  await mkdir(repo)
  await mkdir(join(scratch, '.dsh'))
  await writeFile(gitEnvironment.GIT_CONFIG_GLOBAL, '')
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Git Workbench Smoke')
  git('config', 'user.email', 'workbench@example.test')
  git('config', 'core.autocrlf', 'false')
  await writeFile(join(repo, 'review.txt'), 'initial\n')
  git('add', 'review.txt')
  git('commit', '-qm', 'initial')
  const baseline = git('rev-parse', 'HEAD')
  await writeFile(join(repo, 'review.txt'), 'expected history text\n')
  git('add', 'review.txt')
  git('commit', '-qm', 'second')
  const tip = git('rev-parse', 'HEAD')
  git('worktree', 'add', '-qb', 'held-branch', linked)

  const hostUrl = pathToFileURL(await realpath(join(packageRoot, 'lib', 'index.js'))).href
  const hostModules = new Map([
    ['@deepseek-ai/dsh-tools', 'export const defineTool = tool => tool'],
    ['@deepseek-ai/dsh-typert-protocol', 'export const Remote = () => () => {}; export class TypertRemoteService { constructor(ctx) { this.ctx = ctx } }'],
    ['node:os', `export { tmpdir } from "node:os"; export const homedir = () => ${JSON.stringify(scratch)}`],
  ])
  const hooks = registerHooks({
    resolve(id, context, next) {
      const body = context.parentURL === hostUrl ? hostModules.get(id) : undefined
      return body === undefined ? next(id, context) : { url: 'data:text/javascript,' + encodeURIComponent(body), shortCircuit: true }
    },
  })
  let GitWorkbenchService
  try { ({ GitWorkbenchService } = await import(hostUrl)) } finally { hooks.deregister() }

  const gitCommands = []
  const host = new GitWorkbenchService({
    effect, inject() {}, tools: { register() {} }, events: { on() {} },
    subprocess: {
      spawn({ argv: [file, ...args], cwd, stdio, signal, env }) {
        gitCommands.push(args)
        const process = spawn(file, args, { cwd, stdio: [stdio.stdin, stdio.stdout, stdio.stderr], signal,
          env: { ...gitEnvironment, ...env }, windowsHide: true })
        return {
          stdout: process.stdout, stderr: process.stderr,
          done: new Promise((resolve, reject) => {
            process.once('close', (exitCode, signal) => resolve({ exitCode, signal }))
            process.once('error', reject)
          }),
        }
      },
    },
  })
  const signal = new AbortController().signal
  const summary = await host.commitStats(repo, tip, signal)
  assert.equal(summary.error, undefined, summary.error)
  assert.equal(summary.diff, '')
  assert.deepEqual(summary.files.map(file => file.path), ['review.txt'])
  assert.equal(gitCommands.some(args => args.includes('--unified=8')), false)
  const comparison = await host.compareRefs(repo, baseline, tip, signal)
  assert.equal(comparison.error, undefined, comparison.error)
  assert.equal(comparison.diff, '')
  assert.deepEqual(comparison.referenceRange, { base: baseline, head: tip })
  assert.equal(gitCommands.some(args => args.includes('--unified=8')), false)

  window = new Window({ url: 'http://localhost/' })
  for (const key of ['document', 'navigator', 'localStorage', 'MutationObserver', 'ResizeObserver', 'HTMLElement',
    'Element', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'CustomEvent', 'getComputedStyle',
    'requestAnimationFrame', 'cancelAnimationFrame']) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] })
  }
  globalThis.window = window
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1400 })
  const { act, createElement } = require('react')
  const { createRoot } = require('react-dom/client')
  let plugin
  window.__ModuleLoader__ = { load: ({ factory }) => { plugin = factory(require) } }
  new Function(await readFile(join(packageRoot, 'lib', 'client.js'), 'utf8'))()
  assert.equal(typeof plugin.apply, 'function')

  const routeParams = {
    stats: ['worktreePath', 'fresh'],
    worktreeStatus: ['sessionId', 'repoPath', 'fresh'],
    syncStatus: ['worktreePath'],
    styleGet: ['worktreePath'],
    commits: ['worktreePath', 'ref', 'skip', 'limit', 'filter'],
    commitStats: ['worktreePath', 'hash'],
    fileDiff: ['worktreePath', 'path', 'commit', 'base', 'head'],
  }
  const calls = []
  const registrations = new Map()
  const slots = {
    inject: (_name, register) => register(),
    register: (definition, component) => registrations.set(definition.name, { definition, component }),
  }
  let watcherReady = false
  const ctx = {
    slots, effect,
    inject(keys, register) {
      if (keys.includes('sidebarRight')) {
        register({ slots, effect, sidebarRight: { registerCloseHandler() {} }, sidebarRightTabs: { register() {} } })
      }
    },
    get: () => host,
    locale: {
      register(_ns, language, dict) {
        if (language === 'en') ctx.dictionary = dict
        return () => {}
      },
      bind: () => translate,
    },
    connection: { rpc: { async call(_channel, endpoint, { args }, signal) {
      const method = endpoint.slice('gitWorkbench/'.length)
      calls.push(method)
      assert(routeParams[method], `Unexpected RPC: ${method}`)
      return { ok: true, value: await host[method](...routeParams[method].map(name => args[name]), signal) }
    } } },
    remote: {
      $mount: async () => async () => {},
      $stream({ open }) {
        const controller = new AbortController()
        return {
          async *[Symbol.asyncIterator]() {
            for await (const value of open(controller.signal)) {
              if (value.type === 'ready') watcherReady = true
              yield { value, accept() {} }
            }
          },
          async dispose() { controller.abort() },
        }
      },
    },
  }
  const translate = (key, vars = {}) => ctx.dictionary[key].replace(/\{(\w+)\}/g, (_, name) => String(vars[name]))
  plugin.apply(ctx)
  const dock = registrations.get('sidebar.right.pane.tab')
  assert(dock, 'The packaged client must register the native dock')
  const mount = window.document.createElement('div')
  window.document.body.append(mount)
  root = createRoot(mount)
  const close = () => {}
  const tabInfo = { tab: { id: 'workbench', visible: true, actions: { close } } }
  await act(async () => root.render(createElement(dock.component, {
    ...dock.definition.inject(), t: translate, sessionId: 'smoke',
    useTabInfo: () => tabInfo,
    useSessions: select => select({ byId: { smoke: { cwd: repo } } }),
  })))

  async function waitFor(check, label) {
    for (let attempt = 0; attempt < 300; attempt++) {
      if (check()) return
      await act(async () => delay(40))
    }
    assert.fail(label)
  }
  const button = label => window.document.querySelector(`button[aria-label="${label}"]`)
  const named = (selector, text) => [...window.document.querySelectorAll(selector)].find(node => node.textContent === text)
  const click = target => act(async () => { assert(target); target.click() })

  await waitFor(() => watcherReady && mount.textContent.includes('Working tree'), 'Initial worktree status did not load with a native watcher')
  await act(async () => writeFile(join(repo, 'external.txt'), 'created outside the plugin\n'))
  await waitFor(() => mount.textContent.includes('external.txt'), 'External write did not refresh the packed workbench')
  console.log('Packed workbench refreshed after an external file write')

  await click(button(translate('repositoryMenu')))
  await waitFor(() => button(translate('switchBranch')), 'Switch Branch did not appear on the main worktree')
  await click(button(translate('switchBranch')))
  const held = named('[role="option"]', 'held-branch')
  assert(held, 'Occupied branch must remain visible')
  assert.equal(held.getAttribute('aria-disabled'), 'true')
  await click(held)
  assert(!calls.includes('switchBranch'))
  await act(async () => held.dispatchEvent(new window.MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true })))
  let copied
  Object.defineProperty(window.navigator.clipboard, 'writeText', { configurable: true, value: async value => { copied = value } })
  await click(named('[role="menuitem"]', translate('copyBranchName')))
  assert.equal(copied, 'held-branch')
  console.log('Occupied branch can be copied and cannot be checked out')

  await act(async () => button(translate('tabsLabel')).dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
  await click(named('[role="menuitemradio"]', translate('tabHistory')))
  const overlay = () => mount.querySelector('[data-dock-page]')
  const tree = () => mount.querySelector('[data-gs-part="tree"]')
  await waitFor(() => tree()?.textContent.includes('review.txt'), 'Commit file list did not appear')
  assert(overlay().hasAttribute('data-history-split'))
  assert.equal(overlay().getAttribute('data-dock-page'), 'files')
  assert.equal(mount.querySelector('[data-gs-part="diff"]'), null)
  const beforeOpening = calls.filter(method => method === 'fileDiff').length
  await click([...tree().querySelectorAll('button')].find(row => row.textContent.includes('review.txt')))
  await waitFor(() => mount.querySelector('[data-gs-part="diff"]')?.textContent.includes('expected history text'),
    'Opening a historical file did not load its diff')
  assert.equal(calls.filter(method => method === 'fileDiff').length, beforeOpening + 1)
  await click([...mount.querySelectorAll('[role="option"]')].find(row => row.textContent.includes('initial')))
  await waitFor(() => tree()?.textContent.includes('review.txt'), 'Selecting another commit did not return to its file list')
  assert.equal(overlay().getAttribute('data-dock-page'), 'files')
  assert.equal(mount.querySelector('[data-gs-part="diff"]'), null)
  assert.equal(calls.filter(method => method === 'fileDiff').length, beforeOpening + 1)
  console.log('Wide History renders the commit file list before fetching the selected diff')

  await act(async () => root.unmount())
  root = undefined
  const entered = await host.worktreeEnter('recovery', repo, 'recoverable', undefined, signal)
  assert(entered.ok, entered.error)
  const status = () => host.worktreeStatus('recovery', repo, true, signal)
  const original = await status()
  assert.equal(original.bindingMissing, false)
  const bound = original.binding
  assert.equal(await host.clearMissingWorktreeBinding('recovery', bound.worktreePath, bound.enteredAt, signal), false)
  git('worktree', 'remove', bound.worktreePath)
  assert.equal((await status()).bindingMissing, true)
  assert.equal(await host.clearMissingWorktreeBinding('recovery', bound.worktreePath, 'different binding', signal), false)
  assert.equal(await host.clearMissingWorktreeBinding('recovery', bound.worktreePath, bound.enteredAt, signal), true)
  assert.equal((await status()).binding, null)
  assert.equal(git('branch', '--show-current'), 'main')
  console.log('Missing worktree recovery verifies the directory and binding identity')

  const refs = ['create refs/heads/zz-retained-local ' + baseline, 'create refs/remotes/origin/zz-retained-remote ' + baseline]
  for (let i = 0; i < 500; i++) {
    refs.push('create refs/heads/recent-local-' + i + ' ' + tip, 'create refs/remotes/origin/recent-remote-' + i + ' ' + tip)
  }
  execFileSync('git', ['update-ref', '--stdin'], { cwd: repo, env: gitEnvironment, input: refs.join('\n') + '\n' })
  const recent = await status()
  assert(recent.branchesTruncated && recent.remoteBranchesTruncated)
  assert(!recent.branches.includes('zz-retained-local'))
  assert(!recent.remoteBranches.includes('origin/zz-retained-remote'))
  const searched = await host.searchBranches(repo, 'zz-retained-', signal)
  assert.deepEqual(searched.branches, ['zz-retained-local'])
  assert.deepEqual(searched.remoteBranches, ['origin/zz-retained-remote'])
  console.log('Branch search includes local and remote refs beyond the recent shortlist')
} finally {
  if (root) await require('react').act(async () => root.unmount())
  for (const dispose of disposers.reverse()) if (typeof dispose === 'function') await dispose()
  await window?.happyDOM.close()
  const target = await realpath(scratch)
  assert.equal(dirname(target), tempRoot)
  assert(basename(target).startsWith('gitworkbench-smoke-'))
  await rm(target, { recursive: true, maxRetries: 5, retryDelay: 100 })
}
