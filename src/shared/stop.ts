/**
 * What a freeze did to a console's processes: all of them, all but something under the root, unknown
 * because it was cut off partway, nothing, or the console ended first. After the first three it is
 * paused, and Resume thaws whatever was frozen.
 */
export type Freeze = 'ok' | 'partial' | 'unconfirmed' | 'failed' | 'ended'
/**
 * A pause that is less than it looks. `pausing` is one whose freeze is still on its way: pressed again it
 * is waited for, where the other two are tried again.
 */
export type Doubt = 'pausing' | 'partial' | 'unconfirmed'

/** What a pause of several consoles came to. One that ended meanwhile is in none of these. */
export interface PauseResult {
  /** paused by this, in part or not for sure included */
  paused: string[]
  /** paused, by this or before it, with something still running that would not freeze */
  partial: string[]
  /** paused, by this or before it, but the freeze was cut off: they may still run */
  unconfirmed: string[]
  /** still running */
  failed: string[]
}

/**
 * A panic stop in effect on one board, as main keeps it (main/stop.ts). How sure each pause is, is the
 * console's own (PtyInfo.doubt, pty:doubt): it can be paused again outside the stop.
 */
export interface StopState {
  /** what it paused and its Resume brings back */
  paused: string[]
  /** still running */
  failed: string[]
  /** a freeze is still on its way: on Windows it takes a second or more */
  pausing: boolean
}

/** What no pause reaches, said where a board or a workspace is paused. */
export const PAUSE_REACH = 'Pauses each agent and every process still linked to it. Something an agent started through a program that has since ended is not found and keeps running.'

export const NOTHING_PAUSED: PauseResult = { paused: [], partial: [], unconfirmed: [], failed: [] }

/** What the user has to know about a pause, in the same words wherever it is said: nothing when it all took. */
export function pauseNotes(r: Omit<PauseResult, 'paused'>, names: (ids: string[]) => string): string[] {
  const out: string[] = []
  if (r.failed.length) out.push(`${names(r.failed)} could not be paused`)
  if (r.partial.length) out.push(`${names(r.partial)} only in part: something ${r.partial.length === 1 ? 'it' : 'they'} started is still running`)
  if (r.unconfirmed.length) out.push(`${names(r.unconfirmed)} not confirmed: ${r.unconfirmed.length === 1 ? 'it' : 'they'} may still be running`)
  return out
}
