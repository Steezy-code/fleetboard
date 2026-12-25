// The calendar day an instant falls on, as the user's clock reads it.

const pad2 = (n: number) => String(n).padStart(2, '0')

/**
 * `YYYY-MM-DD` of the *local* calendar day: what calendars, the journal's files and the usage heatmap
 * mean by "today". `toISOString().slice(0, 10)` is the UTC day, and west of UTC in the evening that is
 * already tomorrow.
 */
export const dayKey = (t: number) => {
  const d = new Date(t)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/** "Today", "Yesterday", or the weekday and date: a heading over what happened on a day */
export const dayName = (at: number, now = Date.now()) => {
  const day = dayKey(at)
  const today = new Date(now)
  if (day === dayKey(now)) return 'Today'
  // not 24 hours ago: a day on which the clocks change has 23 or 25
  if (day === dayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1).getTime())) return 'Yesterday'
  return new Date(at).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' })
}

/** "<1 s", "41 s", "2 min 5 s": how long something took, where the seconds matter */
export const duration = (ms: number) => {
  const s = Math.round(ms / 1000)
  if (s < 60) return s < 1 ? '<1 s' : `${s} s`
  return `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`
}
