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
 * Its time runs from the Lead's start to the Ready card, the clock the plan card shows: how long the
 * card then waited to be merged is the user's time. Its tokens are the sum over its members' own
 * worktrees, which no other team uses, so everything logged there is this team's. Only Claude Code's
 * logs say which folder they belong to (usage.ts spentIn); with any other CLI on the team, or a member
 * whose log is not found, the total is not known, and the record says so rather than give the part
 * that is.
 */
export async function recordTeam(s: FleetState, lead: FleetMember): Promise<void> {
  const { projectId, projectPath } = s
  const tasks = s.tasks.length
  const ms = (s.ready?.at ?? Date.now()) - lead.createdAt
  const crew = [lead, ...Object.values(s.members).filter((m) => m.leadId === lead.id)].map(({ agentId, cwd }) => ({ agentId, cwd }))
  try {
    let unknown = crew.filter((m) => m.agentId !== 'claude').map((m) => m.agentId)
    let tokens: number | null = null
    if (!unknown.length) {
      // a reviewer works in the Lead's worktree: each folder once
      const spent = await spentIn([...new Set(crew.map((m) => m.cwd))])
      unknown = crew.filter((m) => !spent[m.cwd]).map((m) => m.agentId)
      if (!unknown.length) tokens = Object.values(spent).reduce((sum, t) => sum + (t ? billed(t) : 0), 0)
    }
    unknown = [...new Set(unknown)]
    const cost = tokens === null ? `tokens unknown (${unknown.join(', ')})` : `${shortTokens(tokens)} tokens`
    journal({
      kind: 'team',
      text: `Team finished · ${tasks} task${tasks === 1 ? '' : 's'} · ${span(minutes(ms))} · ${cost}`,
      project: projectPath,
      detail: { projectId, tasks, tokens, ms, unknown }
    })
  } catch (e) {
    logError('fleet', e)
  }
}
