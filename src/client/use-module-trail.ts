import { useCallback, useEffect, useLayoutEffect, useState, type RefObject } from 'react'
import { ModuleVisits } from './module-visits.ts'
import { SubmodulePreviewCache } from './submodule-preview-cache.ts'
import { SidePreviewCache } from './side-preview-cache.ts'
import { ModuleManifests, resolveModuleStatus } from './submodule-paths.ts'
import type { WorkbenchProps } from './GitWorkbenchPanel.tsx'
import type { ModuleFrame } from './SubmoduleNavigation.tsx'
import type { WorkbenchStats, WorktreeStatus } from './git-workbench-types.ts'
import { samePath } from './worktree-view.ts'

export function useModuleTrail(readStatus: WorkbenchProps['fetchWorktreeStatus'], fetchStyle: WorkbenchProps['fetchStyle'],
  verifyModuleFile?: WorkbenchProps['verifyModuleFile']) {
  const fetchWorktreeStatus = useCallback<WorkbenchProps['fetchWorktreeStatus']>(async (id, dir, signal, fresh) => {
    const status = await readStatus(id, dir, signal, fresh)
    // styleGet resolves --show-toplevel directly, outside the live feed's root cache.
    return id ? status : resolveModuleStatus(status, dir, async () => (await fetchStyle(dir, signal))?.repoRoot ?? null)
  }, [readStatus, fetchStyle])
  const [moduleTrail, setModuleTrail] = useState<ModuleFrame[]>([])
  const [, showPreview] = useState(0)
  const [manifests] = useState(() => new ModuleManifests())
  const [previews] = useState(() => ({
    visits: new ModuleVisits(), comparison: new SubmodulePreviewCache(), sides: new SidePreviewCache(verifyModuleFile),
  }))
  const frame = moduleTrail.at(-1)
  const preparation = frame?.preparation
  useEffect(() => () => preparation?.controller.abort(), [preparation])
  // The originating drawer unmounts on a switch. The panel owns any check
  // still in flight and accepts it only for that exact navigation.
  useEffect(() => {
    const request = frame?.verification
    if (!frame || !request) return
    const { controller, answer } = request
    void request.preview?.then(() => {
      if (!controller.signal.aborted) showPreview(value => value + 1)
    })
    void answer.then(status => {
      if (controller.signal.aborted) return
      if (status) previews.visits.remember(frame.parentRoot, frame.root, status)
      else previews.visits.drop(frame.parentRoot, frame.root)
      setModuleTrail(stack => stack.at(-1) !== frame ? stack : [
        ...stack.slice(0, -1), { ...frame, verification: undefined, unavailable: !status, status: status ?? frame.status },
      ])
    })
    return () => controller.abort()
  }, [frame, previews])
  return { moduleTrail, setModuleTrail, manifests, previews, fetchWorktreeStatus }
}

export type ModulePreviews = ReturnType<typeof useModuleTrail>['previews']

/** Leave Back and sibling navigation usable while Git verifies a snapshot.
 * The drawer's direct children each own a stacking context. Wrapping them
 * would change how its menus overlap the editor. */
export function usePreviewLock(drawer: RefObject<HTMLElement>, checking: boolean) {
  useLayoutEffect(() => {
    if (!checking || !drawer.current) return
    const locked = Array.from(drawer.current.children).filter(child =>
      !child.matches('[data-gs-part="module-bar"],[inert]'))
    for (const child of locked) child.setAttribute('inert', '')
    return () => { for (const child of locked) child.removeAttribute('inert') }
  })
}

export function useModuleSnapshot(previews: ModulePreviews, frame: ModuleFrame | undefined,
  path: string | undefined, status: WorktreeStatus | undefined, stats: WorkbenchStats | null | undefined) {
  const visits = previews.visits
  const current = frame && samePath(path, frame.root) && !frame.unavailable ? frame : undefined
  useEffect(() => {
    if (!current || current.verification) return
    const { parentRoot, root } = current
    if (!status || (stats && !samePath(root, stats.repoRoot))) {
      visits.drop(parentRoot, root)
      return
    }
    visits.remember(parentRoot, root, status)
    const visit = visits.get(parentRoot, root)
    if (visit && stats && !stats.error) visit.stats = stats
  }, [current, visits, status, stats])
  return current && visits.get(current.parentRoot, current.root)
}
