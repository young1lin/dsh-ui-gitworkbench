import { useCallback, useSyncExternalStore } from 'react'
import type { RefreshMode, WorkbenchQuery } from './workbench-query.ts'

export function useWorkbenchQuery<T>(query: WorkbenchQuery<T>, key: string, read: (signal: AbortSignal, fresh: boolean) => Promise<T | null>) {
  const subscribe = useCallback((listener: () => void) => query.subscribe(key, listener), [query, key])
  const getSnapshot = useCallback(() => query.getSnapshot(key), [query, key])
  const refresh = useCallback((mode?: RefreshMode) => {
    void query.refresh(key, signal => read(signal, mode === 'replace'), mode)
  }, [query, key, read])
  return [useSyncExternalStore(subscribe, getSnapshot), refresh] as const
}
