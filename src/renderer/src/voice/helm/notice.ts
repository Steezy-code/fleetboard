// Oracle speaks first: twice a minute it looks over the board for what a person would want pointed out, by
// the fixed rules below and without asking a model. What it finds goes up on Oracle's card as a notice:
// quiet, one at a time, and nothing runs until the user picks.
import { stripAnsi } from '@shared/ansi'
import type { TokenLimit } from '@shared/limit'
import type { ConsoleStatus } from '@shared/types'
import { fmtTokens } from '../../continuity/format'
import { consoleTail, terminals } from '../../engine/consoles'
import { activeLead, useFleet } from '../../engine/fleet'
import { stopHolds } from '../../engine/panic'
import { frontItem, useInbox } from '../../fleet/inboxModel'
import { journal } from '../../lib/journal'
import { allConsoles, useApp } from '../../state/store'
import { ciItems, fixerFor, useCi } from '../../workbench/ciStore'
import type { Action } from '../actions'
import { useBar } from '../bar'
import { useVoice } from '../thread'
import { dismissHelm, type HelmOption, showHelm, useHelm } from './helm'

// ponytail: fixed thresholds; make them settings only when someone asks.
const MIN = 60_000
const LOOK_MS = 30_000
/** longer than this between two looks, and nobody was watching: the computer slept, or the board was not open */
const GAP_MS = 90_000
const STUCK_MS = 10 * MIN
const SAME_ERROR = 3
const LINES = 200
const READY_MS = 3 * MIN
const NEARLY = 0.8
const RED_MS = 5 * MIN
const AGAIN_MS = 30 * MIN

// ---------------------------------------------------------------- the rules

export interface Signal {
  key: string
  kind: 'stuck' | 'idle-with-plan' | 'conflict' | 'spend' | 'ci-red-unowned'
  consoleIds: string[]
  detail: string
  /** what a console printed: for the card only, since it may hold a secret and the Night log is a file */
  said?: string
}

/** The board as the rules see it. */
export interface NoticeSnapshot {
  consoles: {
    id: string
    name: string
    status: ConsoleStatus | undefined
    /** since when it has this status and, while it works, has shown nothing new */
    since: number
    /** when its clocks last started again: its Resume, or the first look after a gap */
    held: number
    /** error lines on its screen: how often each is there, and when that last went up */
    errors: { line: string; times: number; at: number }[]
    limit?: TokenLimit
  }[]
  /** the team at work: `todo` is the tasks nobody has started, `changed` the files each worker's worktree has changed */
  team: { lead: string; members: string[]; todo: number; changed: { id: string; paths: string[] }[] } | null
  /** a workflow that is red on the default branch and has no fixer */
  ci: { key: string; workflow: string; branch: string; since: number } | null
}

/** Other people's words on a card: one line, cut short, with nothing in it that is not seen. */
function plain(s: string, max = 140): string {
  const t = [...stripAnsi(s).replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim()]
  return t.length > max ? `${t.slice(0, max - 1).join('')}…` : t.join('')
}

const minutes = (ms: number) => Math.floor(ms / MIN)

