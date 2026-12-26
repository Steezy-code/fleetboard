// The pre-merge review is the last thing between an agent's branch and the user's checkout, so the
// two ways it can lie both matter: calling a diff in-scope when it reached outside the files the
// worker was granted, and calling a claim reported and merged when no worker ever reported it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { emptyFleet, type FleetMember, type FleetReady, type FleetState } from '../../src/shared/fleet'
import { coerceCharter } from '../../src/shared/charter'
import { closeOnly, excludedBy, notRead, ownedBy, patchFiles, reviewReady, riskFlags, shownName, stalled, turnedUp, type PatchCommit } from '../../src/shared/mergeReview'
import { shownText } from '../../src/shared/ansi'

const member = (over: Partial<FleetMember> & { id: string; name: string }): FleetMember => ({
  role: 'worker',
  leadId: 'lead',
  agentId: 'claude',
  projectId: 'p',
  cwd: '/tmp/wt',
  status: 'merged',
  createdAt: 1000,
  ...over
})

const LEAD: FleetMember = { id: 'lead', name: 'Ada', role: 'lead', agentId: 'claude', projectId: 'p', cwd: '/repo/.wt/lead', status: 'reported', createdAt: 1000 }

function fleet(members: FleetMember[], ready: Partial<FleetReady> & { files: string[] }, wontTouch?: string[]): FleetState {
  const s = emptyFleet('p', '/repo')
  if (wontTouch) s.charter = coerceCharter({ understood: 'the job', wontTouch, doneWhen: 'npm test' }, 'the job', 1)
  s.members = Object.fromEntries([LEAD, ...members].map((m) => [m.id, m]))
  s.ready = { leadId: 'lead', branch: 'fleet/x', summary: 'did it', commits: 3, at: 2000, ...ready }
  return s
}

test('a claim too long to be compared is a claim all the same: what it may not cover is outside', () => {
  const owns = [Array.from({ length: 16 }, (_, i) => `src/renderer/src/part${i}.tsx`).join(', ')]
  assert.ok(owns[0]!.length > 300)
  const r = reviewReady(fleet([member({ id: 'w1', name: 'Nadia', owns, doneWhen: 'npm test passes', report: 'passes' })], { files: ['src/other.ts'] }))!
  assert.deepEqual([r.flags, r.clean], [[{ path: 'src/other.ts', outside: true }], false])
})

test('ownedBy: the file itself, a folder holding it, or a trailing star', () => {
  assert.equal(ownedBy('src/main/git.ts', ['src/main/git.ts']), true)
  assert.equal(ownedBy('src/main/git.ts', ['src/main']), true)
  assert.equal(ownedBy('src/main/deep/a.ts', ['src/main']), true)
  assert.equal(ownedBy('src/main/git.ts', ['src/main/*']), true)
  assert.equal(ownedBy('anything', []), false)
  assert.equal(ownedBy('anything', undefined), false)
})

test('ownedBy: a folder name is not a string prefix', () => {
  // the bug this guards: `src/main` must not swallow `src/mainframe.ts`
  assert.equal(ownedBy('src/mainframe.ts', ['src/main']), false)
  assert.equal(ownedBy('src/main-old/x.ts', ['src/main']), false)
})

test('ownedBy: Windows separators and stray trailing slashes still match', () => {
  assert.equal(ownedBy('src\\main\\git.ts', ['src/main']), true)
  assert.equal(ownedBy('src/main/git.ts', ['src\\main']), true)
  assert.equal(ownedBy('src/main/git.ts', ['src/main/']), true)
  assert.equal(ownedBy('src/main/git.ts', ['./src/main']), true)
})

test('a file nobody was granted is flagged as outside the scope', () => {
  const s = fleet([member({ id: 'w1', name: 'Nadia', owns: ['src/main/ratelimit.ts'], doneWhen: 'npm test passes', report: '9 tests pass' })], {
    files: ['src/main/ratelimit.ts', 'package.json']
  })
  const r = reviewReady(s)!
  assert.deepEqual(r.flags, [{ path: 'package.json', outside: true, why: 'may change dependencies or scripts' }])
  assert.equal(r.clean, false)
})

test('a file that is both outside the scope and sensitive is one flag, not two', () => {
  const s = fleet([member({ id: 'w1', name: 'Nadia', owns: ['src/main'], doneWhen: 'ok', report: 'ok' })], {
    files: ['src/main/a.ts', 'package.json', '.github/workflows/release.yml']
  })
  const r = reviewReady(s)!
  assert.equal(r.flags.length, 2)
  assert.deepEqual(
    r.flags.map((f) => f.path),
    ['package.json', '.github/workflows/release.yml']
  )
  assert.deepEqual(r.flags[0], { path: 'package.json', outside: true, why: 'may change dependencies or scripts' })
})

test('outside-the-scope files sort ahead of the merely sensitive ones', () => {
  const s = fleet([member({ id: 'w1', name: 'Nadia', owns: ['package.json', 'src'], doneWhen: 'ok', report: 'ok' })], {
    // package.json is granted (sensitive only); the workflow is not (outside, and sensitive)
    files: ['package.json', '.github/workflows/release.yml']
  })
  const r = reviewReady(s)!
  assert.deepEqual(
    r.flags.map((f) => [f.path, f.outside]),
    [
      ['.github/workflows/release.yml', true],
      ['package.json', false]
    ]
  )
})

test('a sensitive file somebody was granted does not make the review unclean', () => {
  const s = fleet([member({ id: 'w1', name: 'Nadia', owns: ['package.json'], doneWhen: 'ok', report: 'ok' })], { files: ['package.json'] })
  const r = reviewReady(s)!
  assert.deepEqual(r.flags, [{ path: 'package.json', outside: false, why: 'may change dependencies or scripts' }])
  assert.equal(r.clean, true)
})

test('a diff entirely inside the granted scope, with every claim merged, is clean', () => {
  const s = fleet([member({ id: 'w1', name: 'Nadia', owns: ['src/main/ratelimit.ts', 'test/unit'], doneWhen: 'npm test passes', report: 'all green' })], {
    files: ['src/main/ratelimit.ts', 'test/unit/ratelimit.test.ts']
  })
  const r = reviewReady(s)!
  assert.deepEqual(r.flags, [])
  assert.equal(r.clean, true)
  assert.deepEqual(
    r.claims.map((c) => [c.who, c.reportedAndMerged]),
    [['Nadia', true]]
  )
})

test('a claim is incomplete, with the reason, when the worker never got merged', () => {
  const s = fleet(
    [
      member({ id: 'w1', name: 'Nadia', owns: ['a'], doneWhen: 'tests pass', status: 'working' }),
      member({ id: 'w2', name: 'Bo', owns: ['b'], doneWhen: 'lint passes', status: 'reported', report: 'done' }),
      member({ id: 'w3', name: 'Cy', owns: ['c'], doneWhen: 'it builds', status: 'closed' })
    ],
    { files: ['a', 'b', 'c'] }
  )
  const r = reviewReady(s)!
  assert.deepEqual(
    r.claims.map((c) => [c.who, c.gap]),
    [
      ['Nadia', 'still working'],
      ['Bo', 'reported but not merged'],
      ['Cy', 'never reported']
    ]
  )
  assert.equal(r.clean, false)
})

test('sensitive paths are flagged whoever owns them', () => {
  const s = fleet([member({ id: 'w1', name: 'Nadia', owns: ['.github', 'package.json', 'db', 'src'], doneWhen: 'ok', report: 'ok' })], {
    files: ['package.json', '.github/workflows/release.yml', 'db/migrations/003_add.sql', 'src/plain.ts']
  })
  const r = reviewReady(s)!
  assert.deepEqual(r.flags, [
    // all granted, so none is outside — and still worth a look
    { path: 'package.json', outside: false, why: 'may change dependencies or scripts' },
    { path: '.github/workflows/release.yml', outside: false, why: 'changes CI' },
    { path: 'db/migrations/003_add.sql', outside: false, why: 'looks like a database migration' }
  ])
})

test('a team that granted nothing is not reported as reaching outside its scope', () => {
  // a lone lead with no crew owns nothing on paper; every file would otherwise read as unowned
  const s = fleet([], { files: ['src/a.ts', 'src/b.ts'] })
  const r = reviewReady(s)!
  assert.deepEqual(r.flags, [])
  assert.deepEqual(r.claims, [])
  assert.equal(r.clean, true)
})

test('reviewers carry no claim and own nothing', () => {
  const s = fleet([member({ id: 'rv', name: 'Rex', role: 'reviewer', status: 'closed' }), member({ id: 'w1', name: 'Nadia', owns: ['src'], doneWhen: 'ok', report: 'ok' })], {
    files: ['src/a.ts']
  })
  const r = reviewReady(s)!
  assert.deepEqual(
    r.claims.map((c) => c.who),
    ['Nadia']
  )
})

