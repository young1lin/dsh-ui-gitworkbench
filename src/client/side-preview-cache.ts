import type { FileSides, SideLayer } from './git-workbench-types.ts'
import { editableSides } from './side-edit.ts'

const TTL_MS = 45_000
const MAX_FILES = 8
const MAX_BYTES = 8 * 1024 * 1024

/** Panel-local copies of successful fileSides reads. Never store an editor buffer. */
export class SidePreviewCache {
  private readonly files = new Map<string, { value: FileSides; expires: number; bytes: number }>()
  private total = 0

  constructor(private readonly verifyFile?: (root: string, path: string, sha: string, signal: AbortSignal) => Promise<boolean>) {}

  /** Only the working file can be confirmed this way. The index and patch
   * still need a fresh fileSides read before a block action is safe. */
  async verifiedFile(root: string | undefined, path: string, layer: SideLayer, signal: AbortSignal): Promise<FileSides | undefined> {
    if (!root || layer !== 'unstaged' || !this.verifyFile) return
    const cached = this.get(root, path, layer)
    if (!cached?.targetSha || cached.binary || cached.tooLarge || !editableSides(cached)) return
    try {
      const matches = await this.verifyFile(root, path, cached.targetSha, signal)
      if (matches === true && !signal.aborted && this.get(root, path, layer) === cached) return cached
    } catch {
      // A failed fast check leaves the preview read-only until fileSides lands.
    }
  }

  size() { return this.files.size }
  bytes() { return this.total }
  clear() {
    this.files.clear()
    this.total = 0
  }

  private remove(key: string) {
    const entry = this.files.get(key)
    if (!entry) return
    this.total -= entry.bytes
    this.files.delete(key)
  }

  get(root: string | undefined, path: string, layer: SideLayer, now = Date.now()): FileSides | undefined {
    if (!root) return
    const key = JSON.stringify([root, path, layer])
    const entry = this.files.get(key)
    if (!entry) return
    if (now < entry.expires) return entry.value
    this.remove(key)
  }

  put(root: string | undefined, path: string, layer: SideLayer, value: FileSides, now = Date.now()) {
    if (!root) return
    const key = JSON.stringify([root, path, layer])
    this.remove(key)
    // Count UTF-16 code units without encoding or copying either file.
    const bytes = 2 * (key.length + value.diff.length + value.diffSha.length + value.targetText.length + value.targetSha.length)
    if (value.tooLarge || bytes > MAX_BYTES) return
    while (this.files.size >= MAX_FILES || this.total + bytes > MAX_BYTES) {
      this.remove(this.files.keys().next().value!)
    }
    this.files.set(key, { value, bytes, expires: now + TTL_MS })
    this.total += bytes
  }
}
