// A check's receipt when the shell has more credentials than the Night log keeps names for. Its own file:
// the environment a check is given is read once per process.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-receipt-'))
process.env.FLEETBOARD_HOME = path.join(sandbox, 'home')
for (let i = 0; i < 200; i++) process.env[`FB_${String(i).padStart(3, '0')}_TOKEN`] = 'x'
const { observeCheck } = await import('../../src/main/live')
const { read } = await import('../../src/main/journal')

const cwd = path.join(sandbox, 'repo')
fs.mkdirSync(cwd)
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' }).trim()
git('init', '-q')
fs.writeFileSync(path.join(cwd, 'pass.js'), '')
git('add', '.')
git('commit', '-qm', 'check')
const head = git('rev-parse', 'HEAD')

const receiptOf = (projectId: string) => read().find((e) => e.kind === 'check' && e.detail?.projectId === projectId)

test('200 withheld variables: the receipt keeps the first 30 names, how many there were, and everything else', async () => {
  const run = await observeCheck({ projectId: 'many', projectPath: '/p' }, cwd, 'node pass.js', head)
  assert.ok(run.withheld!.length >= 200)
  const { detail, text } = receiptOf('many')!
  assert.deepEqual([detail?.head, detail?.code, detail?.verdict], [head, 0, 'passed'])
  assert.deepEqual(detail?.withheld, run.withheld!.slice(0, 30))
  assert.equal(detail?.withheldCount, run.withheld!.length)
  assert.match(text, new RegExp(`ran without ${run.withheld!.length} variables$`))
})

test('names too long for the journal cost names, never the rest of the receipt', async () => {
  // as long as a command may be (commandLike), which leaves little room beside it
  const command = `node pass.js ${'"'.repeat(286)}`
  const { receipt } = await import('../../src/main/live')
  const withheld = Array.from({ length: 30 }, (_, i) => `${'LONG_'.repeat(30)}${i}_TOKEN`)
  receipt({ projectId: 'long', projectPath: '/p' }, cwd, command, { at: Date.now(), code: 0, head, stable: true, withheld }, 5)
  const detail = receiptOf('long')?.detail
  assert.deepEqual([detail?.head, detail?.code, detail?.verdict, detail?.withheldCount], [head, 0, 'passed', 30])
  assert.ok((detail!.withheld as string[]).length > 0)
})
