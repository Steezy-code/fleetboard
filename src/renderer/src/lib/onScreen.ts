import { create } from 'zustand'

/**
 * What can be answered: the card in front in the Inbox, Oracle's card, and a plan that waits for "confirm". `front` is
 * the Inbox's as well, folded away or not: only what is typed to an agent goes there also when it is folded away.
 * `panel` is what lies over them, a panel or a question in a window of its own: they are on screen anew when it closes.
 * `finish` is what the buttons of that panel do. `keys` is what the app itself gave the keyboard to: what was behind a
 * panel or a question that has gone, or a terminal that it shows (Overlays.tsx).
 */
export type Place = 'inbox' | 'oracle' | 'plan' | 'front' | 'panel' | 'finish' | 'keys'
const PLACES: Place[] = ['inbox', 'oracle', 'plan', 'panel']

/** Whether a panel lies over all of them: each has the whole window, but the one for diagrams stands beside the board. */
export const covers = (panel: string | undefined) => !!panel && panel !== 'diagrams'

/** Since when each is on screen as it is now, or is gone, by a clock that nobody sets (performance.now). */
export const useOnScreen = create<Record<Place, number>>(() => ({ inbox: -Infinity, oracle: -Infinity, plan: -Infinity, front: -Infinity, panel: -Infinity, finish: -Infinity, keys: -Infinity }))
const up: Partial<Record<Place, unknown>> = {}

/** Each store says here what is in its place whenever it changes, by something that is the same only for the same thing. */
export function shows(place: Place, what: unknown) {
  if ((up[place] ?? null) === (what ?? null)) return
  up[place] = what
  useOnScreen.setState({ [place]: performance.now() })
}

export const SETTLE_MS = 600

/**
 * Whether an answer counts: what is on screen had been there, as it is, for a moment when the user pressed the key or
 * the button, or began to speak (`began`). Every answer to one of the three asks this first: keys (bar.ts), buttons
 * (AnswerButton.tsx), words (planner.ts). An answer that names nobody goes by all of them, because it goes to
 * whichever is left, and a card that comes or goes moves the buttons of the others.
 */
export function settled(began = performance.now(), places = PLACES): boolean {
  const since = useOnScreen.getState()
  return places.every((p) => began - since[p] > SETTLE_MS)
}
