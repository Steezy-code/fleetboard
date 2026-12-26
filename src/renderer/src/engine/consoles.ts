import type { BoardNode, ConsoleData, Role } from '@shared/types'
import { NOTHING_PAUSED, pauseNotes, type Doubt, type Freeze, type PauseResult } from '@shared/stop'
import { agentById } from '@shared/agents'
import { newLimit } from '@shared/limit'
import { request, on } from '../lib/api'
import { covers, shows } from '../lib/onScreen'
import { activeWs, allConsoles, useApp } from '../state/store'
import { findFreeSpot, occupied, viewCentre } from '../board/place'
import { toggleCollapsed } from '../board/fold'
import { goneTo } from '../ui/useDialog'
import { setActivity } from './activity'

// Console lifecycle shared by the board, the composer, the orchestrator, voice and loops.

export const CONSOLE_W = 780 // ~100 columns at the default font: CLIs like Claude Code need that to lay out cleanly
export const CONSOLE_H = 440
const GAP = 24

let wired = false
/** Subscribe once to status/exit events from the main process. */
export function wireConsoleEvents() {
  if (wired) return
  wired = true
  const app = useApp.getState
  on('pty:status', (id: string, status) => {
    // Main starts consoles itself (a Lead's workers), and one in a workspace that is not on screen has
    // no tile to say it runs: a console that reports is running.
    if (status !== 'exited' && !isLive(id)) {
      app().setLive(id, true)
      // how it was started is main's to say; in the meantime it counts as not approving on its own
      void request('pty:info', id).then((info) => info && isLive(id) && app().setLive(id, true, info.autoApproves), () => {})
    }
    app().setStatus(id, status)
  })
  const setDoubt = (id: string, doubt: Doubt | null) =>
    useApp.setState((s) => {
      const { [id]: _was, ...rest } = s.doubts
      return { doubts: doubt ? { ...rest, [id]: doubt } : rest }
    })
  on('pty:doubt', setDoubt)
  on('pty:activity', (id: string, text: string | null) => setActivity(id, text))
  on('pty:exit', (id: string) => {
    setActivity(id, null)
    closing.delete(id)
    app().setLive(id, false)
    app().setStatus(id, 'exited')
    setDoubt(id, null)
  })
  // the conversation a console runs under: what reopening the board resumes
  on('pty:session', (id: string, sessionId: string) => {
    const next = sessionId || undefined
    if (allConsoles().find((c) => c.id === id)?.data.sessionId !== next) app().updateNodeData(id, { sessionId: next })
  })
  // something failed in the background (it is in ~/.fleetboard/logs/main.log); the app keeps running
  on('app:error', (message: string) => app().toast(`Something went wrong in the background: ${message}`, 'warn'))
  // main saying something the user needs to know in their own words (a refused tile permission)
  on('app:notice', (message: string) => app().toast(message, 'warn'))
  on('pty:lostSession', (id: string) => {
    const name = allConsoles().find((c) => c.id === id)?.data.name ?? 'A console'
    app().toast(`${name}'s last conversation could not be resumed (its CLI no longer has it), so it started a new one.`, 'warn')
  })
  on('pty:held', (id: string) => {
    const name = allConsoles().find((c) => c.id === id)?.data.name ?? 'That console'
    app().toast(`${name} is asking something, so your message waits until it's answered (see the Inbox).`, 'warn')
  })
}

export const consoleNodes = (): BoardNode<ConsoleData>[] => (activeWs()?.nodes.filter((n) => n.type === 'console') ?? []) as BoardNode<ConsoleData>[]

/** Next free name like "Maya", then "Maya 2" once the base names run out. */
export function nextName(taken = allConsoles().map((n) => n.data.name as string)): string {
  const names = useApp.getState().settings.names
  const used = new Set(taken)
  for (let round = 1; round < 50; round++) {
    for (const n of names) {
      const name = round === 1 ? n : `${n} ${round}`
      if (!used.has(name)) return name
    }
  }
  return `Agent ${used.size + 1}`
}

/** Where a block of new consoles goes: as near the middle of the view as it fits without covering anything. */
function freeOrigin(size: { w: number; h: number }): { x: number; y: number } {
  const ws = activeWs()
  const cam = ws?.camera ?? { x: 0, y: 0, zoom: 1 }
  const near = viewCentre(useApp.getState().viewport, cam, size)
  return ws ? findFreeSpot(occupied(ws), size, near) : near
}