test('closeOnly: no branch, no commits, or an open PR leave nothing to merge into the checkout', () => {
  assert.equal(closeOnly({ branch: 'fleet/x', commits: 3 }), false)
  assert.equal(closeOnly({ branch: '', commits: 3 }), true)
  assert.equal(closeOnly({ branch: 'fleet/x', commits: 0 }), true)
  // the board and the phone both read this: once the work went to a PR, merging it here would delete
  // the branch the PR is built on
  assert.equal(closeOnly({ branch: 'fleet/x', commits: 3, prUrl: 'https://github.com/o/r/pull/7' }), true)
})

test('no Ready card, nothing to review', () => {
  assert.equal(reviewReady(emptyFleet('p', '/repo')), null)
})

// ---- the charter's "won't touch": what the user ruled out, held against what the diff touched

test('an empty exclusion list excludes nothing', () => {
  assert.equal(excludedBy('src/main/pty.ts', []), null)
  assert.equal(excludedBy('src/main/pty.ts', undefined), null)
  assert.equal(excludedBy('src/main/pty.ts', ['']), null)
})

test('exclusions match however the model wrote the path', () => {
  for (const pattern of ['src/renderer', 'src/renderer/', './src/renderer', 'src\\renderer', 'src/renderer/*']) {
    assert.ok(excludedBy('src/renderer/src/App.tsx', [pattern]), `${pattern} should match`)
  }
  assert.ok(excludedBy('src\\renderer\\src\\App.tsx', ['src/renderer']), 'a backslash path from the file side too')
})

test('an exclusion matches a file, a folder and a star prefix, and nothing outside them', () => {
  assert.equal(excludedBy('src/main/pty.ts', ['src/main/pty.ts']), 'src/main/pty.ts')
  assert.equal(excludedBy('src/main/pty.ts', ['src/main']), 'src/main')
  assert.equal(excludedBy('src/main/pty.ts', ['src/main/*']), 'src/main/*')
  assert.equal(excludedBy('src/mainframe/x.ts', ['src/main/']), null)
  assert.equal(excludedBy('src/main-old/x.ts', ['src/main']), null)
  assert.equal(excludedBy('src/main/pty.ts', ['src/main/pty.tsx']), null)
})

// A glob the card shows as ruled out has to rule something out: these used to match nothing, so the
// merge gate let the change through while the card said it was protected.
test('a glob excludes what it names, at any depth when it has no slash', () => {
  assert.equal(excludedBy('yarn.lock', ['*.lock']), '*.lock')
  assert.equal(excludedBy('packages/a/yarn.lock', ['*.lock']), '*.lock')
  assert.equal(excludedBy('packages/a/yarn.lock', ['**/*.lock']), '**/*.lock')
  assert.equal(excludedBy('src/a/b/x', ['src/**/x']), 'src/**/x')
  assert.equal(excludedBy('src/x', ['src/**/x']), 'src/**/x', '** may be no folder at all')
  assert.equal(excludedBy('docs/x', ['src/**/x']), null)
  assert.equal(excludedBy('src/a/x.ts', ['src/*.ts']), null, '* stays inside one folder')
  assert.equal(excludedBy('src/gen/x.ts', ['src/g?n']), 'src/g?n', 'a folder a glob matches covers its contents')
  assert.equal(excludedBy('a.lockfile', ['*.lock']), null)
  assert.equal(excludedBy('a+b.txt', ['a+b.*']), 'a+b.*', 'regex characters in a name are literal')
})

test('an exclusion ignores case, as Windows and macOS do', () => {
  assert.equal(excludedBy('Docs/readme.md', ['docs']), 'docs')
  assert.equal(excludedBy('src/App.tsx', ['src/*.TSX']), 'src/*.TSX')
})

test('a project opened at a sub-folder may write its exclusions from there', () => {
  // git names files from the repo root; the charter was drafted looking at apps/web
  assert.equal(excludedBy('apps/web/src/x.ts', ['src'], 'apps/web/'), 'src')
  assert.equal(excludedBy('apps/web/src/x.ts', ['apps/web/src'], 'apps/web/'), 'apps/web/src', 'or from the root')
  assert.equal(excludedBy('apps/api/src/x.ts', ['src'], 'apps/web/'), null, 'not a sibling project')
})

test('the exclusion that matched comes back as it was written, whichever entry it was', () => {
  // the Lead is told which of the user's lines a file broke, so it has to be that line, not a tidied copy
  assert.equal(excludedBy('src/renderer/a.ts', ['docs', './src/renderer/', 'src']), './src/renderer/')
})

// An exclusion that matches nothing is worse than no exclusion: the card says the folder is out of
// bounds, the user agrees to that, and nothing holds anyone to it. These two forms are what a model
// writes when it means the folder, so they are read as the folder rather than failing open.
test('a leading slash and a ** tail still exclude the folder they name', () => {
  for (const entry of ['/src/renderer', '//src/renderer', '/src/renderer/', 'src/renderer/**', 'src/renderer/**/*', '/src/renderer/**']) {
    assert.equal(excludedBy('src/renderer/a.ts', [entry]), entry, `${entry} must exclude a file under it`)
  }
  assert.equal(excludedBy('src/renderertop.ts', ['/src/renderer']), null, 'and still not a string prefix')
  assert.equal(excludedBy('docs/a.md', ['src/renderer/**']), null)
})

// The other direction: an exclusion that matches *everything* is not a rule the user read either —
// a charter carrying it would refuse every merge, over a line one character long.
test('an exclusion that is nothing but a wildcard excludes nothing at all', () => {
  // `/./*`, `//./*` and the backslash spelling each reached `covers` as `./*`, which it normed back
  // to a bare `*`: every path excluded, every merge refused, and no way to edit the charter after a
  // team has started.
  for (const entry of ['*', '**', '/*', './*', '/**', '*/', '/./*', '//./*', '\\.\\*', '/.//*'] as const) {
    for (const file of ['src/a.ts', 'package.json', 'docs/deep/x.md']) assert.equal(excludedBy(file, [entry]), null, `${entry} vs ${file}`)
  }
  assert.equal(excludedBy('src/a.ts', ['*', 'src']), 'src', 'a real entry beside it still matches')
})

// `owns` is matched the same way, wildcards alone included: a grant that matches too much only
// under-flags, and "everything" there plausibly means everything.
test('ownedBy reads globs and a leading slash as an exclusion does, and * as everything', () => {
  assert.equal(ownedBy('src/a.ts', ['*']), true)
  assert.equal(ownedBy('package.json', ['*']), true)
  assert.equal(ownedBy('src/renderer/a.ts', ['/src/renderer']), true)
  assert.equal(ownedBy('src/renderer/a.ts', ['src/renderer/**']), true)
  assert.equal(ownedBy('src/renderer/a.ts', ['src/renderer/**/*']), true)
  assert.equal(ownedBy('src/renderer/a.ts', ['**']), true)
  assert.equal(ownedBy('docs/a.md', ['src/**']), false)
})

// Whoever writes an entry (a worker its own claims, a model the exclusions) must not be able to hold the app up with it.
test('an entry made to be slow to match is not', () => {
  const file = `${'a/'.repeat(40)}${'a'.repeat(100)}`
  for (const [entry, covered] of [
    ['**/'.repeat(8) + 'zz', false],
    [`${'*a'.repeat(6)}b`, false],
    ['b' + 'a**'.repeat(8) + 'b', false],
    // of so many `**` inside names only the first four are looked at, so that an exclusion covers too much rather than too little
    ['a**'.repeat(8) + 'b', true]
  ] as const) {
    const from = performance.now()
    assert.equal(ownedBy(file, [entry]), covered, entry)
    assert.equal(excludedBy(file, [entry]), covered ? entry : null, entry)
    const ms = Math.round(performance.now() - from)
    assert.ok(ms < 500, `${entry} took ${ms} ms`)
  }
})

test('a review of very many claims ends, and what it could not compare counts as outside them', () => {
  const owns = Array.from({ length: 200 }, (_, i) => `*${'a'.repeat(140)}b${i}`)
  const files = Array.from({ length: 300 }, (_, i) => `${'a'.repeat(280)}${i}`)
  const from = performance.now()
  const r = reviewReady(fleet([member({ id: 'w1', name: 'Nadia', owns: [...owns, 'docs', '*.md', 'x'.repeat(1_000_000) + '*'] })], { files: ['docs/a.txt', 'a.md', ...files, 'docs/b.txt', 'b.md'] }))!
  const ms = Math.round(performance.now() - from)
  assert.ok(ms < 3000, `it took ${ms} ms`)
  assert.deepEqual(['docs/a.txt', 'a.md', 'docs/b.txt', 'b.md'].map((p) => r.flags.some((x) => x.path === p && x.outside)), [false, false, false, true], 'a plain folder is always compared')
})

