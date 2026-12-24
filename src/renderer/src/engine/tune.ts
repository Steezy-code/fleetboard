import { create } from 'zustand'
import { request } from '../lib/api'
import { useApp } from '../state/store'
import { stopCount } from './consoles'
import { stopHolds } from './panic'

// Changing a console's model or effort while it runs. Claude Code's own /model would also make it the
// default of every new session, and can stop to ask; started again with --model on the same
// conversation, only this console changes.

/** the model a console's last reply came from (ContextMeter reads it) */
export const useModels = create<Record<string, string>>(() => ({}))

/** consoles whose first message is on its way: started again now, they would lose it */
export const delivering = new Set<string>()
/** ended here, to be started again by their terminal (ConsoleNode), and the stops there had been by then */
export const restarting = new Map<string, number>()
/** Its terminal is to start it again: not once the board was stopped, which leaves that to its Resume button. */
export const restarts = (id: string) => restarting.get(id) === stopCount()

/** Ended to be started again, and the board was stopped before it was: it waits to be resumed, here and whenever it is next drawn. */
export function heldRestart(id: string): boolean {
  if (!restarting.has(id) || restarts(id)) return false
  restarting.delete(id)
  useApp.getState().updateNodeData(id, { launch: 'ask' })
  return true
}

const waiting = new Set<string>()

export function tuneConsole(id: string, patch: { model?: string; effort?: string }) {
  const app = useApp.getState
  app().updateNodeData(id, patch)
  // not running: it starts with it. Already waiting: it will start with the latest choice
  if (!app().live[id] || waiting.has(id)) return
  waiting.add(id)
  const ready = () => !stopHolds() && !delivering.has(id) && ['idle', 'done'].includes(app().statuses[id] ?? '')
  if (!ready()) app().toast('It switches when this reply is done.', 'ok')
  // ready twice in a row: a message just sent takes a moment to show as working
  let was = false
  const t = setInterval(() => {
    const now = ready()
    if (app().live[id] && !(was && now)) return void (was = now)
    clearInterval(t)
    waiting.delete(id)
    if (!app().live[id]) return
    restarting.set(id, stopCount())
    app().updateNodeData(id, { launch: 'resume' })
    void request('pty:kill', id)
  }, 400)
}
