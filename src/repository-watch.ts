import { watch } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'
import { FULL_CHANGE, mergeChanges, type WorktreeChange, type WorktreeFrame } from './workbench-change.js'

const BATCH_MS = 150
const MIN_EVENT_INTERVAL_MS = 750
const WATCH_RETRY_MS = [250, 1_000, 3_000]

export interface RepositoryLocation {
  readonly root: string
  readonly gitDir: string | null
  readonly commonDir: string | null
}

type ResolveGitLocation = (cwd: string, signal: AbortSignal) => Promise<string>

export async function repositoryLocation(cwd: string, run: ResolveGitLocation, signal: AbortSignal): Promise<RepositoryLocation> {
  const resolved = await canonicalDirectory(cwd)
  const [root, gitDir, commonDir] = (await run(resolved, signal)).trimEnd().split(/\r?\n/)
  if (root === undefined || gitDir === undefined || commonDir === undefined
    || !isAbsolute(root) || !isAbsolute(gitDir) || !isAbsolute(commonDir)) {
    return { root: resolved, gitDir: null, commonDir: null }
  }
  const [actualRoot, actualGit, actualCommon] = await Promise.all(
    [root, gitDir, commonDir].map(canonicalDirectory),
  )
  return { root: actualRoot!, gitDir: actualGit!, commonDir: actualCommon! }
}

export async function canonicalDirectory(directory: string): Promise<string> {
  return (await realpath(directory).catch(() => resolve(directory))).replace(/\\/g, '/')
}

export interface RepositoryVersion {
  readonly epoch: symbol
  readonly number: number
  readonly change: WorktreeChange
}

type StopWatching = () => void
type WatchPath = (
  target: string, recursive: boolean, changed: (event: string, name: string | null) => void, failed: () => void,
) => StopWatching | Promise<StopWatching>
type WatchListener = (event: string, name: string | null, watching: boolean) => void

type WindowsWatchCallback = (error: Error | null, events: { path: string; type: 'create' | 'update' | 'delete' }[]) => void
type WindowsWatchOptions = { ignoreGlobs?: string[] }
interface WindowsWatcher {
  subscribe(path: string, callback: WindowsWatchCallback, options: WindowsWatchOptions): Promise<void>
  unsubscribe(path: string, callback: WindowsWatchCallback, options: WindowsWatchOptions): Promise<void>
}

const requireNative = createRequire(import.meta.url)

const watchDirectory: WatchPath = (target, recursive, changed, failed) => {
  if (process.platform === 'win32') return watchWindowsDirectory(target, recursive, changed, failed)
  const watcher = watch(target, { recursive, persistent: false }, changed)
  watcher.on('error', failed)
  return () => watcher.close()
}

async function watchWindowsDirectory(
  target: string, recursive: boolean, changed: (event: string, name: string | null) => void, failed: () => void,
): Promise<StopWatching> {
  // libuv also subscribes to LastAccess on Windows. Parcel's native backend
  // uses write and directory notifications without enrolling atime reads.
  // Load the pinned platform binary directly so dsh need not run install scripts.
  const binding = requireNative(`@parcel/watcher-win32-${process.arch}`) as WindowsWatcher
  const directory = resolve(target)
  const options = recursive ? {} : { ignoreGlobs: [String.raw`^[^\\/]+[\\/][\s\S]*$`] }
  const notify: WindowsWatchCallback = (error, events) => {
    if (error) { failed(); return }
    for (const event of events) {
      const name = relative(target, event.path).replace(/\\/g, '/')
      if (name.length === 0) { failed(); return }
      if (isAbsolute(name) || name === '..' || name.startsWith('../')) { changed('change', null); continue }
      if (recursive || !name.includes('/')) changed(event.type === 'update' ? 'change' : 'rename', name)
    }
  }
  await binding.subscribe(directory, notify, options)
  return () => { void binding.unsubscribe(directory, notify, options).catch(() => {}) }
}

