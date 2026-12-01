/**
 * The workbench names itself with the branch glyph on every shell surface.
 *
 * The guide page draws a cube placeholder for any entry whose `guide` record
 * supplies no `icon` (`SidebarRightGuideEntry.icon`), and the context menu
 * takes whatever element the `contextMenu.icon` seat renders. `index.ts` is
 * the client module vitest cannot load, so this reads it as TEXT — comments
 * stripped first, in the shape of `host-rooted-paths.test.ts` — and asserts
 * that both registrations name `GitBranchIcon`; each assertion carries its
 * own mutation check so a regex that stops matching fails instead of passing
 * over nothing.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const source = readFileSync(fileURLToPath(new URL('../src/client/index.ts', import.meta.url)), 'utf8')
const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

/** The component the guide entry names as its icon, or null when it names none or the entry is gone. */
function guideIcon(text: string): string | null {
  const entry = /guide: \[\{[^}]*\}\]/.exec(text)
  if (entry === null) return null
  return /icon: (\w+)/.exec(entry[0])?.[1] ?? null
}

/** The component the context-menu seat renders, or null when the seat is gone. */
function menuIcon(text: string): string | null {
  return /name: 'contextMenu\.icon', key: 'git-workbench',?\s*\}, \(\) => createElement\((\w+)/.exec(text)?.[1] ?? null
}

describe('the workbench names itself with the branch glyph', () => {
  it('the guide entry carries GitBranchIcon', () => {
    expect(guideIcon(code)).toBe('GitBranchIcon')
    // Mutation: the icon dropped must read as no icon at all.
    expect(guideIcon(code.replace('icon: GitBranchIcon', ''))).toBe(null)
  })

  it('the context-menu seat draws GitBranchIcon', () => {
    expect(menuIcon(code)).toBe('GitBranchIcon')
    // Mutation: the seat back on a toolbar glyph must read as that glyph.
    expect(menuIcon(code.replace('createElement(GitBranchIcon,', 'createElement(ActionGlyph,'))).toBe('ActionGlyph')
  })

  it('the glyph is a currentColor square that honours the size the host sends', () => {
    const glyph = readFileSync(fileURLToPath(new URL('../src/client/GitBranchIcon.tsx', import.meta.url)), 'utf8')
    expect(glyph).toContain('viewBox="0 0 16 16"')
    expect(glyph).toContain('fill="currentColor"')
    expect(glyph).toMatch(/<svg width=\{size} height=\{size}/)
  })
})
