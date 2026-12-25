import { create } from 'zustand'
import { on } from './api'

// Whether Fleetboard itself is slow, for the chip in the top bar (chrome/HealthChip.tsx).
//
// Frames come from Chromium's own report of those that took over 50 ms, so nothing runs while they are
// fast. The report is about this page's main thread: a picture that is late because of the GPU or the
// compositor, with the main thread free, is not seen here. Neither is a slow main process, but for its
// saves, and those only when three come back within ten seconds: not slow ones now and then, nor ones of
// five seconds each.

/** In ms. Frames: what the bench allows. Saves: an ordinary one takes about 5 (docs/HARDENING.md). */
const LIMIT = { frames: 250, saves: 200 }
const WINDOW_MS = 10_000

export type Slow = { what: 'frames' | 'saves'; ms: number }

export function healthState(s: { frameMs: number; saveP95: number }): null | Slow {
  const frames = s.frameMs / LIMIT.frames
  const saves = s.saveP95 / LIMIT.saves
  if (frames < 1 && saves < 1) return null
  return frames >= saves ? { what: 'frames', ms: Math.round(s.frameMs) } : { what: 'saves', ms: Math.round(s.saveP95) }
}

export const healthText = (s: Slow) => `Slow ${s.what} · ${s.ms} ms`

type Sample = { start: number; ms: number }

/**
 * Half of the window went to frames this slow or slower; 0 when the long ones do not fill half of it. By
 * time and not by count: four seconds frozen are one frame, and the good second after them is sixty.
 * Never on the word of the slowest one alone, so the others have to fill a second of it: a single freeze is not
 * a slow app, nor is one with a slow frame after it.
 */
export function frameMs(long: Sample[], now: number): number {
  let filled = 0
  let others = 0
  for (const [i, f] of long.toSorted((a, b) => b.ms - a.ms).entries()) {
    // of one that began before the window, only the part inside it
    const inside = Math.min(f.ms, f.start + f.ms - (now - WINDOW_MS))
    filled += inside
    if (i > 0) others += inside
    if (filled >= WINDOW_MS / 2 && others >= 1000) return f.ms
  }
  return 0
}

/**
 * Of the saves of one window. Two are too few to say anything, and it is never the slowest one: of up to
 * twenty that would be the p95, and a single hiccup would be enough.
 */
export const saveP95 = (saves: number[]) => (saves.length < 3 ? 0 : (saves.toSorted((a, b) => a - b)[Math.min(Math.floor(saves.length * 0.95), saves.length - 2)] ?? 0))

/** What the chip draws, and nothing else. */
export const useHealth = create<{ slow: Slow | null }>(() => ({ slow: null }))

let longFrames: Sample[] = []
let saves: Sample[] = []
/** what began before this is not counted; Infinity while nobody is looking */
let since = Infinity
/** when the reason on the chip was last over its limit */
let lastOver = 0
/** runs only while the chip is up: that has to go by itself, with no further frame or save to bring it down */
let timer: number | undefined

function check() {
  const now = performance.now()
  const recent = (s: Sample) => s.start + s.ms > now - WINDOW_MS
  longFrames = longFrames.filter(recent)
  saves = saves.filter(recent)
  const p = { frameMs: frameMs(longFrames, now), saveP95: saveP95(saves.map((s) => s.ms)) }
  const { slow: shown } = useHealth.getState()
  // it stays with the reason it came up for: two that take turns would make it flicker
  const still = shown && healthState(shown.what === 'frames' ? { ...p, saveP95: 0 } : { ...p, frameMs: 0 })
  if (shown && !still && now - lastOver < WINDOW_MS) return
  const slow = still ?? healthState(p)
  if (slow) {
    lastOver = now
    timer ??= window.setInterval(check, 1000)
  } else {
    window.clearInterval(timer)
    timer = undefined
  }
  if (slow?.what !== shown?.what || slow?.ms !== shown?.ms) useHealth.setState({ slow })
}

function note(samples: Sample[], start: number, ms: number) {
  if (!(start >= since)) return
  samples.push({ start, ms })
  // while the chip is up its timer looks, once a second: its number is not redrawn for each slow frame
  if (timer === undefined) check()
}

/** A save of the board just came back; `ms` is what main says it took. */
export const noteSave = (ms: number) => note(saves, performance.now() - ms, ms)

/** Start over, with what begins from `from` on. */
function reset(from: number) {
  since = from
  longFrames = []
  saves = []
  window.clearInterval(timer)
  timer = undefined
  useHealth.setState({ slow: null })
}

/** Watch while the top bar is there. Returns what stops it. */
export function watchHealth(): () => void {
  const frames = new PerformanceObserver((list) => {
    for (const f of list.getEntries()) note(longFrames, f.startTime, f.duration)
  })
  frames.observe({ type: 'long-animation-frame' })
  // Hidden or asleep, nothing is slow, and the gap until it is back is not a frame. Main says so: with
  // backgroundThrottling off this page's own visibilityState is "visible" throughout.
  const off = on('win:seen', (seen: boolean) => reset(seen ? performance.now() : Infinity))
  reset(performance.now())
  return () => {
    frames.disconnect()
    off()
    reset(Infinity)
  }
}
