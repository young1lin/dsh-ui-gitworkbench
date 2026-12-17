import type { ModuleEntry } from '../submodule-contract.ts'
import type { WorktreeStatus } from './git-workbench-types.ts'
import { pathKey, samePath } from './worktree-view.ts'

export function checkoutStatus({ root, branch, head }: Extract<ModuleEntry, { kind: 'module' }>): WorktreeStatus {
  return {
    partial: true, binding: null, repoRoot: root, mainWorktreePath: null,
    worktrees: [{ path: root, branch, head }], branches: branch ? [branch] : [],
    branchesTruncated: true, remoteBranches: [], remoteBranchesTruncated: true,
  }
}

/** Git can list the administrative directory of an absorbed submodule in
 * place of its main checkout. Never use that path as a working directory.
 * A running watcher can outlive deinitialization, so verify the top level
 * independently before correcting the list. */
export async function resolveModuleStatus(status: WorktreeStatus | null, root: string | undefined,
  verify: () => Promise<string | null>): Promise<WorktreeStatus | null> {
  if (!status || status.binding || !root || !samePath(status.repoRoot, root) ||
      status.worktrees.some(entry => samePath(entry.path, root))) return status
  const admin = status.mainWorktreePath
  if (!admin || !/\/\.git\/modules\//i.test(pathKey(admin))) return status
  if (!samePath(await verify(), root)) return null
  return {
    ...status, mainWorktreePath: root,
    worktrees: status.worktrees.map(entry => samePath(entry.path, admin) ? { ...entry, path: root } : entry),
  }
}

/** Short-lived picker hints only. A click still has to validate the link and
 * the actual checkout before reading files or running operations there. */
export class ModuleManifests {
  private readonly entries = new Map<string, { paths: ReadonlySet<string>; expires: number }>()

  get(root: string, now = Date.now()) {
    const entry = this.entries.get(pathKey(root))
    return entry && now < entry.expires ? entry.paths : undefined
  }

  put(root: string, paths: ReadonlySet<string>, now = Date.now()) {
    const key = pathKey(root)
    this.entries.delete(key)
    this.entries.set(key, { paths, expires: now + 15_000 })
    if (this.entries.size > 8) this.entries.delete(this.entries.keys().next().value!)
  }

  invalidate(root?: string) { this.entries.delete(pathKey(root)) }
  size() { return this.entries.size }
}

function validPath(path: string): boolean {
  return !/[\\:\x00-\x1f]/.test(path) && path.split('/').every(part =>
    part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git')
}

export function childRoot(parent: string, path: string): string | null {
  return parent && validPath(path) ? pathKey(parent) + '/' + path : null
}

/** Discovery hints only. Neither .gitmodules nor the name in its section
 * header proves that the index points at a checked-out submodule. */
export function submodulePaths(config: string): ReadonlySet<string> {
  const paths = new Set<string>()
  let module = false
  for (const raw of config.split('\n')) {
    const line = raw.trim()
    if (line.startsWith('[')) {
      module = /^\[submodule(?:\s+"(?:[^"\\]|\\.)*"|\.[^\]]+)\s*\]/i.test(line)
    } else if (module) {
      const match = /^path\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^";#]+?))\s*(?:[#;].*)?$/i.exec(line)
      const path = match?.[1]?.replace(/\\"/g, '"') ?? match?.[2]
      if (path && validPath(path)) paths.add(path)
    }
  }
  return paths
}
