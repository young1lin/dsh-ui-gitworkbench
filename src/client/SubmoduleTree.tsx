import { useLayoutEffect, useMemo, useRef, type ReactNode } from 'react'
import type { SubmoduleFile, SubmoduleRange } from '../submodule-contract.ts'
import { basePart, DirectoryButton, sortedChildren, TREE_BASE_INDENT, TREE_INDENT, TREE_LEAF_OFFSET, type DirNode, type TreeRows } from './ChangesFileTree.tsx'
import { FileMenuButton, useFileActions } from './FileActions.tsx'
import { actionFile } from './SubmoduleFileScope.tsx'
import { PathDirGlyph, PathFileGlyph } from './glyphs.tsx'
import { useRowWindow } from './use-row-window.ts'
import css from './GitWorkbenchPanel.module.css'

type Folder = DirNode<SubmoduleFile>
type Row = { depth: number; dir: Folder } | { depth: number; file: SubmoduleFile }

function visibleRows(root: Folder, collapsed: ReadonlySet<string>): Row[] {
  const rows: Row[] = []
  const visit = (node: Folder, depth: number): void => {
    const { dirNodes, fileNodes } = sortedChildren(node)
    for (const dir of dirNodes) {
      rows.push({ depth, dir })
      if (!collapsed.has(dir.path)) visit(dir, depth + 1)
    }
    for (const file of fileNodes) rows.push({ depth, file })
  }
  visit(root, 0)
  return rows
}

const badge: Record<string, string> = { A: css.stAdded, '?': css.stUntracked, D: css.stDeleted, R: css.stRenamed, C: css.stRenamed }
const ROW_HEIGHT = 24 // --gs-h-compact

/** The surrounding scope supplies child-repository actions. Gitlinks open their own tree. */
export function SubmoduleTree({ node, collapsed, onToggle, active, label, range, onPick }: TreeRows<SubmoduleFile> & {
  range: SubmoduleRange
  active?: string
  label: string
  onPick: (file: SubmoduleFile) => void
}): ReactNode {
  const list = useRef<HTMLDivElement>(null)
  const actions = useFileActions()
  const rows = useMemo(() => visibleRows(node, collapsed), [node, collapsed])
  const win = useRowWindow(list, rows.length, 'submodule', true, ROW_HEIGHT)
  // Wait for TreeFrame to unfold the selected file's ancestors. Only reveal
  // once, so a subsequent manual fold or refresh preserves the scroll offset.
  const reveal = useRef(active)
  useLayoutEffect(() => {
    const element = list.current
    if (!element || !reveal.current) return
    const index = rows.findIndex(row => 'file' in row && row.file.path === reveal.current)
    if (index < 0) return
    reveal.current = undefined
    if ((index + 1) * ROW_HEIGHT > element.clientHeight) {
      element.scrollTop = Math.max(0, index * ROW_HEIGHT - element.clientHeight / 2)
    }
  }, [rows])
  return <div ref={list} className={`${css.tree} ${css.submoduleList}`} role="group" aria-label={label}>
    <div className={css.windowSpacer} style={{ height: win.padTop }} aria-hidden="true" />
    {rows.slice(win.start, win.end).map(row => {
      const indent = TREE_BASE_INDENT + row.depth * TREE_INDENT
      if ('dir' in row) {
        const { dir } = row
        return <DirectoryButton key={dir.path + '/'} dir={dir} active={active} open={!collapsed.has(dir.path)}
          indent={indent} onToggle={onToggle} />
      }
      const { file } = row
      const item = file.submodule ? null : actionFile(file, range)
      return <div key={file.path} className={css.fileLi}>
        <button type="button" title={file.path} aria-pressed={file.path === active} {...item && actions(item)}
          className={file.path === active ? `${css.file} ${css.fileActive}` : css.file}
          style={{ paddingLeft: indent + TREE_LEAF_OFFSET }} onClick={() => onPick(file)}>
          {file.submodule ? <PathDirGlyph /> : <PathFileGlyph path={file.path} />}
          <span className={css.filePath}>{basePart(file.path)}</span>
          <span className={`${css.fileStatus} ${badge[file.status] ?? css.stModified}`}>{file.status}</span>
          {file.submodule ? <span aria-hidden="true">›</span> : null}
        </button>
        {item ? <FileMenuButton file={item} /> : null}
      </div>
    })}
    <div className={css.windowSpacer} style={{ height: win.padBottom }} aria-hidden="true" />
  </div>
}
