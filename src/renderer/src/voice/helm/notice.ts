// Oracle speaks first: twice a minute it looks over the board for what a person would want pointed out, by
// the fixed rules below and without asking a model. What it finds goes up on a card of its own (NoticeCard):
// quiet, one at a time, and answered there or nowhere. Nothing runs until the user picks.
import { create } from 'zustand'
import type { TokenLimit } from '@shared/limit'
import type { ConsoleStatus } from '@shared/types'
import { fmtTokens } from '../../continuity/format'
import { consoleTail, isLive, isShell, leftOut, pauseConsoles, showConsole } from '../../engine/consoles'
import { activeLead, delivered, useFleet } from '../../engine/fleet'
import { stopHolds } from '../../engine/panic'
import { openItem, useInbox } from '../../fleet/inboxModel'
import { request } from '../../lib/api'
import { journal } from '../../lib/journal'
import { allConsoles, useApp } from '../../state/store'
import { useBar } from '../bar'
import { useVoice } from '../thread'
import { dismissHelm, mayRunIn, useHelm } from './helm'
import { type ErrorSeen, plain, read, type Watched } from './noticeScreen'
import { summarise } from './tried'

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
const AGAIN_MS = 30 * MIN
/** hands at work: this long after a key or a click nothing comes up */
const HANDS_MS = 3000
/** and this long after it came up it takes no click, which was on its way to something else */
const SETTLE_MS = 600

// ---------------------------------------------------------------- the rules

export interface Signal {
  key: string
  kind: 'stuck' | 'idle-with-plan' | 'conflict' | 'spend'
  consoleIds: string[]
  detail: string
  /** what a console printed, or the files: for the card only, since it may hold a secret and the Night log is a file */
  said?: string
}

/** The board as the rules see it. */
export interface NoticeSnapshot {
  consoles: (Pick<Watched, 'since' | 'held'> & { id: string; name: string; status: ConsoleStatus | undefined; errors: ErrorSeen[]; limit?: TokenLimit })[]
  /** the team at work: `todo` is the tasks nobody has started, `changed` the files each worker at work has changed in its worktree */
  team: { lead: string; members: string[]; todo: number; changed: { id: string; paths: string[] }[] } | null
}

const minutes = (ms: number) => Math.floor(ms / MIN)

/** What there is to point out, most pressing first. */
export function signals(now: number, { consoles, team }: NoticeSnapshot): Signal[] {
  const out: Signal[] = []
  const by = new Map(consoles.map((c) => [c.id, c]))
  const name = (id: string) => plain(by.get(id)?.name ?? id, 40)

  for (const c of consoles) {
    if (c.status !== 'working' || now - c.held < STUCK_MS) continue
    const found = { key: `stuck:${c.id}`, kind: 'stuck' as const, consoleIds: [c.id] }
    // ponytail: an agent that gets from five of them to three to one, run by run, is called stuck too
    const error = c.errors.find((e) => e.times >= SAME_ERROR && e.looks >= SAME_ERROR && now - e.at <= STUCK_MS)
    // a Lead whose workers are at work waits for them, and says the same about it again and again
    const waits = c.id === team?.lead && team.changed.length > 0
    if (error) out.push({ ...found, detail: `${name(c.id)} has printed the same error ${error.times} times.`, said: plain(error.line) })
    else if (!waits && now - c.since >= STUCK_MS) out.push({ ...found, detail: `${name(c.id)} has been working for ${minutes(now - c.since)} minutes with nothing new on its screen.` })
  }

  team?.changed.forEach((a, i) => {
    const mine = new Set(a.paths)
    for (const b of team.changed.slice(i + 1)) {
      const files = b.paths.filter((p) => mine.has(p))
      if (files.length)
        out.push({ key: `conflict:${[a.id, b.id].sort().join(':')}`, kind: 'conflict', consoleIds: [a.id, b.id], detail: `${name(a.id)} and ${name(b.id)} have both changed the same ${files.length === 1 ? 'file' : `${files.length} files`}.`, said: plain(files.join(', ')) })
    }
  })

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

  for (const { id, status, limit: l } of consoles)
    if (l && !l.hit && l.used >= l.tokens * NEARLY && status !== 'paused')
      out.push({ key: `spend:${id}`, kind: 'spend', consoleIds: [id], detail: `${name(id)} has used ${Math.floor((l.used / l.tokens) * 100)}% of its token limit, ${fmtTokens(l.used)} of ${fmtTokens(l.tokens)}. It is paused when it gets there.` })
  return out
}

