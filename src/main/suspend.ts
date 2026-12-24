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
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { Freeze } from '@shared/stop'
import { dirs } from './paths'
import { IS_WIN } from './platform'

/** One console's processes, and what is frozen of them. */
export interface Tree {
  root: number
  /**
   * What to thaw, in the order it was frozen. Windows counts freezes, so a process frozen twice is here
   * twice. On POSIX a negative one is a process group.
   */
  held: number[]
  /** the freeze or thaw in flight, which the next one waits for */
  busy?: Promise<unknown>
}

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
 * PROCESS_SUSPEND_RESUME only: the handle this opens can do nothing to a process but freeze and thaw
 * it. The walk and the calls are one script, so a pause is one process start rather than one per
 * process in the tree — or per console: -Root takes several, comma-separated.
 *
 * suspend takes roots. For each process it prints "<root> try <pid>" before it touches it, and
 * "<root> not <pid>" when that did not freeze it; so however the run ends, what may be frozen is known.
 * Then one verdict per root: ok, partial (the root is frozen and something under it is not, or new
 * processes kept coming), failed (the root itself would not freeze) or ended.
 *
 * resume takes "<root>:<pid>:<pid>…" and thaws those pids in that order. Thawing what is not frozen, or
 * has ended, does nothing.
 */
