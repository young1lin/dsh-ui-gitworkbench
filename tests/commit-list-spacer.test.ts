/**
 * The spacers that stand in for a windowed pane's off-screen rows must not be
 * shrunk by the layout they live in.
 *
 * `.commits` is a column flex container with a DEFINITE height (`flex: 1;
 * min-height: 0` from the pane), so the flex algorithm runs its shrink phase
 * against that height. A bare `<div style={{ height }}>` is `flex: 0 1 auto`
 * with `min-height: auto`, and the automatic minimum of an empty box is 0 —
 * so with a list taller than the pane, the shrink phase collapsed both spacers
 * to nothing. The scrollbar then described the rendered window (a constant
 * ~100 rows) instead of the whole loaded list: past WINDOW_WHOLE_BELOW the
 * thumb jumped to four times its length, the browser clamped the offset, and
 * scroll anchoring — seeing every row move when the window shifted — fought
 * the list's own scroll listener at ~30Hz.
 *
 * The diff pane never had this because `.diffSpacer` says `flex: none`. What
 * is guarded is therefore the ROUTE, for every pane: a spacer styled from
 * `win.padTop` / `win.padBottom` carries a class whose rule says
 * `flex: none`. Plus the hardening on the scroller itself: a windowed list
 * owns its scroll offset, so anchoring is switched off where it could only
 * argue with the window.
 *
 * Sources are read as TEXT (the components pull CSS Modules and React, neither
 * of which loads in a node test environment), with comments stripped first —
 * a guard in this repo has twice been satisfied by the prose explaining the
 * code rather than the code.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { panelCssSource } from './helpers/panel-css.ts'

/** Comments stripped before anything is matched. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

const css = code(panelCssSource())
const CLIENT_DIR = fileURLToPath(new URL('../src/client/', import.meta.url))
const components = readdirSync(CLIENT_DIR)
  .filter(file => file.endsWith('.tsx'))
  .map(file => ({ file, text: code(readFileSync(CLIENT_DIR + file, 'utf8')) }))

/**
 * An opening tag whose style object is a window spacer's height.
 *
 * The style object is scanned up to its own closing braces and no further: an
 * unbounded scan from the first `style={{` ran on through hundreds of lines
 * to the next `win.padTop`, and the "tag" it reported carried every class in
 * between — one of which happened to say `flex: none`, and the guard passed
 * on a spacer that had none.
 */
const SPACER_TAG = /<[A-Za-z][\w.]*\b[^<>]*?\bstyle=\{\{(?:(?!\}\})[\s\S])*?\bwin\.(?:padTop|padBottom)\b(?:(?!\}\})[\s\S])*?\}\}[^<>]*?>/g

/** The declarations of the rule for one class, or null when there is none. */
function ruleOf(name: string): string | null {
  const rule = new RegExp('\\.' + name + '\\s*\\{([^}]*)\\}').exec(css)
  return rule === null ? null : rule[1]!
}

const spacers = components.flatMap(({ file, text }) =>
  [...text.matchAll(SPACER_TAG)].map(match => ({ file, tag: match[0] })))

describe('windowed pane spacers', () => {
  it('are found where the panes render them, and nowhere else', () => {
    // A regex that matched nothing — or matched a span instead of a tag —
    // would pass everything below vacuously. A new windowed pane adds itself
    // here on purpose.
    const counts: Record<string, number> = {}
    for (const spacer of spacers) counts[spacer.file] = (counts[spacer.file] ?? 0) + 1
    expect(counts).toEqual({ 'CommitHistory.tsx': 2, 'DiffViews.tsx': 2, 'FileBrowser.tsx': 2, 'SubmoduleTree.tsx': 2, 'WorkbenchControls.tsx': 2 })
    for (const spacer of spacers) expect(spacer.tag.length, spacer.tag).toBeLessThan(200)
  })

  it.each(spacers.map(spacer => [spacer.file, spacer] as const))('%s: keep their height through the flex shrink phase', (_file, spacer) => {
    const classes = [...spacer.tag.matchAll(/className=\{css\.(\w+)\}/g)].map(match => match[1]!)
    expect(classes.length, `spacer carries no CSS Module class: ${spacer.tag}\n(a bare <div style={{ height }}> in a definite-height flex column collapses to 0)`).toBeGreaterThan(0)
    const keepsHeight = classes.some(name => /flex:\s*none\s*(;|$)/.test(ruleOf(name) ?? ''))
    expect(keepsHeight, `none of ${classes.join(', ')} declares flex: none: ${spacer.tag}`).toBe(true)
  })
})

describe('the commit list scroller', () => {
  it('owns its scroll offset: scroll anchoring is off', () => {
    const rule = ruleOf('commits')
    expect(rule, '.commits rule not found').not.toBeNull()
    expect(rule).toMatch(/overflow-anchor:\s*none\s*(;|$)/)
  })
})
