/**
 * Diff highlighter: Shiki core on the Oniguruma engine (the WASM build, inlined
 * in the bundle) and a real TextMate theme per drawer palette. The
 * css-variables theme only has ~8 token slots, so identifiers, types and
 * punctuation all collapsed to the body colour — which is why a homemade
 * four-kind pass looked the same as "only keywords are coloured". Bundled
 * themes emit a hex per scope.
 *
 * Oniguruma rather than Shiki's JavaScript regex engine because the engine IS
 * the per-line cost, and the JavaScript one emulates Oniguruma's syntax on top
 * of native RegExp — a translation the heavy grammars pay for on every line.
 * Cold, in Node, same grammars, real files: the first 37 lines of C++ cost
 * 900ms there and 172ms here; an 80-line window of this plugin's TSX, 175ms
 * and 30ms; re-lexing those 80 lines one at a time, 75ms and 12ms. The drawer
 * feels that first number as the freeze after a click, and the others as
 * every scroll and every window that follows.
 *
 * The price is that the engine loads asynchronously (the wasm instantiates
 * off-thread), so the highlighter does not exist for the first few tens of
 * milliseconds after it is asked for. Every tokenizer here answers "no
 * grammar" until then — plain text, the same answer a lazy grammar gives
 * before it lands — and the panes repaint on the same subscription when it
 * arrives. The drawer warms it as it opens ({@link warmHighlighter}), which
 * is well ahead of the first click on a file.
 *
 * Boot grammars: TypeScript, shell, JSON. Everything else the drawer opens
 * loads lazily — in EXECUTION only. The bundle is one file
 * (`inlineDynamicImports` in tsdown.config.ts), so every grammar in the lazy
 * table ships to every browser whether or not it is ever opened. The table is
 * a budget, not a catalogue: it follows the Harness highlighter's list
 * (packages/client/ui-primitives/src/client/markdown/highlight.ts) minus its
 * heaviest entries, each left out by measured kilobytes.
 */
import { createCssVariablesTheme, createHighlighterCoreSync } from 'shiki/core'
import { createOnigurumaEngine } from 'shiki/engine/oniguruma'
import langTs from '@shikijs/langs/typescript'
import langBash from '@shikijs/langs/shellscript'
import langJson from '@shikijs/langs/json'
import githubDark from 'shiki/themes/github-dark-default.mjs'
import githubLight from 'shiki/themes/github-light-default.mjs'
import darkPlus from 'shiki/themes/dark-plus.mjs'
import lightPlus from 'shiki/themes/light-plus.mjs'
import oneDarkPro from 'shiki/themes/one-dark-pro.mjs'
import oneLight from 'shiki/themes/one-light.mjs'
import solarizedDark from 'shiki/themes/solarized-dark.mjs'
import solarizedLight from 'shiki/themes/solarized-light.mjs'
import nord from 'shiki/themes/nord.mjs'
import synthwave84 from 'shiki/themes/synthwave-84.mjs'
import { ChunkedTokens, LineTokens, docKey, type ChunkTokenizer } from './token-cache.ts'
import type { HighlighterCore } from 'shiki/core'
import type { Row } from './diff-model.ts'

type LangModule = { default: typeof langTs }

const LANGS = [langTs, langBash, langJson]

/**
 * Replace the Go grammar's repeated one-line struct-field rule with the rule
 * worlpaker/go-syntax merged in 4a9b120a52c (https://github.com/worlpaker/go-syntax/pull/25):
 * the repeated rule backtracks exponentially on lines such as a brace-bearing
 * comment after `struct {`, and a drawer that tokenizes on every scroll
 * cannot afford a line that hangs. Ported from the Harness highlighter. The
 * replacement rule is located as the only rule in
 * `struct_variables_types_fields` containing the field-token literal below,
 * taken from `@shikijs/langs` 4.3.1 — the version this bundle inlines.
 * `tests/highlight-grammars.test.ts` pins the shape against the installed
 * grammar, so an upgrade that ships the fix upstream fails there first.
 * @param grammars - the `@shikijs/langs/go` default export, left unmodified.
 * @returns copies of `grammars` with that rule's match replaced in the `go` grammar.
 * @throws When the module has no `go` grammar, the grammar lacks
 * `struct_variables_types_fields`, or that entry has no or several such rules.
 * The lazy load then rejects; `ready` logs it and Go renders as plain text,
 * which is the safe answer for a rule whose failure mode is a hang.
 */