interface Source {
  readonly listeners: Set<WatchListener>
  readonly ready: Promise<void>
  readonly settle: () => void
  close?: StopWatching
  retry?: ReturnType<typeof setTimeout>
  generation: number
  failed: boolean
  failures: number
}

class WatchSources {
  private readonly sources = new Map<string, Source>()

  constructor(private readonly open: WatchPath) {}

  attach(target: string, recursive: boolean, listener: WatchListener): { close: StopWatching; ready: Promise<void>; retry: () => void } {
    const key = JSON.stringify([target, recursive])
    let source = this.sources.get(key)
    if (source === undefined) {
      let settle!: () => void
      const ready = new Promise<void>(resolve => { settle = resolve })
      source = { listeners: new Set([listener]), ready, settle, generation: 0, failed: false, failures: 0 }
      this.sources.set(key, source)
      this.start(target, recursive, source)
    } else {
      source.listeners.add(listener)
      if (source.failed) listener('error', null, false)
    }
    const attached = source
    return {
      ready: attached.ready,
      retry: () => {
        if (!attached.failed || attached.failures <= WATCH_RETRY_MS.length) return
        attached.failures = 0
        this.start(target, recursive, attached)
      },
      close: () => {
        attached.listeners.delete(listener)
        if (attached.listeners.size > 0) return
        this.sources.delete(key)
        attached.generation++
        attached.close?.()
        if (attached.retry !== undefined) clearTimeout(attached.retry)
        attached.settle()
      },
    }
  }

  size(): number { return this.sources.size }

  private start(target: string, recursive: boolean, source: Source): void {
    const generation = ++source.generation
    const current = (): boolean => source.generation === generation && source.listeners.size > 0
    const publish = (event: string, name: string | null, watching: boolean): void => {
      for (const listener of source.listeners) listener(event, name, watching)
    }
    const lost = (): void => {
      if (!current()) return
      source.generation++
      source.close?.()
      source.close = undefined
      source.failed = true
      publish('error', null, false)
      source.settle()
      const delay = WATCH_RETRY_MS[source.failures++]
      if (delay === undefined) return
      source.retry = setTimeout(() => {
        source.retry = undefined
        this.start(target, recursive, source)
      }, delay)
      source.retry.unref()
    }
    const ready = (close: StopWatching): void => {
      if (!current()) { close(); return }
      source.close = close
      if (source.failed) {
        source.failed = false
        publish('recovered', null, true)
      }
      source.settle()
    }
    try {
      const open = this.open(target, recursive, (event, name) => {
        if (!current()) return
        source.failures = 0
        publish(event, name, true)
      }, lost)
      if (typeof open === 'function') ready(open)
      else void open.then(ready, lost)
    } catch {
      lost()
    }
  }
}

/** Status reads use optional locks off, so reading the index does not write this path. */
export function gitDirectoryChange(name: string, common: boolean): WorktreeChange | undefined {
  const parts = name.split('/')
  const leaf = parts.at(-1)
  if (leaf === undefined || leaf.endsWith('.lock')) return
  if (parts.length === 1 && ['index', 'MERGE_HEAD', 'CHERRY_PICK_HEAD'].includes(name)) {
    return { paths: null, metadata: false }
  }
  if (parts.length === 1 && ['HEAD', 'config', 'config.worktree', 'shallow', 'packed-refs', 'commondir', 'gitdir', 'rebase-merge', 'rebase-apply'].includes(name)) return FULL_CHANGE
  if (parts[0] === 'refs' && parts[1] === 'remotes') return { paths: [], metadata: true }
  if (name === 'info' || name === 'info/exclude' || name === 'info/attributes' || name === 'info/sparse-checkout'
    || name === 'reftable' || name === 'reftable/tables.list' || parts[0] === 'refs') return FULL_CHANGE
  if (common && parts[0] === 'worktrees' && (parts.length <= 2 || leaf === 'HEAD' || leaf === 'gitdir')) return FULL_CHANGE
  if (common && parts[0] === 'modules' && (leaf === 'HEAD' || leaf === 'index' || parts.includes('refs'))) return FULL_CHANGE
}

