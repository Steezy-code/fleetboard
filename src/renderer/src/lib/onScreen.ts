import { create } from 'zustand'

/** What can be answered: the card in front in the Inbox, Oracle's card, and a plan that waits for "confirm". */
export type Place = 'inbox' | 'oracle' | 'plan'
const PLACES: Place[] = ['inbox', 'oracle', 'plan']

/** Since when each is on screen as it is now, or is gone. */
export const useOnScreen = create<Record<Place, number>>(() => ({ inbox: 0, oracle: 0, plan: 0 }))
const up: Partial<Record<Place, unknown>> = {}

/** Each store says here what is in its place whenever it changes, by something that is the same only for the same thing. */
export function shows(place: Place, what: unknown) {
  if ((up[place] ?? null) === (what ?? null)) return
  up[place] = what
  useOnScreen.setState({ [place]: Date.now() })
}

export const SETTLE_MS = 600

/**
 * Whether an answer counts: what is on screen had been there, as it is, for a moment when the user pressed the key or
 * the button, or began to speak (`began`). Every answer to one of the three asks this first: keys (bar.ts), buttons
 * (AnswerButton.tsx), words (planner.ts). An answer that names nobody goes by all of them, because it goes to
 * whichever is left, and a card that comes or goes moves the buttons of the others.
 */
export function settled(began = Date.now(), places = PLACES): boolean {
  const since = useOnScreen.getState()
  return places.every((p) => began - since[p] > SETTLE_MS)
}
