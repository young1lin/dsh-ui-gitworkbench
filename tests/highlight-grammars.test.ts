import { beforeAll, describe, expect, it } from 'vitest'
import go from '@shikijs/langs/go'
import perl from '@shikijs/langs/perl'
import {
  highlightRange, highlightWindow, patchGoGrammar, patchPerlGrammar, shikiLangOf, shikiThemeOf, subscribeGrammarLoaded, warmHighlighter,
} from '../src/client/highlight.ts'
import type { HighlightRun } from '../src/client/highlight.ts'

const THEME = shikiThemeOf('github-dark')

// The patches locate their rule by literal in the grammar this bundle inlines.
// These tests run against that installed grammar, so an @shikijs/langs upgrade
// that moves the rule fails here rather than as a silent plain-text Go.
describe('patchGoGrammar', () => {
  const before = go.find(grammar => grammar.name === 'go')!

  it('replaces the one struct-field rule and touches nothing else', () => {
    const patched = patchGoGrammar(go)
    const after = patched.find(grammar => grammar.name === 'go')!
    expect(patched).toHaveLength(go.length)
    const rulesBefore = before.repository.struct_variables_types_fields!.patterns!
    const rulesAfter = after.repository.struct_variables_types_fields!.patterns!
    expect(rulesAfter).toHaveLength(rulesBefore.length)
    const changedAt = rulesBefore.findIndex((rule, i) => rule !== rulesAfter[i])
    expect(changedAt).toBeGreaterThanOrEqual(0)
    expect(rulesBefore.filter((rule, i) => rule !== rulesAfter[i])).toHaveLength(1)
    expect(String(rulesBefore[changedAt]!.match)).toContain('[^"/`\\s]+;?')
    expect(String(rulesAfter[changedAt]!.match)).not.toContain('[^"/`\\s]+;?')
    // Every other repository entry is the same object, not a copy.
    for (const key of Object.keys(before.repository)) {
      if (key !== 'struct_variables_types_fields') expect(after.repository[key]).toBe(before.repository[key])
    }
  })

  it('leaves the input untouched', () => {
    patchGoGrammar(go)
    expect(before.repository.struct_variables_types_fields!.patterns!.some(
      rule => typeof rule.match === 'string' && rule.match.includes('[^"/`\\s]+;?'))).toBe(true)
  })

  it('throws when the rule is not there exactly once', () => {
    expect(() => patchGoGrammar([])).toThrow(/exactly one Go struct-field rule/)
    const twice = go.map(grammar => grammar.name === 'go'
      ? { ...grammar, repository: { ...grammar.repository, struct_variables_types_fields: { patterns: [
        ...grammar.repository.struct_variables_types_fields!.patterns!,
        ...grammar.repository.struct_variables_types_fields!.patterns!,
      ] } } }
      : grammar)
    expect(() => patchGoGrammar(twice as typeof go)).toThrow(/found 2/)
  })
})

describe('patchPerlGrammar', () => {
  const before = perl.find(grammar => grammar.name === 'perl')!
  const VENDORED_BEGIN = '(?<=[\\&({|~]|if|unless|^)\\s*((/))'

  it('widens the bare match-operator begin and touches nothing else', () => {
    const patched = patchPerlGrammar(perl)
    const after = patched.find(grammar => grammar.name === 'perl')!
    expect(patched).toHaveLength(perl.length)
    expect(after.patterns).toHaveLength(before.patterns!.length)
    const changedAt = before.patterns!.findIndex((rule, i) => rule !== after.patterns![i])
    expect(changedAt).toBeGreaterThanOrEqual(0)
    expect(before.patterns!.filter((rule, i) => rule !== after.patterns![i])).toHaveLength(1)
    expect(String(before.patterns![changedAt]!.begin)).toBe(VENDORED_BEGIN)
    const begin = String(after.patterns![changedAt]!.begin)
    // Line start stays an alternative of its own, then the new separators and
    // the list operators follow.
    expect(begin).toContain('|=>|^|')
    expect(begin).toContain('[^\\w$@%&>:-]split|^split')
    expect(begin).toContain('[^\\w$@%&>:-]return|^return')
    expect(begin).not.toContain('\\\\w')
  })

  it('throws when the begin is not there exactly once', () => {
    expect(() => patchPerlGrammar([])).toThrow(/exactly one Perl match rule/)
  })
})

