/**
 * Worktree facts the drawer header renders, as plain functions.
 *
 * These live outside GitWorkbenchPanel.tsx so they can be tested: importing the
 * panel pulls a CSS module and React, which a node test environment cannot
 * load. The parameter types are structural for the same reason — naming
 * `WorktreeEntry` would import the panel back in.
 */

/** Separator-agnostic form: forward slashes, no trailing separator. */
function normalize(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '')
}

/**
 * A path in the one form everything compares by — the same normalisation
 * {@link samePath} uses, exposed so state can be KEYED by a worktree rather
 * than only tested against one. An absent path keys as '', which is a real
 * key: it names the session's own repository, the source the drawer starts on.
 */
export function pathKey(path: string | null | undefined): string {
  return path === null || path === undefined ? '' : normalize(path)
}

/** A watcher can report a directory, or lose the name of the changed entry. */
export function affectsFile(root: string, paths: readonly string[] | null, file: string): boolean {
  if (paths === null) return true
  const windows = /^[a-z]:|^[/\\]{2}/i.test(root)
  const key = (path: string): string => windows ? normalize(path).toLowerCase() : path
  const target = key(file)
  return paths.some(path => {
    const changed = key(path)
    // A gitlink is a single row in the parent, but edits arrive as paths
    // inside its checkout (including any nested submodules).
    return target === changed || target.startsWith(`${changed}/`) || changed.startsWith(`${target}/`)
  })
}

/**
 * Whether two paths name the same place.
 *
 * `git worktree list` reports forward slashes while the session cwd arrives
 * with the platform's own, so a raw comparison reads every Windows worktree as
 * a different directory from itself. A missing side is never equal to anything
 * — the drawer asks this to decide which row is active, and "unknown" must not
 * light one up.
 */
export function samePath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a === null || a === undefined || b === null || b === undefined) return false
  return pathKey(a) === pathKey(b)
}

/**
 * Which worktree the panel is reading.
 *
 * The pin is drawer-local by construction, not by remembering to clear it: with
 * the drawer shut there is no way to see which worktree is pinned, change it,
 * or even know one is. State nobody can perceive or reach should not be able to
 * change what they see.
 *
 * Letting it survive a close is what produced a session card reading `main`
 * with a `fixture-03` worktree badge beside it — the branch came from the
 * pinned repository and the badge from the session's binding, so one row was
 * quietly describing two different places. Reopening always discarded the pin
 * anyway, so nothing was being preserved for anyone.
 *
 * @param open - whether the drawer is showing.
 * @param sourcePath - the worktree pinned in the drawer, or null to follow the session.
 * @param sessionPath - the session's own worktree: its binding, else its cwd.
 * @returns the path every fetch and the header card should be about.
 */
export function viewedPath(
  open: boolean,
  sourcePath: string | null,
  sessionPath: string | undefined,
): string | undefined {
  return open ? sourcePath ?? sessionPath : sessionPath
}

/**
 * Whether a view should say "pending" rather than show what it has.
 *
 * There are two different loads behind one flag. A worktree SWITCH empties the
 * file list first, so there is genuinely nothing to state and a confident
 * `+0 −1` would be wrong. An ordinary REFRESH — which every tick performs, via
 * `git add` and a refetch — runs over data that is still on screen and still
 * correct; the numbers are about to be replaced by nearly identical ones.
 *
 * Blanking on the raw flag treated those the same, so every tick swapped the
 * header totals for a `—` and back. Measured at 400ms, which is precisely the
 * duration that reads as a flicker rather than as a load.
 *
 * The file tree already had this rule inline. Duplicating it in the header is
 * how the header got it wrong, so it lives here now and both read it.
 *
 * @param loading - whether a fetch for this view is in flight.
 * @param fileCount - how many files the view is currently able to show.
 */
export function showsPending(loading: boolean, fileCount: number): boolean {
  return loading && fileCount === 0
}

/**
 * Whether a worktree's badge would only repeat the branch chip beside it.
 *
 * The plugin derives one from the other: a worktree it entered has the
 * binding's name as its branch VERBATIM (and legacy bindings from the
 * `wt/<name>` era derive it just as directly) — so for those, the session
 * card would print the same word twice, once as the branch chip and once as
 * the badge. A worktree made outside the plugin has no such relation, and
 * there the badge is the only thing naming the directory.
 *
 * @param branch - the branch checked out there.
 * @param name - the worktree's name, as the binding records it.
 */
