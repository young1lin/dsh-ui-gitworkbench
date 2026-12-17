import type { SubmoduleRange } from '../submodule-contract.ts'
import type { FileSides, SideLayer } from './git-workbench-types.ts'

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

/** Only called for a confirmed gitlink. An empty working diff can still
 * hide new files in the child. An empty staged diff has no such files. */
export function workingGitlink(path: string, sides: Pick<FileSides, 'diff' | 'targetSha'>, layer: SideLayer): SubmoduleRange | null {
  const { diff, targetSha } = sides
  if (!diff && (layer === 'staged' || !targetSha)) return null
  const base = diff ? oldCommit.exec(diff)?.[1] ?? '' : targetSha
  return { path, base, target: layer === 'unstaged' && targetSha ? null : targetSha }
}
