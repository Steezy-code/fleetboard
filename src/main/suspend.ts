// Pause and resume a console's processes: the whole tree, wherever its parts have gone.
//
// On Windows there is no SIGSTOP, but Windows has its own freeze — NtSuspendProcess — and no way to reach
// it from Node without a native module. So a small PowerShell script does it, the way the Claude hooks
// already fall back to PowerShell: written once beside them, and run with the console's root pid.
//
// On POSIX the signal reaches the console's own process group, but an interactive shell puts every command
// it starts in a group of its own, so the tree is walked there too.
//
// A real freeze is the point. node-pty can stop reading a pty instead, which looks like a pause until
// the agent that is not printing anything carries on calling an API with the user's tokens.
//
// Either way what was frozen is written down (Tree.held) and Resume thaws exactly that. Walking the tree
// again would not find a child whose parent has ended since.
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Freeze } from '@shared/stop'
import { dirs } from './paths'
import { IS_WIN, killTree, systemProgram } from './platform'

/** A frozen process. On Windows with when it started: once it has ended, its number may be another's. */
interface Held {
  pid: number
  born?: string
}

/** One console's processes, and what is frozen of them. */
export interface Tree {
  root: number
  /** What to thaw, in the order it was frozen. Windows counts freezes, so one frozen twice is here twice. */
  held: Held[]
  /** freezes since the last whole thaw that were cut off without a verdict: they may have done more than is held */
  lost?: number
  /** the freeze or thaw in flight, which the next one waits for */
  busy?: Promise<unknown>
  /** the console is being closed: nothing of it is frozen any more */
  closed?: boolean
}

/** Whether anything of it is, or may be, frozen. */
export const holds = (t: Tree) => t.held.length > 0 || !!t.lost

/** the trees something is held of, those of consoles that have ended among them */
const holding = new Set<Tree>()

/** How often the processes are listed: after a freeze, once more for what was started meanwhile, and again. */
const PASSES = 3

/**
 * Every process in one console's tree, parents before children: a parent frozen first cannot start another
 * child. The list is older than the freeze, though, so a child started in between is not on it, and the
 * callers list again until nothing new turns up. `root` itself is included even when the system did not
 * report it.
 */
export function treeOf(rows: { pid: number; ppid: number; born?: number }[], root: number): number[] {
  if (!root) return []
  const kids = new Map<number, number[]>()
  const born = new Map(rows.filter((r) => r.born !== undefined).map((r) => [r.pid, r.born!]))
  for (const r of rows) {
    if (!r.pid || r.pid === r.ppid) continue
    // Windows never clears a parent id when the parent ends, and reuses pids soon: a process whose
    // long-gone parent had a pid that now belongs to one in this tree is not its child. A child is
    // never older than its parent, so one that is was someone else's.
    const self = born.get(r.pid)
    const parent = born.get(r.ppid)
    if (self !== undefined && parent !== undefined && self < parent) continue
    const there = kids.get(r.ppid)
    if (there) there.push(r.pid)
    else kids.set(r.ppid, [r.pid])
  }
  const out: number[] = []
  const seen = new Set<number>()
  const queue = [root]
  while (queue.length) {
    const pid = queue.shift()
    if (pid === undefined || seen.has(pid)) continue
    seen.add(pid)
    out.push(pid)
    queue.push(...(kids.get(pid) ?? []))
  }
  return out
}

/**
 * The handles this opens can do nothing to a process but look at its birth and freeze, thaw or (end) end
 * it. The walk and the calls are one script, so a pause is one process start rather than one per
 * process in the tree — or per console: -Root takes several, comma-separated.
 *
 * suspend takes roots. For each process it prints "<root> try <pid> <born>" before it touches it, and
 * "<root> not <pid>" when that did not freeze it; so however the run ends, what may be frozen is known.
 * Then one verdict per root: ok, partial (the root is frozen and something under it is not, or new
 * processes kept coming), failed (the root itself would not freeze) or ended.
 *
 * resume and end take "<root>x<n>:<pid>@<born>:…" and print "<root> did <pid>" for each that is done with:
 * thawed (or ended), gone, or not the process that was frozen. With n, the tree is walked as well and
 * everything in it thawed n times. Thawing what is not frozen does nothing.
 */