export interface SpawnOptions {
  agentId?: string
  count?: number
  /** one agent per slot (composer) */
  agents?: string[]
  names?: string[]
  group?: { name: string; role: Role } | string
  autoApprove?: boolean
  acceptEdits?: boolean
  profileId?: string
  /** first message typed into each new console once it is ready */
  initialPrompt?: string
  model?: string
  effort?: string
  mode?: string
  /** tokens each may use before it is paused */
  limit?: number
  /** a folder per console instead of the project's own (spawnIsolated, a conversation from the session browser) */
  places?: { cwd: string; soloBranch?: string }[]
  /** pick up this conversation / start as a copy of it */
  sessionId?: string
  forkFrom?: string
  cols?: number
  at?: { x: number; y: number }
}

/** Create console nodes on the board (they start their PTY when mounted). Returns node ids. */
export function spawnConsoles(opts: SpawnOptions = {}): string[] {
  const app = useApp.getState()
  const project = app.project
  if (!project) return []
  const agents = opts.agents ?? Array.from({ length: opts.count ?? 1 }, () => opts.agentId ?? app.settings.defaultAgent)
  const n = agents.length
  const cols = opts.cols ?? Math.min(4, Math.ceil(Math.sqrt(n)))
  const rows = Math.ceil(n / cols)
  const origin =
    opts.at ?? freeOrigin({ w: 48 + cols * CONSOLE_W + (cols - 1) * GAP, h: (opts.group ? 58 + 24 : 0) + rows * CONSOLE_H + (rows - 1) * GAP })

  let groupId: string | undefined
  const headerOffset = opts.group ? 58 : 0
  if (typeof opts.group === 'string') groupId = opts.group
  else if (opts.group) {
    groupId = app.addGroup({ name: opts.group.name, role: opts.group.role, x: origin.x, y: origin.y, w: 100, h: 100 })
  }

  const taken = allConsoles().map((c) => c.data.name as string)
  const ids: string[] = []
  agents.forEach((agentId, i) => {
    const name = opts.names?.[i] ?? nextName(taken)
    taken.push(name)
    const col = i % cols
    const row = Math.floor(i / cols)
    const data: ConsoleData = {
      agentId,
      name,
      cwd: opts.places?.[i]?.cwd ?? project.path,
      soloBranch: opts.places?.[i]?.soloBranch,
      autoApprove: opts.autoApprove,
      acceptEdits: opts.acceptEdits,
      profileId: opts.profileId,
      model: opts.model,
      effort: opts.effort,
      mode: opts.mode,
      sessionId: opts.sessionId,
      forkFrom: opts.forkFrom,
      limit: opts.limit ? newLimit(opts.limit) : undefined,
      launch: opts.sessionId ? 'resume' : 'fresh',
      createdAt: Date.now()
    }
    const id = app.addNode({
      type: 'console',
      x: origin.x + 24 + col * (CONSOLE_W + GAP),
      y: origin.y + headerOffset + row * (CONSOLE_H + GAP),
      w: CONSOLE_W,
      h: CONSOLE_H,
      groupId,
      data: { ...data, pendingPrompt: opts.initialPrompt }
    })
    ids.push(id)
  })
  if (groupId) useApp.getState().fitGroup(groupId)
  return ids
}

/** spawnConsoles, each console in a git worktree and on a branch of its own (main/solo.ts). */
export async function spawnIsolated(opts: SpawnOptions): Promise<string[]> {
  const project = useApp.getState().project
  if (!project) return []
  const names: string[] = []
  const places: { cwd: string; soloBranch: string }[] = []
  const taken = allConsoles().map((c) => c.data.name as string)
  const before = stops
  for (let i = 0; i < (opts.count ?? 1) && stops === before; i++) {
    const name = nextName([...taken, ...names])
    // one at a time: git locks the repository while it adds one
    const w = await request('solo:create', project.path, project.id, name)
    names.push(name)
    places.push({ cwd: w.cwd, soloBranch: w.branch })
  }
  // another project was opened meanwhile: the worktrees are empty, and the next sweep clears them
  if (useApp.getState().project?.id !== project.id) return []
  // and so they are when the board was stopped: main could not know of consoles that were still to come
  if (stops !== before) {
    useApp.getState().toast('The board was stopped meanwhile, so the new consoles were not started.', 'warn')
    return []
  }
  return spawnConsoles({ ...opts, names, places })
}

