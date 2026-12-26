import { useEffect, useRef, useState } from 'react'

const dialogs: HTMLElement[] = []
const candidates = 'button, a[href], input, textarea, select, [tabindex]:not([tabindex="-1"])'

/** What puts the keys where the board has gone to while a dialog was open: not back into the terminal that they came from. */
let elsewhere: (() => void) | null = null
export const goneTo = (there: () => void) => {
  if (dialogs.length) elsewhere = there
}

/** The top dialog owns focus and Escape; closing it returns focus to its invoker. */
export function useDialog(close: () => void) {
  const ref = useRef<HTMLDivElement>(null)
  const closeRef = useRef(close)
  // before it opened: by the time the effect runs, a field with autoFocus has the focus
  const [invoker] = useState(() => document.activeElement)
  useEffect(() => { closeRef.current = close }, [close])
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const previous = invoker instanceof HTMLElement ? invoker : null
    dialogs.push(el)
    const controls = () => Array.from(el.querySelectorAll<HTMLElement>(candidates)).filter((x) => !x.matches(':disabled') && !x.closest('[inert]') && x.getClientRects().length > 0)
    const focus = () => (controls()[0] ?? el).focus()
    if (!el.contains(document.activeElement)) focus()
    const key = (e: KeyboardEvent) => {
      if (dialogs.at(-1) !== el) return
      if (e.key === 'Escape') {
        e.preventDefault(); e.stopImmediatePropagation(); closeRef.current()
      } else if (e.key === 'Tab') {
        const list = controls()
        const first = list[0] ?? el
        const last = list.at(-1) ?? el
        if (e.shiftKey && (document.activeElement === first || !el.contains(document.activeElement))) {
          e.preventDefault(); last.focus()
        } else if (!e.shiftKey && (document.activeElement === last || !el.contains(document.activeElement))) {
          e.preventDefault(); first.focus()
        }
      }
    }
    const contain = (e: FocusEvent) => {
      if (dialogs.at(-1) === el && !el.contains(e.target as Node)) focus()
    }
    document.addEventListener('keydown', key, true)
    document.addEventListener('focusin', contain)
    return () => {
      dialogs.splice(dialogs.indexOf(el), 1)
      document.removeEventListener('keydown', key, true)
      document.removeEventListener('focusin', contain)
      const there = previous?.closest('.console-body') && elsewhere
      if (!dialogs.length) elsewhere = null
      if (there) there()
      else if (previous?.isConnected) previous.focus()
    }
  }, [invoker])
  return ref
}
