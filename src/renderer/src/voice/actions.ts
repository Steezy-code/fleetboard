// Board actions the voice planner (local rules or the CLI planner) can produce, plus how to resolve
// the names in them and run them.
import type { BoardNode, ConsoleData, Group, Project, Role } from '@shared/types'
import { ROLES, mapWorkspaces } from '@shared/types'
import { AGENTS, AGENT_ALIASES } from '@shared/agents'
import { charterMessage, coerceCharter } from '@shared/charter'
import { pauseNotes, type PauseResult } from '@shared/stop'
import { activeWs, useApp } from '../state/store'
import { agentLabel, isLive, killConsoles, leftOut, nameKey, nextName, pauseConsoles, resumeAll, runsCommands, sendToConsole, spawnConsoles } from '../engine/consoles'
import { panicStop } from '../engine/panic'
import { handoff } from '../engine/handoff'
import { memberOf } from '../engine/fleet'
import { gateCharter } from '../fleet/charter'
import { writeDigest } from '../fleet/digest'
import { ensureOrchestratorNode } from '../orchestration/connect'
import { DRAWER_NAMES, MODALS, isDrawer } from '../panels/names'
import { deleteItems } from '../board/deleteSelection'
import { autoApproves } from '../workbench/prFeedback'
import { shownText } from '@shared/ansi'
import { dayKey } from '@shared/time'

/**
 * `at` is who a step is for (of a handoff, whose work it is; `takes` is who gets it) and `starts` the consoles it
 * starts, all as read when the plan was made (freezeTargets). `stays`: started by the plan itself, so a close spares it.
 * `spoken`: said aloud, so in a shell the Enter is left to the user, as a word misheard would run.
 * `byModel`: a model made the plan, so the brief of its handoff is asked about before an agent acts on it by itself.
 */
export type Action =
  | { type: 'spawn'; agent: string; count: number; team?: string; role?: Role | string; prompt?: string; starts?: string[] }
  | { type: 'send'; targets: string[]; text: string; submit: boolean; at?: { ids: string[]; left: string[]; missing: string[] }; spoken?: boolean }
  | { type: 'pause'; targets: string[]; at?: string[] }
  | { type: 'resume'; targets: string[]; at?: string[] }
  | { type: 'pauseAll' }
  | { type: 'kill'; targets: string[]; at?: string[]; stays?: string[] }
  | { type: 'group'; targets: string[]; name: string; role?: Role | string; at?: string[] }
  | { type: 'ungroup'; team: string; id?: string }
  | { type: 'deleteTeam'; team: string; id?: string; at?: string[] }
  | { type: 'wire'; from: string; to: string }
  | { type: 'orchestrator' }
  | { type: 'handoff'; from: string[]; toAgent?: string; to?: string[]; note?: string; at?: string[]; takes?: string[]; starts?: string[]; byModel?: boolean }
  | { type: 'openPanel'; name: string }
  | { type: 'focus'; target: string; at?: string[] }
  | { type: 'zoom'; mode: 'in' | 'out' | 'fit' }
  | { type: 'newWorkspace'; name?: string }
  | { type: 'digest' }
  | { type: 'say'; text: string }

type Of<T extends Action['type']> = Extract<Action, { type: T }>

// ---------------------------------------------------------------- context

/** Consoles the last command touched ("group them", "pause them"). */
let lastIds: string[] = []
/** true once an earlier step of the running plan created / touched consoles ("spawn 3 codex then group them") */
let planFresh = false
export const beginPlanRun = () => {
  planFresh = false
}
const touch = (ids: string[]) => {
  lastIds = ids
  planFresh = true
}
/** Last time each console printed something (for "pass this task to codex"). */
const lastActive = new Map<string, number>()
export const markActive = (id: string) => lastActive.set(id, Date.now())

// ---------------------------------------------------------------- name resolution

/** one way of comparing names across the app (engine/consoles.ts nameKey) */
export const norm = nameKey

function lev(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 1) return 2
  const dp = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0] ?? 0
    dp[0] = i
    for (let j = 1; j <= b.length; j++) {
      // every cell is inside the row by construction; 0 is what a cell outside it would cost
      const tmp = dp[j] ?? 0
      dp[j] = Math.min(tmp + 1, (dp[j - 1] ?? 0) + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = tmp
    }
  }
  return dp[b.length] ?? 0
}

/** Agent id for a spoken / typed agent name ("claude code", "codecs", "Gemini CLI"), or null. */
export function agentFromWord(word: string): string | null {
  const w = word.toLowerCase().replace(/[^a-z0-9.\- ]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!w) return null
  if (AGENT_ALIASES[w]) return AGENT_ALIASES[w]
  const n = norm(w)
  const custom = useApp.getState().settings.customAgents
  for (const a of [...AGENTS, ...custom]) {
    if (norm(a.id) === n || norm(a.name) === n || norm(a.bin) === n) return a.id
  }
  for (const [alias, id] of Object.entries(AGENT_ALIASES)) if (norm(alias) === n) return id
  return null
}

/** Longest agent alias that appears as whole words in the text. */
export function findAgentIn(text: string): { id: string; alias: string } | null {
  const t = ` ${text.toLowerCase().replace(/[^a-z0-9.\- ]+/g, ' ').replace(/\s+/g, ' ')} `
  const custom = useApp.getState().settings.customAgents
  const names: [string, string][] = [
    ...Object.entries(AGENT_ALIASES),
    ...[...AGENTS, ...custom].flatMap((a) => [[a.name.toLowerCase(), a.id] as [string, string], [a.id, a.id] as [string, string]])
  ]
  names.sort((a, b) => b[0].length - a[0].length)
  for (const [alias, id] of names) {
    if (alias.length < 2) continue
    if (t.includes(` ${alias} `) || t.includes(` ${alias}s `)) return { id, alias }
  }
  return null
}

type ConsoleRef = BoardNode<ConsoleData> & { workspaceId: string }

/**
 * While a plan is read: the board as the steps before leave it, as "all", a team and "them" are those of a step's own
 * turn. What a step starts is on it under an id of the plan's own (isNew), which stands for it until it has another.
 */
let ahead: Project | null = null
const board = () => ahead ?? useApp.getState().project
const here = () => board()?.workspaces.find((w) => w.id === board()?.activeWorkspaceId)

const consoles = (): ConsoleRef[] =>
  board()?.workspaces.flatMap((w) => w.nodes.filter((n) => n.type === 'console').map((n) => ({ ...n, workspaceId: w.id }) as ConsoleRef)) ?? []

const isShell = (id: string) => consoles().some((c) => c.id === id && runsCommands(c.data))

let news = 0
const newId = () => `new:${news++}`
const isNew = (id: string) => id.startsWith('new:')
/** What the consoles that a plan starts are called by the plan, and by the board once they are there. */
type Made = Map<string, string>
/** Those of a step's consoles that are there; as it runs, one that the plan has started since under the id it has now. */
const there = (ids: string[], made?: Made) => (ahead ? ids : ids.map((id) => made?.get(id) ?? id)).filter((id) => consoles().some((c) => c.id === id))