export function patchGoGrammar(grammars: LangModule['default']): LangModule['default'] {
  const go = grammars.find(grammar => grammar.name === 'go')
  const fields = go?.repository.struct_variables_types_fields
  const patterns = fields?.patterns ?? []
  const rules = patterns.filter(rule => typeof rule.match === 'string' && rule.match.includes('[^"/`\\s]+;?'))
  if (go === undefined || fields === undefined || rules.length !== 1) {
    throw new Error(`[gitworkbench] expected exactly one Go struct-field rule to patch for worlpaker/go-syntax#25, found ${
      rules.length}; update or delete the patch`)
  }
  const repository = { ...go.repository }
  repository.struct_variables_types_fields = {
    ...fields,
    patterns: patterns.map(rule => rule === rules[0]
      ? { ...rule, match: '(?:(?<=\\{)([^/\\`"]*[^\\s/\\`"])\\s*(?=\\}))' }
      : rule),
  }
  return grammars.map(grammar => grammar === go ? { ...go, repository } : grammar)
}

/** The Perl grammar's bare `/…/` rule begins a match only after these characters or at line start. */
const PERL_FIND_BEGIN = '(?<=[\\&({|~]|if|unless|^)\\s*((/))'

/**
 * Words after which a Perl `/` starts a match rather than a division. A word
 * counts only when no identifier character, sigil, `>`, `:` or `-` precedes it,
 * so `$split / 2` and `$obj->return / 2` stay divisions. Each word is a
 * separate fixed-length lookbehind alternative because the JavaScript engine's
 * Oniguruma translator rejects nested lookbehinds.
 */
const PERL_FIND_WORDS = ['if', 'unless', 'split', 'grep', 'and', 'or', 'not', 'return', 'while', 'until']

/**
 * Widen the vendored Perl grammar's bare `/…/` match rule, which begins only
 * after `&`, `(`, `{`, `|`, `~`, `if`, `unless` or at line start. Elsewhere,
 * such as `split /^---\\s*$/m, $text`, the pattern body tokenizes as code: its
 * `m,` opens an `m` match delimited by commas that runs to the end of the
 * source, colouring every line after it as a string. The patched rule also
 * begins after `,`, `!`, `=` and `=>`, and after the list operators `split`
 * and `grep`, the low-precedence operators `and`, `or` and `not`, and
 * `return`, `while`, `until`, `if` and `unless` when no identifier character,
 * sigil, `>`, `:` or `-` precedes the word. The upstream textmate/perl.tmbundle
 * grammar has the same rule. Ported from the Harness highlighter; shape pinned
 * the same way as {@link patchGoGrammar}.
 * @param grammars - the `@shikijs/langs/perl` default export, left unmodified.
 * @returns copies of `grammars` with that rule's begin replaced in the `perl` grammar.
 * @throws When the module has no `perl` grammar or that grammar has no or
 * several top-level rules with the vendored begin pattern.
 */
export function patchPerlGrammar(grammars: LangModule['default']): LangModule['default'] {
  const perl = grammars.find(grammar => grammar.name === 'perl')
  const rules = perl?.patterns.filter(rule => rule.begin === PERL_FIND_BEGIN) ?? []
  if (perl === undefined || rules.length !== 1) {
    throw new Error(`[gitworkbench] expected exactly one Perl match rule to patch, found ${rules.length}; update or delete the patch`)
  }
  const words = PERL_FIND_WORDS.flatMap(word => [`[^\\w$@%&>:-]${word}`, `^${word}`]).join('|')
  const begin = `(?<=[\\&({|~,!=]|=>|^|${words})\\s*((/))`
  const patterns = perl.patterns.map(rule => rule === rules[0] ? { ...rule, begin } : rule)
  return grammars.map(grammar => grammar === perl ? { ...perl, patterns } : grammar)
}

