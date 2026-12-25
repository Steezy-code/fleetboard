import { powerMonitor, type BrowserWindow } from 'electron'

/**
 * Tell the page when nobody can see it: its window minimized or hidden, or the computer asleep. It
 * cannot tell by itself, because with backgroundThrottling off it is always "visible" to itself.
 */
export function tellSeen(win: BrowserWindow, emit: (channel: string, ...args: unknown[]) => void) {
  let asleep = false
  const tell = () => {
    if (!win.isDestroyed()) emit('win:seen', !asleep && win.isVisible() && !win.isMinimized())
  }
  const sleeps = (is: boolean) => () => {
    asleep = is
    tell()
  }
  win.on('minimize', tell)
  win.on('restore', tell)
  win.on('hide', tell)
  win.on('show', tell)
  powerMonitor.on('suspend', sleeps(true))
  powerMonitor.on('resume', sleeps(false))
}
