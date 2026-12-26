// What a board save costs, and what the history keeps. A save happens on every pause in typing, in
// the process that also carries every console's output; the history is the only way back from a bad
// change, so it must reach further back than the last couple of hours.
import { test, before, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ipcMain } from '../support/electron-stub'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-housekeeping-'))
process.env.FLEETBOARD_HOME = home
let store: typeof import('../../src/main/store')
const { SCHEMA_VERSION } = await import('../../src/shared/types')

const board = (id: string, name: string) => ({
  schema: 1,
  id,
  name,
  path: `/tmp/${name}`,
  activeWorkspaceId: 'ws1',
  lastOpened: 1,
  extras: {},
  workspaces: [{ id: 'ws1', name: 'W', nodes: [], groups: [], wires: [], ink: [], camera: { x: 0, y: 0, zoom: 1 }, extras: {} }]
})

before(async () => {
  // as an older Fleetboard could leave it
  fs.writeFileSync(path.join(home, 'app.json'), JSON.stringify({ schema: SCHEMA_VERSION, settings: { defaultAgent: 'shell', confirmKill: false }, projects: [], global: {} }))
  store = await import('../../src/main/store')
})

test('a default agent that is a shell, or is gone and so starts one, is Claude Code: a shell would run the goals it is given', async () => {
  const { defaultAgent, confirmKill } = store.getSettings()
  assert.deepEqual([defaultAgent, confirmKill], ['claude', false], 'and the other settings are as they were')

  store.register({ ipc: ipcMain as any, win: () => null, ptys: null as any, settings: store.getSettings, emit: () => {} } as any)
  const set = async (patch: object) => (await ipcMain.invoke('store:setSettings', patch)).defaultAgent
  assert.equal(await set({ defaultAgent: 'codex' }), 'codex')
  assert.equal(await set({ customAgents: [{ id: 'mine', name: 'Mine', vendor: 'me', bin: 'mine', color: '#fff' }], defaultAgent: 'mine' }), 'mine')
  assert.equal(await set({ customAgents: [] }), 'claude', 'removed in the settings')
})

test('history keeps the newest snapshots and one a day for two weeks besides', () => {
  const hist = path.join(home, 'history')
  const DAY = 86_400_000
  const noon = new Date()
  noon.setHours(12, 0, 0, 0)
  const names: string[] = []
  // twenty days of history, three snapshots a day
  for (let d = 0; d < 20; d++) for (const h of [0, 1, 2]) names.push(`hk-${noon.getTime() - d * DAY - h * 3_600_000}.json`)
  for (const n of names) fs.writeFileSync(path.join(hist, n), '{}')
  store.prune('hk', 5)
  const left = fs.readdirSync(hist).filter((f) => f.startsWith('hk-'))
  const days = new Set(left.map((f) => new Date(Number(f.slice(3, -5))).toDateString()))
  assert.equal(days.size, 14, 'one for each of the last fourteen days')
  for (const n of names.slice(0, 5)) assert.ok(left.includes(n), `${n}: the newest five are all there`)
  assert.equal(left.length, 5 + 14 - 2, 'the newest five already cover today and yesterday')
})

test('a board written by a newer Fleetboard behind this one’s back is still never written over', () => {
  // the schema on disk is remembered between saves; a file that changed must be read again
  store.saveProject(board('hk2', 'mine') as never)
  store.saveProject(board('hk2', 'mine again') as never)
  const file = path.join(home, 'projects', 'hk2.json')
  fs.writeFileSync(file, JSON.stringify({ ...board('hk2', 'from the future'), schema: SCHEMA_VERSION + 1, extra: 'longer than before' }))
  assert.throws(() => store.saveProject(board('hk2', 'mine') as never), /newer version/)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).name, 'from the future')
})

test('saving an unchanged board leaves app.json alone', () => {
  store.saveProject(board('hk3', 'same') as never)
  const appFile = path.join(home, 'app.json')
  const before = fs.statSync(appFile).mtimeMs
  const t = Date.now() + 50
  while (Date.now() < t) {
    /* let the clock move, so a rewrite would show */
  }
  store.saveProject(board('hk3', 'same') as never)
  assert.equal(fs.statSync(appFile).mtimeMs, before, 'the recent-projects entry did not change, so nothing was rewritten')
  store.saveProject(board('hk3', 'renamed') as never)
  assert.notEqual(fs.statSync(appFile).mtimeMs, before, 'and a change still is')
})

