// Panic stop: Ctrl+Shift+. , "stop everything", or Pause all on the phone. It pauses every running
// console of the open board and remembers which, so that Resume brings back those and no others. It asks
// nothing first: it ends nothing, and one click undoes it.
import { create } from 'zustand'
import { on } from '../lib/api'
import { allConsoles, useApp } from '../state/store'
import { pauseAll, resumeAll } from './consoles'

interface Panic {
  /** what it paused and nobody has resumed since */
  ids: string[]
  /** what it could not pause, and still runs */
  failed: string[]
}
export const usePanic = create<Panic>(() => ({ ids: [], failed: [] }))

/** Added to what an earlier press paused: a second press finds those paused, and must not forget them. */
function remember(paused: string[], failed: string[]) {
  usePanic.setState((s) => ({
    ids: [...new Set([...s.ids, ...paused])],
    failed: [...new Set([...s.failed, ...failed])].filter((id) => !paused.includes(id))
  }))
}

export async function panicStop() {
  const r = await pauseAll()
  remember(r.paused, r.failed)
  return r
}

export async function resumeAfterPanic() {
  const { ids } = usePanic.getState()
  await resumeAll(ids)
  usePanic.setState((s) => ({ ids: s.ids.filter((id) => !ids.includes(id)), failed: [] }))
}

/** What the top bar says while the stop holds, or null when there is nothing left of it. */
export function panicLabel({ ids, failed }: Panic, { live, statuses }: Pick<ReturnType<typeof useApp.getState>, 'live' | 'statuses'>): string | null {
  const running = allConsoles().some((c) => live[c.id] && statuses[c.id] !== 'paused')
  const parts = [ids.length && (running ? `${ids.length} paused` : 'All paused'), failed.length && `${failed.length} could not be paused`]
  return parts.filter(Boolean).join(' · ') || null
}

/**
 * Ctrl+Shift+. by what the key types, since where it is differs: Shift makes it > on a US layout and
 * something else on others, and the key in that place is V on Dvorak, where Ctrl+Shift+V is paste.
 */
export const isPanicKey = (e: KeyboardEvent) =>
  e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && (e.key === '.' || e.key === '>' || (e.code === 'Period' && !/^\p{L}$/u.test(e.key)))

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
      if (e.repeat) return
      void panicStop().then((r) => {
        if (!r.paused.length && !r.failed.length) useApp.getState().toast('No running consoles to pause.')
      })
    },
    { capture: true }
  )
  // The phone's button is carried out in main (remote.ts), which knows the board as last saved: a
  // console started a moment ago is only known here, so the board makes sure of the rest itself.
  on('remote:paused', (paused: string[], failed: string[]) => {
    remember(paused, failed)
    void panicStop()
  })
  // resumed on its own tile, restarted or closed: no longer this stop's to resume, whatever happens to it next
  useApp.subscribe((s, was) => {
    if (s.statuses === was.statuses && s.live === was.live) return
    const { ids, failed } = usePanic.getState()
    const held = ids.filter((id) => s.live[id] && !(was.statuses[id] === 'paused' && s.statuses[id] !== 'paused'))
    const running = failed.filter((id) => s.live[id] && s.statuses[id] !== 'paused')
    if (held.length !== ids.length || running.length !== failed.length) usePanic.setState({ ids: held, failed: running })
  })
}