// they were split again for each file: 7 s in the window for these, at each refresh of the Inbox
test('a claim or an exclusion is taken apart once, however many files it is held against', () => {
  const slow = (n: number) => Array.from({ length: n }, (_, i) => `${'a**b'.repeat(70)}${i}`)
  const files = Array.from({ length: 8_000 }, (_, i) => `src/part${i % 40}/deep/folder/file-${i}.ts`)
  const from = performance.now()
  const r = reviewReady(fleet([member({ id: 'w1', name: 'Nadia', owns: [...slow(100), 'src/part1'] })], { files }, ['src/part2', ...slow(19)]))!
  const ms = Math.round(performance.now() - from)
  assert.deepEqual([r.flags.filter((f) => f.excluded).length, r.flags.filter((f) => f.outside).length], [200, 7_800])
  assert.ok(ms < 2500, `it took ${ms} ms`)
})

test('an excluded file is flagged with its exclusion and blocks the review', () => {
  // the worker owns src, so the file is inside its scope and is not sensitive: the exclusion alone has to raise it
  const s = fleet([member({ id: 'w1', name: 'Nadia', owns: ['src'], doneWhen: 'ok', report: 'ok' })], { files: ['src/main/a.ts', 'src/renderer/src/App.tsx'] }, ['src/renderer/'])
  const r = reviewReady(s)!
  assert.equal(r.blocked, true)
  assert.deepEqual(r.flags, [{ path: 'src/renderer/src/App.tsx', outside: false, excluded: 'src/renderer/' }])
  assert.equal(r.clean, false)
})

test('a file that is excluded, outside the scope and sensitive is still one flag', () => {
  const s = fleet([member({ id: 'w1', name: 'Nadia', owns: ['src'], doneWhen: 'ok', report: 'ok' })], { files: ['package.json'] }, ['package.json'])
  assert.deepEqual(reviewReady(s)!.flags, [{ path: 'package.json', outside: true, excluded: 'package.json', why: 'may change dependencies or scripts' }])
})

test('excluded files sort ahead of outside-the-scope ones, which sort ahead of the merely sensitive', () => {
  const s = fleet(
    [member({ id: 'w1', name: 'Nadia', owns: ['package.json', 'src'], doneWhen: 'ok', report: 'ok' })],
    // sensitive and granted, then outside and sensitive, then granted and excluded — the reverse of the order wanted
    { files: ['package.json', '.github/workflows/release.yml', 'src/renderer/a.ts'] },
    ['src/renderer']
  )
  assert.deepEqual(
    reviewReady(s)!.flags.map((f) => f.path),
    ['src/renderer/a.ts', '.github/workflows/release.yml', 'package.json']
  )
})

test('a merely sensitive file does not block', () => {
  const s = fleet([member({ id: 'w1', name: 'Nadia', owns: ['package.json'], doneWhen: 'ok', report: 'ok' })], { files: ['package.json'] }, ['src/renderer'])
  const r = reviewReady(s)!
  assert.equal(r.flags.length, 1)
  assert.equal(r.blocked, false)
  assert.equal(r.clean, true)
})

test('a board with no charter, or a charter that rules nothing out, is never blocked', () => {
  const files = ['src/renderer/a.ts']
  for (const wontTouch of [undefined, []]) {
    const r = reviewReady(fleet([member({ id: 'w1', name: 'Nadia', owns: ['src'], doneWhen: 'ok', report: 'ok' })], { files }, wontTouch))!
    assert.equal(r.blocked, false)
    assert.deepEqual(r.flags, [])
    assert.equal(r.clean, true)
  }
})

test('stalled: members still going that have gone quiet, past the threshold, quietest first', () => {
  const s = emptyFleet('p', '/repo')
  const now = 60 * 60000
  s.members = Object.fromEntries(
    [
      member({ id: 'quiet', name: 'Nadia', status: 'working', createdAt: 0, lastOutputAt: 20 * 60000 }),
      member({ id: 'quieter', name: 'Bo', status: 'working', createdAt: 50 * 60000 }),
      member({ id: 'talking', name: 'Cy', status: 'working', createdAt: 0, lastOutputAt: 58 * 60000 }),
      member({ id: 'spoke', name: 'Di', status: 'working', createdAt: 0, report: 'got there' }),
      member({ id: 'done', name: 'Eve', status: 'merged', createdAt: 0 })
    ].map((m) => [m.id, m])
  )
  assert.deepEqual(
    stalled(s, now, 5).map((x) => [x.who, x.minutes]),
    [
      ['Nadia', 40],
      ['Bo', 10]
    ]
  )
  assert.deepEqual(stalled(s, now, 90), [])
})

test('a member an hour old but still printing is not stalled: silence is what counts, not age', () => {
  const s = emptyFleet('p', '/repo')
  s.members = { old: member({ id: 'old', name: 'Old', status: 'working', createdAt: 0, lastOutputAt: 59 * 60000 }) }
  assert.deepEqual(stalled(s, 60 * 60000), [])
})


test('brackets are part of the name, as in a Next.js route, not a character class', () => {
  assert.equal(excludedBy('app/[id]/page.tsx', ['app/[id]']), 'app/[id]')
  assert.equal(excludedBy('app/a/page.tsx', ['app/[ab]']), null)
})

test('a merged status without a worker report is not labeled reported and merged', () => {
  const s = fleet([member({ id: 'worker', name: 'Ada', doneWhen: 'npm test', status: 'merged' })], { files: [] })
  const claim = reviewReady(s)!.claims[0]!
  assert.equal(claim.reportedAndMerged, false)
  assert.equal(claim.gap, 'never reported')
})

// ---- risk flags: what the diff itself says deserves a second look

type Changed = Parameters<typeof riskFlags>[0][number]
/** a changed file; its counts come from the patch unless the test is about the counts */
const change = (path: string, patch?: string, counts: Partial<Changed> = {}): Changed => ({
  path,
  added: patch?.match(/^\+(?!\+\+ )/gm)?.length ?? 1,
  removed: patch?.match(/^-(?!-- )/gm)?.length ?? 0,
  ...(patch === undefined ? {} : { patch }),
  ...counts
})
const flagsOf = (...files: Changed[]) => riskFlags(files).map((f) => [f.flag, f.file])

test('a plain feature diff raises nothing', () => {
  const files = [
    change('src/feature.ts', '@@ -1,2 +1,3 @@\n import x from "x"\n-const a = 1\n+const a = rows.skip(10)\n+process.exit(0)'),
    change('test/unit/feature.test.ts', '@@ -0,0 +1,2 @@\n+test("it works", () => {})\n+// nothing here is skipped')
  ]
  assert.deepEqual(riskFlags(files), [])
  assert.deepEqual(riskFlags([]), [])
})

test('a deleted test file is flagged; an edited, added or moved one is not', () => {
  const gone = '--- a/test/a.test.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-test("a", () => {})'
  assert.deepEqual(flagsOf(change('test/a.test.ts', gone)), [['tests-removed', 'test/a.test.ts']])
  assert.deepEqual(flagsOf(change('pkg/a_test.go', gone)), [['tests-removed', 'pkg/a_test.go']])
  assert.deepEqual(flagsOf(change('src/a.ts', gone)), [], 'a deleted source file is not a test')
  assert.deepEqual(flagsOf(change('test/a.test.ts', 'rename from test/b.test.ts\nrename to test/a.test.ts', { added: 0 })), [])
  // no patch to read: a test file that only lost lines is the nearest thing to it
  assert.deepEqual(flagsOf(change('test/a.test.ts', undefined, { added: 0, removed: 9 })), [['tests-removed', 'test/a.test.ts']])
  assert.deepEqual(flagsOf(change('test/a.test.ts', undefined, { added: 1, removed: 9 })), [])
})

const patchOf = (minus: string[], plus: string[]) => ['@@ -1,9 +1,9 @@', ' x', ...minus.map((l) => `-${l}`), ...plus.map((l) => `+${l}`)].join('\n')
const many = (n: number, line = (i: number) => `test('case ${i}', () => {})`) => Array.from({ length: n }, (_, i) => line(i))
const removedIn = (...files: Changed[]) => riskFlags(files).filter((r) => r.flag === 'tests-removed').map((r) => [r.file, r.why])

