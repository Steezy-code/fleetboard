// Every figure the usage drawer shows, with the old events folded into daily totals and with them read
// afresh from the logs: the same numbers. Each instance of the module below is a start of the app on
// the same home, so what one saved is what the next one loads.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-usage-fold-'))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.FLEETBOARD_HOME = path.join(home, 'fb')
delete process.env.CLAUDE_CONFIG_DIR
delete process.env.CODEX_HOME

const MIN = 60_000
const cacheFile = path.join(home, 'fb', 'usage-cache.json')
const claudeLog = (folder: string, name: string) => path.join(home, '.claude', 'projects', folder, name)
const readCache = () => JSON.parse(fs.readFileSync(cacheFile, 'utf8'))

/** local time `h:m`, `days` calendar days ago */
const at = (days: number, h: number, m = 0) => {
  const d = new Date()
  d.setHours(h, m, 0, 0)
  d.setDate(d.getDate() - days)
  return d.getTime()
}
const day = (days: number) => {
  const d = new Date(at(days, 12))
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const line = (id: string, t: number, input: number, model = 'old-model', session = 's1') =>
  JSON.stringify({ type: 'assistant', timestamp: new Date(t).toISOString(), sessionId: session, requestId: `r${id}`, message: { id, model, usage: { input_tokens: input, output_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 3 } } }) + '\n'
function put(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

const start = async (n: number) => {
  const mod: typeof import('../../src/main/usage') = await import(`../../src/main/usage.ts?start=${n}`)
  const on: Record<string, (e: unknown, ...a: any[]) => any> = {}
  mod.register({ ipc: { handle: (name: string, f: any) => (on[name] = f) }, emit: () => {} } as any)
  return {
    tokens: (force = false) => on['usage:tokens']!(null, { force }),
    limits: () => on['usage:limits']!(null),
    spent: (cwd: string) => on['usage:spentIn']!(null, [cwd])
  }
}
/** a report without the time it was made */
const figures = (r: any) => ({ ...r, generatedAt: 0 })

// session s1, split over two logs: 09:00-09:40 with a 20-minute step, a long pause, then 11:00-11:10
const a = claudeLog('-old', 'a.jsonl')
const b = claudeLog('-old', 'b.jsonl')
const first = line('m1', at(60, 9), 100) + line('m2', at(60, 9, 20), 200)
// a resumed session's log repeats the history before it goes on
const second = first + line('m3', at(60, 9, 40), 300) + line('m4', at(60, 11), 400) + line('m5', at(60, 11, 10), 500)
// the days after it, on both sides of a midnight, then a recent session
const nights = claudeLog('-old', 'nights.jsonl')
const late = line('n1', at(59, 23, 59), 1000, 'old-model', 's2') + line('n2', at(58, 0), 5000, 'old-model', 's2')
const recent = claudeLog('-new', 'c.jsonl')
const now = Date.now()
const fresh = line('w1', now - 20 * MIN, 10, 'new-model', 's3') + line('w2', now - 10 * MIN, 20, 'new-model', 's3')

put(a, first)
put(b, second)
put(nights, late)
put(recent, fresh)
put(path.join(home, '.codex', 'sessions', 'old.jsonl'), JSON.stringify({ type: 'event_msg', timestamp: new Date(at(70, 12)).toISOString(), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 50, cached_input_tokens: 20, output_tokens: 5 } } } }) + '\n')
put(path.join(home, '.gemini', 'tmp', 'x', 'chats', 'old.jsonl'), JSON.stringify({ id: 'g1', timestamp: new Date(at(80, 12)).toISOString(), model: 'gem', tokens: { input: 7, output: 8, cached: 1 } }) + '\n')

const EXTRA = 6 // output + cache writes + cache reads of each line
const oldTotal = 100 + 200 + 300 + 400 + 500 + 5 * EXTRA
const allOld = oldTotal + 1000 + 5000 + 2 * EXTRA
const newTotal = 10 + 20 + 2 * EXTRA

test('a v4 cache is discarded and rebuilt', async () => {
  // wrong numbers under the file's own time and size: a cache that was believed would show them
  const st = fs.statSync(recent)
  put(cacheFile, JSON.stringify({ v: 4, files: { [recent]: { agent: 'claude', mtime: st.mtimeMs, size: st.size, models: ['x'], sessions: ['x'], events: [[now, 0, 9e9, 0, 0, 0, 0, 'x:x']] } } }))
  const r = await (await start(1)).tokens()
  assert.equal(r.agents.claude.lifetime.total, allOld + newTotal)
  const saved = readCache()
  assert.equal(saved.v, 6)
  assert.equal(Object.keys(saved.files).length, 6)
})

