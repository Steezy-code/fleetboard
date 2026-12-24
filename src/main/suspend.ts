// Pause and resume a console's processes on Windows. There is no SIGSTOP there, but Windows has its
// own freeze — NtSuspendProcess — and no way to reach it from Node without a native module. So a small
// PowerShell script does it, the way the Claude hooks already fall back to PowerShell: written once
// beside them, and run with the console's root pid.
//
// A real freeze is the point. node-pty can stop reading a pty instead, which looks like a pause until
// the agent that is not printing anything carries on calling an API with the user's tokens.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { dirs } from './paths'

/**
 * Every process in one console's tree, parents before children. Suspending in that order means a
 * process that could still start a child is frozen before the children under it are read, so the walk
 * cannot be outrun downwards; resume runs it backwards. `root` itself is included even when the system
 * did not report it, so a tree that ended between the walk and now is simply a no-op rather than a gap.
 *
 * ponytail: a child started in the moment between the walk and the suspend is missed — the window is
 * one PowerShell call wide. Close it with a job object (a real freeze of the whole job) if an agent
 * ever turns out to spawn fast enough to slip through.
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
 * It prints "<root> ok" or "<root> failed" for each and exits 1 when any failed. A child that has ended
 * is fine; a root that has, or a process that will not freeze, is a failure. A tree that would only
 * freeze in part is thawed again: freezes count, so one left in it would outlast the retry's Resume.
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
# parents before children, so a process cannot start one behind the walk; the other way to thaw
# a child is never older than its parent: Windows keeps a dead parent's id on its children and reuses
# pids, so one older than the process now holding its parent's pid is not in this tree (treeOf)
$rows = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object { @{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; born = $_.CreationDate } }
$born = @{}
foreach ($r in $rows) { if ($r.born) { $born[$r.pid] = $r.born } }
$kids = @{}
foreach ($r in $rows) {
  if (-not $r.pid -or $r.pid -eq $r.ppid) { continue }
  if ($born.ContainsKey($r.pid) -and $born.ContainsKey($r.ppid) -and $born[$r.pid] -lt $born[$r.ppid]) { continue }
  if (-not $kids.ContainsKey($r.ppid)) { $kids[$r.ppid] = @() }
  $kids[$r.ppid] += $r.pid
}
$bad = 0
foreach ($r1 in $Root.Split(',')) {
  $root1 = [int]$r1
  $order = @()
  $seen = @{}
  $queue = [System.Collections.Queue]::new()
  $queue.Enqueue($root1)
  while ($queue.Count -gt 0) {
    $pid1 = $queue.Dequeue()
    if ($seen.ContainsKey($pid1)) { continue }
    $seen[$pid1] = $true
    $order += $pid1
    if ($kids.ContainsKey($pid1)) { foreach ($k in $kids[$pid1]) { $queue.Enqueue($k) } }
  }
  if ($Action -eq 'resume') { [array]::Reverse($order) }
  $done = @()
  $ok = $true
  foreach ($target in $order) {
    $did = [FbFreeze]::Act($target, $Action -eq 'suspend')
    if ($did -eq 0) { $done += $target }
    elseif ($did -eq 2 -or $target -eq $root1) {
      $ok = $false
      if ($Action -eq 'suspend') { break }
    }
  }
  if (-not $ok -and $Action -eq 'suspend') {
    [array]::Reverse($done)
    foreach ($target in $done) { [void][FbFreeze]::Act($target, $false) }
  }
  if ($ok) { "$root1 ok" } else { "$root1 failed"; $bad = 1 }
}
exit $bad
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

/** per console root: the freeze or thaw in flight, which the next one waits for */
const queued = new Map<number, Promise<unknown>>()

/** Run the script on these roots: the ones it says it did, or null when it did not say (killed, no PowerShell). */
const runScript = (pids: number[], action: 'suspend' | 'resume') =>
  new Promise<Set<number> | null>((resolve) => {
    try {
      execFile('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ensureScript(), '-Root', pids.join(','), '-Action', action], { windowsHide: true, timeout: 20_000 }, (_e, out) => {
        const said = [...String(out).matchAll(/^(\d+) (ok|failed)\s*$/gm)]
        resolve(said.length === pids.length ? new Set(said.filter((m) => m[2] === 'ok').map((m) => Number(m[1]))) : null)
      })
    } catch {
      resolve(null)
    }
  })

/**
 * Freeze or thaw consoles' process trees with one script run; the roots it was done to.
 *
 * Each call is a PowerShell start that compiles the P/Invoke first, a few hundred milliseconds, and
 * they used to run side by side: Pause then Resume (or Pause all, Resume all) in quick succession let
 * the resume finish first — a no-op on a tree not frozen yet — and then the suspend landed, leaving an
 * agent frozen while its tile said it was running. In order, the last one asked is the one that holds.
 */
export function suspendTrees(pids: number[], action: 'suspend' | 'resume'): Promise<Set<number>> {
  if (!pids.length) return Promise.resolve(new Set())
  const next = Promise.all(pids.map((pid) => queued.get(pid))).then(async () => {
    const did = await runScript(pids, action)
    if (did) return did
    // Cut off partway, some of it may be frozen, and it is about to be reported as running: thaw it.
    // Thawing what is not frozen does nothing.
    if (action === 'suspend') await runScript(pids, 'resume')
    return new Set<number>()
  })
  for (const pid of pids) queued.set(pid, next)
  void next.then(() => {
    for (const pid of pids) if (queued.get(pid) === next) queued.delete(pid)
  })
  return next
}

/** One console's tree; whether it was done. */
export const suspendTree = async (pid: number | undefined, action: 'suspend' | 'resume') => !!pid && (await suspendTrees([pid], action)).has(pid)
