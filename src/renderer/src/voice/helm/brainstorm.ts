// Oracle's brainstorm: a panel of three agents with different angles (a pragmatist, a wild card and a
// critic), each run headless and read-only in the project, think about a topic in parallel. Oracle
// then merges duplicates and ranks what they came up with. Everything lives in one "brainstorm" node
// on the board, so the session is saved with the board and each idea keeps its buttons.
import { extractJson, runCli, request } from '../../lib/api'
import { allConsoles, useApp } from '../../state/store'
import { sendGoal } from '../../engine/fleet'
import { findFreeSpot, occupied } from '../../board/place'
import { joinPath, normalize } from '../../workbench/paths'
import { readOnlyAgent } from '@shared/agents'

export type PersonaId = 'pragmatist' | 'wildcard' | 'critic'
export type Effort = 'S' | 'M' | 'L'

/** A place in the project an idea rests on. The line is the panelist's word; only the file is looked up. */
export interface Evidence {
  /** relative to the project, forward slashes */
  file: string
  line?: number
}

export interface Idea {
  id: string
  title: string
  pitch: string
  why?: string
  effort?: Effort
  /** 1-5 */
  impact?: number
  /** which panelists had it (several when Oracle merged duplicates) */
  from: PersonaId[]
  /** the files it cites that exist; absent on a card saved before ideas carried any */
  evidence?: Evidence[]
  /** it cites no file that exists */
  unverified?: boolean
  /** what the user did with it */
  done?: 'team' | 'plan' | 'deeper'
}

export interface Panelist {
  persona: PersonaId
  agentId: string
  state: 'thinking' | 'done' | 'failed'
  ms?: number
  count?: number
  error?: string
  /** the CLI that was picked first and couldn't run (this seat went to the planner's instead) */
  standInFor?: string
  /** why that one couldn't, in a few words */
  standInWhy?: string
}

export interface BrainstormData {
  topic: string
  status: 'running' | 'merging' | 'done' | 'failed'
  panel: Panelist[]
  ideas: Idea[]
  startedAt: number
  /** the brainstorm this one went deeper on */
  parentId?: string
  error?: string
}

export const PERSONAS: Record<PersonaId, { name: string; brief: string }> = {
  pragmatist: {
    name: 'Pragmatist',
    brief: 'You are the pragmatist. Ideas with the best value for the effort: concrete, specific to this project, shippable in days. Name the files or features they touch when you can.'
  },
  wildcard: {
    name: 'Wild card',
    brief: 'You are the wild card. Bold, unexpected, ambitious ideas: the 10x version, a different angle, something nobody asked for but would love. Ignore what seems hard; stay plausible for this project.'
  },
  critic: {
    name: 'Critic',
    brief: "You are the critic. Look for what is weak, missing, risky or annoying today about this, and turn each finding into an idea that fixes it. Be specific about the problem you're solving."
  }
}

const ORDER: PersonaId[] = ['pragmatist', 'wildcard', 'critic']
/** Different CLIs make for a more varied panel. Only those whose headless run reads only: a panelist reads the board. */
const PREFERRED = ['claude', 'codex', 'gemini', 'antigravity']

const clip = (s: unknown, n: number) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n - 1) + '…' : t
}
let seq = 0
const ideaId = () => `i${Date.now().toString(36)}${(seq++).toString(36)}`

/** Up to three installed CLIs that run read-only, one per persona (the planner's own repeats when there are fewer). */
export function pickPanel(): Panelist[] {
  const app = useApp.getState()
  const installed = new Set(app.agents.filter((a) => a.path).map((a) => a.id))
  const planner = readOnlyAgent(app.settings.plannerAgent)
  const pool = [planner, ...PREFERRED.filter((id) => id !== planner)].filter((id) => installed.has(id))
  const agents = pool.length ? pool : [planner]
  return ORDER.map((persona, i) => ({ persona, agentId: agents[i % agents.length] ?? planner, state: 'thinking' as const }))
}

