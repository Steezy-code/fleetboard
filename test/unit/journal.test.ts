// A night of unattended work used to leave no trace: loops type into consoles, the CI watcher spawns a
// fixer, a team removes worktrees, and the phone can answer an agent's question — all reported through
// toasts that live a few seconds. These are the properties the record has to have to be worth keeping: it
// survives a rotation, it survives a torn line, it cannot be grown without bound by what it records,
// and it never throws.
import { mock, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// a zone where the clocks change, whatever the machine's own is
process.env.TZ = 'America/Chicago'
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-journal-'))
process.env.FLEETBOARD_HOME = home
const { append, read, register } = await import('../../src/main/journal')
const DIR = path.join(home, 'journal')
const today = () => fs.readdirSync(DIR).filter((n) => n.endsWith('.jsonl'))[0]!

test('an entry is one line, and comes back newest first', () => {
  append({ kind: 'loop.fire', text: 'Loop “nightly” sent its instruction to 2 consoles', project: '/tmp/p' })
  append({ kind: 'prompt.answer', text: 'your phone answered "yes"', detail: { consoleId: 'con_1', by: 'your phone' } })
  const all = read()
  assert.equal(all.length, 2)
  assert.equal(all[0]!.kind, 'prompt.answer', 'newest first: this is read at 7am, from the top')
  assert.equal(all[1]!.text, 'Loop “nightly” sent its instruction to 2 consoles')
  assert.deepEqual(all[0]!.detail, { consoleId: 'con_1', by: 'your phone' })
  assert.ok(all[0]!.at >= all[1]!.at)
  assert.equal(fs.readFileSync(path.join(DIR, today()), 'utf8').trim().split('\n').length, 2, 'one line each')
})

test('a line torn by a crash mid-append does not take the day with it', () => {
  const file = path.join(DIR, today())
  fs.appendFileSync(file, '{"at":1,"kind":"console.exit","te')
  append({ kind: 'console.start', text: 'claude started in /tmp/p' })
  const all = read()
  assert.equal(all[0]!.text, 'claude started in /tmp/p', 'the entries after it are still read')
  assert.equal(all.length, 3, 'and the torn one is skipped, not guessed at')
  assert.ok(
    fs.readFileSync(file, 'utf8').endsWith('\n'),
    'and the file is left in a state the next append can add to'
  )
})

test('what it records cannot make it grow without bound', () => {
  append({ kind: 'x'.repeat(500), text: 'y'.repeat(5000), detail: { big: 'z'.repeat(5000) } })
  const e = read()[0]!
  assert.equal(e.kind.length, 60)
  assert.equal(e.text.length, 500)
  assert.equal(e.detail, undefined, 'an oversized detail is dropped rather than truncated into nonsense')
  // a model's multi-line output stays one line
  append({ kind: 'loop.goal', text: 'MET\n\nthe tests pass\tnow' })
  assert.equal(read()[0]!.text, 'MET the tests pass now')
})

test('a day that is there and cannot be read is left out, or said to who asks for it to be', () => {
  const file = path.join(DIR, today())
  const all = read().length
  assert.equal(read({ strict: true }).length, all, 'days with no file are only empty')
  // a part that was set aside, and is a folder: no file to read
  fs.mkdirSync(`${file}.7`)
  assert.equal(read().length, all)
  assert.throws(() => read({ strict: true }), { code: 'EISDIR' })
  fs.rmdirSync(`${file}.7`)
  assert.equal(read({ strict: true }).length, all)
})

test('nowhere to write is not a reason to stop whatever was being recorded', () => {
  fs.rmSync(DIR, { recursive: true, force: true })
  fs.writeFileSync(DIR, 'not a directory')
  assert.doesNotThrow(() => append({ kind: 'loop.fire', text: 'still running' }))
  assert.deepEqual(read(), [], 'and reading it back is empty rather than a throw')
  fs.rmSync(DIR)
})

test('a busy day rotates more than once and keeps every part, newest first', async () => {
  const { append, read } = await import('../../src/main/journal')
  const big = 'x'.repeat(480)
  // well past two rotations of 2 MB each
  for (let i = 0; i < 10_000; i++) append({ kind: 'test.bulk', text: `${i} ${big}` })
  const all = read({ days: 1, limit: 5000 })
  assert.equal(all.length, 5000)
  assert.match(all[0]!.text, /^9999 /, 'the newest first')
  assert.ok(all.every((e, i) => i === 0 || Number(e.text.split(' ')[0]) < Number(all[i - 1]!.text.split(' ')[0])), 'in order across the parts')
})

test('a detail that cannot be written as JSON costs the detail, not the entry', async () => {
  const { append, read } = await import('../../src/main/journal')
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  assert.doesNotThrow(() => append({ kind: 'test.cycle', text: 'still here', detail: cyclic }))
  assert.doesNotThrow(() => append({ kind: 'test.big', text: 'and here', detail: { n: 1n } as never }))
  const texts = read({ days: 1 }).map((e) => e.text)
  assert.ok(texts.includes('still here') && texts.includes('and here'))
})

test('entries of one kind are found past any number of others', async () => {
  const { append, read } = await import('../../src/main/journal')
  append({ kind: 'team', text: 'the one' })
  for (let i = 0; i < 50; i++) append({ kind: 'loop.fire', text: 'says "kind":"team" in its text' })
  assert.deepEqual(read({ days: 30, limit: 1, kind: 'team' }).map((e) => e.text), ['the one'])
})

test('several kinds are read in one pass, each up to the limit, in the order they were written', () => {
  const day = (n: number, h: number) => new Date(new Date().setDate(new Date().getDate() - n)).setHours(h, 0, 0, 0)
  const put = (at: number, kind: string, text: string) => append({ at, kind, text })
  put(day(2, 1), 'test.rare', 'rare, two days back')
  for (let i = 0; i < 4; i++) put(day(1, 2), 'test.often', `often ${i}`)
  put(day(1, 3), 'test.other', 'not asked for')
  put(day(1, 4), 'test.rare', 'rare')
  put(day(1, 5), 'test.often', 'often 4')
  const texts = (opts: object) => read({ days: 3, ...opts }).map((e) => e.text)
  // one kind is full on the first day it is on, and the other is still looked for on the day before
  assert.deepEqual(texts({ limit: 2, kind: ['test.often', 'test.rare'] }), ['often 4', 'rare', 'often 3', 'rare, two days back'])
  assert.deepEqual(texts({ limit: 1, kind: ['test.often', 'test.rare'] }), ['often 4', 'rare'])
  assert.deepEqual(texts({ kind: ['test.rare'] }), texts({ kind: 'test.rare' }))
  assert.deepEqual(texts({ kind: [] }), [])
})

/** `now` as a local time, for as long as `run` takes */
const atTime = (now: Date, run: () => void) => {
  mock.timers.enable({ apis: ['Date'], now })
  try {
    run()
  } finally {
    mock.timers.reset()
  }
}

test('each day is read once, also when the clocks have changed', () => {
  for (const [now, days] of [
    [new Date(2026, 10, 1, 23, 30), ['2026-11-01', '2026-10-31', '2026-10-30']], // this day has 25 hours
    [new Date(2026, 2, 9, 0, 30), ['2026-03-09', '2026-03-08', '2026-03-07']] // the day before had 23
  ] as const)
    atTime(now, () => {
      for (const d of days) append({ at: new Date(`${d}T00:10:00`).getTime(), kind: 'test.day', text: d })
      assert.deepEqual(read({ days: 3, kind: 'test.day' }).map((e) => e.text), days)
    })
})

test('of a day that is too large the newest part is read, and it is said that the rest is missing', () => {
  const MB = 1024 * 1024
  const put = (name: string, text: string, size: number) => {
    const at = new Date(`${name.slice(0, 10)}T10:00:00`).getTime()
    fs.writeFileSync(path.join(DIR, name), JSON.stringify({ at, kind: 'test.large', text }) + '\n')
    fs.truncateSync(path.join(DIR, name), size)
    return at
  }
  put('2026-06-10.jsonl', 'newest', MB)
  const oldestRead = put('2026-06-10.jsonl.2', 'before that', 10 * MB)
  put('2026-06-10.jsonl.1', 'too much', 10 * MB)
  put('2026-06-09.jsonl', 'one file, and too much', 17 * MB)
  put('2026-06-08.jsonl', 'three days back', MB)
  const cut = (day: string) => `The Night log of ${day} is too large to read in full, so part of that day is missing here.`
  atTime(new Date(2026, 5, 10, 12), () => {
    const all = read({ days: 3 })
    assert.deepEqual(all.map((e) => e.text), ['newest', 'before that', cut('2026-06-10'), cut('2026-06-09'), 'three days back'])
    // it stands at the time before which entries are missing
    assert.deepEqual(all.filter((e) => e.kind === 'journal.cut').map((e) => e.at), [oldestRead, new Date(2026, 5, 10).getTime() - 1])
    assert.deepEqual(read({ days: 3, kind: 'team' }), all.filter((e) => e.kind === 'journal.cut'), 'and the same is said to who reads one kind')
    // once for each day, and at the same time: neither kind has an entry in the part read last, or only one of them has
    assert.deepEqual(read({ days: 3, kind: ['team', 'loop.fire'] }), all.filter((e) => e.kind === 'journal.cut'))
    assert.deepEqual(read({ days: 3, kind: ['team', 'test.large'] }), all)
    assert.throws(() => read({ days: 1, strict: true }), { message: 'The Night log of 2026-06-10 is too large to read in full.' })
  })
})

test('the window is given what was read of one kind for a minute, or until another of that kind is written', () => {
  const on: Record<string, (...args: unknown[]) => unknown> = {}
  register({ ipc: { handle: (c: string, f: never) => void (on[c] = f) }, ptys: { onSpawn() {}, onExit() {} } } as never)
  const ask = (more = {}) => (on['journal:read']!(null, { days: 1, kind: 'team', ...more }) as { text: string }[]).map((e) => e.text)
  atTime(new Date(2026, 4, 5, 12), () => {
    const behind = (text: string) => fs.appendFileSync(path.join(DIR, '2026-05-05.jsonl'), JSON.stringify({ at: Date.now(), kind: 'team', text }) + '\n')
    append({ kind: 'team', text: 'a' })
    assert.deepEqual(ask(), ['a'])
    behind('b')
    append({ kind: 'loop.fire', text: 'x' })
    assert.deepEqual(ask(), ['a'], 'the files are not read again')
    assert.deepEqual(ask({ strict: true }), ['b', 'a'], 'but they are for who wants it exact')
    assert.deepEqual(ask({ limit: 1 }), ['b'], 'and for another question')
    assert.deepEqual(ask(), ['b', 'a'])
    behind('c')
    mock.timers.tick(59_000)
    assert.deepEqual(ask(), ['b', 'a'])
    mock.timers.tick(1000)
    assert.deepEqual(ask(), ['c', 'b', 'a'])
    append({ kind: 'team', text: 'd' })
    assert.deepEqual(ask(), ['d', 'c', 'b', 'a'], 'a team that has just finished counts at once')
  })
})
