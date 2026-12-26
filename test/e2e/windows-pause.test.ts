// Windows: one console through pause, resume and close, with real processes. The counter is a program
// the console's shell started, with a child of its own: a pause has to reach past the shell, and
// closing the console has to end all three. Skipped elsewhere (POSIX has signals for both).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { App, makeRepo, makeSandbox } from './harness'

const opts = { skip: process.platform === 'win32' ? false : 'Windows only' }
// The freeze is one PowerShell start, under a second here. A hosted runner has taken more than three
// (see windows.test.ts), and how fast that machine is that day is not what this checks.
const STOPS_WITHIN = process.env.CI ? 15_000 : 2000

const COUNTER = `import { spawn } from 'node:child_process'
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
console.log(\`PIDS=\${process.ppid},\${process.pid},\${child.pid};\`)
let i = 0
setInterval(() => console.log(\`TICK\${++i};\`), 100)
`

let app: App | null = null
after(async () => {
  await app?.close()
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('a console stops when paused, carries on when resumed, and leaves nothing behind when closed', opts, async () => {
  const sb = makeSandbox()
  const repo = makeRepo(sb, 'repo', { 'counter.mjs': COUNTER })
  const a = (app = await App.launch({ sandbox: sb }))
  await a.openProject(repo)
  const id = await a.eval(() => (window as any).__fleetboard.spawnConsoles({ agents: ['shell'], initialPrompt: 'node counter.mjs' })[0] as string)
  const tail = () => a.eval((id) => (window as any).__fleetboard.consoleTail(id, 6000) as Promise<string>, id)
  /** the last number counted: the tail is cut to a length, so how many it holds stops growing */
  const count = async () => Number([...(await tail()).matchAll(/TICK(\d+);/g)].at(-1)?.[1] ?? 0)

  const pids = await a.waitFor(async () => /PIDS=(\d+),(\d+),(\d+);/.exec(await tail())?.slice(1).map(Number), { timeout: 30_000, label: 'the counter started' })
  await a.waitFor(async () => (await count()) > 3, { timeout: 30_000, label: 'the console counting' })
  assert.deepEqual(pids.filter(alive), pids, 'the shell, the counter and its child are running')

  // timed from the press: the call answers only once the freeze has landed
  const pausedAt = Date.now()
  const pause = a.invoke('pty:pause', id)
  let last = await count()
  let changedAt = pausedAt
  // ten ticks' worth of silence is a stop
  while (Date.now() - changedAt < 1000) {
    assert.ok(Date.now() - pausedAt < STOPS_WITHIN + 1000, `still counting ${Date.now() - pausedAt} ms after Pause`)
    await sleep(50)
    const n = await count()
    if (n !== last) (last = n), (changedAt = Date.now())
  }
  assert.ok(changedAt - pausedAt <= STOPS_WITHIN, `output stopped ${changedAt - pausedAt} ms after Pause`)
  await pause
  await sleep(2000)
  assert.equal(await count(), last, 'and stays stopped')
  assert.deepEqual(pids.filter(alive), pids, 'frozen, not ended')

  await a.invoke('pty:resume', id)
  await a.waitFor(async () => (await count()) > last + 3, { timeout: 20_000, label: 'counting again after Resume' })

  // what the console's Close button does
  await a.invoke('pty:kill', id)
  await a.waitFor(() => !pids.some(alive), { timeout: 15_000, label: 'the shell, the counter and its child ended' })
})

// role=status: the reopen prompt in the top bar is a .resume-banner too
const BAR = '.topbar .resume-banner[role="status"]'
test('the panic stop, pressed inside a terminal, stops every console in every workspace; Resume brings back those and not one paused before', opts, async () => {
  const a = app!
  // the board of the test above, its console closed; three more, one of them in a workspace out of sight
  const start = () => a.eval(() => (window as any).__fleetboard.spawnConsoles({ agents: ['shell'], initialPrompt: 'node counter.mjs' })[0] as string)
  const count = async (id: string) => {
    const tail = await a.eval((id) => (window as any).__fleetboard.consoleTail(id, 6000) as Promise<string>, id)
    return Number([...tail.matchAll(/TICK(\d+);/g)].at(-1)?.[1] ?? 0)
  }
  const counting = (id: string, past = 3) => a.waitFor(async () => (await count(id)) > past, { timeout: 30_000, label: `${id} counting past ${past}` })
  const hidden = await start()
  await counting(hidden)
  await a.eval(() => (window as any).__fleetboard.useApp.getState().addWorkspace())
  const mine = await start()
  const front = await start()
  await counting(mine)
  await counting(front)
  await a.invoke('pty:pause', mine)
  await a.waitStatus(mine, 'paused')

  await a.eval((id) => document.querySelector<HTMLElement>(`[data-node-id="${id}"] textarea.xterm-helper-textarea`)!.focus(), front)
  assert.ok(await a.eval(() => document.activeElement?.classList.contains('xterm-helper-textarea')), 'the terminal has the focus')
  const pressedAt = Date.now()
  await a.press('>', 'Period', 190, 2 + 8)
  const ids = [hidden, front]
  const last = await Promise.all(ids.map(count))
  const changedAt = ids.map(() => pressedAt)
  // ten ticks' worth of silence from both is a stop
  while (Date.now() - Math.max(...changedAt) < 1000) {
    assert.ok(Date.now() - pressedAt < STOPS_WITHIN + 1000, `still counting ${Date.now() - pressedAt} ms after the shortcut`)
    await sleep(50)
    for (const [i, id] of ids.entries()) {
      const n = await count(id)
      if (n !== last[i]) (last[i] = n), (changedAt[i] = Date.now())
    }
  }
  for (const at of changedAt) assert.ok(at - pressedAt <= STOPS_WITHIN, `output stopped ${at - pressedAt} ms after the shortcut`)
  await a.waitFor(async () => /All paused\s+Resume/.test((await a.texts(BAR)).join(' ')), { timeout: STOPS_WITHIN, label: 'the bar saying all are paused' })
  const mineAt = await count(mine)

  await a.click(`${BAR} button`, 'Resume')
  await Promise.all(ids.map((id, i) => counting(id, last[i]! + 3)))
  assert.equal(await a.status(mine), 'paused', 'the one paused before is still the user’s to resume')
  assert.equal(await count(mine), mineAt)
  await a.waitFor(async () => !(await a.texts(BAR)).length, { label: 'the bar gone' })
})
