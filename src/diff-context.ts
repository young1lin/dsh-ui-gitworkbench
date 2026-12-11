/** Shared reading context for Git patches and the official inline merge fold. */
export const DIFF_CONTEXT_LINES = 8
export const DIFF_CONTEXT_ARG = `--unified=${DIFF_CONTEXT_LINES}`

/**
 * Pin every per-file diff to the short submodule form. A gitlink is ONE file
 * entry, and the side pane aligns on the single full-context hunk `-U1000000`
 * emits for it. A repository configured `diff.submodule=diff` (or `log`) makes
 * `git diff -- <gitlink>` recurse into the submodule and emit many hunks across
 * many inner files; `alignRows` refuses that shape and the throw, raised in a
 * render memo with no error boundary above it, blanks the whole app. The short
 * form keeps the gitlink's diff to its one `Subproject commit` hunk regardless
 * of the reader's config.
 */
export const SUBMODULE_SHORT_ARG = '--submodule=short'
