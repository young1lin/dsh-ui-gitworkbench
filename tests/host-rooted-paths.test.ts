/**
 * Every RPC that carries a PATH must run git at the repository root.
 *
 * The drawer's paths are repository-relative — porcelain status and
 * `--numstat` print them that way wherever they run — while pathspecs,
 * `:path` revisions, `hash-object` arguments and `join(dir, path)` all
 * resolve against the directory a command runs IN. A session opened at a
 * subdirectory of the repository (a monorepo's `server/`) therefore listed
 * the right files and then showed an empty pane for every one of them:
 * `diff HEAD -- server/f` from `server/` looks for `server/server/f`,
 * matches nothing, and exits 0. The fix resolves the root once per RPC
 * (`rootedDirOf`) and runs everything there — `repo-root.ts`, plus
 * `repo-root.git.test.ts` for the git-side facts.
 *
 * `index.ts` extends TypertRemoteService and imports its dsh peers as
 * values, so vitest cannot load it; this guard reads it as TEXT instead,
 * in the shape of `commit-row-height.test.ts`: comments stripped first
 * (prose in a comment has fooled a scanner here twice), and the matched
 * method list asserted EXACTLY so a regex that stops matching anything
 * fails the test instead of passing it vacuously.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const source = readFileSync(fileURLToPath(new URL('../src/index.ts', import.meta.url)), 'utf8')

/** Comments stripped before anything is matched — see the file header. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

interface RemoteMethod {
  readonly name: string
  readonly params: string
  readonly body: string
}

/**
 * The @Remote methods of the service: name, parameter list, and body.
 *
 * The body is brace-matched from the signature, on the comment-stripped
 * text, so prose cannot push a boundary around and no decorator-less
 * helper is picked up by accident. The opening brace is the first one at
 * ANGLE-BRACKET depth zero — a return type like `Promise<{ readonly diff:
 * string }>` carries braces of its own before the body ever starts, and a
 * naive first-`{` match would hand back the type annotation as the body.
 */
function remoteMethods(text: string): RemoteMethod[] {
  const methods: RemoteMethod[] = []
  const decorator = /@Remote\('([^']+)'\)\s*(?:async\s+)?(\w+)\(([^)]*)\)/g
  for (let match = decorator.exec(text); match !== null; match = decorator.exec(text)) {
    const afterParams = match.index + match[0].length
    let angle = 0
    let open = -1
    for (let at = afterParams; at < text.length; at += 1) {
      const ch = text[at]
      if (ch === '<') angle += 1
      else if (ch === '>') angle = Math.max(0, angle - 1)
      else if (ch === '{' && angle === 0) { open = at; break }
    }
    if (open === -1) continue
    let depth = 0
    let end = -1
    for (let at = open; at < text.length; at += 1) {
      if (text[at] === '{') depth += 1
      else if (text[at] === '}') {
        depth -= 1
        if (depth === 0) { end = at; break }
      }
    }
    if (end === -1) continue
    methods.push({ name: match[1]!, params: match[3] ?? '', body: text.slice(open, end) })
  }
  return methods
}

/** A method is path-carrying when it takes one path or a list of them. */
function carriesPaths(method: RemoteMethod): boolean {
  return /\bpath:\s*string\b/.test(method.params) || /\bpaths:\s*readonly string\[\]/.test(method.params)
}

function rooted(method: RemoteMethod): boolean {
  // Native targets are absolute. Discovery must root at their existing ancestor.
  return method.name === 'nativeFileLocation'
    ? method.body.includes('locateNativeFile(path, directory => this.repoRootOf(directory, signal))')
    : method.body.includes('rootedDirOf')
}

describe('path-carrying RPCs run at the repository root', () => {
  const stripped = code(source)
  const methods = remoteMethods(stripped)

  it('finds the service\u2019s remotes at all', () => {
    // The vacuous-pass backstop: if the decorator pattern stops matching,
    // every assertion below would hold over an empty set.
    expect(methods.map(m => m.name)).toContain('stats')
    expect(methods.length).toBeGreaterThan(10)
  })

  it('exactly the expected RPCs carry paths', () => {
    expect(methods.filter(carriesPaths).map(m => m.name).sort()).toEqual([
      'applyBlocks',
      'blame',
      'discardFile',
      'discardPlan',
      'fileDiff',
      'fileImage',
      'fileSides',
      'moduleEntry',
      'moduleFileMatches',
      'nativeFileLocation',
      'revImage',
      'stage',
      'unstage',
      'writeChecked',
    ])
  })

  it('every path-carrying RPC resolves its directory with rootedDirOf', () => {
    // `stats` takes no path argument, so it is not listed here — its
    // repository-relative reads (the untracked measurement) are covered by
    // the same helper, which the next test pins.
    const offenders = methods
      .filter(carriesPaths)
      .filter(method => !rooted(method))
      .map(method => method.name)
    expect(offenders, 'RPCs carrying paths but not rooting their directory').toEqual([])
  })

  it('rejects a native discovery mutation that substitutes the session or main root', () => {
    const native = methods.find(method => method.name === 'nativeFileLocation')!
    expect(rooted(native)).toBe(true)
    expect(rooted({ ...native, body: native.body.replace('this.repoRootOf(directory, signal)', "this.repoRootOf('C:/main', signal)") })).toBe(false)
  })

  it('stats reads untracked files against the rooted directory too', () => {
    const stats = methods.find(method => method.name === 'stats')
    expect(stats, 'stats method not found').toBeDefined()
    expect(stats!.body, 'stats must resolve rootedDirOf in its parallel batch').toContain('rootedDirOf')
    const route = (body: string, source: string): boolean =>
      body.includes('this.readWorktreeStats(root,')
      && source.includes('this.fillUntracked(root, files, signal)')
      && source.includes('measureUntracked(root, file.path,')
    expect(route(stats!.body, stripped)).toBe(true)
    expect(route(stats!.body.replace('readWorktreeStats(root,', 'readWorktreeStats(cwd,'), stripped)).toBe(false)
    expect(route(stats!.body, stripped.replace('measureUntracked(root, file.path,', 'measureUntracked(cwd, file.path,'))).toBe(false)
  })
})

