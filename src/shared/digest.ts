// The day as one document: what was merged, what waits for the user, how the checks went and what it cost.
// Pure: renderer/src/fleet/digest.ts reads the Night log, the Inbox and the usage report for it. No model writes it.

import { shortTokens } from './estimate'
import { dayKey } from './time'
import { MAX_PROJECT, type JournalEntry } from './types'

export interface Digest {
  /** YYYY-MM-DD, the user's own calendar day */
  date: string
  /** null where the Night log does not say: an unknown size is not 0 */
  merged: { title: string; files: number | null; added: number | null; removed: number | null }[]
  /** the Inbox as it is now, a line for each card */
  waiting: string[]
  checks: { passed: number; failed: number; unverified: number }
  /** on the whole computer: the usage report does not tell projects apart */
  spend: { agent: string; tokens: number }[]
  /** how often Oracle pointed something out */
  notices: number
}

const MAX_WORDS = 140

/**
 * Words of an agent, or of somebody on GitHub, as a line of text in the document: every character that could
 * mean something in Markdown is escaped, so none can make a heading, a link, a picture that loads, or HTML.
 */
function words(s: string): string {
  // control characters have nothing to read, and some of the others turn round the text that follows them
  const line = [...s.replace(/[\p{Cc}\s\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim()]
  const cut = line.length > MAX_WORDS ? `${line.slice(0, MAX_WORDS - 1).join('')}…` : line.join('')
  return cut.replace(/[!-/:-@[-`{-~]/g, '\\$&')
}

export function digestMarkdown(d: Digest): string {
  const size = (m: Digest['merged'][number]) =>
    [m.files === null ? '' : `${m.files} file${m.files === 1 ? '' : 's'}`, m.added === null || m.removed === null ? '' : `+${m.added} −${m.removed}`].filter(Boolean).join(', ')
  const list = (lines: string[]) => lines.map((l) => `- ${l}`).join('\n')
  const checks = (['passed', 'failed', 'unverified'] as const).filter((k) => d.checks[k]).map((k) => `${d.checks[k]} ${k}`)
  const spend = d.spend.filter((s) => s.tokens > 0).map((s) => `${s.agent}: ${shortTokens(s.tokens)} tokens`)
  const parts = [
    d.notices ? `Oracle pointed something out ${d.notices === 1 ? 'once' : `${d.notices} times`}.` : '',
    d.merged.length ? `## Merged\n\n${list(d.merged.map((m) => [words(m.title), size(m)].filter(Boolean).join(': ')))}` : '',
    d.waiting.length ? `## Waiting on you\n\n${list(d.waiting.map(words))}` : '',
    checks.length ? `## Checks\n\n${checks.join(', ')}` : '',
    spend.length ? `## Spend\n\nIn all projects on this computer, not only this one. Cache reads are not counted.\n\n${list(spend)}` : ''
  ].filter(Boolean)
  return parts.length ? `${[`# Digest ${d.date}`, ...parts].join('\n\n')}\n` : 'Nothing to report today.'
}

/** What the Night log has on one project's day. An entry that names no project is nobody's, so it is not counted. */
export function loggedOn(entries: JournalEntry[], project: string, date: string): Pick<Digest, 'merged' | 'checks' | 'notices'> {
  const day = entries.filter((e) => e.project === project.slice(0, MAX_PROJECT) && dayKey(e.at) === date).sort((a, b) => a.at - b.at)
  const details = (kind: string) => day.filter((e) => e.kind === kind).map((e) => e.detail ?? {})
  const known = (v: unknown) => (typeof v === 'number' && v >= 0 ? v : null)
  const undone = new Set(details('fleet.undo').map((d) => d.commit))
  const checks = { passed: 0, failed: 0, unverified: 0 }
  for (const { verdict } of details('check')) checks[verdict === 'passed' || verdict === 'failed' ? verdict : 'unverified']++
  return {
    merged: details('fleet.merge')
      // without a commit the branch was in already, and nothing was merged
      .filter((d) => typeof d.commit === 'string' && d.commit && !undone.has(d.commit))
      .map((d) => ({
        title: [d.title, d.branch].find((s): s is string => typeof s === 'string' && !!s.trim()) ?? 'a branch',
        files: known(d.files),
        added: known(d.added),
        removed: known(d.removed)
      })),
    checks,
    notices: details('notice.shown').length
  }
}