/** When a project opens: clear the worktrees closed consoles left behind, if nothing is in them. */
export function sweepSoloWorktrees() {
  let last: string | undefined
  useApp.subscribe((s) => {
    if (s.project?.id === last) return
    last = s.project?.id
    if (!s.project) return
    void request('solo:sweep', s.project.path, s.project.id, allConsoles().map((c) => c.data.cwd)).catch(() => {})
  })
}

/** Build the PTY spawn request for a console node and start it. Null: it was closed before it had started. */
export async function startConsole(node: BoardNode<ConsoleData>, cols: number, rows: number, resume = false) {
  const app = useApp.getState()
  // closed once, and brought back by Undo: it counts by its tile again, on its own board only
  closing.delete(node.id)
  const info = await request('pty:spawn', {
    id: node.id,
    agentId: node.data.agentId,
    cwd: node.data.cwd,
    cols,
    rows,
    resume,
    sessionId: node.data.sessionId,
    autoApprove: node.data.autoApprove,
    acceptEdits: node.data.acceptEdits,
    model: node.data.model,
    effort: node.data.effort,
    mode: node.data.mode,
    forkFrom: node.data.forkFrom,
    profileId: node.data.profileId,
    extraArgs: node.data.extraArgs,
    command: node.data.command
  })
  if (!info) return null
  // main still had the old one, which ends when its turn comes
  if (info.ending) closing.add(node.id)
  app.setLive(node.id, true, info.autoApproves)
  app.setStatus(node.id, info.status)
  return info
}

/** A tile for a console that runs already: how it was started is the main process's to say. */
export async function attachConsole(id: string) {
  const info = await request('pty:info', id)
  // It could not be ended, and Undo brought it back: as in startConsole. One that still waits to be ended stays.
  if (!info?.ending) closing.delete(id)
  return info
}

/**
 * Type text into a console as one bracketed paste; with submit, Enter follows once the paste has
 * landed, so the CLI submits it instead of treating the Enter as part of the paste.
 */
export function sendToConsole(id: string, text: string, submit = true) {
  window.fb.send('pty:paste', id, text.trim(), submit)
}

/** Go to a console, on whichever workspace it is. Without `keys` they stay in the bar, but whoever is in a terminal goes along. */
export function showConsole(id: string, keys = true) {
  clearTimeout(going)
  const app = useApp.getState()
  const ws = app.project?.workspaces.find((w) => w.nodes.some((n) => n.id === id))
  if (!ws) return
  if (ws.id !== app.project?.activeWorkspaceId) app.switchWorkspace(ws.id)
  setTimeout(() => {
    const app = useApp.getState()
    if (app.focusedNode !== id) {
      // another one that fills the screen would stay in front of it, and in a folded group it is hidden
      if (app.focusedNode) app.exitFocus()
      const ws = activeWs()
      const group = ws?.nodes.find((n) => n.id === id)?.groupId
      if (group && ws?.groups.find((g) => g.id === group)?.collapsed) toggleCollapsed(group)
      app.focusItem(id)
    }
    if (keys || document.activeElement?.closest('.console-body')) typeInto(id)
    else goneTo(() => typeInto(id))
  }, 60)
}

/** When a key last went down in a terminal. */
let typed = -Infinity
window.addEventListener('keydown', (e) => {
  if ((e.target as Element).closest?.('.console-body')) typed = performance.now()
}, true)
let going: ReturnType<typeof setTimeout> | undefined

/**
 * Go to a console because a plan or somebody's voice says so: whoever types in a terminal ends the sentence first, as the
 * rest of it would answer what this one asks. Not any more once the user has gone to something else, or after 5 seconds.
 * ponytail: the plan's next steps do not wait, so one that starts a console starts it in the workspace that is still open
 */
export function showSoon(id: string, selection = useApp.getState().selection, asked = performance.now()) {
  clearTimeout(going)
  const now = performance.now()
  if (useApp.getState().selection !== selection || now - asked > 5000) return
  if (now - typed < 1000) going = setTimeout(() => showSoon(id, selection, asked), 100)
  else showConsole(id, false)
}

let waiting: ReturnType<typeof setTimeout> | undefined
// whoever clicks has the keys where they want them
window.addEventListener('pointerdown', () => clearTimeout(waiting), true)

