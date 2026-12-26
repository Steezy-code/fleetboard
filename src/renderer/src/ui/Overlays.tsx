import { useEffect, useId } from 'react'
import { SETTLE_MS, shows, useOnScreen } from '../lib/onScreen'
import { AnswerButton } from './AnswerButton'
import { useDialog } from './useDialog'
import { useApp } from '../state/store'

/** Toasts and confirmation dialogs. */
export function Overlays() {
  const toasts = useApp((s) => s.toasts)
  const confirms = useApp((s) => s.confirms)
  const c = confirms[0]
  return (
    <>
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.tone ?? ''} ${t.action ? 'with-action' : ''}`}>
            {t.text}
            {t.action && (
              <button
                className="btn sm"
                onClick={() => {
                  t.action!.run()
                  useApp.setState((s) => ({ toasts: s.toasts.filter((x) => x.id !== t.id) }))
                }}
              >
                {t.action.label}
              </button>
            )}
          </div>
        ))}
      </div>
      {c && <Confirmation c={c} />}
    </>
  )
}

/**
 * When the last one was answered or a panel closed, or the app gave a terminal the keyboard (typeInto). In the first moment
 * after that a click or a key that comes twice was for what is gone, also when another question is there now.
 */
const handedOn = () => useOnScreen.getState().keys
useApp.subscribe(({ confirms, panel }, { confirms: [was], panel: open }) => {
  if ((was && confirms[0] !== was) || (open && !panel)) shows('keys', {})
})
/** The key that went down last, and when. ('' for a click, and for a key with Alt: that is for push-to-talk.) */
let last = ''
let pressed = -Infinity
/** The one that handed them on, until another one is pressed: that one is meant for what is there. */
let by: string | null = null
useOnScreen.subscribe(({ keys }, was) => {
  if (keys !== was.keys) by = last
})
// Nobody knows what has the focus then: a card of the Inbox's, or a terminal, where Enter says yes to the agent's question.
// So the same key once more goes nowhere, but for a space behind text, and in a terminal no Enter does. Caught before all
// others see it. And Escape that is held down closes one thing, whatever that was.
window.addEventListener('keydown', (e) => {
  // on their own they are no key yet
  if (['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) return
  if (!e.repeat) [last, pressed] = [e.altKey ? '' : e.key, performance.now()]
  const at = e.target as HTMLInputElement
  const terminal = !!at.closest?.('.console-body')
  const typed = e.key === ' ' && !terminal && at.selectionStart
  const again = e.key === by && !e.altKey && ['Enter', ' ', 'Escape'].includes(e.key) && !typed
  const first = by !== null && pressed - handedOn() <= SETTLE_MS
  if ((first && (again || (terminal && e.key === 'Enter'))) || (e.repeat && e.key === 'Escape')) {
    e.preventDefault()
    e.stopImmediatePropagation()
  } else if (!e.repeat) by = null
}, true)
window.addEventListener('pointerdown', (e) => {
  last = ''
  const at = e.target as Element
  // whoever clicks into a terminal means it
  if (at.closest('.console-body')) by = null
  // (beside a question a double click would close the panel that it lay over)
  else if (performance.now() - handedOn() <= SETTLE_MS && at.matches('.scrim')) e.stopImmediatePropagation()
}, true)

function Confirmation({ c }: { c: ReturnType<typeof useApp.getState>['confirms'][number] }) {
  const since = handedOn()
  const dismiss = () => c.resolve(false)
  const ref = useDialog(dismiss)
  // on Cancel, also for the next one, which has the same frame
  useEffect(() => ref.current?.querySelector('button')?.focus(), [ref, c.id])
  const titleId = useId()
  return (
    <div className="scrim" style={{ zIndex: 1100 }} onPointerDown={(e) => e.target === e.currentTarget && dismiss()}>
      <div ref={ref} role="alertdialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className="modal confirm" style={{ width: 380 }}>
        <div className="modal-head">
          <div className="grow">
            <div id={titleId} className="modal-title">{c.title}</div>
            {c.body && <div className="modal-sub">{c.body}</div>}
          </div>
        </div>
        <div className="modal-foot" style={{ justifyContent: 'flex-end' }}>
          <AnswerButton className="btn" since={since} onClick={dismiss}>
            Cancel
          </AnswerButton>
          <AnswerButton className={`btn ${c.danger ? 'danger' : 'primary'}`} since={since} onClick={() => c.resolve(true)}>
            {c.confirm ?? 'Confirm'}
          </AnswerButton>
        </div>
      </div>
    </div>
  )
}