/** The one to show now: the first that has not been shown within the half hour. */
export const nextNotice = (sigs: Signal[], shown: Record<string, number>, now: number): Signal | null => sigs.find((s) => !(now - (shown[s.key] ?? -Infinity) < AGAIN_MS)) ?? null

// ---------------------------------------------------------------- a look at the board

const watched = new Map<string, Watched>()
let last = 0
let looks = Promise.resolve()
/** the last key or click in this window */
let hands = 0
// ponytail: in memory, so the half hour starts again with the app
const shown: Record<string, number> = {}
/** written in the Night log, and since then only made way: when its cause was last there. Not written again when it comes back, unless that is half an hour ago. */
const written: Record<string, number> = {}

/** The notice on the card, if there is one. */
export const useNotice = create<{ up: { signal: Signal; routes: Route[]; at: number } | null }>(() => ({ up: null }))

function watchedOf(id: string, now: number): Watched {
  let w = watched.get(id)
  if (!w) watched.set(id, (w = { since: now, held: 0, errors: new Map() }))
  return w
}

async function snapshot(now: number): Promise<NoticeSnapshot> {
  const app = useApp.getState()
  const gap = now - last > GAP_MS
  last = now
  if (gap) watched.clear()
  const here = allConsoles().filter((c) => app.live[c.id])
  const ids = new Set(here.map((c) => c.id))
  for (const id of watched.keys()) if (!ids.has(id)) watched.delete(id)

  const consoles: NoticeSnapshot['consoles'] = []
  for (const c of here) {
    const w = watchedOf(c.id, now)
    if (gap) w.held = now
    // one that is still pausing, or not wholly paused, is no more at work than one that is
    const status = app.doubts[c.id] ? 'paused' : app.statuses[c.id]
    // One after the other, so that neither process is held for the sum of them.
    // ponytail: 12,000 characters keep a look at 50 consoles under 20 ms in main; lines of more than 60 are then fewer than 200
    if (status === 'working') await consoleTail(c.id, LINES * 60).then((text) => read(w, text.split('\n').slice(-LINES), now), () => {})
    consoles.push({ id: c.id, name: String(c.data.name ?? c.id), status, since: w.since, held: w.held, errors: [...w.errors.values()], limit: c.data.limit as TokenLimit | undefined })
  }

  const fleet = useFleet.getState().state
  const lead = activeLead()
  if (!fleet || !lead) return { consoles, team: null }
  const mates = Object.values(fleet.members).filter((m) => ids.has(m.id) && (m.id === lead.id || m.leadId === lead.id) && m.status !== 'closed' && m.status !== 'merged')
  return {
    consoles,
    team: {
      lead: lead.id,
      members: mates.map((m) => m.id),
      todo: fleet.tasks.filter((t) => t.status === 'todo').length,
      // main's sample of what each worker has not committed yet (main/live.ts), so no git runs for this. It
      // misses two that changed one file where either has committed it: that shows when the Lead merges.
      changed: mates.filter((m) => m.role === 'worker' && m.status === 'working').map((m) => ({ id: m.id, paths: m.diff?.paths ?? [] }))
    }
  }
}

/** Something else has the user's eyes or hands: a notice waits for it, and makes way for it. (On a console that has the whole screen it would lie over the text.) */
function inFront() {
  const app = useApp.getState()
  const voice = useVoice.getState()
  const helm = useHelm.getState()
  return !!(app.panel || app.drawer || app.focusedNode || app.confirms.length || voice.pending || voice.phase !== 'idle' || helm.thinking || helm.card || openItem() || useBar.getState().filled)
}

/** Look over the board once, after a look that is under way: what changed since that one began may not be in it. */
export const look = () => (looks = looks.then(lookNow, lookNow))

/** Put a notice up, or take the one that is up away when its cause is gone. */
async function lookNow() {
  const { project, settings } = useApp.getState()
  if (!project || settings.helm === false || settings.oracleSpeaksFirst === false) return
  const now = Date.now()
  const snap = await snapshot(now)
  // another board, or switched off, while main was asked for a screen
  if (last !== now) return
  const sigs = stopHolds() ? [] : signals(now, snap)
  for (const { key } of sigs) if (now - (written[key] ?? -Infinity) < AGAIN_MS) written[key] = now
  const { up } = useNotice.getState()
  if (up) {
    if (!sigs.some((s) => s.key === up.signal.key)) settle(up.signal, "Oracle's notice went by itself")
    return
  }
  const s = nextNotice(sigs, shown, now)
  if (s && !inFront() && Date.now() - hands >= HANDS_MS) show(s)
}