/**
 * Every raw filesystem read in the host goes through the path lock.
 *
 * git is its own backstop: hand it any pathspec and it still will not read
 * outside the repository, which is why `isSafePathArg` only has to keep a path
 * from being read as an option. `readFile`, `stat` and `readdir` have no such
 * backstop, and the path they are given came from the browser — so
 * `join(root, path)` was an arbitrary read of the machine, one `../` at a
 * time. `resolveInside` (path-lock.ts) is the single place that turns a
 * client path into an absolute one; this pins that it stays the only one.
 */
describe('filesystem reads pass the path lock', () => {
  const stripped = code(source)
  const methods = remoteMethods(stripped)

  it('imports the lock at all', () => {
    // Vacuous-pass backstop: without this, a file that stopped importing
    // `resolveInside` would satisfy every assertion below by having no
    // filesystem path to check.
    expect(stripped).toContain("import { resolveInside } from './path-lock.js'")
  })

  it('exactly the RPCs that read the disk resolve their path through the lock', () => {
    // `writeChecked` is absent on purpose: it delegates to `runWriteChecked`,
    // which takes the same lock inside write-checked.ts. Every other name here
    // reads the filesystem in its own body.
    expect(methods.filter(m => m.body.includes('resolveInside')).map(m => m.name).sort())
      .toEqual(['blame', 'fileImage', 'fileSides', 'ignoredDir', 'moduleFileMatches'])
  })

  it('no filesystem path is built by joining a caller path onto the root', () => {
    // The shape the traversal arrived in. `join(target, entry.name)` inside
    // `ignoredDir` is fine and stays: `target` is already locked and the name
    // came from readdir, not from the client.
    const joined = [...stripped.matchAll(/join\([^()]*,\s*(?:path|dir)\s*\)/g)].map(m => m[0])
    expect(joined, 'join(root, path) is how a client string became an absolute path').toEqual([])
  })

  it('the untracked helpers read through the lock too', () => {
    // These take git's own output rather than a client string, so they are not
    // the hole — but they are the two remaining raw reads in the file, and a
    // rule with an exception is a rule nobody applies.
    for (const helper of ['measureUntracked', 'untrackedSegment']) {
      const at = stripped.indexOf(`async function ${helper}(`)
      expect(at, `${helper} not found`).toBeGreaterThanOrEqual(0)
      expect(stripped.slice(at, at + 800), helper).toContain('readFile(resolveInside(root, path))')
    }
  })
})

/**
 * A pathspec may only be relaxed from the dash rule while git is told to read
 * it as bytes: `planDiscard` validates with the traversal rule and plans
 * literal, and `discardFile` runs every git step under `--literal-pathspecs`.
 * Drop either half and a `-diff.txt` is refused again, or handed to git as a
 * pattern that names its neighbours too. Read as text like the rest of this
 * file; each assertion carries its own mutation check.
 */
describe('the single-file roll-back plans and runs literal', () => {
  const stripped = code(source)

  /** Brace-matched body of a method, from the first `{` after its signature. */
  function bodyAfter(signature: RegExp): string | null {
    const match = signature.exec(stripped)
    if (match === null) return null
    let angle = 0
    let open = -1
    for (let at = match.index + match[0].length; at < stripped.length; at += 1) {
      const ch = stripped[at]
      if (ch === '<') angle += 1
      else if (ch === '>') angle = Math.max(0, angle - 1)
      else if (ch === '{' && angle === 0) { open = at; break }
    }
    if (open === -1) return null
    let depth = 0
    for (let at = open; at < stripped.length; at += 1) {
      if (stripped[at] === '{') depth += 1
      else if (stripped[at] === '}') {
        depth -= 1
        if (depth === 0) return stripped.slice(open, at)
      }
    }
    return null
  }

  const plansLiteral = (body: string) =>
    body.includes('!isSafeFsRelativePath(path)') && body.includes('planFromStatus(status.stdout, path, true)')
  const runsLiteral = (body: string) =>
    body.includes("this.git(root, ['--literal-pathspecs', ...step.argv], signal)")

  it('planDiscard validates with the traversal rule and plans literal', () => {
    const body = bodyAfter(/private async planDiscard\(/)
    expect(body, 'planDiscard not found').not.toBe(null)
    expect(plansLiteral(body!)).toBe(true)
    // Either half dropped must read as false.
    expect(plansLiteral(body!.replace('!isSafeFsRelativePath(path)', '!isSafePathArg(path)'))).toBe(false)
    expect(plansLiteral(body!.replace('planFromStatus(status.stdout, path, true)', 'planFromStatus(status.stdout, path)'))).toBe(false)
  })

  it('discardFile runs every git step under --literal-pathspecs', () => {
    const discard = remoteMethods(stripped).find(m => m.name === 'discardFile')
    expect(discard, 'discardFile not found').toBeDefined()
    expect(runsLiteral(discard!.body)).toBe(true)
    expect(runsLiteral(discard!.body.replace("['--literal-pathspecs', ...step.argv]", 'step.argv'))).toBe(false)
  })
})
