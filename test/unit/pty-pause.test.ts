// Pause tells the truth: a console counts as paused only when its processes were frozen. It used to say
// so whatever happened, and a second press then did nothing, because it was "paused" already.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-pause-'))
process.env.FLEETBOARD_HOME = home
const { PtyManager } = await import('../../src/main/pty')
const stop = await import('../../src/main/stop')
const { StatusTracker } = await import('../../src/main/status')
const { TermScreen } = await import('../../src/main/screen')
const { DEFAULT_SETTINGS } = await import('../../src/shared/types')

const sent: unknown[][] = []
const ptys = new PtyManager(() => ({ isDestroyed: () => false, send: (...a: unknown[]) => sent.push(a) }) as any, () => DEFAULT_SETTINGS)
// a session leader like a pty's child is, so that it has a process group of its own on POSIX
const real = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true, windowsHide: true })
after(() => {
  real.kill('SIGKILL')
  clearInterval((ptys as any).tick)
  fs.rmSync(home, { recursive: true, force: true })
})

/** a console over a process of ours; NOBODY is one that cannot be frozen */
const put = (id: string, pid: number) =>
  (ptys as any).sessions.set(id, { id, agentId: 'shell', proc: { pid }, screen: new TermScreen(80, 24), tracker: new StatusTracker(Date.now(), false), activity: null, activityAt: 0, outputAt: 0, turn: 0, tree: { root: pid, held: [] } })
const NOBODY = process.platform === 'win32' ? 4 : 1 // System: it may not be opened. On POSIX, never signalled
/** Hold every freeze and thaw until the test says how it went. */
async function gated(run: (g: { freezes: ((did: string) => void)[]; thaws: ((ok: boolean) => void)[] }) => Promise<void>) {
  const g = { freezes: [] as ((did: string) => void)[], thaws: [] as ((ok: boolean) => void)[] }
  const p = ptys as any
  const own = { freeze: p.freeze, thaw: p.thaw }
  p.freeze = (ss: unknown[]) => ss.map(() => new Promise((r) => g.freezes.push(r)))
  p.thaw = (ss: unknown[]) => ss.map(() => new Promise((r) => g.thaws.push(r)))
  try {
    await run(g)
  } finally {
    Object.assign(p, own)
  }
}
const settle = () => new Promise((r) => setTimeout(r, 5))
const said = (id: string) => sent.filter((a) => a[0] === 'pty:status' && a[1] === id).map((a) => a[2])
/** what a window that is loaded now is told of this console's pause */
const doubtOf = (id: string) => ptys.list().find((i) => i.id === id)?.doubt

test('a freeze that fails is an error, the console is not paused, and pressing again tries again', async () => {
  put('gone', NOBODY)
  for (let press = 0; press < 2; press++) {
    sent.length = 0
    await assert.rejects(ptys.pause('gone'), /could not be paused/)
    assert.notEqual(ptys.status('gone'), 'paused')
    assert.equal(said('gone')[0], 'paused', 'it was tried')
    assert.notEqual(said('gone').at(-1), 'paused', 'and the tile was told it did not work')
  }
})

test('a message is typed now, or said not to be: nothing is held for a console that is paused or asking', async () => {
  const typed: string[] = []
  put('told', NOBODY)
  const s = (ptys as any).sessions.get('told')
  s.proc.write = (d: string) => typed.push(d)
  for (const status of ['paused', 'needs-you', 'done']) {
    s.tracker.status = status
    s.tracker.paused = status === 'paused'
    assert.equal(await ptys.say('told', 'hello'), false, status)
  }
  s.tracker.status = 'idle'
  s.screen.write('\x1b[?25l Do you want to proceed?\r\n \u276f 1. Yes\r\n   2. No')
  await s.screen.flush()
  assert.ok(ptys.screen('told')?.prompt, 'a question is on its screen')
  assert.equal(await ptys.say('told', 'hello'), false, 'asking, before its status says so')
  assert.equal(await ptys.say('nobody', 'hello'), false)
  assert.deepEqual(typed, [])
  s.screen.write('\x1b[2J\x1b[H')
  await s.screen.flush()
  for (const status of ['idle', 'working']) {
    s.tracker.status = status
    assert.equal(await ptys.say('told', status), true)
  }
  assert.deepEqual(typed, ['idle', 'working'])
  ;(ptys as any).sessions.delete('told')
})

