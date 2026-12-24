// Lead/worker teams: shared shapes between the fleet core (main) and the board (renderer).

import type { Charter } from './charter'
import type { CheckRun, DoneWhenCheck, LiveDiff } from './live'
import { covers, norm } from './mergeReview'

export type FleetRole = 'lead' | 'worker' | 'reviewer'

export interface FleetMember {
  /** console (board node) id */
  id: string
  role: FleetRole
  name: string
  agentId: string
  projectId: string
  /** the lead this member reports to (workers, reviewers) */
  leadId?: string
  task?: string
  owns?: string[]
  doneWhen?: string
  /** working directory; a git worktree for leads and workers */
  cwd: string
  branch?: string
  status: 'starting' | 'working' | 'reported' | 'merged' | 'closed'
  report?: string
  createdAt: number
  /** when its console last printed anything, stamped coarsely (main/live.ts): silence is what a stall is */
  lastOutputAt?: number
  /** a worker's uncommitted work in its worktree, sampled while it works (main/live.ts) */
  diff?: LiveDiff
  /** a Lead's: the commit its integration branch started from, what Ready's counts and fleet:diff are measured against */
  base?: string
}

export interface FleetTask {
  id: string
  title: string
  owner?: string
  status: 'todo' | 'doing' | 'review' | 'done' | 'blocked'
  note?: string
  /** first taken up (live.stampTask) */
  startedAt?: number
  /** handed in or stuck; cleared if it goes back to doing */
  endedAt?: number
  /** minutes the Lead expected it to take, from fleet_plan */
  estimate?: number
  /** files or folders the Lead means it to own, from fleet_plan; a worker's own `owns` is what counts once it has one */
  owns?: string[]
}

export interface FleetMessage {
  id: string
  from: string
  to: string
  kind: 'goal' | 'brief' | 'message' | 'report' | 'answer' | 'system'
  text: string
  at: number
  delivered: boolean
}

export interface FleetAsk {
  id: string
  from: string
  question: string
  options: string[]
  /** one short trade-off per option (same order), when the lead gave them */
  notes?: string[]
  /** the option the lead would pick */
  recommended?: number
  at: number
  answer?: string
}

export interface FleetReady {
  leadId: string
  branch: string
  summary: string
  commits: number
  files: string[]
  /** the commit the card describes, and the one Merge merges: the Lead stays on and may commit again */
  head?: string
  /** lines added / removed per file */
  stat?: { path: string; add: number; del: number }[]
  /** what the lead checked before finishing ("typecheck and 48 tests pass"), in its words */
  verified?: string
  /** Observed evidence frozen with this Ready card, never supplied by an agent. */
  evidence?: { command: string; run: CheckRun }
  at: number
  /** the repo has an origin remote, so the branch can become a pull request */
  hasRemote?: boolean
  /** set once the user opened a PR from the Ready card */
  prUrl?: string
}

export interface FleetState {
  projectId: string
  projectPath: string
  members: Record<string, FleetMember>
  tasks: FleetTask[]
  messages: FleetMessage[]
  asks: FleetAsk[]
  ready: FleetReady | null
  /** what the current job was agreed to be; absent on a board saved before charters, or one started without */
  charter?: Charter
  /** the charter's done-when, run in the Lead's worktree as the work lands: progress, not part of what was agreed */
  check?: DoneWhenCheck
  /** where the project sits inside its repo (`apps/web/`), when it is opened at a sub-folder */
  repoPrefix?: string
}

/**
 * Folders a worktree gets as links to the user's checkout, so a worker has the installed dependencies
 * without a copy. Only node_modules: npm replaces the link rather than writing through it, where pip
 * would install into the user's own .venv and outlive the team.
 */
export const LINKED_DIRS = ['node_modules'] as const

/**
 * Dependency folders that are never a worker's work, so staging and the live diff leave them out by
 * name: a folder-only gitignore pattern (`node_modules/`) does not match a link. Left out only while
 * the repo tracks nothing under them, so a committed Go or PHP vendor/ is still saved.
 */