function show(s: Signal) {
  const at = Date.now()
  const routes = routesOf(s)
  shown[s.key] = at
  useNotice.setState({ up: { signal: s, routes, at } })
  if (at - (written[s.key] ?? -Infinity) < AGAIN_MS) return
  written[s.key] = at
  journal('notice.shown', `Oracle noticed: ${s.detail} It offered ${new Intl.ListFormat('en-GB').format(routes.map((r) => `“${r.label}”`))}.`, { key: s.key, consoles: s.consoleIds })
}

/** What came of a notice. The half hour counts from here, however long it was up. */
function settle(s: Signal, how: string) {
  useNotice.setState({ up: null })
  shown[s.key] = Date.now()
  delete written[s.key]
  journal('notice.end', `${how}: ${s.detail}`, { key: s.key, consoles: s.consoleIds })
}

/** It goes unanswered, and may be back at a later look: that was no showing the half hour counts from. */
function makeWay() {
  const { up } = useNotice.getState()
  if (!up) return
  delete shown[up.signal.key]
  useNotice.setState({ up: null })
}

// ---------------------------------------------------------------- what it offers, and the answer

interface Route {
  label: string
  /** all that it does, and all that it would say */
  detail: string
  run: () => unknown
  /** the console it types into, and the words */
  says?: { to: string; text: string }
  /** it only asks Oracle, and `run` is false when no answer came of it */
  asks?: true
}

// The words a route sends are these and no others: nothing a console, a file or an agent said is in them.
const ASK_BLOCKED = 'What is blocking you? Say it in one or two sentences, and say what you need from me.'
const ASK_CONFLICT = 'Two of your workers have changed the same file. Which of them should keep it, and does the other one know?'
const ASK_IDLE = 'Everyone on the team is ready, and the plan still has a task that nobody has started. Is something holding it up?'

/**
 * Into its own terminal and at once: a team's messages wait until a console is idle, which a stuck one is not.
 * Main types nothing into one that has ended, is paused or asks something itself, where the words and Enter
 * would answer it. That last one is shown instead.
 */
async function askNow(id: string, name: string, text: string, done = `Asked ${name}`) {
  const typed = await request('pty:say', id, text)
  const { statuses, toast } = useApp.getState()
  if (!typed && (statuses[id] === 'needs-you' || (await request('pty:prompt', id)))) {
    showConsole(id)
    return toast(`${name} is asking you something, so nothing was typed. Answer that first.`, 'warn')
  }
  if (!typed && statuses[id] === 'paused') return toast(`${name} is paused, so nothing was sent.`, 'warn')
  // it was answered a moment ago (main/pty.ts asking)
  if (!typed && isLive(id) && statuses[id] !== 'exited' && statuses[id] !== 'done') return toast(`${name} could not take that just now, so nothing was sent. Try again in a moment.`, 'warn')
  if (delivered(typed, name)) toast(done, 'ok')
}

function routesOf(s: Signal): Route[] {
  const [id = ''] = s.consoleIds
  const c = allConsoles().find((x) => x.id === id)
  const name = String(c?.data.name ?? id)
  const lead = activeLead()
  const showIt: Route = { label: 'Show it', detail: `Go to ${name}`, run: () => showConsole(id) }
  const pauseIt: Route = { label: 'Pause it', detail: `Pause ${name}`, run: () => pauseConsoles([id]) }
  const summary: Route = { label: 'Summarise what it tried', detail: `Oracle reads the end of its terminal. Nothing is sent to ${name}.`, asks: true, run: () => summarise(id, name) }
  const says = (label: string, to: string, who: string, text: string, run: () => unknown): Route => ({ label, detail: `Send to ${who}: “${text}”`, run, says: { to, text } })
  // as a message of the team's, which also ends a Lead's wait for reports
  const askLead = (text: string): Route[] =>
    lead ? [says('Ask the Lead about it', lead.id, lead.name, text, async () => {
      if (delivered(await request('fleet:userMessage', lead.id, text), lead.name)) useApp.getState().toast(`Asked ${lead.name}`, 'ok')
    })] : []
  switch (s.kind) {
    case 'stuck':
      // a shell runs what is typed into it
      return [isShell(id) ? pauseIt : says('Ask it what is blocking', id, name, ASK_BLOCKED, () => askNow(id, name, ASK_BLOCKED)), summary, showIt]
    case 'conflict':
      return [{ label: 'Pause both', detail: `Pause ${s.consoleIds.map((x) => allConsoles().find((n) => n.id === x)?.data.name ?? x).join(' and ')}`, run: () => pauseConsoles(s.consoleIds) }, ...askLead(ASK_CONFLICT)]
    case 'idle-with-plan':
      return [...askLead(ASK_IDLE), { label: 'Open the mission map', detail: 'See the plan and who is on what', run: () => useApp.getState().openPanel('missionMap') }]
    case 'spend':
      return [pauseIt, showIt]
  }
}

