import { type ButtonHTMLAttributes, useEffect, useRef, useState } from 'react'
import { SETTLE_MS, settled, useOnScreen } from '../lib/onScreen'

/** False in the first moment of something new on screen, when no answer counts yet. */
function useSettled(): boolean {
  const at = useOnScreen((s) => Math.max(s.inbox, s.oracle, s.plan, s.panel))
  const [old, setOld] = useState(() => (settled() ? at : -1))
  useEffect(() => {
    const t = window.setTimeout(() => setOld(at), at + SETTLE_MS + 1 - performance.now())
    return () => window.clearTimeout(t)
  }, [at])
  return old === at
}

/**
 * A button that answers what is on screen: a card of the Inbox's or of Oracle's, or a plan. It counts as of when the
 * mouse button or the key went down, and looks like it while it does not (not `disabled`, which would lose the focus).
 */
export function AnswerButton({ onClick, ...rest }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick'> & { onClick: () => unknown }) {
  const down = useRef(0)
  return (
    <button
      {...rest}
      aria-disabled={!useSettled()}
      onPointerDown={() => void (down.current = performance.now())}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return
        // held down it would press the button again and again, for one question after the other
        if (e.repeat) e.preventDefault()
        else down.current = performance.now()
      }}
      onClick={() => {
        // (nothing went down for a screen reader)
        const began = down.current || performance.now()
        down.current = 0
        if (settled(began)) void onClick()
      }}
    />
  )
}