/** What there is to point out, most pressing first. */
export function signals(now: number, snap: NoticeSnapshot): Signal[] {
  const out: Signal[] = []
  const by = new Map(snap.consoles.map((c) => [c.id, c]))
  const name = (id: string) => plain(by.get(id)?.name ?? id, 40)

  for (const c of snap.consoles) {
    if (c.status !== 'working' || now - c.held < STUCK_MS) continue
    const found = { key: `stuck:${c.id}`, kind: 'stuck' as const, consoleIds: [c.id] }
    const error = c.errors.find((e) => e.times >= SAME_ERROR && now - e.at <= STUCK_MS)
    if (error) out.push({ ...found, detail: `${name(c.id)} has printed the same error ${error.times} times.`, said: plain(error.line) })
    else if (now - c.since >= STUCK_MS) out.push({ ...found, detail: `${name(c.id)} has been working for ${minutes(now - c.since)} minutes with nothing new on its screen.` })
  }

  const team = snap.team
  team?.changed.forEach((a, i) => {
    const mine = new Set(a.paths)
    for (const b of team.changed.slice(i + 1)) {
      const [file, ...more] = b.paths.filter((p) => mine.has(p))
      if (!file) continue
      const rest = more.length ? ` and ${more.length} more file${more.length === 1 ? '' : 's'}` : ''
      out.push({ key: `conflict:${[a.id, b.id].sort().join(':')}`, kind: 'conflict', consoleIds: [a.id, b.id], detail: `${name(a.id)} and ${name(b.id)} have both changed ${plain(file)}${rest}.` })
    }
  })

  if (snap.ci && now - snap.ci.since >= RED_MS)
    out.push({ key: `ci:${snap.ci.key}`, kind: 'ci-red-unowned', consoleIds: [], detail: `The build “${plain(snap.ci.workflow, 60)}” has been red on ${plain(snap.ci.branch, 60)} for ${minutes(now - snap.ci.since)} minutes, and no agent is on it.` })

  if (team?.todo && team.members.length) {
    const ready = team.members.map((id) => by.get(id))
    if (ready.every((c) => c?.status === 'idle' && now - c.since >= READY_MS))
      out.push({
        key: `idle:${team.lead}`,
        kind: 'idle-with-plan',
        consoleIds: team.members,
        detail: `Everyone on the team has been ready for ${minutes(now - Math.max(...ready.map((c) => c!.since)))} minutes, and the plan still has ${team.todo === 1 ? 'a task' : `${team.todo} tasks`} that nobody has started.`
      })
  }

  for (const { id, status, limit: l } of snap.consoles)
    if (l && !l.hit && l.used >= l.tokens * NEARLY && status !== 'paused')
      out.push({ key: `spend:${id}`, kind: 'spend', consoleIds: [id], detail: `${name(id)} has used ${Math.floor((l.used / l.tokens) * 100)}% of its token limit, ${fmtTokens(l.used)} of ${fmtTokens(l.tokens)}. It is paused when it gets there.` })
  return out
}

/** The one to show now: the first that has not been shown within the half hour. */
export const nextNotice = (sigs: Signal[], shown: Record<string, number>, now: number): Signal | null => sigs.find((s) => !(now - (shown[s.key] ?? -Infinity) < AGAIN_MS)) ?? null

// ---------------------------------------------------------------- what a console has on its screen

/** What makes a line one that reports an error, word for word (any case, singular or plural). */
const ERROR_WORDS = [
  'error', 'exception', 'err!', 'fail', 'failed', 'failure', 'fatal', 'panic', 'panicked', 'traceback', 'denied', 'refused', 'timed out', 'not found', 'cannot find',
  'enoent', 'eacces', 'eperm', 'eaddrinuse', 'econnrefused', 'econnreset', 'etimedout'
]
/** One of them as a word of its own, or at the end of one ("TypeError"): not in a file's name, a path or a call. */
const ERROR = new RegExp(`(?:${ERROR_WORDS.join('|')})(?<![./\\\\-][\\w!]*)s?(?![\\w(/\\\\-]|\\.\\w)`, 'i')
const NO_ERROR = /\b(?:0|no|zero|without)\s+(?:errors?|fail(?:ed|ures?)|exceptions?)\b|\b(?:errors?|fail(?:ed|ures?)?)\s*[:=]?\s*0\b/gi
/** What the user typed, and how Claude Code heads any command that failed: the same words for a different error each time. */
const NOT_ONE = /^[❯›>]\s|^error: exit code \d+\W*$/i

const timeless = (s: string) =>
  s
    .replace(/\b\d{4}-\d\d-\d\d(?:T|\b)/g, ' ')
    .replace(/(?<![\w:.])\d{1,2}:\d\d(?::\d\d(?:[.,]\d+)?)?Z?(?![\w:])/g, ' ')
    .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|secs?|seconds?|m|mins?|minutes?|h|hours?)\b/g, ' ')

