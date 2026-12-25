// What a board save costs, and what the history keeps. A save happens on every pause in typing, in
// the process that also carries every console's output; the history is the only way back from a bad
// change, so it must reach further back than the last couple of hours.
import { test, before, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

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
  store = await import('../../src/main/store')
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