/** The notice that is up, once it has been there long enough for a click to be meant for it. */
const answerable = () => {
  const { up } = useNotice.getState()
  return up && Date.now() - up.at >= SETTLE_MS ? up : null
}

export async function pick(i: number) {
  const up = answerable()
  const r = up?.routes[i]
  if (!up || !r) return
  // An agent that approves by itself is asked about first, as for Oracle's own words. That question is in
  // front of the notice, which makes way; declined, nothing was picked and the notice may be back.
  if (r.says && !(await mayRunIn([{ type: 'send', targets: [r.says.to], text: r.says.text, submit: true }]))) return
  const picked = `You picked “${r.label}” on Oracle's notice`
  if (r.asks) {
    // It makes way while Oracle reads. Nothing came of that: it is back with its other buttons, unless the hands went on to something else.
    const click = hands
    if (await r.run()) return settle(up.signal, picked)
    if (hands === click) hands = 0
    return look()
  }
  settle(up.signal, picked)
  await r.run()
}

/** The click on the step that Oracle's card suggests (tried.ts), and the only way it goes out. */
export async function sendStep() {
  const { tried } = useHelm.getState()
  if (!tried?.to || Date.now() - tried.at < SETTLE_MS) return
  const { to, next } = tried
  // its tile was closed, or it is on another board, where nobody would be asked whether it approves by itself
  if (!allConsoles().some((c) => c.id === to.id)) {
    dismissHelm()
    return useApp.getState().toast(`${to.name} is not on this board, so nothing was sent.`, 'warn')
  }
  // a shell by now: its agent was taken out of the settings
  if (isShell(to.id)) {
    dismissHelm()
    return useApp.getState().toast(`Nothing was sent. ${leftOut([to.id])}`, 'warn')
  }
  if (!(await mayRunIn([{ type: 'send', targets: [to.id], text: next, submit: true }]))) return
  // a second click, or another card while that was asked
  if (useHelm.getState().tried !== tried) return
  dismissHelm()
  await askNow(to.id, to.name, next, `Sent to ${to.name}`)
}

export function notNow() {
  const up = answerable()
  if (up) settle(up.signal, "You said “Not now” to Oracle's notice")
}

// ---------------------------------------------------------------- lifecycle

export function watchNotices() {
  window.setInterval(() => void look(), LOOK_MS)
  for (const type of ['keydown', 'pointerdown']) window.addEventListener(type, () => (hands = Date.now()), true)
  const check = () => void (inFront() && makeWay())
  for (const store of [useHelm, useVoice, useInbox, useBar]) store.subscribe(check)
  useApp.subscribe((s, was) => {
    // Oracle's card is about the board it was asked on, and its buttons type into the consoles there
    if (s.project?.id !== was.project?.id) dismissHelm()
    if (s.project?.id !== was.project?.id || s.settings.helm !== was.settings.helm || s.settings.oracleSpeaksFirst !== was.settings.oracleSpeaksFirst) {
      last = 0
      makeWay()
    }
    if (s.statuses !== was.statuses)
      for (const id in s.statuses) {
        if (s.statuses[id] === was.statuses[id]) continue
        const now = Date.now()
        const w = watchedOf(id, now)
        w.since = now
        w.print = undefined
        if (was.statuses[id] === 'paused') w.held = now
        // It may be over, and its buttons would not be true until the next look. Ready for a moment is not
        // over: a CLI without hooks is after two quiet seconds, and a look for each would make one burst of errors three.
        if (s.statuses[id] !== 'idle' && s.statuses[id] !== 'working' && useNotice.getState().up?.signal.consoleIds.includes(id)) void look()
      }
    check()
  })
}