// Resolve both Harness schemes in CSS so a theme flip can reuse tokenized lines.
const dshTheme = createCssVariablesTheme({
  name: 'deepseek-harness',
  variablePrefix: '--gs-shiki-',
  fontStyle: true,
})

const THEMES = [
  dshTheme, githubDark, githubLight, darkPlus, lightPlus,
  oneDarkPro, oneLight, solarizedDark, solarizedLight,
  nord, synthwave84,
]

const LAZY_GRAMMARS = new Map<string, () => Promise<LangModule>>([
  ['python', () => import('@shikijs/langs/python')],
  ['css', () => import('@shikijs/langs/css')],
  ['markdown', () => import('@shikijs/langs/markdown')],
  ['html', () => import('@shikijs/langs/html')],
  ['yaml', () => import('@shikijs/langs/yaml')],
  ['toml', () => import('@shikijs/langs/toml')],
  ['rust', () => import('@shikijs/langs/rust')],
  ['go', async () => ({ default: patchGoGrammar((await import('@shikijs/langs/go')).default) })],
  ['java', () => import('@shikijs/langs/java')],
  ['c', () => import('@shikijs/langs/c')],
  ['cpp', () => import('@shikijs/langs/cpp')],
  // sql/xml were the loud gap: schema dumps and pom/config diffs rendered as
  // plain text. ini and diff ride along — small grammars, common in repos.
  ['sql', () => import('@shikijs/langs/sql')],
  ['xml', () => import('@shikijs/langs/xml')],
  ['ini', () => import('@shikijs/langs/ini')],
  ['diff', () => import('@shikijs/langs/diff')],
  // The Harness highlighter's remaining languages, minus its heaviest entries
  // — csharp (98 KB), swift (92), php (118), less (105), latex (78), asciidoc
  // and mdx (143 each) — and a tail of niche ones (fish, rst, bibtex, julia,
  // scala, erlang, elixir, haskell, fsharp, verilog, system-verilog). Raw
  // module sizes in node_modules/@shikijs/langs/dist; every entry lands in
  // client.js (inlineDynamicImports), so additions stay deliberate, not
  // encyclopedic. graphql, ruby and http embed the jsx and tsx grammars
  // (364 KB raw, 33 KB gzipped): the price of those three. ps1 is
  // PowerShell's, not bash's: the bash grammar colours its verbs, parameters
  // and `$` variables as plain words.
  ['powershell', () => import('@shikijs/langs/powershell')],
  ['bat', () => import('@shikijs/langs/bat')],
  // Build and infrastructure files that turn up in diffs: Gradle and
  // Jenkins, Terraform, Make, CMake, protobuf, Nix.
  ['groovy', () => import('@shikijs/langs/groovy')],
  ['hcl', () => import('@shikijs/langs/hcl')],
  ['make', () => import('@shikijs/langs/make')],
  ['cmake', () => import('@shikijs/langs/cmake')],
  ['proto', () => import('@shikijs/langs/proto')],
  ['nix', () => import('@shikijs/langs/nix')],
  // Single-file components and real Sass; less stays on the css grammar.
  ['vue', () => import('@shikijs/langs/vue')],
  ['svelte', () => import('@shikijs/langs/svelte')],
  ['scss', () => import('@shikijs/langs/scss')],
  ['graphql', () => import('@shikijs/langs/graphql')],
  // Smaller application languages.
  ['ruby', () => import('@shikijs/langs/ruby')],
  ['kotlin', () => import('@shikijs/langs/kotlin')],
  ['dart', () => import('@shikijs/langs/dart')],
  ['lua', () => import('@shikijs/langs/lua')],
  ['r', () => import('@shikijs/langs/r')],
  ['clojure', () => import('@shikijs/langs/clojure')],
  ['vb', () => import('@shikijs/langs/vb')],
  ['perl', async () => ({ default: patchPerlGrammar((await import('@shikijs/langs/perl')).default) })],
  // Data and log files, nearly free.
  ['csv', () => import('@shikijs/langs/csv')],
  ['log', () => import('@shikijs/langs/log')],
  ['http', () => import('@shikijs/langs/http')],
  ['dotenv', () => import('@shikijs/langs/dotenv')],
])

