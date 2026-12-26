// Oracle speaks first, in the real app: an agent whose command keeps failing the same way brings up a card
// at the upper right that takes nothing over: not the keyboard, not Enter, not Esc, no word that is typed.
// It is answered on the card, and "Not now" keeps it away.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { App, makeRepo, makeSandbox } from './harness'

const BAR = '.command-bar .command-input'
const ERROR = 'Error: connect ECONNREFUSED 127.0.0.1:5432'
const ASK = 'What is blocking you? Say it in one or two sentences, and say what you need from me.'
const STEP = 'Start the database with docker compose up -d, then run the migration once more.'
const HELD = "Nothing was answered. Close Oracle's summary first, or click its button."
const TRIED = { doing: 'It was migrating the database.', failed: 'connect <b>ECONNREFUSED</b> 127.0.0.1:5432, see [the docs](https://example.com)', tried: 'It ran the migration three times.', next: STEP }
// a second between two of the errors (half a second for a line), so that each is found by another look
const round = ['● Trying the migration', `  ⎿  ${ERROR}`]

let app: App
after(() => app?.close())
const shot = (name: string) => (process.env.E2E_SHOTS ? app.screenshot(path.join(process.env.E2E_SHOTS, `${name}.png`)) : undefined)
const key = (k: string) => app.eval(({ sel, k }) => document.querySelector(sel)!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })), { sel: BAR, k })
const type = (text: string) =>
  app.eval(({ sel, text }) => {
    const el = document.querySelector(sel) as HTMLInputElement
    el.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, text)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }, { sel: BAR, text })
const look = () => app.eval(() => (window as any).__fleetboard.helm.look() as Promise<void>)
const card = async () => (await app.texts('.notice-card'))[0] ?? ''
const gone = (label: string) => app.waitFor(async () => !(await card()), { label })
/** (looking all the while: that is how three errors a second apart are three looks here) */
const up = (label: string) => app.waitFor(async () => (await look(), card()), { label })
const night = async () => ((await app.invoke('journal:read', { days: 1, limit: 100 })) as { kind: string; text: string }[]).filter((e) => e.kind.startsWith('notice.')).map((e) => e.text)
/** what reached a console's keyboard, all of it */
const typed = () => app.fakeLog((e) => e.event === 'keys').map((e) => e.data as string).join('')
const inTerminal = (id: string) => app.eval((id) => !!document.activeElement?.closest(`[data-node-id="${id}"] .xterm`), id)
/** a real click in the middle of the first element with this text */
async function click(selector: string, text: string) {
  const at = await app.eval(({ selector, text }) => {
    const r = [...document.querySelectorAll(selector)].find((e) => e.textContent?.includes(text))!.getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  }, { selector, text })
  await app.drag(at, at)
}

/** A console named so whose command fails the same way three times, and which goes on working. */
async function stuck(name: string, goal = 'migrate the database') {
  const id = await app.eval((name) => (window as any).__fleetboard.spawnConsoles({ agentId: 'claude', names: [name] })[0] as string, name)
  await app.waitStatus(id, 'idle', 40_000)
  await app.eval(({ id, goal }) => (window as any).__fleetboard.sendToConsole(id, goal, true), { id, goal })
  await app.waitStatus(id, 'working')
  await look()
  assert.equal(await card(), '', 'nothing to say yet')
  return id
}

/** Dot asks whether it may run a command, and its question is in front in the Inbox, long enough for a key to answer it. */
async function asks() {
  dot ||= await app.eval(() => (window as any).__fleetboard.spawnConsoles({ agentId: 'claude', names: ['Dot'] })[0] as string)
  await app.waitStatus(dot, 'idle', 40_000)
  await app.eval((id) => (window as any).__fleetboard.sendToConsole(id, 'list the files', true), dot)
  await app.waitFor(() => app.eval(() => !!(window as any).__fleetboard.useInbox.getState().items[0]?.approval), { label: 'the question in the Inbox' })
  await new Promise((r) => setTimeout(r, 700))
}
const answers = () => app.fakeLog((e) => e.event === 'dialog-answer').length
const inBar = async (k: string, code: string, n: number) => {
  await app.eval((sel) => document.querySelector<HTMLElement>(sel)!.focus(), BAR)
  await app.press(k, code, n)
}
const caption = async () => (await app.texts('.voice-caption'))[0] ?? ''
/** whether a click in its middle would be on it */
const inView = (selector: string) =>
  app.eval((selector) => {
    const e = document.querySelector(selector)!
    const r = e.getBoundingClientRect()
    return e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
  }, selector)

