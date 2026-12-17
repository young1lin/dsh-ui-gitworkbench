/** Enough to open a verified checkout while the full branch lists load. */
export type ModuleEntry =
  | { kind: 'module'; root: string; head: string; branch: string; hasManifest: boolean }
  | { kind: 'file' }
  | { kind: 'unavailable' }

/** Paths are relative to the top-level workbench, even for nested gitlinks.
 * Empty object IDs denote a missing side. A null target includes local edits. */
export interface SubmoduleRange {
  readonly path: string
  readonly base: string
  readonly target: string | null
}

/** Omit file to list names. A selected filename is relative to the submodule. */
export interface SubmoduleRequest extends SubmoduleRange {
  readonly file?: string
}

export interface SubmoduleFile {
  readonly path: string
  readonly status: string
  readonly submodule?: SubmoduleRange
}

export type SubmoduleResult =
  | { kind: 'files'; files: readonly SubmoduleFile[] }
  | { kind: 'diff'; diff: string }
  | { kind: 'binary' | 'tooLarge' | 'unavailable' }