export const HEAVY_DIRS = ['node_modules', '.venv', 'venv', 'vendor'] as const

export const emptyFleet = (projectId: string, projectPath: string): FleetState => ({
  projectId,
  projectPath,
  members: {},
  tasks: [],
  messages: [],
  asks: [],
  ready: null
})

export interface Overlap {
  file: string
  /** ids of every task that claims it */
  tasks: string[]
}

/** An ownership entry as a path from the repo root; the root itself (`.`, `/`) is every file. */
const claimPath = (raw: string) => {
  const p = norm(norm(raw.trim()).replace(/^\/+/, ''))
  return p === '' || p === '.' ? '**' : p
}

/**
 * The paths more than one task claims: the same path, or one beneath a folder (or matching a glob)
 * that another claims. An entry means here what it means to the merge review (`covers`), except that
 * case counts everywhere but Windows.
 *
 * ponytail: a glob is matched against the other entries as written, never against the repo's files,
 * so two globs that only partly intersect (`src/a*` and `src/*.ts`) or a bare `*.ts` against a folder
 * go unnoticed. Expand them over `git ls-files` if Leads turn out to plan in globs.
 */
export function overlaps(tasks: { id: string; files: string[] }[], platform: string): Overlap[] {
  const fold = platform === 'win32'
  const claims = tasks.map((t) => ({ id: t.id, paths: t.files.filter((f) => f.trim()).map(claimPath) }))
  const seen = new Map<string, Overlap>()
  for (const file of claims.flatMap((c) => c.paths)) {
    const key = fold ? file.toLowerCase() : file
    if (!seen.has(key)) seen.set(key, { file, tasks: claims.filter((c) => c.paths.some((p) => covers(file, p, fold))).map((c) => c.id) })
  }
  return [...seen.values()].filter((o) => o.tasks.length > 1)
}

/** What the open tasks on the plan claim: what the worker on it was given, or what the Lead planned before there is one. */
export function planClaims(tasks: FleetTask[], members: Record<string, FleetMember>): { id: string; files: string[] }[] {
  return tasks.flatMap((t, i) => {
    const w = t.owner ? members[t.owner] : undefined
    // work that has landed is in the branch the next worker starts from, so it is not in anyone's way
    if (t.status === 'done' || w?.status === 'merged') return []
    return [{ id: `task ${i + 1}`, files: (w && w.status !== 'closed' ? w.owns : t.owns) ?? [] }]
  })
}

/** The files fleet_plan names for its i-th task. The argument comes from a model, so any shape may arrive. */
export function plannedOwns(owns: unknown, i: number): string[] {
  const mine: unknown = Array.isArray(owns) ? owns[i] : undefined
  return (Array.isArray(mine) ? mine : [mine]).filter((f): f is string => typeof f === 'string')
}

const capped = (lines: string[], max: number) => (lines.length > max ? [...lines.slice(0, max), `and ${lines.length - max} more`] : lines)
const bothOwn = (o: Overlap) => `${o.tasks.length === 2 ? 'both' : 'all'} own ${o.file}`

/** The plan card's lines, one per shared file. */
export const overlapLines = (found: Overlap[]) => capped(found.map((o) => `${o.tasks.length} tasks ${bothOwn(o)}`), 3)

/** The same, for the Lead: added to a tool result, or nothing when nothing overlaps. It is advice; no call is refused over it. */
export function overlapNote(found: Overlap[]): string {
  if (!found.length) return ''
  const lines = found.map((o) => `${o.tasks.slice(0, -1).join(', ')} and ${o.tasks.at(-1)} ${bothOwn(o)}`)
  return `\nOverlapping ownership, which can conflict at merge:\n${capped(lines, 10).map((l) => `- ${l}`).join('\n')}\nPlease re-split the work or run it in sequence, or say why the overlap is intended.`
}
