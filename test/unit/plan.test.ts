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
  assert.deepEqual([0, 1, 2].map((i) => plannedOwns([['a.ts', 'b/'], 'c.ts'], i, 3)), [['a.ts', 'b/'], ['c.ts'], []])
  assert.deepEqual(plannedOwns('a.ts', 0, 1), [])
  assert.deepEqual(plannedOwns(undefined, 0, 1), [])
  assert.deepEqual(plannedOwns([[null, 7, { path: 'x' }, 'a.ts']], 0, 1), ['a.ts'])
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

/** Generous, for a loaded machine: what it guards against took seconds to minutes. */
const quick = (what: string, run: () => void) => {
  const from = performance.now()
  run()
  const ms = performance.now() - from
  assert.ok(ms < 500, `${what} took ${Math.round(ms)} ms`)
}

test('overlaps: three stars in one name are compared as text, not matched slowly', () => {
  quick('hostile three-star globs', () => {
    const globs = Array.from({ length: 50 }, (_, i) => `*a*a*b${i}`)
    const paths = Array.from({ length: 50 }, (_, i) => 'a'.repeat(290) + i)
    assert.deepEqual(two(globs, paths), [])
  })
})

test('overlaps: 50 entries against 50 is quick, whatever they are', () => {
  const of = (f: (i: number) => string) => Array.from({ length: 50 }, (_, i) => f(i))
  quick('plain paths', () => assert.equal(two(of((i) => `src/${i}.ts`), of((i) => `src/${i}.ts`)).length, 50))
  quick('globs', () => assert.equal(two(of((i) => `src/${i}/**/*.ts`), of((i) => `src/${i}/a/b.ts`)).length, 50))
})

test('overlaps: a glob of many wildcards is only the same as itself', () => {
  const glob = '**/'.repeat(12) + 'zz'
  quick('a 12-repeat glob', () => assert.deepEqual(two([glob], ['a/'.repeat(30) + 'b']), []))
  assert.deepEqual(two([glob], [glob]), both(glob))
  assert.deepEqual(two(['src/**/*.ts'], ['src/a/b.ts']), both('src/a/b.ts'), 'three is still a glob')
  assert.deepEqual(two(['src/*/*/*.ts'], ['src/a/b/c.ts']), both('src/a/b/c.ts'), 'one in each folder is too')
})

test('overlaps: 50 entries a task, and none over 300 characters, wherever the list came from', () => {
  const filler = Array.from({ length: 50 }, (_, i) => `f${i}.ts`)
  assert.deepEqual(two([...filler, 'late.ts'], ['late.ts']), [])
  const long = 'x'.repeat(301)
  assert.deepEqual(two([long], [long]), [])
  quick('an oversized list', () => two(Array.from({ length: 5000 }, (_, i) => `a${i}`), Array.from({ length: 5000 }, (_, i) => `b${i}`)))
})

test('overlaps: repeated slashes are one', () => {
  assert.deepEqual(two(['src//a.ts'], ['src/a.ts']), both('src/a.ts'))
  assert.deepEqual(two(['src\\\\a.ts'], ['.//src///a.ts']), both('src/a.ts'))
})

test('plannedOwns: capped like overlaps, and dropped rather than cut short', () => {
  const got = plannedOwns([['x'.repeat(301), ' ', ...Array.from({ length: 60 }, (_, i) => `f${i}.ts`)]], 0, 2)
  assert.equal(got.length, 50)
  assert.equal(got[0], 'f0.ts')
})

test('plannedOwns: a flat list for a plan of one task is all that task\'s', () => {
  assert.deepEqual(plannedOwns(['a.ts', 'b.ts'], 0, 1), ['a.ts', 'b.ts'])
  assert.deepEqual(plannedOwns(['a.ts', 'b.ts'], 0, 2), ['a.ts'])
  assert.deepEqual(plannedOwns([['a.ts'], 'b.ts'], 0, 1), ['a.ts'], 'a mixed list is still one entry per task')
})

test('a path is shown on one line, and a long one shortened in the middle', () => {
  const tasks = ['task 1', 'task 2']
  for (const shown of [overlapLines([{ file: 'a\nb\u202e\u0007.ts', tasks }])[0], overlapNote([{ file: 'a\nb\u202e\u0007.ts', tasks }])]) assert.match(shown, /own a\uFFFDb\uFFFD\uFFFD\.ts/)
  const long = 'src/' + 'd/'.repeat(140) + 'name.ts'
  for (const shown of [overlapLines([{ file: long, tasks }])[0], overlapNote([{ file: long, tasks }])]) {
    assert.ok(!shown.includes(long))
    assert.match(shown, /own src\/.*….*\/name\.ts/)
  }
  assert.ok(overlapLines([{ file: long, tasks }])[0].length < 150)
})
