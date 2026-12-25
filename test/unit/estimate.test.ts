// "Likely 1.2–2.0M tokens, 20–35 min (from your last 5 teams)": what a plan is likely to cost, from the
// teams that finished by a merge. It has to be honest about what it does not know, so most of these are
// about when it says nothing.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { estimate, estimateLabel, estimateNote, percentile, pastTeams } from '../../src/shared/estimate'

const MIN = 60_000
const team = (tasks: number, tokens: number | null, min: number) => ({ tasks, tokens, ms: min * MIN })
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
  // per task: 300K 100K 500K tokens and 6 5 4 minutes
  assert.deepEqual(estimate(FIVE.slice(0, 3), 3), { tokens: [600_000, 1_200_000], ms: [13.5 * MIN, 16.5 * MIN], basedOn: 3 })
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

test('with too few token counts the time is still estimated, from every team that has one', () => {
  // two known and one unknown: time only, from all three (6 5 4 minutes a task)
  const mixed = [team(2, 600_000, 12), team(1, null, 5), team(4, 2_000_000, 16)]
  assert.deepEqual(estimate(mixed, 2), { tokens: null, ms: [9 * MIN, 11 * MIN], basedOn: 3 })
  assert.equal(estimateLabel(estimate(mixed, 2)!), 'Likely 9–11 min (from your last 3 teams)')
  assert.equal(estimate(mixed.slice(0, 2), 2), null, 'two teams are too few for a time as well')
})

test('with three token counts both figures come from those teams alone', () => {
  // three known and two unknown: the unknown teams' 900 minutes are in neither figure, nor in N
  const mixed = [team(1, null, 900), ...FIVE.slice(0, 3), team(1, null, 900)]
  assert.deepEqual(estimate(mixed, 3), estimate(FIVE.slice(0, 3), 3))
  assert.equal(estimateLabel(estimate(mixed, 3)!), 'Likely 600K–1.2M tokens, 14–17 min (from your last 3 teams)')
})

test('the note says what the line in front of it was made from', () => {
  const full = estimateNote(estimate(FIVE, 1)!)
  const timeOnly = estimateNote(estimate([team(2, 600_000, 12), team(1, null, 5), team(4, null, 16)], 1)!)
  for (const n of [full, timeOnly]) {
    assert.match(n, /merged from their Ready card in the last 30 days, in any project/)
    assert.match(n, /including waits for you/)
    assert.match(n, /one after another/)
  }
  assert.match(full, /whose tokens are known/)
  assert.match(full, /Cache reads are not counted/)
  assert.doesNotMatch(timeOnly, /whose tokens are known|Cache reads/, 'neither is true of a time-only line')
  assert.match(timeOnly, /Tokens are not shown: fewer than three of those teams had token counts Fleetboard could read/)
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

test('a record that cannot be true is no past team', () => {
  const real = { tasks: 200, tokens: 400_000_000, ms: 60 * 86_400_000, plans: 1, cards: 1 }
  const of = (wrong: object) => pastTeams([{ kind: 'team', detail: { ...real, ...wrong } }])
  assert.equal(of({}).length, 1, 'a very large team, open for two months, can be')
  for (const wrong of [{ tasks: 1e-300 }, { tasks: 1.5 }, { tasks: 1e6 }, { tokens: 1e300 }, { tokens: 2e9 }, { ms: 1e300 }, { ms: 400 * 86_400_000 }]) assert.deepEqual(of(wrong), [], JSON.stringify(wrong))
})

test('past teams come from their records: one plan and one Ready card, or its cost is not that of its tasks', () => {
  const rec = (detail: object | undefined) => ({ kind: 'team', detail: detail && { plans: 1, cards: 1, ...detail } })
  assert.deepEqual(
    pastTeams([
      rec({ tasks: 2, tokens: 100, ms: 5 }),
      rec({ tasks: 2, tokens: null, ms: 5, unknown: ['codex'] }),
      { kind: 'fleet.merge', detail: { tasks: 1, tokens: 1, ms: 1, plans: 1, cards: 1 } },
      rec({ tasks: 1, tokens: 1, ms: 1, plans: 2 }),
      rec({ tasks: 1, tokens: 1, ms: 1, cards: 2 }),
      rec({ tasks: 1, tokens: 1, ms: 1, plans: undefined }),
      rec({ tasks: 1, tokens: '1', ms: 1 }),
      rec({ tasks: '2', tokens: 100, ms: 5 }),
      rec({ tasks: 2, tokens: 100, ms: -5 }),
      rec(undefined),
      rec({ tasks: 3, tokens: 300, ms: 9, projectId: 'p' })
    ] as never),
    [
      { tasks: 2, tokens: 100, ms: 5 },
      { tasks: 2, tokens: null, ms: 5 },
      { tasks: 3, tokens: 300, ms: 9 }
    ]
  )
})
