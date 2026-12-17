import type { WorkbenchStats, WorktreeStatus } from './git-workbench-types.ts'
import type { CommitsPage } from './use-history-list.ts'
import { pathKey, samePath } from './worktree-view.ts'

type Visit = {
  expires: number
  status: WorktreeStatus
  refs?: Pick<WorktreeStatus, 'branches' | 'remoteBranches'> & { branch: string; head: string; expires: number }
  stats?: WorkbenchStats
  history?: { ref: string; filter: string; page: CommitsPage }
  compare?: { base: string; head: string; stats: WorkbenchStats }
}

function key(parent: string, root: string) {
  return JSON.stringify([pathKey(parent), pathKey(root)])
}

function tip(status: WorktreeStatus, root: string) {
  return status.worktrees?.find(entry => samePath(entry.path, root))
}

/** Holds render data only. Neither a hit nor a branch name is proof that
 * the checkout still exists. Only a verified live read extends the TTL. */
export class ModuleVisits {
  private readonly entries = new Map<string, Visit>()
  constructor(private readonly now: () => number = Date.now) {}

  get(parent: string, root: string): Visit | undefined {
    const hit = this.entries.get(key(parent, root))
    return hit && hit.expires > this.now() ? hit : undefined
  }

  /** A fast checkout check can confirm the same tip but cannot renew the branch list. */
  compareStatus(parent: string, root: string, status: WorktreeStatus) {
    if (!status.partial || status.binding || !samePath(status.repoRoot, root)) return
    const refs = this.get(parent, root)?.refs
    if (!refs || refs.expires <= this.now()) return
    const current = tip(status, root)
    if (current?.head === refs.head && current.branch === refs.branch) return refs
  }

  remember(parent: string, root: string, status: WorktreeStatus) {
    if (status.binding || !samePath(status.repoRoot, root)) return
    const id = key(parent, root)
    const prior = this.get(parent, root)
    const before = prior && tip(prior.status, root)
    const after = tip(status, root)
    const same = after?.head && before?.branch === after.branch && before?.head === after.head
    this.entries.delete(id)
    const next: Visit = { status, expires: this.now() + 45_000 }
    if (!status.partial && after?.head && status !== prior?.status) {
      next.refs = { branch: after.branch, head: after.head, expires: next.expires,
        branches: status.branches, remoteBranches: status.remoteBranches }
    }
    this.entries.set(id, same && prior ? Object.assign(prior, next) : next)
    if (this.entries.size > 4) this.entries.delete(this.entries.keys().next().value!)
  }

  drop(parent: string, root: string) { this.entries.delete(key(parent, root)) }
  clear() { this.entries.clear() }
  size() { return this.entries.size }
}