export function badgeRepeatsBranch(branch: string, name: string): boolean {
  return branch.length > 0 && (branch === name || branch === `wt/${name}`)
}

/**
 * Split a name into a shrinkable head and the last segment.
 *
 * Ref names are path-shaped too (`feature/nested/deep/some-fix`, and git spells
 * them `refs/heads/...` underneath), so branches elide by the same rule as
 * directories: the leaf is what distinguishes siblings, so the leaf is what
 * survives.
 *
 * The header shows the whole path but has to give way to the totals beside it,
 * and truncating from the right would eat exactly the segment that tells two
 * worktrees apart. So the head ellipsises and the tail never does.
 *
 * Separators are preserved as they arrived: the path is shown to a human who
 * recognises their own machine's spelling, not fed back to git.
 *
 * @param path - an absolute or relative path, possibly with a trailing separator.
 * @returns the directory part including its trailing separator, and the last segment.
 */
export function splitPath(path: string): { head: string; tail: string } {
  const trimmed = path.replace(/[/\\]+$/, '')
  if (trimmed.length === 0) return { head: '', tail: path }
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (cut < 0) return { head: '', tail: trimmed }
  return { head: trimmed.slice(0, cut + 1), tail: trimmed.slice(cut + 1) }
}

/**
 * The branch checked out at a worktree, from the list already in hand.
 *
 * This is what lets a source switch repaint the header immediately. The stats
 * fetch that follows takes a `git status` and a numstat — seconds on a large
 * repository — and until it lands the panel used to claim `(no branch)`, which
 * is not a slower answer but a wrong one.
 *
 * @returns the branch, or an empty string when the path is unknown or the
 *   worktree is detached — both of which genuinely have no branch to name.
 */
export function branchOfWorktree(
  path: string | null | undefined,
  worktrees: readonly { readonly path: string; readonly branch: string }[],
): string {
  return worktrees.find(entry => samePath(entry.path, path))?.branch ?? ''
}

/**
 * The root of a worktree the list already names — its own path, spelled as
 * the LIST spells it.
 *
 * The sibling of {@link branchOfWorktree}, for the same reason: a source
 * switch installs placeholder stats until the fetch lands, and the branch
 * switcher is rendered only when the viewed root is the main worktree's
 * path. Seeded from the list, the control is there at once for a listed
 * worktree; unseeded it would pop in seconds later on a large repository.
 *
 * @returns the path, or undefined when the list does not name it — a session
 *   opened at a subdirectory, whose root is git's to report through the
 *   stats fetch. Guessing (the path itself, say) would hide the switcher for
 *   exactly that session.
 */
export function rootOfWorktree(
  path: string | null | undefined,
  worktrees: readonly { readonly path: string }[],
): string | undefined {
  return worktrees.find(entry => samePath(entry.path, path))?.path
}

/**
 * The tree a session opened, spelled the way the worktree list spells it.
 *
 * A session opened at a subdirectory of the repository is in the tree whose
 * root the host resolved for it, and every question the panel asks about
 * "the session's own tree" — the picker's active row and its own-tree dot,
 * whether a source pick clears the override or pins a third tree, whether
 * the view follows the agent across `worktree_enter` — compares against a
 * LISTED path. The raw cwd matched none of them for exactly that session.
 *
 * When the cwd IS the root, the cwd keeps its own spelling: same place either
 * way, and the mount-time stats fetch is keyed on this string, so a spelling
 * change alone would run it twice for every session header.
 *
 * @param cwd - the directory the session opened.
 * @param repoRoot - that directory's repository root as the host reports it
 *   on `worktreeStatus`; null outside a repository, undefined until it lands.
 */
export function sessionTree(cwd: string | undefined, repoRoot: string | null | undefined): string | undefined {
  if (cwd === undefined || repoRoot === null || repoRoot === undefined) return cwd
  return samePath(cwd, repoRoot) ? cwd : repoRoot
}