/** A test run's failures can differ in no more than the number in their names. Past this many such lines they are a list. */
const LIST = 5

/** The error lines among these, and how often each is there. (A screen's text has no colours left to take out.) */
function errorLines(lines: string[]): Map<string, { line: string; times: number }> {
  const found = new Map<string, { line: string; forms: Map<string, number> }>()
  for (const raw of lines) {
    // (less the mark a CLI hangs its output on)
    const line = raw.replace(/^[\s⎿●•│└├─]+/, '').trim()
    if (NOT_ONE.test(line) || !ERROR.test(line.replace(NO_ERROR, ' '))) continue
    const form = timeless(line).replace(/(?<=[\w)\]])(?::\d+){1,2}\b|\(\d+, ?\d+\)|(?<=\bline )\d+/g, '').replace(/\s+/g, ' ')
    const key = form.replace(/(?<=[\p{L}_-])\d+(?![\p{L}\p{N}_])/gu, '')
    const e = found.get(key) ?? { line, forms: new Map<string, number>() }
    e.line = line
    e.forms.set(form, (e.forms.get(form) ?? 0) + 1)
    found.set(key, e)
  }
  return new Map([...found].map(([key, { line, forms }]) => {
    const n = [...forms.values()]
    return [key, { line, times: n.length > LIST ? Math.max(...n) : n.reduce((a, b) => a + b, 0) }]
  }))
}

/**
 * What a screen says, less what a program that only waits keeps changing: its clock and its spinner.
 * ponytail: a CLI that swaps the words beside its spinner looks as if it had something new.
 */
const fingerprint = (lines: string[]) => timeless(lines.slice(-40).join('\n')).replace(/[^\p{L}\p{N}]+/gu, ' ')

/** The last lines a console printed: from the window's own terminal where its tile is up, else from main. */
async function lastLines(id: string): Promise<string[]> {
  const b = terminals.get(id)?.buffer.active
  if (!b) return (await consoleTail(id, LINES * 120)).split('\n').slice(-LINES)
  const out: string[] = []
  // a wrapped row goes on from the one above it, as in main's (screen.ts), so both give the same lines
  let rest = ''
  for (let y = b.length - 1; y >= 0 && out.length < LINES; y--) {
    const row = b.getLine(y)!
    const text = row.translateToString(!rest) + rest
    rest = row.isWrapped ? text : ''
    if (!row.isWrapped && (text || out.length)) out.push(text)
  }
  return out.reverse()
}

// ---------------------------------------------------------------- the watch

interface Watched {
  since: number
  held: number
  print?: string
  readAt?: number
  errors: Map<string, { line: string; times: number; at: number }>
}

const watched = new Map<string, Watched>()
/** when a red workflow was first seen red */
const red = new Map<string, number>()
let last = 0
let looking = false
/** the notice on the card */
let up: Signal | null = null
// ponytail: in memory, so the half hour starts again with the app
const shown: Record<string, number> = {}
/** written in the Night log, and since then only made way: not written again when it comes back */
const written: Record<string, number> = {}

function watchedOf(id: string, now: number): Watched {
  let w = watched.get(id)
  if (!w) watched.set(id, (w = { since: now, held: 0, errors: new Map() }))
  return w
}

/**
 * Take in what a working console shows. Lines have no time on them, so an error that is there more often
 * than at the last reading came after that reading, and what is there at the first one is history.
 * ponytail: one that arrives as another leaves the 200 lines is not counted.
 */
function read(w: Watched, lines: string[], now: number) {
  const print = fingerprint(lines)
  if (w.print !== undefined && w.print !== print) w.since = now
  w.print = print
  const { readAt = 0, errors: before } = w
  w.errors = new Map([...errorLines(lines)].map(([key, e]) => {
    const was = before.get(key)
    return [key, { ...e, at: e.times > (was?.times ?? 0) ? readAt : was!.at }]
  }))
  w.readAt = now
}

