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

/** a console over a process of ours; a pid nothing has is one that cannot be frozen */
const put = (id: string, pid: number) =>
  (ptys as any).sessions.set(id, { id, agentId: 'shell', proc: { pid }, screen: new TermScreen(80, 24), tracker: new StatusTracker(Date.now(), false), activity: null, activityAt: 0, outputAt: 0, turn: 0 })
const NOBODY = 0x3ffffffc
const said = (id: string) => sent.filter((a) => a[0] === 'pty:status' && a[1] === id).map((a) => a[2])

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

test('an id that is not running is a failure, not a success', async () => {
  await assert.rejects(ptys.pause('nobody'), /could not be paused/)
  assert.deepEqual(await ptys.pauseMany(['nobody']), ['nobody'])
})

test('of several paused at once, only the ones that could not be are reported; Resume resumes the rest', async () => {
  put('real', real.pid!)
  assert.deepEqual(await ptys.pauseMany(['real', 'gone']), ['gone'])
  assert.equal(ptys.status('real'), 'paused')
  assert.deepEqual(await ptys.pauseMany(['real']), [], 'paused already is not a failure')
  assert.deepEqual(await ptys.resumeMany(['real', 'gone']), [])
  assert.notEqual(ptys.status('real'), 'paused')
})

test('a slow pause that fails does not undo a pause asked for since', async () => {
  const outcomes: ((did: boolean) => void)[] = []
  const own = (ptys as any).freeze
  ;(ptys as any).freeze = (ss: unknown[]) => new Promise((r) => outcomes.push((did) => r(new Set(did ? ss : []))))
  try {
    const first = ptys.pauseMany(['real'])
    const thaw = ptys.resumeMany(['real'])
    const second = ptys.pauseMany(['real'])
    outcomes[2]!(true)
    outcomes[1]!(true)
    outcomes[0]!(false)
    assert.deepEqual(await second, [])
    await Promise.all([first, thaw])
    assert.equal(ptys.status('real'), 'paused')
  } finally {
    ;(ptys as any).freeze = own
  }
})

test('a resume that fails leaves the console paused, so that Resume can be pressed again', async () => {
  const own = (ptys as any).freeze
  ;(ptys as any).freeze = async () => new Set()
  try {
    await assert.rejects(ptys.resume('real'), /could not be resumed/)
    assert.equal(ptys.status('real'), 'paused')
  } finally {
    ;(ptys as any).freeze = own
  }
})
