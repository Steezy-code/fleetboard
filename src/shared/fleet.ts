// Lead/worker teams: shared shapes between the fleet core (main) and the board (renderer).

import type { Charter } from './charter'
import type { CheckRun, DoneWhenCheck, LiveDiff } from './live'
import { norm, type Risk } from './mergeReview'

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
  /** a Lead's: how many times it has set the plan, and how many Ready cards it has made (main/teamrecord.ts) */
  plans?: number
  cards?: number
  /** its console could not be started, so nothing ever ran in it */
  neverRan?: boolean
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

/** The team a member is on, by its Lead's id. */
export const teamIdOf = (m: Pick<FleetMember, 'id' | 'role' | 'leadId'>): string | null => (m.role === 'lead' ? m.id : (m.leadId ?? null))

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
  /** what in the diff deserves a second look (mergeReview.riskFlags), worked out once, when the card is made */
  risks?: Risk[]
  /** the diff could not be read in full, so no rows does not mean nothing is there */
  risksPartial?: boolean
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

/** fleet:startLead */
export interface StartLeadRequest {
  projectId: string
  projectPath: string
  goal: string
  agentId?: string
  /** short display name (playbooks pass one; the goal is the full brief) */
  title?: string
  /** what the user agreed the job is; without one the Lead is given `goal` as typed */
  charter?: Charter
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

const MAX_ENTRIES = 50
const MAX_ENTRY = 300
/** tasks one forecast looks at, and the steps it spends matching globs (well under a second): both far beyond a real plan */
const MAX_TASKS = 200
const MAX_STEPS = 10_000_000

/**
 * Entries come from a model and are compared in the main process and on every card, so there is a
 * limit to them. One over the length is dropped, not cut: a shortened path names a different file.
 */
export const withinLimits = (files: string[]) => files.filter((f) => f.trim() && f.length <= MAX_ENTRY).slice(0, MAX_ENTRIES)

/** How many entries that name something `withinLimits` drops, for the Lead to be told. */
export const ignoredEntries = (files: string[]) => files.filter((f) => f.trim()).length - withinLimits(files).length

/** An ownership entry as a path from the repo root; the root itself (`.`, `/`) is every file. */
const claimPath = (raw: string) => {
  const p = norm(norm(raw.trim()).replace(/\/{2,}/g, '/').replace(/^\//, ''))
  return p === '' || p === '.' ? '**' : p
}

/** A glob as `coversPath` takes it: a name of only stars is `**`, and one with no slash matches at any depth. */
export function globSegments(glob: string): string[] {
  const names = glob.split('/').map((n) => (/^\*{2,}$/.test(n) ? '**' : n.replace(/\*+/g, '*')))
  if (names.length === 1) names.unshift('**')
  return names.filter((n, i) => n !== '**' || names[i - 1] !== '**')
}

/** One name against one name: `*` is any run of characters, `?` any one. Only the last `*` is ever retried. */
function nameMatches(glob: string, name: string, work: { left: number }): boolean {
  let g = 0
  let star = -1
  let from = 0
  for (let n = 0; n < name.length; ) {
    work.left--
    if (glob[g] === '*') {
      star = g++
      from = n
    } else if (g < glob.length && (glob[g] === name[n] || glob[g] === '?')) {
      g++
      n++
    } else if (star >= 0) {
      g = star + 1
      n = ++from
    } else return false
  }
  while (glob[g] === '*') g++
  return g === glob.length
}

/**
 * Does the glob match this path, or a folder it is in? What `covers` answers, without its regex:
 * that one backtracks, and a glob made for it can hold the app up for minutes. The same walk as
 * `nameMatches`, a folder at a time: only the last `**` is ever retried.
 */
export function coversPath(glob: string[], path: string[], work: { left: number }): boolean {
  let p = 0
  let star = -1
  let from = 0
  for (let g = 0; g < glob.length; ) {
    work.left--
    const name = path[p]
    if (glob[g] === '**') {
      star = g++
      from = p
    } else if (name === undefined) return false
    else if (nameMatches(glob[g] ?? '', name, work)) {
      g++
      p++
    } else if (star >= 0) {
      g = star + 1
      p = ++from
    } else return false
  }
  return true
}

/**
 * The paths more than one task claims: the same path, or one beneath a folder (or matching a glob)
 * that another claims. `partial` when there was too much to compare and some overlaps may be missing.
 * An entry means here what it means to the merge review (`covers`), except that case counts
 * everywhere but Windows, and that stars inside a name (`a**b`) stay in that name.
 *
 * ponytail: a glob is matched against the other entries as written, never against the repo's files,
 * so two globs that only partly intersect (`src/a*` and `src/*.ts`) or a bare `*.ts` against a folder
 * go unnoticed. Expand them over `git ls-files` if Leads turn out to plan in globs. An absolute path
 * is taken as one from the repo root, so `C:/repo/src/a.ts` never meets `src/a.ts`: nothing here
 * knows the root.
 */
export function forecast(tasks: { id: string; files: string[] }[], platform: string): { found: Overlap[]; partial: boolean } {
  const key = (p: string) => (platform === 'win32' ? p.toLowerCase() : p)
  /** each path claimed, as first spelled */
  const files = new Map<string, string>()
  /** who claims exactly this path; the whole repo is '', which every path is beneath */
  const claimed = new Map<string, Set<number>>()
  const globs: { glob: string[]; task: number }[] = []
  const looked = tasks.slice(0, MAX_TASKS)
  looked.forEach((t, task) => {
    for (const p of new Set(withinLimits(t.files).map(claimPath))) {
      const k = key(p)
      if (!files.has(k)) files.set(k, p)
      const at = p === '**' ? '' : k
      claimed.set(at, (claimed.get(at) ?? new Set()).add(task))
      if (at && /[*?]/.test(k)) globs.push({ glob: globSegments(k), task })
    }
  })
  const work = { left: MAX_STEPS }
  const found = [...files].flatMap(([k, file]) => {
    const on = new Set(claimed.get(''))
    // the path itself, then every folder above it
    for (let end = k.length; end > 0; end = k.lastIndexOf('/', end - 1)) for (const task of claimed.get(k.slice(0, end)) ?? []) on.add(task)
    const path = k.split('/')
    for (const { glob, task } of globs) {
      if (work.left <= 0) break
      if (!on.has(task) && coversPath(glob, path, work)) on.add(task)
    }
    return on.size > 1 ? [{ file, tasks: looked.filter((_, i) => on.has(i)).map((t) => t.id) }] : []
  })
  return { found, partial: work.left <= 0 || looked.length < tasks.length }
}

export const overlaps = (tasks: { id: string; files: string[] }[], platform: string): Overlap[] => forecast(tasks, platform).found

/** What the open tasks on the plan claim: what the worker on it was given, or what the Lead planned before there is one. */
export function planClaims(tasks: FleetTask[], members: Record<string, FleetMember>): { id: string; files: string[] }[] {
  return tasks.flatMap((t, i) => {
    const w = t.owner ? members[t.owner] : undefined
    // work that has landed is in the branch the next worker starts from, so it is not in anyone's way
    if (t.status === 'done' || w?.status === 'merged') return []
    return [{ id: `task ${i + 1}`, files: withinLimits((w && w.status !== 'closed' ? w.owns : t.owns) ?? []) }]
  })
}

/** The files fleet_plan names for the i-th of its `count` tasks, before `withinLimits`. The argument comes from a model, so any shape may arrive. */
export function plannedOwns(owns: unknown, i: number, count: number): string[] {
  if (!Array.isArray(owns)) return []
  // one task, and a flat list: they are all its files
  const mine: unknown = count === 1 && owns.every((f) => typeof f === 'string') ? owns : owns[i]
  return (Array.isArray(mine) ? mine : [mine]).filter((f): f is string => typeof f === 'string')
}

/** A path as it is shown: on one line, with nothing invisible in it, and a long one without its middle. */
const shownPath = (p: string) => {
  const line = p.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '\uFFFD')
  return line.length > 120 ? `${line.slice(0, 50)}…${line.slice(-69)}` : line
}
const capped = (lines: string[], max: number) => (lines.length > max ? [...lines.slice(0, max), `and ${lines.length - max} more`] : lines)
const bothOwn = (o: Overlap) => `${o.tasks.length === 2 ? 'both' : 'all'} own ${shownPath(o.file)}`

/** The plan card's lines, one per shared file. */
export const overlapLines = (found: Overlap[]) => capped(found.map((o) => `${o.tasks.length} tasks ${bothOwn(o)}`), 3)

/** The same, for the Lead, with anything the check left out: added to a tool result, or nothing when there is nothing to say. It is advice; no call is refused over it. */
export function overlapNote(found: Overlap[], { ignored = 0, partial = false } = {}): string {
  const left =
    (ignored ? `\n${ignored} file ${ignored === 1 ? 'entry was' : 'entries were'} left out of the overlap check (more than ${MAX_ENTRIES} for a task, or longer than ${MAX_ENTRY} characters).` : '') +
    (partial ? '\nThe files listed were too much to compare in full, so other overlaps may be missed.' : '')
  if (!found.length) return left
  const lines = found.map((o) => `${o.tasks.slice(0, -1).join(', ')} and ${o.tasks.at(-1)} ${bothOwn(o)}`)
  return `\nOverlapping ownership, which can conflict at merge:\n${capped(lines, 10).map((l) => `- ${l}`).join('\n')}\nPlease re-split the work or run it in sequence, or say why the overlap is intended.${left}`
}