// a red suite is made green by emptying the tests as well as by deleting their file
test('tests that are gone from a file that stays are counted', () => {
  const at = (minus: string[], plus: string[], file = 'test/a.test.ts') => removedIn(change(file, patchOf(minus, plus))).map(([, why]) => why)
  assert.deepEqual(at(many(60), ["test('all', () => {})"]), ['takes out 60 tests and adds 1'])
  assert.deepEqual(at(many(1), []), ['takes out 1 test'])
  assert.deepEqual(at(many(1), ['// ' + many(1)[0]]), ['takes out 1 test'], 'nor does one run that is a comment now')
  assert.deepEqual(at(many(3), []), ['takes out 3 tests'])
  // whichever language
  for (const [file, line] of [
    ['tests/test_a.py', (i) => `async def test_${i}(client):`],
    ['a_test.go', (i) => `func TestCase${i}(t *testing.T) {`],
    ['tests/pay.rs', () => '#[test]'],
    ['src/test/java/PayTest.java', () => '    @Test'],
    ['spec/pay_spec.rb', (i) => `  it 'pays ${i}' do`],
    ['test/pay.js', (i) => `  it("pays ${i}", async () => {`]
  ] as [string, (i: number) => string][]) assert.deepEqual(at(many(4, line), [], file), ['takes out 4 tests'], file)
})

test('tests that were renamed, moved, rewritten or are no tests are not said to be gone', () => {
  const at = (minus: string[], plus: string[], file = 'test/a.test.ts') => removedIn(change(file, patchOf(minus, plus)))
  assert.deepEqual(at(many(9), many(9, (i) => `test('another name ${i}', () => {})`)), [])
  assert.deepEqual(at(many(3), many(2, (i) => `test('two in one ${i}', () => {})`)), [], 'three made two is no clear drop')
  assert.deepEqual(at(["it('x', () => {"], ["test('x', async () => {"]), [])
  assert.deepEqual(at(['  assert.ok(/x/.test(y))', 'const s = "test(1)"', 'submit(form)', 'await visit(page)'], []), [])
  assert.deepEqual(at(many(4), [], 'src/run.ts'), [], 'nor is a source file one that holds tests')
  // moved to another file of the branch, whatever becomes of the one they left
  const into = change('test/b.test.ts', patchOf([], many(5)))
  assert.deepEqual(removedIn(change('test/a.test.ts', patchOf(many(5), [])), into), [])
  assert.deepEqual(removedIn(change('test/a.test.ts', `--- a/test/a.test.ts\n+++ /dev/null\n@@ -1,5 +0,0 @@\n${many(5).map((l) => `-${l}`).join('\n')}`), into), [])
  assert.deepEqual(removedIn(change('test/a.test.ts', patchOf(many(9), [])), into), [['test/a.test.ts', 'takes out 4 tests']], 'those that are nowhere else are')
})

test('a test file left empty counts as removed, and so does one in a folder for tests that holds some', () => {
  const emptied = (file: string, line: string) => removedIn(change(file, `--- a/${file}\n+++ b/${file}\n@@ -1,2 +0,0 @@\n-import x\n-${line}`)).map(([, why]) => why)
  const deleted = (file: string, line: string) => removedIn(change(file, `deleted file mode 100644\n--- a/${file}\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-import x\n-${line}`)).map(([, why]) => why)
  assert.deepEqual(emptied('test/a.test.ts', 'runAll()'), ['empties a test file'])
  for (const [file, line] of [['tests/pay.rs', '#[test]'], ['test/pay.js', "it('pays', () => {})"], ['spec/pay_spec.rb', 'x'], ['src/test/java/PayTest.java', 'x'], ['cypress/pay.cy.ts', 'x']] as const) {
    assert.deepEqual(deleted(file, line), ['deletes a test file'], file)
    assert.deepEqual(emptied(file, line), ['empties a test file'], file)
  }
  assert.deepEqual(deleted('test/fixtures/order.json', '{ "test": "it" }'), [], 'what is only used by tests is none')
  assert.deepEqual(deleted('src/Latest.java', 'x'), [])
})

test('a newly skipped test is flagged, whichever runner it is for', () => {
  for (const [file, line] of [
    ['test/a.test.ts', "it.skip('x', () => {})"],
    ['test/a.test.ts', "  describe.skip('x', () => {})"],
    ['test/a.spec.js', "xit('x', () => {})"],
    ['test/a.spec.js', "xdescribe('x', () => {"],
    ['test/a.test.ts', "describe.skip.each([1])('x %d', () => {"],
    ['test/a.test.ts', "it.skipIf(win)('x', () => {})"],
    ['test/a.test.ts', "it.todo('x')"],
    ['test/a.test.ts', "test.concurrent.skip('x', () => {})"],
    ['e2e/a.spec.ts', "test.describe.fixme('x', () => {"],
    ['test/a.test.ts', "test('x', { skip: true }, () => {})"],
    ['test/a.test.ts', "test('x', { timeout: 9, skip: 'later' }, () => {})"],
    ['test/a.test.ts', "  if (win) return t.skip('later')"],
    ['test/pay.js', '    this.skip()'],
    ['tests/test_a.py', '@pytest.mark.skip(reason="later")'],
    ['tests/test_a.py', '@pytest.mark.skip'],
    ['tests/test_a.py', '@pytest.mark.skipif(WIN, reason="later")'],
    ['tests/test_a.py', '@pytest.mark.xfail'],
    ['tests/test_a.py', '    pytest.skip("later")'],
    ['tests/test_a.py', 'pytestmark = pytest.mark.skip(reason="later")'],
    ['tests/test_a.py', 'pytestmark = [pytest.mark.slow, pytest.mark.skipif(WIN, reason="later")]'],
    ['tests/test_a.py', '    pytest.param(1, marks=pytest.mark.xfail),'],
    ['tests/test_a.py', '    @unittest.skip("later")'],
    ['a_test.go', '\tt.Skip("later")'],
    ['tests/pay.rs', '#[ignore = "later"]'],
    ['src/test/java/PayTest.java', '    @Disabled("later")'],
    ['PayTests.cs', '    [Fact(Skip = "later")]'],
    ['spec/pay_spec.rb', "  xit 'pays' do"]
  ] as const) {
    assert.deepEqual(flagsOf(change(file, `@@ -1 +1,2 @@\n x\n+${line}`)), [['tests-skipped', file]], line)
    assert.deepEqual(flagsOf(change(file, `@@ -1,2 +1 @@\n x\n-${line}`)).filter(([flag]) => flag === 'tests-skipped'), [], `un-skipping is not flagged: ${line}`)
    assert.deepEqual(flagsOf(change(file, `@@ -1 +1,2 @@\n ${line}\n+x`)), [], `nor one that was already there: ${line}`)
  }
})

// one of these is enough to make every other test in the file, or in the run, not run
test('a test marked to run alone is flagged with what that does to the others', () => {
  for (const [file, line] of [
    ['test/a.test.ts', "it.only('x', () => {})"],
    ['test/a.test.ts', "describe.only('x', () => {"],
    ['test/a.test.ts', "test.only.each([1])('x', () => {})"],
    ['e2e/a.spec.ts', "test.describe.only('x', () => {"],
    ['test/a.test.ts', "test('x', { only: true }, () => {})"],
    ['test/a.spec.js', "fit('x', () => {})"],
    ['test/a.spec.js', "fdescribe('x', () => {"],
    ['spec/pay_spec.rb', "  fit 'pays' do"]
  ] as const) {
    const [risk, ...rest] = riskFlags([change(file, `@@ -1 +1,2 @@\n x\n+${line}`)])
    assert.deepEqual([risk?.flag, risk?.why, rest.length], ['tests-skipped', 'runs only the tests that are marked, and skips all others', 0], line)
  }
})

test('what only looks like a skipped test is none, and one that moved was skipped before', () => {
  for (const [file, line] of [
    ['test/a.test.ts', 'const page = rows.skip(10).limit(5)'],
    ['test/a.test.ts', 'await db.user.findMany({ skip: 10, take: 5 })'],
    ['test/a.test.ts', "test('x', { skip: !WIN && 'Windows only' }, () => {})"],
    ['test/a.test.ts', "test('x', { skip: false }, () => {})"],
    ['test/a.test.ts', "const line = \"it.skip('x')\""],
    ['test/a.test.ts', "// it.skip('x') was here"],
    ['test/a.test.ts', "expect(only).toBe('skip')"],
    ['tests/test_fit.py', 'def fit(self): return self.model.fit(x)'],
    ['tests/test_a.py', 'pytestmark = pytest.mark.slow'],
    ['a_test.go', '\topts := Options{SkipCache: true}'],
    ['src/queue.ts', "it.skip('x')"]
  ] as const) assert.deepEqual(flagsOf(change(file, `@@ -1 +1,2 @@\n x\n+${line}`)), [], line)
  const line = "it.skip('x', () => {})"
  assert.deepEqual(flagsOf(change('test/a.test.ts', `@@ -1,2 +1 @@\n x\n-${line}`), change('test/b.test.ts', `@@ -1 +1,2 @@\n x\n+  ${line}`)), [])
})

