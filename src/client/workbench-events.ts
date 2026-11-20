import type { InvocationDescriptor, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { WorktreeFrame } from '../workbench-change.ts'
import { pathKey } from './worktree-view.ts'

const descriptor: InvocationDescriptor = {
  id: '@young1lin/dsh-ui-gitworkbench#gitWorkbench/followChanges',
  service: 'gitWorkbench',
  namespace: 'gitWorkbench',
  method: 'followChanges',
  mode: 'stream',
  invocation: { kind: 'direct' },
  parameters: [{
    name: 'worktreePath', wire: 'worktreePath', source: 'json',
    codec: {
      mode: 'strict', typeSymbol: 'string',
      create: () => ({ parse(value: unknown): string {
        if (typeof value !== 'string' || value.length === 0) throw new TypeError('Expected a worktree path')
        return value
      } }),
    },
  }],
  cancellation: { parameter: 'signal' },
  result: { mode: 'src-json' },
}

export const watchContribution: TypertRemoteContribution = {
  package: '@young1lin/dsh-ui-gitworkbench',
  descriptors: [descriptor],
}

export interface WatchStream extends AsyncIterable<{ value: WorktreeFrame; accept(): void }> {
  dispose(): Promise<void>
}

type Listener = (frame: WorktreeFrame) => void
type OpenStream = (path: string) => WatchStream

interface Feed {
  readonly path: string
  readonly listeners: Set<Listener>
  stream?: WatchStream
  state?: 'ready' | 'unavailable'
}

/** Multiple UI slots for one worktree reuse the same logical dsh stream. */
export class WorkbenchEvents {
  private readonly feeds = new Map<string, Feed>()

  constructor(private readonly open: OpenStream) {}

  subscribe(path: string, listener: Listener, baseline = true): () => void {
    const key = pathKey(path)
    const feed = this.feeds.get(key) ?? { path, listeners: new Set<Listener>() }
    this.feeds.set(key, feed)
    feed.listeners.add(listener)
    if (feed.state === undefined) this.start(feed)
    else if (baseline) listener({ type: feed.state })
    return () => {
      feed.listeners.delete(listener)
      if (feed.listeners.size > 0) return
      this.feeds.delete(key)
      this.close(feed)
    }
  }

  /** Used by a focus/manual refresh after the native watcher exhausted repair. */
  reopen(path: string): void {
    const feed = this.feeds.get(pathKey(path))
    if (feed?.state !== 'unavailable') return
    this.close(feed)
    this.start(feed)
  }

  private start(feed: Feed): void {
    if (feed.stream !== undefined) return
    try {
      const stream = this.open(feed.path)
      feed.stream = stream
      void this.consume(feed, stream)
    } catch {
      this.notify(feed, { type: 'unavailable' })
    }
  }

  private async consume(feed: Feed, stream: WatchStream): Promise<void> {
    try {
      for await (const item of stream) {
        if (feed.stream !== stream) return
        if (item.value.type === 'ready') item.accept()
        this.notify(feed, item.value)
      }
    } catch {
      // A carrier loss is already handled by dsh. A terminal stream failure
      // falls back to an explicit refresh or a browser focus event.
    } finally {
      if (feed.stream === stream) {
        feed.stream = undefined
        this.notify(feed, { type: 'unavailable' })
      }
    }
  }

  private notify(feed: Feed, frame: WorktreeFrame): void {
    if (frame.type === 'ready' || frame.type === 'unavailable') feed.state = frame.type
    for (const listener of feed.listeners) listener(frame)
  }

  private close(feed: Feed): void {
    const stream = feed.stream
    feed.stream = undefined
    void stream?.dispose().catch(() => {})
  }

  dispose(): void {
    for (const feed of this.feeds.values()) this.close(feed)
    this.feeds.clear()
  }
}
