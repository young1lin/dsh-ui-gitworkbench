import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { SubmoduleFile, SubmoduleRange, SubmoduleRequest, SubmoduleResult } from '../submodule-contract.ts'
import { BinaryFilePane } from './BinaryFilePane.tsx'
import { TreeFrame } from './ChangesFileTree.tsx'
import { DiffView } from './DiffViews.tsx'
import { EditorToolbar } from './EditorToolbar.tsx'
import { AddFileButton, FileMenuButton } from './FileActions.tsx'
import type { WorkbenchProps } from './GitWorkbenchPanel.tsx'
import { IconActionButton } from './IconActionButton.tsx'
import { actionFile, SubmoduleFileScope, submoduleImage, submoduleView } from './SubmoduleFileScope.tsx'
import { SubmoduleTree } from './SubmoduleTree.tsx'
import type { Translate } from './git-workbench-types.ts'
import { childRoot } from './submodule-paths.ts'
import type { SubmodulePreviewCache } from './submodule-preview-cache.ts'
import { useWorkbenchVisible } from './workbench-visibility.ts'
import { useRefreshQueue } from './use-refresh-queue.ts'
import css from './GitWorkbenchPanel.module.css'

export type FetchSubmoduleChanges = (root: string | undefined, request: SubmoduleRequest, signal: AbortSignal) => Promise<SubmoduleResult>
export type SubmoduleMedia = Pick<WorkbenchProps, 'fetchFileImage' | 'fetchRevImage' | 'fetchRevisionBlame'>

interface Viewer {
  root: string | undefined
  read: FetchSubmoduleChanges
  gen: number
  palette: string
  wrap: boolean
  t: Translate
  media?: SubmoduleMedia
  previewCache?: SubmodulePreviewCache
  previewOnly?: boolean
  pendingRefs?: boolean
  renderActions?: (range: SubmoduleRange, selectedFile?: string, selectedStatus?: string) => ReactNode
}

/** Keep the selected file on a refresh, never across different repositories
 * or commit pairs. A late response must not replace a newer selection. */
function useRead({ root, gen, read, previewCache, previewOnly }: Viewer, { path, base, target }: SubmoduleRange, file?: string) {
  const request = useMemo(() => ({ path, base, target, ...file === undefined ? {} : { file } }), [path, base, target, file])
  const [answer, setAnswer] = useState<{ root?: string; request: SubmoduleRequest; value: SubmoduleResult }>()
  const { revision, begin, refresh } = useRefreshQueue()
  // Leaving preview mode starts the live request below. A generation change
  // in that same render must not schedule a second read.
  const liveGen = useRef<number>()
  useEffect(() => {
    if (!previewOnly && liveGen.current !== undefined && liveGen.current !== gen) refresh()
    liveGen.current = previewOnly ? undefined : gen
  }, [gen, previewOnly, refresh])
  useEffect(() => {
    if (previewOnly) return
    const controller = new AbortController()
    const accept = (value: SubmoduleResult) => {
      if (controller.signal.aborted) return
      if (root) previewCache?.put(root, request, value)
      setAnswer({ root, request, value })
    }
    read(root, request, controller.signal).then(accept, () => accept({ kind: 'unavailable' })).finally(begin(controller.signal))
    return () => controller.abort()
  }, [root, read, request, previewCache, previewOnly, revision, begin])
  if (!previewOnly && answer?.request === request && answer.root === root) return answer.value
  return root ? previewCache?.get(root, request) : undefined
}

function FilePatch({ viewer, range, repository, file }: {
  viewer: Viewer; range: SubmoduleRange; repository: string | null; file: SubmoduleFile
}): ReactNode {
  const { path } = file
  const result = useRead(viewer, range, path)
  const visible = useWorkbenchVisible()
  const [blame, setBlame] = useState(false)
  const fetch = viewer.previewOnly ? undefined : viewer.media?.fetchRevisionBlame
  const blameSource = useMemo(() => {
    const view = submoduleView(range)
    if (view?.kind !== 'compare' || !repository || !fetch) return undefined
    return { worktreePath: repository, path, oldPath: path, base: view.base, head: view.head, fetch }
  }, [repository, range.base, range.target, path, fetch])
  if (!viewer.previewOnly && result?.kind === 'binary' && repository && viewer.media) {
    return <BinaryFilePane t={viewer.t} statsPath={repository} path={path} source={submoduleImage(range, file)}
      gen={viewer.gen} fetchFileImage={viewer.media.fetchFileImage} fetchRevImage={viewer.media.fetchRevImage} />
  }
  if (result?.kind === 'diff' && result.diff) {
    return <DiffView segment={result.diff} path={path} palette={viewer.palette} t={viewer.t} wrap={viewer.wrap}
      blameSource={visible && blame ? blameSource : undefined}
      onToggleBlame={blameSource ? () => setBlame(value => !value) : undefined} />
  }
  return <div className={css.empty}>{viewer.t(!result ? 'loadingDiff' : result.kind === 'binary' ? 'binaryFile'
    : result.kind === 'tooLarge' ? 'submoduleTooLarge' : result.kind === 'diff' ? 'noTextDiff' : 'submoduleUnavailable')}</div>
}

