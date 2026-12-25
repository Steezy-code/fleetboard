// The chip that says Fleetboard itself is slow: when it comes up, when it goes, and that it costs nothing until then.
import { ipc } from '../support/renderer-env'
import { afterEach, beforeEach, mock, test } from 'node:test'
import assert from 'node:assert/strict'

mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 })
mock.method(performance, 'now', () => Date.now())

/** What is still to run, by the function that asked for it. */
const pending = new Map<unknown, string>()
const g = globalThis as any
for (const [set, clear] of [['setTimeout', 'clearTimeout'], ['setInterval', 'clearInterval'], ['requestAnimationFrame', 'cancelAnimationFrame']] as const) {
  const real = { set: g[set], clear: g[clear] }
  g[set] = (fn: () => void, ms?: number) => {
    const id = real.set(() => { if (set !== 'setInterval') pending.delete(id); fn() }, ms)
    pending.set(id, set)
    return id
  }
  g[clear] = (id: unknown) => { pending.delete(id); real.clear(id) }
}

/** Chromium's reports of long frames, which Node does not have. */
const observers = new Set<Observer>()
class Observer {
  type = ''
  constructor(readonly cb: (list: { getEntries(): { startTime: number; duration: number }[] }) => void) {}
  observe({ type }: { type: string }) { this.type = type; observers.add(this) }
  disconnect() { observers.delete(this) }
}
g.PerformanceObserver = Observer

const { frameP95, healthState, healthText, noteSave, saveP95, useHealth, watchHealth } = await import('@/lib/health')
const { useApp } = await import('@/state/store')

/** Second by second: a longer tick runs every timer of that time with the clock already at its end. */
const later = (seconds: number) => { for (let i = 0; i < seconds; i++) mock.timers.tick(1000) }
const slow = () => useHealth.getState().slow
/** `n` frames of `ms` one after another, each reported as it ends. */
const frames = (n: number, ms: number) => {
  for (let i = 0; i < n; i++) {
    mock.timers.tick(ms)
    for (const o of observers) if (o.type === 'long-animation-frame') o.cb({ getEntries: () => [{ startTime: Date.now() - ms, duration: ms }] })
  }
}
const saves = (...ms: number[]) => ms.forEach(noteSave)

let stop = () => {}
beforeEach(() => { stop = watchHealth() })
afterEach(() => { stop(); assert.deepEqual([...pending.values()], [], 'nothing left behind') })

test('null while both are under their limit, else the one that is over by more', () => {
  assert.equal(healthState({ frameP95: 249, saveP95: 199 }), null)
  assert.deepEqual(healthState({ frameP95: 251, saveP95: 0 }), { what: 'frames', ms: 251 })
  assert.deepEqual(healthState({ frameP95: 16.7, saveP95: 240.4 }), { what: 'saves', ms: 240 })
  assert.deepEqual(healthState({ frameP95: 300, saveP95: 260 }), { what: 'saves', ms: 260 }, '1.3 times its limit against 1.2')
  assert.deepEqual(healthState({ frameP95: 400, saveP95: 260 }), { what: 'frames', ms: 400 })
})

test('the words on the chip', () => {
  assert.equal(healthText({ what: 'frames', ms: 310 }), 'Slow frames · 310 ms')
  assert.equal(healthText({ what: 'saves', ms: 240 }), 'Slow saves · 240 ms')
})

test('frames: the time the long ones leave is ordinary frames, and one slow frame is not a slow app', () => {
  assert.equal(frameP95([]), 1000 / 60)
  for (const one of [300, 5000, 9900, 60_000]) assert.ok(frameP95([one]) < 250, `one of ${one} ms`)
  assert.ok(frameP95(Array(5).fill(300)) < 250, 'five in ten seconds: 1.5 s of slow frames among 500 good ones')
  assert.equal(frameP95(Array(25).fill(300)), 300)
  assert.equal(frameP95(Array(100).fill(60)), 60, 'long, but under the limit')
})

test('saves: three or more, and never on the word of a single one', () => {
  assert.equal(saveP95([]), 0)
  assert.equal(saveP95([300, 300]), 0)
  assert.equal(saveP95([5, 900, 6]), 6)
  assert.equal(saveP95([240, 5, 250]), 240)
})