const SCOPE_FILES = /(?:^|\/)(?:\.gitignore|\.gitattributes|\.gitmodules|\.git)(?:\/|$)/i

export function workingTreeChange(event: string, name: string | null): WorktreeChange | 'relocate' | undefined {
  if (name === null || name.length === 0) return FULL_CHANGE
  if (name.toLowerCase() === '.git') return 'relocate'
  if (name.toLowerCase().startsWith('.git/')) return
  if (SCOPE_FILES.test(name)) return FULL_CHANGE
  // A rename notification can name a whole directory or one half of a move.
  return { paths: event === 'change' ? [name] : null, metadata: false }
}

class RepositoryFeed {
  readonly listeners = new Set<(frame: WorktreeFrame) => void>()
  readonly ready: Promise<void>
  private readonly stop: (() => void)[] = []
  private readonly retry: (() => void)[] = []
  private readonly unavailable = new Set<string>()
  private pending: WorktreeChange | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private lastBatchAt = Number.NEGATIVE_INFINITY
  private announceRecovery = false
  private started = false
  version: RepositoryVersion = { epoch: Symbol(), number: 0, change: FULL_CHANGE }
  metadataVersion = this.version

  constructor(readonly location: RepositoryLocation, sources: WatchSources, bindingsFile: string) {
    const initial: Promise<void>[] = []
    const bind = (target: string, recursive: boolean, classify: (event: string, name: string | null) => WorktreeChange | 'relocate' | 'bindings' | undefined): void => {
      const key = JSON.stringify([target, recursive])
      const source = sources.attach(target, recursive, (event, name, watching) => {
        if (!watching) {
          this.unavailable.add(key)
          if (this.started) this.emit({ type: 'unavailable' })
          return
        }
        if (this.unavailable.delete(key) && this.watching) this.announceRecovery = true
        const normalized = name === null ? null : process.platform === 'win32' ? name.replace(/\\/g, '/') : name
        const change = classify(event, normalized)
        if (typeof change === 'string') this.emit({ type: change })
        else if (change !== undefined) this.invalidate(change)
      })
      initial.push(source.ready)
      this.stop.push(source.close)
      this.retry.push(source.retry)
    }
    const { root, gitDir, commonDir } = location
    bind(root, gitDir !== null, workingTreeChange)
    if (commonDir !== null) {
      bind(commonDir, true, (_event, name) => name === null ? FULL_CHANGE : gitDirectoryChange(name, true))
    }
    if (gitDir !== null && gitDir !== commonDir) {
      bind(gitDir, true, (_event, name) => name === null ? FULL_CHANGE : gitDirectoryChange(name, false))
    }
    if (bindingsFile.length > 0) {
      this.stop.push(sources.attach(dirname(bindingsFile), false, (_event, name, watching) => {
        if (watching && (name === null || name === basename(bindingsFile))) this.emit({ type: 'bindings' })
      }).close)
    }
    this.ready = Promise.all(initial).then(() => { this.started = true })
  }

  get watching(): boolean { return this.started && this.unavailable.size === 0 }

  retryUnavailable(): void {
    for (const retry of this.retry) retry()
  }

  invalidate(change: WorktreeChange): void {
    this.pending = mergeChanges(this.pending, change)
    if (this.timer !== undefined) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      const pending = this.pending
      this.pending = undefined
      if (pending === undefined) return
      this.version = { epoch: this.version.epoch, number: this.version.number + 1, change: pending }
      this.lastBatchAt = performance.now()
      if (pending.metadata) this.metadataVersion = this.version
      if (this.announceRecovery && this.watching) {
        this.announceRecovery = false
        this.emit({ type: 'ready' })
      } else this.emit({ type: 'change', change: pending })
    }, Math.max(BATCH_MS, Math.ceil(this.lastBatchAt + MIN_EVENT_INTERVAL_MS - performance.now())))
    this.timer.unref()
  }

  emit(frame: WorktreeFrame): void {
    for (const listener of this.listeners) listener(frame)
  }

  dispose(): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    for (const close of this.stop) close()
    this.listeners.clear()
  }
}