async function snapshot(now: number): Promise<NoticeSnapshot> {
  const app = useApp.getState()
  const gap = now - last > GAP_MS
  last = now
  if (gap) {
    watched.clear()
    red.clear()
  }
  const here = allConsoles().filter((c) => app.live[c.id])
  const ids = new Set(here.map((c) => c.id))
  for (const id of watched.keys()) if (!ids.has(id)) watched.delete(id)

  const consoles: NoticeSnapshot['consoles'] = []
  for (const c of here) {
    const w = watchedOf(c.id, now)
    if (gap) w.held = now
    // one that is still pausing, or not wholly paused, is no more at work than one that is
    const status = app.doubts[c.id] ? 'paused' : app.statuses[c.id]
    if (status === 'working') {
      await lastLines(c.id).then((lines) => read(w, lines, now), () => {})
      // a millisecond for each adds up on a full board, so frames, keys and output go in between
      await window.scheduler?.postTask(() => {})
    }
    consoles.push({ id: c.id, name: String(c.data.name ?? c.id), status, since: w.since, held: w.held, errors: [...w.errors.values()], limit: c.data.limit as TokenLimit | undefined })
  }

  const fleet = useFleet.getState().state
  const lead = activeLead()
  const mates = Object.values(fleet?.members ?? {}).filter((m) => ids.has(m.id) && (m.id === lead?.id || m.leadId === lead?.id) && m.status !== 'closed' && m.status !== 'merged')
  const team = lead && {
    lead: lead.id,
    members: mates.map((m) => m.id),
    todo: fleet!.tasks.filter((t) => t.status === 'todo').length,
    // main's sample of what each worker has not committed yet (main/live.ts), so no git runs for this. It
    // misses two that changed one file where either has committed it: that shows when the Lead merges.
    changed: mates.filter((m) => m.branch && m.status === 'working').map((m) => ({ id: m.id, paths: m.diff?.paths ?? [] }))
  }

  // the CI state the badge polls anyway, which is that of the branch checked out here
  const s = useCi.getState().status
  const failing = s?.ok && s.branch === s.defaultBranch ? ciItems(s).filter((i) => i.run && i.state === 'failing' && !fixerFor(i.key)) : []
  for (const key of red.keys()) if (!failing.some((i) => i.key === key)) red.delete(key)
  for (const i of failing) if (!red.has(i.key)) red.set(i.key, now)
  const [first] = failing
  const ci = first ? { key: `${s?.ok && s.slug}:${first.key}`, workflow: first.run!.workflow, branch: first.branch, since: red.get(first.key)! } : null
  return { consoles, team: team ?? null, ci }
}

/** Something the user has in front of them, which a notice neither covers nor takes the answer to. (On a console that has the whole screen it would lie over the text, with no bar to type it away in.) */
const inFront = () => {
  const app = useApp.getState()
  return !!(app.panel || app.focusedNode || app.confirms.length || useVoice.getState().pending || useHelm.getState().thinking || frontItem())
}

/** Look over the board once: put a notice up, or take the one that is up away when its cause is gone. */
export async function look() {
  const { project, settings } = useApp.getState()
  if (!project || looking || settings.helm === false || settings.oracleSpeaksFirst === false) return
  looking = true
  try {
    const now = Date.now()
    const snap = await snapshot(now)
    // another board, or switched off, while main was asked for a screen
    if (last !== now) return
    const sigs = stopHolds() ? [] : signals(now, snap)
    if (up) {
      if (sigs.some((s) => s.key === up?.key)) return
      settle("Oracle's notice went by itself")
      return dismissHelm()
    }
    const s = nextNotice(sigs, shown, now)
    if (s && !inFront() && !useHelm.getState().card && useVoice.getState().phase === 'idle' && !useBar.getState().filled) show(s, now)
  } finally {
    looking = false
  }
}

