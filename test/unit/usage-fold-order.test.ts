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

const { look, newLimit } = await import('../../src/shared/limit')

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
  // but for its scan a moment later: the apps of earlier tests are still there, and one whose clock was turned
  // would save its own cache over that of the test that runs by then
  const later = globalThis.setTimeout
  globalThis.setTimeout = (() => {}) as never
  mod.register({ ipc: { handle: (name: string, f: any) => (on[name] = f) }, emit: () => {} } as any)
  globalThis.setTimeout = later
  return {
    claude: async (force = false) => (await on['usage:tokens']!(null, { force })).agents.claude,
    limits: () => on['usage:limits']!(null, 'claude'),
    used: (...ids: string[]) => on['usage:sessions']!(null, ids),
    spent: async () => (await on['usage:spentIn']!(null, ['/p']))['/p'].total,
    spentWithin: async (since: number, until: number) => (await mod.spentIn(['/p'], { since, until }))['/p']?.total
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

test('what a team spent in its time counts a resumed conversation once, before and after its old messages are folded', async () => {
  const old = line('m1', now - 40 * DAY, 1000) + line('m2', now - 39 * DAY, 300)
  put('a.jsonl', old)
  put('b.jsonl', old + line('m3', now - 20 * DAY, 20))
  const same = async () => {
    const app = await start()
    const within = (from: number, to: number) => app.spentWithin(now - from * DAY, now - to * DAY)
    assert.deepEqual([await within(41, 38), await within(41, 0), await within(38, 19), await within(10, 0)], [1300, 1320, 20, 0])
  }
  ahead = -10 * DAY
  await same()
  assert.equal(foldedMessages(), 0)
  ahead = 0
  put('new.jsonl', line('n', now - 50 * DAY, 7, 's3')) // something new, so the cache is saved
  for (let i = 0; i < 2; i++) {
    await same()
    assert.equal(foldedMessages(), 3)
  }
})

// ---- a conversation's total, which its token limit is measured by ----

const foldedMessages = () => Object.values<any>(readCache().files).reduce((n, f) => n + (f.ids?.length ?? 0), 0)

test('a conversation’s total is the same before and after its old messages are folded, subagents included', async () => {
  put('s1.jsonl', line('m1', now - 40 * DAY, 1000) + line('m2', now - DAY, 20))
  put(path.join('s1', 'subagents', 'agent-a.jsonl'), line('m3', now - 40 * DAY, 300))
  put('s2.jsonl', line('m4', now - 40 * DAY, 5, 's2'))
  ahead = -10 * DAY
  assert.deepEqual(await (await start()).used('s1', 's2', 'nobody'), { s1: 1320, s2: 5 })
  assert.equal(foldedMessages(), 0)
  ahead = 0
  put('new.jsonl', line('n', now, 1, 's3')) // something new, so the cache is saved
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await (await start()).used('s1', 's2', 'nobody'), { s1: 1320, s2: 5 })
    assert.equal(foldedMessages(), 3)
  }
})

test('and so is that of one resumed into a log that repeats the old messages', async () => {
  const old = line('m1', now - 40 * DAY, 1000) + line('m2', now - 39 * DAY, 300)
  put('a.jsonl', old)
  ahead = -10 * DAY
  await (await start()).claude()
  put('b.jsonl', old + line('m3', now - DAY, 20))
  assert.deepEqual(await (await start()).used('s1'), { s1: 1320 })
  assert.equal(foldedMessages(), 0)
  ahead = 0
  // each start folds what it can; the third has a copy appearing after the messages were folded
  for (const name of ['n1.jsonl', 'n2.jsonl', 'c.jsonl']) {
    put(name, name === 'c.jsonl' ? old : line(name, now, 1, 's3'))
    assert.deepEqual(await (await start()).used('s1'), { s1: 1320 })
    assert.equal(foldedMessages(), 2)
  }
  // the log that counted them is gone: the copies do
  fs.rmSync(path.join(projects, '-p', 'a.jsonl'))
  assert.deepEqual(await (await start()).used('s1'), { s1: 1320 })
})

test('a token limit is reached at the same message whether or not old ones were folded meanwhile', async () => {
  const log = put('s1.jsonl', line('m1', now - 40 * DAY, 5000))
  let limit = newLimit(1000)
  const next = async (id: string, days: number, tokens: number) => {
    ahead = days * DAY
    if (tokens) fs.appendFileSync(log, line(id, now + ahead, tokens))
    limit = look(limit, 's1', (await (await start()).used('s1')).s1)
    return [limit.used, !!limit.hit]
  }
  assert.deepEqual(await next('', -10, 0), [0, false], 'what came before the limit is not counted')
  assert.deepEqual(await next('m2', -9, 400), [400, false])
  assert.equal(foldedMessages(), 0)
  assert.deepEqual(await next('m3', 0, 500), [900, false], 'not early')
  assert.equal(foldedMessages(), 1)
  assert.deepEqual(await next('m4', 1, 100), [1000, true], 'nor late')
})

// ---- which of two copies counts, when the cache is thrown away and rebuilt ----

