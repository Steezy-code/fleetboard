import { savedBeforeLeaving, useApp } from '../state/store'
import { fb, invoke, on } from './api'
import { mayDropUnsaved } from './unsaved'

/**
 * Answer main when the user closes the window. With consoles running it is asked whether to quit; without, nothing
 * is, but the board still has to be written: the debounced save may be mid-wait. Returns what stops listening.
 */
export function wireQuit(): () => void {
  let asking = false
  const quit = async (running: number) => {
    // Heard, so main does not ask natively or close the window out from under the save (index.ts). Also when the
    // window is closed again meanwhile, which asks nothing new
    fb.send('app:quitAck')
    if (asking) return
    asking = true
    try {
      // unsaved edits in an editor: a "no" leaves the window open, as nothing quits until this page says app:quit
      if (!(await mayDropUnsaved('Quit'))) return
      if (
        running &&
        !(await useApp.getState().confirm({
          title: `Quit with ${running} console${running === 1 ? '' : 's'} running?`,
          body: 'Their processes stop. When you reopen, each console comes back in place and offers to resume its conversation.',
          confirm: 'Quit',
          danger: true
        }))
      )
        return
      // a save that fails must not keep the app from quitting, nor lose the board without a word
      if (await savedBeforeLeaving('Quit')) void invoke('app:quit')
    } finally {
      asking = false
    }
  }
  const offConfirm = on('app:confirmQuit', quit)
  const offSave = on('app:saveAndQuit', () => quit(0))
  return () => {
    offConfirm()
    offSave()
  }
}
