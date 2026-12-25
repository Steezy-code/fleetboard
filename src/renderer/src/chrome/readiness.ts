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

/** What is between an empty board and a first goal. */
export type Trouble =
  /** none of the main agents is installed; `agent` is the one to install */
  | { kind: 'missing'; agent: AgentDef }
  | { kind: 'broken'; agent: AgentDef; why: string }
  /** the one the bar starts is not installed, and `instead` is */
  | { kind: 'other'; agent: AgentDef; instead: AgentDef }

const def = (id: string) => agentById(id)!
const runs = (a: AgentAvailability | undefined) => !!a?.path && !a.problem

/** Whether the bar can start its agent, as far as the app knows: it may still look, and it does not look for one of the user's own. */
export function barStarts(agents: AgentAvailability[], bar: string): boolean {
  const own = agents.find((a) => a.id === bar)
  return !own || runs(own)
}

/** `agents`: what agent detection said, empty while it has not. `bar`: the agent that the command bar starts. */
export function agentTrouble(agents: AgentAvailability[], bar: string): Trouble | null {
  // an agent of the user's own (customAgents) is not among those that are looked for
  if (!agents.some((a) => a.id === bar)) return null
  const main = [bar, ...MAIN_AGENTS].flatMap((id) => agents.find((a) => a.id === id) ?? [])
  const broken = main.find((a) => a.path && a.problem)
  const working = main.find(runs)
  if (broken && (broken.id === bar || !working || working.id === bar)) return { kind: 'broken', agent: def(broken.id), why: broken.problem! }
  if (!working) return { kind: 'missing', agent: def('claude') }
  return working.id === bar ? null : { kind: 'other', agent: def(bar), instead: def(working.id) }
}

/** What "Check again" found. */
export function foundLine(agents: AgentAvailability[], bar: string): string {
  const t = agentTrouble(agents, bar)
  if (t?.kind === 'broken') return `Found ${t.agent.name}, but it does not run.`
  if (t?.kind === 'missing') return 'Still none found. If you have just installed one, restart Fleetboard: it reads your PATH only when it starts.'
  const names = [...new Set([bar, ...MAIN_AGENTS])].filter((id) => runs(agents.find((a) => a.id === id))).map((id) => def(id).name)
  return `Found ${new Intl.ListFormat('en').format(names)}.`
}
