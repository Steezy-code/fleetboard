// What Fleetboard knows about the installed CLI's version, from the probe to the chip that says so.
import '../support/renderer-env'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import childProcess, { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { IS_WIN, systemProgram } from '../../src/main/platform'
import { TESTED } from '../../src/shared/capabilities'

// giving up writes a script beside the hooks (suspend.ts)
process.env.FLEETBOARD_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-ver-home-'))
const { probeVersion } = await import('../../src/main/agents')
const { useApp } = await import('@/state/store')
const { VersionChip } = await import('@/chrome/VersionChip')

/** A stand-in CLI that is started the way an installed one is: a .cmd on Windows, a script elsewhere. */
function cli(win: string, posix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-ver-'))
  const file = path.join(dir, IS_WIN ? 'cli.cmd' : 'cli')
  fs.writeFileSync(file, IS_WIN ? `@echo off\r\n${win}\r\n` : `#!/bin/sh\n${posix}\n`, { mode: 0o755 })
  return file
}

test('probe: the first line the CLI prints', async () => {
  assert.deepEqual(await probeVersion(cli('echo 2.1.314 (Claude Code)\r\necho more', 'echo "2.1.314 (Claude Code)"\necho more'), 60_000), { version: '2.1.314 (Claude Code)' })
})

test('probe: a CLI that fails or cannot start says why; one that says nothing is only without a version', async () => {
  assert.deepEqual(await probeVersion(cli('exit /b 3', 'exit 3'), 60_000), { version: null, problem: 'it ended with code 3 and no message' })
  assert.deepEqual(await probeVersion(cli('rem', ':'), 60_000), { version: null })
  const gone = await probeVersion(path.join(os.tmpdir(), 'fb-no-such-cli'))
  assert.equal(gone.version, null)
  assert.match(gone.problem!, /ENOENT/)
})

test('probe: of what a failed CLI prints, the line that names the error, as plain text and not without end', async () => {
  const file = cli(`"${process.execPath}" "%~dp0crash.cjs"`, `exec "${process.execPath}" "$(dirname "$0")/crash.cjs"`)
  const crash = (js: string) => fs.writeFileSync(path.join(path.dirname(file), 'crash.cjs'), `process.exitCode = 1; ${js}`)
  crash(`console.error("node:internal/modules/cjs/loader:1228\\n  throw err;\\n\\n\\x1b[31mError: Cannot find module 'yoga.wasm'\\x1b[0m\\n    at x")`)
  assert.deepEqual(await probeVersion(file, 60_000), { version: null, problem: "Error: Cannot find module 'yoga.wasm'" })
  crash(`console.log('This needs a newer Node. ' + 'x'.repeat(5000))`)
  const { problem } = await probeVersion(file, 60_000)
  assert.match(problem!, /^This needs a newer Node\. x+…$/)
  assert.equal(problem!.length, 160)
})

test('probe: a CLI that never answers is given up on, whatever it started', async () => {
  const from = Date.now()
  assert.deepEqual(await probeVersion(cli('ping -n 20 127.0.0.1', 'sleep 20 & wait'), 500), { version: null }, 'slow is not broken')
  assert.ok(Date.now() - from < 5000, `took ${Date.now() - from} ms`)
})

/** The number and the command line of each process that has `text` in it, a frozen one too. */
const running = (text: string) =>
  (IS_WIN
    ? execFileSync(systemProgram('WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | % { "$($_.ProcessId) $($_.CommandLine)" }'], { encoding: 'utf8', windowsHide: true, maxBuffer: 1e8 })
    : execFileSync('ps', ['-A', '-ww', '-o', 'pid=', '-o', 'args='], { encoding: 'utf8', maxBuffer: 1e8 })
  )
    .split('\n')
    .filter((line) => line.includes(text))

test('probe: giving up ends all that the CLI started, and what it starts while it is given up on', async () => {
  // a CLI that starts a program, which starts another, and so on
  const file = cli(`"${process.execPath}" "%~dp0next.cjs" 1`, `"${process.execPath}" "$(dirname "$0")/next.cjs" 1 & wait`)
  const ran = path.join(path.dirname(file), 'ran')
  fs.writeFileSync(
    path.join(path.dirname(file), 'next.cjs'),
    `require('node:fs').writeFileSync(${JSON.stringify(ran)}, '')
    const n = Number(process.argv[2])
    setTimeout(() => n < 60 && require('node:child_process').spawn(process.execPath, [__filename, String(n + 1)], { stdio: 'ignore', windowsHide: true }), 100)
    // over by itself after a while, so that a failure here leaves nothing running for long
    setTimeout(() => process.exit(), 180_000)`
  )
  // how long anything takes is the machine's: what counts is that the CLI was running, and that all of it comes to an end
  let ms = 250
  do assert.deepEqual(await probeVersion(file, (ms *= 2)), { version: null })
  while (!fs.existsSync(ran))
  // gone, and not only silent: one that is left frozen says nothing either
  const until = Date.now() + 60_000
  let left: string[]
  do {
    await new Promise((r) => setTimeout(r, 500))
    left = running(path.basename(path.dirname(file)))
  } while (left.length && Date.now() < until)
  // a frozen one would keep this file from ending as well
  for (const line of left)
    try {
      process.kill(parseInt(line))
    } catch {
      /* gone since */
    }
  assert.deepEqual(left, [])
})

/** The next processes are not started: `start` gives what comes in their place. */
function instead(t: TestContext, start: (args: string[]) => EventEmitter) {
  t.mock.method(childProcess, 'spawn', (_file: string, args: string[]) => start(args))
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
}

test('probe: a CLI that has ended is not ended again: its number may be another’s by now', { skip: !IS_WIN }, async (t) => {
  // a number no process here has
  const cli = { pid: 0x3ffffffc, exitCode: null as number | null, signalCode: null as string | null }
  const helpers: string[] = []
  let probe = true
  instead(t, (args) => {
    // what the CLI started holds its output open, so there is no "close"
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough() }, probe && cli)
    if (!probe) {
      helpers.push(args.join(' '))
      process.nextTick(() => child.emit('error', new Error('not here')))
    }
    probe = false
    return child
  })
  for (const [ended, want] of [[{ exitCode: 0 }, 0], [{ exitCode: null, signalCode: 'SIGTERM' }, 0], [{ signalCode: null }, 1]] as const) {
    Object.assign(cli, ended)
    probe = true
    assert.deepEqual(await probeVersion(path.join(os.tmpdir(), 'fb-cli.exe'), 10), { version: null })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(helpers.length, want, JSON.stringify(ended))
  }
  assert.match(helpers[0]!, new RegExp(`-Root ${cli.pid} `), 'one that runs is')
})

