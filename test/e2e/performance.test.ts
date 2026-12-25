// Opt-in workload benchmark. Emits comparable JSON and applies generous regression limits.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import { App, makeRepo, makeSandbox } from './harness'

const WIN = process.platform === 'win32'
// What the consoles are typed. A Windows console is PowerShell, so it gets its own words for the same work.
const PRINT = WIN
  ? 'powershell -NoProfile -Command "while(1){Get-Date -Format o; Start-Sleep -Milliseconds 50}"'
  : "for ((i=0; i<160; i++)); do printf 'benchmark output %s\\n' \"$i\"; read -r -t 0.1 unused; done"
const PING = WIN ? 'Write-Output ("FB" + "_PING")' : "printf '\\106\\102\\137\\120\\111\\116\\107\\n'"
/** Saves timed one after another once the camera is done: a pan makes too few for a p95. */
const SAVES = 100
/** Camera steps whose renders are counted: eight seconds of the same path at 60 a second. */
const MOVES = 480

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const quantile = (samples: number[], q: number) => samples.toSorted((a, b) => a - b)[Math.floor(samples.length * q)]!
/** How busy the machine is without us, in percent of all cores, over `ms`. */
async function hostLoad(ms = 3000) {
  const read = () => os.cpus().reduce((t, c) => ({ idle: t.idle + c.times.idle, all: t.all + Object.values(c.times).reduce((a, b) => a + b, 0) }), { idle: 0, all: 0 })
  const a = read()
  await sleep(ms)
  const b = read()
  return Math.round(100 * (1 - (b.idle - a.idle) / (b.all - a.all)))
}

/**
 * What React renders over `moves` frames, the camera taking one step in each or standing still. A
 * number of steps rather than of seconds, so a busy machine changes how long it takes and not the count.
 *
 * The app has no part in this. React keeps the finished tree in `root.current`, so assigning it is a
 * commit, and it flags every component it rendered (PerformedWork, the flag its DevTools read). A
 * component it ran and then left as it was has no flag, and shows only as a commit.
 */
const countRenders = (app: App, moves: number, move: boolean) => app.eval(async ({ moves, move }) => {
  const container = document.getElementById('root') as any
  const root = container[Object.keys(container).find((k) => k.startsWith('__reactContainer$'))!].stateNode
  const setCamera = (window as any).__fleetboard.useApp.getState().setCamera
  const by: Record<string, number> = {}
  let commits = 0
  let total = 0
  const visit = (fiber: any) => {
    // function, class, forwardRef and plain memo components; a memo with its own comparison holds one of these
    if ([0, 1, 11, 15].includes(fiber.tag) && fiber.flags & 1) {
      const type = fiber.type
      const name = type.displayName || type.name || type.render?.name || 'anonymous'
      by[name] = (by[name] ?? 0) + 1
      total++
    }
    // the same first child as before: React did not go below this one
    if (fiber.alternate && fiber.alternate.child === fiber.child) return
    for (let child = fiber.child; child; child = child.sibling) visit(child)
  }
  let current = root.current
  Object.defineProperty(root, 'current', { configurable: true, enumerable: true, get: () => current, set: (tree) => { current = tree; commits++; visit(tree) } })
  try {
    for (let i = 0; i < moves; i++) {
      await new Promise(requestAnimationFrame)
      const t = (i * 1000) / 60
      if (move) setCamera({ x: Math.sin(t / 400) * 300, y: Math.cos(t / 400) * 100, zoom: 0.4 + Math.sin(t / 900) * 0.1 })
    }
    await new Promise(requestAnimationFrame)
  } finally {
    Object.defineProperty(root, 'current', { configurable: true, enumerable: true, writable: true, value: current })
  }
  return { moves, commits, total, by: Object.fromEntries(Object.entries(by).sort((a, b) => b[1] - a[1])) }
}, { moves, move })

