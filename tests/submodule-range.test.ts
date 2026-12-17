import { expect, it } from 'vitest'
import { revisionGitlink, workingGitlink } from '../src/client/submodule-range.ts'

const base = '1'.repeat(40), target = '2'.repeat(40)
const changes = `@@ -1 +1 @@\n-Subproject commit ${base}\n+Subproject commit ${target}\n`

it('requires gitlink mode in history and comparison patches', () => {
  expect(revisionGitlink('child', 'index 111..222 100644\n' + changes)).toBeNull()
  expect(revisionGitlink('child', 'index 111..222 160000\n' + changes)).toEqual({ path: 'child', base, target })
  expect(revisionGitlink('child', `new file mode 160000\n@@ -0,0 +1 @@\n+Subproject commit ${target}\n`))
    .toEqual({ path: 'child', base: '', target })
  expect(revisionGitlink('child', `deleted file mode 160000\n@@ -1 +0,0 @@\n-Subproject commit ${base}\n`))
    .toEqual({ path: 'child', base, target: '' })
})

it('compares the live checkout against its index even when only untracked files changed', () => {
  expect(workingGitlink('child', { diff: '', targetSha: base }, 'unstaged')).toEqual({ path: 'child', base, target: null })
  expect(workingGitlink('child', { diff: '', targetSha: base }, 'staged')).toBeNull()
  expect(workingGitlink('child', { diff: '', targetSha: '' }, 'unstaged')).toBeNull()
  expect(workingGitlink('child', { diff: changes, targetSha: target }, 'staged')).toEqual({ path: 'child', base, target })
  expect(workingGitlink('child', { diff: changes, targetSha: target }, 'unstaged')).toEqual({ path: 'child', base, target: null })
})