test('leftovers of old crashes are cleared, recent ones kept for rescue', () => {
  const projects = path.join(home, 'projects')
  const old = path.join(projects, 'x.json.123.tmp')
  const fresh = path.join(projects, 'y.json.456.tmp')
  const oldCorrupt = path.join(projects, 'z.corrupt-1.json')
  for (const f of [old, fresh, oldCorrupt]) fs.writeFileSync(f, 'x')
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000)
  fs.utimesSync(old, ago(2), ago(2))
  fs.utimesSync(oldCorrupt, ago(40), ago(40))
  store.sweepLeftovers()
  assert.equal(fs.existsSync(old), false)
  assert.equal(fs.existsSync(oldCorrupt), false)
  assert.equal(fs.existsSync(fresh), true, 'a write may still be in flight')
})

/** How often the board file itself is read while `fn` runs. */
function readsOf(t: TestContext, file: string, fn: () => void): number {
  const read = t.mock.method(fs, 'readFileSync')
  try {
    fn()
    return read.mock.calls.filter((c) => c.arguments[0] === file).length
  } finally {
    read.mock.restore()
  }
}

test('a save does not read back the board the save before it wrote', (t) => {
  const file = path.join(home, 'projects', 'hk4.json')
  store.saveProject(board('hk4', 'one') as never)
  const reads = readsOf(t, file, () => {
    store.saveProject(board('hk4', 'number two') as never)
    store.saveProject(board('hk4', 'three') as never)
  })
  assert.equal(reads, 0)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).name, 'three')
})

test('a newer board that lands the moment ours is in place is not taken for ours', (t) => {
  const file = path.join(home, 'projects', 'hk5.json')
  const newer = JSON.stringify({ ...board('hk5', 'from the future'), schema: SCHEMA_VERSION + 1 })
  const rename = fs.renameSync
  const m = t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    rename(from, to)
    if (to === file) fs.writeFileSync(file, newer)
  })
  store.saveProject(board('hk5', 'mine') as never)
  m.mock.restore()
  assert.throws(() => store.saveProject(board('hk5', 'mine again') as never), /newer version/)
  assert.equal(fs.readFileSync(file, 'utf8'), newer, 'untouched')
})

test('a save that fails keeps the board that was there, and what is remembered about it', (t) => {
  const file = path.join(home, 'projects', 'hk6.json')
  store.saveProject(board('hk6', 'good') as never)
  const before = fs.readFileSync(file, 'utf8')
  const rename = fs.renameSync
  const m = t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    if (to === file) throw Object.assign(new Error('no space left'), { code: 'ENOSPC' })
    rename(from, to)
  })
  assert.throws(() => store.saveProject(board('hk6', 'never lands') as never), /no space left/)
  m.mock.restore()
  assert.equal(fs.readFileSync(file, 'utf8'), before)
  assert.deepEqual(fs.readdirSync(path.join(home, 'projects')).filter((f) => f.startsWith('hk6') && f.endsWith('.tmp')), [])
  assert.equal(readsOf(t, file, () => store.saveProject(board('hk6', 'lands') as never)), 0, 'the entry for the good file still holds')
  fs.writeFileSync(file, JSON.stringify({ ...board('hk6', 'from the future'), schema: SCHEMA_VERSION + 1 }))
  assert.throws(() => store.saveProject(board('hk6', 'mine') as never), /newer version/)
})

test('an indented board from an earlier version opens and is saved on one line, with the same content', () => {
  const file = path.join(home, 'projects', 'hk7.json')
  fs.writeFileSync(file, JSON.stringify(board('hk7', 'indented'), null, 2))
  const opened = store.loadProject('hk7')!
  store.saveProject(opened)
  const text = fs.readFileSync(file, 'utf8')
  assert.doesNotMatch(text, /\n/)
  assert.deepEqual(JSON.parse(text), board('hk7', 'indented'))
  assert.deepEqual(store.loadProject('hk7'), board('hk7', 'indented'))
})

test('a damaged board comes back from its snapshot, on one line or indented', () => {
  const hist = path.join(home, 'history')
  for (const [id, indent] of [['hk8', undefined], ['hk9', 2]] as const) {
    fs.writeFileSync(path.join(hist, `${id}-1000.json`), JSON.stringify(board(id, 'kept'), null, indent))
    fs.writeFileSync(path.join(home, 'projects', `${id}.json`), '{"id": "cut o')
    assert.deepEqual(store.loadProject(id), board(id, 'kept'))
  }
  // and the snapshot a save takes is one a load can use
  store.saveProject(board('hka', 'snapped') as never)
  fs.writeFileSync(path.join(home, 'projects', 'hka.json'), '')
  assert.equal(store.loadProject('hka')?.name, 'snapped')
})