/** Socket readers can lag arbitrarily, so keep one folded update per reader. */
class ChangeMailbox {
  private change: WorktreeChange | undefined
  private readonly flags = new Set<WorktreeFrame['type']>()
  private wake: (() => void) | undefined

  put(frame: WorktreeFrame): void {
    if (frame.type === 'change') this.change = mergeChanges(this.change, frame.change)
    else this.flags.add(frame.type)
    this.wake?.()
  }

  async take(signal: AbortSignal): Promise<WorktreeFrame | undefined> {
    if (!signal.aborted && this.flags.size === 0 && this.change === undefined) {
      await new Promise<void>(resolve => {
        this.wake = resolve
        signal.addEventListener('abort', resolve as () => void, { once: true })
      }).finally(() => {
        if (this.wake !== undefined) signal.removeEventListener('abort', this.wake)
        this.wake = undefined
      })
    }
    if (signal.aborted) return
    for (const type of this.flags) {
      this.flags.delete(type)
      if (type !== 'change') return { type }
    }
    const change = this.change
    this.change = undefined
    return change === undefined ? undefined : { type: 'change', change }
  }
}

export class RepositoryWatchHub {
  private readonly feeds = new Map<string, RepositoryFeed>()
  private readonly sources: WatchSources
  private readonly lifetime = new AbortController()

  constructor(private readonly bindingsFile = '', open: WatchPath = watchDirectory) {
    this.sources = new WatchSources(open)
  }

  version(root: string, metadata = false): RepositoryVersion | undefined {
    const feed = this.feeds.get(root)
    if (feed?.watching) return metadata ? feed.metadataVersion : feed.version
  }

  isRepository(root: string): boolean { return this.feeds.get(root)?.location.gitDir != null }

  bindingsChanged(): void {
    for (const feed of this.feeds.values()) feed.emit({ type: 'bindings' })
  }

  async *follow(location: RepositoryLocation, signal: AbortSignal): AsyncGenerator<WorktreeFrame> {
    const lifetime = AbortSignal.any([signal, this.lifetime.signal])
    if (lifetime.aborted) return
    const { root } = location
    const active = this.feeds.get(root)
    const feed = active !== undefined && active.location.gitDir === location.gitDir && active.location.commonDir === location.commonDir
      ? active : new RepositoryFeed(location, this.sources, this.bindingsFile)
    this.feeds.set(root, feed)
    const mailbox = new ChangeMailbox()
    const send = (frame: WorktreeFrame): void => mailbox.put(frame)
    feed.listeners.add(send)
    if (feed === active) feed.retryUnavailable()
    try {
      let abort!: () => void
      const cancelled = new Promise<void>(resolve => { abort = resolve })
      lifetime.addEventListener('abort', abort, { once: true })
      await Promise.race([feed.ready, cancelled]).finally(() => lifetime.removeEventListener('abort', abort))
      if (lifetime.aborted) return
      yield { type: 'ready' }
      if (!feed.watching) yield { type: 'unavailable' }
      while (!lifetime.aborted) {
        const frame = await mailbox.take(lifetime)
        if (frame === undefined) break
        yield frame
        if (frame.type === 'relocate') break
      }
    } finally {
      feed.listeners.delete(send)
      if (feed.listeners.size === 0) {
        if (this.feeds.get(root) === feed) this.feeds.delete(root)
        feed.dispose()
      }
    }
  }

  size(): { readonly feeds: number; readonly watchers: number } {
    return { feeds: this.feeds.size, watchers: this.sources.size() }
  }

  dispose(): void { this.lifetime.abort() }
}
