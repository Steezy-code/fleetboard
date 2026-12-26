import { create } from 'zustand'
import { agentById } from '@shared/agents'
import { allConsoles, useApp } from '../state/store'
import { isLive, isShell, showConsole, spawnConsoles } from '../engine/consoles'
import { primaryIndex, runHelmOption, useHelm } from './helm/helm'
import { useThread, useVoice } from './thread'
import { nameOf, runAction, selectedConsoles } from './actions'
import { frontItem, openItem, runAction as runInboxAction, sayAnswered } from '../fleet/inboxModel'
import { SETTLE_MS, settled } from '../lib/onScreen'
import { forOracle, held, onlyStopAll, runCommand, saysStopAll } from './planner'
import { parseSlash } from './slash'

// Who the bar talks to. As in Claude Code, what you type goes to Claude: the agent whose console is selected,
// or a new one. Switched to Team it goes to Oracle and the Lead (planner.ts), as speech always does.

/**
 * `once`: what is in the bar now was written for a team (a drafted goal), whatever the setting says.
 * `filled`: there is text in it, so a notice of Oracle's stays out of the way (helm/notice.ts).
 */
export const useBar = create<{ once: boolean; filled: boolean }>(() => ({ once: false, filled: false }))

export const toTeam = () => useBar.getState().once || useApp.getState().settings.barTo === 'team'
export function useToTeam(): boolean {
  const once = useBar((s) => s.once)
  return useApp((s) => s.settings.barTo === 'team') || once
}
export function switchBar() {
  const team = toTeam()
  useBar.setState({ once: false })
  void useApp.getState().setSettings({ barTo: team ? 'claude' : 'team' })
}

/** The one console that is selected or fills the screen. */
function oneConsole() {
  const all = allConsoles()
  const focused = all.find((c) => c.id === useApp.getState().focusedNode)
  if (focused) return focused
  const [id, ...more] = selectedConsoles()
  return more.length ? undefined : all.find((c) => c.id === id)
}

/**
 * The console the bar talks to; null when a new one would be started. Only an agent's: a shell runs what it is
 * sent, and what is sent here can be a goal with the repository's own words.
 */
export function barConsole(): string | null {
  const c = oneConsole()
  return c && !isShell(c.id) ? c.id : null
}

/** Put text in the bar, for the user to change and send. */
export const draftInBar = (text: string, team = false) => useHelm.setState((s) => ({ draft: { text, team, n: (s.draft?.n ?? 0) + 1 } }))

/** Start a console, select it (so the next message goes to it) and show it. Its id, or undefined with no project open. */
export function startOne(prompt?: string, keys = false, agentId = useApp.getState().settings.defaultAgent) {
  const { newTune } = useApp.getState().settings
  const [id] = spawnConsoles({ agentId, initialPrompt: prompt || undefined, ...(agentById(agentId)?.tune && newTune) })
  if (id) showConsole(id, keys)
  return id
}

/** A number key in the empty bar: that button of the Inbox's card. False when there is none, and the number is typed. */
export function digit(n: number): boolean {
  const f = openItem()
  if (!f?.actions[n - 1]) return false
  if (!held() && settled()) void runInboxAction(f, n - 1)
  return true
}

/** When Enter last sent words. */
let sentAt = -Infinity

/** Enter in the bar, with what is typed there. */
export function enter(t: string) {
  if (!t) {
    // the same Enter once more is for the words, not for a card
    if (performance.now() - sentAt <= SETTLE_MS) return
    // Oracle's first suggestion, else the Inbox's highlighted answer
    if (held() || !settled()) return
    if (primaryIndex() != null) return void runHelmOption()
    const item = openItem()
    const p = item?.actions.findIndex((a) => a.primary) ?? -1
    if (item && p >= 0) void runInboxAction(item, p)
    return
  }
  sentAt = performance.now()
  const { card } = useHelm.getState()
  const oracles = forOracle(t)
  // a question or finished work in front: the words go to that agent
  const f = card || oracles ? null : frontItem()
  // "/data" can be the answer to it: then only a command known here is one
  if ((!f?.replyTo || parseSlash(t)?.known) && runSlash(t)) return useBar.setState({ once: false })
  if (f?.replyTo && isReply(t)) {
    // written while something else was in front, in an Inbox that is folded away too
    if (!settled() || !settled(undefined, ['front'])) {
      draftInBar(t)
      return useApp.getState().toast('What is in front has just changed, so nothing was sent. Press Enter again to send it there.', 'warn')
    }
    useThread.getState().add('user', `→ ${f.replyTo.label}: ${t}`, 'typed', t)
    const sent = Promise.resolve(f.replyTo.send(t))
    // only a reply that leaves at once is reported as sent: a charter is edited in front of you,
    // and work for a team waits at the gate, where the card that comes up is the feedback
    if (f.kind === 'charter') useApp.getState().toast('The charter now says that', 'ok')
    else if (f.kind === 'ask') void sent.then((ok) => ok && sayAnswered(f))
    return
  }
  // an answer to Oracle's card or to "confirm?", and "@name …", are the planner's in either mode
  const team = toTeam()
  useBar.setState({ once: false })
  if (!team && !t.startsWith('@') && !card && !oracles && !useVoice.getState().pending) void tellClaude(t)
  else void runCommand(t, 'typed')
}

/** With a question or a charter in front, whether these words answer it: "@name …" does not, nor does the panic stop. */
export const isReply = (t: string) => !t.startsWith('@') && !onlyStopAll(t)

export async function tellClaude(text: string) {
  // the board's panic stop, whoever the bar talks to
  if (saysStopAll(text)) return runCommand(text, 'typed')
  const id = barConsole()
  useThread.getState().add('user', id ? `→ ${nameOf(id)}: ${text}` : text, 'typed', text)
  if (!id) return startOne(text)
  if (!isLive(id)) {
    const ended = useApp.getState().statuses[id] !== undefined
    return useApp.getState().toast(`${nameOf(id)} ${ended ? 'is not running' : 'has not started yet'}, so nothing was sent. ${ended ? 'Start it again on its tile, or select nothing to start a new one.' : 'Send it again once it runs.'}`, 'warn')
  }
  const r = await runAction({ type: 'send', targets: [id], text, submit: true })
  if (!r.ok) useApp.getState().toast(r.line, 'warn')
}

/** Run a slash command typed in the bar; false when the text is not one. */
export function runSlash(text: string): boolean {
  const s = parseSlash(text)
  if (!s) return false
  const app = useApp.getState()
  const id = barConsole()
  if (s.by === 'cli') {
    if (!id) app.toast(`Select the agent to run /${s.name} in.`, 'warn')
    else {
      void tellClaude(text)
      // many of them answer with a menu in the terminal
      showConsole(id)
    }
    return true
  }
  const run: Record<string, () => void> = {
    new: () => startOne(s.rest, true),
    resume: () => app.openPanel('sessions', s.rest ? { find: s.rest } : undefined),
    diff: () => app.openDrawer('git', { path: oneConsole()?.data.cwd ?? app.project?.path }),
    usage: () => app.openDrawer('usage', {}),
    memory: () => app.openPanel('memory'),
    skills: () => app.openPanel('skills'),
    login: () => app.openDrawer('accounts', {}),
    config: () => app.openPanel('settings'),
    help: () => app.openPanel('help')
  }
  run[s.name]?.()
  return true
}
