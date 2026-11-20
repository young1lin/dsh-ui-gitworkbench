/**
 * The drawer header's two worktree facts: which path it is showing, and what
 * branch is checked out there.
 *
 * Both used to be derived inline in GitWorkbenchPanel.tsx, where they could not be
 * tested — importing the panel pulls CSS modules and React. The branch lookup
 * in particular is what removes the `(no branch)` flash on a source switch, so
 * it is worth an assertion that survives the next edit to the header.
 */
import { describe, expect, it } from 'vitest'
import { badgeRepeatsBranch, branchOfWorktree, rootOfWorktree, samePath, sessionTree, showsPending, splitPath, viewedPath } from '../src/client/worktree-view.ts'

describe('samePath', () => {
  it('reads a windows path and a posix one as the same place', () => {
    // `git worktree list` reports forward slashes; the session cwd arrives with
    // backslashes. Comparing them raw made every switch look like a new path.
    expect(samePath('C:\\repo\\wt', 'C:/repo/wt')).toBe(true)
  })

  it('ignores a trailing separator', () => {
    expect(samePath('C:/repo/wt/', 'C:/repo/wt')).toBe(true)
  })

  it('separates different worktrees of one repository', () => {
    expect(samePath('C:/repo/.agents/worktrees/a', 'C:/repo/.agents/worktrees/b')).toBe(false)
  })

  it('is false when either side is missing, never true by vacancy', () => {
    expect(samePath(undefined, 'C:/repo')).toBe(false)
    expect(samePath('C:/repo', undefined)).toBe(false)
    expect(samePath(undefined, undefined)).toBe(false)
  })
})

describe('splitPath', () => {
  it('keeps the last segment whole and leaves the rest shrinkable', () => {
    // The header ellipsises `head` and never `tail`: the last segment is the
    // part that tells two worktrees apart, so it is the part that must survive
    // a narrow drawer.
    expect(splitPath('C:\\repo\\fixture-01'))
      .toEqual({ head: 'C:\\repo\\', tail: 'fixture-01' })
  })

  it('keeps the separator style the path arrived in', () => {
    expect(splitPath('/home/u/repo')).toEqual({ head: '/home/u/', tail: 'repo' })
  })

  it('names the directory, not nothing, when the path ends in a separator', () => {
    expect(splitPath('C:/repo/wt/')).toEqual({ head: 'C:/repo/', tail: 'wt' })
  })

  it('puts a bare name entirely in the tail', () => {
    expect(splitPath('repo')).toEqual({ head: '', tail: 'repo' })
    expect(splitPath('')).toEqual({ head: '', tail: '' })
  })
})

describe('viewedPath', () => {
  const SESSION = 'C:/repo/.agents/worktrees/fixture-03'
  const PINNED = 'C:/repo'

  it('reads the pinned worktree while the drawer is open', () => {
    expect(viewedPath(true, PINNED, SESSION)).toBe(PINNED)
  })

  it('falls back to the session when nothing is pinned', () => {
    expect(viewedPath(true, null, SESSION)).toBe(SESSION)
  })

  it('ignores the pin once the drawer is closed', () => {
    // The pin is a thing you do WHILE LOOKING. With the drawer shut there is no
    // way to see it, change it, or know it is there — and the header card went
    // on describing the pinned repository while still wearing the session's
    // worktree badge, which reads as "fixture-03 is on main". It is not.
    expect(viewedPath(false, PINNED, SESSION)).toBe(SESSION)
  })

  it('carries an unbound session through unchanged', () => {
    expect(viewedPath(true, null, undefined)).toBeUndefined()
    expect(viewedPath(false, PINNED, undefined)).toBeUndefined()
  })
})

describe('showsPending', () => {
  it('is true only when a load has nothing to show behind it', () => {
    expect(showsPending(true, 0)).toBe(true)
  })

  it('is false while a refresh lands over data already on screen', () => {
    // Every tick stages through git and then refetches, so `loading` goes true
    // on data that is still perfectly good. Blanking on that flag alone swapped
    // the header totals for a `—` and back on every click — measured at 400ms,
    // which is exactly long enough to read as a flicker.
    expect(showsPending(true, 28)).toBe(false)
  })

  it('is false whenever nothing is loading', () => {
    expect(showsPending(false, 0)).toBe(false)
    expect(showsPending(false, 28)).toBe(false)
  })
})