const PS_SUSPEND = `param([Parameter(Mandatory=$true)][string]$Root, [Parameter(Mandatory=$true)][ValidateSet('suspend','resume','end')][string]$Action)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class FbFreeze {
  [DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr handle);
  [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr OpenProcess(int access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool TerminateProcess(IntPtr handle, uint code);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool GetProcessTimes(IntPtr handle, out long born, out long ended, out long kernel, out long user);
  static long Birth(IntPtr h) {
    long born, ended, kernel, user;
    return GetProcessTimes(h, out born, out ended, out kernel, out user) ? born : 0;
  }
  // 0 when it cannot be read
  public static long Born(int pid) {
    IntPtr h = OpenProcess(0x1000, false, pid);
    if (h == IntPtr.Zero) return 0;
    try { return Birth(h); } finally { CloseHandle(h); }
  }
  // 0: done, 1: it has ended, or it is not the one born then, 2: it could not be done
  public static int Act(int pid, string act, long born) {
    // never end one that cannot be told from another with its number
    if (act == "end" && born == 0) return 1;
    IntPtr h = OpenProcess((act == "end" ? 0x0001 : 0x0800) | 0x1000, false, pid);
    // one we froze could be opened then: if this one cannot be, it is another
    if (h == IntPtr.Zero) return act != "suspend" || Marshal.GetLastWin32Error() == 87 ? 1 : 2;
    try {
      if (born != 0 && Birth(h) != born) return 1;
      if (act == "end") return TerminateProcess(h, 1) ? 0 : 1;
      int status = act == "suspend" ? NtSuspendProcess(h) : NtResumeProcess(h);
      return status >= 0 ? 0 : status == unchecked((int)0xC000010A) ? 1 : 2;
    } finally { CloseHandle(h); }
  }
}
'@
function Say($line) { [Console]::Out.WriteLine($line) }
$born = @{}
$now = @{}
# whether the birth in the listing is the one read from the process. The listing has microseconds, and local
# time: in the hour the clocks go back it can be read as another, so a whole number of half hours is no
# difference
function Test-Birth($listed, $was) {
  if (-not $listed -or -not $was) { return $true }
  $off = [Math]::Abs($listed.ToFileTimeUtc() - $was) % 18000000000
  return ($off -lt 10000 -or $off -gt 17999990000)
}
# every process by its parent. A child is never older than its parent: Windows keeps a dead parent's id on
# its children and reuses pids, so one older than the process that had its parent's pid is not in this tree
# (treeOf). A parent that has ended since an earlier listing keeps the birth it had then
function List-Kids {
  $rows = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object { @{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; born = $_.CreationDate } }
  $now.Clear()
  foreach ($r in $rows) { if ($r.born) { $now[$r.pid] = $r.born; if (-not $born.ContainsKey($r.pid)) { $born[$r.pid] = $r.born } } }
  $kids = @{}
  foreach ($r in $rows) {
    if (-not $r.pid -or $r.pid -eq $r.ppid) { continue }
    if ($now.ContainsKey($r.ppid) -and $now[$r.ppid] -ne $born[$r.ppid]) { continue }
    if ($born.ContainsKey($r.pid) -and $born.ContainsKey($r.ppid) -and $born[$r.pid] -lt $born[$r.ppid]) { continue }
    if (-not $kids.ContainsKey($r.ppid)) { $kids[$r.ppid] = @() }
    $kids[$r.ppid] += $r.pid
  }
  return $kids
}
if ($Action -ne 'suspend') {
  # what is known of every tree first: the listing the others need may hang
  $walks = @()
  foreach ($r1 in $Root.Split(',')) {
    $parts = $r1.Split(':')
    $root1, $times = $parts[0].Split('x') | ForEach-Object { [int]$_ }
    $verdict = 'ok'
    $held = @{}
    foreach ($part in $parts[1..$parts.Count]) {
      if (-not $part) { continue }
      $pid1, $was = $part.Split('@')
      $held[[int]$pid1] = [long]$was
      if ([FbFreeze]::Act([int]$pid1, $Action, [long]$was) -eq 2) { $verdict = 'failed' } else { Say "$root1 did $pid1" }
    }
    if ($times -and $Action -eq 'resume') { $walks += @{ root = $root1; times = $times; held = $held; verdict = $verdict } }
    else { Say "$root1 $verdict" }
  }
  if (-not $walks.Count) { exit 0 }
  $kids = List-Kids
  foreach ($t in $walks) {
    $order = @()
    $seen = @{}
    $queue = [System.Collections.Queue]::new()
    if (-not $t.held.ContainsKey($t.root)) { $queue.Enqueue($t.root) }
    # not from one whose number is another's by now, or that cannot be told from it
    foreach ($p in @($t.held.Keys)) { if ($t.held[$p] -and (Test-Birth $now[$p] $t.held[$p])) { $queue.Enqueue($p) } }
    while ($queue.Count -gt 0) {
      $pid1 = $queue.Dequeue()
      if ($seen.ContainsKey($pid1)) { continue }
      $seen[$pid1] = $true
      $order += $pid1
      foreach ($k in $kids[$pid1]) { $queue.Enqueue($k) }
    }
    [array]::Reverse($order)
    foreach ($pid1 in $order) {
      $was = [FbFreeze]::Born($pid1)
      if (-not (Test-Birth $now[$pid1] $was)) { continue }
      for ($i = 0; $i -lt $t.times; $i++) { [void][FbFreeze]::Act($pid1, 'resume', $was) }
    }
    Say "$($t.root) $($t.verdict)"
  }
  exit 0
}
$trees = @($Root.Split(',') | ForEach-Object { @{ root = [int]$_; seen = @{}; partial = $false; verdict = '' } })
for ($pass = 1; $pass -le ${PASSES}; $pass++) {
  $left = @($trees | Where-Object { -not $_.verdict })
  if (-not $left.Count) { break }
  $kids = List-Kids
  foreach ($t in $left) {
    $root1 = $t.root
    $queue = [System.Collections.Queue]::new()
    if ($pass -eq 1) { $queue.Enqueue($root1) }
    # from every process seen, not only the root: one in the middle may have ended
    else { foreach ($p in @($t.seen.Keys)) { foreach ($k in $kids[$p]) { $queue.Enqueue($k) } } }
    $new = 0
    while ($queue.Count -gt 0) {
      $pid1 = $queue.Dequeue()
      if ($t.seen.ContainsKey($pid1)) { continue }
      $t.seen[$pid1] = $true
      $new++
      $was = [FbFreeze]::Born($pid1)
      # the one that was listed has ended, and this is another with its number
      if (-not (Test-Birth $now[$pid1] $was)) { $did = 1 }
      else {
        Say "$root1 try $pid1 $was"
        $did = [FbFreeze]::Act($pid1, 'suspend', $was)
        if ($did -ne 0) { Say "$root1 not $pid1" }
      }
      if ($did -ne 0 -and $pid1 -eq $root1) {
        if ($did -eq 1) { $t.verdict = 'ended' } else { $t.verdict = 'failed' }
        break
      }
      if ($did -eq 2) { $t.partial = $true }
      foreach ($k in $kids[$pid1]) { $queue.Enqueue($k) }
    }
    if (-not $t.verdict -and -not $new) { if ($t.partial) { $t.verdict = 'partial' } else { $t.verdict = 'ok' } }
    if ($t.verdict) { Say "$root1 $($t.verdict)" }
  }
}
foreach ($t in $trees) { if (-not $t.verdict) { Say "$($t.root) partial" } }
exit 0
`

