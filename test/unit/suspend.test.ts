// Pausing a console: which processes get frozen, in which order, and what is known of it afterwards. The
// tree is walked by hand, parents first, and again until nothing new turns up: the list is older than the
// freeze. What was frozen is kept, and Resume thaws exactly that, children first.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Tree } from '../../src/main/suspend'

// suspendTree writes its script under FLEETBOARD_HOME, which paths.ts reads as it loads: not the user's
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-suspend-'))
process.env.FLEETBOARD_HOME = home
const { freezeTrees, thawTrees, freezePosix, thawPosix, parsePs, treeOf, wake, limits, PS_ARGS, letAllGo } = await import('../../src/main/suspend')

// how long a run takes is the machine's: on a busy one longer than the app waits before it says "not
// confirmed". That it says so is tested with runs that are cut off, not by hoping that one is quick enough
limits.runMs = limits.quitMs = 120_000

const tree = (root: number): Tree => ({ root, held: [] })
const pids = (t: Tree) => t.held.map((h) => h.pid)
const freeze = (t: Tree) => freezeTrees([t])[0]!
const thaw = (t: Tree) => thawTrees([t])[0]!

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
const ps = (command: string) => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', windowsHide: true, timeout: 120_000 })
/**
 * Whether every thread of a process is (-eq), or none is (-ne), suspended: now, or within the next seconds. A thread
 * that is frozen or thawed runs no code of its own in between, but Windows shows it only once it has had its
 * turn, and on a busy machine that takes a while. Throws for a process that is gone: it is neither.
 */
const threads = (pid: number, are: '-eq' | '-ne') =>
  ps(`$ErrorActionPreference = 'Stop'; foreach ($i in 1..200) { if (-not (Get-Process -Id ${pid} | % Threads | ? { -not ("$($_.WaitReason)" ${are} 'Suspended') })) { 'yes'; break }; Start-Sleep -Milliseconds 50 }`).trim() === 'yes'
const frozen = (pid: number) => threads(pid, '-eq')
const running = (pid: number) => threads(pid, '-ne')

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
const REFUSES = (pid: number) => ['    // one we froze could be opened', `    if (act == "suspend" && pid == ${pid}) return 2;\n    // one we froze could be opened`] as const
const EACH_PASS = 'foreach ($t in $left) {'
const CUT = 'Stop-Process -Force -Id $PID'

test('suspend then resume in quick succession leaves the tree running', windows, async () => {
  const t = tree(idle())
  // a suspend that did nothing would leave it running as well
  assert.equal(await freeze(t), 'ok')
  assert.ok(frozen(t.root), 'suspend froze it')
  assert.equal(await thaw(t), true)
  assert.ok(running(t.root), 'resume thawed it')

  // side by side, the two land in the wrong order only some of the time: a suspend slower than a whole
  // resume makes it every time
  await withScript("$ErrorActionPreference = 'Stop'", "$ErrorActionPreference = 'Stop'\nif ($Action -eq 'suspend') { Start-Sleep -Seconds 3 }", async () => {
    await Promise.all([freeze(t), thaw(t)])
  })
  assert.ok(running(t.root), 'it runs again')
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
  assert.ok(running(pid))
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
  const { pid } = await said(`const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(flag)})) { clearInterval(t); fs.writeFileSync(${JSON.stringify(born + '.new')}, String(node(idle).pid)); fs.renameSync(${JSON.stringify(born + '.new')}, ${JSON.stringify(born)}) } }, 20); console.log(1)`)
  const t = tree(pid)
  await withScript('foreach ($t in $left) {', `if ($pass -eq 1) { [IO.File]::WriteAllText('${flag}', ''); while (-not (Test-Path '${born}')) { Start-Sleep -Milliseconds 50 }; Start-Sleep -Milliseconds 200 }\n  foreach ($t in $left) {`, async () => {
    assert.equal(await freeze(t), 'ok')
  })
  const late = Number(fs.readFileSync(born, 'utf8'))
  assert.ok(frozen(late))
  assert.equal(await thaw(t), true)
  assert.ok(running(late))
})

test('a freeze goes ahead of the programs it is to stop, which may be what keeps the machine busy', windows, async () => {
  const t = tree(idle())
  const file = path.join(home, 'priority')
  await withScript(EACH_PASS, `[IO.File]::WriteAllText('${file}', (Get-Process -Id $PID).PriorityClass)\n  ${EACH_PASS}`, async () => assert.equal(await freeze(t), 'ok'))
  assert.equal(fs.readFileSync(file, 'utf8'), 'High')
  assert.equal(await thaw(t), true)
})