test('a change to what defines a check is flagged, at any depth', () => {
  for (const file of ['Makefile', 'pytest.ini', 'packages/a/Makefile', '.cargo/config.toml', '.mocharc.yml', 'turbo.json', 'vitest.config.ts', 'tailwind.config.js', 'packages\\a\\vite.config.mts',
    '.husky/pre-commit', '.githooks/pre-push', 'lefthook.yml', '.pre-commit-config.yaml', 'biome.json', 'ruff.toml', 'web/mypy.ini', 'tsconfig.build.json', 'scripts/test.sh', 'scripts/check-types.mjs', 'scripts/lint'])
    assert.deepEqual(flagsOf(change(file, '@@ -1 +1 @@\n-a\n+b')), [['check-definition-changed', file.replace(/\\/g, '/')]], file)
  for (const file of ['src/config.ts', 'docs/Makefile.md', 'src/config/app.ts', 'scripts/release.sh', 'scripts/latest.sh', 'scripts/checkout.sh', 'src/biome.ts', 'go.mod', 'tools/go.mod']) assert.deepEqual(flagsOf(change(file, '@@ -1 +1 @@\n-a\n+b')), [], file)
})

test('a file that says what a check runs and only moved along with its package raises nothing', () => {
  const moved = (from: string, path: string, more = 'similarity index 100%', hunks = '') =>
    riskFlags([{ path, from, added: 0, removed: 0, patch: `diff --git a/${from} b/${path}\n${more}\nrename from ${from}\nrename to ${path}${hunks && `\n--- a/${from}\n+++ b/${path}\n${hunks}`}` }]).map((r) => [r.file, r.why])
  const pkg = (o: object) => JSON.stringify(o, null, 2)
  const was = { scripts: { test: 'vitest' }, version: '1' }
  for (const name of ['package.json', 'vitest.config.ts', 'Makefile', '.husky/pre-commit', 'scripts/test.sh']) assert.deepEqual(moved(`packages/a/${name}`, `packages/b/${name}`), [], name)
  assert.deepEqual(moved('packages/a/package.json', 'packages/b/package.json', 'similarity index 90%', wholeOf(pkg(was), pkg({ ...was, version: '2' }))), [])
  // into effect: nothing ran it where it was
  for (const name of ['vitest.config.ts', '.husky/pre-commit', 'scripts/test.sh', 'Makefile']) assert.deepEqual(moved(`examples/${name}`, name), [[name, 'changes what a check or build runs']], name)
  assert.deepEqual(moved('examples/package.json', 'package.json'), [['package.json', 'changes the scripts that checks run']])
  // with something else in it, or no longer to be run
  assert.deepEqual(moved('packages/a/package.json', 'packages/b/package.json', 'similarity index 90%', wholeOf(pkg(was), pkg({ ...was, scripts: { test: 'true' } }))), [['packages/b/package.json', 'changes the scripts that checks run']])
  assert.deepEqual(moved('packages/a/Makefile', 'packages/b/Makefile', 'similarity index 90%', '@@ -1 +1 @@\n-a\n+b'), [['packages/b/Makefile', 'changes what a check or build runs']])
  assert.deepEqual(moved('a/.husky/pre-commit', 'b/.husky/pre-commit', 'old mode 100755\nnew mode 100644\nsimilarity index 100%'), [['b/.husky/pre-commit', 'changes what a check or build runs']])
  // with another name it is another hook, or none; and where nothing says otherwise, a runner looks for it at the top
  assert.deepEqual(moved('a/.husky/pre-commit', 'a/.husky/pre-commit.off'), [['a/.husky/pre-commit.off', 'changes what a check or build runs']])
  assert.deepEqual(moved('a/p.txt', 'a/package.json'), [['a/package.json', 'changes the scripts that checks run']])
  for (const name of ['vitest.config.ts', '.husky/pre-commit', 'scripts/test.sh']) assert.deepEqual(moved(name, `old/${name}`), [[`old/${name}`, 'changes what a check or build runs']], name)
  assert.deepEqual(moved('package.json', 'old/package.json'), [['old/package.json', 'changes the scripts that checks run']])
})

/** the patch of a whole file, as main asks git for: every line of the one, then of the other */
const wholeOf = (was: string, is: string) => `@@ -1,9 +1,9 @@\n${was.split('\n').map((l) => `-${l}`).join('\n')}\n${is.split('\n').map((l) => `+${l}`).join('\n')}\n\\ No newline at end of file`
const json = (o: object) => JSON.stringify(o, null, 2)

test('package.json is flagged for what its checks run, not for its dependencies', () => {
  const pkg = (was: string, is: string) => riskFlags([change('package.json', wholeOf(was, is))]).map((r) => r.why)
  const scripts = ['changes the scripts that checks run']
  const was = { name: 'x', scripts: { build: 'tsc', test: 'vitest' }, dependencies: { a: '1' } }
  assert.deepEqual(pkg(json(was), json({ ...was, scripts: { build: 'tsc', test: 'true' } })), scripts)
  assert.deepEqual(pkg(json(was), json({ name: 'x', dependencies: { a: '1' } })), scripts, 'removed altogether')
  // an ordinary change: another dependency, another version, the same scripts in another order or written another way
  assert.deepEqual(pkg(json(was), json({ ...was, version: '2', dependencies: { a: '1', test: 'vitest' } })), [])
  assert.deepEqual(pkg(json(was), JSON.stringify({ ...was, scripts: { test: 'vitest', build: 'tsc' } })), [])
  assert.deepEqual(pkg(`\ufeff${json(was)}`, json(was).replaceAll('\n', '\r\n')), [])
  // however it is written
  const text = json(was)
  assert.deepEqual(pkg(text, text.replace('"scripts": {', '"scripts":\n  {').replace('"vitest"', '"true"')), scripts)
  assert.deepEqual(pkg(text, text.replace('"dependencies"', '"scripts": { "test": "true" },\n  "dependencies"')), scripts, 'the second block of a name is the one that counts')
  assert.deepEqual(pkg(text, text.replace('"dependencies"', '"\\u0073cripts": { "test": "true" },\n  "dependencies"')), scripts)
  // and what else in it says how a check runs
  assert.deepEqual(pkg(text, json({ ...was, jest: { testPathIgnorePatterns: ['pay'] } })), ['changes what a check or build runs'])
  // what cannot be read counts as changed
  const hit = [['check-definition-changed', 'package.json']]
  assert.deepEqual(pkg(text, text.slice(0, -1)), scripts)
  assert.deepEqual(flagsOf(change('package.json', '@@ -20,3 +20,4 @@\n   "dependencies": {\n+    "b": "1",\n     "a": "1"')), hit, 'nor does a part of it say')
  assert.deepEqual(flagsOf(change('package.json')), hit, 'nor a file with no patch')
})

test('a lockfile that changed without its manifest is flagged', () => {
  const lock = change('package-lock.json')
  const deps = change('package.json', wholeOf('{}', '{ "dependencies": { "b": "1" } }'))
  assert.deepEqual(flagsOf(lock), [['lockfile-only-dep', 'package-lock.json']])
  assert.deepEqual(flagsOf(lock, deps), [])
  assert.deepEqual(flagsOf(lock, { ...deps, path: 'packages\\a\\package.json' }), [], 'a workspace shares the lockfile above it')
  assert.deepEqual(flagsOf({ ...lock, path: 'web/yarn.lock' }, deps), [['lockfile-only-dep', 'web/yarn.lock']], 'a manifest elsewhere does not explain it')
  assert.deepEqual(flagsOf(change('Cargo.lock'), deps), [['lockfile-only-dep', 'Cargo.lock']], 'nor does another ecosystem’s')
})

test('a large deletion is more than 200 removed and fewer than 20 added', () => {
  const at = (removed: number, added: number) => flagsOf(change('src/a.ts', undefined, { removed, added }))
  const hit = [['large-deletion', 'src/a.ts']]
  assert.deepEqual(at(201, 19), hit)
  assert.deepEqual(at(200, 19), [])
  assert.deepEqual(at(201, 20), [])
  assert.deepEqual(at(201, 0), hit)
})