test('an id that is not running is a failure, not a success', async () => {
  await assert.rejects(ptys.pause('nobody'), /could not be paused/)
})

test('of several paused at once, each says how it went; Resume resumes the ones that are paused', async () => {
  put('real', real.pid!)
  assert.deepEqual(await ptys.pauseMany(['real', 'gone']), ['ok', 'failed'])
  assert.equal(ptys.status('real'), 'paused')
  assert.deepEqual(await ptys.pauseMany(['real']), ['ok'], 'paused already is not a failure')
  assert.deepEqual(await ptys.resumeMany(['real', 'gone']), [])
  assert.notEqual(ptys.status('real'), 'paused')
})

test('a slow pause that fails does not undo a pause asked for since', () =>
  gated(async (g) => {
    const first = ptys.pauseMany(['real'])
    const thaw = ptys.resumeMany(['real'])
    const second = ptys.pauseMany(['real'])
    g.freezes[1]!('ok')
    g.thaws[0]!(true)
    g.freezes[0]!('failed')
    assert.deepEqual(await second, ['ok'])
    await Promise.all([first, thaw])
    assert.equal(ptys.status('real'), 'paused')
  }))

test('a resume that fails leaves the console paused, so that Resume can be pressed again', () =>
  gated(async (g) => {
    const r = ptys.resumeMany(['real'])
    g.thaws[0]!(false)
    assert.deepEqual(await r, ['real'])
    assert.equal(ptys.status('real'), 'paused')
    assert.equal(ptys.list().find((i) => i.id === 'real')?.doubt, 'unconfirmed', 'some of it may run already')
  }))

for (const doubt of ['partial', 'unconfirmed'] as const)
  test(`a freeze that is ${doubt} keeps the console paused, says so, can be tried again, and Resume clears it`, () =>
    gated(async (g) => {
      put('half', NOBODY)
      sent.length = 0
      const told = () => sent.filter((a) => a[0] === 'pty:doubt').map((a) => a[2])
      const one = ptys.pause('half')
      g.freezes[0]!(doubt)
      assert.equal(await one, doubt)
      assert.equal(ptys.status('half'), 'paused')
      assert.equal(ptys.list().find((i) => i.id === 'half')?.doubt, doubt, 'for a window that is loaded again')
      const two = ptys.pause('half')
      assert.equal(g.freezes.length, 2, 'a second press tries again')
      g.freezes[1]!(doubt)
      await two
      const back = ptys.resumeMany(['half'])
      g.thaws[0]!(true)
      assert.deepEqual(await back, [])
      assert.deepEqual(told(), ['pausing', doubt, 'pausing', doubt, null])
      assert.notEqual(ptys.status('half'), 'paused')
    }))

test('a console is pausing until its freeze is confirmed, and counts as paused from the press on', () =>
  gated(async (g) => {
    put('slow', NOBODY)
    sent.length = 0
    const one = ptys.pause('slow')
    assert.equal(doubtOf('slow'), 'pausing')
    assert.equal(ptys.status('slow'), 'paused')
    assert.equal(await ptys.say('slow', 'hello'), false, 'nothing is typed into it')
    assert.equal(ptys.readyForInput('slow'), false)
    // pressed again it is waited for: Windows counts freezes, and two would take two thaws
    const two = ptys.pause('slow')
    assert.equal(g.freezes.length, 1)
    g.freezes[0]!('ok')
    assert.deepEqual(await Promise.all([one, two]), ['ok', 'ok'])
    assert.equal(doubtOf('slow'), undefined)
    assert.equal(ptys.status('slow'), 'paused')
    // the doubt first: a tile told of the status alone would say "paused" until the next message
    assert.deepEqual(sent, [['pty:doubt', 'slow', 'pausing'], ['pty:status', 'slow', 'paused'], ['pty:doubt', 'slow', null]])
  }))

