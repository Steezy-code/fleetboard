// Panic stop: Ctrl+Shift+. , "stop everything", or Pause all on the phone. It pauses every running
// console of the open board, and Resume brings back those and no others. It asks nothing first: it ends
// nothing, and one click undoes it. Main keeps what it paused (main/stop.ts); this is the window's view.
import { create } from 'zustand'
import { pauseNotes, type Doubt, type StopState } from '@shared/stop'
import { errorText, on, request } from '../lib/api'
import { allConsoles, useApp } from '../state/store'
import { closing, consoleNames, pauseAll } from './consoles'

const NO_STOP: StopState = { paused: [], failed: [], pausing: false }

/** The open board's stop: another board's is not shown over it, nor resumed from it. */
export const usePanic = create<StopState & { projectId: string }>(() => ({ projectId: '', ...NO_STOP }))

export const panicStop = pauseAll

/** A stop is in effect on the open board: the app sends no agent to work on its own meanwhile. */
export const stopHolds = () => {
  const s = usePanic.getState()
  return s.projectId === useApp.getState().project?.id && (s.pausing || s.paused.length > 0)
}

export async function resumeAfterPanic() {
  const { projectId } = usePanic.getState()
  const tell = (what: string) => useApp.getState().toast(what, 'warn')
  try {
    const failed = await request('stop:resume', projectId)
    if (failed.length) tell(`${consoleNames(failed)} could not be fully resumed. Try Resume again.`)
  } catch (e) {
    tell(`Could not resume: ${errorText(e)}`)
  }
}

/** What the top bar says while the stop holds, or null when there is nothing left of it. */
export function panicLabel(stop: ReturnType<typeof usePanic.getState>, app: Pick<ReturnType<typeof useApp.getState>, 'live' | 'statuses' | 'project' | 'doubts'>): string | null {
  if (!app.project || stop.projectId !== app.project.id) return null
  if (stop.pausing) return 'Pausing…'
  const runs = (id: string) => app.live[id] && app.statuses[id] !== 'paused'
  // one that failed and was then paused on its own tile is no longer running
  const failed = stop.failed.filter(runs)
  if (!stop.paused.length && !failed.length) return null
  // and what was closed, until it has ended: it has no tile, but "All paused" is a promise about it too
  const board = [...new Set([...allConsoles().map((c) => c.id), ...closing, ...stop.paused])]
  // started since, or resumed on its own tile
  const running = board.filter((id) => runs(id) && !failed.includes(id)).length
  // one the user paused before the stop is not the stop's, but if it is not wholly paused nor is the board
  const doubtful = (doubt: Doubt) => board.filter((id) => app.statuses[id] === 'paused' && app.doubts[id] === doubt)
  // paused again on its own tile since, or tried again there
  if (doubtful('pausing').length) return 'Pausing…'
  const unconfirmed = doubtful('unconfirmed')
  const notes = pauseNotes({ failed, partial: doubtful('partial'), unconfirmed }, consoleNames)
  if (!notes.length && !running) return 'All paused'
  const n = stop.paused.filter((id) => !unconfirmed.includes(id)).length
  const not = failed.length + stop.paused.length - n
  return [not ? `${n} of ${n + not} paused` : `${n} paused`, ...notes, ...(running ? [`${running} still running`] : [])].join(' · ')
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
    if (r.paused.length || r.failed.length || pausing) return
    // the top bar is not there for consoles the user had paused before
    const notes = pauseNotes(r, consoleNames)
    app.toast(notes.length ? `Pause: ${notes.join('. ')}.` : paused.length ? 'Everything is already paused.' : 'No running consoles to pause.', notes.length ? 'warn' : undefined)
  } catch (e) {
    app.toast(`The consoles could not be paused: ${errorText(e)}`, 'error')
  }
}

/** For every window the board draws in: this one (below), and the ones consoles are popped out to (chrome/Popouts.tsx). */
export function onPanicKey(e: KeyboardEvent) {
  if (!isPanicKey(e) || !useApp.getState().project) return
  e.preventDefault()
  e.stopPropagation()
  if (!e.repeat) void pressed()
}

let wired = false
export function wirePanic() {
  if (wired) return
  wired = true
  // captured, so it works inside a terminal: that is where the hands are when something goes wrong
  window.addEventListener('keydown', onPanicKey, { capture: true })
  on('stop:changed', (projectId: string, stop: StopState) => {
    if (projectId === useApp.getState().project?.id) usePanic.setState({ projectId, ...stop })
  })
  // The phone stops the board as last saved: a console put up a moment ago is only known here.
  on('remote:paused', (projectId: string) => {
    if (projectId === useApp.getState().project?.id) void panicStop().catch(() => {})
  })
  // a board opened, or this page loaded again: a stop may be in effect on it
  const read = (projectId: string) => {
    usePanic.setState({ projectId, ...NO_STOP })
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