test('the saved cache holds old messages as daily totals, and recent ones as they were', () => {
  const { files } = readCache()
  assert.deepEqual(files[a].events, [])
  assert.deepEqual(files[nights].events, [])
  assert.equal(files[recent].events.length, 2)
  assert.equal(files[recent].daily, undefined)
  // what a.jsonl already folded stays an event in the log that repeats it
  // under the short id it is folded by
  assert.deepEqual(files[b].events.map((e: any[]) => e[7]), files[a].ids.map((id: string) => `#${id}`))
})

// loaded from the folded file, against everything read afresh (a second save is minutes away)
const folded = async () => (await start(2)).tokens()

test('all-time and 30-day totals', async () => {
  const c = (await folded()).agents.claude
  assert.deepEqual(c.lifetime, { input: 1500 + 6000 + 30, output: 9, cacheCreate: 18, cacheRead: 27, total: allOld + newTotal })
  assert.equal(c.last30.total, newTotal)
})

test('totals per model, and the favorite one', async () => {
  const c = (await folded()).agents.claude
  assert.deepEqual(c.byModel.map((m: any) => [m.model, m.lifetime.total, m.last30.total]), [['old-model', allOld, 0], ['new-model', newTotal, newTotal]])
  assert.equal(c.favoriteModel, 'new-model')
})

test('sessions, and the longest one across the logs it was split over', async () => {
  const c = (await folded()).agents.claude
  assert.equal(c.sessions, 3)
  assert.deepEqual(c.longestSession, { ms: 50 * MIN, date: day(60) })
})

test('days: active, busiest, streaks, the heatmap and the 90-day list', async () => {
  const r = await folded()
  const c = r.agents.claude
  const heat = new Map(c.heatmap.map((d: any) => [d.date, d.total]))
  assert.deepEqual([heat.get(day(60)), heat.get(day(59)), heat.get(day(58))], [oldTotal, 1000 + EXTRA, 5000 + EXTRA])
  assert.deepEqual(c.peakDay, { date: day(58), total: 5000 + EXTRA })
  assert.equal(c.longestStreak, 3)
  assert.equal(c.activeDays, 3 + new Set([now - 20 * MIN, now - 10 * MIN].map((t) => new Date(t).toDateString())).size)
  const listed = r.days.find((d: any) => d.date === day(60))
  assert.deepEqual(listed.claude, { input: 1500, output: 5, cacheCreate: 10, cacheRead: 15, total: oldTotal })
  assert.equal(r.days.find((d: any) => d.date === day(70)).codex.total, 55)
  assert.equal(r.days.find((d: any) => d.date === day(80)).gemini.total, 15)
})

test('first and last use, also of an agent not used for a while', async () => {
  const app = await start(3)
  const r = await app.tokens()
  assert.deepEqual([r.agents.claude.firstSeen, r.agents.claude.lastSeen], [at(60, 9), now - 10 * MIN])
  assert.deepEqual([r.agents.codex.firstSeen, r.agents.codex.lastSeen], [at(70, 12), at(70, 12)])
  const [claude, codex, gemini] = await app.limits()
  assert.deepEqual([claude.lastActivity, codex.lastActivity, gemini.lastActivity], [now - 10 * MIN, at(70, 12), at(80, 12)])
})

test("what was spent in a folder counts its folded messages, each once", async () => {
  const app = await start(4)
  assert.equal((await app.spent('/old'))['/old'].total, allOld)
  assert.equal((await app.spent('/new'))['/new'].total, newTotal)
})

test('limits() windows are unaffected', async () => {
  const app = await start(5)
  await app.tokens()
  const before = await app.limits()
  assert.equal(before[0].session.tokens, newTotal)
  assert.equal(before[0].week.tokens, newTotal)
  const fromFile = figures(await app.tokens())
  // the first forced read may fold as it saves; the next one, inside the save interval, does not
  await app.tokens(true)
  const unfolded = figures(await app.tokens(true))
  assert.deepEqual(await app.limits(), before)
  assert.deepEqual(fromFile, unfolded, 'and the whole report is the same')
})

test('a message folded in one log is not counted again from a log that repeats it later', async () => {
  const c = claudeLog('-old', 'z.jsonl')
  put(c, second)
  // and one repeated at the end of its own log
  fs.appendFileSync(nights, line('n1', at(59, 23, 59), 1000, 'old-model', 's2'))
  for (const n of [6, 7]) {
    const r = await (await start(n)).tokens()
    assert.equal(r.agents.claude.lifetime.total, allOld + newTotal)
    assert.equal(r.agents.claude.sessions, 3)
  }
  fs.rmSync(c)
})

test('when the log that folded a message is gone, the copy in another log still counts', async () => {
  fs.rmSync(a)
  put(claudeLog('-new', 'empty.jsonl'), '') // a log to read: a scan that only finds one gone writes nothing
  for (const n of [8, 9]) {
    const r = await (await start(n)).tokens()
    assert.equal(r.agents.claude.lifetime.total, allOld + newTotal)
  }
  assert.deepEqual(readCache().files[b].events, [], 'and is folded there in its turn')
})