const newerThanMine = (id: string) => JSON.stringify({ ...board(id, 'mine'), schema: SCHEMA_VERSION + 1 })
const failing = (code: string) => () => {
  throw Object.assign(new Error(`${code}: held by a scanner`), { code })
}

for (const [call, code] of [['readFileSync', 'EBUSY'], ['statSync', 'EPERM']] as const)
  test(`a board file that cannot be looked at (${call}, ${code}) is not written over, and saves again once it can be`, (t) => {
    const id = `locked-${call}`
    const file = path.join(home, 'projects', `${id}.json`)
    fs.writeFileSync(file, newerThanMine(id))
    const real = fs[call] as (...a: unknown[]) => unknown
    const m = t.mock.method(fs, call, ((...a: unknown[]) => (a[0] === file ? failing(code)() : real(...a))) as never)
    assert.throws(() => store.saveProject(board(id, 'mine') as never), new RegExp(`could not be read \\(${code}\\)`))
    assert.throws(() => store.loadProject(id), new RegExp(`could not be read \\(${code}\\)`))
    m.mock.restore()
    assert.equal(fs.readFileSync(file, 'utf8'), newerThanMine(id), 'untouched')
    assert.throws(() => store.saveProject(board(id, 'mine') as never), /newer version/, 'readable again: it is seen for what it is')

    // the same, for a file that turns out to be ours
    fs.writeFileSync(file, JSON.stringify(board(id, 'earlier')))
    const again = t.mock.method(fs, call, ((...a: unknown[]) => (a[0] === file ? failing(code)() : real(...a))) as never)
    assert.throws(() => store.saveProject(board(id, 'mine') as never), /could not be read/)
    again.mock.restore()
    store.saveProject(board(id, 'mine') as never)
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).name, 'mine')
  })

// The remembered file is known by its size, its time and its number. Each test below changes one of
// the three and no other, so dropping any of them from the comparison fails one.
/** Times as a file system with coarse ones gives them: every file the same. */
const coarseTimes = (t: TestContext) => {
  for (const call of ['statSync', 'fstatSync'] as const) {
    const real = fs[call] as (...a: unknown[]) => fs.Stats
    t.mock.method(fs, call, ((...a: unknown[]) => {
      const st = real(...a)
      if (st) st.mtimeMs = 1000
      return st
    }) as never)
  }
}

test('a newer board of the same size, written into the same file, is noticed by its time', () => {
  const file = path.join(home, 'projects', 'only-time.json')
  store.saveProject(board('only-time', 'mine') as never)
  const mine = fs.statSync(file)
  fs.writeFileSync(file, newerThanMine('only-time'))
  fs.utimesSync(file, new Date(), new Date(mine.mtimeMs + 5000))
  assert.deepEqual([fs.statSync(file).size, fs.statSync(file).ino], [mine.size, mine.ino], 'only the time differs')
  assert.throws(() => store.saveProject(board('only-time', 'mine') as never), /newer version/)
})

test('a newer board of the same size and time, in a file of its own, is noticed by its number', (t) => {
  const file = path.join(home, 'projects', 'only-ino.json')
  coarseTimes(t)
  store.saveProject(board('only-ino', 'mine') as never)
  const mine = fs.statSync(file)
  fs.writeFileSync(`${file}.other`, newerThanMine('only-ino'))
  fs.renameSync(`${file}.other`, file)
  const theirs = fs.statSync(file)
  assert.deepEqual([theirs.size, theirs.mtimeMs], [mine.size, mine.mtimeMs])
  assert.notEqual(theirs.ino, mine.ino)
  assert.throws(() => store.saveProject(board('only-ino', 'mine') as never), /newer version/)
})

test('a newer board written into the same file at the same time is noticed by its size', (t) => {
  const file = path.join(home, 'projects', 'only-size.json')
  coarseTimes(t)
  store.saveProject(board('only-size', 'mine') as never)
  const mine = fs.statSync(file)
  fs.writeFileSync(file, JSON.stringify({ ...board('only-size', 'mine, and longer'), schema: SCHEMA_VERSION + 1 }))
  assert.deepEqual([fs.statSync(file).ino, fs.statSync(file).mtimeMs], [mine.ino, mine.mtimeMs])
  assert.throws(() => store.saveProject(board('only-size', 'mine') as never), /newer version/)
})

test('a save whose size and time cannot be asked for is still a save; the next one reads the file', (t) => {
  const file = path.join(home, 'projects', 'nostat.json')
  const m = t.mock.method(fs, 'fstatSync', failing('EIO') as never)
  store.saveProject(board('nostat', 'kept') as never)
  m.mock.restore()
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).name, 'kept')
  assert.equal(readsOf(t, file, () => store.saveProject(board('nostat', 'and again') as never)), 1)
})
