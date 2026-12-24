// Pausing a console: which processes get frozen, in which order, and what is known of it afterwards. The
// tree is walked by hand, parents first, and again until nothing new turns up: the list is older than the
// freeze. What was frozen is kept, and Resume thaws exactly that, children first.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// suspendTree writes its script under FLEETBOARD_HOME, which paths.ts reads as it loads: not the user's
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-suspend-'))
process.env.FLEETBOARD_HOME = home
const { freezeTrees, thawTrees, freezePosix, thawPosix, parsePs, treeOf } = await import('../../src/main/suspend')
const tree = (root: number) => ({ root, held: [] as number[] })
const freeze = (t: ReturnType<typeof tree>) => freezeTrees([t])[0]!
const thaw = (t: ReturnType<typeof tree>) => thawTrees([t])[0]!

const started: ChildProcess[] = []
after(() => {
  // the tree, since a child of a killed process lives on here; /F ends a frozen one too
  for (const p of started) {
    try {
      execFileSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore' })
    } catch {
      /* already gone */
    }
  }
  fs.rmSync(home, { recursive: true, force: true })
})

/** ppid → pid, as Win32_Process reports them (unordered, and with the rest of the machine in it). */
const rows = [
  { pid: 100, ppid: 1 },
  { pid: 200, ppid: 100 },
  { pid: 300, ppid: 100 },
  { pid: 400, ppid: 200 },
  { pid: 500, ppid: 1 },
  { pid: 600, ppid: 500 }
]

test('the tree is the root and everything under it, parents before children', () => {
  assert.deepEqual(treeOf(rows, 100), [100, 200, 300, 400])
})

test('nothing outside the tree is touched', () => {
  assert.ok(!treeOf(rows, 100).includes(500), 'a sibling tree')
  assert.ok(!treeOf(rows, 100).includes(600), "a sibling's child")
  assert.ok(!treeOf(rows, 100).includes(1), 'the parent of the root')
})

test('a leaf is just itself, and an unknown pid is still itself', () => {
  assert.deepEqual(treeOf(rows, 400), [400])
  assert.deepEqual(treeOf(rows, 999), [999], 'a process that ended between the walk and now')
})

test('a cycle in what the system reported cannot hang the walk', () => {
  const bad = [
    { pid: 10, ppid: 11 },
    { pid: 11, ppid: 10 }
  ]
  assert.deepEqual(treeOf(bad, 10), [10, 11])
})

test('a pid that is its own parent cannot hang the walk', () => {
  assert.deepEqual(treeOf([{ pid: 7, ppid: 7 }], 7), [7])
})

test('pid 0 is never in a tree: it is not a process anything may be suspended through', () => {
  assert.deepEqual(
    treeOf(
      [
        { pid: 0, ppid: 0 },
        { pid: 5, ppid: 0 }
      ],
      0
    ),
    []
  )
  assert.deepEqual(treeOf(rows, 0), [])
})

test('a process older than the one holding its parent’s pid is not its child', () => {
  // its real parent ended; Windows kept the id on it and gave that pid to a process in this tree
  const rows = [
    { pid: 100, ppid: 1, born: 50 },
    { pid: 200, ppid: 100, born: 60 },
    { pid: 700, ppid: 200, born: 10 }
  ]
  assert.deepEqual(treeOf(rows, 100), [100, 200], 'the stranger is left running')
  assert.deepEqual(treeOf([...rows, { pid: 300, ppid: 200, born: 60 }], 100), [100, 200, 300], 'one started the same moment is a child')
})

// ---------------------------------------------------------------- the real thing, on Windows

const scriptFile = path.join(home, 'hooks', 'fb-suspend.ps1')
const windows = { skip: process.platform !== 'win32' }
const ps = (command: string) => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', windowsHide: true, timeout: 30_000 })
/** What each thread of a process is waiting for ('' for one that is not waiting). */
const waits = (pid: number) =>
  ps(`Get-Process -Id ${pid} | % Threads | % { "[$($_.WaitReason)]" }`)
    .trim()
    .split(/\r?\n/)
    .map((l) => /^\[(.*)\]$/.exec(l)![1]) // throws for a process that is gone: it is neither frozen nor running
const frozen = (pid: number) => waits(pid).every((w) => w === 'Suspended')
const running = (pid: number) => waits(pid).every((w) => w !== 'Suspended')

