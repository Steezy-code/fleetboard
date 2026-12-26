// Which Space begins push-to-talk. The keys are listened to on the window, before anything on the page has them.
import '../support/renderer-env'
import { mock, test } from 'node:test'
import assert from 'node:assert/strict'

const hands: Record<string, (e: object) => void> = {}
window.addEventListener = ((type: string, fn: never) => void (hands[type] = fn)) as never
await import('@/features/voice')
const { startEngines } = await import('@/engine/engines')
const { useApp } = await import('@/state/store')
const { useVoice } = await import('@/voice/thread')

/** Something on the page, by its tag. */
const thing = (tag: string) => {
  const it = { matches: (sel: string) => sel.split(', ').includes(tag), closest: (sel: string): unknown => (it.matches(sel) ? it : null) }
  return it
}
/** A key goes down on it: whether it began to listen, and whether the page still gets the key. */
function space(target: object, alt = false) {
  let kept = true
  const e = { code: 'Space', key: ' ', altKey: alt, ctrlKey: false, metaKey: false, shiftKey: false, repeat: false, target, preventDefault: () => (kept = false), stopPropagation() {} }
  hands.keydown!(e)
  const began = useVoice.getState().phase === 'listening'
  // (there is no microphone here, and nothing is written down)
  hands.keydown!({ ...e, code: 'Escape', key: 'Escape' })
  useVoice.setState({ phase: 'idle' })
  return { began, kept }
}

test('Space on a button that the keyboard was brought to presses the button; elsewhere on the board it is push-to-talk', () => {
  mock.timers.enable({ apis: ['setInterval'] })
  startEngines()
  useApp.setState({ project: { id: 'p', name: 'p', path: '/p', activeWorkspaceId: 'w', workspaces: [], extras: {} }, panel: null, confirms: [] } as never)
  const [talks, presses] = [{ began: true, kept: false }, { began: false, kept: true }]
  const [button, other] = [thing('button'), thing('button')]
  assert.deepEqual(space(button), presses)
  assert.deepEqual(space(thing('summary')), presses, '"3 more" and the details of a check, which Space opens')
  assert.deepEqual(space(thing('input')), presses)
  assert.deepEqual(space(thing('main')), talks)
  assert.deepEqual(space(button, true), talks, 'Alt+Space from anywhere')
  // one that was clicked keeps the focus, and Space after it is for the board as before
  hands.pointerdown!({ target: button })
  assert.deepEqual([space(button), space(other)], [talks, presses])
  hands.keydown!({ key: 'Tab', code: 'Tab' })
  assert.deepEqual(space(button), presses, 'the keyboard went there after that')
})