const LANG_ALIASES = new Map<string, string>([
  ['typescript', 'typescript'], ['ts', 'typescript'], ['tsx', 'typescript'],
  ['javascript', 'typescript'], ['js', 'typescript'], ['jsx', 'typescript'],
  ['mjs', 'typescript'], ['cjs', 'typescript'],
  ['shellscript', 'shellscript'], ['bash', 'shellscript'], ['sh', 'shellscript'],
  ['shell', 'shellscript'], ['zsh', 'shellscript'],
  ['powershell', 'powershell'], ['ps1', 'powershell'], ['psm1', 'powershell'],
  ['psd1', 'powershell'], ['ps', 'powershell'],
  ['bat', 'bat'], ['cmd', 'bat'], ['batch', 'bat'],
  ['json', 'json'], ['jsonc', 'json'],
  ['py', 'python'], ['python', 'python'],
  ['css', 'css'], ['less', 'css'], ['scss', 'scss'],
  ['md', 'markdown'], ['markdown', 'markdown'],
  ['html', 'html'], ['htm', 'html'],
  ['yaml', 'yaml'], ['yml', 'yaml'],
  ['toml', 'toml'],
  ['rs', 'rust'], ['rust', 'rust'],
  ['go', 'go'],
  ['java', 'java'],
  ['c', 'c'],
  ['cpp', 'cpp'], ['h', 'c'], ['hpp', 'cpp'],
  ['sql', 'sql'],
  ['xml', 'xml'], ['xsl', 'xml'], ['xsd', 'xml'], ['svg', 'xml'],
  ['ini', 'ini'], ['properties', 'ini'], ['conf', 'ini'], ['cfg', 'ini'],
  ['diff', 'diff'], ['patch', 'diff'],
  // Build and infrastructure files. shikiLangOf lower-cases the extension, so
  // extensionless names resolve too: Makefile → makefile, Jenkinsfile → jenkinsfile.
  ['groovy', 'groovy'], ['gradle', 'groovy'], ['jenkinsfile', 'groovy'],
  ['hcl', 'hcl'], ['tf', 'hcl'], ['tfvars', 'hcl'],
  ['make', 'make'], ['makefile', 'make'], ['mk', 'make'],
  ['cmake', 'cmake'],
  ['proto', 'proto'], ['protobuf', 'proto'],
  ['nix', 'nix'],
  ['vue', 'vue'], ['svelte', 'svelte'],
  ['graphql', 'graphql'], ['gql', 'graphql'],
  ['rb', 'ruby'], ['ruby', 'ruby'],
  ['kt', 'kotlin'], ['kts', 'kotlin'], ['kotlin', 'kotlin'],
  ['dart', 'dart'], ['lua', 'lua'], ['r', 'r'],
  ['clj', 'clojure'], ['cljs', 'clojure'], ['cljc', 'clojure'], ['clojure', 'clojure'],
  ['vb', 'vb'], ['vbnet', 'vb'],
  ['pl', 'perl'], ['pm', 'perl'], ['perl', 'perl'],
  ['csv', 'csv'], ['log', 'log'], ['http', 'http'],
  // A dotfile has its "extension" after the dot: .env → env.
  ['dotenv', 'dotenv'], ['env', 'dotenv'],
])

