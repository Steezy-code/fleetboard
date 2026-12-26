// What test/support/register.mjs gives each test file: a Fleetboard folder of its own. Loading anything of
// src/main makes folders there at once, and without this they were made in the user's real ~/.fleetboard.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'

const root = path.resolve(import.meta.dirname, '../..')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-test-home-'))
// "~" is a folder of this test in all it starts: should this ever fail, the app makes its folders in here
const home = path.join(dir, 'home')
fs.mkdirSync(home)

/** Two test files run as `npm test` runs them: the folder the app took in each, and in a process that one started. */
function folders(own: Record<string, string> = {}) {
  const files = ['a', 'b'].map((n) => path.join(dir, `${n}.test.mjs`))
  for (const f of files)
    fs.writeFileSync(f, `
      import fs from 'node:fs'
      import { execFileSync } from 'node:child_process'
      import { ROOT } from ${JSON.stringify(pathToFileURL(path.join(root, 'src/main/paths.ts')).href)}
      const child = execFileSync(process.execPath, ['-p', 'process.env.FLEETBOARD_HOME'], { encoding: 'utf8' }).trim()
      fs.writeFileSync(${JSON.stringify(`${f}.json`)}, JSON.stringify([ROOT, child]))
    `)
  const { NODE_TEST_CONTEXT: _, FLEETBOARD_HOME: __, ...env } = process.env
  const r = spawnSync(process.execPath, ['--import', './test/support/register.mjs', '--test', ...files], { cwd: root, encoding: 'utf8', env: { ...env, HOME: home, USERPROFILE: home, TEMP: dir, TMP: dir, TMPDIR: dir, ...own } })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  return files.map((f) => JSON.parse(fs.readFileSync(`${f}.json`, 'utf8')) as [string, string])
}

test('a test file that names no Fleetboard folder gets one of its own below the temp folder, and so do the processes it starts', () => {
  const [a, b] = folders()
  for (const [app, child] of [a, b]) {
    assert.equal(path.dirname(app), dir, 'below the temp folder, not in the home folder')
    assert.equal(child, app)
  }
  assert.notEqual(a[0], b[0], 'two files run at the same time and do not share one')
})

test('a Fleetboard folder that is already named is kept', () => {
  const mine = path.join(dir, 'mine')
  assert.deepEqual(folders({ FLEETBOARD_HOME: mine }), [[mine, mine], [mine, mine]])
})