const scriptPath = () => path.join(dirs.hooks, 'fb-suspend.ps1')

let written = false
function ensureScript(): string {
  const p = scriptPath()
  if (!written) {
    fs.mkdirSync(dirs.hooks, { recursive: true })
    fs.writeFileSync(p, PS_SUSPEND)
    written = true
  }
  return p
}

/** How long one run of the script may take, and the one at quit, which the window waits for. */
export const limits = { runMs: 20_000, quitMs: 5000 }

/** the runs in flight, to cut each off */
const runs = new Set<() => void>()

interface Run {
  /** line by line, whole lines only: the last one may have been cut in the middle of a pid */
  said: string[][]
  /** it came to its own end, so what it did not say it did not do */
  whole: boolean
}

/**
 * Run the script. Not execFile and its own timeout: that closes the pipe before it ends the child, and
 * what the child had said and was not read yet is lost with it — which process is frozen, when this
 * thread was busy as the time ran out. Here the child is ended and the pipe is read to its end.
 */
const runScript = (root: string, action: 'suspend' | 'resume' | 'end', ms = limits.runMs) =>
  new Promise<Run>((resolve) => {
    const child = spawn(systemProgram('WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ensureScript(), '-Root', root, '-Action', action], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    // ahead of the agents it is to stop: with four busy processes to a core a freeze took 13 to 23 s, and 6 s like this
    try {
      if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_HIGH)
    } catch {
      /* it has ended, or may not be: it runs all the same */
    }
    let out = ''
    let cutOff = false
    const done = (whole: boolean) => {
      clearTimeout(timer)
      runs.delete(cut)
      resolve({ said: [...out.matchAll(/^(\d+) (\w+)(?: (\d+))?(?: (\d+))?\r?\n/gm)].map((m) => m.slice(1)), whole })
    }
    const cut = () => {
      cutOff = true
      child.kill()
      // the compiler Add-Type starts holds the pipe open as well, and may outlive the script
      setTimeout(() => done(false), 2000).unref()
    }
    const timer = setTimeout(cut, ms)
    runs.add(cut)
    child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d))
    // no PowerShell: nothing ran, so nothing was done
    child.on('error', () => child.pid === undefined && done(true))
    // 1 is how PowerShell itself gives up, 0 how the script ends; anything else was done to it
    child.on('close', (code) => done(!cutOff && (code === 0 || code === 1)))
  }).catch((): Run => ({ said: [], whole: true })) // the script could not be written: nothing ran either

