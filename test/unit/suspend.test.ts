// Pausing a console on Windows: which processes get frozen, and in which order. There are no signals
// there, so the tree is walked by hand — and the order is the whole correctness of it. A parent
// suspended first cannot start a child that the walk would then miss; resuming has to go the other
// way, so nothing is left frozen under a parent that is already running again.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// suspendTree writes its script under FLEETBOARD_HOME, which paths.ts reads as it loads: not the user's
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-suspend-'))
process.env.FLEETBOARD_HOME = home
const { suspendTree, treeOf } = await import('../../src/main/suspend')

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

test('suspend then resume in quick succession leaves the tree running', windows, async () => {
  const p = spawn('powershell', ['-NoProfile', '-Command', 'while(1){Start-Sleep -Milliseconds 100}'], { stdio: 'ignore', windowsHide: true })
  started.push(p)
  const pid = p.pid!
  // a suspend that did nothing would leave it running as well
  await suspendTree(pid, 'suspend')
  assert.ok(frozen(pid), `suspend froze it: ${waits(pid)}`)
  await suspendTree(pid, 'resume')
  assert.ok(running(pid), `resume thawed it: ${waits(pid)}`)

  // side by side, the two land in the wrong order only some of the time: a suspend slower than a whole
  // resume makes it every time (the script was written by the first call, and is not written again)
  const script = fs.readFileSync(scriptFile, 'utf8')
  fs.writeFileSync(scriptFile, script.replace("$ErrorActionPreference = 'Stop'", "$&\nif ($Action -eq 'suspend') { Start-Sleep -Seconds 3 }"))
  try {
    assert.notEqual(fs.readFileSync(scriptFile, 'utf8'), script)
    await Promise.all([suspendTree(pid, 'suspend'), suspendTree(pid, 'resume')])
  } finally {
    fs.writeFileSync(scriptFile, script)
  }
  assert.ok(running(pid), `it runs again: ${waits(pid)}`)
})

test('a process older than its recorded parent is not suspended', windows, async () => {
  // Windows gives out pids as it likes, so a reused one cannot be arranged: the processes, their pids
  // and their parents are real, and only the stranger's start time is reported as before its parent's
  const idle = "['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true }"
  const root = spawn(process.execPath, ['-e', `const { spawn } = require('node:child_process'); console.log(JSON.stringify([1, 2].map(() => spawn(process.execPath, ${idle}).pid))); setInterval(() => {}, 1000)`], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
  started.push(root)
  const [child, stranger] = JSON.parse(await new Promise<string>((resolve) => root.stdout!.once('data', (d) => resolve(String(d))))) as [number, number]
  const processes = `CimCmdlets\\Get-CimInstance Win32_Process | % { [pscustomobject]@{ ProcessId = $_.ProcessId; ParentProcessId = $_.ParentProcessId; CreationDate = $(if ($_.ProcessId -eq ${stranger}) { $_.CreationDate.AddDays(-1) } else { $_.CreationDate }) } }`

  const rows = JSON.parse(ps(`${processes} | ? { $_.CreationDate } | % { @{ pid = $_.ProcessId; ppid = $_.ParentProcessId; born = $_.CreationDate.Ticks } } | ConvertTo-Json -Compress`)) as { pid: number; ppid: number; born: number }[]
  assert.equal(rows.find((r) => r.pid === stranger)?.ppid, root.pid, 'recorded as a child of the root')
  const tree = treeOf(rows, root.pid!)
  assert.ok(tree.includes(child))
  assert.ok(!tree.includes(stranger))

  // the script walks the tree itself, so what it does is what counts: the shipped script (written by
  // the first call), reading the same rows through a function that stands in for the cmdlet
  await suspendTree(root.pid, 'resume')
  ps(`function Get-CimInstance { ${processes} }; & '${scriptFile}' -Root ${root.pid} -Action suspend`)
  assert.ok(frozen(root.pid!), 'the root is frozen')
  assert.ok(frozen(child), 'its own child is frozen')
  assert.ok(running(stranger), 'the stranger is not')
})

test('several consoles are frozen in one run, and one that is gone is reported, not counted as frozen', windows, async () => {
  const { suspendTrees } = await import('../../src/main/suspend')
  const two = [0, 1].map(() => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true }))
  started.push(...two)
  const pids = two.map((p) => p.pid!)
  const nobody = 0x3ffffffc
  assert.deepEqual(await suspendTrees([pids[0]!, nobody, pids[1]!], 'suspend'), new Set(pids))
  for (const pid of pids) assert.ok(frozen(pid))
  assert.equal(await suspendTree(nobody, 'suspend'), false)
  assert.deepEqual(await suspendTrees(pids, 'resume'), new Set(pids))
  for (const pid of pids) assert.ok(running(pid))
})

test('a tree that would only freeze in part is a failure and is left running, not half frozen', windows, async () => {
  const root = spawn(process.execPath, ['-e', "console.log(require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true }).pid); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
  started.push(root)
  const child = Number(await new Promise<string>((resolve) => root.stdout!.once('data', (d) => resolve(String(d)))))
  // a process we may not open cannot be made without an administrator: the shipped script, told that of the child
  const script = fs.readFileSync(scriptFile, 'utf8')
  fs.writeFileSync(scriptFile, script.replace('if (h == IntPtr.Zero)', `if (suspend && pid == ${child}) return 2;\n    $&`))
  try {
    assert.notEqual(fs.readFileSync(scriptFile, 'utf8'), script)
    assert.equal(await suspendTree(root.pid, 'suspend'), false)
  } finally {
    fs.writeFileSync(scriptFile, script)
  }
  assert.ok(running(root.pid!), 'the root was thawed again')
  assert.ok(running(child))
})

test('a run that says nothing about what it did is a failure', windows, async () => {
  const p = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
  started.push(p)
  const script = fs.readFileSync(scriptFile, 'utf8')
  // frozen, then cut off before it could report, like the timeout does
  fs.writeFileSync(scriptFile, script.replace('$bad = 0', "$&\nif ($Action -eq 'suspend') { [void][FbFreeze]::Act([int]$Root, $true); exit 1 }"))
  try {
    assert.notEqual(fs.readFileSync(scriptFile, 'utf8'), script)
    assert.equal(await suspendTree(p.pid, 'suspend'), false)
  } finally {
    fs.writeFileSync(scriptFile, script)
  }
  assert.ok(running(p.pid!), 'and what it had frozen runs again')
})
