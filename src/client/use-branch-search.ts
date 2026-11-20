import { useEffect, useState } from 'react'
import type { BranchSearchResult, SearchBranches } from './git-workbench-types.ts'

export function useBranchSearch(open: boolean, truncated: boolean, query: string, search: SearchBranches) {
  const needle = query.trim()
  const enabled = open && truncated && needle !== ''
  const [answer, setAnswer] = useState<{ needle: string; search: SearchBranches; result: BranchSearchResult | null } | null>(null)
  useEffect(() => {
    if (!enabled) {
      setAnswer(null)
      return
    }
    const controller = new AbortController()
    const settle = (result: BranchSearchResult | null): void => {
      if (!controller.signal.aborted) setAnswer({ needle, search, result })
    }
    const timer = setTimeout(() => {
      search(needle, controller.signal).then(settle).catch(() => settle(null))
    }, 200)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [enabled, needle, search])

  const current = enabled && answer?.needle === needle && answer.search === search ? answer : null
  return { result: current?.result, pending: enabled && current === null, failed: current?.result === null }
}
