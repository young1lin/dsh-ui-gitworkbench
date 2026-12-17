import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { homedir } from 'node:os'
import { vi } from 'vitest'
import { GitWorkbenchService } from '../../src/index.ts'

vi.mock('@deepseek-ai/dsh-tools', () => ({ defineTool: (tool: unknown) => tool }))
vi.mock('@deepseek-ai/dsh-typert-protocol', () => ({
  Remote: () => () => {},
  TypertRemoteService: class {
    constructor(readonly ctx: unknown) {}
  },
}))
vi.mock('node:os', async importOriginal => {
  const os = await importOriginal<typeof import('node:os')>()
  return { ...os, homedir: vi.fn(os.homedir) }
})

/** Use the real service and Git subprocesses with an isolated dsh home. */
export function createTestHost(home: string, env: NodeJS.ProcessEnv = process.env) {
  vi.mocked(homedir).mockReturnValue(home)
  const cleanups: Array<() => void> = []
  const controller = new AbortController()
  const host = new GitWorkbenchService({
    effect: (setup: () => () => void) => cleanups.push(setup()),
    inject() {}, tools: { register() {} }, events: { on() {} },
    subprocess: {
      spawn(request: { argv: string[]; cwd: string; signal: AbortSignal; env: NodeJS.ProcessEnv }) {
        const [file, ...args] = request.argv
        const child = spawn(file, args, {
          cwd: request.cwd, signal: request.signal, env: { ...env, ...request.env },
          stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
        })
        return {
          stdout: child.stdout, stderr: child.stderr,
          done: once(child, 'close').then(([exitCode, signal]) => ({ exitCode, signal })),
        }
      },
    },
  } as unknown as ConstructorParameters<typeof GitWorkbenchService>[0])
  return {
    host, signal: controller.signal,
    dispose() {
      controller.abort()
      for (const cleanup of cleanups.reverse()) cleanup()
      vi.mocked(homedir).mockReset()
    },
  }
}
