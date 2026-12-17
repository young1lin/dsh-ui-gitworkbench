import type { ReactNode } from 'react'
import type { ReferenceView } from '../reference-contract.ts'
import type { SubmoduleFile, SubmoduleRange } from '../submodule-contract.ts'
import { FileActionScope, type ActionFile } from './FileActions.tsx'
import type { ImageSource } from './image-source.ts'

const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i

/** A removed gitlink has no target commit. A newly added link has no base. */
export function submoduleView({ base, target }: SubmoduleRange): ReferenceView | null {
  if (target === null) return { kind: 'working' }
  if (!objectId.test(target)) return null
  if (!base) return { kind: 'commit', commit: target }
  return objectId.test(base) ? { kind: 'compare', base, head: target } : null
}

export function actionFile({ path, status }: SubmoduleFile, range: SubmoduleRange): ActionFile {
  // The host resolves a working deletion against HEAD. The parent may have
  // pinned a different commit, so only the displayed excerpt is authoritative.
  if (status === 'D') return { path, status: 'deleted', ...range.target === null ? { referenceUnavailable: true } : {} }
  return { path, status: status === '?' ? 'untracked' : status === 'A' ? 'added' : status === 'R' ? 'renamed' : 'modified' }
}

export function submoduleImage(range: SubmoduleRange, file: SubmoduleFile): ImageSource | null {
  const rev = file.status === 'D' ? range.base : range.target
  if (rev === null) return { kind: 'worktree' }
  return objectId.test(rev) ? { kind: 'rev', rev } : null
}

export function SubmoduleFileScope({ repository, range, selected, children }: {
  repository: string | null
  range: SubmoduleRange
  selected?: SubmoduleFile
  children: ReactNode
}): ReactNode {
  return <FileActionScope repoRoot={repository} view={submoduleView(range)} excerptFile={selected && actionFile(selected, range)}>
    {children}
  </FileActionScope>
}
