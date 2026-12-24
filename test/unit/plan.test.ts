// Linking workers to the Lead's plan tasks, and spotting tasks that claim the same files.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findTask, guessTask } from '../../src/main/plan'
import { overlapLines, overlapNote, overlaps, planClaims, plannedOwns, type FleetMember, type FleetTask } from '../../src/shared/fleet'

const plan = (...titles: string[]): FleetTask[] => titles.map((title, i) => ({ id: `t${i + 1}x`, title, status: 'todo' }))

test('findTask: by id, by number in the plan, by title', () => {
  const tasks = plan('Add greet() with tests', 'Document greet in the README')
  assert.equal(findTask(tasks, 't2x')?.title, 'Document greet in the README')
  for (const ref of ['1', '#1', 'task 1', 'Task #1', '1.']) assert.equal(findTask(tasks, ref)?.id, 't1x', ref)
  assert.equal(findTask(tasks, 'add GREET() with tests')?.id, 't1x', 'case and punctuation do not matter')
  assert.equal(findTask(tasks, '3'), undefined, 'no such number')
  assert.equal(findTask(tasks, 'something else'), undefined)
  assert.equal(findTask(tasks, ''), undefined)
  assert.equal(findTask(tasks, undefined), undefined)
  assert.equal(findTask(plan('Same', 'Same'), 'same'), undefined, 'an ambiguous title links nothing')
})

test('guessTask: the assignment names the task, in other words', () => {
  const tasks = plan('Greeting module with unit tests', 'README usage section', 'CI workflow for tests')
  assert.equal(guessTask(tasks, 'Create src/greeting.js exporting greet(name) and its unit tests in test/greeting.test.js (module only)')?.id, 't1x')
  assert.equal(guessTask(tasks, 'Write the usage section of README.md describing greet()')?.id, 't2x')
  assert.equal(guessTask(tasks, 'Add a GitHub Actions CI workflow that runs the tests')?.id, 't3x')
  assert.equal(guessTask(tasks, 'Greeting module with unit tests')?.id, 't1x', 'the exact title')
})

test('guessTask: no link when unsure', () => {
  const tasks = plan('Write a.txt', 'Write b.txt')
  assert.equal(guessTask(tasks, 'Fix the flaky login test'), undefined, 'unrelated')
  assert.equal(guessTask(tasks, 'Write the txt files'), undefined, 'matches both equally')
  assert.equal(guessTask(tasks, 'Write a.txt')?.id, 't1x', 'but an exact title is enough')
  assert.equal(guessTask(plan('Parser for config files', 'Parser error messages'), 'Improve the parser'), undefined, 'half a title is not enough')
})

test('guessTask: only open tasks nobody owns', () => {
  const tasks = plan('Greeting module with unit tests', 'README usage section')
  tasks[0].owner = 'w1'
  tasks[0].status = 'doing'
  assert.equal(guessTask(tasks, 'Greeting module with unit tests'), undefined, 'already taken')
  tasks[1].status = 'done'
  assert.equal(guessTask(tasks, 'README usage section'), undefined, 'already done')
  assert.equal(guessTask([], 'anything'), undefined)
})

const two = (a: string[], b: string[], platform = 'linux') => overlaps([{ id: 'a', files: a }, { id: 'b', files: b }], platform)
const both = (file: string) => [{ file, tasks: ['a', 'b'] }]

test('overlaps: the same file, or a file beneath a claimed folder', () => {
  assert.deepEqual(two(['src/a.ts'], ['src/a.ts']), both('src/a.ts'))
  assert.deepEqual(two(['src/a/'], ['src/a/b.ts']), both('src/a/b.ts'))
  assert.deepEqual(two(['src/a/b.ts'], ['src/a']), both('src/a/b.ts'), 'either order, slash or not')
  assert.deepEqual(two(['src/a.ts'], ['src/b.ts']), [])
  assert.deepEqual(two(['src/a/'], ['src/ab/c.ts']), [], 'a shared name prefix is not a shared folder')
  assert.deepEqual(two(['src/a.ts', './src/a.ts', 'src/'], []), [], 'a task does not overlap itself')
  assert.deepEqual(two([''], [' ', 'src/a.ts']), [], 'a blank entry claims nothing')
})

test('overlaps: separators are normalised everywhere, case only on Windows', () => {
  assert.deepEqual(two(['src\\a\\B.ts'], ['src/a/b.ts'], 'win32'), both('src/a/B.ts'), 'once, as first spelled')
  assert.deepEqual(two(['src\\a\\B.ts'], ['src/a/b.ts'], 'linux'), [])
  assert.deepEqual(two(['src\\a\\b.ts'], ['src/a/b.ts'], 'linux'), both('src/a/b.ts'))
  assert.deepEqual(two(['./src/a/'], ['src/a']), both('src/a'))
})

