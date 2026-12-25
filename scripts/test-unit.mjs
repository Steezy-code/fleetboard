// `npm test`: every unit test, on any OS. On Windows the ones that drive POSIX processes directly
// (/bin/sh fakes, process groups, /proc) are left out; test/e2e/windows.test.ts covers that ground there.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { refusedHere } from '../test/support/posix-only.mjs'

const dir = path.join('test', 'unit')
const files = fs
  .readdirSync(dir)
  .filter((f) => f.endsWith('.test.ts'))
  .filter((f) => !refusedHere(f))
  .sort()
  .map((f) => path.join(dir, f))
const r = spawnSync(process.execPath, ['--enable-source-maps', '--import', './test/support/register.mjs', '--test', ...process.argv.slice(2), ...files], { stdio: 'inherit' })
process.exit(r.status ?? 1)