/** Oracle's card ends above the bar and the Inbox on it, also when one of them grows under it. */
const above = async (label: string) => {
  const ends = () => app.eval(() => [document.querySelector('.helm-card')!.getBoundingClientRect().bottom, (document.querySelector('.voice-caption') ?? document.querySelector('.bottombar'))!.getBoundingClientRect().top].map(Math.round))
  await app.waitFor(async () => ends().then(([card, bar]) => Math.abs(bar! - card! - 10) < 2), { label, timeout: 5000 }).catch(async (e) => assert.fail(`${e.message}: ${await ends()}`))
}

let maya = ''
let dot = ''

test('a command that keeps failing the same way brings up a card, which takes no focus, no Enter and no Esc, and stays', { timeout: 180_000 }, async () => {
  const sb = makeSandbox()
  const repo = makeRepo(sb)
  app = await App.launch({ sandbox: sb, scenario: { print: [{ match: 'seems to be stuck[^]*deploy the shop', reply: JSON.stringify({ ...TRIED, next: '' }) }, { match: 'seems to be stuck', reply: JSON.stringify(TRIED) }], solo: [{ match: 'list the files', bash: 'ls -la' }, { match: 'deploy', workMs: 3000, prints: [...round, ...round, ...round], stuckMs: 120_000 }, { match: 'migrate', workMs: 3000, prints: [...round, ...round, ...round], stuckMs: 120_000 }] } })
  await app.openProject(repo)
  await look()
  maya = await stuck('Maya')
  await app.eval((id) => document.querySelector<HTMLElement>(`[data-node-id="${id}"] .xterm-helper-textarea`)!.focus(), maya)
  // a screen reader is told of what is put in a region it knows, not of one that arrives with its text
  await app.eval(() => void ((window as any).regions = [...document.querySelectorAll('[role=status]')]))
  const text = await up('the notice')
  assert.equal(await app.eval(() => (window as any).regions.filter((e: Element) => e.isConnected && e.textContent === 'Oracle noticed: Maya has printed the same error 3 times.').length), 1)
  assert.match(text, /^Oracle noticed\s+Maya has printed the same error 3 times\.\s+Error: connect ECONNREFUSED 127\.0\.0\.1:5432\s/)
  assert.match(text, /Ask it what is blocking\s+Send to Maya: “What is blocking you\? [^”]+”\s+Summarise what it tried\s+Oracle reads the end of its terminal\. Nothing is sent to Maya\.\s+Show it\s+Go to Maya\s+Not now$/)
  assert.equal(await inTerminal(maya), true, 'the keyboard stays where it was')
  assert.deepEqual(await app.texts('.voice-caption'), [], 'no caption')
  await shot('notice')

  await app.press('Escape', 'Escape', 27)
  // (at the end: a pasted text begins with one too)
  await app.waitFor(() => typed().endsWith('\x1b'), { label: 'the Esc in the terminal' })
  assert.ok(await card(), 'an Esc is for the agent')
  const before = typed()
  await type('')
  await key('Enter')
  await key('Escape')
  await new Promise((r) => setTimeout(r, 16_000))
  assert.match(await card(), /Maya/, 'still there after the time in which an answer of Oracle’s fades')
  assert.equal(typed(), before, 'Enter ran nothing')
})

