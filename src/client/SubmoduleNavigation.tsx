import { useCallback, useEffect, useRef, useState } from 'react'
import type { SubmoduleRange } from '../submodule-contract.ts'
import type { WorkbenchProps } from './GitWorkbenchPanel.tsx'
import type { GitFile, SearchBranches, Translate, WorktreeStatus } from './git-workbench-types.ts'
import { ModulePreparation, warmChanges, warmComparison } from './module-prefetch.ts'
import { checkoutStatus, childRoot, submodulePaths, type ModuleManifests } from './submodule-paths.ts'
import { emptyQueryFilter, serializeLogQuery } from './log-filter-query.ts'
import { openAt, type FilesPlace } from './files-place.ts'
import { affectsFile, samePath } from './worktree-view.ts'
import { useRefreshQueue } from './use-refresh-queue.ts'
import type { ModulePreviews } from './use-module-trail.ts'
import css from './GitWorkbenchPanel.module.css'

type Tab = 'changes' | 'history' | 'compare' | 'files'

interface Destination {
  status: WorktreeStatus
  preparation?: ModulePreparation
  verification?: { controller: AbortController; answer: Promise<WorktreeStatus | null>; preview?: Promise<void> }
  unavailable?: boolean
  root: string
  parentRoot: string
  path: string
  siblings: ReadonlySet<string>
  sibling?: boolean
  changesList?: boolean
  tab: Tab
  range?: SubmoduleRange
  file?: string
  edit?: boolean
}

export interface ModuleFrame extends Destination {
  parent: {
    tab: Tab
    sourcePath: string | null
    compareBase: string | null
    compareHead: string | null
    historyQuery: string
    historyRef: string | null
    selected: string | null
    commitHash: string | null
    collapsed?: Set<string>
  }
}

export interface ModuleNavigation {
  current?: ModuleFrame
  manifests: ModuleManifests
  previews: ModulePreviews
  restorePath?: string
  changesList?: boolean
  preparingBase?: string
  navigate: (to?: Destination, close?: boolean) => void
  fetchWorktreeStatus: WorkbenchProps['fetchWorktreeStatus']
  fetchStats: WorkbenchProps['fetchStats']
  fetchModuleEntry?: WorkbenchProps['fetchModuleEntry']
  fetchCompare: WorkbenchProps['fetchCompare']
}

interface Options extends ModuleNavigation {
  t: Translate
  tab: Tab
  enabled: boolean
  busy: boolean
  dirty: boolean
  warmTree: (child: string, signal: AbortSignal) => Promise<void>
  root?: string
  gen: number
  files: readonly GitFile[]
  activeChange?: string
  fetchSubmoduleChanges: WorkbenchProps['fetchSubmoduleChanges']
  fetchFileSides: WorkbenchProps['fetchFileSides']
  subscribeToChanges: WorkbenchProps['subscribeToChanges']
  searchBranches: SearchBranches
  openHere: (tab: Tab, file?: string, edit?: boolean) => void
  guardLeave: (act: () => void, same: boolean) => void
}

type OpenOptions = Pick<Destination, 'range' | 'file' | 'edit' | 'sibling' | 'changesList'> & { confirmed?: boolean }

const EMPTY: ReadonlySet<string> = new Set()
const INTENT_MS = 2_000

export function fileHistory(file?: string) {
  return file ? serializeLogQuery({ ...emptyQueryFilter(), paths: [file] }) : ''
}

export function modulePlace(place: FilesPlace, file: string) {
  return openAt({ ...place, query: '' }, file)
}

/** A watch can outlive the checkout. Git's current worktree list must agree
 * with the reported top level even if an old feed still recognizes it. */
export function matchesModule(status: WorktreeStatus | null | undefined, root: string) {
  return !!status && !status.binding && samePath(status.repoRoot, root) &&
    (samePath(status.mainWorktreePath, root) || status.worktrees.some(entry => samePath(entry.path, root)))
}

export async function isModuleRoot(read: ModuleNavigation['fetchWorktreeStatus'], root: string | undefined, signal: AbortSignal) {
  if (!root) return false
  const status = await read('', root, signal, true).catch(() => null)
  return !signal.aborted && matchesModule(status, root)
}