/** Drawer `data-gs-theme` → a loaded Shiki theme name. */
const PALETTE_THEMES: Record<string, string> = {
  'dsh-dark': 'deepseek-harness',
  'dsh-light': 'deepseek-harness',
  'github-dark': 'github-dark-default',
  'github-light': 'github-light-default',
  'vscode-dark': 'dark-plus',
  'vscode-light': 'light-plus',
  'one-dark': 'one-dark-pro',
  'one-light': 'one-light',
  'solarized-dark': 'solarized-dark',
  'solarized-light': 'solarized-light',
  'nord-dark': 'nord',
  'nord-light': 'github-light-default',
  'cyberpunk-dark': 'synthwave-84',
  'cyberpunk-light': 'synthwave-84',
}

let singleton: HighlighterCore | undefined
let starting: Promise<void> | undefined

/**
 * Start the engine, once, and resolve when the highlighter exists.
 *
 * Idempotent and cheap to call again, so the drawer calls it as it opens and
 * every tokenizer calls it when it finds no highlighter — whichever comes
 * first starts the load, and the rest join it. Failure leaves the drawer in
 * plain text rather than broken: the promise settles either way, and the
 * tokenizers keep answering "no grammar".
 */
export function warmHighlighter(): Promise<void> {
  starting ??= createOnigurumaEngine(import('shiki/wasm'))
    .then(engine => {
      singleton = createHighlighterCoreSync({ themes: THEMES, langs: LANGS, engine })
      loadCount += 1
      for (const listener of listeners) listener()
    })
    .catch((error: unknown) => {
      console.warn('[gitworkbench] syntax highlighting is off: the regex engine did not load', error)
    })
  return starting
}

/** The highlighter, or undefined while its engine is still loading. */
function highlighter(): HighlighterCore | undefined {
  if (singleton === undefined) void warmHighlighter()
  return singleton
}

/**
 * Everything this module has already tokenized.
 *
 * Both are bounded (see `token-cache.ts`): the drawer can be left open on a
 * repository all day, and what these hold is capped in lines, not in files
 * visited. Keys carry the language and the theme, so a palette change does not
 * serve the last theme's colours - it just misses.
 */
const chunks = new ChunkedTokens()
const solo = new LineTokens()

/** Drop every cached token. Nothing in the drawer needs this today - the keys
 *  already separate languages and themes - but a cache with no way to empty it
 *  is a cache you cannot reason about. */
export function forgetTokens(): void {
  chunks.clear()
  solo.clear()
}

const requested = new Set<string>()
const listeners = new Set<() => void>()
let loadCount = 0

/** Subscribe to lazy-grammar loads — and the engine's own arrival — so a
 *  first render can re-highlight. */
