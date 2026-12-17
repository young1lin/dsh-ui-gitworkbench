import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const host = fileURLToPath(new URL('./src/index.ts', import.meta.url)).replaceAll('\\', '/')

export default defineConfig({
  // As in the host build, TypeScript must lower the stage-3 @Remote decorators.
  plugins: [{
    name: 'workbench-host-decorators',
    enforce: 'pre',
    async transform(source, id) {
      if (id !== host) return
      const ts = await import('typescript')
      return ts.transpileModule(source, {
        fileName: id,
        compilerOptions: { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext },
      }).outputText
    },
  }],
  test: {
    // `worktree_enter` checks worktrees out under .agents/worktrees/, each a full
    // copy of this repository — tests included. Without this exclusion a run
    // collects every worktree's copy of the suite alongside the real one, so the
    // counts multiply and a stale branch's tests are reported as if they were
    // this working tree's. `.claude/worktrees` is the symlink view Claude Code
    // keeps of the same directories, and is excluded for the same reason.
    exclude: ['**/node_modules/**', '**/lib/**', '.agents/**', '.claude/**'],
  },
})