test('a tree not seen to be complete within the passes is reported as partial', windows, async () => {
  const t = tree(idle())
  await withScript('$pass -le 3', '$pass -le 1', async () => assert.equal(await freeze(t), 'partial'))
  assert.ok(frozen(t.root))
  assert.equal(await thaw(t), true)
})

test('a run cut off partway keeps what it said: whole, or in doubt', windows, async () => {
  const ts = [tree(idle()), tree(idle()), tree(idle())]
  const [whole, doubtful, untouched] = ts.map((t) => t.root) as [number, number, number]
  // like the timeout: ended from outside, with the first one's verdict out and the second one's not
  await withScript('foreach ($t in $left) {', `if ($pass -eq 2) { $left = @($left[0]) }\n  foreach ($t in $left) {\n    if ($t.root -eq ${untouched}) { continue }`, async () => {
    const script = fs.readFileSync(scriptFile, 'utf8')
    fs.writeFileSync(scriptFile, script.replace('  if (-not $left.Count) { break }', () => `  if ($pass -eq 3) { ${CUT} }`))
    assert.deepEqual(await Promise.all(freezeTrees(ts)), ['ok', 'unconfirmed', 'unconfirmed'])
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
  stuck.busy = new Promise<void>((r) => (open = r))
  const [late, now] = freezeTrees([stuck, other])
  assert.equal(await now, 'ok')
  assert.ok(frozen(other.root) && running(stuck.root))
  open()
  assert.equal(await late, 'ok')
  assert.ok(frozen(stuck.root))
  await Promise.all(thawTrees([stuck, other]))
})

test('what a run said is not lost when the time runs out while this thread is busy', windows, async () => {
  const { pid, first: child } = await said('console.log(node(idle).pid)')
  const t = tree(pid)
  const flag = path.join(home, 'frozen')
  await withScript(EACH_PASS, `if ($pass -eq 2) { [IO.File]::WriteAllText('${flag}', ''); Start-Sleep -Seconds 60 }\n  ${EACH_PASS}`, async () => {
    const own = limits.runMs
    limits.runMs = 1000
    const from = Date.now()
    const did = freeze(t).finally(() => (limits.runMs = own))
    // in an I/O callback, where the timers come round before the pipe is read
    await new Promise<void>((resolve) =>
      fs.readFile(scriptFile, () => {
        while ((!fs.existsSync(flag) || Date.now() - from < 1500) && Date.now() - from < 120_000) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
        resolve()
      })
    )
    assert.ok(fs.existsSync(flag), 'it was frozen while this thread was busy')
    assert.equal(await did, 'unconfirmed')
  })
  // the console host Windows gives them is a child as well
  assert.ok(pids(t).includes(pid) && pids(t).includes(child))
  assert.ok(frozen(pid) && frozen(child))
  assert.equal(await freeze(t), 'ok', 'pressed again')
  assert.equal(await thaw(t), true)
  assert.ok(running(pid) && running(child), 'one Resume undoes both')
})

test('a cut-off run of which nothing at all was heard can still be resumed, after a second press too', windows, async () => {
  const { pid, first: child } = await said('console.log(node(idle).pid)')
  const t = tree(pid)
  await withScript('[Console]::Out.WriteLine($line)', '', async () => {
    const script = fs.readFileSync(scriptFile, 'utf8')
    fs.writeFileSync(scriptFile, script.replace(EACH_PASS, () => `if ($pass -eq 2) { ${CUT} }\n  ${EACH_PASS}`))
    assert.equal(await freeze(t), 'unconfirmed')
    assert.equal(await freeze(t), 'unconfirmed')
  })
  assert.deepEqual(t.held, [])
  assert.ok(frozen(pid) && frozen(child))
  assert.equal(await freeze(t), 'ok')
  assert.equal(await thaw(t), true)
  assert.ok(running(pid) && running(child))
})

test('a Resume that is cut off keeps what it had not come to, and the next one finishes it', windows, async () => {
  const { pid, first: child } = await said('console.log(node(idle).pid)')
  const t = tree(pid)
  assert.equal(await freeze(t), 'ok')
  await withScript('Say "$root1 did $pid1" }', `Say "$root1 did $pid1"; if ($pid1 -eq ${child}) { ${CUT} } }`, async () => assert.equal(await thaw(t), false))
  assert.ok(pids(t).includes(pid) && !pids(t).includes(child))
  assert.ok(running(child) && frozen(pid))
  assert.equal(await freeze(t), 'ok')
  assert.equal(await thaw(t), true)
  assert.ok(running(pid) && running(child))
})

test('a held pid that now belongs to another process is left alone and does not fail the Resume', windows, async () => {
  const { pid, first: [reused, refused] } = await said('console.log(JSON.stringify([node(idle).pid, node(idle).pid]))')
  const t = tree(pid)
  assert.equal(await freeze(t), 'ok')
  for (const h of t.held) assert.ok(Number(h.born) > 0)
  t.held.find((h) => h.pid === reused)!.born = '1'
  // another user's or the system's: it cannot be opened
  await withScript('    // one we froze could be opened', `    if (act == "resume" && pid == ${refused}) h = IntPtr.Zero;\n    // one we froze could be opened`, async () => assert.equal(await thaw(t), true))
  assert.deepEqual(t.held, [])
  assert.ok(running(pid))
  assert.ok(frozen(reused), 'not touched: it was not born when ours was')
})

test('after a cut-off freeze too, a held pid that is another process by now is left alone', windows, async () => {
  const ours = tree(idle())
  const other = await said('console.log(node(idle).pid)')
  assert.equal(await freeze(tree(other.pid)), 'ok', 'frozen, and not by this console')
  assert.equal(await freeze(ours), 'ok')
  ours.held.push({ pid: other.pid, born: '1' })
  ours.lost = 1
  assert.equal(await thaw(ours), true)
  assert.ok(running(ours.root))
  assert.ok(frozen(other.pid) && frozen(other.first), 'nor is its child thawed')
})

test('a pid that was given to another process between the listing and the freeze is not frozen', windows, async () => {
  const { pid, first: child } = await said('console.log(node(idle).pid)')
  const t = tree(pid)
  // the listing has another birth for it than the process itself
  const listed = `CimCmdlets\\Get-CimInstance Win32_Process | % { [pscustomobject]@{ ProcessId = $_.ProcessId; ParentProcessId = $_.ParentProcessId; CreationDate = $(if ($_.ProcessId -eq ${child}) { $_.CreationDate.AddSeconds(1) } else { $_.CreationDate }) } }`
  await withScript("$ErrorActionPreference = 'Stop'", `$ErrorActionPreference = 'Stop'\nfunction Get-CimInstance { ${listed} }`, async () => assert.equal(await freeze(t), 'ok'))
  assert.ok(pids(t).includes(pid) && !pids(t).includes(child))
  assert.ok(frozen(pid) && running(child))
  assert.equal(await thaw(t), true)
})

test('a listing that never comes keeps only the console that needs it from being resumed', windows, async () => {
  const lost = tree(idle())
  const held = tree(idle())
  assert.deepEqual(await Promise.all(freezeTrees([lost, held])), ['ok', 'ok'])
  lost.held = []
  lost.lost = 1
  await withScript('  $kids = List-Kids\n  foreach ($t in $walks)', `  ${CUT}\n  foreach ($t in $walks)`, async () => assert.deepEqual(await Promise.all(thawTrees([lost, held])), [false, true]))
  assert.ok(frozen(lost.root) && running(held.root))
  assert.equal(await thaw(lost), true)
  assert.ok(running(lost.root))
})

test('quitting ends what is held, but not a process whose birth is not known', windows, async () => {
  const known = tree(idle())
  const unknown = tree(idle())
  assert.deepEqual(await Promise.all(freezeTrees([known, unknown])), ['ok', 'ok'])
  for (const h of unknown.held) h.born = '0'
  await letAllGo()
  const gone = started.find((p) => p.pid === known.root)!
  if (gone.exitCode === null && gone.signalCode === null) await once(gone, 'exit', { signal: AbortSignal.timeout(30_000) })
  assert.ok(frozen(unknown.root))
})

// ---------------------------------------------------------------- POSIX, over a canned ps

// Linux: an interactive shell (100) with a command in a group of its own
const PS = `      1       0       1 Ss
    100       1     100 Ss
    200     100     200 S+
    300     200     200 Rl+
   1000       1    1000 Ssl
`
// macOS pads differently
const MAC = `    1     0     1 Ss  
  100     1   100 Ss  
  200   100   200 S+  
  300   200   200 R+  
`

test('ps output is read as pid, parent, group and whether it is stopped', () => {
  assert.deepEqual(parsePs(PS).map((r) => [r.pid, r.ppid, r.pgid]), [[1, 0, 1], [100, 1, 100], [200, 100, 200], [300, 200, 200], [1000, 1, 1000]])
  assert.deepEqual(parsePs(MAC), parsePs(PS).slice(0, 4))
  assert.deepEqual(parsePs('  7  1  7 T\n  8  1  7 T+\n  9  1  7 t\n').map((r) => r.stopped), [true, true, false], 't is a process under a debugger')
  assert.deepEqual(parsePs('  PID  PPID\n'), [])
  // what BSD and macOS print for "pid=,ppid=": one column under a heading
  assert.deepEqual(parsePs(',ppid=\n    1\n  100\n'), [])
  assert.ok(!PS_ARGS.some((a) => a.includes(',')))
})

/** a machine of canned listings, one per pass, that notes the signals it is sent */
function machine(listings: string[], answers: Record<number, 'ended' | 'refused'> = {}) {
  const sent: string[] = []
  let n = 0
  return {
    sent,
    list: async () => parsePs(listings[Math.min(n++, listings.length - 1)]!),
    signal: (pid: number, sig: string) => (sent.push(`${sig.slice(3)} ${pid}`), answers[pid] ?? 'done') as 'done' | 'ended' | 'refused'
  }
}

test('POSIX: a command in a process group of its own is stopped with its shell, and resumed before it', async () => {
  for (const out of [PS, MAC]) {
    const m = machine([out])
    const t = tree(100)
    assert.equal(await freezePosix(t, m.list, m.signal), 'ok')
    assert.deepEqual(m.sent.splice(0), ['STOP 100', 'STOP 200', 'STOP 300'])
    thawPosix(t, m.signal)
    assert.deepEqual(m.sent, ['CONT 300', 'CONT 200', 'CONT 100'])
    assert.deepEqual(t.held, [])
  }
})

test('POSIX: a job the user had stopped with Ctrl+Z is not started by Resume, nor what we stopped held twice', async () => {
  const job = PS + '  400   100   400 T\n  500     1   100 S\n'
  const m = machine([job, job.replace(/ (Ss|S\+|Rl\+|S)$/gm, ' T')])
  const t = tree(100)
  assert.equal(await freezePosix(t, m.list, m.signal), 'ok')
  assert.deepEqual(pids(t), [100, 200, 300, 500], 'and one in its group that has lost its parent is')
  assert.equal(await freezePosix(t, m.list, m.signal), 'ok')
  assert.deepEqual(pids(t), [100, 200, 300, 500])
  assert.ok(!m.sent.some((l) => l.endsWith(' 400')))
})

test('POSIX: one started during the freeze is stopped, one that may not be makes it partial, and an endless one too', async () => {
  const late = machine([PS, PS + '  400   300   200 S\n'])
  assert.equal(await freezePosix(tree(100), late.list, late.signal), 'ok')
  assert.ok(late.sent.includes('STOP 400'))

  const refused = machine([PS], { 200: 'refused', 300: 'ended' })
  const t = tree(100)
  assert.equal(await freezePosix(t, refused.list, refused.signal), 'partial')
  assert.deepEqual(pids(t), [100], 'only what was stopped is resumed')

  const endless = machine([PS, PS + '  400   300   200 S\n', PS + '  400   300   200 S\n  500   400   200 S\n'])
  assert.equal(await freezePosix(tree(100), endless.list, endless.signal), 'partial')
})

test('POSIX: a listing without the root says nothing of its tree: the group is stopped, and it is partial', async () => {
  for (const out of ['', ',ppid=\n  100\n', '    1     0     1 Ss\n']) {
    const m = machine([out])
    const t = tree(100)
    assert.equal(await freezePosix(t, m.list, m.signal), 'partial')
    assert.deepEqual(m.sent, ['STOP 100', 'STOP -100'])
    assert.deepEqual(pids(t), [100, -100])
  }
})

test('POSIX: a console closed while its freeze is on its way is stopped no further', async () => {
  const m = machine([PS])
  const t = tree(100)
  let n = 0
  const list = async () => {
    if (n++) {
      t.closed = true
      thawPosix(t, m.signal)
    }
    return parsePs(n === 1 ? PS : PS + '  400   300   200 S\n')
  }
  assert.equal(await freezePosix(t, list, m.signal), 'ended')
  assert.ok(!m.sent.includes('STOP 400'))
  assert.deepEqual(t.held, [])
  const early = tree(100)
  wake(early)
  assert.equal(await freeze(early), 'ended', 'nor started')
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