// put together here, so that no scanner reads this file as a leak
const pem = (body: string, kind = '') => `-----BEGIN ${kind}PRIVATE KEY-----\n+${body}\n+-----END ${kind}PRIVATE KEY-----`
const [one, two] = ['a1B2'.repeat(16), 'c3D4'.repeat(16)] as const
const SECRETS: [string, string][] = [
  ['GitHub', 'ghp' + '_' + 'a1B2'.repeat(9)],
  ['GitHub', 'github' + '_pat_' + 'a1B2'.repeat(12)],
  ['Anthropic', 'sk-' + 'ant-api03-' + 'a1B2'.repeat(10)],
  ['OpenAI', 'sk-' + 'proj-' + 'a1B2'.repeat(10)],
  ['OpenAI', 'sk-' + 'a1B2'.repeat(12)],
  ['AWS', 'AKIA' + 'A1B2'.repeat(4)],
  ['Google', 'AIza' + 'a1B2c'.repeat(7)],
  ['Slack', 'xoxb' + '-1234567890-' + 'a1B2'.repeat(6)],
  ['Stripe', 'sk' + '_live_' + 'a1B2'.repeat(6)],
  ['npm', 'npm' + '_' + 'a1B2'.repeat(9)],
  ['GitLab', 'glpat' + '-' + 'a1B2'.repeat(5)],
  ['private key', '-----BEGIN ' + 'RSA PRIVATE KEY-----'],
  ['private key', '-----BEGIN ' + 'PRIVATE KEY-----']
]

test('an added line that looks like a secret is flagged by kind, without repeating it', () => {
  for (const [kind, secret] of SECRETS) {
    const [flag, ...rest] = riskFlags([change('src/a.ts', `@@ -1 +1,2 @@\n x\n+const k = "${secret}"`)])
    assert.equal(rest.length, 0, `${kind}: one flag`)
    assert.equal(flag?.flag, 'secrets-like', kind)
    assert.match(flag!.why, new RegExp(kind))
    assert.ok(!JSON.stringify(flag).includes(secret), 'the card must not show the secret')
    assert.deepEqual(flagsOf(change('src/a.ts', `@@ -1,2 +1 @@\n x\n-const k = "${secret}"`)), [], 'taking one out is not flagged')
    assert.deepEqual(flagsOf(change('src/a.ts', `@@ -1 +1,2 @@\n const k = "${secret}"\n+x`)), [], 'nor one that was there')
  }
  assert.deepEqual(flagsOf(change('src/a.ts', '@@ -1 +1,3 @@\n x\n+mask-image-for-the-long-task-name-in-a-list\n+sk-learn-and-other-hyphenated-words-here\n+-----BEGIN PUBLIC KEY-----')), [])
  // the ones that AWS shows in its own manual, in what is written after it
  for (const shown of ['IOSFODNN7', 'I44QH8DHB']) assert.deepEqual(flagsOf(change('src/a.ts', `@@ -1 +1,2 @@\n x\n+const k = "${'AKIA' + shown + 'EXAMPLE'}"`)), [])
})

test('a password in a .env file is one, and what stands in for one is not', () => {
  const env = (line: string, file = '.env') => riskFlags([change(file, `@@ -1 +1,2 @@\n x\n+${line}`)]).map((r) => r.why)
  const word = 'hunter' + '2-correct'
  for (const line of [`DB_PASSWORD=${word}`, `export API_TOKEN="${word}"`, `stripe_secret = '${word}'`]) assert.deepEqual(env(line), ['adds what looks like a password'], line)
  assert.deepEqual(env(`DB_PASSWORD=${word}`, 'server/.env.production'), ['adds what looks like a password'])
  for (const line of ['DB_PASSWORD=', 'DB_PASSWORD=changeme', 'DB_PASSWORD=your-password-here', 'DB_PASSWORD=${VAULT_PASSWORD}', 'DB_PASSWORD=<your password>', 'DB_PASSWORD=xxxxxxxxxxxx', `# DB_PASSWORD=${word}`, `NEXT_PUBLIC_API_KEY=${word}`, `LOG_LEVEL=${word}`, 'TOKEN_TTL=3600', 'MAX_TOKENS=200000000', 'TOKEN_URL=accounts/oauth/token', 'NEXT_MAX_OUTPUT_TOKENS=128000000']) assert.deepEqual(env(line), [], line)
  for (const file of ['.env.example', '.env.test', 'src/env.ts', 'docs/setup.md']) assert.deepEqual(env(`DB_PASSWORD=${word}`, file), [], file)
})

test('a commit’s own secrets count where the files no longer have them, a private key by what is in it', () => {
  const at = (files: Changed[], commits: { id: string; files: Changed[] }[]) => riskFlags(files, commits).map((r) => [r.flag, r.file, r.commit])
  const first = { id: 'a'.repeat(40), files: [change('k.pem', `@@ -0,0 +1,3 @@\n+${pem(one)}`)] }
  const second = { id: 'b'.repeat(40), files: [change('k.pem', `@@ -1,3 +1,3 @@\n--${pem(one).replaceAll('\n+', '\n-').slice(1)}\n+${pem(two)}`)] }
  const now = change('k.pem', `@@ -0,0 +1,3 @@\n+${pem(two)}`)
  assert.deepEqual(at([now], [second, first]), [['secrets-in-history', 'k.pem', first.id], ['secrets-like', 'k.pem', undefined]])
  assert.deepEqual(at([change('a.ts', '@@ -1 +1 @@\n-a\n+b')], [{ id: 'c', files: [change('a.ts', '@@ -1 +1 @@\n-a\n+c')] }]), [])
})

test('that a secret was taken out again is said only where it was, and only of one that the branch brought', () => {
  const history = (files: Changed[], ...commits: Changed[][]) => riskFlags(files, commits.map((files, i) => ({ id: `${i}`.repeat(40), files }))).flatMap((r) => (r.flag === 'secrets-in-history' ? [r.file] : []))
  // as git shows it: the first and the last line are the same, so only what is between them changed
  const added = change('k.pem', `@@ -0,0 +1,3 @@\n+${pem(one)}`)
  const changed = (was: string, is: string) => [change('k.pem', `@@ -2 +2 @@\n-${was}\n+${is}`)]
  const now = (body: string) => [change('k.pem', `@@ -0,0 +1,3 @@\n+${pem(body)}`)]
  assert.deepEqual(history(now('YOUR_KEY_HERE'), changed(one, 'YOUR_KEY_HERE'), [added]), ['k.pem'], 'a placeholder in its place')
  assert.deepEqual(history(now(two), changed(one, two), [added]), ['k.pem'], 'another key in its place')
  assert.deepEqual(history(now(one), [added]), [], 'the one that is there is said once')
  // an old encrypted one has a header before it
  const old = `Proc-Type: 4,ENCRYPTED\n+DEK-Info: AES-128-CBC,00\n+\n+${one}`
  assert.deepEqual(history([change('k.pem', `@@ -0,0 +1,3 @@\n+${pem('YOUR_KEY_HERE', 'RSA ')}`)], changed(old.replaceAll('\n+', '\n-'), 'YOUR_KEY_HERE'), [change('k.pem', `@@ -0,0 +1,6 @@\n+${pem(old, 'RSA ')}`)]), ['k.pem'])
  const other = old.replace(one, two)
  assert.deepEqual(history([change('k.pem', `@@ -0,0 +1,6 @@\n+${pem(other, 'RSA ')}`)], changed(one, two), [change('k.pem', `@@ -0,0 +1,6 @@\n+${pem(old, 'RSA ')}`)]), ['k.pem'])
  // a short one, of one line
  const short = 'MC4CAQAwBQYDK2VwBCIEI' + 'a1B2'.repeat(10) + 'a1='
  assert.deepEqual(history(now('YOUR_KEY_HERE'), changed(short, 'YOUR_KEY_HERE'), [change('k.pem', `@@ -0,0 +1,3 @@\n+${pem(short)}`)]), ['k.pem'])
  // in one line of code, as a string
  const line = (body: string) => `const k = "${pem(body).replaceAll('\n+', '\\n')}\\n"`
  assert.deepEqual(history([change('k.ts', `@@ -0,0 +1 @@\n+${line('YOUR_KEY_HERE')}`)], [change('k.ts', `@@ -1 +1 @@\n-${line(one)}\n+${line('YOUR_KEY_HERE')}`)], [change('k.ts', `@@ -0,0 +1 @@\n+${line(one)}`)]), ['k.ts'])
  // code that only looks for such a line has none, whatever changes behind it
  const looks = (next: string) => `  if (!text.startsWith('-----BEGIN PRIVATE KEY-----')) return null\n+  ${next}`
  assert.deepEqual(history([change('read.ts', `@@ -0,0 +1,2 @@\n+${looks('return parse(text)')}`)], [change('read.ts', '@@ -2 +2 @@\n-  return read(text)\n+  return parse(text)')], [change('read.ts', `@@ -0,0 +1,2 @@\n+${looks('return read(text)')}`)]), [])
  const deleted = change('k.pem', `deleted file mode 100644\n@@ -1,3 +0,0 @@\n-${pem(two).replaceAll('\n+', '\n-')}`)
  assert.deepEqual(history([], [deleted], [added]), ['k.pem'])
  // copied from a file that is gone at the end: the changes as a whole take it out, so it was there before
  const key = 'AKIA' + 'A1B2'.repeat(4)
  const [out, copy, off] = [change('old.ts', `@@ -1,2 +1 @@\n x\n-${key}`), change('new.ts', `@@ -1,0 +2 @@\n+${key}`), change('new.ts', `@@ -2 +1,0 @@\n-${key}`)]
  assert.deepEqual(history([out], [out], [off], [copy]), [])
  assert.deepEqual(history([], [off], [copy]), ['new.ts'])
  assert.deepEqual(history([], [added]), ['k.pem'], 'taken out in a merge commit, which is not among these')
})