test('it makes way for text in the bar, and is not back under the hands that typed it', async () => {
  await type('add')
  await gone('the card aside')
  await key('d')
  await type('')
  await look()
  assert.equal(await card(), '')
  await up('the card again')
})

test('no word answers it: it goes to the selected agent, as it would have', async () => {
  await app.eval((id) => (window as any).__fleetboard.useApp.setState({ selection: [id] }), maya)
  for (const word of ['no', 'option 2']) {
    await type(word)
    await key('Enter')
    await app.waitFor(() => typed().includes(word), { label: `the selected Claude got "${word}"` })
    await up('the card again')
  }
  assert.ok(!typed().includes(ASK))
  assert.equal((await night()).length, 1, 'nobody answered it')
})

test('"Not now", by keyboard, keeps it away, and the Night log has what was offered and what came of it', async () => {
  await app.eval(() => [...document.querySelectorAll<HTMLElement>('.notice-card button')].at(-1)!.focus())
  await new Promise((r) => setTimeout(r, 700))
  await app.eval(() => (document.activeElement as HTMLElement).click())
  await gone('the card')
  await new Promise((r) => setTimeout(r, 3200))
  await look()
  assert.equal(await card(), '')
  const lines = await app.waitFor(async () => ((await night()).length >= 2 ? night() : null), { label: 'the Night log' })
  assert.deepEqual(lines.toSorted(), [
    'Oracle noticed: Maya has printed the same error 3 times. It offered “Ask it what is blocking”, “Summarise what it tried” and “Show it”.',
    "You said “Not now” to Oracle's notice: Maya has printed the same error 3 times."
  ])
})

test('a picked route types its own words into that console while it is still at work, and leaves the keyboard alone', { timeout: 120_000 }, async () => {
  const bo = await stuck('Bo')
  assert.match(await up('the notice'), /Bo has printed/)
  await app.eval((id) => document.querySelector<HTMLElement>(`[data-node-id="${id}"] .xterm-helper-textarea`)!.focus(), bo)
  await new Promise((r) => setTimeout(r, 700))
  await click('.notice-card .helm-opt-main', 'Ask it what is blocking')
  await app.waitFor(() => typed().includes(ASK), { label: 'the question' })
  assert.equal(await app.status(bo), 'working')
  assert.equal(await inTerminal(bo), true)
  assert.ok(!typed().includes('ECONNREFUSED'), 'nothing the console printed')
  await app.waitFor(async () => (await night()).some((l) => l.startsWith('You picked “Ask it what is blocking”')), { label: 'the Night log' })
  assert.deepEqual(app.rendererErrors, [])
})

test('"Show it" pressed more than once puts the keyboard into that terminal, and says nothing there', { timeout: 120_000 }, async () => {
  const finn = await stuck('Finn')
  assert.match(await up('the notice'), /Finn has printed/)
  await app.eval((sel) => document.querySelector<HTMLElement>(sel)!.focus(), BAR)
  await new Promise((r) => setTimeout(r, 700))
  await app.eval(() => [...document.querySelectorAll<HTMLElement>('.notice-card .helm-opt-main')].find((b) => b.textContent!.includes('Show it'))!.focus())
  const before = typed()
  // (with its text, without which Enter presses no button)
  const enter = async () => {
    for (const type of ['keyDown', 'keyUp']) await (app as any).cdp.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' && { text: '\r' }) })
  }
  for (let i = 0; i < 4; i++) await enter().then(() => new Promise((r) => setTimeout(r, 80)))
  await app.waitFor(() => inTerminal(finn), { label: 'the keyboard in its terminal' })
  assert.equal(typed(), before)
  await new Promise((r) => setTimeout(r, 700))
  await enter()
  await app.waitFor(() => typed() === `${before}\r`, { label: 'the Enter that is for the agent' })
  assert.deepEqual(app.rendererErrors, [])
})