const ALL_WORDS = new Set(['all', 'everyone', 'everybody', 'everything', 'allagents', 'allconsoles', 'allofthem', 'eachagent', 'every agent', 'everyagent', 'theboard', 'allterminals'])
const THEM_WORDS = new Set(['them', 'these', 'those', 'they', 'thoseagents', 'theseagents', 'thenewones', 'newones', 'thoseconsoles', 'theseconsoles'])
const THIS_WORDS = new Set(['this', 'it', 'selected', 'selection', 'theselectedone', 'thisone', 'thisconsole', 'thisagent', 'current', 'currentconsole', 'me'])

/** Reads the steps of a plan one after another, each as of its turn. `then` is the step to go on from, where reading changes it. */
function inTurn<T>(actions: Action[], read: (a: Action) => T, then: (got: T, a: Action) => Action = (_, a) => a): T[] {
  const p = useApp.getState().project
  ahead = p && { ...p, workspaces: mapWorkspaces(p, (w) => ({ ...w, nodes: [...w.nodes], groups: [...w.groups] })) }
  // "them" as it is when a plan starts to run (beginPlanRun), however often it is read before
  const fresh = planFresh
  planFresh = false
  try {
    return actions.map((a) => {
      const got = read(a)
      if (ahead) follow(ahead, then(got, a))
      return got
    })
  } finally {
    ahead = null
    planFresh = fresh
  }
}

/** Does to the copy (ahead) what a step will do to the board, as far as a later step can mean somebody else by it. */
function follow(p: Project, a: Action) {
  const go = (id?: string) => (p.activeWorkspaceId = id ?? p.activeWorkspaceId)
  const team = (name: string, role?: string) => {
    const g = resolveTeam(name)
    if (g) return g.id
    const id = newId()
    here()?.groups.push({ id, name: titleCase(name), role: roleFor(role ?? name) ?? 'General', x: 0, y: 0, w: 0, h: 0 })
    return id
  }
  const start = (agentId: string | null, ids: string[] = [], groupId?: string) =>
    ids.forEach((id) => here()?.nodes.push({ id, type: 'console', x: 0, y: 0, w: 0, h: 0, z: 0, groupId, data: { agentId, name: nextName(consoles().map((c) => c.data.name)) } }))
  switch (a.type) {
    case 'newWorkspace': {
      const id = newId()
      p.workspaces.push({ id, name: '', nodes: [], groups: [], wires: [], ink: [], camera: { x: 0, y: 0, zoom: 1 }, extras: {} })
      go(id)
      break
    }
    case 'focus':
      go(consoles().find((c) => c.id === (a.at ?? goesTo(a.target))[0])?.workspaceId)
      break
    case 'digest':
      // where there is one of today already, it goes there (writeDigest)
      go(p.workspaces.find((w) => w.nodes.some((n) => n.data?.digest === dayKey(Date.now())))?.id)
      break
    case 'spawn':
      start(startedBy(a), a.starts, a.team ? team(a.team, a.role) : undefined)
      break
    case 'handoff': {
      // it goes to who hands off, and the new one joins their team
      const from = consoles().find((c) => c.id === (a.at ?? handsOff(a.from))[0])
      go(from?.workspaceId)
      start(agentFromWord(a.toAgent ?? ''), a.starts, from?.groupId)
      break
    }
    case 'group': {
      const ws = here()
      const ids = idsOf(a)
      if (!ws || !ids.length) break
      const groupId = team(a.name || `Group ${ws.groups.length + 1}`, a.role)
      ws.nodes = ws.nodes.map((n) => (ids.includes(n.id) ? { ...n, groupId } : n))
      break
    }
    case 'kill':
    case 'deleteTeam': {
      const ws = here()
      if (ws) ws.nodes = ws.nodes.filter((n) => !a.at?.includes(n.id))
    }
    // ponytail: an ungroup is not followed, so a later step for that team still means who was in it
  }
}

const wsGroups = (): Group[] => here()?.groups ?? []

/** Team (group) of the active workspace for a name / id / "group 2" / role. */
export function resolveTeam(ref: string): Group | null {
  const groups = wsGroups()
  if (!ref) return null
  const byId = groups.find((g) => g.id === ref)
  if (byId) return byId
  const raw = ref.toLowerCase().replace(/^(the|a)\s+/, '').trim()
  const stripped = raw.replace(/\s+(group|team)$/, '').replace(/^(group|team)\s+(called|named)\s+/, '')
  const n = norm(stripped)
  const exact = groups.find((g) => norm(g.name) === n || norm(g.name) === norm(raw))
  if (exact) return exact
  const ord = /^(?:group|team)\s*(\d+)$/.exec(raw) ?? /^(\d+)$/.exec(stripped)
  if (ord) return groups[Number(ord[1]) - 1] ?? null
  const ordWord = /^(first|second|third|fourth|fifth|last)\s+(?:group|team)$/.exec(raw)
  if (ordWord) {
    const word = ordWord[1] ?? ''
    const i = word === 'last' ? groups.length - 1 : { first: 0, second: 1, third: 2, fourth: 3, fifth: 4 }[word]
    return i === undefined ? null : groups[i] ?? null
  }
  const byRole = groups.find((g) => norm(g.role) === n)
  if (byRole) return byRole
  if (n.length >= 4) {
    const fuzzy = groups.filter((g) => lev(norm(g.name), n) <= 1)
    if (fuzzy.length === 1) return fuzzy[0] ?? null
  }
  return null
}

/**
 * Resolve one reference to console ids: id, console name ("maya 2"), team, agent ("codex"),
 * "all", "them" (last touched), "this" (selection / most recently active). Empty when unknown.
 */
export function resolveRef(ref: string, scope: 'all' | 'workspace' = 'all'): string[] {
  const inFront = () => consoles().filter((c) => c.workspaceId === here()?.id)
  const list = scope === 'workspace' ? inFront() : consoles()
  const r = ref.trim().replace(/^@/, '')
  if (!r) return []
  const direct = list.find((c) => c.id === r)
  if (direct) return [direct.id]
  const n = norm(r.replace(/^(the|a)\s+/i, ''))
  if (ALL_WORDS.has(n) || ALL_WORDS.has(r.toLowerCase())) {
    // "all" means the board in front of you
    return inFront().map((c) => c.id)
  }
  if (THEM_WORDS.has(n)) {
    const last = lastIds.filter((id) => list.some((c) => c.id === id))
    if (planFresh && last.length) return last
    const sel = selectedConsoles()
    return sel.length ? sel : last
  }
  if (THIS_WORDS.has(n)) {
    const cur = currentConsole()
    return cur ? [cur] : []
  }
  const byName = list.filter((c) => norm(c.data.name) === n)
  if (byName.length) return byName.map((c) => c.id)
  const team = resolveTeam(r)
  if (team) return list.filter((c) => c.groupId === team.id).map((c) => c.id)
  // "the codex agents", "claude consoles"
  const agentWord = r.toLowerCase().replace(/^(the|all|all the)\s+/, '').replace(/\s+(agents?|consoles?|terminals?|ones?)$/, '')
  const agent = agentFromWord(agentWord)
  if (agent) {
    const byAgent = list.filter((c) => c.data.agentId === agent)
    if (byAgent.length) return byAgent.map((c) => c.id)
  }
  if (n.length >= 4) {
    const [onlyFuzzy, ...restFuzzy] = list.filter((c) => lev(norm(c.data.name), n) <= 1)
    if (onlyFuzzy && !restFuzzy.length) return [onlyFuzzy.id]
  }
  return []
}