/** Open nested repositories only when requested. Each level retains its
 * selection while the user visits a child or switches between files. */
function Contents({ viewer, range, back, initialFile }: {
  viewer: Viewer; range: SubmoduleRange; back?: () => void; initialFile?: string
}): ReactNode {
  const { t } = viewer
  const result = useRead(viewer, range)
  const files = !viewer.pendingRefs && result?.kind === 'files' ? result.files : undefined
  const [collapsed, setCollapsed] = useState<Set<string>>()
  const [hidden, setHidden] = useState(false)
  const [picked, setPicked] = useState(() => initialFile ?? (viewer.root ? viewer.previewCache?.selected(viewer.root, range) : undefined))
  const [child, setChild] = useState<string | null>()
  const byPath = useMemo(() => new Map(files?.map(file => [file.path, file])), [files])
  const first = useMemo(() => files?.find(file => !file.submodule), [files])
  const selection = picked && byPath.get(picked)
  const selected = selection && !selection.submodule ? selection : first
  const restored = useMemo(() => initialFile && files?.find(file => file.submodule && initialFile.startsWith(file.path + '/')),
    [initialFile, files])
  const inner = child === undefined ? restored : child && byPath.get(child)
  if (viewer.pendingRefs) return <div className={css.empty}>{t('loadingCompare')}</div>
  if (inner && inner.submodule) {
    return <Contents key={JSON.stringify(inner.submodule)} viewer={viewer} range={inner.submodule}
      initialFile={child === undefined ? initialFile?.slice(inner.path.length + 1) : undefined} back={() => setChild(null)} />
  }
  const repository = viewer.root ? childRoot(viewer.root, range.path) : null
  const item = selected && actionFile(selected, range)
  return <>
    <div className={css.submoduleHeader}>
      {back ? <button type="button" className={css.miniBtn} onClick={back}>{t('submoduleBack')}</button> : null}
      {files?.length ? <IconActionButton icon="columns" label={t(hidden ? 'showFileList' : 'hideFileList')}
        onClick={() => setHidden(value => !value)} /> : null}
      <code title={range.path}>{range.path}</code>
      {hidden && files ? <span>{t('submoduleFileCount', { count: files.length })}</span> : null}
      {viewer.renderActions?.(range, selected?.path, selected?.status)}
    </div>
    {!files || files.length === 0 ? <div className={css.empty}>
      {t(!result ? 'loadingDiff' : !files ? 'submoduleUnavailable' : 'submoduleNoChanges')}
    </div> : <SubmoduleFileScope repository={repository} range={range} selected={selected}>
    <div className={css.submoduleBody}>
      <div className={css.submoduleLayout}>
        <div className={css.submoduleTree} hidden={hidden}>
          <TreeFrame t={t} files={files} scopeKey={range.path} active={selected?.path ?? null}
            collapsed={collapsed} onCollapsedChange={setCollapsed} renderRows={rows => (
              <SubmoduleTree key={rows.query} {...rows} label={t('submoduleFiles')} range={range} active={selected?.path}
                onPick={file => file.submodule ? setChild(file.path) : setPicked(file.path)} />
            )} />
        </div>
        <div className={css.submodulePatch}>
          {item ? <div className={css.fileActionBar}>
            <code title={item.path}>{item.path}</code>
            <AddFileButton file={item} />
            <FileMenuButton file={item} />
          </div> : null}
          {selected ? <FilePatch key={selected.path} viewer={viewer} range={range} file={selected} repository={repository} />
            : <div className={css.empty}>{t('submodulePick')}</div>}
        </div>
      </div>
    </div>
    </SubmoduleFileScope>}
  </>
}

export function SubmoduleChanges({ range, revision, initialFile, emptyPath, ...viewer }: Viewer & {
  range: SubmoduleRange | null
  revision?: { segment: string; fileHeader?: ReactNode }
  initialFile?: string
  emptyPath?: string
}): ReactNode {
  const [showIds, setShowIds] = useState(false)
  const { t, palette, wrap } = viewer
  if (!range) return <>
    {emptyPath && viewer.renderActions ? <div className={css.submoduleHeader}>
      <code title={emptyPath}>{emptyPath}</code>
      {viewer.renderActions({ path: emptyPath, base: '', target: '' })}
    </div> : null}
    <div className={css.empty}>{t('submoduleNoChanges')}</div>
  </>
  return <>
    {revision ? <EditorToolbar file={revision.fileHeader} className={css.sideTabs}>
      <button type="button" className={css.sideTab} aria-pressed={!showIds} onClick={() => setShowIds(false)}>{t('submoduleFiles')}</button>
      <button type="button" className={css.sideTab} aria-pressed={showIds} onClick={() => setShowIds(true)}>{t('submoduleCommits')}</button>
    </EditorToolbar> : null}
    {revision && showIds ? <DiffView segment={revision.segment} path={range.path} palette={palette} t={t} wrap={wrap} />
      : <Contents key={JSON.stringify([viewer.root, range.path, range.base, range.target])}
          viewer={viewer} range={range} initialFile={initialFile} />}
  </>
}