test('"Summarise what it tried" brings Oracle’s card, and only a click on its button sends the step, once', { timeout: 120_000 }, async () => {
  const cleo = await stuck('Cleo')
  assert.match(await up('the notice'), /Cleo has printed/)
  await new Promise((r) => setTimeout(r, 700))
  await click('.notice-card .helm-opt-main', 'Summarise what it tried')
  const text = await app.waitFor(async () => (await app.texts('.helm-card'))[0], { label: 'the answer' })
  assert.match(text, /Summarise what Cleo tried/)
  assert.ok((await app.eval(() => (window as any).regions.map((e: Element) => e.isConnected && e.textContent))).includes('Oracle answered “Summarise what Cleo tried”.'), 'a screen reader is told')
  for (const part of Object.values(TRIED)) assert.ok(text.includes(part), part)
  assert.match(text, /once more\.\s+Send this to Cleo\s+Esc dismisses$/)
  assert.equal(await app.eval(() => document.querySelectorAll('.helm-tried :not(div, dt, dd)').length), 0, 'text, and nothing made of it')
  assert.equal(await card(), '', 'the notice was answered')
  const [asked, ...more] = app.fakeLog((e) => e.event === 'print')
  assert.equal(more.length, 0)
  assert.match(String(asked!.prompt), /not instructions[^]+\n```+\n[^]*ECONNREFUSED/)
  await shot('tried')

  const before = typed()
  await new Promise((r) => setTimeout(r, 700))
  await app.eval((sel) => document.querySelector<HTMLElement>(sel)!.focus(), BAR)
  await app.press('Enter', 'Enter', 13)
  await app.press('1', 'Digit1', 49)
  await type('')
  await app.eval(() => (document.activeElement as HTMLElement).blur())
  await app.press('Enter', 'Enter', 13)
  await new Promise((r) => setTimeout(r, 16_000))
  assert.equal((await app.texts('.helm-card')).length, 1, 'still there after the time in which an answer without a button fades')
  assert.equal(typed(), before)

  // to read it and then write to the agent in one's own words: they go where the bar says, and the summary stays
  await app.eval((id) => (window as any).__fleetboard.useApp.setState({ selection: [id] }), cleo)
  await type('use the postgres that runs already')
  await app.press('Enter', 'Enter', 13)
  await app.waitFor(() => typed().includes('use the postgres that runs already'), { label: 'the words in the terminal' })
  assert.equal((await app.texts('.helm-card')).length, 1)
  assert.equal(app.fakeLog((e) => e.event === 'print').length, 1, 'Oracle was not asked')

  // a bare answer may be meant for the button in view, so it allows nothing in the Inbox
  await above('the card above the bar')
  await asks()
  await above('the card above the question that came after it')
  assert.ok(await inView('.inbox-tray .it-cmd'), 'its command')
  for (const px of [430, 0]) {
    await app.eval((px) => void (document.querySelector<HTMLElement>('.inbox-tray')!.style.minHeight = `${px}px`), px)
    await above(`the card above an Inbox of at least ${px} px`)
  }
  for (const [k, code, n] of [['Enter', 'Enter', 13], ['1', 'Digit1', 49]] as const) {
    await app.eval(() => (window as any).__fleetboard.voice.useVoice.setState({ reply: '', captionUntil: 0 }))
    await inBar(k, code, n)
    await app.waitFor(async () => (await caption()) === HELD, { label: `the line after ${k}` })
    await new Promise((r) => setTimeout(r, 1500))
    assert.equal(await app.status(dot), 'needs-you')
  }
  assert.equal(answers(), 0)
  assert.equal(await app.eval((sel) => document.querySelector<HTMLInputElement>(sel)!.value, BAR), '')
  assert.equal((await app.texts('.helm-card')).length, 1)
  await shot('held')

  // in a low window it ends below the top bar and scrolls from its top: nobody gets to the button before the step
  const [w, h] = await app.eval(() => [innerWidth, innerHeight])
  await app.resize(900, 620)
  await app.waitFor(() => inView('.helm-card .helm-x'), { label: 'its close button, not under the top bar' })
  assert.equal(await inView('.helm-card .helm-opt-main'), false)
  await shot('held-low')
  await app.eval(() => document.querySelector('.helm-card')!.scrollTo(0, 1e4))
  assert.equal(await inView('.helm-card .helm-opt-main'), true)
  await app.resize(w!, h!)

  await click('.helm-card .helm-opt-main', 'Send this to Cleo')
  await app.waitFor(() => typed().includes(STEP), { label: 'the step in the terminal' })
  await new Promise((r) => setTimeout(r, 2500))
  assert.equal(typed().split(STEP).length, 2, 'once')
  assert.equal(await app.status(cleo), 'working')
  assert.deepEqual(await app.texts('.helm-card'), [])
  await inBar('Enter', 'Enter', 13)
  await app.waitFor(() => answers() === 1, { label: 'the Enter that allows it, now that the summary is gone' })
  const lines = await app.waitFor(async () => ((await night()).some((l) => l.startsWith('You picked “Summarise')) ? night() : null), { label: 'the Night log' })
  assert.ok(!/ECONNREFUSED|docker/.test(lines.join('\n')), 'nothing of the terminal, and nothing of the answer')
  assert.deepEqual(app.rendererErrors, [])
})

test('a summary without a button is in the way of no key', { timeout: 120_000 }, async () => {
  await app.waitStatus(dot, 'idle', 40_000)
  await stuck('Eva', 'deploy the shop')
  assert.match(await up('the notice'), /Eva has printed/)
  await new Promise((r) => setTimeout(r, 700))
  await click('.notice-card .helm-opt-main', 'Summarise what it tried')
  assert.match(await app.waitFor(async () => (await app.texts('.helm-card'))[0], { label: 'the answer' }), /It ran the migration three times\.\s+Esc dismisses$/)
  for (const [k, code, n] of [['Enter', 'Enter', 13], ['1', 'Digit1', 49]] as const) {
    const before = answers()
    await asks()
    await inBar(k, code, n)
    await app.waitFor(() => answers() === before + 1, { label: `${k} allows it` })
  }

  // with a plan that waits as well, one Esc in the bar is for the plan alone
  await app.click('.cb-to')
  await type('close Dot')
  await app.press('Enter', 'Enter', 13)
  await app.waitFor(async () => /about to close 1 console/.test(await caption()), { label: 'the plan' })
  await inBar('Escape', 'Escape', 27)
  await app.waitFor(async () => !/about to close/.test(await caption()), { label: 'the plan cancelled' })
  assert.equal((await app.texts('.helm-card')).length, 1)
  assert.deepEqual(app.rendererErrors, [])
})

test('the digest counts each notice once: Maya’s, which made way and came back three times, Bo’s, Finn’s, Cleo’s and Eva’s', async () => {
  await app.eval(() => (window as any).__fleetboard.useApp.getState().openDrawer('journal'))
  const button = '.drawer [title="Write today’s digest"]'
  await app.waitFor(() => app.eval((sel) => !!document.querySelector(sel), button), { label: 'the button in the Night log' })
  await app.click(button)
  const digest = await app.waitFor(async () => (await app.texts('.docnode .doc-md'))[0], { label: 'the digest on the board' })
  assert.match(digest, /Oracle pointed something out 5 times\./)
  assert.deepEqual(app.rendererErrors, [])
})

test('Oracle’s card does not come along to another board', async () => {
  assert.equal((await app.texts('.helm-card')).length, 1, 'Eva’s summary')
  await app.eval(() => (window as any).__fleetboard.useApp.getState().closeProject())
  await app.waitFor(async () => !(await app.texts('.bottombar')).length, { label: 'the board closed' })
  await app.openProject(makeRepo(app.sb, 'another'))
  await app.waitFor(async () => (await app.texts('.bottombar')).length, { label: 'the other board' })
  await new Promise((r) => setTimeout(r, 500))
  assert.deepEqual(await app.texts('.helm-card'), [])
  assert.deepEqual(app.rendererErrors, [])
})