describe('shikiLangOf', () => {
  it('gives PowerShell and batch files their own grammars', () => {
    expect(shikiLangOf('deploy.ps1')).toBe('powershell')
    expect(shikiLangOf('build.bat')).toBe('bat')
    expect(shikiLangOf('BUILD.CMD')).toBe('bat')
  })

  it('resolves the build, infrastructure and web files the Harness highlighter covers', () => {
    expect(shikiLangOf('build.gradle')).toBe('groovy')
    expect(shikiLangOf('Jenkinsfile')).toBe('groovy')
    expect(shikiLangOf('main.tf')).toBe('hcl')
    expect(shikiLangOf('Makefile')).toBe('make')
    expect(shikiLangOf('CMakeLists.cmake')).toBe('cmake')
    expect(shikiLangOf('api.proto')).toBe('proto')
    expect(shikiLangOf('flake.nix')).toBe('nix')
    expect(shikiLangOf('App.vue')).toBe('vue')
    expect(shikiLangOf('App.svelte')).toBe('svelte')
    expect(shikiLangOf('theme.scss')).toBe('scss')
    expect(shikiLangOf('theme.less')).toBe('css')
    expect(shikiLangOf('schema.graphql')).toBe('graphql')
    expect(shikiLangOf('.env')).toBe('dotenv')
    expect(shikiLangOf('data.csv')).toBe('csv')
    expect(shikiLangOf('script.pl')).toBe('perl')
    expect(shikiLangOf('main.kt')).toBe('kotlin')
    expect(shikiLangOf('Gemfile')).toBeUndefined()
    expect(shikiLangOf('Program.cs')).toBeUndefined()
  })
})

describe('lazy grammars through the engine', () => {
  // The engine is a wasm module that loads asynchronously; until it has, every
  // tokenizer answers plain text. The drawer warms it as it opens — here the
  // suite does.
  beforeAll(() => warmHighlighter())

  /** Ask once to start the lazy import, wait for its load notice, ask again. */
  async function loaded(lang: string, lines: string[]): Promise<(HighlightRun[] | undefined)[] | undefined> {
    const first = highlightWindow(lines, lang, THEME, 0, lines.length)
    if (first !== undefined) return first
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(new Error(`grammar "${lang}" did not load`)) }, 10_000)
      const off = subscribeGrammarLoaded(() => { clearTimeout(timer); off(); resolve() })
    })
    return highlightWindow(lines, lang, THEME, 0, lines.length)
  }

  const text = (runs: HighlightRun[] | undefined): string => (runs ?? []).map(run => run.text).join('')

  it('repaints a Swagger string after only the annotation argument changes in the same Java file', async () => {
    const theme = shikiThemeOf('dsh-dark')
    const lines = ['class Sale {', '  /** @deprecated Use the new endpoint. */', '  @Deprecated',
      '  @ApiOperation(LEGACY_NAME)', '  void upload() {}', '}']
    await loaded('java', lines)
    const key = 'buffer:repo:SaleConfigController.java'
    const paint = (doc: string[]) => highlightRange(key, doc, 'java', theme, 3, 4)![3]!
    expect(text(paint(lines))).toBe(lines[3])
    for (const value of ['"阿里OSS token获取"', '"Aliyun OSS upload token (deprecated, use /v2/sale/config/upload/token)"']) {
      const next = lines.slice()
      next[3] = '  @ApiOperation(' + value + ')'
      const runs = paint(next)
      expect(text(runs)).toBe(next[3])
      expect(runs.filter(run => run.color === 'var(--gs-shiki-token-string-expression)').map(run => run.text).join('')).toBe(value)
      expect(runs.find(run => run.text === 'ApiOperation')?.color).toBe('var(--gs-shiki-token-keyword)')
    }
  })

  it('tokenizes Go with the patched struct-field rule', async () => {
    const lines = ['type ConsoleForwardMessage struct {', '	ID int64 `gorm:"primarykey;index:idx_pcfm_recipient_history,sort:desc,priority:2;index:id"`', '}']
    const runs = await loaded('go', lines)
    expect(runs).toBeDefined()
    expect(lines.map((_, i) => text(runs![i]))).toEqual(lines)
    expect(runs![0]!.some(run => run.color !== undefined)).toBe(true)
  })

  it('tokenizes Perl with the widened match-operator rule', async () => {
    const lines = ['my @parts = split /^---\\s*$/m, $text;', 'my $half = $split / 2;']
    const runs = await loaded('perl', lines)
    expect(runs).toBeDefined()
    expect(lines.map((_, i) => text(runs![i]))).toEqual(lines)
    // The second line is code on both sides of the division: it must not be
    // inside the string the first line's pattern opens.
    const stringRuns = runs![1]!.filter(run => run.color === runs![0]!.find(run => run.text.startsWith('/^---'))?.color)
    expect(stringRuns.map(run => run.text).join('')).not.toContain('$half')
  })

  it('loads a grammar that embeds grammars already loaded elsewhere', async () => {
    expect((await loaded('css', ['a { color: red }']))?.[0]).toBeDefined()
    expect((await loaded('perl', ['my $x = 1;']))?.[0]).toBeDefined()
  })
})
