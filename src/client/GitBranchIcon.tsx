import type { ReactNode } from 'react'

/**
 * Octicons `git-branch` (MIT): Git's own fork glyph — a line that leaves the
 * trunk at one node and ends at another. The shape the drawer puts wherever it
 * NAMES the workbench: the shell's guide entry and its context-menu item.
 * `BranchSwitcher.tsx` draws the same path in front of a branch name.
 */
export const GIT_BRANCH_PATH = 'M9.5 3.25a2.25 2.25 0 1 1 3 2.122V6A2.5 2.5 0 0 1 10 8.5H6a1 1 0 0 0-1 1v1.128a2.251 2.251 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.5 0v1.836A2.493 2.493 0 0 1 6 7h4a1 1 0 0 0 1-1v-.628A2.25 2.25 0 0 1 9.5 3.25Zm-6 0a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Zm8.25-.75a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5ZM4.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Z'

/**
 * The shell-facing form of the glyph. The guide page and the context menu take
 * a `ComponentType<IconProps>` — a square `size` and a placement `className`,
 * colour riding currentColor — and the guide draws its cube placeholder for an
 * entry that supplies none. The props are spelled out rather than imported:
 * the harness packages are `import type`-only here and absent from a local
 * typecheck, and this shape is what their `IconProps` is.
 * @param props - `size` is the square edge in px, 18 when the host sends none;
 *                `className` is layout placement only.
 * @returns the glyph as a filled SVG over a 16-unit viewBox.
 */
export function GitBranchIcon({ size = 18, className }: { size?: number | undefined; className?: string | undefined }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" className={className} aria-hidden="true" focusable="false">
      <path d={GIT_BRANCH_PATH} />
    </svg>
  )
}
