import { spawn } from 'node:child_process'
import type { AgentAvailability } from '@shared/types'
import { AGENTS } from '@shared/agents'
import { stripAnsi } from '@shared/ansi'
import type { MainContext } from './context'
import { loginEnv, which } from './env'
import { GUARDED, IS_WIN, launch, launchOptions } from './platform'
import { endTree } from './suspend'

let cache: AgentAvailability[] | null = null

/** Of what a CLI printed as it failed, the line that names the error, else the first one. */
function errorLine(printed: string): string | undefined {
  const lines = stripAnsi(printed).split('\n').map((l) => l.trim()).filter(Boolean)
  const line = lines.find((l) => /^\w*error\b/i.test(l)) ?? lines[0]
  return line && line.length > 160 ? line.slice(0, 159) + '…' : line
}

/**
 * The first line of `<bin> --version`, or null, with why when it failed: a CLI that fails or hangs must
 * not hold up the agent list.
 */
export async function probeVersion(bin: string, timeoutMs = 4000): Promise<Pick<AgentAvailability, 'problem'> & { version: string | null }> {
  try {
    const env = { ...(await loginEnv()), ...GUARDED }
    const l = launch(bin, ['--version'], env)
    return await new Promise((resolve) => {
      // detached on POSIX (its own process group), so that giving up ends whatever it started too
      const child = spawn(l.file, l.args, { env, detached: !IS_WIN, stdio: ['ignore', 'pipe', 'pipe'], ...launchOptions(l) })
      // first: a spawn that is out of file handles (EMFILE) gives a child with no stdout, and says why in this event
      child.on('error', (e) => done(null, e.message))
      let out = ''
      let err = ''
      const done = (version: string | null, problem?: string) => {
        clearTimeout(timer)
        resolve({ version, ...(problem ? { problem } : {}) })
      }
      const timer = setTimeout(() => {
        // On Windows not one that has ended, and only left something that holds its output open: its number may
        // be another's by now. What it left runs on then, as before. Elsewhere it is the number of its group,
        // which stays while any of that runs
        if (!IS_WIN || (child.exitCode === null && child.signalCode === null)) void endTree(child.pid)
        done(null)
      }, timeoutMs)
      child.stdout?.on('data', (d) => out.length < 4096 && (out += d))
      child.stderr?.on('data', (d) => err.length < 4096 && (err += d))
      child.on('close', (code, signal) => {
        if (code === 0) done(out.trim().split('\n')[0]!.trim().slice(0, 60) || null)
        else done(null, errorLine(err) ?? errorLine(out) ?? `it ended with ${signal ?? `code ${code}`} and no message`)
      })
    })
  } catch (e) {
    return { version: null, problem: (e as Error).message }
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
  await Promise.all(all.filter((a) => a.path && a.id !== 'shell').map(async (a) => Object.assign(a, await probeVersion(a.path!))))
  cache = all
  return all
}

export function register(ctx: MainContext) {
  ctx.ipc.handle('agents:detect', (_e, force?: boolean) => detectAgents(force))
}