test('overlaps: globs cover what they match, and "." is the whole repo', () => {
  assert.deepEqual(two(['src/**'], ['src/a/b.ts']), both('src/a/b.ts'))
  assert.deepEqual(two(['*.ts'], ['src/a.ts']), both('src/a.ts'))
  assert.deepEqual(two(['src/*.ts'], ['src/a.css']), [], 'not a file the glob matches')
  assert.deepEqual(two(['src/*.ts'], ['src/']), both('src/*.ts'))
  assert.deepEqual(two(['src/*.ts'], ['src/*.ts']), both('src/*.ts'))
  for (const root of ['.', './', '/']) assert.deepEqual(two([root], ['src/a.ts']), both('src/a.ts'), root)
})

test('overlaps: every task on a file is named', () => {
  assert.deepEqual(overlaps(['a', 'b', 'c'].map((id) => ({ id, files: ['x.ts'] })), 'linux'), [{ file: 'x.ts', tasks: ['a', 'b', 'c'] }])
})

test('planClaims: open tasks only, and a running worker counts for what it was really given', () => {
  const tasks = plan('One', 'Two', 'Three', 'Four', 'Five')
  for (const t of tasks) t.owns = ['planned.ts']
  const w = (id: string, status: FleetMember['status']): FleetMember => ({ id, role: 'worker', name: id, agentId: 'claude', projectId: 'p', cwd: '/w', status, createdAt: 1, owns: ['given.ts'] })
  Object.assign(tasks[1], { owner: 'run', status: 'doing' })
  Object.assign(tasks[2], { owner: 'gone', status: 'doing' })
  Object.assign(tasks[3], { owner: 'run', status: 'done' })
  Object.assign(tasks[4], { owner: 'in', status: 'review' })
  assert.deepEqual(planClaims(tasks, { run: w('run', 'working'), gone: w('gone', 'closed'), in: w('in', 'merged') }), [
    { id: 'task 1', files: ['planned.ts'] },
    { id: 'task 2', files: ['given.ts'] },
    { id: 'task 3', files: ['planned.ts'] }
  ])
  assert.deepEqual(planClaims(plan('No files named'), {}), [{ id: 'task 1', files: [] }])
})

test('plannedOwns: the files a plan names are read whatever shape the model sent them in', () => {
  assert.deepEqual([0, 1, 2].map((i) => plannedOwns([['a.ts', 'b/'], 'c.ts'], i)), [['a.ts', 'b/'], ['c.ts'], []])
  assert.deepEqual(plannedOwns('a.ts', 0), [])
  assert.deepEqual(plannedOwns(undefined, 0), [])
  assert.deepEqual(plannedOwns([[null, 7, { path: 'x' }, 'a.ts']], 0), ['a.ts'])
})

test('overlapLines: the card counts tasks and stops at three files', () => {
  const o = (file: string, n = 2) => ({ file, tasks: ['task 1', 'task 2', 'task 3'].slice(0, n) })
  assert.deepEqual(overlapLines([]), [])
  assert.deepEqual(overlapLines([o('src/a/b.ts')]), ['2 tasks both own src/a/b.ts'])
  assert.deepEqual(overlapLines([o('x.ts', 3)]), ['3 tasks all own x.ts'])
  assert.deepEqual(overlapLines(['a', 'b', 'c'].map((f) => o(f))), ['2 tasks both own a', '2 tasks both own b', '2 tasks both own c'])
  assert.deepEqual(overlapLines(['a', 'b', 'c', 'd', 'e'].map((f) => o(f))), ['2 tasks both own a', '2 tasks both own b', '2 tasks both own c', 'and 2 more'])
})

test('overlapNote: a fact and a request for the Lead, and nothing when nothing overlaps', () => {
  assert.equal(overlapNote([]), '')
  const note = overlapNote([{ file: 'src/a.ts', tasks: ['task 1', 'task 2'] }, { file: 'x.ts', tasks: ['Ada', 'Bo', 'Cy'] }])
  assert.match(note, /task 1 and task 2 both own src\/a\.ts/)
  assert.match(note, /Ada, Bo and Cy all own x\.ts/)
  assert.match(note, /re-split .* or say why the overlap is intended/)
  assert.doesNotMatch(note, /\buser\b|\bmust\b/i)
  const many = overlapNote(Array.from({ length: 12 }, (_, i) => ({ file: `f${i}.ts`, tasks: ['task 1', 'task 2'] })))
  assert.match(many, /f9\.ts\n- and 2 more\n/)
})
