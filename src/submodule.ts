import { lstat, realpath } from 'node:fs/promises'
import { join, relative } from 'node:path'

import { DIFF_CONTEXT_ARG, SUBMODULE_SHORT_ARG } from './diff-context.js'
import { resolveInside } from './path-lock.js'
import { resolveRepoRoot, type RootGit } from './repo-root.js'
import { diffTooLarge, SIDE_BYTE_CAP } from './side-guard.js'
import type { ModuleEntry, SubmoduleFile, SubmoduleRequest, SubmoduleResult } from './submodule-contract.js'

type UntrackedSegment = (root: string, path: string, byteCap: number) => Promise<string | null>
const unavailable = { kind: 'unavailable' } as const

function objectId(value: string): boolean {
  return typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value)
}

/** --raw -z --no-renames emits a metadata field and one literal path per entry. */
function changedFiles(raw: string, request: SubmoduleRequest): SubmoduleFile[] {
  const fields = raw.split('\0')
  const files: SubmoduleFile[] = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [from, to, before, after, status] = fields[i].slice(1).split(' ')
    const path = fields[i + 1]
    if (from === '160000' || to === '160000') {
      // A worktree diff can report all zeroes as the new ID of a dirty gitlink.
      // Keep the live comparison so opening it also sees uncommitted changes.
      files.push({ path, status, submodule: {
        path: request.path + '/' + path,
        base: from === '160000' ? before : '',
        target: to !== '160000' ? '' : request.target === null ? null : after,
      } })
    } else {
      files.push({ path, status })
    }
  }
  return files
}

function patchResult(diff: string): SubmoduleResult {
  if (diffTooLarge(diff)) return { kind: 'tooLarge' }
  if (/^Binary files /m.test(diff)) return { kind: 'binary' }
  return { kind: 'diff', diff }
}

// Git walks up to the parent in an empty, deinitialized directory. Require
// a local marker and reject symlinks even in intermediate folders.
async function localCheckout(root: string, path: string) {
  const child = resolveInside(await realpath(root), path)
  if (relative(child, await realpath(child)) !== '') return null
  const marker = await lstat(join(child, '.git'))
  return marker.isFile() || marker.isDirectory() ? child : null
}

/** Called only after a literal stage-zero gitlink has been confirmed. */
export async function readModuleEntry(root: string, path: string, git: RootGit): Promise<ModuleEntry> {
  const child = await localCheckout(root, path)
  if (!child) return unavailable
  const result = await git(child, ['rev-parse', '--show-toplevel', 'HEAD', '--symbolic-full-name', 'HEAD'])
  const [top, head, ref] = result.stdout.trimEnd().split(/\r?\n/)
  if (result.exitCode || !top || relative(child, top) !== '' || !objectId(head) ||
      !(ref === 'HEAD' || ref?.startsWith('refs/heads/'))) return unavailable
  const hasManifest = await lstat(join(child, '.gitmodules')).then(() => true, err => err.code !== 'ENOENT')
  return { kind: 'module', root: top, head, branch: ref === 'HEAD' ? '' : ref.slice(11), hasManifest }
}

/** Read one initialized child locally. Listing never requests patch bodies. */
export async function readSubmodule(
  root: string, request: SubmoduleRequest, git: RootGit, untrackedSegment: UntrackedSegment,
): Promise<SubmoduleResult> {
  try {
    const { path, base, target, file } = request
    const revisions = target === null ? [base] : [base, target]
    if (revisions.some(id => id !== '' && !objectId(id)) || (base === '' && target === '')) return unavailable

    const child = await localCheckout(root, path)
    if (!child) return unavailable
    const top = await resolveRepoRoot(git, child)
    if (!top || relative(child, top) !== '') return unavailable

    const run = async (...args: string[]) => {
      const out = await git(child, ['--no-optional-locks', '--literal-pathspecs', ...args])
      return out.exitCode === 0 ? out.stdout : null
    }
    // Missing sides compare with this repository's empty tree (SHA-1 or SHA-256).
    // The host closes stdin and hash-object without -w writes nothing.
    const missing = revisions.indexOf('')
    if (missing >= 0) {
      const empty = (await run('hash-object', '-t', 'tree', '--stdin'))?.trim()
      if (!empty || !objectId(empty)) return unavailable
      revisions[missing] = empty
    }

    const selected = file === undefined ? [] : [file]
    const full = file === undefined ? null : resolveInside(child, file)
    const format = file === undefined ? [] : ['--patch', DIFF_CONTEXT_ARG]
    const raw = await run('diff', '--raw', '--no-abbrev', '-z', '--no-renames', '--ignore-submodules=none',
      '--no-color', '--no-ext-diff', '--no-textconv', SUBMODULE_SHORT_ARG, ...format, ...revisions, '--', ...selected)
    if (raw === null) return unavailable
    if (file !== undefined && raw !== '') {
      // With --raw --patch -z a second NUL separates the name list from the
      // patch. A directory pathspec can still match descendants in literal mode.
      const split = raw.indexOf('\0\0')
      const names = raw.slice(0, split).split('\0')
      if (split < 0 || names.length !== 2 || names[1] !== file) return unavailable
      return patchResult(raw.slice(split + 2))
    }

    const others = target === null ? await run('ls-files', '--others', '--exclude-standard', '-z', '--', ...selected) : ''
    if (others === null) return unavailable
    if (file === undefined || full === null) {
      const files = changedFiles(raw, request)
      const seen = new Set(files.map(f => f.path))
      for (const name of others.split('\0')) {
        if (name && !seen.has(name)) files.push({ path: name, status: '?' })
      }
      return { kind: 'files', files }
    }

    // Only synthesize a patch for an exact, non-ignored file that Git listed.
    if (others !== file + '\0') return unavailable
    const info = await lstat(full)
    if (!info.isFile() || relative(full, await realpath(full)) !== '') return unavailable
    if (info.size > SIDE_BYTE_CAP) return { kind: 'tooLarge' }
    const segment = await untrackedSegment(child, file, SIDE_BYTE_CAP)
    return segment === null ? { kind: 'binary' } : patchResult(segment)
  } catch {
    // The path can disappear between the parent diff and a drill-down.
    return unavailable
  }
}
