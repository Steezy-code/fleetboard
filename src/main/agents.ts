import { execFile } from 'node:child_process'
import type { AgentAvailability } from '@shared/types'
import { AGENTS } from '@shared/agents'
import type { MainContext } from './context'
import { loginEnv, which } from './env'
import { killTree, launch, launchOptions } from './platform'

let cache: AgentAvailability[] | null = null

/** The first line of `<bin> --version`, or null: a CLI that fails or hangs must not hold up the agent list. */
export async function probeVersion(bin: string, timeoutMs = 4000): Promise<string | null> {
  try {
    const env = await loginEnv()
    const l = launch(bin, ['--version'], env)
    return await new Promise((resolve) => {
      const child = execFile(l.file, l.args, { env, ...launchOptions(l) }, (err, out) => {
        clearTimeout(timer)
        resolve(err ? null : String(out).trim().split('\n')[0]!.trim().slice(0, 60) || null)
      })
      // not execFile's own timeout: that ends only the wrapper (cmd.exe), and then waits for what it started
      const timer = setTimeout(() => {
        killTree(child.pid)
        resolve(null)
      }, timeoutMs)
    })
  } catch {
    return null
  }
}

export async function detectAgents(force = false): Promise<AgentAvailability[]> {
  if (cache && !force) return cache
  const all = await Promise.all(
    AGENTS.map(async (a) => {
      const p = await which(a.bin)
      return { id: a.id, path: p } as AgentAvailability
    })
  )
  // Versions only for installed agents, in the background of this call.
  await Promise.all(all.filter((a) => a.path && a.id !== 'shell').map(async (a) => (a.version = await probeVersion(a.path!))))
  cache = all
  return all
}

export function register(ctx: MainContext) {
  ctx.ipc.handle('agents:detect', (_e, force?: boolean) => detectAgents(force))
}
