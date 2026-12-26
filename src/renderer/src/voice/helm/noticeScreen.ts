// What a working console's screen tells a notice (notice.ts): whether it still says something new, and
// whether one error keeps coming back.

import { stripAnsi } from '@shared/ansi'

/** Other people's words on a card: one line, cut short, with nothing in it that is not seen. */
export function plain(s: string, max = 140): string {
  const t = [...stripAnsi(s).replace(/[\p{Cc}\p{Cf}\p{DI}\u2800]+/gu, ' ').replace(/\s+/g, ' ').trim()]
  return t.length > max ? `${t.slice(0, max - 1).join('')}…` : t.join('')
}

/** What makes a line one that reports an error, word for word (any case, singular or plural). */
const ERROR_WORDS = [
  'error', 'exception', 'err!', 'fail', 'failed', 'failure', 'fatal', 'panic', 'panicked', 'traceback', 'denied', 'refused', 'timed out', 'not found', 'cannot find',
  'enoent', 'eacces', 'eperm', 'eaddrinuse', 'econnrefused', 'econnreset', 'etimedout'
]
/** One of them as a word of its own, or at the end of one ("TypeError"): not in a file's name, a path or a call. */
const ERROR = new RegExp(`(?:${ERROR_WORDS.join('|')})(?<![./\\\\-][\\w!]*)s?(?![\\w(/\\\\-]|\\.\\w)`, 'i')
const NO_ERROR = /\b(?:0|no|zero|without)\s+(?:errors?|fail(?:ed|ures?)|exceptions?)\b|\b(?:errors?|fail(?:ed|ures?)?)\s*[:=]?\s*0\b/gi
/**
 * The same words for another error each time: what the user typed, a line of a diff, how Claude Code heads any
 * command that failed, a line that only announces what follows (it ends in ":" or as code does), a field with one word in it.
 */
const NOT_ONE = /^[❯›>+-]\s|^error: exit code \d+\W*$|[:;{(,]$|\|-$|^\w+: '\w+'$/i

const timeless = (s: string) =>
  s
    .replace(/\b\d{4}-\d\d-\d\d(?:T|\b)/g, ' ')
    .replace(/(?<![\w:.])\d{1,2}:\d\d(?::\d\d(?:[.,]\d+)?)?Z?(?![\w:])/g, ' ')
    .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|secs?|seconds?|m|mins?|minutes?|h|hours?)\b/g, ' ')

/**
 * The error lines among these, and how often each is there. The same but for the time, the line of a file or
 * a number at the end of a word is the same.
 * ponytail: so a slow test run whose failures differ only in such a number looks like one error coming back.
 */
function errorLines(lines: string[]) {
  const found = new Map<string, { line: string; times: number }>()
  for (const raw of lines) {
    // (less the mark a CLI hangs its output on)
    const line = raw.replace(/^[\s⎿●•│└├─]+/, '').trim()
    if (!ERROR.test(line) || NOT_ONE.test(line) || !ERROR.test(line.replace(NO_ERROR, ' '))) continue
    const key = timeless(line)
      .replace(/(?<=[\w)\]])(?::\d+){1,2}\b|\(\d+, ?\d+\)|(?<=\bline )\d+|(?<=[\p{L}_-])\d+(?![\p{L}\p{N}_])/gu, '')
      .replace(/\s+/g, ' ')
    found.set(key, { line, times: (found.get(key)?.times ?? 0) + 1 })
  }
  return found
}

/**
 * What a screen says, less what a program that only waits keeps changing: its clock and its spinner.
 * ponytail: a CLI that swaps the words beside its spinner looks as if it had something new.
 */
const fingerprint = (lines: string[]) => timeless(lines.slice(-40).join('\n')).replace(/[^\p{L}\p{N}]+/gu, ' ')

export interface ErrorSeen {
  line: string
  /** how often it is there */
  times: number
  /** in how many looks it was there more often than in the one before: a loop comes back, a burst does not */
  looks: number
  /** when that last was */
  at: number
}

export interface Watched {
  /** since when it has its status and, while it works, has shown nothing new */
  since: number
  /** when its clocks last started again: its Resume, or the first look after a gap */
  held: number
  print?: string
  readAt?: number
  errors: Map<string, ErrorSeen>
}

/**
 * Take in what a working console shows. Lines have no time on them, so an error that is there more often
 * than at the last reading came after that reading, and what is there at the first one is history.
 * ponytail: one that arrives as another leaves the 200 lines is not counted, and an old one that comes back into them is.
 */
export function read(w: Watched, lines: string[], now: number) {
  const print = fingerprint(lines)
  if (w.print !== undefined && w.print !== print) w.since = now
  w.print = print
  const { readAt, errors: before } = w
  w.errors = new Map([...errorLines(lines)].map(([key, e]) => {
    const was = before.get(key)
    return [key, { ...e, ...(readAt && e.times > (was?.times ?? 0) ? { looks: (was?.looks ?? 0) + 1, at: readAt } : { looks: was?.looks ?? 0, at: was?.at ?? 0 }) }]
  }))
  w.readAt = now
}
