import type { MainContext } from './context'
import type { StopState } from '@shared/stop'
import { currentProject } from './store'

// Panic stop: pause every running console of a board, and remember which, so that Resume brings back
// those and no others. Kept here and not in the window: a window that crashed or was reloaded comes back
// to consoles that are still frozen, and the phone can stop a board whose window is not answering.

const stops = new Map<string, { paused: Set<string>; failed: Set<string>; pausing: number }>()

const of = (projectId: string) => {
  let s = stops.get(projectId)
  if (!s) stops.set(projectId, (s = { paused: new Set(), failed: new Set(), pausing: 0 }))
  return s
}

export function stopState(projectId: string): StopState {
  const s = stops.get(projectId)
  return { paused: [...(s?.paused ?? [])], failed: [...(s?.failed ?? [])], pausing: !!s?.pausing }
}

function changed(ctx: MainContext, projectId: string) {
  ctx.emit('stop:changed', projectId, stopState(projectId))
  const s = stops.get(projectId)
  if (s && !s.paused.size && !s.failed.size && !s.pausing) stops.delete(projectId)
}

/** The consoles of the open board, as last saved: a tile put up in the last moment is not on it yet. */
export function boardConsoles(projectId: string): string[] {
  const p = currentProject()
  return p?.id === projectId ? p.workspaces.flatMap((w) => w.nodes.filter((n) => n.type === 'console').map((n) => n.id)) : []
}

/**
 * Pause what runs on this board and is not paused already; what this press paused and what it could not.
 * `known` is the board as the window has it, which can be newer than the saved one. Resolves once the
 * freezes have landed or failed.
 */
export async function stopBoard(ctx: MainContext, projectId: string, known: string[] = []): Promise<{ paused: string[]; failed: string[] }> {
  const board = new Set([...boardConsoles(projectId), ...known])
  const ids = ctx.ptys.list().map((i) => i.id).filter((id) => board.has(id) && ctx.ptys.status(id) !== 'paused')
  if (!ids.length) return { paused: [], failed: [] }
  const s = of(projectId)
  // remembered before it is known to have worked: a window that dies meanwhile must not lose them
  for (const id of ids) (s.paused.add(id), s.failed.delete(id))
  s.pausing++
  const done = ctx.ptys.pauseMany(ids)
  changed(ctx, projectId)
  let failed: string[]
  try {
    failed = await done
  } catch {
    failed = ids
  }
  s.pausing--
  // one that ended or was resumed by hand meanwhile is off the list already
  for (const id of failed) if (s.paused.delete(id)) s.failed.add(id)
  changed(ctx, projectId)
  return { paused: ids.filter((id) => !failed.includes(id)), failed }
}

/** Resume what the stop paused; what could not be resumed, which stays on its list. */
export async function resumeBoard(ctx: MainContext, projectId: string): Promise<string[]> {
  const s = of(projectId)
  const ids = [...s.paused]
  // off the list first: a stop pressed while these thaw puts them back on it, and must not be undone here
  s.paused.clear()
  s.failed.clear()
  changed(ctx, projectId)
  let failed: string[]
  try {
    failed = await ctx.ptys.resumeMany(ids)
  } catch {
    failed = ids
  }
  if (failed.length) {
    const now = of(projectId)
    for (const id of failed) now.paused.add(id)
    changed(ctx, projectId)
  }
  return failed
}

/** Resumed on its own tile, restarted or ended: no longer a stop's to resume, whatever happens to it next. */
export function release(ctx: MainContext, id: string) {
  for (const [projectId, s] of stops) {
    const was = s.paused.delete(id)
    if (s.failed.delete(id) || was) changed(ctx, projectId)
  }
}

export function register(ctx: MainContext) {
  ctx.ipc.handle('stop:state', (_e, projectId: string) => stopState(projectId))
  ctx.ipc.handle('stop:pauseAll', (_e, projectId: string, known: string[]) => stopBoard(ctx, projectId, known))
  ctx.ipc.handle('stop:resume', (_e, projectId: string) => resumeBoard(ctx, projectId))
  ctx.ptys.onExit((id) => release(ctx, id))
  ctx.ptys.onSpawn((req) => release(ctx, req.id))
}