const quiet = { stdio: 'ignore', windowsHide: true } as const
const idle = () => {
  const p = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], quiet)
  started.push(p)
  return p.pid!
}
/** Node running this, which prints one line of JSON once it is set up. */
const said = async (code: string) => {
  const p = spawn(process.execPath, ['-e', `const { spawn } = require('node:child_process'); const fs = require('node:fs'); const node = (code, stdio = 'ignore') => spawn(process.execPath, ['-e', code], { stdio, windowsHide: true }); const idle = 'setInterval(() => {}, 1000)'; ${code}; setInterval(() => {}, 1000)`], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
  started.push(p)
  return { pid: p.pid!, first: JSON.parse(await new Promise<string>((resolve) => p.stdout!.once('data', (d) => resolve(String(d))))) }
}
/** Run with the shipped script changed: what it meets on some machine cannot be arranged on this one. */
async function withScript(from: string, to: string, run: () => Promise<void>) {
  // the first call writes it, and it is not written again
  const t = tree(0x3ffffffc)
  await freeze(t)
  const script = fs.readFileSync(scriptFile, 'utf8')
  assert.equal(script.split(from).length, 2, from)
  fs.writeFileSync(scriptFile, script.replace(from, () => to))
  try {
    await run()
  } finally {
    fs.writeFileSync(scriptFile, script)
  }
}
const REFUSES = (pid: number) => ['if (h == IntPtr.Zero)', `if (suspend && pid == ${pid}) return 2;\n    if (h == IntPtr.Zero)`] as const

test('suspend then resume in quick succession leaves the tree running', windows, async () => {
  const t = tree(idle())
  // a suspend that did nothing would leave it running as well
  assert.equal(await freeze(t), 'ok')
  assert.ok(frozen(t.root), `suspend froze it: ${waits(t.root)}`)
  assert.equal(await thaw(t), true)
  assert.ok(running(t.root), `resume thawed it: ${waits(t.root)}`)

  // side by side, the two land in the wrong order only some of the time: a suspend slower than a whole
  // resume makes it every time
  await withScript("$ErrorActionPreference = 'Stop'", "$ErrorActionPreference = 'Stop'\nif ($Action -eq 'suspend') { Start-Sleep -Seconds 3 }", async () => {
    await Promise.all([freeze(t), thaw(t)])
  })
  assert.ok(running(t.root), `it runs again: ${waits(t.root)}`)
})

test('a process older than its recorded parent is not suspended', windows, async () => {
  // Windows gives out pids as it likes, so a reused one cannot be arranged: the processes, their pids
  // and their parents are real, and only the stranger's start time is reported as before its parent's
  const root = await said('console.log(JSON.stringify([node(idle).pid, node(idle).pid]))')
  const [child, stranger] = root.first as [number, number]
  const processes = `CimCmdlets\\Get-CimInstance Win32_Process | % { [pscustomobject]@{ ProcessId = $_.ProcessId; ParentProcessId = $_.ParentProcessId; CreationDate = $(if ($_.ProcessId -eq ${stranger}) { $_.CreationDate.AddDays(-1) } else { $_.CreationDate }) } }`

  const rows = JSON.parse(ps(`${processes} | ? { $_.CreationDate } | % { @{ pid = $_.ProcessId; ppid = $_.ParentProcessId; born = $_.CreationDate.Ticks } } | ConvertTo-Json -Compress`)) as { pid: number; ppid: number; born: number }[]
  assert.equal(rows.find((r) => r.pid === stranger)?.ppid, root.pid, 'recorded as a child of the root')
  assert.ok(treeOf(rows, root.pid).includes(child))
  assert.ok(!treeOf(rows, root.pid).includes(stranger))

  // the script walks the tree itself, so what it does is what counts: the same rows, through a function
  // that stands in for the cmdlet
  await withScript("$ErrorActionPreference = 'Stop'", `$ErrorActionPreference = 'Stop'\nfunction Get-CimInstance { ${processes} }`, async () => {
    assert.equal(await freeze(tree(root.pid)), 'ok')
  })
  assert.ok(frozen(root.pid), 'the root is frozen')
  assert.ok(frozen(child), 'its own child is frozen')
  assert.ok(running(stranger), 'the stranger is not')
})

test('several consoles are frozen in one run, and one that is gone is reported as ended', windows, async () => {
  const ts = [tree(idle()), tree(0x3ffffffc), tree(idle())]
  assert.deepEqual(await Promise.all(freezeTrees(ts)), ['ok', 'ended', 'ok'])
  assert.ok(frozen(ts[0]!.root) && frozen(ts[2]!.root))
  assert.deepEqual(ts[1]!.held, [])
  assert.deepEqual(await Promise.all(thawTrees(ts)), [true, true, true])
  assert.ok(running(ts[0]!.root) && running(ts[2]!.root))
})

test('one process that will not freeze leaves the rest frozen, and Resume brings all of it back', windows, async () => {
  const { pid, first: child } = await said('console.log(node(idle).pid)')
  const t = tree(pid)
  // a process we may not open cannot be made without an administrator: the shipped script, told that of the child
  await withScript(...REFUSES(child), async () => {
    assert.equal(await freeze(t), 'partial')
    assert.ok(frozen(pid), 'the agent itself is stopped')
    assert.ok(running(child))
    // pressed again: Windows counts freezes, and one Resume has to undo both
    assert.equal(await freeze(t), 'partial')
  })
  assert.equal(await thaw(t), true, 'the one that never froze is no failure')
  assert.ok(running(pid), `${waits(pid)}`)
  assert.ok(running(child))
})

test('a root that will not freeze is a failure, and nothing under it is frozen', windows, async () => {
  const { pid, first: child } = await said('console.log(node(idle).pid)')
  const t = tree(pid)
  await withScript(...REFUSES(pid), async () => assert.equal(await freeze(t), 'failed'))
  assert.deepEqual(t.held, [])
  assert.ok(running(pid) && running(child))
})

test('a child whose parent ended after it was frozen is thawed with the rest', windows, async () => {
  // detached: Node ends its other children along with itself
  const root = await said("const mid = node(\"console.log(require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true, detached: true }).pid); setInterval(() => {}, 1000)\", ['ignore', 'pipe', 'ignore']); mid.stdout.once('data', (d) => console.log(JSON.stringify([mid.pid, Number(d)])))")
  const [mid, orphan] = root.first as [number, number]
  try {
    const t = tree(root.pid)
    // between the listing and its freeze, the one in the middle ends
    await withScript('foreach ($t in $left) {', `if ($pass -eq 1) { Stop-Process -Force -Id ${mid}; Start-Sleep -Milliseconds 300 }\n  foreach ($t in $left) {`, async () => {
      assert.equal(await freeze(t), 'ok', 'one that ended is no failure')
    })
    assert.ok(frozen(orphan))
    assert.equal(await thaw(t), true)
    assert.ok(running(orphan), 'no longer reachable from the root, and still thawed')
  } finally {
    process.kill(orphan)
  }
})

test('a process started after the first listing is frozen too', windows, async () => {
  const flag = path.join(home, 'listed')
  const born = path.join(home, 'born')
  const { pid } = await said(`const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(flag)})) { clearInterval(t); fs.writeFileSync(${JSON.stringify(born)}, String(node(idle).pid)) } }, 20); console.log(1)`)
  const t = tree(pid)
  await withScript('foreach ($t in $left) {', `if ($pass -eq 1) { [IO.File]::WriteAllText('${flag}', ''); while (-not (Test-Path '${born}')) { Start-Sleep -Milliseconds 50 }; Start-Sleep -Milliseconds 200 }\n  foreach ($t in $left) {`, async () => {
    assert.equal(await freeze(t), 'ok')
  })
  const late = Number(fs.readFileSync(born, 'utf8'))
  assert.ok(frozen(late))
  assert.equal(await thaw(t), true)
  assert.ok(running(late))
})

test('a tree not seen to be complete within the passes is reported as partial', windows, async () => {
  const t = tree(idle())
  await withScript('$pass -le 3', '$pass -le 1', async () => assert.equal(await freeze(t), 'partial'))
  assert.ok(frozen(t.root))
  assert.equal(await thaw(t), true)
})

test('a run cut off partway keeps what it said: whole, in doubt, and never touched', windows, async () => {
  const ts = [tree(idle()), tree(idle()), tree(idle())]
  const [whole, doubtful, untouched] = ts.map((t) => t.root) as [number, number, number]
  // like the timeout: ended from outside, with the first one's verdict out and the second one's not
  await withScript('foreach ($t in $left) {', `if ($pass -eq 2) { $left = @($left[0]) }\n  foreach ($t in $left) {\n    if ($t.root -eq ${untouched}) { continue }`, async () => {
    const script = fs.readFileSync(scriptFile, 'utf8')
    fs.writeFileSync(scriptFile, script.replace('  $now = @{}', '  if ($pass -eq 3) { Stop-Process -Force -Id $PID }\n  $now = @{}'))
    assert.deepEqual(await Promise.all(freezeTrees(ts)), ['ok', 'unconfirmed', 'failed'])
  })
  assert.ok(frozen(whole) && frozen(doubtful) && running(untouched))
  // a second press tries again, and one Resume undoes both
  assert.equal(await freeze(ts[1]!), 'ok')
  assert.deepEqual(await Promise.all(thawTrees(ts)), [true, true, true])
  assert.ok(running(whole) && running(doubtful))
})

test('a run that never started froze nothing: that is a failure, not a doubt', windows, async () => {
  const t = tree(idle())
  await withScript("$ErrorActionPreference = 'Stop'", 'exit 1', async () => assert.equal(await freeze(t), 'failed'))
  assert.ok(running(t.root))
})

test('one console whose last step hangs does not keep the others waiting', windows, async () => {
  const stuck = tree(idle())
  const other = tree(idle())
  let open = () => {}
  ;(stuck as { busy?: Promise<unknown> }).busy = new Promise<void>((r) => (open = r))
  const [late, now] = freezeTrees([stuck, other])
  assert.equal(await now, 'ok')
  assert.ok(frozen(other.root) && running(stuck.root))
  open()
  assert.equal(await late, 'ok')
  assert.ok(frozen(stuck.root))
  await Promise.all(thawTrees([stuck, other]))
})

// ---------------------------------------------------------------- POSIX, over a canned ps

const PS = `    1     0
  100     1
  200   100
  300   200
 1000     1
`

test('ps output is read as pid and parent', () => {
  assert.deepEqual(parsePs(PS), [{ pid: 1, ppid: 0 }, { pid: 100, ppid: 1 }, { pid: 200, ppid: 100 }, { pid: 300, ppid: 200 }, { pid: 1000, ppid: 1 }])
  assert.deepEqual(parsePs('  PID  PPID\n'), [])
})

/** a machine of canned listings, one per pass, that notes the signals it is sent */
function machine(listings: (string | null)[], answers: Record<number, 'ended' | 'refused'> = {}) {
  const sent: string[] = []
  let n = 0
  return {
    sent,
    list: async () => {
      const out = listings[Math.min(n++, listings.length - 1)]
      return out == null ? null : parsePs(out)
    },
    signal: (pid: number, sig: string) => (sent.push(`${sig.slice(3)} ${pid}`), answers[pid] ?? 'done') as 'done' | 'ended' | 'refused'
  }
}

test('POSIX: a command in a process group of its own is stopped with its shell, and resumed before it', async () => {
  const m = machine([PS])
  const t = tree(100)
  assert.equal(await freezePosix(t, m.list, m.signal), 'ok')
  assert.deepEqual(m.sent.splice(0), ['STOP 100', 'STOP -100', 'STOP 200', 'STOP 300'])
  assert.equal(thawPosix(t, m.signal), true)
  assert.deepEqual(m.sent, ['CONT 300', 'CONT 200', 'CONT -100', 'CONT 100'])
  assert.deepEqual(t.held, [])
})

test('POSIX: one started during the freeze is stopped, one that may not be makes it partial, and an endless one too', async () => {
  const late = machine([PS, PS + '  400   300\n'])
  assert.equal(await freezePosix(tree(100), late.list, late.signal), 'ok')
  assert.ok(late.sent.includes('STOP 400'))

  const refused = machine([PS], { 200: 'refused', 300: 'ended' })
  const t = tree(100)
  assert.equal(await freezePosix(t, refused.list, refused.signal), 'partial')
  assert.deepEqual(t.held, [100, -100], 'only what was stopped is resumed')

  const endless = machine([PS, PS + '  400   300\n', PS + '  400   300\n  500   400\n', PS])
  assert.equal(await freezePosix(tree(100), endless.list, endless.signal), 'partial')
  const blind = machine([null])
  assert.equal(await freezePosix(tree(100), blind.list, blind.signal), 'partial', 'nobody could look')
})

test('POSIX: a root that is gone or refuses, and a pid that means everything, freeze nothing', async () => {
  for (const [root, answer, want] of [[100, 'ended', 'ended'], [100, 'refused', 'failed'], [1, 'done', 'failed'], [0, 'done', 'failed'], [-1, 'done', 'failed']] as const) {
    const m = machine([PS], answer === 'done' ? {} : { [root]: answer })
    const t = tree(root)
    assert.equal(await freezePosix(t, m.list, m.signal), want)
    assert.deepEqual(t.held, [])
    if (root <= 1) assert.deepEqual(m.sent, [])
  }
})

test('POSIX, for real: a child in a group of its own stops and runs again', { skip: process.platform === 'win32' }, async () => {
  const root = spawn(process.execPath, ['-e', "console.log(require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true }).pid); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'inherit'], detached: true })
  const child = Number(await new Promise<string>((resolve) => root.stdout!.once('data', (d) => resolve(String(d)))))
  const state = (pid: number) => execFileSync('ps', ['-o', 'state=', '-p', String(pid)], { encoding: 'utf8' }).trim()[0]
  try {
    const t = tree(root.pid!)
    assert.equal(await freeze(t), 'ok')
    assert.deepEqual([state(root.pid!), state(child)], ['T', 'T'])
    assert.equal(await thaw(t), true)
    await new Promise((r) => setTimeout(r, 100))
    assert.ok(state(root.pid!) !== 'T' && state(child) !== 'T')
  } finally {
    process.kill(child, 'SIGKILL')
    root.kill('SIGKILL')
  }
})
