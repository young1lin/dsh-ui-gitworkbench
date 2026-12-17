import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createTestHost } from './helpers/git-workbench-host.ts'

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, readFile: vi.fn(fs.readFile), rename: vi.fn(fs.rename) }
})

const first = '第一次修改\r\n'
const local = 'editor change\r\n'
const external = 'external change\n'

it.each(['sha1', 'sha256'])('binds editor snapshots to their own raw bytes in a %s checkout', async format => {
  const parent = await realpath(tmpdir())
  const root = await mkdtemp(join(parent, 'gw-editor-snapshot-'))
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'missing') }
  const git = (...args: string[]) => execFileSync('git', args,
    { cwd: root, env, encoding: 'utf8', windowsHide: true }).trim()
  const { host, signal, dispose } = createTestHost(root, env)
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  const path = 'note.txt'
  const target = join(root, path)
  const hash = () => git('hash-object', '--no-filters', '--', path)
  try {
    git('init', '-q', '--object-format=' + format)
    git('config', 'core.autocrlf', 'true')
    await writeFile(target, first)
    const firstSha = hash()
    // An external editor writes between readFile and the diff subprocess.
    vi.mocked(readFile).mockImplementationOnce(async file => {
      const bytes = await fs.readFile(file)
      await writeFile(target, external)
      return bytes
    })
    const opened = await host.fileSides(root, path, 'unstaged', signal)
    expect(opened.targetText).toBe(first)
    expect(await readFile(target, 'utf8')).toBe(external)
    expect.soft(opened.targetSha).toBe(firstSha)
    const stale = await host.writeChecked(root, path, local, opened.targetSha, signal)
    expect.soft(stale).toMatchObject({ ok: false, failure: 'stale' })
    expect.soft(await readFile(target, 'utf8')).toBe(external)

    // The next save must use the version we wrote even if a second program
    // changes the target immediately after the atomic rename.
    let writtenSha = ''
    vi.mocked(rename).mockImplementationOnce(async (from, to) => {
      await fs.rename(from, to)
      writtenSha = hash()
      await writeFile(target, 'second external change\n')
    })
    const saved = await host.writeChecked(root, path, local, hash(), signal)
    expect.soft(saved).toEqual({ ok: true, sha: writtenSha })
    const followup = await host.writeChecked(root, path, 'another edit\n', saved.sha!, signal)
    expect.soft(followup).toMatchObject({ ok: false, failure: 'stale' })
    expect(await readFile(target, 'utf8')).toBe('second external change\n')
  } finally {
    dispose()
    vi.mocked(readFile).mockReset()
    vi.mocked(rename).mockReset()
    if (dirname(await realpath(root)) === parent) await rm(root, { recursive: true, force: true })
  }
}, 30_000)