for (const did of ['failed', 'ended'] as const)
  test(`a freeze that comes to "${did}" leaves no "pausing" behind, and the tile never says "paused"`, () =>
    gated(async (g) => {
      put('not', NOBODY)
      sent.length = 0
      const one = ptys.pauseMany(['not'])
      g.freezes[0]!(did)
      assert.deepEqual(await one, [did])
      assert.equal(doubtOf('not'), undefined)
      assert.notEqual(ptys.status('not'), 'paused')
      assert.deepEqual(sent.map((a) => a[0]), ['pty:doubt', 'pty:status', 'pty:status', 'pty:doubt'], 'on the way back the status first')
    }))

for (const late of ['ok', 'partial', 'unconfirmed', 'failed'] as const)
  test(`Resume pressed while a console is pausing ends that at once, and the freeze that then comes to "${late}" changes nothing`, () =>
    gated(async (g) => {
      put('back', NOBODY)
      const one = ptys.pauseMany(['back'])
      const resume = ptys.resumeMany(['back'])
      assert.equal(doubtOf('back'), undefined)
      assert.notEqual(ptys.status('back'), 'paused')
      g.freezes[0]!(late)
      await one
      g.thaws[0]!(true)
      assert.deepEqual(await resume, [])
      assert.equal(doubtOf('back'), undefined)
      assert.notEqual(ptys.status('back'), 'paused')
    }))

test('a console that ends during the freeze is reported as ended, and what was frozen of it is let go', () =>
  gated(async (g) => {
    put('brief', NOBODY)
    const s = (ptys as any).sessions.get('brief')
    const one = ptys.pause('brief')
    ;(ptys as any).sessions.delete('brief')
    s.tree.held.push({ pid: NOBODY })
    // and one started under its id since hears nothing of a pause that was not its own
    put('brief', NOBODY)
    sent.length = 0
    g.freezes[0]!('ok')
    assert.equal(await one, 'ended', 'not an error: it is not running')
    assert.equal(g.thaws.length, 1)
    assert.deepEqual(sent, [])
    assert.equal(doubtOf('brief'), undefined)
  }))

// ---------------------------------------------------------------- with the panic stop (main/stop.ts) over it

const ctx = { ptys, emit: () => {} } as any
const board = ['a', 'b']
const fresh = () => {
  for (const id of (ptys as any).sessions.keys()) stop.release(ctx, id)
  ;(ptys as any).sessions.clear()
  board.forEach((id) => put(id, NOBODY))
}

test('a stop pressed while a tile’s Resume is still thawing keeps that console on its list', () =>
  gated(async (g) => {
    fresh()
    const hand = ptys.pause('a')
    g.freezes[0]!('ok')
    await hand
    const older = stop.resumeOne(ctx, 'a')
    await settle()
    const pressed = stop.stopBoard(ctx, 'p', board)
    g.freezes[1]!('ok')
    g.freezes[2]!('ok')
    assert.deepEqual((await pressed).paused, board)
    g.thaws[0]!(true)
    await older
    assert.deepEqual(stop.stopState('p').paused, board, 'the older Resume did not take it off')
    assert.equal(ptys.status('a'), 'paused')
  }))

test('a tile’s Resume that fails puts the console back on the stop’s list, as it was', () =>
  gated(async (g) => {
    fresh()
    const pressed = stop.stopBoard(ctx, 'p', board)
    g.freezes[0]!('partial')
    g.freezes[1]!('ok')
    await pressed
    const r = stop.resumeOne(ctx, 'a')
    await settle()
    assert.deepEqual(stop.stopState('p').paused, ['b'])
    g.thaws[0]!(false)
    await assert.rejects(r, /could not be fully resumed/)
    assert.deepEqual(stop.stopState('p').paused.sort(), board)
    // it may run already, so the next stop does not take it for paused
    const again = stop.stopBoard(ctx, 'p', board)
    assert.equal(g.freezes.length, 3)
    g.freezes[2]!('ok')
    assert.deepEqual(await again, { paused: ['a'], partial: [], unconfirmed: [], failed: [] })
  }))

