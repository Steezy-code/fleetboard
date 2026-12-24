/**
 * What a freeze did to a console's processes: all of them, all but something under the root, unknown
 * because it was cut off partway, nothing, or the console ended first. After the first three it is
 * paused, and Resume thaws whatever was frozen.
 */
export type Freeze = 'ok' | 'partial' | 'unconfirmed' | 'failed' | 'ended'
/** A pause that is less than it looks. */
export type Doubt = 'partial' | 'unconfirmed'

/** What a pause of several consoles came to. One that ended meanwhile is in none of these. */
export interface PauseResult {
  /** paused, the next two included */
  paused: string[]
  /** of those, the ones with something still running that would not freeze */
  partial: string[]
  /** of those, the ones whose freeze was cut off: they may still run */
  unconfirmed: string[]
  /** still running */
  failed: string[]
}

/** A panic stop in effect on one board, as main keeps it (main/stop.ts): what its Resume brings back is `paused`. */
export interface StopState extends PauseResult {
  /** a freeze is still on its way: on Windows it takes a second or more */
  pausing: boolean
}

export const NOTHING_PAUSED: PauseResult = { paused: [], partial: [], unconfirmed: [], failed: [] }

/** What the user has to know about a pause, in the same words wherever it is said: nothing when it all took. */
export function pauseNotes(r: Omit<PauseResult, 'paused'>, names: (ids: string[]) => string): string[] {
  const out: string[] = []
  if (r.failed.length) out.push(`${names(r.failed)} could not be paused`)
  if (r.partial.length) out.push(`${names(r.partial)} only in part: something ${r.partial.length === 1 ? 'it' : 'they'} started is still running`)
  if (r.unconfirmed.length) out.push(`${names(r.unconfirmed)} not confirmed: ${r.unconfirmed.length === 1 ? 'it' : 'they'} may still be running`)
  return out
}