/** a conversation, then its fork: a log of its own that repeats the history and is listed before it */
async function forked() {
  const history = (session: string) => line('h1', now - 60 * 60_000, 4_000_000, session) + line('h2', now - 40 * 60_000, 1_000_000, session)
  const original = put('z-original.jsonl', history('original'))
  await (await start()).claude()
  const fork = put('a-fork.jsonl', history('fork') + line('f1', now - 20 * 60_000, 200_000, 'fork'))
  await (await start()).claude()
  assert.deepEqual(Object.keys(readCache().files), [original, fork])
  return { original, fork }
}
async function historyIsTheOriginals(app: Awaited<ReturnType<typeof start>>, force = false) {
  const c = await app.claude(force)
  assert.deepEqual(await app.used('original', 'fork'), { original: 5_000_000, fork: 200_000 })
  assert.deepEqual([c.lifetime.total, c.sessions, c.files], [5_200_000, 2, 2])
  assert.equal(c.longestSession.ms, 20 * 60_000)
}

test('a fork does not take over its original’s history when the time zone changes', async () => {
  const { original, fork } = await forked()
  process.env.TZ = 'Europe/Berlin'
  await historyIsTheOriginals(await start())
  assert.deepEqual([readCache().zone, Object.keys(readCache().files)], ['Europe/Berlin', [original, fork]])
  await historyIsTheOriginals(await start())
  // nor when everything is read afresh: at any time, or as the first thing after another change
  await historyIsTheOriginals(await start(), true)
  process.env.TZ = 'America/Chicago'
  await historyIsTheOriginals(await start(), true)
})

test('nor at the first start after an update, which takes only the order from the old file', async () => {
  const { original, fork } = await forked()
  const wrong = { agent: 'gemini', mtime: 1, size: 1, models: ['x'], sessions: ['fork'], events: [[now, 0, 9e9, 0, 0, 0, 0, 'x:x']], used: { fork: 9e9 } }
  fs.writeFileSync(cacheFile, JSON.stringify({ v: 4, files: { [original]: wrong, [path.join(projects, '-p', 'gone.jsonl')]: wrong, [fork]: wrong } }))
  await historyIsTheOriginals(await start())
  assert.deepEqual(Object.keys(readCache().files), [original, fork])
})

test('a log found while the cache is rebuilt comes after those it knew, also when some of them are gone', async () => {
  const { original, fork } = await forked()
  const gone = (n: number) => path.join(projects, '-p', `gone${n}.jsonl`)
  fs.writeFileSync(cacheFile, JSON.stringify({ v: 4, files: { [gone(1)]: {}, [gone(2)]: {}, [original]: {}, [fork]: {} } }))
  // a fork of the fork, listed before both
  const second = put('a-a-second.jsonl', fs.readFileSync(fork, 'utf8').replaceAll('"fork"', '"second"') + line('s1', now - 60_000, 7, 'second'))
  assert.deepEqual(await (await start()).used('original', 'fork', 'second'), { original: 5_000_000, fork: 200_000, second: 7 })
  assert.deepEqual(Object.keys(readCache().files), [original, fork, second])
})

test('nor when the original cannot be read at first', async () => {
  const { original } = await forked()
  process.env.TZ = 'Europe/Berlin'
  const { stat } = fs.promises
  const app = await start()
  try {
    fs.promises.stat = (async (f: any, ...a: any[]) => {
      if (f === original) throw new Error('in use')
      return (stat as any)(f, ...a)
    }) as typeof stat
    assert.equal((await app.claude()).files, 1)
  } finally {
    fs.promises.stat = stat
  }
  ahead = 60_000
  await historyIsTheOriginals(app)
})

test('nor when the folder with both cannot be listed for a moment, as on a drive that was away', async () => {
  const { original, fork } = await forked()
  const app = await start()
  await historyIsTheOriginals(app)
  const { readdir } = fs.promises
  ahead = 60_000
  try {
    fs.promises.readdir = (async () => Promise.reject(new Error('away'))) as never
    assert.equal((await app.claude()).files, 0)
  } finally {
    fs.promises.readdir = readdir
  }
  ahead = 120_000
  await historyIsTheOriginals(app)
  assert.deepEqual(Object.keys(readCache().files), [original, fork])
})

test('an old cache file of any shape is survived, and nothing in it is shown', async () => {
  const { original, fork } = await forked()
  const shapes = [null, 7, 'text', [], {}, { files: null }, { files: 7 }, { files: 'text' }, { files: [null, 7, { events: 7 }] }, { v: 4, files: { [fork]: null, [original]: 7, gone: 'text', 5: { events: null } } }]
  for (const text of ['', '{"v":4,"files":{', ...shapes.map((s) => JSON.stringify(s))]) {
    fs.writeFileSync(cacheFile, text)
    const c = await (await start()).claude()
    assert.deepEqual([c.lifetime.total, c.files], [5_200_000, 2], text)
    assert.deepEqual(Object.keys(readCache().files).toSorted(), [fork, original])
  }
})
