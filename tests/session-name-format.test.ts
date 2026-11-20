import { describe, expect, it } from 'vitest'
import { DEFAULT_SESSION_NAME_PATTERN, formatSessionName, SESSION_NAME_PRESETS, sessionNameCounts } from '../src/client/session-name-format.ts'

const format = (name: string, expression: string = DEFAULT_SESSION_NAME_PATTERN): string =>
  formatSessionName(name, sessionNameCounts(expression)!)

describe('session header names', () => {
  it('keeps short names and the threshold intact', () => {
    expect(format('main')).toBe('main')
    const limit = 'abcdefghijklmnopqrstuvwx'
    expect(format(limit)).toBe(limit)
    expect(format(`${limit}y`)).toBe('abcdefghijkl…opqrstuvwxy')
  })

  it('keeps either end or two custom counts', () => {
    const name = 'abcdefghijklmnopqrstuvwxyz'
    expect(format(name, SESSION_NAME_PRESETS.keepStart)).toBe('abcdefghijklmnopqrstuvw…')
    expect(format(name, SESSION_NAME_PRESETS.keepEnd)).toBe('…defghijklmnopqrstuvwxyz')
    expect(format('分支🚀-功能-修复🧪', '^(.{3}).{2,}(.{2})$')).toBe('分支🚀…复🧪')
  })

  it('only accepts the supported regular-expression shape', () => {
    for (const pattern of ['(a+)+$', '^(.{0}).{2,}(.{0})$', '^(.{12}).*(.{11})$', `${DEFAULT_SESSION_NAME_PATTERN}\n`]) {
      expect(sessionNameCounts(pattern)).toBeNull()
    }
  })
})
