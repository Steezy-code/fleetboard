// Linking workers to the Lead's plan tasks, and spotting tasks that claim the same files.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findTask, guessTask } from '../../src/main/plan'
import { covers, coversPath, globSegments, norm } from '../../src/shared/mergeReview'
import { forecast, ignoredEntries, overlapLines, overlapNote, overlaps, planClaims, plannedOwns, withinLimits, type FleetMember, type FleetTask } from '../../src/shared/fleet'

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
  assert.deepEqual(two(['src/**.ts'], ['src/a/b.ts']), both('src/a/b.ts'), 'at any depth')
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
const quick = (what: string, run: () => void, limit = 500) => {
  const from = performance.now()
  run()
  const ms = performance.now() - from
  assert.ok(ms < limit, `${what} took ${Math.round(ms)} ms`)
}

const of = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i))

test('overlaps: globs built to be slow are not', () => {
  const deep = (i: number) => 'a/'.repeat(100) + 'a'.repeat(95) + i
  for (const glob of ['***z', '**a*z', '**/'.repeat(12) + 'zz', '*a*a*b']) {
    const tasks = [0, 1, 2, 3].map((t) => ({ id: `t${t}`, files: of(50, (i) => (t % 2 ? deep(t * 50 + i) : `${glob}${t * 50 + i}`)) }))
    quick(glob, () => assert.deepEqual(forecast(tasks, 'win32'), { found: [], partial: false }))
  }
})

test('forecast: past the most work it will do it stops, and says so', () => {
  const slow = [0, 1, 2, 3].map((t) => ({ id: `t${t}`, files: of(50, (i) => (t % 2 ? `${'a'.repeat(290)}${t}-${i}` : `*${'a'.repeat(145)}b${t}-${i}`)) }))
  quick('one long name', () => assert.equal(forecast(slow, 'linux').partial, true), 2000)
  const crowd = of(500, String).map((id) => ({ id, files: of(50, (i) => `src/${id}-${i}/**/*.ts`) }))
  quick('500 tasks of globs', () => assert.equal(forecast(crowd, 'linux').partial, true), 2000)
  // the same path is still found when the globs are not all compared
  const same = [...slow, { id: 'x', files: ['x.ts'] }, { id: 'y', files: ['x.ts'] }]
  assert.deepEqual(forecast(same, 'linux').found, [{ file: 'x.ts', tasks: ['x', 'y'] }])
})

test('overlaps: ordinary globs are matched however many wildcards they have, and however many there are', () => {
  for (const [glob, file] of [
    ['packages/*/src/**/*.ts', 'packages/x/src/y/z.ts'],
    ['src/**/*.test.*', 'src/a/b.test.ts'],
    ['**/src/**', 'p/src/a.ts'],
    ['src/**/__tests__/**', 'src/a/__tests__/b.ts']
  ])
    assert.deepEqual(two([glob], [file]), both(file), glob)
  const tasks = [1, 2, 3, 4].map((t) => ({ id: `t${t}`, files: [...of(24, (i) => `d${t}/${i}/**`), ...of(24, (i) => `e${t}/${i}.ts`)] }))
  tasks[0].files.push('zz/**')
  tasks[3].files.push('zz/q.ts')
  assert.deepEqual(forecast(tasks, 'linux'), { found: [{ file: 'zz/q.ts', tasks: ['t1', 't4'] }], partial: false })
})

const matches = (glob: string, file: string) => coversPath(globSegments(glob), file.split('/'), { left: Infinity })

/** The regex the merge review used to make of an entry: what an entry means, and far too slow for one made to be. */
const meant = (glob: string, file: string) =>
  new RegExp(
    `^${glob.includes('/') ? '' : '(?:.*/)?'}${glob
      .split(/(\*\*\/|\/\*\*$|\*\*|\*|\?)/)
      .map((t) => (t === '**/' ? '(?:.*/)?' : t === '/**' ? '(?:/.*)?' : t === '**' ? '.*' : t === '*' ? '[^/]*' : t === '?' ? '[^/]' : t.replace(/[.+^${}()|[\]\\]/g, '\\$&')))
      .join('')}(?:/.*)?$`
  ).test(file)

/** Random globs and paths, the same ones every run. */
function* pairs(count: number, stars: number) {
  let seed = 38
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n
  const word = (chars: string) => of(1 + next(7), () => chars[next(chars.length)]).join('')
  const plain = (p: string) => norm(p) === p && !/^\/|\/\/|^\.?$/.test(p)
  while (count > 0) {
    const [g, f] = [word('ab/**.?'), word('aabb/*.')]
    const n = g.replace(/[^*]/g, '').length
    if (!n || n > stars || !plain(g) || !plain(f)) continue
    count--
    yield [g, f] as const
  }
}

