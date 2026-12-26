import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { IS_WIN, defaultShell, findExecutable, normalizePathKey, withoutGuard } from './platform'

const run = promisify(execFile)

let cached: Record<string, string> | null = null

/**
 * The environment of the user's login shell. A desktop launcher often starts the app without the PATH
 * that mise / nvm / ~/.local/bin add, so agents would not be found. We read it once from `$SHELL -lic`.
 * (Windows has no login shell: apps get the user's full environment already.)
 */
/** the read in flight: callers that ask meanwhile share it rather than each start a login shell */
let reading: Promise<Record<string, string>> | null = null

export function loginEnv(): Promise<Record<string, string>> {
  if (cached) return Promise.resolve(cached)
  reading ??= readLoginEnv().finally(() => {
    reading = null
  })
  return reading
}

async function readLoginEnv(): Promise<Record<string, string>> {
  const shell = process.env.SHELL || '/bin/bash'
  const base = withoutGuard(normalizePathKey({ ...process.env } as Record<string, string>))
  if (!IS_WIN) try {
    const { stdout } = await run(shell, ['-lic', 'env -0'], { timeout: 6000, maxBuffer: 4 * 1024 * 1024 })
    for (const entry of stdout.split('\0')) {
      const i = entry.indexOf('=')
      if (i > 0) base[entry.slice(0, i)] = entry.slice(i + 1)
    }
  } catch {
    // fall back to the process env
  }
  // Launched from inside a Claude Code session (or another agent), the parent's session variables
  // would leak into every console and change how those CLIs behave. Start them clean.
  // (Not where an administrator points Gemini CLI at its system settings: that is configuration.)
  for (const k of Object.keys(base))
    if (/^(CLAUDECODE|CLAUDE_CODE_|CODEX_SANDBOX|GEMINI_CLI_)/.test(k) && !/^GEMINI_CLI_SYSTEM_(SETTINGS|DEFAULTS)_PATH$/.test(k)) delete base[k]
  base.TERM = 'xterm-256color'
  base.COLORTERM = 'truecolor'
  base.TERM_PROGRAM = 'Fleetboard'
  delete base.ELECTRON_RUN_AS_NODE
  // the app's own dev and test switches: never a console's
  delete base.ELECTRON_RENDERER_URL
  delete base.FLEETBOARD_DEVTOOLS
  delete base.FB_BENCH
  delete base.ELECTRON_NO_ATTACH_CONSOLE
  cached = base
  return base
}

export const shellPath = () => defaultShell(cached ?? process.env)

/**
 * The environment the user's CLIs run with, once the login shell has been read (the app reads it at
 * start): where CLAUDE_CONFIG_DIR and CODEX_HOME point for them, which a desktop launcher's own
 * environment often does not say.
 */
export const userEnv = (): Record<string, string | undefined> => cached ?? process.env

/** Where an executable is, searched on the login PATH like a shell does (no `which` program needed). */
export async function which(bin: string): Promise<string | null> {
  if (bin === '$SHELL') return shellPath()
  return findExecutable(bin, await loginEnv())
}
