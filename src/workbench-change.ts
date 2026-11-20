export interface WorktreeChange {
  /** null includes directory/rename events and reports without a usable filename. */
  readonly paths: readonly string[] | null
  readonly metadata: boolean
}

export type WorktreeFrame =
  | { readonly type: 'ready' | 'bindings' | 'unavailable' | 'relocate' }
  | { readonly type: 'change'; readonly change: WorktreeChange }

export const FULL_CHANGE: WorktreeChange = { paths: null, metadata: true }
export const MAX_CHANGED_PATHS = 64

export function mergeChanges(previous: WorktreeChange | undefined, next: WorktreeChange): WorktreeChange {
  if (previous === undefined) return next
  const metadata = previous.metadata || next.metadata
  if (previous.paths === null || next.paths === null) return { paths: null, metadata }
  const paths = new Set([...previous.paths, ...next.paths])
  return { paths: paths.size <= MAX_CHANGED_PATHS ? [...paths] : null, metadata }
}
