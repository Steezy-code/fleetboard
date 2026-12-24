// Panic stop: Ctrl+Shift+. , "stop everything", or Pause all on the phone. It pauses every running
// console of the open board, and Resume brings back those and no others. It asks nothing first: it ends
// nothing, and one click undoes it. Main keeps what it paused (main/stop.ts); this is the window's view.
import { create } from 'zustand'
import type { StopState } from '@shared/stop'
import { errorText, on, request } from '../lib/api'
import { allConsoles, useApp } from '../state/store'
import { consoleNames, pauseAll } from './consoles'

/** The open board's stop: another board's is not shown over it, nor resumed from it. */
export const usePanic = create<StopState & { projectId: string }>(() => ({ projectId: '', paused: [], failed: [], pausing: false }))

export const panicStop = pauseAll

export async function resumeAfterPanic() {
  const { projectId } = usePanic.getState()
  const tell = (what: string) => useApp.getState().toast(what, 'warn')
  try {
    const failed = await request('stop:resume', projectId)
    if (failed.length) tell(`${consoleNames(failed)} could not be resumed. Try Resume again.`)
  } catch (e) {
    tell(`Could not resume: ${errorText(e)}`)
  }
}

/** What the top bar says while the stop holds, or null when there is nothing left of it. */
export function panicLabel(stop: ReturnType<typeof usePanic.getState>, app: Pick<ReturnType<typeof useApp.getState>, 'live' | 'statuses' | 'project'>): string | null {
  if (!app.project || stop.projectId !== app.project.id) return null
  if (stop.pausing) return 'Pausing…'
  const runs = (id: string) => app.live[id] && app.statuses[id] !== 'paused'
  // one that failed and was then paused on its own tile is no longer running
  const failed = stop.failed.filter(runs)
  const n = stop.paused.length
  if (!n && !failed.length) return null
  // started since, or resumed on its own tile
  const running = allConsoles().filter((c) => runs(c.id) && !failed.includes(c.id)).length
  if (!failed.length && !running) return 'All paused'
  const parts = [failed.length ? `${n} of ${n + failed.length} paused` : `${n} paused`]
  if (failed.length) parts.push(`${consoleNames(failed)} could not be paused`)
  if (running) parts.push(`${running} still running`)
  return parts.join(' · ')
}

/**
 * Ctrl+Shift+. by what the key types, since where it is differs: Shift makes it > on a US layout and
 * something else on others, and the key in that place is V on Dvorak, where Ctrl+Shift+V is paste.
 */
export const isPanicKey = (e: KeyboardEvent) =>
  e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && (e.key === '.' || e.key === '>' || (e.code === 'Period' && !/^\p{L}$/u.test(e.key)))

/** Say what a press did where the top bar does not: nothing to pause, or main not answering. */
async function pressed() {
  const app = useApp.getState()
  try {
    const r = await panicStop()
    const { pausing, paused } = usePanic.getState()
    if (!r.paused.length && !r.failed.length && !pausing) app.toast(paused.length ? 'Everything is already paused.' : 'No running consoles to pause.')
  } catch (e) {
    app.toast(`The consoles could not be paused: ${errorText(e)}`, 'error')
  }
}

let wired = false
export function wirePanic() {
  if (wired) return
  wired = true
  // captured, so it works inside a terminal: that is where the hands are when something goes wrong
  window.addEventListener(
    'keydown',
    (e) => {
      if (!isPanicKey(e) || !useApp.getState().project) return
      e.preventDefault()
      e.stopPropagation()
      if (!e.repeat) void pressed()
    },
    { capture: true }
  )
  on('stop:changed', (projectId: string, stop: StopState) => {
    if (projectId === useApp.getState().project?.id) usePanic.setState({ projectId, ...stop })
  })
  // The phone stops the board as last saved: a console put up a moment ago is only known here.
  on('remote:paused', (projectId: string) => {
    if (projectId === useApp.getState().project?.id) void panicStop().catch(() => {})
  })
  // a board opened, or this page loaded again: a stop may be in effect on it
  const read = (projectId: string) => {
    usePanic.setState({ projectId, paused: [], failed: [], pausing: false })
    if (!projectId) return
    request('stop:state', projectId).then(
      (stop) => stop && projectId === useApp.getState().project?.id && usePanic.setState({ projectId, ...stop }),
      () => {}
    )
  }
  read(useApp.getState().project?.id ?? '')
  useApp.subscribe((s, was) => {
    if (s.project?.id !== was.project?.id) read(s.project?.id ?? '')
  })
}
