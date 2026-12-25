// Oracle speaks first, in the real app: an agent that prints the same error three times brings up a card
// that takes nothing over. It steps aside for what is typed, Enter does nothing to it, and "Not now" keeps
// it away.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { App, makeRepo, makeSandbox } from './harness'

const BAR = '.command-bar .command-input'
const ERROR = 'Error: connect ECONNREFUSED 127.0.0.1:5432'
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
const card = async () => (await app.texts('.helm-card'))[0] ?? ''
const gone = (label: string) => app.waitFor(async () => !(await card()), { label })
/** (asked for more than once, since one look can find the console between two outputs, or the app's own look under way) */
const back = (label: string) => app.waitFor(async () => (await look(), card()), { label })
const night = async () => ((await app.invoke('journal:read', { days: 1, limit: 100 })) as { kind: string; text: string }[]).filter((e) => e.kind.startsWith('notice.')).map((e) => e.text)
/** what reached a console's keyboard, all of it */
const typed = () => app.fakeLog((e) => e.event === 'keys').map((e) => e.data as string).join('')

/** A console named so that prints the same error three times and goes on working. */
async function stuck(name: string) {
  const id = await app.eval((name) => (window as any).__fleetboard.spawnConsoles({ agentId: 'claude', names: [name] })[0] as string, name)
  await app.waitStatus(id, 'idle', 40_000)
  await app.eval((id) => (window as any).__fleetboard.sendToConsole(id, 'migrate the database', true), id)
  await app.waitStatus(id, 'working')
  await look()
  assert.equal(await card(), '', 'nothing to say yet')
  await app.waitFor(async () => (await app.invoke('pty:tail', id, 4000)).split(ERROR).length === 4, { label: 'the error three times' })
}

test('the same error three times brings up a card, which takes neither the focus nor Enter, and stays', { timeout: 180_000 }, async () => {
  const sb = makeSandbox()
  const repo = makeRepo(sb)
  app = await App.launch({ sandbox: sb, scenario: { solo: [{ match: 'migrate', workMs: 3000, prints: [...round, ...round, ...round], stuckMs: 120_000 }] } })
  await app.openProject(repo)
  await look()
  await stuck('Maya')
  const text = await back('the notice')
  assert.match(text, /Oracle noticed/)
  assert.match(text, /Maya has printed the same error 3 times\. “Error: connect ECONNREFUSED 127\.0\.0\.1:5432”/)
  assert.match(text, /Ask it what is blocking\s+Send to Maya: “What is blocking you\? [^”]+”/)
  assert.match(text, /Show it\s+go to Maya/)
  assert.match(text, /Not now/)
  assert.doesNotMatch(text, /Enter|Edit/)
  assert.equal(await app.eval(() => !!document.activeElement?.closest('.helm-card')), false)
  assert.deepEqual(await app.texts('.voice-caption'), [], 'no caption')
  await shot('notice')

  const before = typed()
  await type('')
  await key('Enter')
  await new Promise((r) => setTimeout(r, 16_000))
  assert.match(await card(), /Maya/, 'still there after the time in which an answer of Oracle’s fades')
  assert.equal(typed(), before, 'Enter ran nothing')
})

test('it steps aside while there is text in the bar', async () => {
  await type('add')
  await gone('the card aside')
  await type('')
  await app.waitFor(card, { label: 'the card again' })
})

test('words that are not for it go where they would have gone, and it comes back', async () => {
  const id = await app.eval(() => (window as any).__fleetboard.allConsoles()[0].id as string)
  await app.eval((id) => (window as any).__fleetboard.useApp.setState({ selection: [id] }), id)
  await type('yes')
  await key('Enter')
  await gone('the card made way')
  await app.waitFor(() => typed().includes('yes'), { label: 'the selected Claude got it' })
  assert.ok(!typed().includes('What is blocking you?'))
  await back('the card again')
})

test('"Not now" keeps it away, and the Night log has what was offered and what came of it', async () => {
  await app.click('.helm-card .helm-link', 'Not now')
  await gone('the card')
  await look()
  assert.equal(await card(), '')
  const lines = await app.waitFor(async () => ((await night()).length >= 2 ? night() : null), { label: 'the Night log' })
  assert.deepEqual(lines.toSorted(), [
    'Oracle noticed: Maya has printed the same error 3 times. It offered “Ask it what is blocking” and “Show it”.',
    "You said “Not now” to Oracle's notice: Maya has printed the same error 3 times."
  ])
})

test('a picked route types its own words into that console, and an Esc is a "Not now"', { timeout: 120_000 }, async () => {
  await stuck('Bo')
  assert.match(await back('the notice'), /Bo has printed/)
  await app.click('.helm-card .helm-opt-main', 'Ask it what is blocking')
  await app.waitFor(() => typed().includes('What is blocking you? Say it in one or two sentences, and say what you need from me.'), { label: 'the question' })
  assert.ok(!typed().includes('ECONNREFUSED'), 'nothing the console printed')
  await app.waitFor(async () => (await night()).some((l) => l.startsWith('You picked “Ask it what is blocking”')), { label: 'the Night log' })

  await stuck('Cy')
  await back('the notice')
  await key('Escape')
  await gone('the card')
  await app.waitFor(async () => (await night()).filter((l) => l.startsWith('You said “Not now”')).length === 2, { label: 'the Night log' })
  assert.deepEqual(app.rendererErrors, [])
})
