type Read<T> = (signal: AbortSignal) => Promise<T | null>
export type RefreshMode = 'join' | 'queue' | 'replace'
export const REFRESH_BATCH_MS = 100
export const MIN_AUTO_INTERVAL_MS = 1_000

interface Request {
  readonly controller: AbortController
  started: boolean
}

interface Entry<T> {
  readonly listeners: Set<() => void>
  snapshot: T | null | undefined
  request: Request | null
  pending?: Read<T>
  timer?: ReturnType<typeof setTimeout>
  nextAutoAt: number
}

/** One snapshot per observed source, shared by the independently mounted slots. */
export class WorkbenchQuery<T> {
  private readonly entries = new Map<string, Entry<T>>()

  getSnapshot(key: string): T | null | undefined {
    return this.entries.get(key)?.snapshot
  }

  subscribe(key: string, listener: () => void): () => void {
    const entry = this.entries.get(key) ?? { listeners: new Set<() => void>(), snapshot: undefined, request: null, nextAutoAt: 0 }
    this.entries.set(key, entry)
    entry.listeners.add(listener)
    return () => {
      entry.listeners.delete(listener)
      if (entry.listeners.size !== 0 || this.entries.get(key) !== entry) return
      this.entries.delete(key)
      this.retire(entry)
    }
  }

  async refresh(key: string, read: Read<T>, mode: RefreshMode = 'join'): Promise<void> {
    const entry = this.entries.get(key)
    if (entry === undefined) return
    if (entry.request?.started === false) return
    if (mode === 'queue') {
      entry.pending = read
      this.schedule(entry)
      return
    }
    if (entry.request !== null && mode === 'join') return
    entry.request?.controller.abort()
    await this.read(entry, read, false)
  }

  private schedule(entry: Entry<T>): void {
    if (entry.request !== null || entry.pending === undefined || entry.timer !== undefined) return
    const delay = Math.max(REFRESH_BATCH_MS, Math.ceil(entry.nextAutoAt - performance.now()))
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      if (entry.pending !== undefined) void this.read(entry, entry.pending, true)
    }, delay)
  }

  private async read(entry: Entry<T>, read: Read<T>, automatic: boolean): Promise<void> {
    this.clearPending(entry)
    const request: Request = { controller: new AbortController(), started: false }
    entry.request = request
    const { signal } = request.controller
    // Both slots can revalidate in the same React commit. Start one read after it.
    await Promise.resolve()
    if (signal.aborted) return
    const startedAt = performance.now()
    request.started = true
    let value: T | null
    try { value = await read(signal) } catch { value = null }
    if (signal.aborted) return
    const finishedAt = performance.now()
    // Cool down for at least the work just spent. A slow Git read must leave
    // time for the rest of the application even when completions keep arriving.
    entry.nextAutoAt = Math.max(
      entry.nextAutoAt,
      startedAt + (automatic ? MIN_AUTO_INTERVAL_MS : 0),
      finishedAt + (finishedAt - startedAt),
    )
    entry.request = null
    this.schedule(entry)
    if (Object.is(entry.snapshot, value) || (value === null && entry.snapshot !== undefined)) return
    entry.snapshot = value
    for (const listener of entry.listeners) listener()
  }

  size(): number { return this.entries.size }

  private clearPending(entry: Entry<T>): void {
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    entry.timer = undefined
    entry.pending = undefined
  }

  private retire(entry: Entry<T>): void {
    this.clearPending(entry)
    entry.request?.controller.abort()
    entry.listeners.clear()
  }

  dispose(): void {
    for (const entry of this.entries.values()) this.retire(entry)
    this.entries.clear()
  }
}
