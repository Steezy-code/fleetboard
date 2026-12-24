/** A panic stop in effect on one board, as main keeps it (main/stop.ts). */
export interface StopState {
  /** what it paused and nobody has resumed since: what its Resume brings back */
  paused: string[]
  /** what it tried to pause and could not */
  failed: string[]
  /** a freeze is still on its way: on Windows it takes a second or more */
  pausing: boolean
}