async function freezeWindows(trees: Tree[]): Promise<Freeze[]> {
  const { said, whole } = await runScript(trees.map((t) => t.root).join(','), 'suspend')
  return trees.map((t) => {
    const lines = said.filter((l) => Number(l[0]) === t.root)
    const not = new Set(lines.filter((l) => l[1] === 'not').map((l) => l[2]))
    t.held.push(...lines.filter((l) => l[1] === 'try' && !not.has(l[2])).map((l) => ({ pid: Number(l[2]), born: l[3] })))
    const verdict = lines.find((l) => ['ok', 'partial', 'failed', 'ended'].includes(l[1]!))?.[1] as Freeze | undefined
    if (verdict || whole) return verdict ?? 'failed'
    t.lost = (t.lost ?? 0) + 1
    return 'unconfirmed'
  })
}

/** Thaw what is held, or end it. What is done with is no longer held, also when the rest was cut off. */
async function release(trees: Tree[], action: 'resume' | 'end', ms?: number): Promise<boolean[]> {
  const some = trees.filter(holds)
  // children before parents, so nothing is left frozen under a parent that runs again
  const arg = (t: Tree) => [`${t.root}x${t.lost ?? 0}`, ...[...t.held].reverse().map((h) => `${h.pid}@${h.born ?? 0}`)].join(':')
  const said = some.length ? (await runScript(some.map(arg).join(','), action, ms)).said : []
  for (const t of some)
    for (const [root, word, pid] of said) {
      if (Number(root) !== t.root) continue
      if (word === 'did') t.held.splice(t.held.findLastIndex((h) => h.pid === Number(pid)), 1)
      if (word === 'ok') t.lost = 0
    }
  return trees.map((t) => !holds(t))
}