/** Put the keyboard in a console's terminal, once it is there (it may be just made) and drawn (off screen or folded away nothing takes the focus). */
function typeInto(id: string, tries = 10) {
  clearTimeout(waiting)
  const tile = `[data-node-id="${CSS.escape(id)}"]`
  const at = document.activeElement as HTMLElement | null
  // also when it never gets them: an Enter would say yes to what the other one asks
  if (at?.closest('.console-body') && !at.closest(tile)) at.blur()
  const { panel, confirms } = useApp.getState()
  // what opened meanwhile has them
  if (covers(panel?.name) || confirms.length) return goneTo(() => typeInto(id))
  const el = document.querySelector<HTMLElement>(`${tile} .xterm-helper-textarea`)
  if (el?.checkVisibility({ visibilityProperty: true })) {
    // (a second Enter of what brought it here would say yes to what it asks)
    shows('keys', {})
    el.focus({ preventScroll: true })
  } else if (tries) waiting = setTimeout(() => typeInto(id, tries - 1), 100)
}

/** Files dropped on a console: their paths are typed in it, as a terminal does. */
export function dropFiles(id: string, files: File[]) {
  const paths = files.map((f) => window.fb.pathForFile(f)).filter(Boolean).map((p) => (/\s/.test(p) ? `"${p}"` : p))
  // not sendToConsole: it trims, and the space keeps the next one dropped apart
  if (paths.length) window.fb.send('pty:paste', id, `${paths.join(' ')} `, false)
}

/**
 * Closed, and perhaps still running: main ends them one after another, and now and then one cannot be ended.
 * They have no tile, so the bar of the panic stop (panic.ts) goes by this.
 * ponytail: lost when the window reloads. A stop still pauses them, since main knows them too (main/stop.ts), but
 * the bar does not count one that runs on after it.
 */
export const closing = new Set<string>()

export const isLive = (id: string) => !!useApp.getState().live[id]

/** Runs what it is sent as a command: what main/pty.ts starts a shell for, which is also a console whose agent is gone. */
export const runsCommands = (d: Pick<ConsoleData, 'agentId' | 'command'>) =>
  !!d.command || d.agentId === 'shell' || !agentById(d.agentId, useApp.getState().settings.customAgents)

export function isShell(id: string): boolean {
  const d = allConsoles().find((c) => c.id === id)?.data
  return !!d && runsCommands(d)
}

/** The shells a message left out, why, and how it would get there. */
export const leftOut = (ids: string[]) =>
  ids.length ? `Left out ${consoleNames(ids)}, which would run it as a command. To send it there, name ${ids.length === 1 ? 'it' : 'one'}.` : ''

export async function killConsoles(ids: string[], { confirm = true, remove = true } = {}) {
  const app = useApp.getState()
  const liveIds = ids.filter(isLive)
  if (confirm && liveIds.length && app.settings.confirmKill) {
    const names = liveIds.map((id) => allConsoles().find((c) => c.id === id)?.data.name ?? id)
    const ok = await app.confirm({
      title: liveIds.length === 1 ? `Close ${names[0]}?` : `Close ${liveIds.length} running agents?`,
      body: `${names.join(', ')} ${liveIds.length === 1 ? 'is' : 'are'} running. Closing ends ${liveIds.length === 1 ? 'its' : 'their'} session.`,
      confirm: 'Close',
      danger: true
    })
    if (!ok) return false
  }
  for (const id of ids) closing.add(id)
  // all of them: one still starting is not live yet, and closing it keeps it from starting
  await Promise.all(ids.map((id) => request('pty:kill', id)))
  if (remove) app.removeNodes(ids)
  return true
}

export const consoleNames = (ids: string[]) => ids.map((id) => allConsoles().find((c) => c.id === id)?.data.name ?? 'A console').join(', ')

