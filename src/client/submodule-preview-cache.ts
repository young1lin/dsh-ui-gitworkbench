import type { SubmoduleRange, SubmoduleRequest, SubmoduleResult } from '../submodule-contract.ts'

const LIFETIME_MS = 45_000
const MAX_ENTRIES = 32
const MAX_WEIGHT = 8 * 1024 * 1024

interface Entry {
  value: SubmoduleResult | string
  expires: number
  weight: number
  selected?: string
}

function key(root: string, { path, base, target, file }: SubmoduleRequest) {
  return JSON.stringify([root, path, base, target, file])
}

/** Per-panel display hints. A hit never replaces a fresh Git read or grants access to a checkout. */
export class SubmodulePreviewCache {
  private readonly entries = new Map<string, Entry>()
  private weight = 0

  constructor(private readonly now: () => number = Date.now) {}

  private lookup(id: string) {
    const entry = this.entries.get(id)
    return entry && entry.expires > this.now() ? entry : undefined
  }

  private remove(id: string) {
    const entry = this.entries.get(id)
    if (entry) this.weight -= entry.weight
    this.entries.delete(id)
  }

  private store(id: string, value?: Entry['value'], selected?: string) {
    this.remove(id)
    if (value === undefined || (typeof value !== 'string' && value.kind === 'unavailable')) return
    // Estimate list weight per row to avoid scanning the tree again on each response.
    const payload = typeof value === 'string' ? value.length * 2
      : value.kind === 'diff' ? value.diff.length * 2 : value.kind === 'files' ? value.files.length * 512 : 0
    const weight = payload + id.length * 2 + 128
    if (weight > MAX_WEIGHT) return
    this.entries.set(id, { value, selected, weight, expires: this.now() + LIFETIME_MS })
    this.weight += weight
    while (this.entries.size > MAX_ENTRIES || this.weight > MAX_WEIGHT) this.remove(this.entries.keys().next().value!)
  }

  get(root: string, request: SubmoduleRequest) {
    const value = this.lookup(key(root, request))?.value
    return typeof value === 'string' ? undefined : value
  }

  selected(root: string, range: SubmoduleRange) {
    return this.lookup(key(root, range))?.selected
  }

  put(root: string, request: SubmoduleRequest, value: SubmoduleResult) {
    const { file, ...range } = request
    const list = this.lookup(key(root, range))
    if (file && list && value.kind !== 'unavailable') list.selected = file
    this.store(key(root, request), value, file ? undefined : list?.selected)
  }

  tip(root: string, ref: string) {
    const value = this.lookup(JSON.stringify([root, ref]))?.value
    return typeof value === 'string' ? value : undefined
  }

  pin(root: string, ref: string, sha?: string) {
    this.store(JSON.stringify([root, ref]), sha)
  }

  clear() {
    this.entries.clear()
    this.weight = 0
  }

  size() { return this.entries.size }
}
