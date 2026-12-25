// A console closed while it is still starting does not start. Looking at its folder can take seconds on a
// sleeping or network drive, and a close or a quit in that time used to find nothing to end: the console
// then ran without a tile, or after the app had gone.
import { test, after, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { endReaders } from '../support/pty-readers'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-cancel-'))
process.env.FLEETBOARD_HOME = path.join(dir, 'fb')
if (process.platform === 'win32') {
  // a shell here is cmd.exe: PowerShell is not in these folders, and no agent CLI is
  for (const k of Object.keys(process.env)) if (k.toUpperCase() === 'PATH') delete process.env[k]
  process.env.PATH = [path.join(process.env.SystemRoot!, 'System32'), process.env.SystemRoot].join(path.delimiter)
}
const { PtyManager } = await import('../../src/main/pty')
const { DEFAULT_SETTINGS } = await import('../../src/shared/types')

const managers: InstanceType<typeof PtyManager>[] = []
/** The app's consoles, and the ids of those whose process was started. */
function manager(customAgents: unknown[] = []) {
  const ptys = new PtyManager(() => null, () => ({ ...DEFAULT_SETTINGS, customAgents }) as never)
  const ran: string[] = []
  ptys.onSpawn((req) => ran.push(req.id))
  managers.push(ptys)
  return { ptys, ran }
}
const req = (id: string, more = {}) => ({ id, agentId: 'shell', cwd: dir, cols: 80, rows: 24, ...more })
/** Hold every look at a folder until it is let go. */
function slowDrive() {
  const looks: (() => void)[] = []
  const real = fs.promises.stat
  mock.method(fs.promises, 'stat', async (p: string) => (await new Promise<void>((go) => looks.push(go)), real(p)))
  return looks
}

afterEach(() => mock.restoreAll())
after(async () => {
  for (const p of managers) await p.dispose()
  endReaders()
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

test('closed while its folder is looked at, it does not start, and that is no error; its id is free at once', async () => {
  const { ptys, ran } = manager()
  const looks = slowDrive()
  const first = ptys.spawn(req('c'))
  await ptys.stop('c')
  assert.equal(ptys.isStarting('c'), false)
  // started again under the same id, before the first has heard that it was closed
  const second = ptys.spawn(req('c'))
  assert.notEqual(first, second)
  looks[0]!()
  assert.equal(await first, null)
  assert.deepEqual(ran, [])
  assert.equal(ptys.isStarting('c'), true, 'the end of the first is not the end of the second')
  looks[1]!()
  assert.equal((await second)?.id, 'c')
  assert.deepEqual(ran, ['c'])
})

test('nor is a folder that is gone an error once the console was closed', async () => {
  const { ptys } = manager()
  const looks = slowDrive()
  const start = ptys.spawn(req('c', { cwd: path.join(dir, 'gone') }))
  ptys.kill('c')
  looks[0]!()
  assert.equal(await start, null)
})

test('closed in the last wait, while its CLI is looked for, it does not start', async () => {
  let looked = 0
  // asked for its name as the lookup begins; a program every system has, which would run
  const cli = { id: 'fb-cli', name: 'fb-cli', custom: true, get bin() { return (looked++, ptys.kill('c')), process.platform === 'win32' ? 'cmd' : 'sh' } }
  const { ptys, ran } = manager([cli])
  assert.equal(await ptys.spawn(req('c', { agentId: 'fb-cli' })), null)
  assert.ok(looked, 'it was looked for')
  assert.deepEqual(ran, [])
})

test('the app quits while one is starting: it does not start afterwards', async () => {
  const { ptys, ran } = manager()
  const looks = slowDrive()
  const start = ptys.spawn(req('c'))
  await ptys.dispose()
  looks[0]!()
  assert.equal(await start, null)
  assert.deepEqual(ran, [])
  assert.equal(ptys.size, 0)
})
