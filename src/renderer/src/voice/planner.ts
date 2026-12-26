// Command routing for the bar and push-to-talk:
//   1. short answers to what is in front: a plan that waits for "confirm", Oracle's card, the Inbox's. One that could be
//      for two of them is for neither (held)
//   2. dictation: "@maya …", "Maya, …", "to Maya, …" → typed into those consoles (voice: no Enter; typed: Enter)
//   3. a fast local rule parser for common board commands (offline, instant)
//   4. Helm (settings.helm): reads the whole board, answers and/or suggests 1-3 one-click routes
//   5. Helm off (or failed): work → the Lead; board commands → the CLI planner (JSON actions)
// Destructive or unrequested steps wait for a spoken / clicked confirmation.
import { activeLead, looksLikeBoardCommand, sendGoal } from '../engine/fleet'
import { AGENTS, readOnlyAgent } from '@shared/agents'
import { activeWs, allConsoles, useApp } from '../state/store'
import { agentLabel, isLive, isShell, leftOut } from '../engine/consoles'
import { mentioned } from '../engine/orchestrator'
import { extractJson, runCli, uid } from '../lib/api'
import {
  type Action,
  type ActionResult,
  agentFromWord,
  coerceAction,
  confirmPrompt,
  confirmReasons,
  currentConsole,
  describe,
  findAgentIn,
  describeAll,
  freezeTargets,
  isPronoun,
  beginPlanRun,
  namesOf,
  norm,
  panelFor,
  recipients,
  resolveRef,
  resolveRefs,
  resolveTeam,
  runAction
} from './actions'
import { setVoice, showReply, useThread, useVoice } from './thread'
import { CLOSE, NUMBER, YES, askHelm, dismissHelm, mayRunIn, pickHelmOption, runHelmOption, showHelm, takesAnswer, useHelm, wordsOf } from './helm/helm'
import { cycleFront, openItem, runAction as runInboxAction } from '../fleet/inboxModel'
import { covers, settled } from '../lib/onScreen'
import { brainstormTopic, startBrainstorm } from './helm/brainstorm'
import { speak, stopSpeaking } from './tts'

export type Source = 'voice' | 'typed'

// ---------------------------------------------------------------- text helpers

const NUMBER_WORDS: Record<string, number> = {
  zero: 0, one: 1, a: 1, an: 1, single: 1, two: 2, couple: 2, pair: 2, three: 3, few: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  twenty: 20, dozen: 12, another: 1
}
const DIGIT_WORDS = 'zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|twenty|dozen'

