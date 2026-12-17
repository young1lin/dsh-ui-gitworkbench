import { expect, it } from 'vitest'
import { revisionGitlink } from '../src/client/submodule-range.ts'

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