for (const count of [20, 50]) test(`${count} terminals: output, camera frames, input latency, saves, start and memory`, { skip: process.env.FB_BENCH !== '1', timeout: WIN ? 300_000 : 120_000 }, async () => {
  const sb = makeSandbox()
  const repo = makeRepo(sb, 'benchmark', { 'README.md': '# Benchmark' })
  const hostLoadBefore = await hostLoad()
  const app = await App.launch({ sandbox: sb })
  /** Every save main has timed: when it ended, and how long it took. */
  const saves = () => [...app.appOutput.matchAll(/^\[bench\] save (\d+) ([\d.]+)\r?$/gm)].map((m) => ({ at: Number(m[1]), ms: Number(m[2]) }))
  try {
    // Two frames after the board is in the page, it has been painted. Asked in the page, so the time does not include a poll.
    const paintedAt = await app.eval(async (dir) => {
      await (window as any).__fleetboard.useApp.getState().openProject(dir)
      while (!document.querySelector('.board .world')) await new Promise(requestAnimationFrame)
      await new Promise(requestAnimationFrame)
      await new Promise(requestAnimationFrame)
      return Date.now()
    }, repo)
    const startupMs = paintedAt - app.startedAt
    const ids: string[] = await app.eval((count) => (window as any).__fleetboard.spawnConsoles({ agentId: 'shell', count }), count)
    await app.waitFor(async () => (await app.invoke('pty:list')).filter((p: any) => p.status === 'idle').length === count, { timeout: WIN ? 90_000 : 30_000, label: 'all terminals running' })
    // Keep the first shell free for a latency probe while the other terminals print.
    await app.eval(({ ids, print }) => { for (const id of ids) (window as any).__fleetboard.sendToConsole(id, print, true) }, { ids: ids.slice(1), print: PRINT })
    if (WIN) {
      // Each of those starts a second PowerShell, which takes seconds and most of the machine: that is not what is measured.
      await app.waitFor(async () => (await Promise.all(ids.slice(1).map((id) => app.invoke('pty:tail', id, 500)))).every((t) => /\d{4}-\d\d-\d\dT\d\d:/.test(t)), { timeout: 120_000, label: 'every terminal printing' })
      await sleep(5000)
    }
    const { from, to, ...frames } = await app.eval(async () => {
      const app = (window as any).__fleetboard.useApp.getState()
      const samples: number[] = []
      let last = performance.now()
      const start = last
      const warmupMs = 2000
      while (performance.now() - start < 10_000) {
        await new Promise(requestAnimationFrame)
        const now = performance.now(); if (now - start >= warmupMs) samples.push(now - last); last = now
        app.setCamera({ x: Math.sin(now / 400) * 300, y: Math.cos(now / 400) * 100, zoom: 0.4 + Math.sin(now / 900) * 0.1 })
      }
      const to = Date.now()
      const from = to - Math.round(performance.now() - start) + warmupMs
      samples.sort((a, b) => a - b)
      return { warmupMs, p95: samples[Math.floor(samples.length * 0.95)], max: samples.at(-1), count: samples.length, from, to }
    })
    const start = performance.now()
    await app.eval(({ id, ping }) => (window as any).__fleetboard.sendToConsole(id, ping, true), { id: ids[0], ping: PING })
    // on Windows asked often enough that the asking is not most of the answer
    await app.waitFor(async () => /FB_PING/.test(await app.invoke('pty:tail', ids[0], 2000)), { timeout: 5000, label: 'echo response under load', every: WIN ? 10 : undefined })
    const inputMs = performance.now() - start
    const heap = await (app as any).cdp.send('Runtime.getHeapUsage')
    // After the frames, echo and heap, so that none of them is measured with it: the board saved over
    // and over. On Windows the terminals are still printing; on POSIX their loop may have ended.
    const savesFrom = Date.now()
    await app.eval(async (n) => {
      for (let i = 0; i < n; i++) {
        await (window as any).fb.invoke('store:saveProject', (window as any).__fleetboard.useApp.getState().project)
        await new Promise((r) => setTimeout(r, 20))
      }
    }, SAVES)
    // main's output comes through a pipe, a moment behind the reply
    const timed = await app.waitFor(() => { const s = saves().filter((s) => s.at >= savesFrom); return s.length >= SAVES ? s : null }, { timeout: 5000, label: 'every save timed' })
    // Last of all: the counting takes seconds and slows the page, so everything else is measured without it.
    const rendersDuringPan = await countRenders(app, MOVES, true)
    const rendersAtRest = await countRenders(app, MOVES, false)
    const result = {
      count, frames, inputMs, heapBytes: heap.usedSize,
      // the p95 rests on a handful of slow disk flushes; the median says whether the save itself changed
      saveMs: quantile(timed.map((s) => s.ms), 0.95), saveMedianMs: quantile(timed.map((s) => s.ms), 0.5), savesDuringPan: saves().filter((s) => s.at >= from && s.at <= to).length, startupMs,
      rendersDuringPan, rendersAtRest,
      hostLoadBefore, headless: !!process.env.FB_E2E_HEADLESS, platform: process.platform, cpu: os.cpus()[0]?.model, at: new Date().toISOString()
    }
    if (process.env.FB_BENCH_OUT) fs.appendFileSync(process.env.FB_BENCH_OUT, JSON.stringify(result) + '\n')
    console.log(JSON.stringify(result))
    assert.ok(rendersDuringPan.total >= MOVES, `${rendersDuringPan.total} renders counted over ${MOVES} camera steps: the counter is not seeing React`)
    assert.ok((rendersDuringPan.by.Board ?? 0) >= MOVES, `the board rendered ${rendersDuringPan.by.Board ?? 0} times over ${MOVES} camera steps: the counter is missing commits, or the board no longer draws the camera`)
    assert.ok(frames.p95 < 250, `p95 frame interval ${frames.p95}ms exceeds 250ms`)
    assert.ok(inputMs < 3000, `terminal echo latency ${inputMs}ms exceeds 3s`)
    assert.ok(heap.usedSize < 1024 ** 3, 'renderer JS heap exceeded 1 GiB')
    assert.deepEqual(app.rendererErrors, [])
  } finally { await app.close() }
})
