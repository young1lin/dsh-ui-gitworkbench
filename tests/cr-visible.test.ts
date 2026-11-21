import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { renderSideCode, renderUnifiedCode } from '../src/client/diff-cells.tsx'
import { parseRows } from '../src/client/diff-model.ts'
import { changedLineEndings } from '../src/client/line-endings.ts'

describe('line endings in painted diffs', () => {
  it('hides CRLF terminators in both plain and highlighted split rows', () => {
    const cell = { text: 'value\r', line: 1 }
    expect(renderToStaticMarkup(renderSideCode(cell, undefined))).toBe('value')
    const tokens = [{ text: 'val', color: '#fff' }, { text: 'ue\r' }]
    expect(renderToStaticMarkup(renderSideCode(cell, tokens, [[1, 3]]))).not.toMatch(/[\r\u240d]/)
  })

  it('shows only an embedded CR mark and leaves the source bytes intact', () => {
    const [row] = parseRows('@@ -0,0 +1 @@\n+a\rb\r\n').slice(1)
    const html = renderToStaticMarkup(renderUnifiedCode(row!, [], [], null))
    expect(html.match(/\u240d/g)).toHaveLength(1)
    expect(row!.text).toBe('a\rb\r')
    expect(html).toContain('aria-hidden="true"')
  })

  it('identifies a conversion once and excludes lines without a terminator', () => {
    const patch = '@@ -1,2 +1,2 @@\n-old\n-previous tail\n\\ No newline at end of file\n+new\r\n+current tail\n\\ No newline at end of file\n'
    expect(changedLineEndings(parseRows(patch))).toEqual({ old: 'LF', next: 'CRLF' })
    expect(changedLineEndings(parseRows('@@ -1 +1 @@\n-a\r\n+b\r\n'))).toBeNull()
    expect(changedLineEndings(parseRows('@@ -1 +1 @@\n-a\r\n+b\n\\ No newline at end of file\n'))).toBeNull()
  })
})