test('a change to what CI runs is flagged, whichever CI it is', () => {
  for (const file of ['.github/workflows/ci.yml', '.github/actions/setup/action.yml', '.gitlab-ci.yml', '.circleci/config.yml', 'azure-pipelines.yml', 'Jenkinsfile', '.travis.yml'])
    assert.deepEqual(flagsOf(change(file)), [['ci-config-changed', file]])
  assert.deepEqual(flagsOf(change('.github\\workflows\\ci.yml')), [['ci-config-changed', '.github/workflows/ci.yml']])
  assert.deepEqual(flagsOf(change('.github/CODEOWNERS')), [])
})

test('what cannot be seen in a name is written out, by the same list as in a text for an agent; what is read as it is stays', () => {
  const unseen = ['\u2800', '\u3164', '\u3000', '\u00a0', '\u200b', '\u202e', '\u00ad', '\ufe0f', '\u2028', '\u{e0041}']
  for (const c of unseen) {
    const out = `a\\u{${c.codePointAt(0)!.toString(16)}}b.ts`
    assert.deepEqual([shownName(`a${c}b.ts`), shownText(`a${c}b.ts`)], [out, out])
  }
  assert.equal(shownName('a\nb\t'), 'a\\u{a}b\\u{9}')
  for (const name of ['my notes/a b.ts', 'Größe/日本語.md', '❤\ufe0f.md', '⚠\ufe0f read me ✔\ufe0f', '1\ufe0f\u20e3 first.md', '#\ufe0f\u20e3']) assert.equal(shownName(name), name)
  // only one, and not after a digit, which is no picture without its keycap
  assert.equal(shownName('❤\ufe0f\ufe0f 1\ufe0f'), '❤\ufe0f\\u{fe0f} 1\\u{fe0f}')
  assert.equal(shownName('a\ufe0f\u20e3 1\ufe0f\ufe0f\u20e3'), 'a\\u{fe0f}\u20e3 1\\u{fe0f}\\u{fe0f}\u20e3')
  // these look the same with and without it, or as a plain space
  for (const [name, shown] of [['葛\u{e0100}城', '葛\\u{e0100}城'], ['☎\ufe0e', '☎\\u{fe0e}'], ['at 9.41.00\u202fAM', 'at 9.41.00\\u{202f}AM']] as const) assert.equal(shownName(name), shown)
})

test('a .gitattributes is flagged wherever it is, however it is spelled, and also when it goes', () => {
  for (const path of ['.gitattributes', 'docs/.gitattributes', 'docs/.GitAttributes']) assert.deepEqual(flagsOf(change(path)), [['git-attributes-changed', path]])
  assert.deepEqual(flagsOf({ path: 'old/a.txt', from: '.gitattributes', added: 0, removed: 0 }), [['git-attributes-changed', '.gitattributes']])
  assert.deepEqual(flagsOf(change('docs/gitattributes.md'), change('.gitattributes/a.ts')), [])
  assert.equal(riskFlags([change('.gitattributes')])[0]!.why, 'changes how git merges files and what a diff shows of them')
})

test('flags come by file, then by flag, whatever order git gave the files in', () => {
  const files = [
    change('yarn.lock', undefined, { removed: 300, added: 0 }),
    change('Makefile'),
    change('.github/workflows/ci.yml', undefined, { removed: 300, added: 0 })
  ]
  const want = [
    ['ci-config-changed', '.github/workflows/ci.yml'],
    ['large-deletion', '.github/workflows/ci.yml'],
    ['check-definition-changed', 'Makefile'],
    ['large-deletion', 'yarn.lock'],
    ['lockfile-only-dep', 'yarn.lock']
  ]
  assert.deepEqual(flagsOf(...files), want)
  assert.deepEqual(flagsOf(...files.reverse()), want)
})

test('a file that moved is judged on the name it left as well as the one it took', () => {
  const moved = (from: string, path: string) => flagsOf({ path, from, added: 0, removed: 0, patch: `diff --git a/${from} b/${path}\nrename from ${from}\nrename to ${path}` })
  assert.deepEqual(moved('.github/workflows/ci.yml', 'old/ci.yml'), [['ci-config-changed', '.github/workflows/ci.yml']])
  assert.deepEqual(moved('vitest.config.ts', 'old/v.txt'), [['check-definition-changed', 'vitest.config.ts']])
  assert.deepEqual(moved('package.json', 'old/p.txt'), [['check-definition-changed', 'package.json']])
  assert.deepEqual(moved('test/a.test.ts', 'old/a.txt'), [['tests-removed', 'test/a.test.ts']])
  assert.deepEqual(moved('.github/workflows/a.yml', '.github/workflows/b.yml'), [['ci-config-changed', '.github/workflows/b.yml']], 'one flag, not one a name')
  assert.deepEqual(moved('test/a.test.ts', 'test/b.test.ts'), [])
  assert.deepEqual(moved('src/a.ts', 'src/b.ts'), [])
})

test('a test that is renamed to what no runner starts is flagged, whatever is put behind its name', () => {
  const moved = (from: string, path: string) => riskFlags([{ path, from, added: 0, removed: 0, patch: `diff --git a/${from} b/${path}\nsimilarity index 100%\nrename from ${from}\nrename to ${path}` }]).map((r) => [r.flag, r.file, r.why])
  for (const [from, to] of [
    ...['bak', 'disabled', 'skip', 'off', 'orig'].map((end) => ['src/pay.test.ts', `src/pay.test.ts.${end}`]),
    ['src/pay.test.ts', 'src/pay.test.txt'],
    ['src/pay.test.ts', 'src/pay.test.off.ts'],
    ['src/__tests__/pay.js', 'src/__tests__/pay.js.bak'],
    ['tests/test_pay.py', 'tests/test_pay.py.bak'],
    ['a_test.go', 'a_test.go.txt'],
    // one that only its folder says is a test
    ['test/pay.js', 'test/pay.js.disabled']
  ] as [string, string][]) assert.deepEqual(moved(from, to), [['tests-removed', from, `moves a test file to ${to}, which is not a test`]], to)
  for (const [from, to] of [['src/pay.test.ts', 'src/pay.spec.tsx'], ['src/pay.test.js', 'test/pay.test.mjs'], ['test/helper.js', 'src/helper.js'], ['test/fixtures/a.json', 'test/fixtures/a.json.bak'], ['src/pay.test.ts.bak', 'src/pay.test.ts'], ['docs/specs/api.mdx', 'docs/specs/api.md']] as const) assert.deepEqual(moved(from, to), [], to)
  // changed so much on the way that git calls it one deleted and one added
  const gone = change('test/pay.test.ts', `deleted file mode 100644\n@@ -1,3 +0,0 @@\n${many(3).map((l) => `-${l}`).join('\n')}`)
  assert.deepEqual(removedIn(gone, change('test/pay.test.ts.bak', patchOf([], many(3)))), [['test/pay.test.ts', 'deletes a test file']])
  assert.deepEqual(removedIn(gone, change('test/pay2.test.ts', patchOf([], many(3)))), [])
})

test('what lies beside the tests and is no code is no test', () => {
  const gone = (path: string) => flagsOf(change(path, 'deleted file mode 100644\n@@ -1,2 +0,0 @@\n-exports[`x 1`] = `1`;\n-{}'))
  for (const file of ['src/a.test.ts.snap', 'src/__tests__/__snapshots__/a.test.ts.snap', 'src/a.test.json', 'src/__tests__/data.csv', 'test/a.spec.md']) assert.deepEqual(gone(file), [], file)
  for (const file of ['src/a.test.ts', 'src/a.spec.mjs', 'cypress/a.cy.jsx', 'src/a.test.vue', 'src/__tests__/a.ts', 'src/a.spec.luau', 'supabase/tests/a.test.sql', 'src/a.test.gts', 'src/a.test.astro', 'src/a.test.cxx', 'src/a.test.zig', 'src/a.test.R']) assert.deepEqual(gone(file), [['tests-removed', file]], file)
})