/** Pause these consoles: one tile, a team, a workspace, whatever was named. What did not wholly take is said here. */
export async function pauseConsoles(ids: string[]): Promise<PauseResult> {
  const live = ids.filter(isLive)
  const done = await Promise.allSettled(live.map((id) => request('pty:pause', id)))
  const how = done.map((d) => (d.status === 'rejected' ? 'failed' : d.value))
  const those = (...hows: Freeze[]) => live.filter((_, i) => hows.includes(how[i]!))
  const r: PauseResult = { paused: those('ok', 'partial', 'unconfirmed'), partial: those('partial'), unconfirmed: those('unconfirmed'), failed: those('failed') }
  const notes = pauseNotes(r, consoleNames)
  if (notes.length) useApp.getState().toast(`Pause: ${notes.join('. ')}.`, 'warn')
  return r
}
/** Resume these; the ones that failed, which the user is told of here. */
export async function resumeAll(ids: string[]): Promise<string[]> {
  const live = ids.filter(isLive)
  const done = await Promise.allSettled(live.map((id) => request('pty:resume', id)))
  const failed = live.filter((_, i) => done[i]?.status === 'rejected')
  if (failed.length) useApp.getState().toast(`${consoleNames(failed)} could not be fully resumed. Try Resume again.`, 'warn')
  return failed
}

let stops = 0
/** How often the board was stopped: what was asked for before a stop and starts a console later compares it. */
export const stopCount = () => stops

/**
 * Pause every running console in every workspace of the open board, once they have all stopped or
 * failed to. Main decides which run (main/stop.ts): the board here can be behind. One already paused is
 * in neither list: whoever paused it decides when it goes on.
 */
export async function pauseAll(): Promise<PauseResult> {
  stops++
  const project = useApp.getState().project
  if (!project) return NOTHING_PAUSED
  return request('stop:pauseAll', project.id, allConsoles().map((c) => c.id))
}

/** Plain-text tail of a console's output. */
export const consoleTail = (id: string, chars = 8000) => request('pty:tail', id, chars)

export const agentLabel = (agentId: string) => agentById(agentId, useApp.getState().settings.customAgents)?.name ?? agentId
export const agentColor = (agentId: string) => agentById(agentId, useApp.getState().settings.customAgents)?.color ?? '#a8a29e'

/**
 * How a console, group or agent name is compared, everywhere a name is resolved (here, @mentions in
 * orchestrator.ts, voice in voice/actions.ts): case, spaces and punctuation aside, so "Maya 2", "maya-2",
 * "@maya_2" and "maya2" are one name. Each place used to have its own, and a name one of them matched
 * another did not. The letters of every script count: with those of a to z alone "構築" and "テスト" were one name.
 * What nobody types does not: the marks that make a sign an emoji ("⚙️ Web"), and the dot that "İ" leaves over an i.
 * A name made of signs only is what it is: without them "🔥" and "🚀" were one name.
 */
export const nameKey = (s: string) => {
  const name = s.normalize('NFKC').toLowerCase().replace(/^@/, '').replace(/[\p{VS}\u20E3]|(?<=i)\u0307/gu, '').trim()
  return name.replace(/[^\p{L}\p{M}\p{N}]+/gu, '') || name
}

/**
 * Resolve a spoken / typed name ("maya", "Maya 2", "codex", "backend") to console ids. "all" here is
 * every console of the project — the orchestrator's broadcast; voice's "all" means the board in front
 * of the user instead (voice/actions.ts resolveRef), on purpose.
 */
export function resolveTargets(word: string): string[] {
  const w = word.toLowerCase().replace(/^@/, '').trim()
  const key = nameKey(w)
  const consoles = allConsoles()
  const ws = activeWs()
  if (['all', 'everyone', 'everybody', 'all agents', 'all consoles', 'team'].includes(w)) return consoles.map((c) => c.id)
  if (!key) return []
  const byName = consoles.filter((c) => nameKey(c.data.name) === key)
  if (byName.length) return byName.map((c) => c.id)
  const group = ws?.groups.find((g) => nameKey(g.name) === key || nameKey(g.role) === key)
  if (group) return ws!.nodes.filter((n) => n.groupId === group.id && n.type === 'console').map((n) => n.id)
  const byAgent = consoles.filter((c) => nameKey(c.data.agentId) === key || nameKey(agentLabel(c.data.agentId)) === key)
  return byAgent.map((c) => c.id)
}


// One listener for all PTY output, fanned out by console id.
const dataSubs = new Map<string, Set<(d: string) => void>>()
let dataWired = false
export function onConsoleData(id: string, cb: (d: string) => void) {
  if (!dataWired) {
    dataWired = true
    on('pty:data', (cid: string, d: string) => dataSubs.get(cid)?.forEach((f) => f(d)))
  }
  let set = dataSubs.get(id)
  if (!set) dataSubs.set(id, (set = new Set()))
  set.add(cb)
  return () => {
    set!.delete(cb)
  }
}
