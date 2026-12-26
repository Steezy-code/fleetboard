import type { FleetMember, FleetState } from '@shared/fleet'
import { shortTokens } from '@shared/estimate'
import { minutes, span } from '@shared/live'
import { billed } from '@shared/spend'
import { logError } from './errors'
import { append as journal } from './journal'
import { spentIn } from './usage'

// One Night log line per merged team: how many tasks, how long, and what it spent. The plan card's
// estimate (shared/estimate.ts) is made from these.

/**
 * Record a team that has just been merged. Everything about the team is read before the first await:
 * the caller takes it apart straight after, and does not wait for this. Never throws.
 *
 * Its time is wall clock from the Lead's start to the Ready card, as on the plan card: waits for the
 * user on the way (prompts, questions, pauses, the app closed) are in it, only the wait for the merge
 * is not. Its tokens are what its members' own worktrees logged in that same time: a Lead sent back to
 * work may still be at it when its first card is merged, and that work is in neither. Only Claude
 * Code's logs say which folder they belong to (usage.ts spentIn); with any other CLI on the team, or a
 * member whose log is not found, the total is not known, and the record says so rather than give the
 * part that is. A member whose console could not be started, or was closed before it had, spent nothing.
 *
 * Tasks are the last plan's, while time and tokens are the whole team's: they belong together only
 * for a team that planned once and made one Ready card, so both are counted here (estimate.ts pastTeams).
 */
export async function recordTeam(s: FleetState, lead: FleetMember): Promise<void> {
  const { projectId, projectPath } = s
  const tasks = s.tasks.length
  const { plans = 0, cards = 0 } = lead
  const since = lead.createdAt
  const until = s.ready?.at ?? Date.now()
  const ms = until - since
  const crew = [lead, ...Object.values(s.members).filter((m) => m.leadId === lead.id && !m.neverRan)].map(({ agentId, cwd }) => ({ agentId, cwd }))
  try {
    let unknown = crew.filter((m) => m.agentId !== 'claude').map((m) => m.agentId)
    let tokens: number | null = null
    if (!unknown.length) {
      // a reviewer works in the Lead's worktree: each folder once
      const spent = await spentIn([...new Set(crew.map((m) => m.cwd))], { since, until })
      unknown = crew.filter((m) => !spent[m.cwd]).map((m) => m.agentId)
      if (!unknown.length) tokens = Object.values(spent).reduce((sum, t) => sum + (t ? billed(t) : 0), 0)
    }
    unknown = [...new Set(unknown)]
    const cost = tokens === null ? `tokens unknown (${unknown.join(', ')})` : `${shortTokens(tokens)} tokens`
    const again = [plans > 1 ? `planned ${plans} times` : '', cards > 1 ? `${cards} Ready cards` : '']
    journal({
      kind: 'team',
      text: ['Team finished', `${tasks} task${tasks === 1 ? '' : 's'}`, span(minutes(ms)), cost, ...again].filter(Boolean).join(' · '),
      project: projectPath,
      detail: { projectId, tasks, tokens, ms, unknown, plans, cards }
    })
  } catch (e) {
    logError('fleet', e)
  }
}