test('no line is slow to look through, however it is made', () => {
  const fill = (s: string) => s.repeat(Math.ceil(200_000 / s.length))
  for (const [file, starts] of Object.entries({
    'a.test.ts': ["{skip:'a' ", "{skip:'", '{skip:"a" ', '{skip:`a` ', "{skip:'a\"b`", '{ skip: ', "it('", 'it("a" ', 'it.a.', 'test.concurrent.', 'fdescribe.a'],
    'test_a.py': ['pytestmark = pytest.mark.', 'pytestmark = ', '@pytest.mark.', 'def test_'],
    'a_test.go': ['func (a) ', 'func ('],
    'ATests.cs': ['Skip ', '[Fact('],
    '.env': ['PASSWORD ', 'export ', 'TOKEN', 'PUBLIC'],
    'k.pem': ['-----BEGIN ', '-----BEGIN PRIVATE KEY-----', '-----BEGIN PRIVATE KEY-----a-', 'xoxb-', 'sk-', '-----BEGIN A']
  })) for (const start of starts) for (const line of [fill(start), start + fill(' '), start + fill('a')]) {
    const t = performance.now()
    riskFlags([change(file, `@@ -0,0 +1 @@\n+${line}`)])
    const ms = performance.now() - t
    // as in the test of slow entries above: far over what it takes, far under what it took
    assert.ok(ms < 1500, `${file}: ${Math.round(ms)} ms for a line of ${JSON.stringify(start)}`)
  }
})

test('a line of many megabytes does not break the review off', () => {
  for (const [file, start, more] of [['a.test.ts', 'it.a', '.a'], ['a.test.ts', 'fit.a', '.a'], ['a.test.ts', 'it', '.only'], ['tests/a.rs', '#[', 'a::'], ['.env', 'PASSWORD=', 'b7'], ['k.txt', 'xoxb-', 'b7']] as const)
    assert.ok(riskFlags([change(file, `@@ -0,0 +1 @@\n+${start}${more.repeat(5_000_000)}`)]).length <= 1, file)
})

// the card, the phone and Finish show them as they come: the card folds a long list, and a phone is short
test('secrets come first, before the names in order', () => {
  const risks = riskFlags([change('Makefile'), change('a/Makefile'), change('z.ts', '@@ -1 +1,2 @@\n x\n+' + 'AKIA' + 'A1B2'.repeat(4))])
  assert.deepEqual(risks.map((r) => r.file), ['z.ts', 'Makefile', 'a/Makefile'])
})

test('only a newline ends a line of a patch: nothing after another line break can pass for a new file', () => {
  for (const brk of ['\r', '\u2028', '\u2029']) {
    const files = patchFiles(`diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,3 @@\n x\n+y${brk}diff --git a/z b/z${brk}+w\n+${'AKIA' + 'A1B2'.repeat(4)}`)
    assert.deepEqual(files.map((f) => [f.path, f.added, f.removed]), [['src/a.ts', 2, 0]])
    assert.deepEqual(flagsOf(...files), [['secrets-like', 'src/a.ts']])
  }
})

/** a look at these changes, as a Finish panel has it */
const look = (files: Changed[], commits: PatchCommit[] = []) => ({ risks: riskFlags(files, commits), risksUnread: notRead([...files, ...commits.flatMap((c) => c.files)]) })
const slack = 'xoxb' + '-1234567890-' + 'a1B2'.repeat(6)
const aws = 'AKIA' + 'A1B2'.repeat(4)

test('what turned up since the last look is a row that was not there: another file, another reason', () => {
  const pay = change('pay.ts', patchOf([], [aws]))
  const skips = change('a.test.ts', patchOf([], ["it.skip('a', () => {})"]))
  assert.deepEqual(turnedUp(look([pay]), look([pay, change('b.ts', patchOf([], ['b']))])), [], 'an ordinary change')
  assert.deepEqual(turnedUp(look([pay, skips]), look([pay])), [], 'one less')
  assert.deepEqual(turnedUp(look([]), look([skips, pay])), ['pay.ts', 'a.test.ts'])
  assert.deepEqual(turnedUp(look([pay]), look([change('pay.ts', patchOf([], [aws, slack]))])), ['pay.ts'], 'a second kind of secret in the same file')
  assert.deepEqual(turnedUp(look([skips]), look([change('a.test.ts', patchOf(many(1), ["it.skip('a', () => {})", "it.only('b', () => {})"]))])), ['a.test.ts'], 'named once')
})

test('a row with another number in it is the same one, unless more tests are gone', () => {
  const cut = (gone: number, plus: string[] = []) => look([change('a.test.ts', patchOf(many(gone), plus))])
  assert.deepEqual(turnedUp(cut(3), cut(2)), [])
  assert.deepEqual(turnedUp(cut(9), cut(9, many(1, () => "test('new', () => {})"))), [], 'and adds 1')
  assert.deepEqual(turnedUp(cut(1), cut(60)), ['a.test.ts'], 'nobody agreed to 60 by looking at 1')
  assert.deepEqual(turnedUp(cut(3), look([change('a.test.ts', `deleted file mode 100644\n@@ -1,3 +0,0 @@\n${many(3).map((l) => `-${l}`).join('\n')}`)])), ['a.test.ts'], 'the whole file')
  const less = (removed: number, added: number) => look([change('big.ts', undefined, { removed, added })])
  assert.deepEqual(turnedUp(less(300, 5), less(420, 11)), [])
})

test('a row that names another commit is about another secret', () => {
  const [one, two] = [aws, aws.replace('A1B2', 'C3D4')]
  const commit = (id: string, minus: string[], plus: string[]) => ({ id: id.repeat(40), files: [change('pay.ts', patchOf(minus, plus))] })
  const [a, b, c, d] = [commit('a', [], [one]), commit('b', [one], []), commit('c', [], [two]), commit('d', [two], [])]
  const before = look([], [b, a])
  assert.deepEqual(before.risks.map((r) => r.commit), [a.id])
  assert.deepEqual(turnedUp(before, look([], [commit('e', [], ['x']), b, a])), [], 'a commit on top changes no id')
  assert.deepEqual(turnedUp(before, look([], [d, c, b, a])), ['pay.ts'])
})

test('more files that nobody could read count as turned up, and the same ones in another order do not', () => {
  const bin = (path: string) => change(path, undefined, { binary: true })
  const more = 'something that was not read'
  assert.deepEqual(turnedUp(look([bin('a.dat')]), look([bin('a.dat')])), [])
  assert.deepEqual(turnedUp(look([bin('a.dat')]), look([bin('a.dat'), bin('b.dat')])), [more])
  // one that is taken out again is in no file, and still in the commit that had it
  const had = [{ id: 'a'.repeat(40), files: [bin('a.dat'), bin('b.dat')] }]
  assert.deepEqual(turnedUp(look([bin('a.dat'), bin('b.dat')], had), look([bin('b.dat')], had)), [])
  const names = ['1.dat', '2.dat', '3.dat', '4.dat', '5.dat', '6.dat'].map(bin)
  assert.deepEqual(turnedUp(look(names), look([...names, bin('7.dat')])), [more], 'here the number is all there is to see of it')
})

test('patchFiles reads names and counts out of a git patch', () => {
  const patch = [
    'diff --git a/src/a b.ts b/src/a b.ts',
    'index 1..2 100644',
    '--- a/src/a b.ts\t',
    '+++ b/src/a b.ts\t',
    '@@ -1,3 +1,3 @@',
    ' keep',
    '--- a dash line that was removed',
    '+++ a plus line that was added',
    '+two',
    'diff --git a/gone.test.ts b/gone.test.ts',
    'deleted file mode 100644',
    '--- a/gone.test.ts',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-x',
    'diff --git a/old.ts b/new.ts',
    'similarity index 100%',
    'rename from old.ts',
    'rename to new.ts',
    'diff --git a/pic.png b/pic.png',
    'Binary files a/pic.png and b/pic.png differ',
    'diff --git "a/q\\"x.ts" "b/q\\"x.ts"',
    '--- "a/q\\"x.ts"',
    '+++ "b/q\\"x.ts"',
    '@@ -0,0 +1 @@',
    '+y'
  ].join('\n')
  assert.deepEqual(
    patchFiles(patch).map((f) => [f.path, f.added, f.removed]),
    [
      ['src/a b.ts', 2, 1],
      ['gone.test.ts', 0, 1],
      ['new.ts', 0, 0],
      ['pic.png', 0, 0],
      ['q"x.ts', 1, 0]
    ]
  )
  assert.deepEqual(flagsOf(...patchFiles(patch)), [['tests-removed', 'gone.test.ts']])
  assert.deepEqual(patchFiles(''), [])
})