function panelPrompt(topic: string, persona: PersonaId, project: { name: string; path: string }, context: string): string {
  return `${PERSONAS[persona].brief}

You are one of three people brainstorming for the software project "${project.name}" (you are in its folder; skim README, PLAN.md, package.json or the main code if it helps, but change nothing and run nothing that writes).
${context ? `\nWhat is on the user's board right now:\n${context}\n` : ''}
Topic: ${JSON.stringify(topic)}

Come up with 4-6 distinct ideas from your angle. In "evidence", list the files in this project each idea rests on: paths relative to the project folder, with the line when you know it. Cite only files you have looked at, and leave it empty when there are none. Reply with ONLY a JSON array, no prose, no code fences:
[{"title":"<at most 8 words>","pitch":"<1-2 sentences: what it is>","why":"<1 sentence: why it matters>","effort":"S|M|L","impact":<1-5>,"evidence":[{"file":"<path in the project>","line":<line number>}]}]`
}

/** `id` is the idea's place in the panel's list, counted from 1: how a merged idea finds its sources again. */
function mergePrompt(topic: string, all: { persona: PersonaId; ideas: Idea[] }[]): string {
  const list = all.flatMap(({ persona, ideas }) => ideas.map((i) => ({ i, persona }))).map(({ i, persona }, n) => ({ id: n + 1, from: persona, title: i.title, pitch: i.pitch, why: i.why, effort: i.effort, impact: i.impact }))
  return `You are Oracle. Three panelists brainstormed on: ${JSON.stringify(topic)}.
Merge ideas that are really the same (keep the best wording, list every panelist that had it in "from" and the id of every idea that went into it in "ids"), drop weak or vague ones, and rank the rest best first by value for the effort. Keep at most 10.
Reply with ONLY a JSON array, no prose, no code fences:
[{"title":"...","pitch":"...","why":"...","effort":"S|M|L","impact":1-5,"from":["pragmatist"|"wildcard"|"critic", ...],"ids":[<id>, ...]}]

Ideas:
${JSON.stringify(list)}`
}

const MAX_EVIDENCE = 6
const MAX_PATH = 240
const MAX_LINE = 1_000_000

/** A path a panelist wrote, relative to the project and inside it, or null. It is model output: data, not a path to trust. */
function citedPath(raw: string): string | null {
  const p = raw.trim()
  // no root, home folder, drive or URL (a colon is one of those, or a Windows stream), and nothing unprintable
  if (!p || p.length > MAX_PATH || /^[/\\~]|[:\p{Cc}]/u.test(p)) return null
  const rel = normalize(p)
  return !rel || rel === '..' || rel.startsWith('../') ? null : rel
}

const sameEvidence = (a: Evidence, b: Evidence) => a.file === b.file && a.line === b.line
const union = (list: Evidence[]) => list.filter((e, i) => list.findIndex((x) => sameEvidence(x, e)) === i).slice(0, MAX_EVIDENCE)

/** What a reply (or a saved card) cites, with everything that is not a place inside the project left out. */
export function coerceEvidence(raw: unknown): Evidence[] {
  if (!Array.isArray(raw)) return []
  return union(
    raw.slice(0, 50).flatMap((r: any): Evidence[] => {
      if (typeof r?.file !== 'string') return []
      // "src/a.ts:42" and "src/a.ts#L42" (or 42-60, L42-L60) are common ways to write it
      const [, name = r.file, inPath] = /^([^:]+?)(?::|#L)(\d+)(?:[-:]L?\d+)?$/.exec(r.file.trim()) ?? []
      const file = citedPath(name)
      if (!file) return []
      const said = r.line ?? inPath
      const line = typeof said === 'number' || (typeof said === 'string' && /^\d+$/.test(said)) ? Number(said) : 0
      return [Number.isInteger(line) && line >= 1 && line <= MAX_LINE ? { file, line } : { file }]
    })
  )
}

/** What the card shows for an idea: up to three places, none (say so), or null for one saved before ideas carried evidence. */
export const evidenceShown = (idea: Idea): Evidence[] | null => (idea.evidence === undefined ? null : coerceEvidence(idea.evidence).slice(0, 3))

/** The idea with only the evidence that is there, marked when that leaves none. */
function withEvidence(idea: Idea, evidence: Evidence[]): Idea {
  return { ...idea, evidence, unverified: evidence.length ? undefined : true }
}

/** Which of the files these ideas cite exist: one check per file, once per brainstorm. One that fails is not found. */
async function citedFiles(ideas: Idea[], root: string): Promise<Set<string>> {
  const files = [...new Set(ideas.flatMap((i) => (i.evidence ?? []).map((e) => e.file)))]
  const found = await Promise.all(files.map((f) => request('fs:stat', joinPath(root, f)).then((s) => !!s && !s.dir, () => false)))
  return new Set(files.filter((_, i) => found[i]))
}

/**
 * Oracle's merged ideas, each with the evidence of every panel idea that went into it: the ones its
 * `ids` name, else the ones with its title, and only from the panelists it says it is from. What the merge reply cites itself is not used, since only
 * the panel's evidence was checked.
 */
function mergedIdeas(raw: unknown, panel: Idea[]): Idea[] {
  return coerceIdeas(raw).map(({ ids = [], ...idea }) => {
    const named = panel.filter((_, i) => ids.includes(i + 1))
    const found = named.length ? named : panel.filter((p) => p.title.toLowerCase() === idea.title.toLowerCase())
    const sources = idea.from.length ? found.filter((p) => p.from.some((f) => idea.from.includes(f))) : found
    return withEvidence(idea, union(sources.flatMap((s) => s.evidence ?? [])))
  })
}

/** `ids` is only on a merge reply: the panel ideas that went into each. */
export function coerceIdeas(raw: unknown, fallbackFrom?: PersonaId): (Idea & { ids?: number[] })[] {
  const arr = Array.isArray(raw) ? raw : Array.isArray((raw as any)?.ideas) ? (raw as any).ideas : []
  return arr
    .map((r: any): (Idea & { ids?: number[] }) | null => {
      const title = clip(r?.title, 80)
      const pitch = clip(r?.pitch ?? r?.description, 480)
      if (!title || !pitch) return null
      const effort = String(r?.effort ?? '').toUpperCase().charAt(0)
      const impact = Math.round(Number(r?.impact))
      const from = (Array.isArray(r?.from) ? r.from : fallbackFrom ? [fallbackFrom] : []).map((f: any) => String(f).toLowerCase().replace(/[^a-z]/g, '')).filter((f: string): f is PersonaId => ORDER.includes(f as PersonaId))
      return {
        id: ideaId(),
        title,
        pitch,
        why: r?.why ? clip(r.why, 200) : undefined,
        effort: (['S', 'M', 'L'] as const).find((e) => e === effort),
        impact: impact >= 1 && impact <= 5 ? impact : undefined,
        from: from.length ? [...new Set<PersonaId>(from)] : fallbackFrom ? [fallbackFrom] : [],
        evidence: coerceEvidence(r?.evidence),
        ...(Array.isArray(r?.ids) ? { ids: r.ids.filter((x: unknown) => Number.isInteger(x) || (typeof x === 'string' && /^\d+$/.test(x))).map(Number) } : {})
      }
    })
    .filter(Boolean) as (Idea & { ids?: number[] })[]
}

const COST = { S: 1, M: 2, L: 3 }
const score = (i: Idea) => (i.impact ?? 3) / COST[i.effort ?? 'M']

/** Among neighbours with the same score, the ones with evidence first. Nothing else moves, so a ranking stays the ranking. */
export function rankTies(ideas: Idea[]): Idea[] {
  const out: Idea[] = []
  for (let i = 0; i < ideas.length; ) {
    const s = score(ideas[i]!)
    let end = i + 1
    while (end < ideas.length && score(ideas[end]!) === s) end++
    const tied = ideas.slice(i, end)
    out.push(...tied.filter((x) => !x.unverified), ...tied.filter((x) => x.unverified))
    i = end
  }
  return out
}

/** Without a merge pass: everything, roughly ranked (impact up, effort down). */
const localRank = (ideas: Idea[]): Idea[] => rankTies([...ideas].sort((a, b) => score(b) - score(a))).slice(0, 12)

/** A short view of the board for the panel: team goal, console names, notes and plan lines. */
function boardHint(): string {
  const p = useApp.getState().project
  if (!p) return ''
  const ws = p.workspaces.find((w) => w.id === p.activeWorkspaceId)
  const notes = (ws?.nodes ?? [])
    .filter((n) => n.type === 'note' || n.type === 'text')
    .map((n) => clip(n.data?.text, 120))
    .filter(Boolean)
    .slice(0, 6)
  const consoles = allConsoles().map((c) => c.data.name as string)
  return [consoles.length ? `consoles: ${consoles.join(', ')}` : '', notes.length ? `notes: ${notes.join(' | ')}` : ''].filter(Boolean).join('\n')
}

const BRAINSTORM_W = 760
const BRAINSTORM_H = 620

/** Start a brainstorm on the board. Returns the node id. */
export function startBrainstorm(topic: string, opts: { near?: string; parentId?: string } = {}): string | null {
  const app = useApp.getState()
  const project = app.project
  if (!project || !topic.trim()) return null
  const panel = pickPanel()
  const t = topic.trim()
  const data: BrainstormData = { topic: t.charAt(0).toUpperCase() + t.slice(1), status: 'running', panel, ideas: [], startedAt: Date.now(), parentId: opts.parentId }
  const ws = project.workspaces.find((w) => w.id === project.activeWorkspaceId)
  const near = opts.near ? ws?.nodes.find((n) => n.id === opts.near) : undefined
  const id = app.addNode({
    type: 'brainstorm',
    title: `Brainstorm · ${clip(topic, 48)}`,
    w: BRAINSTORM_W,
    h: BRAINSTORM_H,
    // beside the brainstorm it goes deeper on, or wherever is free nearest that; else the view's middle
    ...(near && ws ? findFreeSpot(occupied(ws), { w: BRAINSTORM_W, h: BRAINSTORM_H }, { x: near.x + near.w + 60, y: near.y }, 60) : {}),
    data
  })
  window.setTimeout(() => useApp.getState().focusItem(id), 60)
  void run(id, data.topic, panel, project)
  return id
}

const update = (id: string, patch: Partial<BrainstormData>) => useApp.getState().updateNodeData(id, patch)
const dataOf = (id: string): BrainstormData | undefined => {
  const p = useApp.getState().project
  for (const w of p?.workspaces ?? []) {
    const n = w.nodes.find((x) => x.id === id)
    if (n) return n.data as BrainstormData
  }
  return undefined
}

/** Brainstorms running in this window (a saved one that says "running" after a restart was cut off). */
const active = new Set<string>()
export const isRunning = (id: string) => active.has(id)

async function run(id: string, topic: string, panel: Panelist[], project: { name: string; path: string }) {
  active.add(id)
  try {
    await runPanel(id, topic, panel, project)
  } finally {
    active.delete(id)
  }
}

async function runPanel(id: string, topic: string, panel: Panelist[], project: { name: string; path: string }) {
  const context = boardHint()
  const planner = readOnlyAgent(useApp.getState().settings.plannerAgent)
  const ask = async (p: Panelist): Promise<{ ideas: Idea[]; error?: string }> => {
    try {
      const res = await runCli({ prompt: panelPrompt(topic, p.persona, project, context), cwd: project.path, agentId: p.agentId }).promise
      const ideas = coerceIdeas(extractJson(res.text), p.persona)
      if (ideas.length) return { ideas }
      return { ideas, error: res.code !== 0 ? lastLine(res.text) || `exited with ${res.code}` : 'no ideas in its reply' }
    } catch (e: any) {
      return { ideas: [], error: String(e?.message ?? e).slice(0, 200) }
    }
  }
  const results = await Promise.all(
    panel.map(async (p, i) => {
      const t0 = Date.now()
      let seat = p
      let r = await ask(seat)
      // a CLI that can't run here (signed out, folder not trusted, …): the planner's takes the seat
      if (!r.ideas.length && seat.agentId !== planner) {
        seat = { ...p, agentId: planner, standInFor: p.agentId, standInWhy: shortWhy(r.error) }
        setPanelist(id, i, seat)
        r = await ask(seat)
      }
      setPanelist(id, i, r.ideas.length ? { ...seat, state: 'done', ms: Date.now() - t0, count: r.ideas.length } : { ...seat, state: 'failed', ms: Date.now() - t0, error: r.error })
      return { persona: p.persona, ideas: r.ideas }
    })
  )
  const replied = results.filter((r) => r.ideas.length)
  if (!replied.length) return update(id, { status: 'failed', error: 'None of the panel came back with ideas. Check that your agent CLIs are signed in.' })
  const there = await citedFiles(replied.flatMap((r) => r.ideas), project.path)
  // from the seat that sent it, whatever its reply says: a merged idea's sources are matched on it
  const all = replied.map((r) => ({ ...r, ideas: r.ideas.map((i) => withEvidence({ ...i, from: [r.persona] }, (i.evidence ?? []).filter((e) => there.has(e.file)))) }))
  const ideas = all.flatMap((r) => r.ideas)
  update(id, { status: 'merging', ideas: localRank(ideas) })
  try {
    const app = useApp.getState()
    const res = await runCli({ prompt: mergePrompt(topic, all), cwd: project.path, agentId: readOnlyAgent(app.settings.plannerAgent) }).promise
    const merged = mergedIdeas(extractJson(res.text), ideas)
    update(id, { status: 'done', ideas: merged.length ? rankTies(merged).slice(0, 10) : localRank(ideas) })
  } catch {
    update(id, { status: 'done' })
  }
  if (!document.hasFocus() && typeof Notification !== 'undefined') {
    try {
      new Notification('Brainstorm ready', { body: `${dataOf(id)?.ideas.length ?? 0} ideas on "${clip(topic, 60)}"` })
    } catch {
      /* notifications unavailable */
    }
  }
}

const lastLine = (t: string) => t.trim().split('\n').filter(Boolean).pop()?.slice(0, 200) ?? ''

/** Why a CLI couldn't take part, in a few words. */
export function shortWhy(err?: string): string {
  const e = err ?? ''
  if (/401|unauthori[sz]ed|not (logged|signed) in|log ?in|api key|authenticat/i.test(e)) return 'not signed in'
  if (/trust/i.test(e)) return 'folder not trusted'
  if (/not found|ENOENT|not installed|on your PATH/i.test(e)) return 'not installed'
  if (/rate.?limit|quota|429|usage limit/i.test(e)) return 'over its limit'
  if (/timed? ?out/i.test(e)) return 'timed out'
  return 'could not run'
}

function setPanelist(id: string, i: number, p: Panelist) {
  const d = dataOf(id)
  if (!d) return
  const panel = d.panel.map((x, k) => (k === i ? p : x))
  update(id, { panel })
}

function markIdea(id: string, ideaIdx: string, patch: Partial<Idea> | null) {
  const d = dataOf(id)
  if (!d) return
  update(id, { ideas: patch === null ? d.ideas.filter((x) => x.id !== ideaIdx) : d.ideas.map((x) => (x.id === ideaIdx ? { ...x, ...patch } : x)) })
}

// ---------------------------------------------------------------- what an idea can become

export async function ideaToTeam(nodeId: string, idea: Idea) {
  const d = dataOf(nodeId)
  const lead = await sendGoal(`${idea.title}: ${idea.pitch}${idea.why ? ` (Why: ${idea.why})` : ''}${d ? ` This came out of a brainstorm on "${d.topic}".` : ''}`)
  if (lead) markIdea(nodeId, idea.id, { done: 'team' }) // not when it was dismissed at the gate
}

/** Append it to PLAN.md (made if missing) under an "Ideas" heading. */
export async function ideaToPlan(nodeId: string, idea: Idea) {
  const app = useApp.getState()
  const root = app.project?.path
  if (!root) return
  const file = `${root}/PLAN.md`
  const exists = await request('fs:exists', file)
  const original = exists ? await request('fs:read', file) : null
  let text = original ?? '# Plan\n'
  const line = `- [ ] **${idea.title}**: ${idea.pitch}${idea.effort ? ` _(effort ${idea.effort})_` : ''}`
  if (!/^## Ideas\s*$/m.test(text)) text = text.replace(/\s*$/, '\n\n## Ideas\n')
  // after the last line of the Ideas section
  const lines = text.split('\n')
  const head = lines.findIndex((l) => /^## Ideas\s*$/.test(l))
  let at = head + 1
  while (at < lines.length && !/^#{1,2}\s/.test(lines[at] ?? '')) at++
  while (at > head + 1 && !(lines[at - 1] ?? '').trim()) at--
  lines.splice(at, 0, line)
  // base: refuse if PLAN.md changed since we read it (an agent editing it right now)
  const r = await request('fs:write', file, lines.join('\n').replace(/\n*$/, '\n'), original === null ? undefined : { base: original })
  if (r && r.ok === false) return app.toast('PLAN.md changed just now; try again', 'warn')
  markIdea(nodeId, idea.id, { done: 'plan' })
  app.toast(`Added to PLAN.md: ${idea.title}`, 'ok')
}

export function ideaDeeper(nodeId: string, idea: Idea) {
  markIdea(nodeId, idea.id, { done: 'deeper' })
  startBrainstorm(`${idea.title}: ${idea.pitch}`, { near: nodeId, parentId: nodeId })
}

export const dropIdea = (nodeId: string, idea: Idea) => markIdea(nodeId, idea.id, null)

/** A brainstorm card that has no topic yet (added by hand): give it one and start. */
export function startOn(nodeId: string, topic: string) {
  const project = useApp.getState().project
  const t = topic.trim()
  if (!project || !t) return
  const panel = pickPanel()
  useApp.getState().updateNode(nodeId, { title: `Brainstorm · ${clip(t, 48)}` })
  update(nodeId, { topic: t.charAt(0).toUpperCase() + t.slice(1), status: 'running', panel, ideas: [], startedAt: Date.now(), error: undefined })
  void run(nodeId, t, panel, project)
}

/** Run it again with a fresh panel (same topic). */
export function rerunBrainstorm(nodeId: string) {
  const d = dataOf(nodeId)
  const project = useApp.getState().project
  if (!d || !project) return
  const panel = pickPanel()
  update(nodeId, { status: 'running', panel, ideas: [], startedAt: Date.now(), error: undefined })
  void run(nodeId, d.topic, panel, project)
}

/** "brainstorm X", "let's brainstorm about X", "brainstorm ideas for X" → X */
export function brainstormTopic(text: string): string | null {
  const m = /^(?:let'?s\s+|can we\s+|please\s+)?brainstorm(?:\s+(?:about|on|ideas\s+(?:for|about|on)|some\s+ideas\s+(?:for|about|on)|ways\s+to))?[\s:,-]+(.{3,})$/i.exec(text.trim())
  return m?.[1] ? m[1].trim().replace(/[?.!]+$/, '') : null
}
