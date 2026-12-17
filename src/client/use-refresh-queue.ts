import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * File watchers can report a whole directory repeatedly during a build.
 * Finish a read before starting its one trailing refresh. A real switch of
 * file, checkout or tab still aborts the old effect immediately.
 */
export function useRefreshQueue(generation?: number) {
  const active = useRef<{ signal: AbortSignal; queued: boolean }>()
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => {
    const current = active.current
    if (current && !current.signal.aborted) current.queued = true
    else setRevision(n => n + 1)
  }, [])
  const begin = useCallback((signal: AbortSignal) => {
    const request = { signal, queued: false }
    active.current = request
    return () => {
      if (active.current !== request) return
      active.current = undefined
      if (!signal.aborted && request.queued) setRevision(n => n + 1)
    }
  }, [])
  const last = useRef(generation)
  useEffect(() => {
    if (last.current === generation) return
    last.current = generation
    refresh()
  }, [generation, refresh])
  return { revision, refresh, begin }
}