/** The drawer can browse an independent checkout without binding the dsh
 * session to it. Never treat a path read from .gitmodules as a repository. */
export function useModuleNavigation(options: Options) {
  const { current, enabled, busy, t, tab, gen, manifests, fetchFileSides, fetchWorktreeStatus, subscribeToChanges } = options
  const verifying = !!current?.verification
  // The session cwd and Git's answer can use different separators. Receiving
  // the same root from Git must not abort an in-flight module selection.
  const root = options.root?.replace(/\\/g, '/')
  const [list, setList] = useState(() => root ? { root, paths: manifests.get(root) ?? EMPTY } : undefined)
  const { revision, begin, refresh } = useRefreshQueue()
  const manifestDirty = useRef(false)
  const [failed, setFailed] = useState(false)
  const [pending, setPending] = useState<string>()
  const [selectedChange, setSelectedChange] = useState<string>()
  const request = useRef<AbortController | null>(null)
  const latest = useRef(options)
  latest.current = options
  const search = options.searchBranches
  const searchRefs = useCallback<SearchBranches>(async (query, signal) => {
    const result = await search(query, signal)
    if (!current || !result) return result
    return { ...result, branches: [...new Set([...result.branches, ...result.remoteBranches])],
      branchesTruncated: result.branchesTruncated || result.remoteBranchesTruncated }
  }, [current, search])

  useEffect(() => {
    if (!enabled || !root || verifying) return
    return subscribeToChanges(root, frame => {
      if (frame.type !== 'change' || !frame.change.paths || !affectsFile(root, frame.change.paths, '.gitmodules')) return
      manifests.invalidate(root)
      manifestDirty.current = true
      refresh()
    }, false)
  }, [enabled, root, manifests, subscribeToChanges, refresh, verifying])

  useEffect(() => {
    if (!enabled || !root || verifying) return
    const cached = manifestDirty.current ? undefined : manifests.get(root)
    manifestDirty.current = false
    if (cached) {
      setList(prev => prev?.root === root && prev.paths === cached ? prev : { root, paths: cached })
      return
    }
    const ctrl = new AbortController()
    fetchFileSides(root, '.gitmodules', 'unstaged', ctrl.signal).then(sides => {
      if (!sides || ctrl.signal.aborted) return
      const paths = submodulePaths(sides.targetText)
      if (!manifestDirty.current) manifests.put(root, paths)
      setList({ root, paths })
    }).catch(() => {}).finally(begin(ctrl.signal))
    return () => ctrl.abort()
  }, [root, enabled, gen, revision, manifests, fetchFileSides, begin, verifying])

  const check = async (parent: string, child: string, path: string, ctrl: AbortController, link: boolean,
    idle = false, register?: (activate: () => void) => void): Promise<readonly [WorktreeStatus | null, boolean | null]> => {
    const { signal } = ctrl
    try {
      if (link && options.fetchModuleEntry) {
        const entry = await options.fetchModuleEntry(parent, path, signal)
        if (signal.aborted || entry?.kind === 'unavailable') return [null, null]
        if (entry?.kind === 'file') return [null, false]
        if (entry?.kind === 'module') {
          if (!samePath(entry.root, child)) return [null, null]
          if (entry.hasManifest === false) manifests.put(child, EMPTY)
          return [checkoutStatus(entry), true]
        }
      }
      // An older host needs both calls. Never start a speculative child
      // read based solely on an unverified path from .gitmodules.
      let reading: Promise<WorktreeStatus | null> | undefined
      const read = () => reading ??= fetchWorktreeStatus('', child, signal, true).catch(() => null)
      register?.(() => { void read() })
      if (!idle || options.previews.visits.get(parent, child)) void read()
      if (!link) return [await read(), null]
      const sides = await fetchFileSides(parent, path, 'unstaged', signal)
      return [sides?.submodule && !signal.aborted ? await read() : null, sides ? !!sides.submodule : null]
    } catch {
      return [null, null]
    }
  }

  // Keep at most one candidate. While the reader is idle, prepare the first
  // entry or the only sibling. Explicit pointer movement takes priority.
  const intent = useRef<{ child: string; ctrl: AbortController; timer: ReturnType<typeof setTimeout>
    checked?: WorktreeStatus; preparation?: ModulePreparation; preview?: Promise<void>
    finished?: number; answer?: ReturnType<typeof check>; activate?: () => void; warm?: () => void }>()
  const clearIntent = () => {
    const previous = intent.current
    if (!previous) return
    clearTimeout(previous.timer)
    previous.ctrl.abort()
    intent.current = undefined
  }
  const prepare = (path: string, parent = root, idle = false) => {
    if (busy || !enabled || !parent || pending || verifying) return
    const child = childRoot(parent, path)
    if (!child) return
    const existing = intent.current
    if (child === existing?.child && (existing.finished === undefined || Date.now() - existing.finished < INTENT_MS ||
        (!idle && existing.preview))) {
      if (!idle) existing.activate?.()
      return
    }
    clearIntent()
    const ctrl = new AbortController()
    const timer = setTimeout(() => {
      const item = intent.current
      if (!item || ctrl.signal.aborted) return
      const { signal } = ctrl
      item.answer = check(parent, child, path, ctrl, true, idle, activate => { item.activate = activate }).then(([status, linked]) => {
        if (!signal.aborted && linked && status && matchesModule(status, child) && intent.current === item) {
          options.previews.visits.remember(parent, child, status)
          if (status.partial) {
            item.checked = status
            item.preparation = new ModulePreparation(ctrl)
          }
          const started = new Set<Tab>()
          item.warm = () => {
            const { tab, previews, fetchSubmoduleChanges, fetchStats, warmTree, dirty } = latest.current
            if (started.has(tab) || dirty || signal.aborted) return
            started.add(tab)
            const candidate = { parent, path, child, status, signal, visits: previews.visits, preparation: item.preparation }
            if (tab === 'files') void warmTree(child, signal).catch(() => {})
            const task = tab === 'compare' && fetchSubmoduleChanges
              ? warmComparison({ ...candidate, comparison: previews.comparison, branches: fetchWorktreeStatus, read: fetchSubmoduleChanges })
              : tab === 'changes' ? warmChanges({ ...candidate, sides: previews.sides, stats: fetchStats, read: fetchFileSides }) : undefined
            if (task) {
              const preview = task.catch(() => {}).finally(() => {
                if (item.preview === preview) item.preview = undefined
              })
              item.preview = preview
            }
          }
          item.warm()
        }
        return [status, linked] as const
      }).catch(() => [null, null] as const).finally(() => { item.finished = Date.now() })
    }, idle && current ? 300 : 100)
    intent.current = { child, ctrl, timer }
  }
  const paths = enabled && !verifying && list?.root === root ? list?.paths ?? EMPTY : EMPTY
  const peers = current?.siblings.has(current.path) ? [...current.siblings].filter(name => name !== current.path) : []
  // Prefer a changed module near the top of the tree over manifest order.
  const changed = paths.size && !current ? options.files.slice(0, 32).find(file => paths.has(file.path)) : undefined
  const candidate = current ? (peers.length === 1 ? peers[0] : undefined) : changed?.path ?? paths.values().next().value
  const parent = current?.parentRoot ?? root
  useEffect(() => {
    if (candidate && parent && !verifying && !options.dirty) {
      const child = childRoot(parent, candidate)
      if (child && (current || !options.previews.visits.get(parent, child))) prepare(candidate, parent, true)
    }
    return clearIntent
  }, [root, parent, candidate, enabled, verifying, gen, revision, busy, options.dirty])

  useEffect(() => {
    const item = intent.current
    if (!item || item.finished === undefined) return
    if (Date.now() - item.finished < INTENT_MS) item.warm?.()
    else if (candidate && parent && !options.dirty && (tab === 'compare' || tab === 'changes')) {
      // The user can spend longer than the verification window on the parent.
      // Check the gitlink again before preparing a different view.
      prepare(candidate, parent, true)
    }
  }, [tab])

  useEffect(() => {
    setFailed(false)
    setPending(undefined)
    setSelectedChange(undefined)
    return () => request.current?.abort()
  }, [root, enabled, tab])

  useEffect(() => {
    if (selectedChange && selectedChange !== options.activeChange) setSelectedChange(undefined)
  }, [selectedChange, options.activeChange])

  const disabled = busy || pending !== undefined
  const cancelSelection = () => {
    request.current?.abort()
    request.current = null
    setSelectedChange(undefined)
    setPending(undefined)
    setFailed(false)
  }
  const cancelOpen = () => {
    clearIntent()
    cancelSelection()
  }
  const revealChange = (path: string, discover = false) => {
    const view = latest.current
    view.guardLeave(() => {
      if (discover) setSelectedChange(path)
      view.openHere('changes', path)
    }, path === view.activeChange)
  }
  const open = async (path: string, next: Tab, { range, confirmed, file, edit, sibling, changesList }: OpenOptions = {}): Promise<'file' | void> => {
    if (busy || !enabled || !root) return
    setSelectedChange(undefined)
    const parentRoot = sibling && current ? current.parentRoot : root
    const siblings = sibling && current ? current.siblings : paths
    const child = childRoot(parentRoot, path)
    if (!child) { setFailed(true); return }
    const destination = { root: child, parentRoot, path, tab: next, siblings, sibling,
      changesList: sibling ? current?.changesList : changesList }
    request.current?.abort()
    const checkLink = !confirmed && (!range || (range.base === '' && range.target === ''))
    const item = intent.current
    const prepared = checkLink && item?.child === child && item.answer &&
      (item.finished === undefined || Date.now() - item.finished < INTENT_MS) ? item : undefined
    const prior = !options.dirty && checkLink && options.previews.visits.get(parentRoot, child)
    // An expired link check cannot authorize a new visit. Keep its in-flight
    // preview read-only while independently confirming the same checkout.
    const pendingPreview = !prepared && prior && item?.child === child && item.checked === prior.status && item.preview ? item : undefined
    if (prepared || pendingPreview) { intent.current = undefined; prepared?.activate?.() }
    else clearIntent()
    const ctrl = prepared?.ctrl ?? pendingPreview?.ctrl ?? new AbortController()
    request.current = ctrl
    const checking = prepared?.answer ?? check(parentRoot, child, path, ctrl, checkLink)
    if (prior) {
      const preparation = prepared?.checked === prior.status ? prepared.preparation : undefined
      const answer = checking.then(([status, linked]) =>
        status && linked && matchesModule(status, child) ? status : null)
      options.guardLeave(() => {
        if (ctrl.signal.aborted || latest.current.busy) return
        request.current = null
        // This exact gitlink check already finished within the intent window.
        // Its controller now belongs to the destination until the next switch.
        if (preparation && (next === 'changes' || next === 'compare')) {
          preparation.opened = true
          latest.current.navigate({ ...destination, status: prior.status, preparation })
          return
        }
        latest.current.navigate({ ...destination, status: prior.status,
          verification: { controller: ctrl, answer, preview: pendingPreview?.preview } })
      }, false)
      return
    }
    setPending(path)
    setFailed(false)
    try {
      // Nested ranges come from the host's gitlink traversal. Picker and tree
      // entries need an index check even for a clean checkout.
      const [status, linked] = await checking
      if (ctrl.signal.aborted) return
      if (checkLink && linked === false && !sibling && (next === 'files' || changesList)) {
        const filtered = new Set([...paths].filter(name => name !== path))
        manifests.put(root, filtered)
        setList({ root, paths: filtered })
        return 'file'
      }
      // In a deinitialized submodule Git can resolve the ancestor instead.
      if ((checkLink && !linked) || !status || !matchesModule(status, child)) {
        setFailed(true)
        if (changesList) revealChange(path)
        return
      }
      if (!latest.current.busy) latest.current.guardLeave(() => {
        if (ctrl.signal.aborted || latest.current.busy) return
        options.previews.visits.remember(parentRoot, child, status)
        latest.current.navigate({ ...destination, range, status, file, edit })
      }, false)
    } catch {
      if (!ctrl.signal.aborted) setFailed(true)
    } finally {
      if (!ctrl.signal.aborted) setPending(undefined)
    }
  }

  const openChanges = async (path: string) => {
    if (await open(path, 'changes', { changesList: true }) === 'file') revealChange(path)
  }
  const selectChange = (path: string) => {
    if (paths.has(path)) return void openChanges(path)
    cancelSelection()
    revealChange(path, true)
  }
  // Only the first live read after a click may discover an unlisted gitlink.
  // Default selection, Back and refresh must never enter a checkout on their own.
  const onSelectionRead = selectedChange && selectedChange === options.activeChange ? (link: boolean) => {
    setSelectedChange(undefined)
    if (link) void openChanges(selectedChange)
  } : undefined
  const switchTo = (name: string) => void open(name, tab, { sibling: true })
  const bar = current || paths.size || failed || pending ? (
    <div className={css.moduleBar} data-gs-part="module-bar">
      {current ? <>
        <button type="button" className={css.miniBtn} disabled={busy}
          onClick={() => { cancelOpen(); options.guardLeave(() => latest.current.navigate(), false) }}>{t('submoduleParent')}</button>
        <code title={current.root}>{current.path}</code>
        {verifying && <span data-gs-part="module-verifying" role="status" aria-busy="true">{t('checkingModule')}</span>}
        {peers.length === 1 ? <button type="button" className={css.miniBtn} disabled={busy}
          data-gs-part="module-sibling" title={t('switchSubmodule')}
          onPointerEnter={() => prepare(peers[0]!, current.parentRoot)} onPointerLeave={clearIntent}
          onFocus={() => prepare(peers[0]!, current.parentRoot)} onBlur={clearIntent}
          onClick={() => switchTo(peers[0]!)}>→ {peers[0]}</button>
          : peers.length ? <select aria-label={t('switchSubmodule')} data-gs-part="module-sibling" value="" disabled={busy}
            onChange={event => switchTo(event.target.value)}>
            <option value="" disabled>{t('switchSubmodule')}</option>
            {peers.map(name => <option key={name} value={name}>{name}</option>)}
          </select> : null}
      </> : null}
      {paths.size ? <select aria-label={t('chooseSubmodule')} data-gs-part="module-picker" value="" disabled={busy}
        onChange={event => { if (event.target.value) void open(event.target.value, tab) }}>
        <option value="" disabled>{t('chooseSubmodule')}</option>
        {Array.from(paths, path => <option key={path} value={path}>{path}</option>)}
      </select> : null}
      {pending ? <span role="status" aria-busy="true">{t('loading')} {pending}</span> : null}
      {failed ? <span role="alert">{t('submoduleUnavailable')}</span> : null}
    </div>
  ) : null

  // The working comparison already lives inside the checkout. Nested paths in
  // its patches are relative to the repository above that checkout.
  const buttons = (comparison: boolean) => (range: SubmoduleRange, file?: string, status?: string) => {
    const prefix = comparison && current ? current.path : ''
    const here = range.path === prefix
    const child = prefix && range.path.startsWith(prefix + '/') ? range.path.slice(prefix.length + 1) : range.path
    const go = (target: Tab, edit = false) => {
      if (here) options.guardLeave(() => options.openHere(target, file, edit), false)
      else void open(child, target, { range: { ...range, path: child }, file, edit })
    }
    const button = (label: Parameters<Translate>[0], target: Tab, edit = false) =>
      <button type="button" className={css.miniBtn} disabled={disabled} onClick={() => go(target, edit)}>{t(label)}</button>
    return <>
      {button('tabChanges', 'changes')}
      {button('tabHistory', 'history')}
      {!here && button('tabCompare', 'compare')}
      {button('tabFiles', 'files')}
      {file && status !== 'D' && range.target === null && button('editFile', 'files', true)}
    </>
  }
  return {
    bar, paths, searchRefs, cancelOpen, prepare, clearIntent, opening: pending !== undefined,
    openFiles: (path: string, confirmed?: boolean) => open(path, 'files', { confirmed }),
    openChanges, selectChange, cancelSelection, onSelectionRead,
    actions: buttons(false), comparisonActions: buttons(true),
    initialFile: (path: string) => options.restorePath?.startsWith(path + '/') ? options.restorePath.slice(path.length + 1) : undefined,
  }
}
