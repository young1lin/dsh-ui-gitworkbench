import { useEffect, useMemo, useState } from 'react'

import { searchRows, type FileRows } from './file-rows.ts'

const INLINE_PATHS = 128
const BATCH = 2048

/** Yield between batches so a new keystroke can cancel an unfinished query.
 * A result belongs to both its query and the exact repository snapshot. */
export function useFileSearch(paths: readonly string[], needle: string): FileRows | undefined {
  const [result, setResult] = useState<{ paths: readonly string[]; needle: string; rows: FileRows }>()
  const inline = useMemo(() => needle && paths.length <= INLINE_PATHS
    ? searchRows(paths, needle).scan(INLINE_PATHS)
    : undefined, [paths, needle])

  useEffect(() => {
    setResult(undefined)
    if (!needle || inline) return
    const search = searchRows(paths, needle)
    let timer: number
    function schedule(): void {
      timer = window.setTimeout(() => {
        const rows = search.scan(BATCH)
        if (rows) setResult({ paths, needle, rows })
        else schedule()
      }, 0)
    }
    schedule()
    return () => window.clearTimeout(timer)
  }, [paths, needle, inline])

  return result?.paths === paths && result.needle === needle ? result.rows : inline
}