// each column in an option of its own: after "pid=" POSIX takes the rest of the argument as its heading,
// so BSD and macOS print one column headed ",ppid=" for "pid=,ppid="
export const PS_ARGS = ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid=', '-o', 'stat=']

interface Row {
  pid: number
  ppid: number
  pgid: number
  /** stopped, by Ctrl+Z or by us */
  stopped: boolean
}
/** What ps prints for PS_ARGS. */
export const parsePs = (out: string): Row[] =>
  [...out.matchAll(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)/gm)].map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), stopped: m[4]!.startsWith('T') }))

const listPosix = () =>
  new Promise<Row[]>((resolve) => execFile('ps', PS_ARGS, { timeout: 10_000, maxBuffer: 16 * 1024 * 1024 }, (e, out) => resolve(e ? [] : parsePs(out))))

/** Signal a process, or a group when negative. */
export function signalPid(pid: number, sig: NodeJS.Signals): 'done' | 'ended' | 'refused' {
  try {
    process.kill(pid, sig)
    return 'done'
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH' ? 'ended' : 'refused'
  }
}

/**
 * Stop one tree: the root, then every descendant and whatever else is in its process group, listed again
 * until none is new. A process that is stopped already is left alone and not written down: the user did
 * that with Ctrl+Z, and Resume must not start it again (or a freeze before this one did, and it is held).
 */
export async function freezePosix(t: Tree, list: () => Promise<Row[]> = listPosix, signal: typeof signalPid = signalPid): Promise<Freeze> {
  // 0 and -1 are not processes but "my own group" and "everything I may signal"
  if (!(t.root > 1)) return 'failed'
  const stop = (pid: number) => {
    const did = signal(pid, 'SIGSTOP')
    if (did === 'done') t.held.push({ pid })
    return did
  }
  const seen = new Set([t.root])
  let partial = false
  for (let pass = 0; pass < PASSES; pass++) {
    const rows = await list()
    // the console was closed while this waited: what is stopped now would stay so
    if (t.closed) return 'ended'
    const root = rows.find((r) => r.pid === t.root)
    if (!pass && !root?.stopped) {
      const did = stop(t.root)
      if (did !== 'done') return did === 'ended' ? 'ended' : 'failed'
    }
    // no listing, or one that cannot be read: its group is all that can be reached, and nobody knows of the rest
    if (!root) {
      if (!pass) stop(-t.root)
      return 'partial'
    }
    const reach = [...seen].flatMap((pid) => treeOf(rows, pid))
    const fresh = new Set([...reach, ...rows.filter((r) => r.pgid === t.root).map((r) => r.pid)].filter((pid) => pid > 1 && !seen.has(pid)))
    if (pass && !fresh.size) return partial ? 'partial' : 'ok'
    const stopped = new Set(rows.filter((r) => r.stopped).map((r) => r.pid))
    for (const pid of fresh) {
      seen.add(pid)
      if (!stopped.has(pid) && stop(pid) === 'refused') partial = true
    }
  }
  return 'partial'
}

/**
 * Children first, the root last: a shell that ran again while its command was still stopped would take
 * the terminal back from it and report it as stopped. At once, so that a console being closed can use it.
 *
 * All of it is done with, whatever the answer: one that was stopped and now refuses is another process
 * with its number.
 *
 * ponytail: births are not compared here as they are on Windows, so a job the user stopped that has taken
 * the number of one we stopped would be continued; to one that runs, SIGCONT does nothing. To close it,
 * keep field 22 of /proc/<pid>/stat (Linux) or lstart from ps (macOS), which do not change, and compare.
 */
export function thawPosix(t: Tree, signal: typeof signalPid = signalPid) {
  for (const { pid } of t.held.splice(0).reverse()) signal(pid, 'SIGCONT')
}

/**
 * Run these trees' next step, each after its own last one. Pause then Resume in quick succession used to
 * run side by side, and the resume could finish first — a no-op on a tree not frozen yet — and then the
 * suspend landed, leaving an agent frozen while its tile said it was running.
 *
 * Trees that wait for the same step (or for none) share one run: each is a PowerShell start that compiles
 * the P/Invoke first, a few hundred milliseconds. One whose last step hangs keeps only itself waiting.
 */