test('a pause by hand still on its way when the stop is pressed is judged by how it ends', () =>
  gated(async (g) => {
    fresh()
    const hand = ptys.pause('a').catch((e) => e.message)
    const pressed = stop.stopBoard(ctx, 'p', board)
    g.freezes[1]!('ok')
    await settle()
    assert.ok(stop.stopState('p').pausing, 'it waits for the one in flight')
    g.freezes[0]!('failed')
    assert.deepEqual(await pressed, { paused: ['b'], partial: [], unconfirmed: [], failed: ['a'] })
    assert.match(await hand, /could not be paused/)
    assert.deepEqual(stop.stopState('p').failed, ['a'])
  }))

test('a stop with a console in part, one not confirmed and one that ended: the first two stay its to resume, and a second press tries them again', () =>
  gated(async (g) => {
    fresh()
    put('c', NOBODY)
    const all = [...board, 'c']
    const pressed = stop.stopBoard(ctx, 'p', all)
    ;(ptys as any).sessions.delete('c')
    ;(['partial', 'unconfirmed', 'failed'] as const).forEach((d, i) => g.freezes[i]!(d))
    assert.deepEqual(await pressed, { paused: board, partial: ['a'], unconfirmed: ['b'], failed: [] })
    const again = stop.stopBoard(ctx, 'p', all)
    g.freezes[3]!('partial')
    g.freezes[4]!('ok')
    await again
    assert.deepEqual(stop.stopState('p'), { paused: board, failed: [], pausing: false })
    const back = stop.resumeBoard(ctx, 'p')
    g.thaws.forEach((t) => t(true))
    assert.deepEqual(await back, [])
    assert.deepEqual(stop.stopState('p').paused, [])
  }))

test('a second stop waits for the consoles the first is still pausing, and freezes none of them again', () =>
  gated(async (g) => {
    fresh()
    const first = stop.stopBoard(ctx, 'p', board)
    const second = stop.stopBoard(ctx, 'p', board)
    assert.equal(g.freezes.length, 2)
    g.freezes.forEach((f) => f('ok'))
    assert.deepEqual((await first).paused, board)
    assert.deepEqual(await second, { paused: [], partial: [], unconfirmed: [], failed: [] }, 'they are the first one’s')
    assert.deepEqual(stop.stopState('p'), { paused: board, failed: [], pausing: false })
    assert.deepEqual(board.map(doubtOf), [undefined, undefined])
  }))

for (const doubt of ['partial', 'unconfirmed'] as const)
  test(`a console the user had paused, ${doubt}, is named by the stop but stays the user's to resume`, () =>
    gated(async (g) => {
      fresh()
      const hand = ptys.pause('a')
      g.freezes[0]!(doubt)
      await hand
      const pressed = stop.stopBoard(ctx, 'p', board)
      g.freezes[1]!(doubt)
      g.freezes[2]!('ok')
      assert.deepEqual(await pressed, { paused: ['b'], partial: [], unconfirmed: [], failed: [], [doubt]: ['a'] })
      assert.deepEqual(stop.stopState('p').paused, ['b'])
      // and one whose first freeze is still on its way
      fresh()
      const flying = ptys.pause('a')
      const second = stop.stopBoard(ctx, 'p', board)
      g.freezes[3]!(doubt)
      g.freezes[4]!('ok')
      assert.deepEqual((await second)[doubt], ['a'])
      await flying
    }))

/** Starts that wait where a real one does, for the login environment, and then run (or fail) as the test says. */
async function starting(ids: string[], run: (go: (id: string, ok?: boolean) => Promise<unknown>) => Promise<void>) {
  const p = ptys as any
  const own = p.start
  const gates = new Map<string, (ok: boolean) => void>()
  for (const id of ids) p.sessions.delete(id)
  p.start = async (req: { id: string }) => {
    if (!(await new Promise((r) => gates.set(req.id, r)))) throw new Error('not installed')
    put(req.id, NOBODY)
    for (const l of p.spawnListeners) l(req)
    return p.info(p.sessions.get(req.id))
  }
  const off = ptys.onSpawn((req) => stop.release(ctx, req.id)) // as stop.register does
  const starts = new Map(ids.map((id) => [id, ptys.spawn({ id, agentId: 'shell', cwd: home, cols: 80, rows: 24 }).catch(() => null)]))
  try {
    await run((id, ok = true) => (gates.get(id)!(ok), starts.get(id)!))
  } finally {
    off()
    p.start = own
  }
}

