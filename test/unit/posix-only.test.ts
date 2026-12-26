// A test whose fake CLI only POSIX can run would start the user's real one on Windows. It has: twice.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
// @ts-expect-error plain JavaScript, because scripts/test-unit.mjs reads it without the loader
import { POSIX_ONLY } from '../support/posix-only.mjs'

const unit = import.meta.dirname

test('every unit test that puts a fake CLI on PATH the POSIX way is on the list', () => {
  const found = fs.readdirSync(unit).filter((f) => f.endsWith('.test.ts') && /:\$\{process\.env\.PATH/.test(fs.readFileSync(path.join(unit, f), 'utf8')))
  // (this file has the pattern in the line above, escaped, so it does not find itself)
  assert.deepEqual(found.filter((f) => !POSIX_ONLY.has(f.replace(/\.test\.ts$/, ''))), [])
  for (const name of POSIX_ONLY) assert.ok(fs.existsSync(path.join(unit, `${name}.test.ts`)), `${name} is still a test`)
})

test('on Windows such a file is refused before any of it runs', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  // a harmless file under one of the names, never the real one: if the guard is broken it only leaves a mark
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-posix-only-'))
  try {
    const mark = path.join(dir, 'ran')
    // Windows opens a file by its name in any case
    const [file, cased] = ['pty-send.test.ts', path.join('cased', 'Pty-Send.test.ts')].map((f) => path.join(dir, f)) as [string, string]
    fs.mkdirSync(path.dirname(cased))
    for (const f of [file, cased]) fs.writeFileSync(f, `import fs from 'node:fs'\nfs.writeFileSync(${JSON.stringify(mark)}, '')\n`)
    const { NODE_TEST_CONTEXT: _, ...env } = process.env
    for (const args of [['--test', file], [file], ['--test', cased], [cased]]) {
      const r = spawnSync(process.execPath, ['--import', './test/support/register.mjs', ...args], { cwd: path.resolve(unit, '../..'), env, encoding: 'utf8' })
      assert.notEqual(r.status, 0)
      assert.match(r.stdout + r.stderr, /would start the real CLI/)
      assert.equal(fs.existsSync(mark), false, 'nothing in it ran')
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
