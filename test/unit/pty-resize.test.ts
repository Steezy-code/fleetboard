// The size of a console: its process and main's copy of its screen have the same one.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.FLEETBOARD_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-ptysize-'))
const { PtyManager } = await import('../../src/main/pty')
const { TermScreen } = await import('../../src/main/screen')
const { StatusTracker } = await import('../../src/main/status')

test('a console is given a new size, and is not told again of the one it has', () => {
  const ptys = Object.create(PtyManager.prototype)
  const given: number[][] = []
  const screen = new TermScreen(100, 30)
  ptys.sessions = new Map([['c', { proc: { resize: (...size: number[]) => given.push(size) }, screen, tracker: new StatusTracker(0) }]])
  ptys.resize('c', 100, 30)
  assert.deepEqual(given, [], 'a program draws itself anew for every size it is told')
  ptys.resize('c', 80, 24)
  ptys.resize('c', 80, 24)
  assert.deepEqual([given, screen.cols, screen.rows], [[[80, 24]], 80, 24])
  // smaller than a program is ever made: the size it gets then is the one to compare with
  ptys.resize('c', 5, 2)
  ptys.resize('c', 7, 3)
  assert.deepEqual([given.slice(1), screen.cols, screen.rows], [[[20, 5]], 20, 5])
})