export function subscribeGrammarLoaded(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Snapshot for `useSyncExternalStore`. */
export function grammarLoadCount(): number {
  return loadCount
}

/** The highlighter with this grammar loaded, or undefined while either is
 *  still on its way — in which case the load has been started. */
function ready(resolved: string): HighlighterCore | undefined {
  const hl = highlighter()
  if (hl === undefined) return undefined
  const load = LAZY_GRAMMARS.get(resolved)
  if (load === undefined) return hl
  if (hl.getLoadedLanguages().includes(resolved)) return hl
  if (!requested.has(resolved)) {
    requested.add(resolved)
    void load().then(mod => {
      hl.loadLanguageSync(mod.default)
      loadCount += 1
      for (const listener of listeners) listener()
    }).catch((error: unknown) => {
      // A grammar whose patch found no rule to patch (patchGoGrammar) or that
      // the engine refuses stays plain for the session; `requested` keeps it
      // from being fetched again on every render.
      console.warn(`[gitworkbench] grammar "${resolved}" did not load and renders as plain text`, error)
    })
  }
  return undefined
}

export interface HighlightRun {
  readonly text: string
  readonly color: string | undefined
  readonly italic?: boolean
}

/**
 * Language id Shiki accepts for this path, or undefined for plain text.
 * @param path - file path from the unified diff.
 */
export function shikiLangOf(path: string): string | undefined {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
  return LANG_ALIASES.get(ext)
}

/**
 * Shiki theme loaded for this drawer palette.
 * @param palette - `data-gs-theme` value (`github-dark`, …).
 */
export function shikiThemeOf(palette: string): string {
  return PALETTE_THEMES[palette] ?? (palette.endsWith('light') ? 'github-light-default' : 'github-dark-default')
}

/**
 * Tokenize a whole file into per-line runs, the way a DIFF needs it.
 *
 * A diff reconstruction is not a real file: a hunk often starts inside
 * `export default {` or an unclosed block comment, and Shiki then paints the
 * following added statements as object keys or comment text - keywords go
 * missing. Comment lines keep the file-level pass (JSDoc continuation lines);
 * every other line is re-lexed on its own so `async` / `function` / `const`
 * colour as they would at the top level.
 *
 * Asks {@link highlightWindow} for the whole range, so the two-pass rule and
 * the caching have exactly one implementation.
 * @param lines - source lines, no leading +/-.
 * @param lang - from {@link shikiLangOf}.
 * @param theme - from {@link shikiThemeOf}.
 */
export function highlightFile(
  lines: readonly string[],
  lang: string | undefined,
  theme = 'github-dark-default',
): HighlightRun[][] | undefined {
  const windowed = highlightWindow(lines, lang, theme, 0, lines.length)
  if (windowed === undefined) return undefined
  return lines.map((line, i) => windowed[i] ?? [{ text: line, color: undefined }])
}

/**
 * File-quality runs for a range of a file that really IS one.
 *
 * The editor's buffer and the file browser's text are whole files, so the
 * per-line re-lex {@link highlightFile} performs is both wrong for them and
 * expensive; the file pass is the whole answer, and it is the only pass that
 * knows about multi-line strings, block comments and template literals.
 *
 * Only the range is tokenized, and only once: this is what a viewport asks for
 * as the reader scrolls. Measured on 1,837 lines of real TypeScript, the whole
 * file in one pass cost 1,637ms - the freeze the Files tab took on every click,
 * and the reason files past 2,000 lines were left uncoloured altogether rather
 * than made to wait for it.
 *
 * @param key - identity of the document. Must change when the text does; a
 *   path is usually right, because the chunk stamps catch edits within it.
 * @param lines - the file's lines, complete and in order.
 * @param lang - from {@link shikiLangOf}.
 * @param theme - from {@link shikiThemeOf}.
 * @param from - first line wanted.
 * @param to - one past the last line wanted.
 * @returns an array indexed by line, filled only inside the range, or
 *   undefined when no grammar applies.
 */
export function highlightRange(
  key: string,
  lines: readonly string[],
  lang: string | undefined,
  theme: string,
  from: number,
  to: number,
): (HighlightRun[] | undefined)[] | undefined {
  return chunks.runs(key + '|' + (lang ?? '') + '|' + theme, lines, from, to, chunkTokenizer(lang, theme))
}

/**
 * Runs for the rows in a window, and nothing outside it.
 *
 * This is the pane's whole highlighting cost, and it is proportional to the
 * viewport rather than to the file - and then only the FIRST time those lines
 * are read. Both passes go through `token-cache.ts`: the file pass by chunk,
 * continuing from the grammar state of the chunk before it, and the per-line
 * re-lex by the line's own text. Scrolling back over a file costs nothing;
 * measured cold, ten screenfuls of real TypeScript cost 3,021ms before this and
 * are one tokenizing pass per new line after it.
 *
 * Both passes are still here, because a diff reconstruction needs both: the
 * file pass, which knows about multi-line constructs, and the per-line re-lex
 * that makes a hunk colour as top-level code.
 *
 * @param lines - source lines, no leading +/-.
 * @param lang - from {@link shikiLangOf}.
 * @param theme - from {@link shikiThemeOf}.
 * @param from - first row in the window.
 * @param to - one past the last row in the window.
 * @returns an array indexed by ROW, filled only inside the window; undefined
 *   when no grammar applies, which the caller already renders as plain text.
 */
export function highlightWindow(
  lines: readonly string[],
  lang: string | undefined,
  theme: string,
  from: number,
  to: number,
): (HighlightRun[] | undefined)[] | undefined {
  const first = Math.max(0, Math.trunc(from))
  const last = Math.min(lines.length, Math.trunc(to))
  if (last <= first) return undefined
  // Keyed on the ARRAY, which the panes memoise per file - see `docKey`. A
  // caller that rebuilds an equal array every render gets no caching from it.
  const fileTok = highlightRange(docKey(lines), lines, lang, theme, first, last)
  if (fileTok === undefined) return undefined
  const out: (HighlightRun[] | undefined)[] = new Array<HighlightRun[] | undefined>(lines.length)
  for (let i = first; i < last; i += 1) {
    const line = lines[i]!
    const together = fileTok[i] ?? [{ text: line, color: undefined }]
    if (looksLikeCommentLine(line)) { out[i] = together; continue }
    const alone = soloRuns(line, lang, theme)
    out[i] = alone !== undefined && alone.length > 0 ? alone : together
  }
  return out
}

/** One line lexed on its own, from the cache when it has been seen before -
 *  which, scrolling back over a file, it usually has. */
function soloRuns(line: string, lang: string | undefined, theme: string): HighlightRun[] | undefined {
  if (lang === undefined) return undefined
  return solo.get(lang + '|' + theme + '|' + line, () => tokenizeLines([line], lang, theme)?.[0])
}

/** Bind the engine for {@link ChunkedTokens}: tokenize a chunk continuing from
 *  the grammar state the chunk before it ended in, which Shiki hands back with
 *  the tokens and which makes the continuation exact rather than guessed. */
function chunkTokenizer(lang: string | undefined, theme: string): ChunkTokenizer {
  return (text, state) => {
    if (lang === undefined) return undefined
    const hl = ready(lang)
    if (hl === undefined) return undefined
    const got = hl.codeToTokens(text, { lang, theme, grammarState: state as never })
    return { runs: runsOf(got.tokens, text.split('\n')), state: got.grammarState }
  }
}

function looksLikeCommentLine(text: string): boolean {
  const t = text.trimStart()
  return t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t.startsWith('#')
}

function tokenizeLines(
  lines: readonly string[],
  lang: string | undefined,
  theme: string,
): HighlightRun[][] | undefined {
  if (lang === undefined || lines.length === 0) return undefined
  const hl = ready(lang)
  if (hl === undefined) return undefined
  const { tokens } = hl.codeToTokens(lines.join('\n'), { lang, theme })
  return runsOf(tokens, lines)
}

/** Shiki's tokens as runs, one entry per line of the text that produced them. */
function runsOf(
  tokens: ReadonlyArray<ReadonlyArray<{ content: string; color?: string; fontStyle?: number }>>,
  lines: readonly string[],
): HighlightRun[][] {
  const last = tokens[tokens.length - 1]
  const rows = tokens.length > 1 && last !== undefined && last.length === 0
    ? tokens.slice(0, -1)
    : tokens
  const out: HighlightRun[][] = rows.map((line, i) => {
    const runs: HighlightRun[] = line.map(token => ({
      text: token.content,
      color: token.color,
      italic: token.fontStyle !== undefined && (token.fontStyle & 1) !== 0 ? true : undefined,
    }))
    // Shiki splits the text it is given on `\r?\n`, so a CRLF line's CR is
    // not in any token. The renderer draws the CR glyph from the runs, and a
    // line's runs must add up to the line — so whatever the split dropped
    // from the end goes back onto the last run.
    const source = lines[i]
    if (source !== undefined) {
      const joined = runs.map(run => run.text).join('')
      if (joined.length < source.length && source.startsWith(joined)) {
        const tail = source.slice(joined.length)
        const last = runs[runs.length - 1]
        if (last === undefined) runs.push({ text: tail, color: undefined })
        else runs[runs.length - 1] = { ...last, text: last.text + tail }
      }
    }
    return runs
  })
  while (out.length < lines.length) out.push([{ text: lines[out.length]!, color: undefined }])
  return out.slice(0, lines.length)
}

/**
 * Per-row Shiki runs for a unified diff: deletions from the old side,
 * additions and context from the new side, each side highlighted as one file.
 * @param rows - parsed unified-diff rows.
 * @param lang - from {@link shikiLangOf}.
 * @param theme - from {@link shikiThemeOf}.
 */
export function highlightForRows(
  rows: readonly Row[],
  lang: string | undefined,
  theme = 'github-dark-default',
): HighlightRun[][] {
  // One implementation, asked for the whole range. The panes all window now;
  // this shape is what a caller wants when it really does need every row.
  return highlightForRowsWindow(rows, lang, theme, 0, rows.length)
    .map((runs, i) => runs ?? [{ text: rows[i]!.text, color: undefined }])
}

/**
 * {@link highlightForRows} for the rows in a window, and nothing outside it.
 *
 * Same reason as {@link highlightWindow}, in the view History and Compare use:
 * a unified diff of a long file re-lexed every one of its rows, so opening one
 * froze the pane exactly as the side-by-side view did.
 *
 * The mapping from rows to the two sides' line arrays is built over ALL rows —
 * it is array bookkeeping with no Shiki in it, and a row's position on its side
 * depends on every row before it. Only the tokenizing is windowed, and because
 * a window of rows is contiguous, so is the span of lines it needs from each
 * side.
 *
 * @param rows - parsed unified-diff rows.
 * @param lang - from {@link shikiLangOf}.
 * @param theme - from {@link shikiThemeOf}.
 * @param from - first row in the window.
 * @param to - one past the last row in the window.
 * @returns an array indexed by ROW, filled only inside the window.
 */
export function highlightForRowsWindow(
  rows: readonly Row[],
  lang: string | undefined,
  theme: string,
  from: number,
  to: number,
): (HighlightRun[] | undefined)[] {
  const oldLines: string[] = []
  const newLines: string[] = []
  const oldAt: number[] = []
  const newAt: number[] = []
  for (const row of rows) {
    if (row.kind === 'del') {
      oldAt.push(oldLines.length)
      newAt.push(-1)
      oldLines.push(row.text)
    } else if (row.kind === 'add') {
      oldAt.push(-1)
      newAt.push(newLines.length)
      newLines.push(row.text)
    } else if (row.kind === 'context') {
      oldAt.push(oldLines.length)
      newAt.push(newLines.length)
      oldLines.push(row.text)
      newLines.push(row.text)
    } else {
      oldAt.push(-1)
      newAt.push(-1)
    }
  }
  const first = Math.max(0, Math.trunc(from))
  const last = Math.min(rows.length, Math.trunc(to))
  const span = (at: readonly number[]): { from: number; to: number } => {
    let lo = -1
    let hi = -1
    for (let i = first; i < last; i += 1) {
      const j = at[i]!
      if (j < 0) continue
      if (lo < 0) lo = j
      hi = j
    }
    return lo < 0 ? { from: 0, to: 0 } : { from: lo, to: hi + 1 }
  }
  const oldSpan = span(oldAt)
  const newSpan = span(newAt)
  const oldTok = highlightWindow(oldLines, lang, theme, oldSpan.from, oldSpan.to)
  const newTok = highlightWindow(newLines, lang, theme, newSpan.from, newSpan.to)
  const out: (HighlightRun[] | undefined)[] = new Array<HighlightRun[] | undefined>(rows.length)
  for (let i = first; i < last; i += 1) {
    const row = rows[i]!
    if (row.kind === 'del') out[i] = oldTok?.[oldAt[i]!] ?? [{ text: row.text, color: undefined }]
    else if (row.kind === 'add' || row.kind === 'context') out[i] = newTok?.[newAt[i]!] ?? [{ text: row.text, color: undefined }]
    else out[i] = [{ text: row.text, color: undefined }]
  }
  return out
}