test('probe: a child that came back with no pipes (out of file handles) says so, its error handled', async (t) => {
  let asked = 0
  instead(t, () => {
    asked++
    const child = new EventEmitter()
    process.nextTick(() => child.emit('error', new Error('spawn EMFILE')))
    return child
  })
  assert.deepEqual(await probeVersion(path.join(os.tmpdir(), 'fb-cli.exe')), { version: null, problem: 'spawn EMFILE' })
  // an error event nobody listens to would surface here, after the probe has answered
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(asked, 1)
})

// server rendering reads the store's initial state
const chip = (agentId: string, version?: string | null) => {
  useApp.getInitialState().agents = version === undefined ? [] : [{ id: agentId, path: `/bin/${agentId}`, version }]
  return renderToStaticMarkup(createElement(VersionChip, { agentId }))
}

test('chip: shown for a newer CLI, with what to do about it', () => {
  const html = chip('claude', '99.0.0 (Claude Code)')
  assert.match(html, />Newer than tested</)
  assert.ok(html.includes(`title="Fleetboard was checked against ${TESTED.claude}. Read the terminal before approving."`), html)
})

test('chip: nothing for a tested, unknown or not yet probed version, or a CLI that is not integrated', () => {
  assert.equal(chip('claude', `${TESTED.claude}.310`), '')
  assert.equal(chip('claude', null), '')
  assert.equal(chip('claude'), '')
  assert.equal(chip('aider', '99.0.0'), '')
})