describe('badgeRepeatsBranch', () => {
  it('is true for a worktree the plugin made, whose branch it derived from the name', () => {
    // The name IS the branch now — `feature+20260810` enters as a branch of
    // the same spelling, no prefix. Bindings from the wt/<name> era derive
    // just as directly. Either way the card would print the same word twice
    // (branch chip and badge), so the badge steps aside.
    expect(badgeRepeatsBranch('demo', 'demo')).toBe(true)
    expect(badgeRepeatsBranch('feature+20260810', 'feature+20260810')).toBe(true)
    expect(badgeRepeatsBranch('wt/demo', 'demo')).toBe(true) // legacy binding
  })

  it('is false when the two names are independent, so the badge still earns its place', () => {
    // A worktree made outside dsh has no such relation — the directory is
    // called whatever, and the branch in it is whatever.
    expect(badgeRepeatsBranch('feature/login', 'scratch')).toBe(false)
    expect(badgeRepeatsBranch('wt/a', 'b')).toBe(false)
  })

  it('is false for a prefix that only looks like one', () => {
    expect(badgeRepeatsBranch('wt/fixture-03-old', 'fixture-03')).toBe(false)
    expect(badgeRepeatsBranch('feature-20260810-old', 'feature-20260810')).toBe(false)
  })

  it('is false for a detached worktree, which has no branch to repeat', () => {
    expect(badgeRepeatsBranch('', 'fixture-03')).toBe(false)
  })
})

describe('branchOfWorktree', () => {
  const worktrees = [
    { path: 'C:/repo', branch: 'main' },
    { path: 'C:/repo/.agents/worktrees/demo', branch: 'wt/demo' },
    { path: 'C:/repo/.agents/worktrees/det', branch: '' },
  ]

  it('names the branch the panel is about to switch to', () => {
    // This is the whole point: the placeholder stats a switch installs can
    // carry the real branch instead of an empty string, so the header never
    // passes through `(no branch)` on its way to the answer.
    expect(branchOfWorktree('C:\\repo\\.agents\\worktrees\\demo', worktrees)).toBe('wt/demo')
  })

  it('returns empty for a detached worktree, which genuinely has no branch', () => {
    expect(branchOfWorktree('C:/repo/.agents/worktrees/det', worktrees)).toBe('')
  })

  it('returns empty rather than guessing when the path is unknown or absent', () => {
    expect(branchOfWorktree('C:/elsewhere', worktrees)).toBe('')
    expect(branchOfWorktree(undefined, worktrees)).toBe('')
    expect(branchOfWorktree('C:/repo', [])).toBe('')
  })
})

describe('rootOfWorktree', () => {
  const worktrees = [
    { path: 'C:/repo', branch: 'main' },
    { path: 'C:/repo/.agents/worktrees/demo', branch: 'wt/demo' },
  ]

  it('names a listed worktree\u2019s path as its root, spelled as the list spells it', () => {
    // A listed worktree IS a root, so a source switch can seed `repoRoot`
    // before the stats fetch lands and the branch switcher does not pop in
    // late. The LIST's spelling is returned, not the caller's: that is what
    // `mainWorktreePath` is compared against.
    expect(rootOfWorktree('C:\\repo', worktrees)).toBe('C:/repo')
    expect(rootOfWorktree('C:/repo/.agents/worktrees/demo', worktrees)).toBe('C:/repo/.agents/worktrees/demo')
  })

  it('answers nothing for a path the list does not name', () => {
    // A session opened at a subdirectory is not a worktree the list knows;
    // its root is git's to say, through the stats fetch. Guessing here (the
    // path itself, say) would hide the switcher for exactly the session
    // this exists to serve.
    expect(rootOfWorktree('C:/repo/server', worktrees)).toBeUndefined()
    expect(rootOfWorktree(undefined, worktrees)).toBeUndefined()
    expect(rootOfWorktree('C:/repo', [])).toBeUndefined()
  })
})

describe('sessionTree', () => {
  it('is the ROOT of a session opened at a subdirectory', () => {
    // The worktree list names `C:/repo`; a session at `C:/repo/server` is in
    // that tree. Read raw, the picker marked no row as the session's own,
    // choosing the main row pinned it instead of clearing the override, and
    // the drawer no longer followed the agent's worktree_enter.
    expect(sessionTree('C:/repo/server', 'C:/repo')).toBe('C:/repo')
    expect(sessionTree('C:\\repo\\server', 'C:/repo')).toBe('C:/repo')
  })

  it('keeps the cwd, in its own spelling, when the cwd IS the root', () => {
    // Same place either way; keeping the cwd string means the mount-time
    // stats fetch, keyed on this value, does not run twice for every session.
    expect(sessionTree('C:\\repo', 'C:/repo')).toBe('C:\\repo')
    expect(sessionTree('C:/repo/', 'C:/repo')).toBe('C:/repo/')
  })

  it('is the cwd while the root is unknown, and outside a repository', () => {
    expect(sessionTree('C:/repo/server', undefined)).toBe('C:/repo/server')
    expect(sessionTree('C:/somewhere', null)).toBe('C:/somewhere')
    expect(sessionTree(undefined, 'C:/repo')).toBeUndefined()
  })
})