/** "them" / "these": resolved when the step runs, not when it is planned. */
export const isPronoun = (ref: string) => THEM_WORDS.has(norm(ref))

/** Resolve many references; unknown ones are reported in `missing`. */
export function resolveRefs(refs: string[], scope: 'all' | 'workspace' = 'all'): { ids: string[]; missing: string[] } {
  const ids = new Set<string>()
  const missing: string[] = []
  for (const ref of refs) {
    const got = resolveRef(ref, scope)
    if (!got.length) missing.push(ref)
    got.forEach((id) => ids.add(id))
  }
  return { ids: [...ids], missing }
}

/** Whether one of these words is the console's name or id, and not a word that means it among others or by chance. */
const isNamed = (refs: string[], id: string) => {
  const name = norm(consoles().find((c) => c.id === id)?.data.name ?? '')
  return refs.some((t) => t.trim().replace(/^@/, '') === id || (!!name && norm(t.replace(/^(the|a)\s+/i, '')) === name))
}

/** The console a step goes to; a team is on the board in front already. */
const goesTo = (target: string) => (resolveTeam(target) ? [] : resolveRef(target).slice(0, 1))
/** Of who hands off, the names: not "this" or "them". */
const byName = (from: string[]) => from.filter((r) => r.trim() && !isPronoun(r) && !THIS_WORDS.has(norm(r.replace(/^the\s+/i, ''))))
/** Who hands off: those named, or where no name was said the one in use. */
const handsOff = (from: string[]) => {
  const { ids } = resolveRefs(from)
  return ids.length || byName(from).length ? ids : [currentConsole() ?? []].flat()
}

/**
 * Who a message goes to. A shell runs it, so it is for one only where a target is its name or its id; `left` are the
 * shells that "all", "it", a team or an agent word meant besides.
 *
 * A plan's step goes to who it was for when the plan was made, and asked about. A shell that the plan itself starts gets
 * nothing: a model can work out what it will be called.
 */
export function recipients(a: Of<'send'>, made?: Made): { ids: string[]; left: string[]; missing: string[] } {
  const { ids, left, missing } = a.at ?? forWhom(a.targets, resolveRefs(a.targets))
  return { ids: there(ids, made), left: there(left, made), missing }
}

function forWhom(targets: string[], { ids, missing }: { ids: string[]; missing: string[] }) {
  const left = ids.filter((id) => isShell(id) && (isNew(id) || !isNamed(targets, id)))
  return { ids: ids.filter((id) => !left.includes(id)), left, missing }
}

/** It acts on all it is sent with no model or person in between: a shell, or an agent that approves its own prompts. */
export const actsAlone = (id: string) => isShell(id) || (isNew(id) ? useApp.getState().settings.autoApprove : autoApproves(id))

