import { setTimeout as delay } from 'node:timers/promises'

interface Admission {
  readonly start: () => void
  readonly signal: AbortSignal
  admitted: boolean
}

/** Each slot admits one batch of Git reads, across all worktrees and browser tabs. */
export class WorkbenchReadBudget {
  private running = 0
  private readonly queued = new Set<Admission>()

  constructor(private readonly slots: number) {}

  async run<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
    signal.throwIfAborted()
    if (this.running < this.slots) this.running++
    else {
      let entry: Admission
      const admitted = new Promise<void>(resolve => { entry = { start: resolve, signal, admitted: false } })
      this.queued.add(entry!)
      try { await untilAborted(admitted, signal, () => this.queued.delete(entry!)) }
      catch (error) {
        // A cancelled entry may already own a slot if it was just admitted.
        if (entry!.admitted) this.release()
        throw error
      }
    }
    try {
      signal.throwIfAborted()
      return await read()
    } finally { this.release() }
  }

  private release(): void {
    for (const entry of this.queued) {
      this.queued.delete(entry)
      if (entry.signal.aborted) continue
      entry.admitted = true
      entry.start()
      return
    }
    this.running--
  }
}

export interface WorkbenchReadValue<T, V> {
  readonly version: V
  readonly value: T
}

interface Flight<T, V> {
  readonly abort: AbortController
  readonly cooldown: AbortController
  readonly answer: Promise<T>
  version: V | undefined
  fresh: boolean
  started: boolean
  waiters: number
}

/** Awaiting one group's read must not give any one tab ownership of its cancellation. */
function untilAborted<T>(answer: Promise<T>, signal: AbortSignal, onAbort?: () => void): Promise<T> {
  signal.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => {
      signal.removeEventListener('abort', abort)
      onAbort?.()
      reject(signal.reason)
    }
    signal.addEventListener('abort', abort, { once: true })
    void answer.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

/** A versioned snapshot and at most one in-flight read per canonical key. */
export class WorkbenchReads<T, V> {
  private readonly values = new Map<string, WorkbenchReadValue<T, V>>()
  private readonly flights = new Map<string, Flight<T, V>>()
  private readonly nextRead = new Map<string, number>()
  private readonly lifetime = new AbortController()

  constructor(
    private readonly budget: WorkbenchReadBudget,
    private readonly cacheable: (value: T) => boolean,
    private readonly interval = 0,
    private readonly capacity = 12,
    private readonly weight: (value: T) => number = () => 1,
    private readonly weightBudget = capacity,
  ) {}

  async get(
    key: string, version: () => V | undefined, fresh: boolean, signal: AbortSignal,
    read: (lifetime: AbortSignal, revision: V | undefined, previous: WorkbenchReadValue<T, V> | undefined) => Promise<T>,
  ): Promise<T> {
    signal = AbortSignal.any([signal, this.lifetime.signal])
    const active = this.flights.get(key)
    const older = fresh && active?.started ? active : undefined
    for (;;) {
      signal.throwIfAborted()
      const revision = version()
      const cached = this.values.get(key)
      if (!fresh && revision !== undefined && cached?.version === revision) {
        this.remember(this.values, key, cached)
        return cached.value
      }
      const flight = this.flights.get(key) ?? this.start(key, version, fresh, read)
      if (flight.abort.signal.aborted) {
        await untilAborted(flight.answer.catch(() => {}), signal)
        continue
      }
      if (fresh && !flight.started) {
        flight.fresh = true
        flight.cooldown.abort()
      }
      flight.waiters++
      try {
        if (flight !== older && (!flight.started || flight.version === revision)) return await untilAborted(flight.answer, signal)
        // A write landed after this read began. Join its successor once the
        // previous Git processes have actually stopped.
        await untilAborted(flight.answer.catch(() => {}), signal)
      } finally {
        if (--flight.waiters === 0 && this.flights.get(key) === flight) flight.abort.abort()
      }
    }
  }

  private start(
    key: string, version: () => V | undefined, fresh: boolean,
    read: (signal: AbortSignal, revision: V | undefined, previous: WorkbenchReadValue<T, V> | undefined) => Promise<T>,
  ): Flight<T, V> {
    const abort = new AbortController()
    const cooldown = new AbortController()
    const signal = abort.signal
    const answer = Promise.resolve().then(async () => {
      const wait = (this.nextRead.get(key) ?? 0) - performance.now()
      if (!flight.fresh && wait > 0) {
        await delay(wait, undefined, { signal: AbortSignal.any([signal, cooldown.signal]), ref: false }).catch(() => signal.throwIfAborted())
      }
      return this.budget.run(signal, async () => {
        const revision = version()
        const previous = this.values.get(key)
        flight.version = revision
        const started = performance.now()
        flight.started = true
        try {
          const result = await read(signal, revision, flight.fresh ? undefined : previous)
          if (revision !== undefined && !signal.aborted && this.cacheable(result)) {
            this.remember(this.values, key, { version: revision, value: result })
            this.trimValues()
          }
          return result
        } finally {
          if (this.interval > 0) {
            const finished = performance.now()
            this.remember(this.nextRead, key, Math.max(started + this.interval, finished + (finished - started)))
          }
        }
      })
    }).finally(() => { if (this.flights.get(key) === flight) this.flights.delete(key) })
    const flight: Flight<T, V> = { abort, cooldown, version: undefined, answer, fresh, started: false, waiters: 0 }
    this.flights.set(key, flight)
    return flight
  }

  private remember<S>(map: Map<string, S>, key: string, value: S): void {
    map.delete(key)
    map.set(key, value)
    if (map.size > this.capacity) map.delete(map.keys().next().value!)
  }

  private trimValues(): void {
    let total = 0
    for (const entry of this.values.values()) total += this.weight(entry.value)
    for (const [key, entry] of this.values) {
      if (total <= this.weightBudget || this.values.size === 1) break
      this.values.delete(key)
      total -= this.weight(entry.value)
    }
  }

  size(): number { return this.values.size }

  dispose(): void {
    this.lifetime.abort()
    for (const flight of this.flights.values()) flight.abort.abort()
    this.values.clear()
    this.nextRead.clear()
  }
}
