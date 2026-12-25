// What of the Night log is read for "While you were away", and so what the card can say.
import { ipc } from '../support/renderer-env'
import { after, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dayKey } from '@shared/time'
import type { JournalEntry } from '@shared/types'

// a zone where the clocks change, whatever the machine's own is
process.env.TZ = 'America/Chicago'
process.env.FLEETBOARD_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-away-'))
const DIR = path.join(process.env.FLEETBOARD_HOME, 'journal')
fs.mkdirSync(DIR)
const journal = await import('../../src/main/journal')
const { back, useAway } = await import('@/fleet/away')
ipc.handle('journal:read', journal.read)
after(() => fs.rmSync(process.env.FLEETBOARD_HOME!, { recursive: true, force: true }))

const log = (part: string, ...entries: JournalEntry[]) => fs.appendFileSync(path.join(DIR, `${dayKey(entries[0]!.at)}.jsonl${part}`), entries.map((e) => JSON.stringify(e) + '\n').join(''))
const merge = (at: number): JournalEntry => ({ at, kind: 'fleet.merge', text: 'the branch a was merged into main', detail: { commit: 'c1' } })

/** the lines of the card, for who left and came back at these times */
async function card(left: Date, now: Date) {
  mock.timers.enable({ apis: ['Date'], now })
  try {
    useAway.setState({ since: left.getTime(), summary: null })
    await back()
    return useAway.getState().summary?.lines
  } finally {
    mock.timers.reset()
  }
}

test('what was merged, what went wrong and what waits is said, however many prompts were answered after it', async () => {
  const at = new Date(2026, 5, 10, 1).getTime()
  log('', merge(at), { at, kind: 'console.exit', text: 'x', detail: { code: 3 } }, { at, kind: 'guard.ceiling', text: 'claude is at 90%' })
  log('', ...Array.from({ length: 2100 }, (_, i) => ({ at: at + i * 1000, kind: 'prompt.answer', text: 'x', detail: { by: 'rule' } })))
  assert.deepEqual(await card(new Date(2026, 5, 10, 0), new Date(2026, 5, 10, 8)), [
    'The branch a was merged into main',
    'claude is at 90%',
    '1 console ended with an error',
    '2100 prompts answered for you: 2100 by your team rules'
  ])
})

test('the log is read once, from the day on which you left, also when the clocks have changed meanwhile', async () => {
  const daysRead = async (left: Date, now: Date) => {
    ipc.calls.length = 0
    await card(left, now)
    const asked = ipc.callsTo('journal:read') as [{ days: number }][]
    assert.equal(asked.length, 1)
    return asked[0]![0].days
  }
  assert.equal(await daysRead(new Date(2026, 5, 10, 12), new Date(2026, 5, 10, 12, 12)), 1, 'twelve minutes')
  assert.equal(await daysRead(new Date(2026, 5, 10, 23, 55), new Date(2026, 5, 11, 0, 10)), 2, 'over midnight')
  assert.equal(await daysRead(new Date(2026, 5, 10, 12), new Date(2026, 5, 17, 12)), 8, 'a week')
  assert.equal(await daysRead(new Date(2026, 10, 1, 0, 5), new Date(2026, 10, 1, 23, 55)), 1, 'more than 24 hours of one day')
  // three days of the calendar in less than 24 hours
  const [left, now] = [new Date(2026, 2, 7, 23, 50), new Date(2026, 2, 9, 0, 10)]
  assert.equal(await daysRead(left, now), 3)
  log('', merge(new Date(2026, 2, 7, 23, 55).getTime()))
  assert.deepEqual(await card(left, now), ['The branch a was merged into main'])
})

test('that part of the log is missing is said when it is of the time you were away, and only then', async () => {
  const [ten, two] = [new Date(2026, 6, 10, 10).getTime(), new Date(2026, 6, 10, 2).getTime()]
  log('', { at: ten, kind: 'console.start', text: 'x' })
  log('.1', merge(two))
  fs.truncateSync(path.join(DIR, '2026-07-10.jsonl.1'), 17 * 1024 * 1024)
  const now = new Date(2026, 6, 10, 12)
  assert.equal(await card(new Date(2026, 6, 10, 11), now), undefined)
  assert.deepEqual(await card(new Date(2026, 6, 10, 1), now), ['The Night log of 2026-07-10 is too large to read in full, so part of that day is missing here.'])
})
