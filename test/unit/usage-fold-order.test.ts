// Folding the usage cache when time does not behave: copies of a message with different times, a clock
// that ran ahead, a user who moved. The figures are the ones the logs give. Each start() is a start of
// the app on the same home, so what one saved is what the next one loads.
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-usage-order-'))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.FLEETBOARD_HOME = path.join(home, 'fb')
process.env.TZ = 'America/Chicago'
delete process.env.CLAUDE_CONFIG_DIR
delete process.env.CODEX_HOME

const DAY = 24 * 3600_000
const cacheFile = path.join(home, 'fb', 'usage-cache.json')
const projects = path.join(home, '.claude', 'projects')
const readCache = () => JSON.parse(fs.readFileSync(cacheFile, 'utf8'))

const realNow = Date.now
const now = realNow()
let ahead = 0
Date.now = () => realNow() + ahead

beforeEach(() => {
  ahead = 0
  process.env.TZ = 'America/Chicago'
  fs.rmSync(projects, { recursive: true, force: true })
  fs.rmSync(cacheFile, { force: true })
})

const line = (id: string, t: number, input: number, session = 's1') =>
  JSON.stringify({ type: 'assistant', timestamp: new Date(t).toISOString(), sessionId: session, requestId: `r${id}`, message: { id, model: 'm', usage: { input_tokens: input, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }) + '\n'
function put(name: string, text: string) {
  const file = path.join(projects, '-p', name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  return file
}

let starts = 0
const start = async () => {
  const mod: typeof import('../../src/main/usage') = await import(`../../src/main/usage.ts?order=${++starts}`)
  const on: Record<string, (e: unknown, ...a: any[]) => any> = {}
  mod.register({ ipc: { handle: (name: string, f: any) => (on[name] = f) }, emit: () => {} } as any)
  return {
    claude: async (force = false) => (await on['usage:tokens']!(null, { force })).agents.claude,
    limits: () => on['usage:limits']!(null, 'claude'),
    spent: async () => (await on['usage:spentIn']!(null, ['/p']))['/p'].total
  }
}

test('of two copies with different times the first log’s counts, however old the other is', async () => {
  // the logs are found one after the other, so which is first does not depend on how a folder is listed
  const recent = put('a.jsonl', line('x', now - DAY, 1000))
  await (await start()).claude()
  const old = put('b.jsonl', line('x', now - 40 * DAY, 1000, 's2'))
  for (let i = 0; i < 2; i++) {
    const app = await start()
    const c = await app.claude()
    assert.equal(c.last30.total, 1000)
    assert.equal(c.lifetime.total, 1000)
    assert.equal(c.firstSeen, now - DAY)
    assert.equal((await app.limits()).week.tokens, 1000)
    assert.equal(await app.spent(), 1000)
  }
  // both old: still the first one's day
  ahead = 60 * DAY
  put('c.jsonl', line('y', now + 60 * DAY, 1, 's3')) // something new, so the cache is saved
  for (let i = 0; i < 2; i++) {
    const c = await (await start()).claude()
    assert.equal(c.firstSeen, now - DAY)
    assert.equal(c.lifetime.total, 1001)
  }
  const { files } = readCache()
  assert.equal(files[recent].events.length, 0)
  assert.equal(files[old].events.length, 1)
})

test('a clock that ran ahead for a while leaves nothing behind', async () => {
  const text = line('o', now - 50 * DAY, 7) + line('w', now - 3 * DAY, 1000) + line('n', now - 60_000, 22)
  put('a.jsonl', text)
  put('b.jsonl', text) // copies are kept short; those were kept short too early as well
  ahead = 60 * DAY
  const app = await start()
  assert.equal((await app.claude()).last30.total, 0)
  ahead = 0
  // the app that saw both clocks writes what it read again now, not once the wrong time comes round
  await app.claude()
  for (const f of Object.values<any>(readCache().files)) assert.deepEqual(f.events.map((e: any[]) => e[7]).slice(-2), ['w:rw', 'n:rn'])
  // that app, and one started since
  for (const running of [app, await start(), await start()]) {
    const c = await running.claude()
    assert.equal(c.last30.total, 1022)
    assert.equal(c.lifetime.total, 1029)
    const lim = await running.limits()
    assert.deepEqual([lim.session.active, lim.session.tokens, lim.week.tokens], [true, 22, 1022])
  }
  for (const f of Object.values<any>(readCache().files)) assert.deepEqual(f.events.map((e: any[]) => e[7]).slice(-2), ['w:rw', 'n:rn'])
})

test('a cache folded in another time zone is rebuilt: a day is the user’s day, wherever they are now', async () => {
  // 23:00 in Chicago, 05:00 or 06:00 the next day in Berlin
  const t = new Date(now - 60 * DAY).setHours(23, 0, 0, 0)
  put('a.jsonl', line('x', t, 1000))
  const there = await (await start()).claude()
  const saved = readCache()
  assert.equal(saved.zone, 'America/Chicago')
  assert.deepEqual(await (await start()).claude(), there, 'the same zone: the cache is used')
  process.env.TZ = 'Europe/Berlin'
  const here = await (await start()).claude()
  assert.notEqual(here.peakDay.date, there.peakDay.date)
  assert.equal(here.peakDay.date, new Date(t).toLocaleDateString('sv'))
  assert.equal(here.heatmap.find((d: any) => d.total).date, here.peakDay.date)
  assert.equal(here.lifetime.total, 1000)
  assert.equal(readCache().zone, 'Europe/Berlin')
})

test('nothing is folded or saved while the clock shows another zone than the one the app started in', async () => {
  const t = new Date(now - 30 * DAY).setHours(23, 0, 0, 0)
  put('a.jsonl', line('x', t, 1000))
  const app = await start()
  await app.claude()
  // ten days on, in Berlin: the message is old enough to fold, and its day there is the next one
  process.env.TZ = 'Europe/Berlin'
  ahead = 10 * DAY
  put('b.jsonl', line('y', now + 9 * DAY, 1))
  assert.equal((await app.claude()).lifetime.total, 1001)
  // back home, and started again
  process.env.TZ = 'America/Chicago'
  const c = await (await start()).claude()
  assert.equal(c.lifetime.total, 1001)
  assert.equal(c.peakDay.date, new Date(t).toLocaleDateString('sv'))
  // the app that travelled saves again too
  ahead = 11 * DAY
  const later = put('c.jsonl', line('z', now + 10 * DAY, 1))
  await app.claude()
  const { zone, files } = readCache()
  assert.equal(zone, 'America/Chicago')
  assert.ok(files[later])
})
