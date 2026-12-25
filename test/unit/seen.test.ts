// With backgroundThrottling off the page takes itself to be visible always, so main tells it when nobody can see it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { powerMonitor } from 'electron'
import { tellSeen } from '../../src/main/seen'

test('the page is told when its window is minimized or hidden, and when the computer sleeps', () => {
  const state = { visible: true, minimized: false, destroyed: false }
  const win = Object.assign(new EventEmitter(), { isVisible: () => state.visible, isMinimized: () => state.minimized, isDestroyed: () => state.destroyed })
  const told: unknown[][] = []
  tellSeen(win as never, (...args) => void told.push(args))
  const on = (from: EventEmitter, event: string, now: Partial<typeof state> = {}) => {
    Object.assign(state, now)
    from.emit(event)
    return told.splice(0)
  }
  const [seen, unseen] = [[['win:seen', true]], [['win:seen', false]]]
  const power = powerMonitor as unknown as EventEmitter

  assert.deepEqual(told, [], 'nothing until something changes')
  assert.deepEqual(on(win, 'minimize', { minimized: true }), unseen)
  assert.deepEqual(on(win, 'restore', { minimized: false }), seen)
  assert.deepEqual(on(win, 'hide', { visible: false }), unseen)
  assert.deepEqual(on(win, 'show', { visible: true }), seen)
  assert.deepEqual(on(power, 'suspend'), unseen)
  assert.deepEqual(on(power, 'resume'), seen)
  on(win, 'minimize', { minimized: true })
  on(power, 'suspend')
  assert.deepEqual(on(power, 'resume'), [], 'awake, but still minimized')
  assert.deepEqual(on(win, 'enter-full-screen', { minimized: false }), seen, 'a full-screen window comes back with this, and no restore')

  assert.deepEqual(on(win, 'show'), [], 'started a second time: it was on screen all along')
  assert.deepEqual(on(win, 'focus'), [])
  for (const back of ['focus', 'show', 'restore']) {
    assert.deepEqual(on(power, 'suspend'), unseen)
    assert.deepEqual(on(win, back), seen, `somebody is there: the wake-up may never be told (${back})`)
    assert.deepEqual(on(power, 'resume'), seen, 'the page starts over: what it counted since may be the sleep')
  }
  assert.deepEqual(on(power, 'suspend', { destroyed: true }), [], 'the window is gone')
})