/** An agent's CLI takes such a text as a command of its own, and runs what follows a "!" in a shell. What nobody sees may come before the sign, which can be one in full width. */
const isCommand = (text: string) => /^[\s\p{C}\p{Z}\p{M}\p{DI}\u2800]*[!/#@！／＃＠]/u.test(text)

/** Whether a model's message to this console is asked about first (mayRunIn). A line for a shell and a command also when they are only typed: the next Enter runs them. */
export const asksFirst = (a: Of<'send'>, id: string) => isShell(id) || isCommand(a.text) || (a.submit && actsAlone(id))

/** The first message a new console gets. A shell gets none: it is a model's (the local rules start consoles without), and would run. */
const firstMessage = (a: Of<'spawn'>) => (agentFromWord(a.agent) === 'shell' ? undefined : a.prompt)

/** The agent that a step starts, and how many of it. */
const startedBy = (a: Of<'spawn'>) => agentFromWord(a.agent) ?? (a.agent ? null : useApp.getState().settings.defaultAgent)
const countOf = (a: Of<'spawn'>) => Math.max(1, Math.min(24, Math.round(Number(a.count) || 1)))

/**
 * The plan with its targets resolved now, to the consoles and groups they mean at this moment.
 *
 * A plan that waits for "confirm" was described with the targets of when it was asked ("about to
 * close A, B, C, D"). Resolved again when it runs, "all", "this", "them" and a selection mean
 * whatever is in front of the user by then — switch workspace, say confirm, and four other running
 * agents were closed. So the steps are pinned to ids before anything is asked (resolveRef takes an id as itself),
 * those of the consoles that the plan starts itself among them: "spawn three codex then group them".
 */
export function freezeTargets(actions: Action[]): Action[] {
  // "them" is who the step before was for (touch)
  let them: string[] | undefined
  const said = (refs: string[]) => refs.flatMap((r) => (them && isPronoun(r) ? them : [r]))
  const read = (refs: string[], scope?: 'workspace') => {
    const got = resolveRefs(said(refs), scope)
    if (got.ids.length) them = got.ids
    return got
  }
  return inTurn(actions, (a): Action => {
    switch (a.type) {
      case 'focus':
        return { ...a, at: said([a.target]).flatMap(goesTo).slice(0, 1) }
      case 'spawn': {
        const agentId = startedBy(a)
        them = agentId && installed(agentId) ? Array.from({ length: countOf(a) }, newId) : []
        return { ...a, starts: them }
      }
      case 'handoff': {
        const at = handsOff(said(a.from))
        const takes = resolveRefs(said(a.to ?? [])).ids.filter((id) => !at.includes(id))
        const agentId = agentFromWord(a.toAgent ?? '')
        const starts = !takes.length && agentId && agentId !== 'shell' && installed(agentId) ? [newId()] : []
        them = takes.length ? takes.filter((id) => !isShell(id)) : starts
        // by the names they have now, for when they are gone
        return { ...a, from: at.length ? at.map(nameOf) : a.from, to: takes.length ? takes.map(nameOf) : a.to, at, takes, starts }
      }
      case 'kill': {
        // "all", a team or an agent's kind is not said of what the plan itself has just started
        const own = a.targets.some(isPronoun) ? them : []
        const all = read(a.targets, 'workspace').ids
        const ids = all.filter((id) => !isNew(id) || own?.includes(id) || isNamed(a.targets, id))
        them = selectedConsoles().filter((id) => !ids.includes(id))
        return { ...a, at: ids, stays: all.filter((id) => !ids.includes(id)) }
      }
      case 'send':
        return a.at ? a : { ...a, at: forWhom(a.targets, read(a.targets)) }
      case 'group':
      case 'pause':
      case 'resume':
        return { ...a, at: read(a.targets, a.type === 'group' ? 'workspace' : undefined).ids }
      case 'pauseAll':
        them = consoles().map((c) => c.id).filter(isLive)
        return a
      case 'ungroup':
      case 'deleteTeam': {
        const g = resolveTeam(a.team)
        const ids = g ? teamMembers(g.id) : []
        // a group that a step before makes is known by its name only
        const settled = { ...a, team: g?.name ?? a.team, id: g && !isNew(g.id) ? g.id : undefined }
        if (settled.type === 'deleteTeam') return { ...settled, at: ids.filter((id) => !isNew(id)) }
        if (g) them = ids
        return settled
      }
      default:
        return a
    }
  }, (got) => got)
}

export function selectedConsoles(): string[] {
  const app = useApp.getState()
  const ws = here()
  if (!ws) return []
  const sel = new Set(app.selection)
  const ids = ws.nodes.filter((n) => n.type === 'console' && sel.has(n.id)).map((n) => n.id)
  // a selected team counts as its members
  ws.groups.filter((g) => sel.has(g.id)).forEach((g) => ws.nodes.forEach((n) => n.type === 'console' && n.groupId === g.id && ids.push(n.id)))
  return [...new Set(ids)]
}

/** The console "this" refers to: selection, maximized one, else the most recently active. */
export function currentConsole(): string | null {
  const [firstSelected] = selectedConsoles()
  if (firstSelected) return firstSelected
  const app = useApp.getState()
  if (consoles().some((c) => c.id === app.focusedNode && c.workspaceId === here()?.id)) return app.focusedNode
  let best: string | null = null
  let bestAt = -1
  for (const c of consoles().filter((x) => x.workspaceId === here()?.id)) {
    const at = lastActive.get(c.id) ?? (isLive(c.id) ? 0 : -1)
    if (at > bestAt) {
      bestAt = at
      best = c.id
    }
  }
  return best
}

export const nameOf = (id: string) => {
  const c = consoles().find((x) => x.id === id)
  if (isNew(id)) return c ? `the new ${agentLabel(c.data.agentId)}` : 'the new one'
  return c?.data.name ?? wsGroups().find((g) => g.id === id)?.name ?? id
}

/** What a pause came to, in one line. */
function pausedLine(r: PauseResult): { ok: boolean; line: string } {
  const notes = pauseNotes(r, namesOf)
  const sure = r.paused.filter((id) => !r.unconfirmed.includes(id))
  return { ok: !notes.length, line: [...(sure.length ? [`Paused ${namesOf(sure)}`] : []), ...notes].join('. ') || 'No running consoles to pause.' }
}

export const namesOf = (ids: string[], max = 6) => {
  const names = ids.filter((id) => !isNew(id)).map(nameOf)
  const shown = names.length > max ? `${names.slice(0, max).join(', ')} +${names.length - max}` : names.join(', ')
  // the new ones have no names yet, so they are counted
  const count = new Map<string, number>()
  for (const name of ids.filter(isNew).map(nameOf)) count.set(name, (count.get(name) ?? 0) + 1)
  return [shown, ...[...count].map(([name, n]) => (n > 1 ? name.replace('the', `the ${n}`) : name))].filter(Boolean).join(', ')
}

const roleFor = (r?: string): Role | undefined => {
  if (!r) return undefined
  const n = norm(r)
  return ROLES.find((x) => norm(x) === n || norm(x).replace(/s$/, '') === n.replace(/s$/, '') || (n === 'test' && x === 'Testers') || (n === 'review' && x === 'Reviewers') || (n === 'doc' && x === 'Docs'))
}

export const PANEL_ALIASES: Record<string, { name: string; drawer?: boolean }> = {
  missionmap: { name: 'missionMap' }, map: { name: 'missionMap' }, mission: { name: 'missionMap' },
  loops: { name: 'loops' }, loop: { name: 'loops' }, memory: { name: 'memory' }, memories: { name: 'memory' },
  knowledge: { name: 'knowledge' }, repoknowledge: { name: 'knowledge' },
  documents: { name: 'documents' }, document: { name: 'documents' }, docs: { name: 'documents' }, documentsstudio: { name: 'documents' },
  diagrams: { name: 'diagrams' }, diagram: { name: 'diagrams' }, code: { name: 'code' }, codestudio: { name: 'code' }, files: { name: 'code' },
  markdown: { name: 'markdown' }, vault: { name: 'markdown' }, notes: { name: 'markdown' },
  usage: { name: 'usage', drawer: true }, limits: { name: 'usage', drawer: true },
  settings: { name: 'settings' }, preferences: { name: 'settings' }, presets: { name: 'presets' }, composer: { name: 'composer' },
  skills: { name: 'skills' }, handoff: { name: 'handoff' }, spawn: { name: 'spawn' },
  orchestrator: { name: 'orchestrator', drawer: true }, git: { name: 'git', drawer: true }, accounts: { name: 'accounts', drawer: true },
  ci: { name: 'ci', drawer: true }, reviews: { name: 'ci', drawer: true }, checks: { name: 'ci', drawer: true },
  profiles: { name: 'accounts', drawer: true }, chat: { name: 'chat', drawer: true }, thread: { name: 'chat', drawer: true },
  journal: { name: 'journal', drawer: true }, log: { name: 'journal', drawer: true }, nightlog: { name: 'journal', drawer: true },
  sweep: { name: 'sweep' }, morningsweep: { name: 'sweep' },
  sessions: { name: 'sessions' }, conversations: { name: 'sessions' }
}

/** The panel a word names: an alias, or a panel's own name (panels/names.ts); null for no such panel. */
export function panelFor(word: string): { name: string; drawer?: boolean } | null {
  const n = norm(word.replace(/\b(the|my|panel|studio|drawer|window|view)\b/gi, ''))
  const alias = PANEL_ALIASES[n]
  if (alias) return alias
  const own = [...MODALS, ...DRAWER_NAMES].find((name) => norm(name) === n)
  return own ? { name: own, drawer: isDrawer(own) } : null
}

// ---------------------------------------------------------------- describe / safety

/** About as much of a text as its question shows at once in the smallest window. */
const IN_VIEW = 600

/** A text that is acted on without anyone reading it in between: all of it, its length first where it does not fit at once. */
export const inFull = (text: string) => `${text.length > IN_VIEW ? `(${text.length.toLocaleString('en-US')} characters) ` : ''}“${text}”`

/** Asks whether these may go, by the name of who gets them: a model's words, for consoles that act on them by themselves (`alone`), or a command. */
export function askToSend(risky: Map<string, string[]>, alone = true): Promise<boolean> {
  const names = [...risky.keys()]
  const lines = [...risky].map(([name, texts]) => `${name}: ${texts.map(inFull).join(', then ')}`)
  const all = [...risky.values()].flat()
  const total = all.reduce((n, t) => n + t.length, 0)
  return useApp.getState().confirm({
    title: `Send this to ${names.join(', ')}?`,
    body: `${alone ? (names.length === 1 ? 'It runs what it is sent without asking' : 'They run what they are sent without asking') : `${names.length === 1 ? 'It' : 'They'} may run this as a command, without asking`}. ${all.length > 1 && total > IN_VIEW ? `This is ${total.toLocaleString('en-US')} characters in ${all.length} texts. ` : ''}${lines.join(' · ')}`,
    confirm: 'Send',
    danger: true
  })
}

/**
 * How much of a text that goes out is shown: its start (`short`), all of one that a new agent acts on without asking or
 * takes as a command (`asked`, as a plan is asked about), or all of every one (`whole`, where nothing else shows it before it goes).
 */
type Texts = 'short' | 'asked' | 'whole'
export function describe(a: Action, texts: Texts = 'short'): string {
  const quoted = (text: string, asked = false) => (texts === 'whole' || (texts === 'asked' && asked) ? inFull(shownText(text)) : `“${clip(text)}”`)
  switch (a.type) {
    case 'spawn': {
      const told = firstMessage(a)
      return `spawn ${a.count} ${agentLabel(agentFromWord(a.agent) ?? a.agent)}${a.team ? ` in ${a.team}` : ''}${told ? `, told ${quoted(told, useApp.getState().settings.autoApprove || isCommand(told))}` : ''}`
    }
    case 'send': {
      const { ids } = recipients(a)
      // of those that act on it by themselves, the others have a question of their own (mayRunIn)
      const text = quoted(a.text, ids.some((id) => isNew(id) && asksFirst(a, id)))
      return `${a.submit ? 'send' : 'type'} ${text} → ${who(a, ids)}`
    }
    case 'pause':
      return `pause ${who(a, idsOf(a))}`
    case 'resume':
      return `resume ${who(a, idsOf(a))}`
    case 'pauseAll':
      return 'pause every console'
    case 'kill': {
      const ids = idsOf(a)
      return ids.length ? `close ${ids.length} console${ids.length === 1 ? '' : 's'} · ${namesOf(ids)}` : closesNobody(a)
    }
    case 'group':
      return `group ${who(a, idsOf(a))} as ${a.name}`
    case 'ungroup':
      return `ungroup ${resolveTeam(a.id ?? a.team)?.name ?? a.team}`
    case 'deleteTeam': {
      const g = resolveTeam(a.id ?? a.team)
      const n = goesWith(a).length
      return `delete group ${g?.name ?? a.team}${n ? ` and close its ${n} console${n === 1 ? '' : 's'}` : ''}`
    }
    case 'wire':
      return `wire ${refLabel(a.from)} → ${refLabel(a.to)}`
    case 'orchestrator':
      return 'add an orchestrator'
    case 'handoff': {
      const from = namesOf(there(a.at ?? resolveRefs(a.from).ids)) || (a.at?.length ? a.from : byName(a.from)).join(', ') || 'the current console'
      const to = namesOf(there(a.takes ?? []).filter((id) => !isShell(id)))
      return `hand off ${from} → ${to || (a.toAgent ? `new ${agentLabel(agentFromWord(a.toAgent) ?? a.toAgent)}` : (a.to ?? []).join(', ') || 'nobody')}${a.note ? ` with ${quoted(a.note)}` : ''}`
    }
    case 'openPanel':
      return `open ${a.name}`
    case 'focus':
      return `go to ${a.at ? namesOf(there(a.at)) || resolveTeam(a.target)?.name || a.target : a.target}`
    case 'zoom':
      return a.mode === 'fit' ? 'fit the board' : `zoom ${a.mode}`
    case 'newWorkspace':
      return `new workspace${a.name ? ` ${a.name}` : ''}`
    case 'digest':
      return 'write today’s digest'
    case 'say':
      return `say “${clip(a.text)}”`
  }
}

/** A close that finds nobody, and who of those it means stays. */
const closesNobody = ({ targets, stays = [] }: Of<'kill'>) =>
  `close ${targets.join(', ')}${stays.length ? `, but ${namesOf(stays)} ${stays.length > 1 ? 'stay' : 'stays'}` : ''}`

/** Each step of a plan in words. */
export const describeAll = (actions: Action[], texts: Texts = 'asked') => inTurn(actions, (a) => (a.type === 'say' ? '' : describe(a, texts))).filter(Boolean)

/** Names for a step's targets; pronouns stay as said until a plan is made of it. */
function who({ targets, at }: { targets: string[]; at?: unknown }, ids: string[]) {
  if (!at && targets.length && targets.every(isPronoun)) return targets.join(', ')
  return namesOf(ids) || targets.join(', ')
}

const clip = (s: string, n = 60) => (s.length > n ? s.slice(0, n - 1) + '…' : s)

function refLabel(ref: string) {
  if (/^orchestrator$/i.test(ref.trim())) return 'Orchestrator'
  const team = resolveTeam(ref)
  if (team) return team.name
  const ids = resolveRef(ref)
  return ids.length ? namesOf(ids) : ref
}

const teamMembers = (gid: string) => here()?.nodes.filter((n) => n.type === 'console' && n.groupId === gid).map((n) => n.id) ?? []
/**
 * Who a step is for: whoever it means now, or, of a plan, those it was made for. The question names them as they are in
 * it (ahead), and what runs is for no others: only for fewer, where one is gone or on another board by then.
 */
const idsOf = (a: Of<'kill' | 'group' | 'pause' | 'resume'>, made?: Made) =>
  a.at && ahead ? there(a.at) : resolveRefs(a.at ? there(a.at, made) : a.targets, a.type === 'kill' || a.type === 'group' ? 'workspace' : 'all').ids
/** Who goes with a group, the same way: who was in it when the plan was made, and still is. */
const goesWith = (a: Of<'deleteTeam'>) =>
  a.at && ahead ? there(a.at) : teamMembers(resolveTeam(a.id ?? a.team)?.id ?? '').filter((id) => !a.at || a.at.includes(id))
/** every tile in a group, whatever its type */
const groupTiles = (gid: string) => here()?.nodes.filter((n) => n.groupId === gid).map((n) => n.id) ?? []

/** Words the user must have said for the planner to be allowed to do this without asking. */
const ASKED: Partial<Record<Action['type'], RegExp>> = {
  spawn: /\b(spawn|start|launch|create|add|open|make|spin|fire|bring|new|need|want|get|give|more|another)\b/i,
  send: /\b(tell|ask|send|say|type|run|have|get|make|let|instruct|order|message|notify|remind|assign|give|everyone|all)\b/i,
  pause: /\b(pause|freeze|hold|suspend|stop|wait)\b/i,
  resume: /\b(resume|unpause|continue|unfreeze|restart|wake)\b/i,
  pauseAll: /\b(pause|freeze|hold|suspend|stop|halt|panic)\b/i,
  kill: /\b(kill|close|delete|remove|terminate|shut|end|destroy|get rid|clear)\b/i,
  group: /\b(group|team|put|move|organi[sz]e|together|squad|crew)\b/i,
  ungroup: /\b(ungroup|disband|split|break|dissolve|remove)\b/i,
  deleteTeam: /\b(delete|remove|kill|close|destroy|get rid)\b/i,
  wire: /\b(wire|connect|link|hook|attach|orchestrat)\w*/i,
  orchestrator: /\borchestrat\w*/i,
  handoff: /\b(pass|hand|give|handoff|transfer|move|continue)\b/i,
  newWorkspace: /\b(workspace|tab)\b/i
}

/** Why this plan needs a spoken "confirm" (empty when it can run straight away). */
export function confirmReasons(actions: Action[], userText: string, fromPlanner: boolean): string[] {
  const reasons: string[] = []
  // counted over the whole plan: split across steps, eight spawns and seven sends ask like one would
  let spawns = 0
  const messaged = new Set<string>()
  inTurn(actions, (a) => {
    // also one that finds nobody: that is not what the user had in mind
    if (a.type === 'kill') reasons.push('closes consoles')
    if (a.type === 'deleteTeam') {
      const g = resolveTeam(a.id ?? a.team)
      // every tile in the group goes with it, notes and documents included, not only its consoles
      if (!g || teamMembers(g.id).some(isLive)) reasons.push('closes live consoles')
      else if (groupTiles(g.id).length) reasons.push('deletes the tiles in a group')
    }
    const to = a.type === 'send' ? recipients(a).ids : []
    for (const id of to) if (!isNew(id)) messaged.add(id)
    // a model's words for an agent that its own plan starts are a task as well, and nobody was asked about them (mayRunIn)
    if (fromPlanner && to.some(isNew)) reasons.push('starts an agent with a task')
    if (a.type === 'spawn') {
      spawns += Math.max(1, Math.round(Number(a.count) || 1))
      // a new agent sets to work on words a model wrote, in its own console: worth a look first, and
      // always when it would act on them without asking
      if (firstMessage(a) && (fromPlanner || useApp.getState().settings.autoApprove)) reasons.push('starts an agent with a task')
    }
    if (fromPlanner) {
      const re = ASKED[a.type]
      // asked about already, with its text in full (mayRunIn)
      const asked = a.type === 'send' && !!to.length && to.every((id) => asksFirst(a, id))
      if (re && !re.test(userText) && !asked) reasons.push(`adds a step you didn't ask for (${a.type})`)
    }
  })
  if (messaged.size > 6) reasons.push('messages more than 6 consoles')
  if (spawns > 8) reasons.push(`spawns ${spawns} consoles`)
  return [...new Set(reasons)]
}

/** "DAX, Maya 2, Rafa 2, about to close 4 consoles, say confirm" */
export function confirmPrompt(actions: Action[]): string {
  const parts: string[] = []
  let names: string[] = []
  inTurn(actions, (a) => {
    if (a.type === 'kill') {
      const ids = idsOf(a)
      names = names.concat(ids.filter((id) => !isNew(id)).map(nameOf))
      parts.push(!ids.length ? closesNobody(a) : ids.some(isNew) ? `close ${namesOf(ids)}` : `close ${ids.length} console${ids.length === 1 ? '' : 's'}`)
    } else if (a.type === 'deleteTeam') {
      const g = resolveTeam(a.id ?? a.team)
      const m = goesWith(a)
      names = names.concat(m.map(nameOf))
      parts.push(`delete the ${g?.name ?? a.team} group${m.length ? ` and close ${m.length} console${m.length === 1 ? '' : 's'}` : ''}`)
    } else if (a.type === 'send') {
      const { ids } = recipients(a)
      parts.push(ids.length > 6 && !ids.some(isNew) ? `send that to ${ids.length} consoles` : `message ${namesOf(ids, 3) || a.targets.join(', ')}`)
    } else if (a.type !== 'say') parts.push(describe(a))
  })
  const lead = names.length && names.length <= 6 ? `${names.join(', ')}, ` : ''
  return `${lead}about to ${parts.join(', then ')}, say confirm`
}

// ---------------------------------------------------------------- execution

export interface ActionResult {
  ok: boolean
  /** line for the thread ("Docs group notified: run the tests") */
  line: string
  /** the part of it that is said also where the planner has words of its own: what was not sent */
  note?: string
}

function installed(agentId: string): boolean {
  const app = useApp.getState()
  if (app.settings.customAgents.some((a) => a.id === agentId)) return true
  if (agentId === 'shell') return true
  if (!app.agents.length) return true // detection not finished: let the console report it
  return !!app.agents.find((a) => a.id === agentId)?.path
}

/** Board item id (node or group) for a wire endpoint. */
function wireEnd(ref: string): string | null {
  if (/^(the\s+)?(new\s+)?orchestrator$/i.test(ref.trim())) return ensureOrchestratorNode()
  const ws = activeWs()
  if (ws?.nodes.some((n) => n.id === ref) || ws?.groups.some((g) => g.id === ref)) return ref
  const team = resolveTeam(ref)
  if (team) return team.id
  const ids = resolveRef(ref, 'workspace')
  return ids.length === 1 ? ids[0] ?? null : null
}

const afterLayout = (fn: () => void) => window.setTimeout(fn, 60)

/** `made`: what the plan it is a step of has started so far. */
export async function runAction(a: Action, made?: Made): Promise<ActionResult> {
  const app = useApp.getState()
  switch (a.type) {
    case 'spawn': {
      const agentId = startedBy(a)
      if (!agentId) return { ok: false, line: `I don't know an agent called “${a.agent}”.` }
      if (!installed(agentId)) return { ok: false, line: `${agentLabel(agentId)} isn't installed.` }
      const count = countOf(a)
      let group: { name: string; role: Role } | string | undefined
      if (a.team) {
        const existing = resolveTeam(a.team)
        group = existing ? existing.id : { name: titleCase(a.team), role: roleFor(a.role ?? a.team) ?? 'General' }
      }
      const ids = spawnConsoles({ agentId, count, group, initialPrompt: firstMessage(a) })
      touch(ids)
      ids.forEach((id, i) => made?.set(a.starts?.[i] ?? '', id))
      afterLayout(() => useApp.getState().fitAll())
      const line = a.prompt && !firstMessage(a) ? shownText(a.prompt) : ''
      const note = line ? `“${clip(line)}” was not typed there: it would run as a command. “@${nameOf(ids[0] ?? '').replace(/\s+/g, '')} ${line.length > 60 ? '…' : line}” sends it.` : undefined
      return { ok: !!ids.length, line: `Spawned ${count} ${agentLabel(agentId)} → ${namesOf(ids)}${note ? `. ${note}` : ''}`, note }
    }
    case 'send': {
      const { ids, left, missing } = recipients(a, made)
      const typed = a.submit && a.spoken ? ids.filter(isShell) : []
      const note = [typed.length ? `The Enter in ${namesOf(typed)} is yours.` : '', leftOut(left)].filter(Boolean).join(' ')
      if (!ids.length) {
        const now = a.at ? resolveRefs(a.targets.filter((t) => !isPronoun(t))).ids : []
        return { ok: false, line: note ? `Nothing was sent. ${note}` : now.length ? `Nothing was sent. The plan was made without ${namesOf(now)}.` : `No console matches ${a.targets.join(', ')}.` }
      }
      // a message submitted to a team member gives the team work, so it crosses the gate; one only typed waits for Enter, which is already a glance
      const members = a.submit ? ids.filter((id) => memberOf(id)) : []
      const direct = ids.filter((id) => !members.includes(id))
      direct.forEach((id) => sendToConsole(id, a.text, a.submit && !typed.includes(id)))
      const to = members[0] && memberOf(members[0])
      if (to) {
        const confirmed = await gateCharter(coerceCharter(null, a.text), to)
        if (!confirmed) return { ok: false, line: `Not sent to ${namesOf(members)}: the charter was dismissed${direct.length ? ` (${namesOf(direct)} got it)` : ''}. ${note}`.trim() }
        members.forEach((id) => sendToConsole(id, charterMessage(confirmed, a.text), true))
      }
      touch(ids)
      const onlyTarget = a.targets.length === 1 ? a.targets[0] : undefined
      // a console can have the name of a team, and "all" can be one
      const team = onlyTarget && !ids.some((id) => isNamed([onlyTarget], id)) ? resolveTeam(onlyTarget) : null
      const got = ids.filter((id) => !typed.includes(id))
      const all = team ? teamMembers(team.id) : []
      const who = team && got.every((id) => all.includes(id)) && all.every((id) => got.includes(id) || isShell(id)) ? `${team.name} group` : namesOf(got)
      return {
        ok: true,
        line: `${got.length ? `${who} ${a.submit ? 'notified' : 'typed'}` : ''}${got.length && typed.length ? ', ' : ''}${typed.length ? `${namesOf(typed)} typed` : ''}: ${clip(a.text, 80)}${missing.length ? ` (no match for ${missing.join(', ')})` : ''}${note && `. ${note}`}`,
        note
      }
    }
    case 'pause':
    case 'resume': {
      const ids = idsOf(a, made)
      if (!ids.length) return { ok: false, line: `No console matches ${a.targets.join(', ')}.` }
      if (a.type === 'pause') {
        const r = await pauseConsoles(ids)
        touch(ids)
        return pausedLine(r)
      }
      const failed = await resumeAll(ids)
      touch(ids)
      if (failed.length) return { ok: false, line: `${namesOf(failed)} could not be fully resumed.` }
      return { ok: true, line: `Resumed ${namesOf(ids)}` }
    }
    case 'pauseAll': {
      const r = await panicStop()
      touch(r.paused)
      return pausedLine(r)
    }
    case 'kill': {
      const ids = idsOf(a, made)
      const stays = there(a.stays ?? [], made)
      if (!ids.length) {
        return { ok: false, line: stays.length ? `Nothing was closed. ${namesOf(stays)} ${stays.length > 1 ? 'stay' : 'stays'}, as this plan has just started ${stays.length > 1 ? 'them' : 'it'}.` : `No console here matches ${a.targets.join(', ')}.` }
      }
      const names = namesOf(ids)
      await killConsoles(ids, { confirm: false })
      lastIds = []
      return { ok: true, line: `Closed ${names}` }
    }
    case 'group': {
      const ws = activeWs()
      const ids = idsOf(a, made)
      if (!ws || !ids.length) return { ok: false, line: `Nothing to group for ${a.targets.join(', ') || 'that'}.` }
      const nodes = ws.nodes.filter((n) => ids.includes(n.id))
      const name = titleCase(a.name || `Group ${ws.groups.length + 1}`)
      let gid = resolveTeam(name)?.id
      if (!gid) {
        const pad = 24
        const x = Math.min(...nodes.map((n) => n.x)) - pad
        const y = Math.min(...nodes.map((n) => n.y)) - pad - 34
        gid = app.addGroup({ name, role: roleFor(a.role ?? name) ?? 'General', x, y, w: 10, h: 10 })
      }
      nodes.forEach((n) => app.updateNode(n.id, { groupId: gid }))
      useApp.getState().fitGroup(gid)
      touch(ids)
      return { ok: true, line: `Grouped ${namesOf(ids)} as ${name}` }
    }
    case 'ungroup': {
      const g = resolveTeam(a.id ?? a.team)
      // also where the same plan has made another one of that name since: the step is for the one there was before
      if (!g) return { ok: false, line: `No group called ${a.team}.` }
      touch(teamMembers(g.id))
      app.removeGroup(g.id, false)
      return { ok: true, line: `Ungrouped ${g.name}` }
    }
    case 'deleteTeam': {
      const g = resolveTeam(a.id ?? a.team)
      // as above
      if (!g) return { ok: false, line: `No group called ${a.team}.` }
      const members = goesWith(a)
      // who joined it since stays, on the board and without the group
      const tiles = groupTiles(g.id).filter((id) => members.includes(id) || !consoles().some((c) => c.id === id))
      // confirmed already (confirmReasons): the consoles close without a second question, and the
      // group and its tiles go the way Delete takes them, so one Undo brings the lot back
      if (members.length) await killConsoles(members, { confirm: false, remove: false })
      const gone = await deleteItems([g.id, ...tiles], { ask: false })
      if (!gone) return { ok: false, line: `${g.name} is no longer on this board.` }
      return { ok: true, line: `Deleted ${g.name}${members.length ? ` and its ${members.length} console${members.length === 1 ? '' : 's'}` : ''}` }
    }
    case 'orchestrator': {
      const id = ensureOrchestratorNode()
      if (id) afterLayout(() => useApp.getState().fitAll())
      return { ok: !!id, line: 'Orchestrator on the board' }
    }
    case 'wire': {
      const from = wireEnd(a.from)
      const to = wireEnd(a.to)
      if (!from || !to) return { ok: false, line: `Couldn't find ${!from ? a.from : a.to} to wire.` }
      if (from === to) return { ok: false, line: 'Nothing to wire.' }
      app.addWire(from, to)
      afterLayout(() => useApp.getState().fitAll())
      return { ok: true, line: `Wired ${nameOrKind(from)} → ${nameOrKind(to)}` }
    }
    case 'handoff': {
      const away = (names: string[]) => `${names.join(', ').replace(/^the new/, 'The new')} ${names.length > 1 ? 'are' : 'is'} no longer there`
      const gone = (names: string[] = []) => ({ ok: false, line: `${away(names)}, so nothing was handed off.` })
      const lost = (ids: string[] = [], names: string[] = []) => names.filter((_, i) => ids[i] && !there([ids[i]], made).length)
      const fromIds = a.at ? there(a.at, made) : handsOff(a.from)
      if (!fromIds.length) {
        const names = byName(a.from).join(' or ')
        return a.at?.length ? gone(a.from) : { ok: false, line: names ? `Nobody is called ${names}, so nothing was handed off.` : 'Select the console to hand off first.' }
      }
      const toAgentId = a.toAgent ? agentFromWord(a.toAgent) : null
      const toIds = a.takes ? there(a.takes, made) : resolveRefs(a.to ?? []).ids
      if (a.takes?.length && !toIds.length) return gone(a.to)
      if (!toAgentId && !toIds.length) return { ok: false, line: `I don't know who should take it.` }
      if (toAgentId && !installed(toAgentId)) return { ok: false, line: `${agentLabel(toAgentId)} isn't installed.` }
      const ask = async (text: string) => {
        const names = toIds.length ? there(toIds).filter((id) => !isShell(id) && autoApproves(id)).map(nameOf) : useApp.getState().settings.autoApprove ? [`the new ${agentLabel(toAgentId ?? '')}`] : []
        return !names.length || askToSend(new Map(names.map((name) => [name, [shownText(text)]])))
      }
      const shells = toIds.filter(isShell)
      const terminals = shells.length ? `Left out ${namesOf(shells)}: a terminal cannot take over work.` : ''
      // by name before it starts: one that is closed while the brief is written or asked about has none after it
      const from = namesOf(fromIds)
      try {
        const ids = await handoff({ fromIds, toAgentId: toAgentId ?? undefined, toIds: toIds.length ? toIds : undefined, note: a.note, ask: a.byModel ? ask : undefined })
        if (!ids.length) return { ok: false, line: 'Nothing was handed off.' }
        touch(ids)
        if (!toIds.length && ids[0]) made?.set(a.starts?.[0] ?? '', ids[0])
        const missing = [...lost(a.at, a.from), ...lost(a.takes, a.to)]
        const note = [missing.length && `${away(missing)}.`, terminals].filter(Boolean).join(' ')
        return { ok: true, line: `Handed ${from} → ${namesOf(ids)}${note && `. ${note}`}`, note }
      } catch (e: any) {
        return { ok: false, line: `Handoff failed: ${e?.message ?? e}` }
      }
    }
    case 'openPanel': {
      const p = panelFor(a.name)
      // a name that is no panel opened nothing and still said "Opened"
      if (!p) return { ok: false, line: `There is no ${a.name} panel` }
      if (p.drawer) app.openDrawer(p.name, {})
      else app.openPanel(p.name)
      return { ok: true, line: `Opened ${a.name}` }
    }
    case 'focus': {
      const at = a.at ? there(a.at, made) : goesTo(a.target)
      const team = at.length ? null : resolveTeam(a.target)
      if (team) {
        app.focusItem(team.id)
        return { ok: true, line: `Showing ${team.name}` }
      }
      const c = consoles().find((x) => x.id === at[0])
      if (!c) return { ok: false, line: `Couldn't find ${a.target}.` }
      if (c.workspaceId !== app.project?.activeWorkspaceId) app.switchWorkspace(c.workspaceId)
      afterLayout(() => useApp.getState().focusItem(c.id))
      return { ok: true, line: `Showing ${c.data.name}` }
    }
    case 'zoom':
      if (a.mode === 'fit') app.fitAll()
      else app.zoomAt(a.mode === 'in' ? 1.25 : 0.8)
      return { ok: true, line: a.mode === 'fit' ? 'Fit the board' : `Zoomed ${a.mode}` }
    case 'newWorkspace': {
      app.addWorkspace(a.name ? titleCase(a.name) : undefined)
      return { ok: true, line: `New workspace${a.name ? ` ${titleCase(a.name)}` : ''}` }
    }
    case 'digest': {
      const ok = await writeDigest()
      return { ok, line: ok ? 'Today’s digest is on the board' : 'Today’s digest could not be written' }
    }
    case 'say':
      return { ok: true, line: '' }
  }
}

function nameOrKind(id: string) {
  const ws = activeWs()
  const n = ws?.nodes.find((x) => x.id === id)
  if (n?.type === 'orchestrator') return 'Orchestrator'
  return nameOf(id)
}

const titleCase = (s: string) =>
  s
    .trim()
    .replace(/^(the|a)\s+/i, '')
    .replace(/\b\w/g, (c) => c.toUpperCase())

/** Validate / coerce a planner action. Returns null when it is unusable. */
export function coerceAction(raw: any): Action | null {
  if (!raw || typeof raw !== 'object' || typeof raw.type !== 'string') return null
  const arr = (v: any): string[] => (Array.isArray(v) ? v.map(String) : v == null || v === '' ? [] : [String(v)])
  const s = (v: any) => (v == null ? '' : String(v))
  switch (raw.type) {
    case 'spawn':
      return { type: 'spawn', agent: s(raw.agent), count: Number(raw.count) || 1, team: raw.team ? s(raw.team) : undefined, role: raw.role ? s(raw.role) : undefined, prompt: raw.prompt ? s(raw.prompt) : undefined }
    case 'send':
      if (!raw.text) return null
      return { type: 'send', targets: arr(raw.targets), text: s(raw.text), submit: raw.submit !== false }
    case 'pause':
    case 'resume':
    case 'kill':
      return { type: raw.type, targets: arr(raw.targets) }
    case 'group':
      return { type: 'group', targets: arr(raw.targets), name: s(raw.name), role: raw.role ? s(raw.role) : undefined }
    case 'ungroup':
    case 'deleteTeam':
      return { type: raw.type, team: s(raw.team) }
    case 'wire':
      return { type: 'wire', from: s(raw.from), to: s(raw.to) }
    case 'orchestrator':
    case 'pauseAll':
    case 'digest':
      return { type: raw.type }
    case 'handoff':
      return { type: 'handoff', from: arr(raw.from), toAgent: raw.toAgent ? s(raw.toAgent) : undefined, to: raw.to ? arr(raw.to) : undefined, note: raw.note ? s(raw.note) : undefined }
    case 'openPanel':
      return { type: 'openPanel', name: s(raw.name) }
    case 'focus':
      return { type: 'focus', target: s(raw.target) }
    case 'zoom':
      return { type: 'zoom', mode: raw.mode === 'out' ? 'out' : raw.mode === 'fit' ? 'fit' : 'in' }
    case 'newWorkspace':
      return { type: 'newWorkspace', name: raw.name ? s(raw.name) : undefined }
    case 'say':
      return raw.text ? { type: 'say', text: s(raw.text) } : null
  }
  return null
}
