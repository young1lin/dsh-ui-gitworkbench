export const SESSION_NAME_PRESETS = {
  keepBoth: '^(.{12}).{2,}(.{11})$',
  keepStart: '^(.{23}).{2,}(.{0})$',
  keepEnd: '^(.{0}).{2,}(.{23})$',
} as const

export const DEFAULT_SESSION_NAME_PATTERN = SESSION_NAME_PRESETS.keepBoth

// Accept the two fixed-width captures and the omitted run. The setting can
// change the counts without putting arbitrary regexp evaluation in the header.
const countsPattern = /^\^\(\.\{(0|[1-9]\d{0,2})\}\)\.\{2,\}\(\.\{(0|[1-9]\d{0,2})\}\)\$$/u

export function sessionNameCounts(pattern: string): { head: number; tail: number } | null {
  const match = countsPattern.exec(pattern)
  if (match === null || match[0] !== pattern) return null
  const head = Number(match[1])
  const tail = Number(match[2])
  return head + tail > 0 ? { head, tail } : null
}

export function formatSessionName(name: string, counts: { head: number; tail: number }): string {
  const { head, tail } = counts
  if (name.length <= head + tail + 1) return name
  const characters = Array.from(name)
  if (characters.length <= head + tail + 1) return name
  return `${characters.slice(0, head).join('')}…${characters.slice(characters.length - tail).join('')}`
}
