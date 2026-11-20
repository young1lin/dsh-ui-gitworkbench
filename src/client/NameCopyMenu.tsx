import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { ActionGlyph } from './IconActionButton.tsx'
import { useWorkbenchVisible } from './workbench-visibility.ts'
import type { Translate } from './git-workbench-types.ts'
import css from './GitWorkbenchPanel.module.css'

type CopyLabel = 'copyBranchName' | 'copyWorktreeName' | 'copyWorktreePath'
type CopyItem = { label: CopyLabel; value: string }
type CopyTarget = { items: CopyItem[]; anchor: HTMLElement; x: number; y: number }

export function useNameCopyMenu(t: Translate, sessionHeader = false) {
  const visible = useWorkbenchVisible()
  const [target, setTarget] = useState<CopyTarget | null>(null)
  const [notice, setNotice] = useState<'filePathCopied' | 'fileCopyFailed' | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => { if (!visible) { setTarget(null); setNotice(null) } }, [visible])
  useEffect(() => {
    if (target === null || !visible) return
    const close = (): void => setTarget(null)
    const outside = (event: PointerEvent): void => {
      if (!menuRef.current?.contains(event.target as Node)) close()
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  }, [target, visible])
  useLayoutEffect(() => {
    const menu = menuRef.current
    if (target === null || menu === null) return
    const { width, height } = menu.getBoundingClientRect()
    menu.style.left = `${Math.max(8, Math.min(target.x, window.innerWidth - width - 8))}px`
    menu.style.top = `${Math.max(8, Math.min(target.y, window.innerHeight - height - 8))}px`
    menu.querySelector('button')?.focus({ preventScroll: true })
  }, [target])
  useEffect(() => {
    if (notice === null) return
    const timer = window.setTimeout(() => setNotice(null), 2200)
    return () => window.clearTimeout(timer)
  }, [notice])

  function bindings(...choices: CopyItem[]) {
    const open = (event: KeyboardEvent<HTMLElement> | MouseEvent<HTMLElement>, anchor: HTMLElement): void => {
      const items = choices.filter(item => item.value.length > 0)
      if (!visible || items.length === 0) return
      event.preventDefault()
      event.stopPropagation()
      const box = anchor.getBoundingClientRect()
      const pointer = 'clientX' in event && (event.clientX !== 0 || event.clientY !== 0)
      setNotice(null)
      setTarget({ items, anchor, x: pointer ? event.clientX : box.left, y: pointer ? event.clientY : box.bottom })
    }
    return {
      onContextMenu: (event: MouseEvent<HTMLElement>): void => {
        open(event, event.currentTarget.closest('button') ?? event.currentTarget)
      },
      onKeyDown: (event: KeyboardEvent<HTMLElement>): void => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) open(event, event.currentTarget)
      },
    }
  }

  const dismiss = (): void => {
    if (target?.anchor.isConnected) target.anchor.focus({ preventScroll: true })
    setTarget(null)
  }
  const copy = async (value: string): Promise<void> => {
    dismiss()
    try {
      await navigator.clipboard.writeText(value)
      setNotice('filePathCopied')
    } catch { setNotice('fileCopyFailed') }
  }
  const keyboard = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') event.preventDefault()
      event.stopPropagation()
      dismiss()
      return
    }
    const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End']
    if (!keys.includes(event.key)) return
    event.preventDefault()
    const buttons = Array.from(event.currentTarget.querySelectorAll('button'))
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
    buttons[next]?.focus()
  }

  const content = <>
    {target === null ? null : <div ref={menuRef} role="menu" aria-label={t('nameCopyActions')}
      className={`${css.fileMenu} ${sessionHeader ? css.sessionCopyMenu : ''}`}
      onContextMenu={event => event.preventDefault()} onMouseDown={event => event.stopPropagation()} onKeyDown={keyboard}>
      {target.items.map(item => <button key={item.label} type="button" role="menuitem" onClick={() => { void copy(item.value) }}>
        <ActionGlyph icon="copy" /><span>{t(item.label)}</span>
      </button>)}
    </div>}
    {notice === null ? null : <div className={`${css.fileActionNotice} ${sessionHeader ? css.sessionCopyMenu : ''}`} role="status">{t(notice)}</div>}
  </>
  const menu = !visible || (target === null && notice === null) ? null : sessionHeader ? createPortal(content, document.body) : content
  return { bindings, menu }
}
