import { useLayoutEffect, useRef, useState } from 'react'
import { immediateRestore, nextAfterPlan, type DiscardPreview } from './discard-flow.ts'
import type { FolderDiscardPlan } from '../discard-folder.ts'
import type { BlockAsk, GitFile } from './git-workbench-types.ts'
import type { WorkbenchProps } from './GitWorkbenchPanel.tsx'

type Confirmation =
  | { kind: 'file'; file: GitFile; plan: DiscardPreview | null }
  | { kind: 'folder'; folder: string; plan: FolderDiscardPlan | null }
  | { kind: 'block'; ask: BlockAsk }

/** A path and even the patch digest can match in different worktrees. */
export function useDiscardConfirmation(
  source: string | undefined, active: boolean,
  read: WorkbenchProps['fetchDiscardPlan'], readFolder: WorkbenchProps['fetchDiscardFolderPlan'],
) {
  const [pending, setPending] = useState<(Confirmation & { source?: string }) | null>(null)
  const request = useRef<AbortController | null>(null)
  useLayoutEffect(() => {
    setPending(null)
    return () => request.current?.abort()
  }, [source, active])

  const cancel = () => {
    request.current?.abort()
    request.current = null
    setPending(null)
  }
  // Only one preview can own the dialog. A cancelled response must never
  // reopen it or trigger a reversible operation in a different checkout.
  const begin = () => {
    request.current?.abort()
    const ctrl = new AbortController()
    request.current = ctrl
    return ctrl.signal
  }
  const preview = async (file: GitFile) => {
    const plan = immediateRestore(file.status)
    if (plan) {
      cancel()
      setPending({ source, kind: 'file', file, plan })
      return
    }
    const signal = begin()
    setPending({ source, kind: 'file', file, plan: null })
    try {
      const answer = await read(source, file.path, signal)
      if (signal.aborted) return
      const next = nextAfterPlan(answer)
      if (next.kind === 'confirm') {
        setPending({ source, kind: 'file', file, plan: next.plan })
        return
      }
      setPending(null)
      return next
    } catch (error) {
      if (signal.aborted) return
      setPending(null)
      return { kind: 'report' as const, error: error instanceof Error ? error.message : String(error) }
    } finally {
      if (!signal.aborted) request.current = null
    }
  }
  const previewFolder = async (folder: string) => {
    const signal = begin()
    setPending({ source, kind: 'folder', folder, plan: null })
    try {
      const answer = await readFolder(source, folder, signal)
      if (signal.aborted) return
      if (answer === 'host-outdated' || 'error' in answer || !answer.files.length) {
        setPending(null)
        return answer
      }
      setPending({ source, kind: 'folder', folder, plan: answer })
    } catch (error) {
      if (signal.aborted) return
      setPending(null)
      return { error: error instanceof Error ? error.message : String(error) }
    } finally {
      if (!signal.aborted) request.current = null
    }
  }
  const askBlock = (ask: BlockAsk) => {
    cancel()
    setPending({ source, kind: 'block', ask })
  }
  const current = active && pending?.source === source ? pending : null
  return {
    preview, previewFolder, askBlock, cancel,
    discardPending: current?.kind === 'file' ? current : null,
    folderDiscard: current?.kind === 'folder' ? current : null,
    blockDiscard: current?.kind === 'block' ? current.ask : null,
  }
}
