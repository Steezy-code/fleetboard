import { agentById } from '@shared/agents'
import type { AgentAvailability, AgentDef } from '@shared/types'

// Whether an agent CLI is ready to be given work, for the home screen and the empty board. Installed is
// not enough: a CLI that has never been signed in starts, asks how to sign in, and the first team the
// user starts stalls on a question nobody is looking at. Finding that out on the home screen, with the one step
// that fixes it, is the difference between a first goal that works and one that quietly does not.

/** The agents the home screen always lists, installed or not: the ones teams are built for. */
export const MAIN_AGENTS = ['claude', 'codex', 'gemini', 'antigravity', 'freebuff']

export interface SignIn {
  signedIn: boolean
  account?: string
}

export type Readiness =
  | { state: 'scanning' }
  | { state: 'ready'; detail: string }
  /** installed, with no sign-in found: run it once in a terminal */
  | { state: 'signin'; detail: string; command: string }
  | { state: 'missing'; detail: string; command?: string; homepage?: string }
  | { state: 'broken'; detail: string }

/**
 * `found`: what agent detection said (undefined while it has not answered yet). `signIn`: what the
 * CLI's own files say, for the CLIs Fleetboard knows how to read; undefined means it can't tell, and
 * an installed CLI it can't read is taken at its word rather than flagged.
 */
export function readinessOf(def: AgentDef, found: AgentAvailability | undefined, signIn: SignIn | undefined): Readiness {
  if (!found) return { state: 'scanning' }
  if (!found.path) return { state: 'missing', detail: 'Not installed', command: def.install, homepage: def.homepage }
  if (found.problem) return { state: 'broken', detail: `Installed, but it does not run: ${found.problem}` }
  const version = found.version?.replace(/^v(?=\d)/, '').replace(new RegExp(`^${def.name}\\s*`, 'i'), '')
  if (signIn && !signIn.signedIn) return { state: 'signin', detail: 'Installed, no sign-in found', command: def.bin }
  return { state: 'ready', detail: [signIn?.account, version].filter(Boolean).join(' · ') || 'Installed' }
}

/** What keeps the agent that the bar starts from starting. */
export type Trouble =
  | { kind: 'missing'; agent: AgentDef }
  | { kind: 'broken'; agent: AgentDef; why: string }
  /** not installed, and `instead`, which teams are built for, works */
  | { kind: 'other'; agent: AgentDef; instead: AgentDef }

const runs = (a: AgentAvailability | undefined) => !!a?.path && !a.problem

/** `agents`: what agent detection said, empty while it has not. `bar`: the agent that the command bar starts. */
export function agentTrouble(agents: AgentAvailability[], bar: string): Trouble | null {
  // an agent of the user's own (customAgents) is not among those that are looked for
  const own = agents.find((a) => a.id === bar)
  if (!own || runs(own)) return null
  const agent = agentById(bar)!
  if (own.path) return { kind: 'broken', agent, why: own.problem! }
  const instead = MAIN_AGENTS.find((id) => runs(agents.find((a) => a.id === id)))
  return instead ? { kind: 'other', agent, instead: agentById(instead)! } : { kind: 'missing', agent }
}

/**
 * The install line, where it is one for the shell of a plain terminal here.
 * ponytail: goes by the end of the two lines in AGENTS that are for one shell only, and takes Windows for
 * PowerShell and everything else for a shell like bash. A third kind of line needs a field of its own there.
 */
export const lineFor = (agent: AgentDef, win: boolean) => (agent.install?.endsWith(win ? '| bash' : '| iex') ? undefined : agent.install)

/** What "Check again" found. */
export function foundLine(agents: AgentAvailability[], bar: string): string {
  const t = agentTrouble(agents, bar)
  if (t?.kind === 'broken') return `Found ${t.agent.name}, but it does not run.`
  if (t?.kind === 'missing') return `${t.agent.name} is still not found. If you have just installed it, restart Fleetboard: it reads your PATH only when it starts.`
  return `Found ${(t?.instead ?? agentById(bar))?.name ?? bar}.`
}
