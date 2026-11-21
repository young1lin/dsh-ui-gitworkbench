export type LineEnding = 'LF' | 'CRLF' | 'CR' | 'mixed'
export type EditableLineEnding = 'LF' | 'CRLF'

export function editorText(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

/** Inspect the physical separators. An unterminated last line adds no separator. */
export function lineEndingOf(text: string): LineEnding | null {
  if (!text.includes('\r')) return text.includes('\n') ? 'LF' : null
  let ending: LineEnding | null = null
  for (const match of text.matchAll(/\r\n|\r|\n/g)) {
    const next = match[0] === '\r\n' ? 'CRLF' : match[0] === '\r' ? 'CR' : 'LF'
    if (ending !== null && ending !== next) return 'mixed'
    ending = next
  }
  return ending
}

export function withLineEnding(buffer: string, ending: EditableLineEnding): string {
  return ending === 'CRLF' ? buffer.replace(/\r?\n/g, '\r\n') : buffer
}

/** A compact notice for unified diffs, where only changed lines are available. */
export function changedLineEndings(rows: readonly { kind: string; text: string; noNewline?: true }[]): {
  old: EditableLineEnding; next: EditableLineEnding
} | null {
  let old: EditableLineEnding | undefined
  let next: EditableLineEnding | undefined
  for (const row of rows) {
    if (row.noNewline || row.kind !== 'del' && row.kind !== 'add') continue
    const ending = row.text.endsWith('\r') ? 'CRLF' : 'LF'
    if (row.kind === 'del') {
      if (old !== undefined && old !== ending) return null
      old = ending
    } else {
      if (next !== undefined && next !== ending) return null
      next = ending
    }
  }
  return old !== undefined && next !== undefined && old !== next ? { old, next } : null
}
