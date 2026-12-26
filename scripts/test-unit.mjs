// `npm test`: every unit test, on any OS. On Windows the ones that drive POSIX processes directly
// (/bin/sh fakes, process groups, /proc) are left out; test/e2e/windows.test.ts covers that ground there.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { refusedHere } from '../test/support/posix-only.mjs'
import { removeTree } from '../test/support/remove-tree.mjs'

/**
 * How long one test may take: the slowest needs about half a minute on a busy machine. Node 22 (.nvmrc, CI)
 * counts it for each file instead, all its tests together, and ends a file that takes longer. So it goes by the
 * slowest file: as-shown.test.ts, nearly all of it git at work, took six to eight minutes on a busy Windows machine.
 *
 * ponytail: a test that never settles is ended only after these ten minutes. And a newer Node has no such limit
 * for a whole file: one that leaves something open (a timer, a server, a child process) once its tests are done,
 * or have run out of time, still holds up the run for good.
 */
const TEST_MS = 600_000

const dir = path.join('test', 'unit')
const files = fs
  .readdirSync(dir)
  .filter((f) => f.endsWith('.test.ts'))
  .filter((f) => !refusedHere(f))
  .sort()
  .map((f) => path.join(dir, f))

// The tests' temp folders go into one of this run's own, and with it at the end. Its name is short, for what
// cannot take a long path on Windows, and its path is not resolved: a test gets the form it would have got (a
// short name on Windows, /var on macOS).
// ponytail: a run that is itself ended (Ctrl+C) leaves its folder behind.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-'))
Object.assign(process.env, { TEMP: tmp, TMP: tmp, TMPDIR: tmp })
const r = spawnSync(process.execPath, ['--enable-source-maps', '--import', './test/support/register.mjs', '--test', `--test-timeout=${TEST_MS}`, ...process.argv.slice(2), ...files], { stdio: 'inherit' })
try {
  removeTree(tmp)
} catch (e) {
  console.log(`Not all of this run's temp folder could be removed: ${e.message}`)
}
process.exit(r.status ?? 1)
