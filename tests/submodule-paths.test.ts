import { describe, expect, it } from 'vitest'
import { childRoot, ModuleManifests, resolveModuleStatus, submodulePaths } from '../src/client/submodule-paths.ts'

describe('submodule picker', () => {
  it('maps a separate module gitdir to a freshly verified checkout, keeping linked worktrees intact', async () => {
    const root = 'C:/project/libs/server'
    const gitdir = 'C:/project/.git/modules/custom-name'
    const linked = { path: 'C:/linked', branch: 'feature', head: '2' }
    const status = {
      repoRoot: root, binding: null, bindingInherited: false, bindingMissing: false, mainWorktreePath: gitdir,
      worktrees: [{ path: gitdir, branch: 'main', head: '1' }, linked],
      branches: ['main', 'feature'], remoteBranches: [], branchesTruncated: false, remoteBranchesTruncated: false,
    }
    expect(await resolveModuleStatus(status, root, async () => root)).toMatchObject({
      mainWorktreePath: root, worktrees: [{ path: root, branch: 'main' }, linked],
    })
    expect(await resolveModuleStatus(status, root, async () => 'C:/project')).toBeNull()
    expect(await resolveModuleStatus(status, root, async () => null)).toBeNull()
    expect(status.worktrees[0]!.path).toBe(gitdir)
    const other = { ...status, repoRoot: linked.path }
    expect(await resolveModuleStatus(other, linked.path, async () => { throw Error('unexpected read') })).toBe(other)
  })

  it('bounds manifest hints by checkout and expires stale paths including empty manifests', () => {
    const cache = new ModuleManifests()
    const paths = new Set(['ui'])
    cache.put('C:/repo', paths, 10)
    expect(cache.get('C:\\repo', 100)).toBe(paths)
    cache.put('C:/empty', new Set(), 10)
    expect(cache.get('C:/empty', 100)?.size).toBe(0)
    expect(cache.get('C:/empty', 60_000)).toBeUndefined()
    for (let i = 0; i < 20; i++) cache.put('/project/' + i, paths, 10)
    expect(cache.size()).toBe(8)
    expect(cache.get('C:/repo', 200)).toBeUndefined()
    cache.invalidate('/project/19')
    expect(cache.get('/project/19', 200)).toBeUndefined()
  })

  it('uses the worktree paths, including quoted paths, and only submodule sections', () => {
    const modules = '[submodule "display name"]\r\n\tpath = services/api\r\nurl = elsewhere\n' +
      '[SUBMODULE "assets"]\n PATH = "前端 #1" ; note\n[other]\n path = nope\n' +
      '[submodule "other"]\npath = services/api # note\n'
    expect([...submodulePaths(modules)]).toEqual(['services/api', '前端 #1'])
    expect(childRoot('C:\\work\\parent\\', 'services/api')).toBe('C:/work/parent/services/api')
    expect(childRoot('/', 'lib')).toBe('/lib')
  })

  it.each(['', '/root', 'a/..', 'a/./b', '../other', 'D:/else', 'a\\..\\b', 'a//b', '.git/config', '\0'])(
    'never resolves unsafe module path %j', path => {
      expect(childRoot('/repo', path)).toBeNull()
      expect([...submodulePaths('[submodule "a"]\npath = ' + path)]).toEqual([])
    },
  )
})
