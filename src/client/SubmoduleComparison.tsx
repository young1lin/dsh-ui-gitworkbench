import { useEffect, useState } from 'react'
import { SubmoduleChanges, type FetchSubmoduleChanges, type SubmoduleMedia } from './SubmoduleChanges.tsx'
import type { ComponentProps } from 'react'
import type { ModuleFrame, ModuleNavigation } from './SubmoduleNavigation.tsx'
import type { Translate, WorktreeEntry } from './git-workbench-types.ts'
import type { SubmodulePreviewCache } from './submodule-preview-cache.ts'
import css from './GitWorkbenchPanel.module.css'

interface Props {
  media: SubmoduleMedia
  previewCache?: SubmodulePreviewCache
  previewOnly?: boolean
  pendingRefs?: boolean
  renderActions: ComponentProps<typeof SubmoduleChanges>['renderActions']
  frame: ModuleFrame
  base: string
  worktrees: readonly WorktreeEntry[]
  resolve: ModuleNavigation['fetchCompare']
  read: FetchSubmoduleChanges
  gen: number
  palette: string
  wrap: boolean
  t: Translate
}

const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/** Pin the comparison once. For an unchecked branch (or detached HEAD)
 * comparing the ref with itself resolves its full ID without loading a patch. */
export function SubmoduleComparison({ frame, base, worktrees, resolve, read, gen, palette, wrap, t, media, renderActions, previewCache, previewOnly, pendingRefs }: Props) {
  const tip = objectId.test(base) ? base : worktrees.find(w => w.branch === base)?.head
  const known = tip && objectId.test(tip) ? tip : undefined
  const key = JSON.stringify([frame.root, base, gen])
  const [answer, setAnswer] = useState<{ key: string; sha?: string }>()
  useEffect(() => {
    if (previewOnly || known || !base) return
    const ctrl = new AbortController()
    const accept = (sha?: string) => {
      if (ctrl.signal.aborted) return
      previewCache?.pin(frame.root, base, sha)
      setAnswer({ key, sha })
    }
    resolve(frame.root, base, base, ctrl.signal).then(stats => accept(stats?.referenceRange?.head), () => accept())
    return () => ctrl.abort()
  }, [known, key, frame.root, base, resolve, previewCache, previewOnly])

  const resolving = !known && answer?.key !== key
  const sha = resolving ? previewCache?.tip(frame.root, base) : known ?? answer?.sha
  if (resolving && !sha) return <div className={css.empty}>{t('loadingCompare')}</div>
  if (!sha) return <div className={css.empty} role="alert">{t('compareFailed')}</div>
  return <div className={css.moduleComparison} data-gs-part="module-comparison">
    <SubmoduleChanges root={frame.parentRoot} range={{ path: frame.path, base: sha, target: null }}
      previewCache={previewCache} previewOnly={previewOnly || resolving} pendingRefs={pendingRefs}
      read={read} gen={gen} palette={palette} wrap={wrap} t={t} media={media} renderActions={renderActions} />
  </div>
}