function inOrder<T>(trees: Tree[], run: (trees: Tree[]) => Promise<T[]>): Promise<T>[] {
  const batches = new Map<Promise<unknown> | undefined, Tree[]>()
  for (const t of trees) batches.set(t.busy, [...(batches.get(t.busy) ?? []), t])
  const out = new Map<Tree, Promise<T>>()
  for (const [before, batch] of batches) {
    const ran = Promise.resolve(before).then(() => run(batch))
    batch.forEach((t, i) => {
      t.busy = ran
      out.set(t, ran.then((all) => all[i]!))
    })
    void ran.then(() => batch.forEach((t) => t.busy === ran && (t.busy = undefined)))
  }
  return trees.map((t) => out.get(t)!)
}

/** Freeze these consoles' trees; what became of each, in order. What was frozen stays so until a thaw. */
export const freezeTrees = (trees: Tree[]) =>
  inOrder(trees, async (batch) => {
    const open = batch.filter((t) => !t.closed)
    for (const t of open) holding.add(t)
    const did = !open.length ? [] : IS_WIN ? await freezeWindows(open) : await Promise.all(open.map((t) => freezePosix(t)))
    for (const t of open) if (!holds(t)) holding.delete(t)
    return batch.map((t): Freeze => {
      const how = did[open.indexOf(t)] ?? 'ended'
      // cut off partway, or an earlier try was: some of it may be frozen, so it does not count as running
      return how === 'failed' && holds(t) ? 'unconfirmed' : how
    })
  })

/** Thaw what is held of these trees; whether all of it was, in order. */
export const thawTrees = (trees: Tree[]) =>
  inOrder(trees, async (batch) => {
    // a closed one is wakeAll's or endAll's
    const open = batch.filter((t) => !t.closed)
    if (IS_WIN) await release(open, 'resume')
    else for (const t of open) thawPosix(t)
    for (const t of open) if (!holds(t)) holding.delete(t)
    return batch.map((t) => !holds(t))
  })

/**
 * End a tree that may still be growing. taskkill lists the processes once and ends those, and on a busy
 * machine seconds pass in between: what the tree starts meanwhile runs on, with nothing that leads to it.
 * A frozen process starts nothing, so here the tree is frozen first, then ended.
 *
 * ponytail: a tree that keeps growing through every pass is frozen in part ("partial"). That part is ended,
 * and what it started last runs on. To close it, start the program in a Windows job object, which ends all
 * that was ever started in it; that takes a native module or a helper that starts it.
 */
export async function endTree(root: number | undefined) {
  if (!root || !IS_WIN) return killTree(root)
  const t: Tree = { root, held: [] }
  const how = await freezeTrees([t])[0]!
  await release([t], 'end')
  if (!holds(t)) holding.delete(t)
  // no PowerShell here, or it was cut off: what taskkill can reach. It ends a frozen process too
  if (holds(t) || how === 'failed' || how === 'unconfirmed') killTree(root)
}

/** POSIX: the console is being closed. Let it run again at once, and stop nothing more of it. */
export function wake(t: Tree) {
  t.closed = true
  thawPosix(t)
  holding.delete(t)
}

/**
 * The app is quitting, and nothing could thaw what stays frozen. On POSIX it runs on, like the rest of a
 * closed console that ignores the hangup. On Windows it is ended: it belongs to a console that is ended,
 * whose tree may no longer lead to it. Trees of consoles that have ended before are among these.
 */
export async function letAllGo() {
  const trees = [...holding]
  if (!IS_WIN) return trees.forEach(wake)
  for (const t of trees) t.closed = true
  // a freeze or thaw in flight goes no further, and says how far it got
  for (const cut of runs) cut()
  await Promise.all(trees.map((t) => t.busy))
  await release(trees.filter((t) => t.held.length), 'end', limits.quitMs)
}
