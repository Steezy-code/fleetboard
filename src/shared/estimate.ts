// What a plan is likely to cost, from what the user's own finished teams cost. Pure: main/teamrecord.ts
// writes a record per merged team, the plan card shows this. It is only ever a line of text: nothing
// waits on it, and with too little to go on there is no line.

/** one finished team; `tokens` as shared/spend.ts bills them (cache reads left out), null when not known */
export interface PastTeam {
  tasks: number
  tokens: number | null
  ms: number
}

export interface Estimate {
  /** null when too few of the teams had a token count */
  tokens: [low: number, high: number] | null
  ms: [low: number, high: number]
  /** how many past teams it was made from */
  basedOn: number
}

/** fewer past teams than this say nothing worth showing */
const MIN_TEAMS = 3
/** older teams than the last this many are left out: agents and habits change */
const MAX_TEAMS = 20

/**
 * The value `p` (0 to 1) of the way through the sorted values, with linear interpolation between the
 * two closest ranks: rank p * (n - 1), counted from 0. The same as a spreadsheet's PERCENTILE.INC.
 */
export function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  const rank = p * (sorted.length - 1)
  const below = sorted[Math.floor(rank)]!
  const above = sorted[Math.ceil(rank)]!
  return below + (above - below) * (rank - Math.floor(rank))
}

/**
 * The middle half (25th to 75th percentile) of what a task cost in past teams, times this plan's
 * tasks. `history` is newest first. A team with no tasks has no cost per task, so it is ignored.
 *
 * With enough teams whose tokens are known, both figures come from those teams, so that the one number
 * of teams on the line is true of both. With fewer, the time alone, from every team.
 */
export function estimate(history: PastTeam[], tasks: number): Estimate | null {
  const timed = history.filter((t) => t.tasks > 0)
  const known = timed.filter((t) => t.tokens !== null)
  const withTokens = known.length >= MIN_TEAMS
  const teams = (withTokens ? known : timed).slice(0, MAX_TEAMS)
  if (teams.length < MIN_TEAMS || !(tasks > 0)) return null
  const range = (of: (t: PastTeam) => number): [number, number] => {
    const perTask = teams.map((t) => of(t) / t.tasks)
    return [percentile(perTask, 0.25) * tasks, percentile(perTask, 0.75) * tasks]
  }
  return { tokens: withTokens ? range((t) => t.tokens!) : null, ms: range((t) => t.ms), basedOn: teams.length }
}

/** More than any team has had. A record past one of these is not a team's: a damaged line, or a clock that jumped. */
const MOST = { tasks: 1000, tokens: 1e9, ms: 365 * 86_400_000 }

/**
 * The teams in a list of Night log entries, in its order. A team that planned more than once, or was
 * sent back to work after a Ready card, is left out: what it cost is not the cost of the tasks in its
 * last plan, which are the only ones recorded. So is a record that cannot be true.
 */
export function pastTeams(entries: { kind: string; detail?: Record<string, unknown> }[]): PastTeam[] {
  const upTo = (v: unknown, most: number): v is number => typeof v === 'number' && v >= 0 && v <= most
  return entries.flatMap(({ kind, detail }) => {
    if (kind !== 'team' || !detail) return []
    const { tasks, tokens, ms, plans, cards } = detail
    return plans === 1 && cards === 1 && upTo(tasks, MOST.tasks) && Number.isInteger(tasks) && (tokens === null || upTo(tokens, MOST.tokens)) && upTo(ms, MOST.ms) ? [{ tasks, tokens, ms }] : []
  })
}

/** Two significant figures: 1240000 is ['1.2', 'M']. */
function short(n: number): [figure: string, unit: string] {
  const r = Number(n.toPrecision(2))
  const [size, unit] = r >= 1e6 ? [1e6, 'M'] : r >= 1e3 ? [1e3, 'K'] : [1, '']
  const v = r / size
  return [unit && v < 10 ? v.toFixed(1) : String(v), unit]
}

/** "6.5K" */
export const shortTokens = (n: number) => short(n).join('')

/** "1.2–2.0M", "850K–1.2M", or "1.2M" when both ends round to the same */
function tokenRange([low, high]: [number, number]): string {
  const [a, b] = [shortTokens(low), shortTokens(high)]
  if (a === b) return a
  return `${short(low)[1] === short(high)[1] ? short(low)[0] : a}–${b}`
}

/** whole minutes, and never none */
function minuteRange(ms: [number, number]): string {
  const [a, b] = ms.map((x) => Math.max(1, Math.round(x / 60_000)))
  return a === b ? `${a}` : `${a}–${b}`
}

/** "Likely 1.2–2.0M tokens, 20–35 min (from your last 5 teams)", or without the tokens */
export const estimateLabel = (e: Estimate) => `Likely ${e.tokens ? `${tokenRange(e.tokens)} tokens, ` : ''}${minuteRange(e.ms)} min (from your last ${e.basedOn} teams)`

/** What the line leaves out: which teams it means, what its time covers, and why there are no tokens. */
export const estimateNote = (e: Estimate) =>
  [
    `An estimate, from teams merged from their Ready card in the last 30 days, in any project, that planned once and finished once${e.tokens ? ', and whose tokens are known' : ''}.`,
    'It is the middle half of what those teams took per task, times the tasks in this plan, as if tasks run one after another.',
    'Time runs from the start to the Ready card, including waits for you.',
    e.tokens ? 'Cache reads are not counted.' : 'Tokens are not shown: fewer than three of those teams had token counts Fleetboard could read.'
  ].join(' ')
