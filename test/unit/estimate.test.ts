// "Likely 1.2–2.0M tokens, 20–35 min (from your last 5 teams)": what a plan is likely to cost, from the
// teams that finished by a merge. It has to be honest about what it does not know, so most of these are
// about when it says nothing.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { estimate, estimateLabel, percentile, pastTeams } from '../../src/shared/estimate'

const MIN = 60_000
const team = (tasks: number, tokens: number, min: number) => ({ tasks, tokens, ms: min * MIN })
// per task: 100K 200K 300K 400K 500K tokens and 4 5 6 8 20 minutes, whatever each team's size
const FIVE = [team(2, 600_000, 12), team(1, 100_000, 5), team(4, 2_000_000, 16), team(3, 600_000, 60), team(2, 800_000, 16)]

test('percentiles interpolate between the closest ranks, as PERCENTILE.INC does', () => {
  assert.equal(percentile([40, 10, 30, 20], 0.25), 17.5, 'and the values need not be sorted')
  assert.equal(percentile([40, 10, 30, 20], 0.75), 32.5)
  assert.equal(percentile([1, 2, 3, 4, 5], 0.25), 2, 'a rank that lands on a value is that value')
  assert.equal(percentile([1, 2, 3, 4, 5], 0), 1)
  assert.equal(percentile([1, 2, 3, 4, 5], 1), 5)
  assert.equal(percentile([7], 0.75), 7)
})

test('fewer than three past teams is no estimate', () => {
  assert.equal(estimate([], 3), null)
  assert.equal(estimate(FIVE.slice(0, 2), 3), null)
  assert.notEqual(estimate(FIVE.slice(0, 3), 3), null)
})

test('the range is the middle half of what a task cost, times the tasks in the plan', () => {
  assert.deepEqual(estimate(FIVE, 1), { tokens: [200_000, 400_000], ms: [5 * MIN, 8 * MIN], basedOn: 5 })
  assert.deepEqual(estimate(FIVE, 4), { tokens: [800_000, 1_600_000], ms: [20 * MIN, 32 * MIN], basedOn: 5 })
})

test('a team with no tasks says nothing about a task: it is ignored, and not counted', () => {
  assert.deepEqual(estimate([team(0, 9_000_000, 500), ...FIVE, team(0, 0, 0)], 1), estimate(FIVE, 1))
  assert.equal(estimate([team(0, 9_000_000, 500), ...FIVE.slice(0, 2)], 1), null)
})

test('a plan with no tasks has no estimate', () => assert.equal(estimate(FIVE, 0), null))

test('only the 20 most recent teams count', () => {
  const recent = Array.from({ length: 20 }, () => team(1, 100_000, 10))
  const old = Array.from({ length: 20 }, () => team(1, 9_000_000, 900))
  assert.deepEqual(estimate([...recent, ...old], 1), { tokens: [100_000, 100_000], ms: [10 * MIN, 10 * MIN], basedOn: 20 })
})

const label = (tokens: [number, number], min: [number, number], basedOn = 5) => estimateLabel({ tokens, ms: [min[0] * MIN, min[1] * MIN], basedOn })

test('the line on the plan card', () => {
  assert.equal(label([1_200_000, 2_000_000], [20, 35]), 'Likely 1.2–2.0M tokens, 20–35 min (from your last 5 teams)')
  assert.equal(label([852_000, 1_240_000], [20.4, 34.6], 3), 'Likely 850K–1.2M tokens, 20–35 min (from your last 3 teams)', 'each end with its own unit when they differ')
  assert.equal(label([3_460, 12_600], [1, 2]), 'Likely 3.5–13K tokens, 1–2 min (from your last 5 teams)')
  assert.equal(label([999_000, 12_345_678], [90, 125]), 'Likely 1.0–12M tokens, 90–125 min (from your last 5 teams)', 'a figure that rounds up into the next unit is written in it')
  assert.equal(label([123, 456], [1, 2]), 'Likely 120–460 tokens, 1–2 min (from your last 5 teams)')
})

test('one number when both ends round to the same', () => {
  assert.equal(label([1_210_000, 1_240_000], [20.1, 20.3]), 'Likely 1.2M tokens, 20 min (from your last 5 teams)')
  assert.equal(label([1_210_000, 1_240_000], [0.1, 0.2]), 'Likely 1.2M tokens, 1 min (from your last 5 teams)', 'never "0 min"')
})

test('past teams come from their records, and one whose tokens are not known is left out', () => {
  const rec = (detail: unknown) => ({ kind: 'team', detail })
  assert.deepEqual(
    pastTeams([
      rec({ tasks: 2, tokens: 100, ms: 5 }),
      rec({ tasks: 2, tokens: null, ms: 5, unknown: ['codex'] }),
      { kind: 'fleet.merge', detail: { tasks: 1, tokens: 1, ms: 1 } },
      rec({ tasks: '2', tokens: 100, ms: 5 }),
      rec({ tasks: 2, tokens: 100, ms: -5 }),
      rec(undefined),
      rec({ tasks: 3, tokens: 300, ms: 9, projectId: 'p' })
    ] as never),
    [
      { tasks: 2, tokens: 100, ms: 5 },
      { tasks: 3, tokens: 300, ms: 9 }
    ]
  )
})
