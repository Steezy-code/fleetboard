import type { MainContext } from './context'
import { NOTHING_PAUSED, type Freeze, type PauseResult, type StopState } from '@shared/stop'
import { currentProject } from './store'

// Panic stop: pause every running console of a board, and remember which, so that Resume brings back
// those and no others. Kept here and not in the window: a window that crashed or was reloaded comes back
// to consoles that are still frozen, and the phone can stop a board whose window is not answering.

const LISTS = ['paused', 'failed'] as const
type Lists = Record<(typeof LISTS)[number], Set<string>>
/** `starting`: consoles a press found still starting, which it pauses once they run. Resume calls that off. */
type Stop = Lists & { pausing: number; starting: Set<string> }
const stops = new Map<string, Stop>()

const of = (projectId: string) => {
  let s = stops.get(projectId)
  if (!s) stops.set(projectId, (s = { paused: new Set(), failed: new Set(), pausing: 0, starting: new Set() }))
  return s
}

export function stopState(projectId: string): StopState {
  const s = stops.get(projectId)
  return { paused: [...(s?.paused ?? [])], failed: [...(s?.failed ?? [])], pausing: !!s?.pausing }
}

function changed(ctx: MainContext, projectId: string) {
  ctx.emit('stop:changed', projectId, stopState(projectId))
  const s = stops.get(projectId)
  if (s && !s.pausing && LISTS.every((k) => !s[k].size)) stops.delete(projectId)
}

/** Take a console off every list; the lists it was on. */
const take = (s: Lists, id: string) => LISTS.filter((k) => s[k].delete(id))

/** The consoles of the open board, as last saved: a tile put up in the last moment is not on it yet. */
export function boardConsoles(projectId: string): string[] {
  const p = currentProject()
  return p?.id === projectId ? p.workspaces.flatMap((w) => w.nodes.filter((n) => n.type === 'console').map((n) => n.id)) : []
}

/** Pause a console that was still starting, as soon as it runs. One that never does has nothing to pause. */
async function pauseStarted(ctx: MainContext, s: Stop, id: string): Promise<Freeze> {
  s.starting.add(id)
  if (!(await ctx.ptys.started(id)) || !s.starting.has(id)) return 'ended'
  // here and not before: its start takes it off every list (register)
  take(s, id)
  s.paused.add(id)
  return (await ctx.ptys.pauseMany([id]))[0]!
}

/**
 * Pause what runs on this board and is not paused already, and what is just starting on it; what this
 * press paused and what it could not. `known` is the board as the window has it, which can be newer than
 * the saved one. Resolves once the freezes have landed or failed.
 */
export async function stopBoard(ctx: MainContext, projectId: string, known: string[] = []): Promise<PauseResult> {
  const board = new Set([...boardConsoles(projectId), ...known])
  // One that was closed works on until its turn to be ended comes, and ends as well when it is frozen. One that
  // could not be ended (false) works on too, and no tile shows it.
  const there = ctx.ptys.list().filter((i) => board.has(i.id) || i.ending !== undefined)
  const starting = ctx.ptys.startingIds().filter((id) => board.has(id))
  const running = there.map((i) => i.id)
  const ids = [...running, ...starting]
  if (!ids.length) return { ...NOTHING_PAUSED }
  const s = of(projectId)
  // What this press answers for: the ones that run, and its own that an earlier press did not wholly
  // stop; one that press is still pausing is left to it. One the user paused stays the user's to resume,
  // but its freeze may still be on its way, so it is asked for as well, and named here if it fails.
  const mine = new Set(there.filter((i) => ctx.ptys.status(i.id) !== 'paused' || (i.doubt && i.doubt !== 'pausing' && s.paused.has(i.id))).map((i) => i.id))
  // remembered before it is known to have worked: a window that dies meanwhile must not lose them
  for (const id of mine) (take(s, id), s.paused.add(id))
  s.pausing++
  const frozen = ctx.ptys.pauseMany(running).catch(() => running.map((): Freeze => 'failed'))
  const late = starting.map((id) => (mine.add(id), pauseStarted(ctx, s, id).catch((): Freeze => 'failed')))
  changed(ctx, projectId)
  const did = [...(await frozen), ...(await Promise.all(late))]
  s.pausing--
  if (!s.pausing) s.starting.clear()
  const r: PauseResult = { paused: [], partial: [], unconfirmed: [], failed: [] }
  ids.forEach((id, i) => {
    const how = did[i]!
    if (how === 'ended') return void take(s, id)
    if (how === 'failed') {
      r.failed.push(id)
      // one that was resumed by hand meanwhile is off the list already, and running is what it should be
      if (!mine.has(id) || take(s, id).length) s.failed.add(id)
      return
    }
    if (mine.has(id)) r.paused.push(id)
    // said of one the user had paused as well: whoever paused it, it may not be stopped
    if (how !== 'ok') r[how].push(id)
  })
  changed(ctx, projectId)
  return r
}

/** Resume what the stop paused; what could not be resumed, which stays on its list. */
export async function resumeBoard(ctx: MainContext, projectId: string): Promise<string[]> {
  const s = stops.get(projectId)
  if (!s) return []
  const ids = [...s.paused]
  s.failed.clear()
  s.starting.clear()
  changed(ctx, projectId)
  return thaw(ctx, ids, () => ctx.ptys.resumeMany(ids))
}

/** Resume one console, from its own tile: from here on it is no stop's to bring back. */
export async function resumeOne(ctx: MainContext, id: string): Promise<void> {
  if ((await thaw(ctx, [id], () => ctx.ptys.resumeMany([id]))).length) throw new Error('The console could not be fully resumed. Some of it may still be paused. Try Resume again.')
}

/**
 * Off their lists first: a stop pressed while these thaw freezes them again and puts them back on its
 * list, which must not be undone here. The ones that stay frozen go back where they were.
 */
async function thaw(ctx: MainContext, ids: string[], resume: () => Promise<string[]>): Promise<string[]> {
  const was = [...stops].map(([projectId, s]) => ({ projectId, on: new Map(ids.map((id) => [id, take(s, id)])) }))
  const touched = was.filter((w) => [...w.on.values()].some((k) => k.length))
  for (const w of touched) changed(ctx, w.projectId)
  let failed: string[]
  try {
    failed = await resume()
  } catch {
    failed = ids
  }
  for (const { projectId, on } of touched) {
    const back = failed.filter((id) => on.get(id)?.length)
    for (const id of back) for (const k of on.get(id)!) of(projectId)[k].add(id)
    if (back.length) changed(ctx, projectId)
  }
  return failed
}

/** Restarted or ended: no longer a stop's to resume, whatever happens to it next. */
export function release(ctx: MainContext, id: string) {
  for (const [projectId, s] of stops) if (take(s, id).length) changed(ctx, projectId)
}

export function register(ctx: MainContext) {
  ctx.ipc.handle('stop:state', (_e, projectId: string) => stopState(projectId))
  ctx.ipc.handle('stop:pauseAll', (_e, projectId: string, known: string[]) => stopBoard(ctx, projectId, known))
  ctx.ipc.handle('stop:resume', (_e, projectId: string) => resumeBoard(ctx, projectId))
  ctx.ptys.onExit((id) => release(ctx, id))
  ctx.ptys.onSpawn((req) => release(ctx, req.id))
}
