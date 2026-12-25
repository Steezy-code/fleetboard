// What Fleetboard knows about the installed CLI's version, from the probe to the chip that says so.
import '../support/renderer-env'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { IS_WIN } from '../../src/main/platform'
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
  assert.equal(await probeVersion(cli('echo 2.1.314 (Claude Code)\r\necho more', 'echo "2.1.314 (Claude Code)"\necho more')), '2.1.314 (Claude Code)')
})

test('probe: a CLI that fails, says nothing or cannot start is null, never an error', async () => {
  assert.equal(await probeVersion(cli('exit /b 3', 'exit 3')), null)
  assert.equal(await probeVersion(cli('rem', ':')), null)
  assert.equal(await probeVersion(path.join(os.tmpdir(), 'fb-no-such-cli')), null)
})

test('probe: a CLI that never answers is given up on, whatever it started', async () => {
  const from = Date.now()
  assert.equal(await probeVersion(cli('ping -n 20 127.0.0.1', 'sleep 20 & wait'), 500), null)
  assert.ok(Date.now() - from < 5000, `took ${Date.now() - from} ms`)
})

test('probe: giving up ends all that the CLI started, and what it starts while it is given up on', async () => {
  // a CLI that starts a program, which starts another, and so on. Each writes a dot 20 times a second for as long as it runs
  const file = cli(`"${process.execPath}" "%~dp0next.cjs" 1`, `"${process.execPath}" "$(dirname "$0")/next.cjs" 1 & wait`)
  const dots = path.join(path.dirname(file), 'dots')
  fs.writeFileSync(
    path.join(path.dirname(file), 'next.cjs'),
    `setInterval(() => require('node:fs').appendFileSync(${JSON.stringify(dots)}, '.'), 50)
    const n = Number(process.argv[2])
    setTimeout(() => n < 60 && require('node:child_process').spawn(process.execPath, [__filename, String(n + 1)], { stdio: 'ignore', windowsHide: true }), 100)
    // over by itself after a while, so that a failure here leaves nothing running for long
    setTimeout(() => process.exit(), 90_000)`
  )
  // how long anything takes is the machine's: what counts is that the CLI was running, and that all of it comes to an end
  let ms = 250
  do assert.equal(await probeVersion(file, (ms *= 2)), null)
  while (!fs.existsSync(dots))
  const until = Date.now() + 60_000
  for (let was = -1, now = 0; was !== now; now = fs.statSync(dots).size) {
    was = fs.statSync(dots).size
    assert.ok(Date.now() < until, 'something it started still runs')
    await new Promise((r) => setTimeout(r, 2000))
  }
})

test('probe: a child that came back with no pipes (out of file handles) is null, its error handled', async (t) => {
  let asked = 0
  t.mock.method(childProcess, 'spawn', () => {
    asked++
    const child = new EventEmitter()
    process.nextTick(() => child.emit('error', new Error('spawn EMFILE')))
    return child
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  assert.equal(await probeVersion(path.join(os.tmpdir(), 'fb-cli.exe')), null)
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
