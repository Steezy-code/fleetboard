// "Today" is the user's own calendar day. The UTC day (toISOString) is a different one for hours at a
// time west of UTC, and a calendar filtered by it drops the evening's own events.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dayKey, dayName } from '../../src/shared/time'
import { ymd } from '../../src/renderer/src/nodes/content/util'

// a zone where the clocks change, whatever the machine's own is
process.env.TZ = 'America/Chicago'

test('Yesterday is the calendar day before, also when the clocks have changed', () => {
  const at = (month: number, day: number, hour: number, minute = 0) => new Date(2026, month - 1, day, hour, minute)
  const names = (now: Date, ...days: Date[]) => days.map((d) => dayName(d.getTime(), now.getTime()))
  assert.deepEqual(names(at(7, 9, 12), at(7, 9, 0), at(7, 8, 23, 59), at(7, 8, 0)), ['Today', 'Yesterday', 'Yesterday'])
  // 1 November has 25 hours: 24 hours before its last one is still the same day
  assert.deepEqual(names(at(11, 1, 23, 30), at(11, 1, 0, 10), at(10, 31, 12)), ['Today', 'Yesterday'])
  // 8 March has 23: 24 hours before the first one of the 9th is the 7th
  assert.deepEqual(names(at(3, 9, 0, 30), at(3, 9, 0, 10), at(3, 8, 12)), ['Today', 'Yesterday'])
  assert.match(names(at(3, 9, 0, 30), at(3, 7, 23, 40))[0]!, /7/, 'and that is named by its date')
})

test('dayKey is the local calendar day, late in the evening included', () => {
  assert.equal(dayKey(new Date(2026, 0, 2, 23, 30).getTime()), '2026-01-02')
  assert.equal(dayKey(new Date(2026, 0, 2, 0, 5).getTime()), '2026-01-02')
  assert.equal(dayKey(new Date(2026, 11, 31, 12).getTime()), '2026-12-31')
})

test('the calendar tile and the journal name the same day for the same instant', () => {
  const d = new Date(2026, 6, 9, 22, 45)
  assert.equal(ymd(d), dayKey(d.getTime()))
})
