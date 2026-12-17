import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { FileSides, SideLayer } from './git-workbench-types.ts'
import { applySides, DISARMED, reloadSides, resetSides, type EditState } from './side-edit.ts'
import type { SidePreviewCache } from './side-preview-cache.ts'
import { useRefreshQueue } from './use-refresh-queue.ts'

interface ReadOptions {
  scopeKey: string
  statsPath: string | undefined
  path: string
  layer: SideLayer
  gen: number
  fetchSides: (root: string | undefined, path: string, layer: SideLayer, signal: AbortSignal) => Promise<FileSides | null>
  onNeedFallback?: () => void
  previewOnly: boolean
  previewCache?: SidePreviewCache
}

export function useSideRead({ scopeKey, statsPath, path, layer, gen, fetchSides, onNeedFallback, previewOnly, previewCache }: ReadOptions) {
  const id = JSON.stringify([statsPath, scopeKey, path, layer])
  const [answer, setAnswer] = useState<{ id: string; value: FileSides | null; patchPending?: true }>()
  const [edit, setEdit] = useState<EditState>(DISARMED)
  const [retry, setRetry] = useState(0)
  const sessionRef = useRef<{ read: AbortController }>()
  const reloadNext = useRef(false)
  const editRef = useRef(edit)
  editRef.current = edit
  const fallback = useRef(onNeedFallback)
  fallback.current = onNeedFallback

  // Retire the old read and save callbacks before the next checkout paints.
  useLayoutEffect(() => () => { sessionRef.current = undefined }, [id, previewOnly])

  // The first authorized read already includes any simultaneous tree refresh.
  const { revision, refresh, begin } = useRefreshQueue()
  const previous = useRef({ id, gen, previewOnly })
  useEffect(() => {
    const before = previous.current
    previous.current = { id, gen, previewOnly }
    if (!previewOnly && !before.previewOnly && id === before.id && gen !== before.gen) refresh()
  }, [id, gen, previewOnly, refresh])

  useEffect(() => {
    const reset = !sessionRef.current
    if (reset || previewOnly) {
      setAnswer(undefined)
      setEdit(DISARMED)
    }
    if (previewOnly) return
    const reload = reloadNext.current
    reloadNext.current = false
    const ctrl = new AbortController()
    // A return to the same path creates a new session. Polls of that path
    // share a session, so a successful save can retire the current read.
    if (sessionRef.current) sessionRef.current.read = ctrl
    else sessionRef.current = { read: ctrl }
    const expired = () => ctrl.signal.aborted || sessionRef.current?.read !== ctrl
    // A matching blob can unlock the buffer before Git finishes its diff.
    // Either outcome of the full read retires the check, even on failure.
    let verified = false
    let settled = false
    if (reset) {
      previewCache?.verifiedFile(statsPath, path, layer, ctrl.signal).then(value => {
        if (!value || expired() || settled) return
        verified = true
        setAnswer({ id, value, patchPending: true })
        setEdit(prev => resetSides(prev, value))
      })
    }
    const fail = () => {
      settled = true
      // A failed poll must leave an armed editor and its unsaved text intact.
      if (expired() || verified || (!reset && editRef.current.armed)) return
      setAnswer({ id, value: null })
      fallback.current?.()
    }
    fetchSides(statsPath, path, layer, ctrl.signal)
      .then(value => {
        settled = true
        if (expired()) return
        if (value === null) return fail()
        if (value.tooLarge || (!value.diff && !value.submodule && !value.binary)) fallback.current?.()
        previewCache?.put(statsPath, path, layer, value)
        setAnswer({ id, value })
        setEdit(prev => reset && !verified ? resetSides(prev, value)
          : reload ? reloadSides(prev, value) : applySides(prev, value))
      })
      .catch(fail)
      .finally(begin(ctrl.signal))
    return () => ctrl.abort()
  }, [fetchSides, id, statsPath, path, layer, previewOnly, previewCache, revision, retry, begin])

  // Key the live result during render. Effects run too late to hide the previous checkout.
  const live = !previewOnly && answer?.id === id ? answer : undefined
  const preview = !live
  const snapshot = preview ? previewCache?.get(statsPath, path, layer) : undefined
  const sides = live ? live.value : snapshot ?? null
  const refetch = (reload = false) => {
    reloadNext.current = reload
    setRetry(n => n + 1)
  }
  return { id, sessionRef, sides, preview, patchPending: preview || !!live.patchPending, failed: live?.value === null, edit, setEdit, refetch }
}
