import type { SubmoduleRange } from '../submodule-contract.ts'

const oldCommit = /^-Subproject commit ([0-9a-f]{40}|[0-9a-f]{64})$/m
const newCommit = /^\+Subproject commit ([0-9a-f]{40}|[0-9a-f]{64})$/m

/** History and Compare only carry the patch. Check the Git mode before
 * interpreting any line from the file as a submodule commit. */
export function revisionGitlink(path: string, diff: string): SubmoduleRange | null {
  const header = diff.slice(0, diff.indexOf('\n@@'))
  if (!/^(?:index [\da-f]+\.\.[\da-f]+|(?:new|deleted) file mode) 160000$/m.test(header)) return null
  const base = oldCommit.exec(diff)?.[1] ?? ''
  const target = newCommit.exec(diff)?.[1] ?? ''
  return base || target ? { path, base, target } : null
}
