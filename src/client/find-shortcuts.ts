/** Shared by CodeMirror's search panel and the windowed diff find bar. */
export const FIND_SHORTCUTS = [
  { option: 'caseSensitive', shortcut: 'Alt+C', field: 'case' },
  { option: 'wholeWord', shortcut: 'Alt+V', field: 'word' },
] as const

export type FindOption = typeof FIND_SHORTCUTS[number]['option']

export function findOptionShortcut(event: KeyboardEvent): FindOption | undefined {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing ||
      event.defaultPrevented || event.getModifierState('AltGraph')) return
  // Option can change event.key into a symbol on macOS.
  const key = event.code.startsWith('Key') ? event.code.slice(3) : event.key.toUpperCase()
  return FIND_SHORTCUTS.find(binding => binding.shortcut === 'Alt+' + key)?.option
}