test('while nothing is slow no timer and no animation frame is waiting', () => {
  assert.equal(observers.size, 1)
  assert.deepEqual([...pending.values()], [])
  frames(20, 80)
  frames(1, 3000)
  saves(4, 5, 900)
  assert.equal(slow(), null)
  assert.deepEqual([...pending.values()], [])
})

test('frames that are slow again and again bring it up, one timer runs, and it goes by itself', () => {
  frames(40, 310)
  assert.deepEqual(slow(), { what: 'frames', ms: 310 })
  assert.deepEqual([...pending.values()], ['setInterval'])
  // the slow frames are out of the window after ten seconds; before that they already stop being a p95
  later(10)
  assert.deepEqual(slow(), { what: 'frames', ms: 310 }, 'not yet under its limit for ten seconds')
  later(10)
  assert.equal(slow(), null)
  assert.deepEqual([...pending.values()], [])
})

test('slow again before those ten seconds are over: it never went away', () => {
  const seen: unknown[] = []
  frames(40, 310)
  const off = useHealth.subscribe((s) => seen.push(s.slow))
  for (let i = 0; i < 3; i++) {
    later(9)
    frames(40, 310)
  }
  off()
  assert.ok(slow())
  assert.ok(!seen.includes(null))
})

test('it is redrawn only when what it says changes', () => {
  frames(40, 310)
  let drawn = 0
  const off = useHealth.subscribe(() => drawn++)
  frames(40, 310)
  assert.equal(drawn, 0)
  frames(40, 400)
  assert.deepEqual(slow(), { what: 'frames', ms: 400 })
  assert.equal(drawn, 1)
  off()
})

test('it keeps to the reason it came up for, and names the other one only after that', () => {
  later(1)
  saves(240, 240, 240)
  assert.deepEqual(slow(), { what: 'saves', ms: 240 })
  frames(60, 310)
  assert.deepEqual(slow(), { what: 'saves', ms: 240 }, 'frames are over by more now, but it does not switch to and fro')
  frames(10, 310)
  assert.deepEqual(slow(), { what: 'frames', ms: 310 })
})

test('hidden or asleep: what was collected goes, nothing is counted, and the first long gap is no frame', () => {
  frames(40, 310)
  ipc.emit('win:seen', false)
  assert.equal(slow(), null)
  assert.deepEqual([...pending.values()], [])
  frames(40, 310)
  saves(300, 300, 300)
  assert.equal(slow(), null)

  mock.timers.tick(3_600_000)
  ipc.emit('win:seen', true)
  // reported only now, but begun before: the gap itself, and a save that ran across it
  for (const o of observers) o.cb({ getEntries: () => Array(40).fill({ startTime: Date.now() - 3_600_000, duration: 3_600_000 }) })
  saves(3_600_000, 3_600_000, 3_600_000)
  assert.equal(slow(), null)
  frames(40, 310)
  assert.deepEqual(slow(), { what: 'frames', ms: 310 }, 'and it counts again')
})

test('once the top bar is gone nothing is listened to', () => {
  stop()
  assert.equal(observers.size, 0)
  assert.equal(ipc.listeners.get('win:seen')?.size, 0)
  saves(300, 300, 300)
  assert.equal(slow(), null)
})

test('the time main says a save took reaches the chip, whichever way the board was saved', async () => {
  const board = { schema: 1, id: 'p', name: 'p', path: '/tmp/p', activeWorkspaceId: 'w', lastOpened: 0, extras: {}, workspaces: [{ id: 'w', name: 'W', nodes: [], groups: [], wires: [], ink: [], camera: { x: 0, y: 0, zoom: 1 }, extras: {} }] }
  ipc.handle('store:saveProject', () => 240)
  useApp.setState({ project: board as any })
  for (let i = 0; i < 3; i++) {
    useApp.getState().renameWorkspace('w', `W${i}`)
    mock.timers.tick(400)
    for (let j = 0; j < 9; j++) await Promise.resolve()
  }
  assert.deepEqual(slow(), { what: 'saves', ms: 240 })
})
