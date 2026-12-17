import { compareSelection, MODULE_WORKTREE } from './compare-selection.ts'
import type { SubmoduleRequest, SubmoduleResult } from '../submodule-contract.ts'
import type { WorkbenchStats, WorktreeStatus } from './git-workbench-types.ts'
import type { WorkbenchProps } from './GitWorkbenchPanel.tsx'
import type { ModuleVisits } from './module-visits.ts'
import type { SidePreviewCache } from './side-preview-cache.ts'
import type { FetchSubmoduleChanges } from './SubmoduleChanges.tsx'
import type { SubmodulePreviewCache } from './submodule-preview-cache.ts'
import { samePath } from './worktree-view.ts'

/** Transfer a still-running request once. Settled responses are display hints
 * only, so a later visit always starts a new live read. */
class Pending<T> {
  private running?: { key: string; value: Promise<T> }

  start(key: string, read: Promise<T>) {
    const value = read.finally(() => {
      if (this.running?.value === value) this.running = undefined
    })
    this.running = { key, value }
    return value
  }

  take(key: string) {
    if (this.running?.key !== key) return
    const { value } = this.running
    this.running = undefined
    return value
  }
}

function comparisonKey(parent: string | undefined, { path, base, target, file }: SubmoduleRequest) {
  return JSON.stringify([parent, path, base, target, file])
}

export class ModulePreparation {
  readonly stats = new Pending<WorkbenchStats | null>()
  readonly refs = new Pending<WorktreeStatus | null>()
  private readonly comparison = new Pending<SubmoduleResult>()
  opened = false
  constructor(readonly controller: AbortController) {}

  compare(read: FetchSubmoduleChanges): FetchSubmoduleChanges {
    return (root, request, signal) => {
      const key = comparisonKey(root, request)
      if (this.opened) return this.comparison.take(key) ?? read(root, request, signal)
      return this.comparison.start(key, read(root, request, signal))
    }
  }
}

interface Candidate {
  parent: string
  path: string
  child: string
  status: WorktreeStatus
  visits: ModuleVisits
  signal: AbortSignal
  preparation?: ModulePreparation
}

export async function warmChanges({ parent, child, status, visits, signal, preparation, stats, sides, read }: Candidate & {
  stats: WorkbenchProps['fetchStats']
  sides: SidePreviewCache
  read: WorkbenchProps['fetchFileSides']
}) {
  const visit = visits.get(parent, child)
  const tip = status.worktrees.find(w => samePath(w.path, child))
  if (!status.partial || !tip?.head || !visit || visit.status !== status || visit.stats || signal.aborted) return
  const active = () => !signal.aborted && !preparation?.opened && visits.get(parent, child) === visit && visit.status === status
  const loading = stats(child, signal, false)
  const snapshot = await (preparation?.stats.start(child, loading) ?? loading)
  if (!active() || visit.stats || !snapshot || snapshot.error !== undefined ||
      !samePath(snapshot.repoRoot, child) || !samePath(snapshot.worktreePath, child)) return
  // A detached checkout reports its abbreviated commit as the branch label.
  if (tip.branch ? snapshot.detached || snapshot.branch !== tip.branch
    : !snapshot.detached || !snapshot.branch || !tip.head.startsWith(snapshot.branch)) return
  visit.stats = snapshot
  const file = snapshot.files[0]
  if (!file || file.binary || file.unstaged === false || sides.get(child, file.path, 'unstaged')) return
  const value = await read(child, file.path, 'unstaged', signal)
  if (active() && visit.stats === snapshot && value && !value.binary && !sides.get(child, file.path, 'unstaged')) {
    sides.put(child, file.path, 'unstaged', value)
  }
}

/** Only called after the host has verified the gitlink and child checkout.
 * A prefetch can populate display hints but never promote a partial status. */
export async function warmComparison({ parent, path, child, status, visits, signal, preparation, branches, comparison, read }: Candidate & {
  branches: WorkbenchProps['fetchWorktreeStatus']
  comparison: SubmodulePreviewCache
  read: FetchSubmoduleChanges
}) {
  const visit = visits.get(parent, child)
  const tip = status.worktrees.find(w => samePath(w.path, child))
  if (!visit || visit.status !== status || signal.aborted || !status.partial || !tip?.branch || !tip.head) return
  const active = () => !signal.aborted && !preparation?.opened && visits.get(parent, child) === visit && visit.status === status
  const range = { path, base: tip.head, target: null }
  const cached = visits.compareStatus(parent, child, status)
  const working = (refs: Pick<WorktreeStatus, 'branches' | 'remoteBranches'>) =>
    compareSelection(refs.branches, tip.branch, null, null, { remotes: refs.remoteBranches, local: true }).headRef === MODULE_WORKTREE
  if (cached && (!working(cached) || comparison.get(parent, range))) return

  const loading = cached ? undefined : branches('', child, signal, false)
  const load = preparation?.compare(read) ?? read
  const [full, list] = await Promise.all([
    loading && preparation ? preparation.refs.start(child, loading) : loading,
    comparison.get(parent, range) ?? load(parent, range, signal),
  ])
  if (!active()) return
  if (!cached) {
    const current = full?.worktrees.find(w => samePath(w.path, child))
    if (!full || full.partial || full.binding || !samePath(full.repoRoot, child) ||
        current?.head !== tip.head || current.branch !== tip.branch) return
    visits.remember(parent, child, full)
    visits.remember(parent, child, status)
    if (!working(full)) return
  }
  if (list.kind !== 'files' || comparison.get(parent, range)) return
  comparison.put(parent, range, list)
  const first = list.files.find(file => !file.submodule)
  if (!first || comparison.get(parent, range) !== list) return
  const request = { ...range, file: first.path }
  const patch = await load(parent, request, signal)
  if (active() && comparison.get(parent, range) === list && !comparison.selected(parent, range)) {
    comparison.put(parent, request, patch)
  }
}