/** Lowercase, drop punctuation and politeness, number words → digits. */
export function normalize(text: string): string {
  let t = ` ${text.toLowerCase()} `
    .replace(/[“”"]/g, '')
    .replace(/[!?;]+/g, ' ')
    .replace(/\.+(\s|$)/g, ' ')
    .replace(/,/g, ' , ')
  t = t.replace(new RegExp(`\\b(${DIGIT_WORDS})\\b`, 'g'), (w) => String(NUMBER_WORDS[w]))
  t = t.replace(/\s+/g, ' ').trim()
  // fillers at the start / end
  for (let i = 0; i < 4; i++) {
    t = t
      .replace(/^(,\s*)?(ok(ay)?|hey|so|um+|uh+|well|alright|right|please|now|and|also|then|yeah|yes|cool|great|can you|could you|would you|will you|i want you to|i'd like you to|let's|lets|go ahead and|just)\b\s*,?\s*/, '')
      .replace(/\s*,?\s*\b(please|for me|thanks|thank you|now|right now)$/, '')
      .trim()
  }
  return t.replace(/\s*,\s*$/, '').trim()
}

const numIn = (s: string): number | null => {
  const m = /\b(\d+)\b/.exec(s)
  if (m) return Number(m[1])
  if (/\b(a few|several|some)\b/.test(s)) return 3
  if (/\b(a couple|a pair)\b/.test(s)) return 2
  return null
}

/** "maya and rafa, iris" → ["maya", "rafa", "iris"] */
const splitList = (s: string) =>
  s
    .split(/\s*(?:,|\band\b|&|\bplus\b)\s*/)
    .map((x) => x.replace(/^(the|both|consoles?|agents?)\s+/, '').trim())
    .filter(Boolean)

const strip = (s: string) => s.replace(/^(the|a|an|my)\s+/, '').trim()

/** Resolve every item of a list, or null when any is unknown (the planner gets a go then). */
function refsOrNull(list: string[], scope: 'all' | 'workspace' = 'all'): string[] | null {
  if (!list.length) return null
  if (list.every(isPronoun)) return list
  const { ids, missing } = resolveRefs(list, scope)
  return missing.length || !ids.length ? null : list
}

// ---------------------------------------------------------------- dictation

interface Dictation {
  targets: string[]
  text: string
}

/** "@maya @rafa fix it", "at maya, fix it", "Maya, fix it", "to Maya: fix it", "everyone, run tests". */
export function parseDictation(raw: string): Dictation | null {
  const text = raw.trim()
  // explicit @mentions at the start
  const mentions: string[] = []
  let rest = text
  for (;;) {
    const word = /^@([\p{L}\p{M}\p{N}_.-]+)/u.exec(rest)?.[1]
    if (!word) break
    const name = mentioned(word) ?? word
    mentions.push(name)
    rest = rest.slice(1 + name.length).replace(/^[.-]*[\s,:]*/, '')
  }
  if (mentions.length) {
    if (!rest.trim()) return null
    return { targets: mentions, text: rest.trim() }
  }
  // spoken: "at Maya, …" / "to Maya, …" / "Maya, …" / "Maya 2: …" / "hey Maya, …"
  const m = /^(?:(?:hey|ok|okay)\s+)?(?:at|to|@)?\s*([\p{L}\p{N}_][\p{L}\p{M}\p{N}_ .'-]{0,40}?)\s*[,:]\s*(.+)$/isu.exec(text)
  if (!m) return null
  const [, addressed = '', body = ''] = m
  const who = addressed.replace(/\s+(\d+|one|two|three|four|five|six|seven|eight|nine)$/i, (_x, n) => ` ${NUMBER_WORDS[n.toLowerCase()] ?? n}`)
  const names = splitList(who.toLowerCase())
  if (!names.length) return null
  // only console names, team names or everyone count as an address (not agents: "codex, …" is ambiguous)
  const everyone = (n: string) => /^(everyone|everybody|all|all agents|team)$/.test(n)
  for (const n of names) {
    const named = allConsoles().some((c) => norm(c.data.name) === norm(n)) || !!resolveTeam(n)
    if (!everyone(n) && !named) return null
  }
  // a group named "team" is that group; otherwise the word means everyone, which is what targets read as "all"
  return { targets: names.map((n) => (everyone(n) && !resolveTeam(n) ? 'all' : n)), text: body.trim() }
}

// ---------------------------------------------------------------- local rules

export interface LocalPlan {
  actions: Action[]
  say: string
}

const VERB_SPAWN = /^(?:spawn|start|launch|create|add|open|make|spin up|fire up|bring up|boot up|give me|get me|i need|i want|new|another|(?=\d+ (?:more|new|extra)\b))\b\s*/
const VERB_KILL = /^(kill|close|delete|remove|terminate|shut down|shutdown|end|destroy|get rid of)\b\s*/

function ruleSpawn(t: string): LocalPlan | null {
  if (/^new console$|^(open|add|create|spawn) (a )?(new )?console$/.test(t)) {
    const agent = useApp.getState().settings.defaultAgent
    return { actions: [{ type: 'spawn', agent, count: 1 }], say: `Spawning a ${agentLabel(agent)} console.` }
  }
  const vm = VERB_SPAWN.exec(t)
  if (!vm) return null
  let rest = t.slice(vm[0].length)
  // team clause: "in a team called reviewers", "as reviewers", "into backend"
  let team: string | undefined
  const tm = /\s+(in|into|as|for|on|to)\s+(?:a\s+)?(?:new\s+)?(?:(?:team|group)\s+)?(?:(?:called|named)\s+)?(.+)$/.exec(rest)
  if (tm) {
    const [, preposition = '', named = ''] = tm
    const cand = named.replace(/\s+(team|group)$/, '').replace(/^the\s+/, '').trim()
    const ok = preposition === 'to' ? !!resolveTeam(cand) : !!cand && !/^(the board|here|this workspace|parallel)$/.test(cand)
    if (ok) {
      team = cand
      rest = rest.slice(0, tm.index)
    }
  }
  const count = numIn(rest) ?? 1
  const found = findAgentIn(rest)
  const generic = /\b(agents?|consoles?|terminals?|instances?|sessions?|ones?|more|workers?)\b/.test(rest)
  let agent = found?.id
  if (!agent) {
    if (!generic) return null
    agent = useApp.getState().settings.defaultAgent
  }
  // anything left besides count / agent / filler words → not a plain spawn
  const leftover = rest
    .replace(/\b\d+\b/g, ' ')
    .replace(found ? new RegExp(`\\b${found.alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?\\b`) : /$^/, ' ')
    .replace(/\b(a|an|new|more|other|few|couple|of|several|some|agents?|consoles?|terminals?|instances?|sessions?|ones?|workers?|code|cli|with|the|another)\b/g, ' ')
    .trim()
  if (leftover) return null
  const label = agentLabel(agent)
  return {
    actions: [{ type: 'spawn', agent, count, team }],
    say: `Spawning ${count} ${label}${count === 1 ? '' : ' agents'}${team ? ` in ${team}` : ''}.`
  }
}

function ruleWorkspace(t: string): LocalPlan | null {
  const m = /^(?:new|create|add|open|make)(?: a| another)?(?: new)? (?:workspace|tab)(?: (?:called|named) (.+))?$/.exec(t)
  if (!m) return null
  return { actions: [{ type: 'newWorkspace', name: m[1] }], say: 'New workspace.' }
}

function rulePanel(t: string): LocalPlan | null {
  const m = /^(?:open|show|show me|go to|bring up|display|launch|pull up|view)\s+(?:the |my )?(.+?)(?:\s+(?:panel|studio|drawer|window|view))?$/.exec(t)
  if (!m) return null
  const asked = m[1] ?? ''
  const p = panelFor(asked)
  if (!p) return null
  return { actions: [{ type: 'openPanel', name: asked.replace(/^(the|my)\s+/, '') }], say: `Opening ${asked}.` }
}

/** Only today's: another day's is not something there is. */
function ruleDigest(t: string): LocalPlan | null {
  if (!/^((write|make|create|show|give|get|open) )?((me|the|a|my|today['’]?s|daily|end of day|end-of-day) )*digest( (of|for) (today|the day))?$/.test(t)) return null
  return { actions: [{ type: 'digest' }], say: '' }
}

function ruleZoom(t: string): LocalPlan | null {
  if (/^zoom (in|closer)$|^closer$|^bigger$/.test(t)) return { actions: [{ type: 'zoom', mode: 'in' }], say: '' }
  if (/^zoom (out|back)$|^further$|^smaller$/.test(t)) return { actions: [{ type: 'zoom', mode: 'out' }], say: '' }
  if (/^(fit|fit all|fit everything|fit (to )?(the )?(screen|board|view)|zoom to fit|show (me )?(everything|all|the whole board|the board)|overview|show all consoles|reset (the )?view)$/.test(t))
    return { actions: [{ type: 'zoom', mode: 'fit' }], say: '' }
  return null
}

function ruleFocus(t: string): LocalPlan | null {
  const m = /^(?:go to|focus(?: on)?|show me|jump to|take me to|find|zoom (?:in )?(?:on|to)|look at|where is|where's)\s+(.+)$/.exec(t)
  if (!m) return null
  const target = strip(m[1] ?? '')
  if (!resolveTeam(target) && !resolveRef(target).length) return null
  return { actions: [{ type: 'focus', target }], say: '' }
}

const STOP_ALL = /^(panic( stop)?|(stop|halt) (everything|everyone|everybody|all|all of them|all (the )?(agents|consoles|terminals)))$/

/** The panic stop: the whole board, every workspace ("pause everyone" is the one in front of the user). */
function ruleStopAll(t: string): LocalPlan | null {
  if (!STOP_ALL.test(t)) return null
  return { actions: [{ type: 'pauseAll' }], say: '' }
}

function rulePauseResume(t: string): LocalPlan | null {
  const m = /^(pause|freeze|hold|suspend|resume|unpause|un-pause|continue|unfreeze|wake up)\s+(.+)$/.exec(t)
  if (!m) return null
  const [, verb = '', whom = ''] = m
  const type = /^(pause|freeze|hold|suspend)$/.test(verb) ? 'pause' : 'resume'
  let list = splitList(whom.replace(/\b(agents?|consoles?|everything)\b$/, (w) => (w === 'everything' ? 'all' : '')).trim() || 'all')
  if (list.length === 1 && /^(all|everyone|everybody|all of them|the board)$/.test(list[0] ?? '')) list = ['all']
  const refs = refsOrNull(list)
  if (!refs) return null
  const ids = resolveRefs(refs).ids
  return { actions: [{ type, targets: refs }], say: `${type === 'pause' ? 'Pausing' : 'Resuming'} ${refs[0] === 'all' ? 'everyone' : namesOf(ids, 4)}.` }
}

function ruleTeamOps(t: string): LocalPlan | null {
  // delete the group called backend / delete backend group / remove team 2
  let m =
    /^(?:delete|remove|kill|close|destroy|get rid of)\s+(?:the\s+)?(?:group|team)\s+(?:called|named)?\s*(.+)$/.exec(t) ??
    /^(?:delete|remove|kill|close|destroy|get rid of)\s+(?:the\s+)?(.+?)\s+(?:group|team)$/.exec(t)
  if (m) {
    const which = m[1] ?? ''
    const g = resolveTeam(which) ?? resolveTeam(`group ${which}`)
    if (!g) return null
    return { actions: [{ type: 'deleteTeam', team: g.id }], say: `Deleting ${g.name}.` }
  }
  m = /^(?:ungroup|disband|dissolve|break up|split up)\s+(?:the\s+)?(?:(?:group|team)\s+)?(?:called\s+|named\s+)?(.+?)(?:\s+(?:group|team))?$/.exec(t)
  if (m) {
    const g = resolveTeam(m[1] ?? '')
    if (!g) return null
    return { actions: [{ type: 'ungroup', team: g.id }], say: `Ungrouped ${g.name}.` }
  }
  // put maya and rafa in a team called reviewers / group them as testers / group these / make a team called x with maya and rafa
  m = /^(?:group|team up|put|move|add|place)\s+(.+?)\s+(?:in|into|to|as|on)\s+(?:a\s+)?(?:new\s+)?(?:(?:team|group)\s*)?(?:(?:called|named)\s+)?(.*)$/.exec(t)
  let targets: string | undefined
  let name: string | undefined
  if (m) {
    targets = m[1]
    name = m[2]
  } else if ((m = /^(?:make|create|form|start)\s+(?:a\s+)?(?:new\s+)?(?:team|group)\s+(?:called|named)\s+(.+?)\s+(?:with|from|of)\s+(.+)$/.exec(t))) {
    name = m[1]
    targets = m[2]
  } else if ((m = /^(?:group|team up)\s+(.+)$/.exec(t))) {
    targets = m[1]
  } else return null
  name = (name ?? '').replace(/\s+(team|group)$/, '').trim()
  const list = splitList(targets!)
  const refs = refsOrNull(list, 'workspace')
  if (!refs) return null
  const ws = activeWs()
  const finalName = name || `Group ${(ws?.groups.length ?? 0) + 1}`
  return { actions: [{ type: 'group', targets: refs, name: finalName }], say: `Grouped as ${finalName}.` }
}

function ruleWire(t: string): LocalPlan | null {
  const hasOrch = /\borchestrat\w*/.test(t)
  const wireVerb = /\b(wire|wired|wires|connect|connected|link|linked|hook|attach|attached)\b/.test(t)
  if (!hasOrch && !wireVerb) return null
  // team references in the sentence
  const ws = activeWs()
  const teams = new Set<string>()
  for (const m of t.matchAll(/\b(?:group|team)\s*(\d+)\b/g)) {
    const g = resolveTeam(`group ${m[1]}`)
    if (g) teams.add(g.id)
  }
  for (const g of ws?.groups ?? []) {
    const n = g.name.toLowerCase()
    if (new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(t)) teams.add(g.id)
  }
  if (/\b(all|every|each)\s+(the\s+)?(groups?|teams?)\b/.test(t)) ws?.groups.forEach((g) => teams.add(g.id))
  if (hasOrch) {
    if (!teams.size) {
      if (!/^(add|put|create|new|place|spawn|make|drop|give me|i need|i want)\b/.test(t) && !/^(an? )?(new )?orchestrator$/.test(t)) return null
      return { actions: [{ type: 'orchestrator' }], say: 'Orchestrator added.' }
    }
    return {
      actions: [...teams].map((id) => ({ type: 'wire', from: 'orchestrator', to: id }) as Action),
      say: `Orchestrator wired to ${[...teams].map((id) => ws!.groups.find((g) => g.id === id)!.name).join(' and ')}.`
    }
  }
  // connect maya to rafa
  const m = /^(?:wire|connect|link|hook up|attach)\s+(.+?)\s+(?:to|with|and)\s+(.+)$/.exec(t)
  if (!m) return null
  const a = strip(m[1] ?? '')
  const b = strip(m[2] ?? '')
  const okA = resolveTeam(a) || resolveRef(a, 'workspace').length === 1
  const okB = resolveTeam(b) || resolveRef(b, 'workspace').length === 1
  if (!okA || !okB) return null
  return { actions: [{ type: 'wire', from: a, to: b }], say: 'Wired.' }
}

function ruleHandoff(t: string): LocalPlan | null {
  const m = /^(?:pass|hand|give|handoff|hand off|transfer|move|send)\s+(?:(.+?)'s\s+)?(?:this|the|that|my|it|his|her|their)?\s*(?:task|work|job|session|conversation|context|it|this|over)?\s*(?:over\s+)?(?:from\s+(.+?)\s+)?(?:to|over to)\s+(?:a\s+)?(?:new\s+)?(.+?)(?:\s+(?:agent|console))?$/.exec(t)
  if (!m) return null
  if (/^(send)$/.test(t.split(' ')[0] ?? '') && !/\b(task|work|job|session|this|it)\b/.test(t)) return null
  const owner = m[1] ?? m[2]
  const target = strip(m[3] ?? '')
  const from = owner ? splitList(owner) : []
  if (from.length && !refsOrNull(from)) return null
  const agent = agentFromWord(target) ?? findAgentIn(target)?.id
  if (agent) {
    return {
      actions: [{ type: 'handoff', from, toAgent: agent }],
      say: `Handing off to ${agentLabel(agent)}.`
    }
  }
  const to = splitList(target)
  if (!refsOrNull(to)) return null
  return { actions: [{ type: 'handoff', from, to }], say: `Handing off to ${namesOf(resolveRefs(to).ids, 3)}.` }
}

function ruleKill(t: string): LocalPlan | null {
  const vm = VERB_KILL.exec(t)
  if (!vm) return null
  let rest = t.slice(vm[0].length).trim()
  if (!rest) return null
  if (/^(all|everything|everyone|everybody|all (the )?(agents|consoles|terminals)|the board)$/.test(rest)) rest = 'all'
  const list = splitList(rest)
  const refs = refsOrNull(list, 'workspace')
  if (!refs) return null
  return { actions: [{ type: 'kill', targets: refs }], say: '' }
}

/** the consoles, groups and agent kinds a message can be told to, in the words of a command */
const addressees = () => [
  'everyone', 'everybody', 'all agents', 'all consoles', 'all of them', 'all of you', 'the team', 'all', 'them', 'those', 'these',
  ...allConsoles().map((c) => c.data.name.toLowerCase()),
  ...(activeWs()?.groups ?? []).flatMap((g) => [`the ${g.name.toLowerCase()} group`, `the ${g.name.toLowerCase()} team`, `the ${g.name.toLowerCase()}`, g.name.toLowerCase()]),
  ...AGENTS.flatMap((a) => [`the ${a.id} agents`, `the ${a.id} consoles`, `all ${a.id}`, a.id])
]

const targetsOf = (who: string) => (/^(everyone|everybody|all agents|all consoles|all of them|all of you|the team|all)$/.test(who) ? ['all'] : splitList(who))

/**
 * Who "tell …" is said to, and what. Every word of an address is part of a name or joins two of them, so a "to", a
 * comma or a colon ends it only when nothing else is before it: in "maya a to do list" the "to" is the message's.
 * Null when it is not certain who is meant: the wrong agent must not get a message, nor only one of two.
 * ponytail: after "tell maya," one name that nothing ends is read as the message ("rafa run the tests"), as it is in
 * "rafa is waiting for you". Only knowing the verbs would tell the two apart. Two names are left to the planner.
 */
function splitAddress(rest: string, verb: string): { who: string; body: string } | null {
  // the longest first: "maya 2" is not Maya
  const known = addressees().toSorted((a, b) => b.length - a.length)
  const seen = new Map<string, string>()
  /** 'exact' for what is somebody's name, 'near' for what is understood as one, '' for anything else */
  const read = (n: string): string => {
    const before = seen.get(n)
    if (before !== undefined) return before
    const ids = String(resolveRef(n))
    const words = strip(n).split(' ')
    // beside a name a sign is no part of it, as names are compared without
    const sign = (w: string) => words.length > 1 && !/[\p{L}\p{M}\p{N}]/u.test(w)
    // a word that is in no name: "maya a", "maya -". One wrong letter in a name is not one: dictation gets names wrong
    const stray = words.some((w, i) => sign(w) || (norm(w).length < 2 && String(resolveRef(words.toSpliced(i, 1).join(' '))) === ids))
    const exact = known.includes(n) || known.includes(`the ${n}`) || (!n.split(' ').some(sign) && known.some((k) => norm(k) === norm(n)))
    const how = exact ? 'exact' : ids && !stray ? 'near' : ''
    seen.set(n, how)
    return how
  }
  // a number is no name here ("2 tests fail"), nor is the "this" of "this is broken"
  const startsWithName = (s: string) =>
    !/^(\d+ |(this|it) (?!(,|and|&|plus|to|:|(1|agent|console):?) ))/.test(s) && [1, 2, 3, 4].some((i) => read(s.split(/[ :]+/, i).join(' ')))
  let got: { who: string; body: string } | null = null
  let unsure = false
  // not the colon of "3:30", nor that of "make these: …", which is work and no message. And only so far: a message may
  // be a long list of names itself
  for (const m of rest.slice(0, 2000).matchAll(/^(tell|ask|remind|instruct)$/.test(verb) ? / to | , | ?: ?(?!\d)/g : / to | , /g)) {
    const who = rest.slice(0, m.index)
    const list = targetsOf(who)
    const end = { who, body: rest.slice(m.index + m[0].length).trim() }
    if (/ (,|and|&|plus)$/.test(who)) continue
    // "maya, fix it, …" and "maya, 1, …": the message has begun
    if (/\D (,|and|&|plus) \d+(?= (,|and|&|plus) |$)/.test(who) || !list.every(read)) {
      // unless that is a list of names all the same, with one that nobody has: "maya, rafa and zoe to …", "maya 2 to …"
      const added = list.slice(got ? targetsOf(got.who).length : 0)
      if (list.every((n) => /^\S+( \d+)?$/.test(n) || read(n)) && added.some((n) => read(n.replace(/ \d+$/, '')))) return null
      continue
    }
    // "maya, this, that and the other": one more name, or the message
    if (/ , (this|these|those|they|it|all|everything)(?= (,|and|&|plus) |$)/.test(who)) return null
    // "the team 1 to 3 tests fail": for team 1, or one to three of them
    if (m[0] === ' to ') return /\d$/.test(who) && /^\d/.test(end.body) ? null : end
    // one letter off is a name before a "to"; before a comma it may be a word: "maya, fine, …" with a Finn on the board
    if (!list.every((n) => read(n) === 'exact')) unsure = true
    else if (m[0] === ' , ') got = end
    else return end
  }
  // "maya, rafa and dax run the tests": for all three, or for Maya about the other two
  const [, first, second = ''] = /^(.*?) (?:, )?(?:,|and|&|plus) (.*)$/.exec(got?.body ?? '') ?? []
  if (unsure || (first && startsWithName(second) && read(first))) return null
  const nameAt = (s: string) => known.find((k) => s.startsWith(`${k} `))
  let after = got?.body ?? ''
  if (!got) {
    // no end but the name's own: "maya the build broke", "maya that …"
    const who = nameAt(rest)
    // "ask Maya what she's doing" is a question for the planner; "tell Maya the build broke" is a message
    if (!who || verb !== 'tell') return null
    after = rest.slice(who.length + 1)
    got = { who, body: after.replace(/^that /, '') }
  }
  // names with nothing between them, and an end: "maya rafa and dax to run the tests". But "rafa has to stop" is a message
  const names = after.replace(/ ?: ?/, ' : ')
  let left = names
  for (let k; (k = nameAt(left)); ) left = left.slice(k.length + 1).replace(/^(and|&|plus) /, '')
  if (left !== names && /^(to|,|:) /.test(left)) return null
  // the names go on with no end, or not for these: "maya and rafa the build broke", "everyone, not maya, to stop". But
  // "not this week" is a message
  const more = /^(?:(?:\d+ )?(?:and|&|plus)|but|except|not)(?: for| not)? (.*)$/.exec(got.body)?.[1] ?? ''
  if (startsWithName(more) || (/^(this |it |\d+ ?(to|,|:) )/.test(more) && !/^(and )?not (this|it) /.test(got.body))) return null
  // "maya, rafa, dax is waiting": for Maya and Rafa, or for Maya about the other two. So is "maya, rafa, who is on ci, …"
  const commas = / , (?!(.* )?(,|and|&|plus) )/.test(got.who)
  // only after "tell" is a name more likely in the message: "have maya, rafa and dax review it"
  return (commas && /^(who|whose|which|not|like) /.test(got.body)) || ((commas || verb !== 'tell') && startsWithName(got.body)) ? null : got
}

function ruleTell(t: string, original: string): LocalPlan | null {
  const m = /^(tell|ask|have|get|make|instruct|order|remind|let)\s+(.+)$/.exec(t)
  if (!m) return null
  const [, verb = '', rest = ''] = m
  const got = splitAddress(rest, verb)
  if (!got?.body) return null
  const targets = targetsOf(got.who)
  if (!refsOrNull(targets)) return null
  // "get build to work on Windows", "make build, lint and test pass": a goal, and a shell of that name would run the rest
  if (/^(have|get|make|let)$/.test(verb) && recipients({ type: 'send', targets, text: got.body, submit: true }).ids.some(isShell)) return null
  return { actions: [{ type: 'send', targets, text: ownWords(original, got.body), submit: true }], say: '' }
}

/**
 * The end of what the user said that reads as `body`, in their own words: with their capitals, and the full stops
 * and quotes a command does without ("cd .. && ls"). It is the first place from which the rest is all of `body`,
 * not one that only starts like it: a message may say a thing twice.
 */
function ownWords(original: string, body: string): string {
  // behind a word, as the message is in the command: at the very start "please" and "now" are dropped
  const want = `x ${body}`
  for (let i = 0; i < original.length; i++) {
    const rest = normalize(`x ${original.slice(i)}`)
    // without what ended the address: "Maya. Fix", "“Maya” fix", "Maya;fix". Two full stops at the end are the command's: "git diff main.."
    if (rest === want) return original.slice(i).replace(/^(["“”!?;.]*\s+|[!?;]+)/, '').replace(/\b(\.|\.{3,})$/, '')
    // past it: no use in reading a long message again from each of its letters
    if (rest.length < want.length) break
  }
  return body
}

const RULES: ((t: string, original: string) => LocalPlan | null)[] = [
  ruleStopAll,
  ruleWorkspace,
  ruleDigest,
  ruleZoom,
  rulePanel,
  ruleHandoff,
  ruleWire,
  ruleTeamOps,
  ruleKill,
  rulePauseResume,
  ruleSpawn,
  ruleTell,
  ruleFocus
]

/** The words of the panic stop, with a "please" or a "now" at most, for where any other words are an answer: "yes, stop everything" is one. */
export const onlyStopAll = (text: string) =>
  STOP_ALL.test(text.trim().toLowerCase().replace(/\s+/g, ' ').replace(/[ .,;!?]+$/, '').replace(/^please,? /, '').replace(/,? (now|please)$/, ''))

/** The words of the panic stop, and no other command with them; a "please" or a "now" is as good as nothing. */
export const saysStopAll = (text: string) => !!parseLocal(text)?.actions.every((a) => a.type === 'pauseAll')

/** Try the local rules. Compound commands ("spawn 3 codex then group them as reviewers") work when every part does. */
export function parseLocal(text: string): LocalPlan | null {
  const parts = text
    .split(/\s*(?:,\s*)?\b(?:and then|then|after that|and also)\b\s*/i)
    .map((p) => p.trim())
    .filter(Boolean)
  const plans: LocalPlan[] = []
  for (const part of parts) {
    const t = normalize(part)
    if (!t) continue
    let got: LocalPlan | null = null
    for (const r of RULES) {
      got = r(t, part)
      if (got) break
    }
    if (!got) return null
    plans.push(got)
  }
  if (!plans.length) return null
  return { actions: plans.flatMap((p) => p.actions), say: plans.map((p) => p.say).filter(Boolean).join(' ') }
}

// ---------------------------------------------------------------- CLI planner

function snapshot() {
  const app = useApp.getState()
  const p = app.project!
  const ws = activeWs()
  const consoles = allConsoles().map((c) => {
    const team = c.groupId ? p.workspaces.find((w) => w.id === c.workspaceId)?.groups.find((g) => g.id === c.groupId)?.name : undefined
    return {
      id: c.id,
      name: c.data.name,
      agent: c.data.agentId,
      status: app.statuses[c.id] ?? (isLive(c.id) ? 'idle' : 'exited'),
      team,
      workspace: p.workspaces.find((w) => w.id === c.workspaceId)?.name,
      selected: app.selection.includes(c.id) || undefined
    }
  })
  const teams = (ws?.groups ?? []).map((g, i) => ({
    id: g.id,
    name: g.name,
    role: g.role,
    index: i + 1,
    members: ws!.nodes.filter((n) => n.groupId === g.id).map((n) => (n.data as any).name)
  }))
  const orchestrators = (ws?.nodes ?? []).filter((n) => n.type === 'orchestrator').map((n) => n.id)
  const installed = app.agents.filter((a) => a.path).map((a) => a.id)
  return {
    project: p.name,
    activeWorkspace: ws?.name,
    workspaces: p.workspaces.map((w) => w.name),
    consoles,
    teams,
    wires: (ws?.wires ?? []).map((w) => ({ from: w.from, to: w.to })),
    orchestrators,
    installedAgents: installed.length ? installed : AGENTS.map((a) => a.id),
    defaultAgent: app.settings.defaultAgent,
    current: currentConsole()
  }
}

/** The board-action schema, shared by the planner and Helm prompts. */
export const ACTION_SCHEMA = `Action schema (use console ids or exact console names, team ids or names):
- {"type":"spawn","agent":"<agent id>","count":N,"team":"<new or existing team name>?","role":"Frontend|Backend|Testers|Reviewers|Design|Docs|Security|General?","prompt":"<first message for each new console; none for a shell>?"}
- {"type":"send","targets":["<console/team/agent/'all'>"],"text":"<message typed into the console>","submit":true} (a console of agent "shell" gets it only by its own id or name)
- {"type":"pause","targets":[...]} / {"type":"resume","targets":[...]} / {"type":"kill","targets":[...]}
- {"type":"pauseAll"} (pauses every console in every workspace; only for "stop everything")
- {"type":"group","targets":[...consoles],"name":"<team name>","role":"<role>"}
- {"type":"ungroup","team":"<team>"} / {"type":"deleteTeam","team":"<team>"}
- {"type":"orchestrator"} (adds an orchestrator node) / {"type":"wire","from":"orchestrator|<id/name>","to":"<team or console>"}
- {"type":"handoff","from":["<console>"],"toAgent":"<agent id>","note":"<extra instruction>?"}
- {"type":"openPanel","name":"missionMap|loops|memory|documents|diagrams|code|markdown|usage|settings|presets|composer|orchestrator|git|ci|accounts|skills|chat|journal|sweep"}
- {"type":"focus","target":"<console or team>"} / {"type":"zoom","mode":"in|out|fit"} / {"type":"newWorkspace","name":"<name>?"}
- {"type":"digest"} (puts today's digest on the board: what was merged, what waits for the user, checks, tokens)
- {"type":"say","text":"<answer>"} (for questions about the board; answer from the snapshot)`

function plannerPrompt(text: string): string {
  return `You are the planner of Fleetboard, a visual board of AI coding-agent terminals ("consoles").
Turn the user's spoken or typed request into board actions. Reply with ONLY a JSON object, no prose:
{"actions":[...],"say":"<one short spoken confirmation, under 15 words>"}

${ACTION_SCHEMA}

Rules:
- Do only what was asked. Never add kills, deletions or messages the user did not request.
- "them"/"those" means the consoles just created or selected; "this" means the "current" console.
- Messages to agents go in "send" with submit true; keep the user's wording.
- Only spawn installed agents. Prefer few actions. If the request is unclear, return no actions and ask in "say".

Board snapshot:
${JSON.stringify(snapshot())}

User request: ${JSON.stringify(text)}`
}

async function askPlanner(text: string): Promise<{ actions: Action[]; say: string } | null> {
  const app = useApp.getState()
  const project = app.project
  if (!project) return null
  const run = runCli({ prompt: plannerPrompt(text), cwd: project.path, agentId: readOnlyAgent(app.settings.plannerAgent) })
  let cancelled = false
  setVoice({
    phase: 'thinking',
    cancelThinking: () => {
      cancelled = true
      run.cancel()
      doneThinking()
    }
  })
  try {
    const res = await run.promise
    if (cancelled) return null
    const json = extractJson<any>(res.text)
    if (!json) {
      if (res.code !== 0) throw new Error(res.text.trim().split('\n').pop() || `planner exited with ${res.code}`)
      return { actions: [], say: res.text.trim().slice(0, 200) || "Sorry, I couldn't plan that." }
    }
    const list = Array.isArray(json) ? json : Array.isArray(json.actions) ? json.actions : []
    const actions = list.map(coerceAction).filter(Boolean) as Action[]
    return { actions, say: typeof json.say === 'string' ? json.say : '' }
  } finally {
    if (!cancelled) doneThinking()
  }
}

/** Leave the thinking state without clobbering a listen that started meanwhile. */
export function doneThinking() {
  setVoice(useVoice.getState().phase === 'thinking' ? { phase: 'idle', cancelThinking: null } : { cancelThinking: null })
}

// ---------------------------------------------------------------- run

const thread = () => useThread.getState()

/** Record a line in the thread, show it in the caption (unless something else shows it) and speak it. */
export function reply(text: string, caption = true) {
  if (!text) return
  thread().add('system', text)
  if (caption) showReply(text)
  speak(text)
}

const QUIET: Action['type'][] = ['zoom', 'focus', 'openPanel']

async function execute(actions: Action[], sayText: string) {
  beginPlanRun()
  const made = new Map<string, string>()
  const results: ActionResult[] = []
  const sayActions: string[] = []
  // Work that did not reach the next agent is still with the one before. So a handoff that fails ends the plan, and
  // after a start or a message that failed nobody is closed: they may have been the replacement, and the word to it.
  // ponytail: after those two that goes for whoever would be closed, also one that has nothing to do with it
  let failed: 'handoff' | 'other' | undefined
  const left: Action[] = []
  for (const a of actions) {
    if (failed === 'handoff' || (failed && (a.type === 'kill' || a.type === 'deleteTeam'))) {
      left.push(a)
      continue
    }
    if (a.type === 'say') {
      sayActions.push(a.text)
      continue
    }
    const r = await runAction(a, made).catch((e): ActionResult => ({ ok: false, line: `${describe(a)} failed: ${e?.message ?? e}` }))
    results.push(r)
    if (!r.ok && a.type === 'handoff') failed = 'handoff'
    else if (!r.ok && (a.type === 'spawn' || a.type === 'send')) failed = 'other'
  }
  // in short: it is read aloud too, and the plan has shown all of it
  const steps = describeAll(left, 'short').join(', ')
  const rest = steps && `Not done after that: ${steps}`
  if (rest) results.push({ ok: false, line: rest })
  for (const r of results) if (r.line) thread().add(r.ok ? 'system' : 'error', r.line)
  sayActions.forEach((x) => thread().add('system', x))
  const failures = results.filter((r) => !r.ok)
  const words = [sayText, ...sayActions].filter(Boolean)
  const said = words.length ? [...words, ...results.map((r) => r.note)].filter(Boolean).join(' ') : ''
  const quiet = actions.every((a) => QUIET.includes(a.type))
  const wrong = failures[0]?.line
  const spoken = wrong ? (rest ? `${wrong.replace(/\.$/, '')}. ${rest}` : wrong) : said || (quiet ? '' : results[results.length - 1]?.line || 'Done.')
  const caption = failures.length ? failures.map((r) => r.line).join(' · ') : said || results.map((r) => r.line).filter(Boolean).join(' · ')
  if (caption) showReply(caption)
  if (spoken) speak(spoken)
}

// A destructive plan waits for a yes. Only a reply that is all yes is one ("okay, cancel that" and
// "go to Rafa" used to be, because they start with one), a "no" anywhere in it cancels, and the plan
// is for the project it was asked in, for a minute: not for whatever board is open when someone
// finally says "confirm".
const CONFIRM_RE = /^(confirm|confirmed|yes|yeah|yep|yup|do it|go|go ahead|ok|okay|sure|proceed|affirmative|correct|confirm it)( please)?$/
const CANCELS = "cancel|no|nope|stop|never ?mind|abort|don'?t|wait|forget it|scratch that|not now"
const CANCEL_RE = new RegExp(`\\b(${CANCELS})\\b`)
/** The words that a plan asks for, which are for nothing else. All of a longer name is a button's. */
const FOR_PLAN = /^(confirm(ed| it)?|cancel( it| that| the plan)?)( please)?$/
/** Nothing but a no: "no, use the other one" is an answer to somebody's question. */
const ONLY_CANCEL = new RegExp(`^((ok|okay|no) )?(${CANCELS})( it| that| the plan)?( please)?$`)
const PENDING_MS = 60_000

export async function confirmPending() {
  const p = useVoice.getState().pending
  if (!p) return
  setVoice({ pending: null })
  // its steps name what was in front of the user then (freezeTargets): another project or workspace now is
  // another board, and a confirm said to it is not about the plan that was described
  const { project } = useApp.getState()
  const moved = p.projectId !== project?.id || (p.workspaceId !== undefined && p.workspaceId !== project?.activeWorkspaceId)
  if (moved || Date.now() - p.at >= PENDING_MS) {
    reply(`${moved ? 'The board changed since I asked' : 'I asked more than a minute ago'}, so I did nothing. Say it again.`)
    return
  }
  thread().add('system', 'Confirmed.')
  await execute(p.actions, p.say ?? '')
}

export function cancelPending() {
  if (!useVoice.getState().pending) return
  setVoice({ pending: null })
  reply('Cancelled.')
}

/** Run board actions, or park them behind a spoken / clicked confirm when they need one. */
export async function plan(said: Action[], sayText: string, userText: string, fromPlanner: boolean) {
  if (!said.length) {
    reply(sayText || "I'm not sure what to do with that.")
    return
  }
  // what is asked about is what runs, whatever comes to the board or leaves it meanwhile
  const actions = freezeTargets(said).map((a) => (fromPlanner && a.type === 'handoff' ? { ...a, byModel: true } : a))
  const steps = describeAll(actions)
  if (steps.length) thread().add('plan', `Plan · ${steps.join(' → ')}`)
  // a model's words, which nobody has read yet
  if (fromPlanner && !(await mayRunIn(actions))) return reply('Cancelled.')
  const reasons = confirmReasons(actions, userText, fromPlanner)
  if (reasons.length) {
    const prompt = confirmPrompt(actions)
    const project = useApp.getState().project
    setVoice({ pending: { id: uid('plan'), actions, steps, prompt, say: sayText, projectId: project?.id ?? '', workspaceId: project?.activeWorkspaceId, at: Date.now() }, captionUntil: 0 })
    thread().add('system', prompt)
    speak(prompt)
    return
  }
  await execute(actions, sayText)
}

const SPOKEN_INDEX: Record<string, number> = { one: 0, first: 0, '1': 0, two: 1, second: 1, '2': 1, three: 2, third: 2, '3': 2, four: 3, fourth: 3, '4': 3 }

/** Which of the Inbox front card's buttons a short spoken answer means, if any. */
export function inboxPick(said: string): number | 'next' | null {
  const f = openItem()
  if (!f) return null
  const short = (s: string) => wordsOf(wordsOf(s).replace(/\b(please|the|it|that)\b/g, ' '))
  const t = short(said)
  if (!t) return null
  if (/^(next|skip|next one)$/.test(t)) return 'next'
  const m = /^(?:option|number|choice|answer)? ?(one|two|three|four|first|second|third|fourth|[1-4])(?: one)?$/.exec(t)
  const spokenAt = m ? SPOKEN_INDEX[m[1] ?? ''] : undefined
  if (spokenAt !== undefined && spokenAt < f.actions.length) return spokenAt
  const byLabel = f.actions.findIndex((a) => short(a.label) === t)
  if (byLabel >= 0) return byLabel
  // a plain yes allows a prompt, but never merges: that takes saying "merge" (the button's label, above)
  if (f.kind === 'approval') {
    if (/^(yes|yeah|yep|allow|approve|go ahead|do it|ok|okay|sure)$/.test(t)) {
      const p = f.actions.findIndex((a) => a.primary)
      return p >= 0 ? p : null
    }
    if (/^(no|nope|deny|reject|don't|do not)$/.test(t)) {
      const d = f.actions.findIndex((a) => a.tone === 'deny')
      return d >= 0 ? d : null
    }
  }
  return null
}

/** Whether they all have a place in common. */
const meet = (...boxes: DOMRect[]) =>
  Math.max(...boxes.map((b) => b.left)) < Math.min(...boxes.map((b) => b.right)) && Math.max(...boxes.map((b) => b.top)) < Math.min(...boxes.map((b) => b.bottom))

/**
 * Whether the Inbox's card or Oracle's is behind something, where nobody can read what an answer would be for. A drawer
 * and the panel for diagrams stand beside them, but reach over them in a small window, and where a console fills the
 * screen: then it goes by the command, of which nothing that shows may be hidden, and without one by the middle of the
 * card and what is worth a look on it.
 */
function covered(): boolean {
  if (covers(useApp.getState().panel?.name)) return true
  const box = (e: Element) => e.getBoundingClientRect()
  const beside = [...document.querySelectorAll('.drawer, .dg-panel')].map(box)
  return ['.inbox-tray', '.helm-card'].some((what) => {
    // (of two Inboxes the last one is over the console that fills the screen)
    const card = [...document.querySelectorAll(what)].at(-1)
    if (!card) return false
    const { left, top, width, height } = box(card)
    // (what shows of it: the command scrolls in its box, and all of it in the card)
    const read = [...card.querySelectorAll('.it-cmd span, .it-review')].map((e) => [box(e), box(e.parentElement!), box(card)])
    if (!card.querySelector('.it-cmd')) read.push([new DOMRect(left + width / 2, top + height / 2, 1, 1)])
    return beside.some((b) => read.some((r) => meet(b, ...r)))
  })
}

/** Said in the caption, unless that is behind a dialog or a panel, or has the plan and no room for a reply. */
function tell(line: string) {
  const app = useApp.getState()
  if (!app.confirms.length && !covered() && !useVoice.getState().pending) showReply(line)
  else if (!app.toasts.some((t) => t.text === line)) app.toast(line, 'warn')
}

/** Tells the user what to do where a bare answer went to nobody. */
function unanswered() {
  tell(`Nothing was answered. ${
    useApp.getState().confirms.length ? 'Click a button in the open question first.'
    : useVoice.getState().pending ? `Say “confirm” or “cancel” for the plan${covered() ? '' : ', or click a button'}.`
    : covered() ? 'Close the open panel first.'
    : `Close Oracle's ${useHelm.getState().tried ? 'summary first, or click its' : 'card first, or click a'} button.`}`)
}

/**
 * An empty Enter, a number, a yes or a button's name that comes with two things in front it could be for: a plan that
 * waits, a card of Oracle's with a button, the Inbox's card. It answers neither, and the user is told what to do.
 * A plan takes no key and no number at all, and a yes only where nothing else is in front. What counts is what
 * is on the screen, so a plan that is too old to run holds them as well. A dialog comes before all of them, and a card
 * that is covered takes none.
 */
export function held(yes = false): boolean {
  const others = [takesAnswer(useHelm.getState()), openItem()].filter(Boolean).length
  if (!useApp.getState().confirms.length && (useVoice.getState().pending ? yes && !others : others < (covered() ? 1 : 2))) return false
  unanswered()
  return true
}

/**
 * Whether what is typed is for a plan that waits or for Oracle's summary, also where an agent in front of the Inbox, or
 * the one that is selected, would get it: the words that the plan asks for, and those that close the summary.
 */
export function forOracle(text: string): boolean {
  const words = wordsOf(text)
  return (!!useVoice.getState().pending && (CONFIRM_RE.test(words) || ONLY_CANCEL.test(words))) || (!!useHelm.getState().tried && CLOSE.test(words))
}

/** Push-to-talk began: what the user says is about what is on screen now. */
export function noteListening() {
  setVoice({ heardAt: performance.now() })
}

/** Entry point for the command bar, the chat drawer and push-to-talk. */
export async function runCommand(raw: string, source: Source) {
  const text = raw.trim()
  if (!text) return
  const app = useApp.getState()
  if (!app.project) return
  thread().add('user', text, source)
  setVoice({ transcript: text, reply: '', captionUntil: Date.now() + 8000 })
  const light = text.toLowerCase().replace(/’/g, "'").replace(/[^a-z' ]+/g, ' ').replace(/\s+/g, ' ').trim()

  // 0. "stop everything" comes before whatever else its "stop" could mean: a no to a waiting plan, or
  // quiet, please
  const stop = parseLocal(text)
  if (stop?.actions.every((a) => a.type === 'pauseAll')) {
    stopSpeaking()
    useVoice.getState().cancelThinking?.()
    setVoice({ pending: null })
    return plan(stop.actions, stop.say, text, false)
  }

  // what it is to Oracle's card and to the Inbox's, if they are up. It can be a number, or have a name in any script
  const words = wordsOf(text)
  const pick = pickHelmOption(words)
  const inbox = inboxPick(words)
  const { pending } = useVoice.getState()
  // Transcribing takes a moment, and what is in front can change meanwhile (a new charter takes the front, the
  // prompt is answered elsewhere): a "yes" said to one approval must not approve the next, nor run what is left
  const began = source === 'voice' ? useVoice.getState().heardAt : performance.now()
  const moved = !settled(began)
  const sayMoved = () => tell('What was in front has just changed, so nothing was answered.')
  const answer = (i: number) => {
    const f = openItem()
    if (!f || moved) return sayMoved()
    showReply(`${f.actions[i]!.label}.`, 1500)
    return runInboxAction(f, i)
  }
  const closeCard = () => {
    dismissHelm()
    stopSpeaking()
    // Oracle may be at a question or a charter beside it: these two words are for that as well, "close it" is not
    if (/^(cancel|never ?mind)$/.test(light)) useVoice.getState().cancelThinking?.()
    showReply('Okay.', 1500)
  }

  const yes = YES.test(light) || CONFIRM_RE.test(light)
  const bare = yes || NUMBER.test(words) || pick === 'step' || typeof inbox === 'number'
  if (app.confirms.length && (bare || pick === 'dismiss' || CLOSE.test(words) || (pending && ONLY_CANCEL.test(light)))) return unanswered()

  // what is covered takes no answer, by whatever name. The plan does all the same, by the words that it asks for
  if (covered() && (pick !== null || inbox !== null || (CLOSE.test(words) && openItem())) && !(pending && (CONFIRM_RE.test(light) || CANCEL_RE.test(light)))) return unanswered()

  // 1. words that close are for Oracle's card, then for the Inbox's, and never for a plan that waits
  if (pick === 'dismiss' && !CANCEL_RE.test(light)) return closeCard()
  if (CLOSE.test(words)) {
    const i = source === 'voice' ? (openItem()?.actions.findIndex((a) => a.label === 'Dismiss') ?? -1) : -1
    if (i >= 0) return answer(i)
    if (pending) return unanswered()
  }

  // 2. a bare answer, where it could be for two, or was for something that is gone. The words that a plan asks for are for the plan
  if (bare && !(pending && FOR_PLAN.test(light))) {
    if (held(yes)) return
    if (moved) return sayMoved()
  }
  if (source === 'voice' && inbox === 'next') return cycleFront(1)

  // 3. a plan that waits
  if (pending) {
    if (CANCEL_RE.test(light)) return cancelPending()
    if (CONFIRM_RE.test(light)) return settled(began, ['plan']) ? confirmPending() : sayMoved()
    setVoice({ pending: null })
    thread().add('system', 'Previous plan dropped.')
  }
  // "brainstorm X": straight to Oracle's panel, no routing round-trip
  const topic = brainstormTopic(text)
  if (topic) {
    if (useHelm.getState().card) dismissHelm()
    startBrainstorm(topic)
    reply(`Brainstorming ${topic} with a panel of three. Ideas land on the board.`)
    return
  }
  // 4. spoken answers to the Inbox's front card: "allow", "deny", "merge", "option two"
  if (source === 'voice' && typeof inbox === 'number') return answer(inbox)
  // a Helm card is up: "yes" / "the second one" picks, "no" dismisses, anything else replaces it. A summary is
  // dismissed as well, but no word clicks its button
  if (pick === 'dismiss') return closeCard()
  if (pick === 'step' && useHelm.getState().tried?.to) return unanswered()
  if (typeof pick === 'number') return runHelmOption(pick)
  if (useHelm.getState().card) dismissHelm()
  if (/^(stop|stop talking|shut up|be quiet|quiet|silence|cancel|never ?mind)$/.test(light)) {
    stopSpeaking()
    useVoice.getState().cancelThinking?.()
    showReply('Okay.', 1500)
    return
  }

  // 5. dictation / direct orders: voice only types ("the Enter is yours"), typed @mentions submit
  const d = parseDictation(text)
  if (d) {
    const submit = source === 'typed'
    const action = { type: 'send' as const, targets: d.targets, text: d.text, submit }
    const { ids, left, missing } = recipients(action)
    if (ids.length || left.length) {
      if (ids.length > 6) return plan([action], '', text, false)
      const r = await runAction(action)
      thread().add(r.ok ? 'system' : 'error', r.line)
      showReply(submit || !r.ok ? r.line : `Typed into ${namesOf(ids, 4)} · the Enter is yours${left.length ? `. ${leftOut(left)}` : ''}`)
      if (missing.length) app.toast(`No console matches ${missing.map((m) => '@' + m).join(', ')}`, 'warn')
      return
    }
    if (text.startsWith('@')) {
      reply(`No console matches ${d.targets.map((m) => '@' + m).join(', ')}.`)
      return
    }
  }

  // 6. local rules
  const local = parseLocal(text)
  if (local) return plan(source === 'voice' ? local.actions.map((a) => (a.type === 'send' ? { ...a, spoken: true } : a)) : local.actions, local.say, text, false)

  // 7. Helm reads the whole board and suggests the best route
  let helmFailed = false
  if (app.settings.helm !== false) {
    try {
      const asked = app.project.id
      const res = await askHelm(text)
      if (!res) return // cancelled with the stop button
      // an answer about the board it read, not whichever one is open now: its options name consoles
      // and playbooks there, and one of them may run on its own
      if (useApp.getState().project?.id !== asked) return
      showHelm(res, text, source)
      return
    } catch (e: any) {
      helmFailed = true
      thread().add('error', `Oracle couldn't plan that: ${e?.message ?? e}`)
    }
  }
  const board = looksLikeBoardCommand(text)
  if (helmFailed) app.toast(`Oracle couldn't plan that. ${board ? 'The planner is asked instead.' : 'It goes to the Lead when you confirm the card that opens.'}`, 'warn')

  // 8a. work for the team: anything that isn't about the board itself goes to the Lead
  if (!board) {
    try {
      const lead = await sendGoal(text)
      if (!lead) return // dismissed at the gate, or the folder was declined: nothing started
      const line = activeLead()?.id === lead.id ? `Sent to ${lead.name}.` : 'Started a Lead for this. It will plan, delegate and report back in your Inbox.'
      thread().add('system', line)
      showReply(line)
    } catch (e: any) {
      const msg = `Could not start the team: ${e?.message ?? e}`
      thread().add('error', msg)
      app.toast(msg, 'error')
    }
    return
  }

  // 8b. CLI planner for board commands the local rules didn't catch
  try {
    const asked = useApp.getState().project?.id
    const res = await askPlanner(text)
    if (!res) return
    // a plan is about the board it was asked on: another project opened meanwhile is not where it goes
    if (useApp.getState().project?.id !== asked) {
      thread().add('system', 'Another project was opened while that was being planned, so nothing was done.')
      return
    }
    await plan(res.actions, res.say, text, true)
  } catch (e: any) {
    const msg = `Planner failed: ${e?.message ?? e}`
    thread().add('error', msg)
    showReply(msg)
    app.toast(msg, 'error')
  }
}

