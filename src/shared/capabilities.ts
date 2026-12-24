import { agentById, readsOnly, TEAM_AGENTS } from './agents'

/** These tiers describe Fleetboard integration, independently of whether a CLI is installed. */
export function capabilitiesOf(id: string) {
  const a = agentById(id)
  const integrated = ['claude', 'codex', 'gemini'].includes(id)
  const team = TEAM_AGENTS.includes(id)
  const added = id === 'antigravity' || id === 'freebuff'
  return {
    tier: id === 'shell' ? 'Shell' : integrated ? 'Integrated' : team ? 'Teams' : 'Terminal only',
    teams: team,
    prompts: integrated,
    resume: integrated && !!a?.session,
    usage: integrated,
    readOnlyPlanner: readsOnly(id),
    detail: added ? (id === 'antigravity' ? 'Teams and read-only background planning. Team restarts receive a fresh brief; exact session recovery and usage tracking are not available.' : 'Teams through the interactive CLI and MCP, subject to Freebuff concurrent-session limits. No headless background planner; team restarts receive a fresh brief. Usage tracking is not available.') : id === 'shell' ? 'Real shell terminal; no agent orchestration.' : integrated
      ? 'Teams · prompt detection · session resume · usage · read-only planning'
      : 'Real terminal. Team orchestration, prompt detection, usage and session continuity are not validated for this CLI.'
  }
}

/**
 * The newest version (major.minor) of each integrated CLI whose real screens the status model was run
 * against: the recordings in test/fixtures/casts, which show the version they were made with. Raise one
 * only after recording that version (test/tools/record.mjs) and seeing its casts pass.
 */
export const TESTED: Record<string, string> = { claude: '2.1', codex: '0.166', gemini: '0.64' }

/**
 * How the installed CLI compares with TESTED. `installed` is what its --version printed. An update can
 * redraw the prompts Fleetboard reads, so 'newer' is shown to the user; nothing is blocked on it.
 */
export function versionState(id: string, installed: string | null): 'tested' | 'newer' | 'unknown' {
  const have = /(\d+)\.(\d+)/.exec(installed ?? '')
  if (!have || !Object.hasOwn(TESTED, id)) return 'unknown'
  const [major, minor] = TESTED[id]!.split('.').map(Number) as [number, number]
  return +have[1]! > major || (+have[1]! === major && +have[2]! > minor) ? 'newer' : 'tested'
}
