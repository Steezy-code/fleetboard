import { useEffect } from 'react'
import { create } from 'zustand'
import { invoke, request } from '../lib/api'
import { useApp } from '../state/store'
import { useFleet } from '../engine/fleet'
import { MAX_PROJECT } from '@shared/types'
import { AWAY_KINDS, awaySummary, spanMs } from './awaySummary'
import { writeDigest } from './digest'
import type { InboxItem } from './inboxModel'

// Noticing that you left and came back, so the Inbox can open with what happened meanwhile
// (awaySummary.ts) instead of leaving you to piece it together from the board.
//
// Away is either of two things. The window lost focus: you went to an editor, a browser, another
// desk. Or it kept focus but nobody touched the computer: the screen locked, the night passed. The
// first comes from the window's own blur and focus; the second from the system's idle time, asked of
// the main process once a minute while the window is in front. Back is focus, or the first key or
// pointer movement after idling. Ten minutes is the threshold: less than that, the board in front
// of you is still the summary.

const AWAY_MS = 10 * 60_000
const IDLE_POLL_MS = 60_000

interface Away {
  /** when you left; null while you are here */
  since: number | null
  /** the card, until it is read */
  summary: { since: number; back: number; lines: string[] } | null
}

export const useAway = create<Away>(() => ({ since: null, summary: null }))

function leave(at: number) {
  const { since } = useAway.getState()
  if (since === null || at < since) useAway.setState({ since: at })
}

/** You are here again: say what happened meanwhile, after ten minutes or more. (exported for tests) */
export async function back() {
  const { since } = useAway.getState()
  if (since === null) return
  useAway.setState({ since: null })
  const now = Date.now()
  if (now - since < AWAY_MS) return
  const project = useApp.getState().project?.path.slice(0, MAX_PROJECT)
  // one more than 24 hours each make: when the clocks go forward, a day has 23
  const days = Math.ceil((now - since) / 86_400_000) + 2
  // Each kind for itself, so that a night of answered prompts does not push out the merge before them.
  // ponytail: main reads the days once for each kind (some 15 ms for a megabyte), and of one kind the last 5000
  // entries at most, so more answers or loops than that count as 5000
  const entries = (await Promise.all(AWAY_KINDS.map((kind) => request('journal:read', { days, limit: 5000, kind }).catch(() => [])))).flat()
  // the journal is app-wide: another project's loops and merges are not news about this board
  const here = entries.filter((e) => !e.project || e.project === project)
  const lines = awaySummary({ since, entries: here, fleet: useFleet.getState().state })
  if (lines.length) useAway.setState({ summary: { since, back: now, lines } })
}

/** The Inbox card for the last time you were away, if anything happened. */
export function awayItem(): InboxItem | null {
  const s = useAway.getState().summary
  if (!s) return null
  const from = new Date(s.since).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return {
    kind: 'notice',
    tone: 'info',
    key: `away:${s.since}`,
    who: 'While you were away',
    sub: `${spanMs(s.back - s.since)}, from ${from}`,
    head: '',
    lines: s.lines,
    since: s.back,
    actions: [
      { label: 'Got it', primary: true, run: () => useAway.setState({ summary: null }) },
      { label: 'Night log', keeps: true, run: () => useApp.getState().openDrawer('journal', {}) },
      { label: 'Write digest', keeps: true, run: writeDigest }
    ]
  }
}

/** Mounted once, with the Inbox. */
export function useAwayWatcher() {
  useEffect(() => {
    const onBlur = () => {
      const at = Date.now()
      // focus moving into a web tile blurs the window too, though you never left it
      window.setTimeout(() => !document.hasFocus() && leave(at), 0)
    }
    // the window taking focus is itself the sign you are back; a key or the pointer only counts while
    // the window has it (a pointer passing over a window behind another one is not you returning)
    const onFocus = () => {
      if (useAway.getState().since !== null) void back()
    }
    const onBack = () => {
      if (useAway.getState().since !== null && document.hasFocus()) void back()
    }
    window.addEventListener('blur', onBlur)
    window.addEventListener('focus', onFocus)
    for (const e of ['keydown', 'pointerdown', 'pointermove'] as const) window.addEventListener(e, onBack, true)
    const t = window.setInterval(async () => {
      if (!document.hasFocus() || useAway.getState().since !== null) return
      const idle = await invoke<number>('app:idleSeconds').catch(() => 0)
      if (idle * 1000 >= AWAY_MS) leave(Date.now() - idle * 1000)
    }, IDLE_POLL_MS)
    return () => {
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('focus', onFocus)
      for (const e of ['keydown', 'pointerdown', 'pointermove'] as const) window.removeEventListener(e, onBack, true)
      window.clearInterval(t)
    }
  }, [])
}