const PS_SUSPEND = `param([Parameter(Mandatory=$true)][string]$Root, [Parameter(Mandatory=$true)][ValidateSet('suspend','resume')][string]$Action)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class FbFreeze {
  [DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr handle);
  [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr OpenProcess(int access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr handle);
  // 0: done, 1: it has ended, 2: it could not be done
  public static int Act(int pid, bool suspend) {
    IntPtr h = OpenProcess(0x0800, false, pid);
    if (h == IntPtr.Zero) return Marshal.GetLastWin32Error() == 87 ? 1 : 2;
    try {
      int status = suspend ? NtSuspendProcess(h) : NtResumeProcess(h);
      return status >= 0 ? 0 : status == unchecked((int)0xC000010A) ? 1 : 2;
    } finally { CloseHandle(h); }
  }
}
'@
function Say($line) { [Console]::Out.WriteLine($line) }
if ($Action -eq 'resume') {
  foreach ($r1 in $Root.Split(',')) {
    $pids = $r1.Split(':')
    $verdict = 'ok'
    for ($i = 1; $i -lt $pids.Count; $i++) { if ([FbFreeze]::Act([int]$pids[$i], $false) -eq 2) { $verdict = 'failed' } }
    Say "$($pids[0]) $verdict"
  }
  exit 0
}
$trees = @($Root.Split(',') | ForEach-Object { @{ root = [int]$_; seen = @{}; partial = $false; verdict = '' } })
$born = @{}
for ($pass = 1; $pass -le ${PASSES}; $pass++) {
  $left = @($trees | Where-Object { -not $_.verdict })
  if (-not $left.Count) { break }
  $rows = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object { @{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; born = $_.CreationDate } }
  # a child is never older than its parent: Windows keeps a dead parent's id on its children and reuses
  # pids, so one older than the process that had its parent's pid is not in this tree (treeOf). A parent
  # that has ended since the first pass keeps the birth it had then
  $now = @{}
  foreach ($r in $rows) { if ($r.born) { $now[$r.pid] = $r.born; if (-not $born.ContainsKey($r.pid)) { $born[$r.pid] = $r.born } } }
  $kids = @{}
  foreach ($r in $rows) {
    if (-not $r.pid -or $r.pid -eq $r.ppid) { continue }
    if ($now.ContainsKey($r.ppid) -and $now[$r.ppid] -ne $born[$r.ppid]) { continue }
    if ($born.ContainsKey($r.pid) -and $born.ContainsKey($r.ppid) -and $born[$r.pid] -lt $born[$r.ppid]) { continue }
    if (-not $kids.ContainsKey($r.ppid)) { $kids[$r.ppid] = @() }
    $kids[$r.ppid] += $r.pid
  }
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
      Say "$root1 try $pid1"
      $did = [FbFreeze]::Act($pid1, $true)
      if ($did -ne 0) { Say "$root1 not $pid1" }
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

/** What the script said, line by line: all of it, or what it got to say before it was cut off. */
const runScript = (root: string, action: 'suspend' | 'resume') =>
  new Promise<string[][]>((resolve) => {
    try {
      execFile('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ensureScript(), '-Root', root, '-Action', action], { windowsHide: true, timeout: 20_000 }, (_e, out) =>
        // whole lines only: the last one may have been cut in the middle of a pid
        resolve([...String(out).matchAll(/^(\d+) (\w+)(?: (\d+))?\r?\n/gm)].map((m) => m.slice(1)))
      )
    } catch {
      resolve([])
    }
  })

async function freezeWindows(trees: Tree[]): Promise<Freeze[]> {
  const said = await runScript(trees.map((t) => t.root).join(','), 'suspend')
  return trees.map((t) => {
    const lines = said.filter((l) => Number(l[0]) === t.root)
    const not = new Set(lines.filter((l) => l[1] === 'not').map((l) => l[2]))
    const held = lines.filter((l) => l[1] === 'try' && !not.has(l[2])).map((l) => Number(l[2]))
    t.held.push(...held)
    const verdict = lines.find((l) => ['ok', 'partial', 'failed', 'ended'].includes(l[1]!))?.[1] as Freeze | undefined
    // cut off: before it touched this tree, which then runs as it did, or partway (freezeTrees)
    return verdict ?? 'failed'
  })
}

async function thawWindows(trees: Tree[]): Promise<boolean[]> {
  const some = trees.filter((t) => t.held.length)
  // children before parents, so nothing is left frozen under a parent that runs again
  const said = some.length ? await runScript(some.map((t) => [t.root, ...[...t.held].reverse()].join(':')).join(','), 'resume') : []
  return trees.map((t) => !t.held.length || said.some((l) => Number(l[0]) === t.root && l[1] === 'ok'))
}

/** `ps -A -o pid=,ppid=` */
export const parsePs = (out: string) => [...out.matchAll(/^\s*(\d+)\s+(\d+)\s*$/gm)].map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]) }))

type Rows = { pid: number; ppid: number }[]
const listPosix = () =>
  new Promise<Rows | null>((resolve) => execFile('ps', ['-A', '-o', 'pid=,ppid='], { timeout: 10_000, maxBuffer: 16 * 1024 * 1024 }, (e, out) => resolve(e ? null : parsePs(out))))

/** Signal a process, or a group when negative. */
export function signalPid(pid: number, sig: NodeJS.Signals): 'done' | 'ended' | 'refused' {
  try {
    process.kill(pid, sig)
    return 'done'
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH' ? 'ended' : 'refused'
  }
}

/** Stop one tree: the root, its process group, then every descendant, listed again until none is new. */
export async function freezePosix(t: Tree, list: () => Promise<Rows | null> = listPosix, signal: typeof signalPid = signalPid): Promise<Freeze> {
  // 0 and -1 are not processes but "my own group" and "everything I may signal"
  if (!(t.root > 1)) return 'failed'
  const root = signal(t.root, 'SIGSTOP')
  if (root !== 'done') return root === 'ended' ? 'ended' : 'failed'
  t.held.push(t.root)
  // a group signal succeeds when any one member took it, so it settles nothing: the walk below does
  if (signal(-t.root, 'SIGSTOP') === 'done') t.held.push(-t.root)
  const seen = new Set([t.root])
  let partial = false
  for (let pass = 0; pass < PASSES; pass++) {
    const rows = await list()
    if (!rows) return 'partial'
    const fresh = new Set([...seen].flatMap((pid) => treeOf(rows, pid)).filter((pid) => pid > 1 && !seen.has(pid)))
    if (!fresh.size) return partial ? 'partial' : 'ok'
    for (const pid of fresh) {
      seen.add(pid)
      const did = signal(pid, 'SIGSTOP')
      if (did === 'done') t.held.push(pid)
      else if (did === 'refused') partial = true
    }
  }
  return 'partial'
}

/**
 * Children first, the root last: a shell that ran again while its command was still stopped would take
 * the terminal back from it and report it as stopped. At once, so that a console being closed can use it.
 */
export function thawPosix(t: Tree, signal: typeof signalPid = signalPid): boolean {
  const left = [...t.held].reverse().filter((pid) => signal(pid, 'SIGCONT') === 'refused')
  t.held = left.reverse()
  return !left.length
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
    const did = IS_WIN ? await freezeWindows(batch) : await Promise.all(batch.map((t) => freezePosix(t)))
    // cut off partway, or an earlier try was: some of it may be frozen, so it does not count as running
    return did.map((d, i) => (d === 'failed' && batch[i]!.held.length ? 'unconfirmed' : d))
  })

/** Thaw what is held of these trees; whether all of it was, in order. */
export const thawTrees = (trees: Tree[]) =>
  inOrder(trees, async (batch) => {
    const did = IS_WIN ? await thawWindows(batch) : batch.map((t) => thawPosix(t))
    did.forEach((ok, i) => ok && (batch[i]!.held = []))
    return did
  })
