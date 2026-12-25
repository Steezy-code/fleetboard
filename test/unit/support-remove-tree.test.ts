// `npm test` deletes the temp folder it made for the run. Tests put links to real folders in it, so what a
// link leads to has to be there afterwards.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
// @ts-expect-error plain JavaScript, because scripts/test-unit.mjs reads it without the loader
import { removeTree } from '../support/remove-tree.mjs'

const link = (to: string, at: string) => fs.symlinkSync(to, at, process.platform === 'win32' ? 'junction' : 'dir')

test('a tree is removed with the links in it, and nothing they lead to', () => {
  const at = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-tree-'))
  const [run, real] = [path.join(at, 'run'), path.join(at, 'real')]
  fs.mkdirSync(path.join(real, 'sub'), { recursive: true })
  for (const f of ['a.txt', 'sub/b.txt']) fs.writeFileSync(path.join(real, f), f)
  fs.mkdirSync(path.join(run, 'deep', 'er'), { recursive: true })
  fs.writeFileSync(path.join(run, 'deep', 'read-only'), '', { mode: 0o444 }) // as git leaves its objects
  link(real, path.join(run, 'link'))
  link(path.join(real, 'sub'), path.join(run, 'deep', 'er', 'link'))
  link(path.join(at, 'gone'), path.join(run, 'dead'))
  link(run, path.join(run, 'deep', 'loop'))

  removeTree(run)
  assert.deepEqual(fs.readdirSync(at), ['real'])
  assert.deepEqual(['a.txt', 'sub/b.txt'].map((f) => fs.readFileSync(path.join(real, f), 'utf8')), ['a.txt', 'sub/b.txt'])
  removeTree(at)
})

test('a folder that is itself a link is not entered', () => {
  const at = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-tree-'))
  fs.mkdirSync(path.join(at, 'real'))
  fs.writeFileSync(path.join(at, 'real', 'a.txt'), 'a')
  link(path.join(at, 'real'), path.join(at, 'run'))
  assert.throws(() => removeTree(path.join(at, 'run')), /is a link/)
  assert.equal(fs.readFileSync(path.join(at, 'real', 'a.txt'), 'utf8'), 'a')
  removeTree(at)
})