test('a console still starting when the stop is pressed is paused as soon as it has started, by the same stop', () =>
  gated((g) =>
    starting(['late'], async (go) => {
      fresh()
      const pressed = stop.stopBoard(ctx, 'p', [...board, 'late'])
      g.freezes[0]!('ok')
      g.freezes[1]!('ok')
      await settle()
      assert.ok(stop.stopState('p').pausing, 'the bar does not say it is done')
      await go('late')
      await settle()
      assert.equal(ptys.status('late'), 'paused')
      g.freezes[2]!('ok')
      assert.deepEqual(await pressed, { paused: [...board, 'late'], partial: [], unconfirmed: [], failed: [] })
      assert.deepEqual(stop.stopState('p'), { paused: [...board, 'late'], failed: [], pausing: false }, 'and Resume brings it back')
    })
  ))

test('one that is all there is to stop, one whose pause fails, one that never starts, and another board’s', () =>
  gated((g) =>
    starting(['late', 'broken', 'other'], async (go) => {
      fresh()
      ;(ptys as any).sessions.clear()
      const pressed = stop.stopBoard(ctx, 'p', ['late', 'broken'])
      await go('broken', false)
      await go('other')
      await go('late')
      await settle()
      assert.equal(g.freezes.length, 1, 'the other board’s console was not touched')
      g.freezes[0]!('failed')
      assert.deepEqual(await pressed, { paused: [], partial: [], unconfirmed: [], failed: ['late'] })
      assert.deepEqual(stop.stopState('p'), { paused: [], failed: ['late'], pausing: false })
    })
  ))

test('a Resume pressed before it has started leaves it running; another stop after that does not', () =>
  gated((g) =>
    starting(['late'], async (go) => {
      fresh()
      const first = stop.stopBoard(ctx, 'p', ['late'])
      await stop.resumeBoard(ctx, 'p')
      await go('late')
      assert.deepEqual((await first).paused, [])
      assert.notEqual(ptys.status('late'), 'paused')
      assert.equal(g.freezes.length, 0)
    })
  ).then(() =>
    gated((g) =>
      starting(['later'], async (go) => {
        fresh()
        const first = stop.stopBoard(ctx, 'p', ['later'])
        await stop.resumeBoard(ctx, 'p')
        const second = stop.stopBoard(ctx, 'p', ['later'])
        await go('later')
        await settle()
        g.freezes[0]!('ok')
        await first
        assert.deepEqual((await second).paused, ['later'])
        assert.equal(ptys.status('later'), 'paused')
      })
    )
  ))

test('quitting ends a frozen process that its console no longer leads to', { skip: process.platform !== 'win32' }, async () => {
  const alive = (pid: number) => {
    try {
      return process.kill(pid, 0)
    } catch {
      return false
    }
  }
  const idle = 'setInterval(() => {}, 1000)'
  const deep = `const { spawn } = require('node:child_process'); const p = spawn(process.execPath, ['-e', '${idle}'], { stdio: 'ignore', detached: true, windowsHide: true }); console.log(JSON.stringify([process.pid, p.pid])); ${idle}`
  const top = `const p = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(deep)}], { stdio: ['ignore', 'inherit', 'ignore'], windowsHide: true }); ${idle}`
  const root = spawn(process.execPath, ['-e', top], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
  const [mid, orphan] = JSON.parse(await new Promise<string>((r) => root.stdout!.once('data', (d) => r(String(d))))) as [number, number]
  const own = new PtyManager(() => null as any, () => DEFAULT_SETTINGS)
  try {
    ;(own as any).sessions.set('q', { ...(ptys as any).sessions.get('a'), id: 'q', proc: { pid: root.pid }, tracker: new StatusTracker(Date.now(), false), turn: 0, frozen: undefined, doubt: undefined, tree: { root: root.pid, held: [] } })
    assert.equal(await own.pause('q'), 'ok')
    process.kill(mid)
    await settle()
    assert.ok(alive(orphan))
    await own.dispose()
    assert.ok(!alive(root.pid!) && !alive(orphan))
  } finally {
    for (const pid of [root.pid!, orphan]) if (alive(pid)) process.kill(pid)
  }
})
