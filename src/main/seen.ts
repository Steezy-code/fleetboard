import { powerMonitor, type BrowserWindow } from 'electron'

/**
 * Tell the page when nobody can see it: its window minimized or hidden, or the computer asleep. It
 * cannot tell by itself, because with backgroundThrottling off it is always "visible" to itself.
 */
export function tellSeen(win: BrowserWindow, emit: (channel: string, ...args: unknown[]) => void) {
  let asleep = false
  /** what the page goes by: a new one takes itself to be seen */
  let told = true
  const tell = () => {
    if (win.isDestroyed()) return
    const seen = !asleep && win.isVisible() && !win.isMinimized()
    // only a change: starting Fleetboard a second time sends 'show' for a window that was there all along
    if (seen !== told) emit('win:seen', (told = seen))
  }
  const awake = () => {
    asleep = false
    tell()
  }
  win.on('minimize', tell)
  win.on('hide', tell)
  // a full-screen window that was minimized comes back with this instead of 'restore'
  win.on('enter-full-screen', tell)
  powerMonitor.on('suspend', () => {
    asleep = true
    tell()
  })
  powerMonitor.on('resume', () => {
    // told again also when a focus came first: the page starts over with it, and what it counted since then may be
    // the end of the sleep
    told = false
    awake()
  })
  // 'resume' does not always follow, and these say as much: somebody is there
  win.on('restore', awake)
  win.on('show', awake)
  win.on('focus', awake)
}
