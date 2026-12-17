import { useState } from 'react'

interface Draft {
  message: string
  amend: boolean
}

const EMPTY: Draft = { message: '', amend: false }

/** A commit can finish after the panel has switched to a different checkout.
 * Its setters keep the original key even after the commit box unmounts. */
export function useCommitDraft(source: string) {
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(() => new Map())
  const update = (change: Partial<Draft>) => {
    setDrafts(previous => {
      const draft = { ...previous.get(source) ?? EMPTY, ...change }
      const next = new Map(previous)
      if (draft.message === '' && !draft.amend) next.delete(source)
      else next.set(source, draft)
      return next
    })
  }
  const draft = drafts.get(source) ?? EMPTY
  return {
    commitDraft: draft.message,
    commitAmend: draft.amend,
    setCommitDraft: (message: string) => update({ message }),
    setCommitAmend: (amend: boolean) => update({ amend }),
  }
}