function show(s: Signal, now: number) {
  const options = routes(s)
  up = s
  shown[s.key] = now
  showHelm({ reply: s.said ? `${s.detail} “${s.said}”` : s.detail, options, auto: null }, '', 'notice', (picked) => settle(picked ? `You picked “${picked.label}” on Oracle's notice` : "You said “Not now” to Oracle's notice"))
  if (now - (written[s.key] ?? -Infinity) < AGAIN_MS) return
  written[s.key] = now
  journal('notice.shown', `Oracle noticed: ${s.detail} It offered ${options.map((o) => `“${o.label}”`).join(' and ')}.`, { key: s.key, consoles: s.consoleIds })
}

/** What came of the notice that is up. The half hour counts from here, however long it was up. */
function settle(how: string) {
  if (!up) return
  const s = up
  up = null
  shown[s.key] = Date.now()
  delete written[s.key]
  journal('notice.end', `${how}: ${s.detail}`, { key: s.key, consoles: s.consoleIds })
}

// ---------------------------------------------------------------- what it offers

// The words a route sends are these and no others: nothing a console, a file or an agent said is in them.
const ASK_BLOCKED = 'What is blocking you? Say it in one or two sentences, and say what you need from me.'
const ASK_CONFLICT = 'Two of your workers have changed the same file. Which of them should keep it, and does the other one know?'
const ASK_IDLE = 'Everyone on the team is ready, and the plan still has a task that nobody has started. Is something holding it up?'

const send = (label: string, to: string, text: string): HelmOption => ({ kind: 'send', label, detail: '', targets: [to], text, submit: true })
const act = (label: string, action: Action): HelmOption => ({ kind: 'actions', label, detail: '', actions: [action] })

function routes(s: Signal): HelmOption[] {
  const [id = ''] = s.consoleIds
  const c = allConsoles().find((x) => x.id === id)
  const showIt = act('Show it', { type: 'focus', target: id })
  const pauseIt = act('Pause it', { type: 'pause', targets: [id] })
  const lead = activeLead()?.id
  switch (s.kind) {
    case 'stuck':
      // a shell runs what is typed into it
      return [c?.data.agentId === 'shell' || c?.data.command ? pauseIt : send('Ask it what is blocking', id, ASK_BLOCKED), showIt]
    case 'conflict':
      return [act('Pause both', { type: 'pause', targets: s.consoleIds }), ...(lead ? [send('Ask the Lead about it', lead, ASK_CONFLICT)] : [])]
    case 'idle-with-plan':
      return [...(lead ? [send('Ask the Lead about it', lead, ASK_IDLE)] : []), { kind: 'panel', label: 'Open the mission map', detail: '', panel: 'missionMap' }]
    case 'spend':
      return [pauseIt, showIt]
    case 'ci-red-unowned':
      return [{ kind: 'panel', label: 'Open CI', detail: '', panel: 'ci' }]
  }
}

// ---------------------------------------------------------------- lifecycle

/** Something came in front of the notice: it goes, unanswered, and may be back at a later look. */
const makeWay = () => void (up && inFront() && dismissHelm())

export function watchNotices() {
  window.setInterval(() => void look(), LOOK_MS)
  useHelm.subscribe((s) => {
    // gone without an answer: it made way, and that is not a showing the half hour counts from
    if (up && s.card?.source !== 'notice') {
      delete shown[up.key]
      up = null
    } else makeWay()
  })
  useVoice.subscribe(makeWay)
  useInbox.subscribe(makeWay)
  useApp.subscribe((s, was) => {
    if (s.project?.id !== was.project?.id || s.settings.helm !== was.settings.helm || s.settings.oracleSpeaksFirst !== was.settings.oracleSpeaksFirst) {
      last = 0
      if (up) dismissHelm()
    }
    if (s.statuses !== was.statuses)
      for (const id in s.statuses) {
        if (s.statuses[id] === was.statuses[id]) continue
        const now = Date.now()
        const w = watchedOf(id, now)
        w.since = now
        w.print = undefined
        if (was.statuses[id] === 'paused') w.held = now
      }
    makeWay()
  })
}
