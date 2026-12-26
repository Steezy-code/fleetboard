// How long a toast stays: long enough to read. A refusal of 300 characters used to leave after 4.2 s,
// like "Saved", and a toast cannot be selected or brought back.
import '../support/renderer-env'
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'

mock.timers.enable({ apis: ['setTimeout'] })
const { toastMs, useApp } = await import('@/state/store')

test('a toast stays 4.2 s, or 60 ms for each character if that is longer, and never more than 20 s', () => {
  assert.equal(toastMs(''), 4200)
  assert.equal(toastMs('Saved'), 4200)
  assert.equal(toastMs('x'.repeat(70)), 4200)
  assert.equal(toastMs('x'.repeat(71)), 4260)
  assert.equal(toastMs('x'.repeat(300)), 18_000)
  assert.equal(toastMs('x'.repeat(333)), 19_980)
  assert.equal(toastMs('x'.repeat(334)), 20_000)
  assert.equal(toastMs('x'.repeat(5000)), 20_000)
})

test('one with a button stays 9 s at least, and as long as its text needs', () => {
  assert.equal(toastMs('Closed', true), 9000)
  assert.equal(toastMs('x'.repeat(150), true), 9000)
  assert.equal(toastMs('x'.repeat(200), true), 12_000)
  assert.equal(toastMs('x'.repeat(5000), true), 20_000)
})

test('a long warning is still there after a short one has gone', () => {
  const texts = () => useApp.getState().toasts.map((t) => t.text)
  const long = 'x'.repeat(300)
  useApp.getState().toast('Saved')
  useApp.getState().toast(long, 'warn')
  mock.timers.tick(4199)
  assert.deepEqual(texts(), ['Saved', long])
  mock.timers.tick(1)
  assert.deepEqual(texts(), [long])
  mock.timers.tick(13_799)
  assert.deepEqual(texts(), [long])
  mock.timers.tick(1)
  assert.deepEqual(texts(), [])
})