test('the glob matcher answers what an entry means', () => {
  const table = ['src/**', 'src/*.ts', '*.ts', 'src/*/b.ts', '**/b.ts', 'src/**/b.ts', 'src/**.ts', '**.ts', 'src/?.ts', '**', 'src/a*', 'src/a**', 'a?b', '*', '*/b', 'a/*', '**/a', 'packages/*/src/**/*.ts', 'src/**/*.test.*', '**/src/**', 'src/**/__tests__/**', '***z', '**a*z', '**/'.repeat(4) + 'zz', '*a*a*b']
  const paths = ['src', 'src/a.ts', 'src/a/b.ts', 'src/a/c/b.ts', 'b.ts', 'src/a.css', 'x/src/a.ts', 'src/ab/x', 'a', 'a/b', 'axb', 'x/axb/y', 'src/*.ts', '*.ts', 'packages/x/src/y/z.ts', 'src/a/b.test.ts', 'p/src/a.ts', 'src/a/__tests__/b.ts', 'zz', 'a/b/zz', 'xaz', 'b/az', 'a/z', 'x/aab', 'aabz']
  for (const g of table)
    for (const f of paths) {
      assert.equal(matches(g, f), meant(g, f), `${g} on ${f}`)
      assert.equal(covers(f, g), meant(g, f), `merge review: ${g} on ${f}`)
    }
  let [ran, hits] = [0, 0]
  for (const [g, f] of pairs(3000, 3)) {
    // the differences, below, are left out
    if (/\*{3}|[^/*]\*\*[^*]|\*\*\/\*\*$/.test(g)) continue
    ran++
    const want = meant(g, f)
    if (want) hits++
    assert.equal(matches(g, f), want, `${g} on ${f}`)
  }
  assert.ok(ran > 1000 && hits > ran / 12 && hits < ran - ran / 12, `both answers come up (${hits} of ${ran} match)`)
})

// What the user ruled out is held against a merge with this, so an entry must never come to cover less.
test('the merge review covers what its regex did, stars inside a name included', () => {
  for (const [g, f, want] of [
    ['src/**.ts', 'src/a/b.ts', true],
    ['src/gen**.ts', 'src/gen/a.ts', true],
    ['src/gen**.ts', 'src/genx.ts', true],
    ['src/gen**.ts', 'src/a/gen.ts', false],
    ['gen**.ts', 'src/gen/x/a.ts', true],
    ['a**b**c', 'axb/yc', true],
    ['a**/b', 'ax/y/b', true],
    ['a**b**c**d**e**f', 'a/b/c/d/e/f', true],
    ['a**b**c**d**e**f', 'b/a/c', false],
    // of four stars or more, the slash after them is not needed either
    ['a****/b', 'axb', true],
    ['a****/b', 'x/ab', false],
    ['x/****/.env', 'x/prod.env', true],
    ['****/b', 'x/ab', true],
    ['****/**/b', 'ab', true]
  ] as const)
    assert.deepEqual([covers(f, g), meant(g, f)], [want, want], `${g} on ${f}`)
  let more = 0
  for (const [g, f] of pairs(20_000, 6)) {
    const [now, was] = [covers(f, g), meant(g, f)]
    assert.ok(now || !was, `${g} on ${f}`)
    if (now === was) continue
    more++
    // three stars or more are as good as two, so they may stand for no folder at all, and two `**` in a row are one
    assert.match(g, /\*{3}|\*\*\/\*\*$/, `${g} on ${f}`)
  }
  assert.ok(more > 0)
})

test('where the glob matcher means to differ from the merge review', () => {
  // stars inside a name stay in that name, as in .gitignore; the merge review lets them cross folders
  assert.deepEqual([matches('a**b', 'axb'), covers('axb', 'a**b')], [true, true])
  assert.deepEqual([matches('a**b', 'a/b'), covers('a/b', 'a**b')], [false, true])
})

test('the Lead is told what was left out of the check', () => {
  const files = ['x'.repeat(301), ' ', ...of(52, (i) => `f${i}.ts`)]
  assert.equal(ignoredEntries(files), 3, 'one too long, two too many; a blank one says nothing')
  assert.equal(ignoredEntries(['a.ts']), 0)
  assert.equal(overlapNote([]), '')
  assert.equal(overlapNote([], { ignored: 3 }), '\n3 file entries were left out of the overlap check (more than 50 for a task, or longer than 300 characters).')
  assert.match(overlapNote([], { ignored: 1 }), /1 file entry was left out/)
  assert.match(overlapNote([], { partial: true }), /too much to compare in full, so other overlaps may be missed/)
  assert.match(overlapNote([{ file: 'a.ts', tasks: ['Ada', 'Bo'] }], { ignored: 2, partial: true }), /both own a\.ts[\s\S]*2 file entries[\s\S]*other overlaps/)
})

test('overlaps: 50 entries against 50 is quick, whatever they are', () => {
  quick('plain paths', () => assert.equal(two(of(50, (i) => `src/${i}.ts`), of(50, (i) => `src/${i}.ts`)).length, 50))
  quick('globs', () => assert.equal(two(of(50, (i) => `src/${i}/**/*.ts`), of(50, (i) => `src/${i}/a/b.ts`)).length, 50))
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

test('withinLimits: entries are dropped rather than cut short', () => {
  const got = withinLimits(['x'.repeat(301), ' ', ...of(60, (i) => `f${i}.ts`)])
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
