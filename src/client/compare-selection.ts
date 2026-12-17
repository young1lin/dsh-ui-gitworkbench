import type { SubmoduleRange } from '../submodule-contract.ts'

/** An option in the UI only. Never sent to Git as a revision. */
export const MODULE_WORKTREE = '--working-tree'

/**
 * Pick the ref a comparison starts from.
 *
 * The integration branch is what one almost always compares against, so it wins
 * when it exists and is not already the other side; otherwise any other branch
 * beats an empty picker.
 * @param branches - the repository's local branches.
 * @param head - the ref being compared, which must not also be the base.
 * @returns the default base ref, or an empty string when there is no candidate.
 */
function defaultBase(branches: readonly string[], head: string): string {
  for (const preferred of ['main', 'master']) {
    if (branches.includes(preferred) && preferred !== head) return preferred
  }
  return branches.find(branch => branch !== head) ?? ''
}

export function compareSelection(
  branches: readonly string[], current: string, base: string | null, head: string | null,
  module?: { remotes: readonly string[]; range?: SubmoduleRange; local: boolean; refsPending?: boolean },
) {
  const available = module ? [...new Set([...branches, ...module.remotes, current].filter(Boolean))] : branches
  const compareRefs = module
    ? [...new Set([...available, module.range?.base, module.range?.target].filter((ref): ref is string => !!ref))]
    : available
  // A recorded gitlink often points at the only local branch. Comparing that
  // hash to the same commit would hide all edits in a dirty checkout.
  const followWorking = module?.local && !module.refsPending && available.every(ref => ref === current)
  const headRef = head === MODULE_WORKTREE && !module?.local ? current : head ?? (followWorking ? MODULE_WORKTREE : current)
  const baseRef = base ?? (headRef === MODULE_WORKTREE ? current : defaultBase(compareRefs, headRef))
  return { compareRefs, baseRef, headRef }
}
