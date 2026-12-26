import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { App, makeRepo, makeSandbox } from './harness'

let app: App
let repo: string
const LONG = 'npm run build -- --mode production --config ./config/build.production.json --out-dir ./dist/production/client'
/** more lines than its card shows at once */
const STEPS = Array.from({ length: 12 }, (_, i) => `npm run step-${i + 10}`).join('\n')

before(async () => {
  const sb = makeSandbox()
  repo = makeRepo(sb)
  app = await App.launch({
    sandbox: sb,
    scenario: { solo: [{ match: 'deploy', bash: 'rm -rf build', reply: 'deployed' }, { match: 'run the tests', bash: 'npm test', reply: 'tested' }, { match: 'slow', workMs: 3000, reply: 'slow done' }, { match: 'build it all', bash: LONG }, { match: 'one after the other', bash: STEPS }, { match: 'clean up', bash: 'ls -la', thenBash: ['rm -rf dist'] }, { match: 'tidy', bash: 'ls -la', thenBash: ['rm -rf dist'], hangMs: 6000 }] }
  })
  await app.openProject(repo)
})

after(async () => {
  if (process.env.E2E_SHOTS) await app?.screenshot(path.join(process.env.E2E_SHOTS, 'console-status.png'))
  assert.equal(await app?.close(), true, 'the app quits cleanly')
})

const spawnClaude = () => app.eval(() => (window as any).__fleetboard.spawnConsoles({ agentId: 'claude' })[0] as string)
// the hook that sets needs-you comes before the dialog is drawn, and until then there is nothing to answer
const dialogOf = (id: string) => app.waitFor(() => app.invoke('pty:prompt', id), { label: 'the dialog on screen' })
const send = (id: string, text: string) => app.eval(({ id, text }) => (window as any).__fleetboard.sendToConsole(id, text, true), { id, text })

test('a console goes starting → idle (SessionStart hook) → working → idle', async () => {
  const id = await spawnClaude()
  await app.waitStatus(id, 'idle')
  // the fake logs a hook once its command has exited, a moment after the server has it
  await app.waitFor(() => app.fakeLog((e) => e.event === 'hook' && e.hook === 'SessionStart').length > 0, { label: 'the hook ran through the hook server' })
  await send(id, 'a slow task')
  await app.waitStatus(id, 'working')
  await app.waitStatus(id, 'idle', 15_000)
  assert.ok(app.fakeLog((e) => e.event === 'prompt' && e.prompt === 'a slow task').length === 1, 'typed once, submitted once')
})

test('a permission dialog: needs-you, an Inbox card with the right buttons, answered from the Inbox', async () => {
  const id = await spawnClaude()
  await app.waitStatus(id, 'idle')
  await send(id, 'please deploy')
  await app.waitStatus(id, 'needs-you')

  const card = await app.waitFor(async () => (await app.texts('.it-card[data-kind="approval"]')).find((t) => t.includes('Do you want to proceed?')), { label: 'Inbox card' })
  assert.match(card, /rm -rf build/)
  assert.match(card, /This console is not in a team\./, 'and why it needs you')
  const buttons = await app.texts('.it-card[data-kind="approval"] .it-actions button')
  assert.deepEqual(buttons, ['Allow once', 'Always allow this command', 'Deny'])

  await app.click('.it-card[data-kind="approval"] .it-actions button', 'Deny')
  await app.waitFor(() => app.fakeLog((e) => e.event === 'dialog-answer').length > 0, { label: 'dialog answered' })
  assert.equal(app.fakeLog((e) => e.event === 'dialog-answer').at(-1).choice, 2, 'the Deny option was chosen with the arrow keys')
  await app.waitStatus(id, 'idle')
  assert.equal((await app.texts('.it-card[data-kind="approval"]')).length, 0, 'the card is gone')
})

test('one question right behind the other: what was pressed for the first does not answer the second, which is in its place', async () => {
  const answers = () => app.fakeLog((e) => e.event === 'dialog-answer').length
  for (const how of ['Enter', 'click']) {
    const id = await spawnClaude()
    await app.waitStatus(id, 'idle')
    const before = answers()
    await send(id, 'clean up')
    const asks = (command: string) => app.waitFor(() => app.eval((command) => { const [i] = (window as any).__fleetboard.useInbox.getState().items; return i?.approval?.command === command }, command), { label: `the card for ${command}` })
    await asks('ls -la')
    await new Promise((r) => setTimeout(r, 700))
    // pressed as soon as the second is drawn
    await app.eval((how) => {
      const press = () => {
        const [button] = document.querySelectorAll<HTMLElement>('.it-card .it-actions button')
        if (how === 'click') button!.click()
        else document.querySelector('.command-bar .command-input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      }
      const seen = new MutationObserver(() => {
        if (!document.querySelector('.it-cmd')?.textContent?.includes('rm -rf dist')) return
        seen.disconnect()
        ;(window as any).pressed = true
        press()
      })
      seen.observe(document.body, { subtree: true, childList: true, characterData: true })
      Object.assign(window, { press, pressed: false })
    }, how)
    // the first is answered in the console itself, so the card stays and only what is on it changes
    await app.eval((id) => (window as any).fb.send('pty:write', id, '\r'), id)
    await app.waitFor(() => app.eval(() => (window as any).pressed as boolean), { label: 'the second question' })
    await new Promise((r) => setTimeout(r, 800))
    assert.deepEqual([answers(), await app.status(id)], [before + 1, 'needs-you'], `${how}: only the first was answered`)
    await app.eval(() => (window as any).press())
    await app.waitFor(() => answers() === before + 2, { label: `${how} answers it now` })
    await app.waitStatus(id, 'idle')
  }
  assert.deepEqual(app.rendererErrors, [])
})

test('wherever the first question is answered, the one right behind it comes up in the Inbox, and the first does not come back', async () => {
  const id = await spawnClaude()
  await app.waitStatus(id, 'idle')
  const { url } = await app.invoke('remote:enable', 'local')
  const phone = async (path: string, body?: object) =>
    (await fetch(new URL(path, url), { headers: { Authorization: `Bearer ${new URL(url).hash.slice(1)}`, 'Content-Type': 'application/json' }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) })).json()
  const asks = (command: string) => app.waitFor(() => app.eval((command) => (window as any).__fleetboard.useInbox.getState().items[0]?.approval?.command === command, command), { label: `the card for ${command}`, timeout: 6000 })
  const HOW: Record<string, () => Promise<unknown>> = {
    Enter: () => app.eval(() => void document.querySelector('.command-bar .command-input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))),
    click: () => app.click('.it-card .it-actions button', 'Allow once'),
    'its own terminal': () => app.eval((id) => (window as any).fb.send('pty:write', id, '\r'), id),
    phone: async () => {
      const { approvals } = await phone('/api/state')
      assert.deepEqual(await phone('/api/answer', { consoleId: id, answer: approvals[0].options[0].answer }), { ok: true })
      assert.deepEqual((await phone('/api/state')).approvals.map((a: any) => a.detail).filter((d: string) => /ls -la/.test(d)), [], 'the phone does not show it again either')
    }
  }
  for (const [how, answer] of Object.entries(HOW)) {
    await app.eval((id) => {
      const w = window as any
      const now = () => w.__fleetboard.useInbox.getState().items.find((i: any) => i.consoleId === id)
      const log: string[] = (w.cards = [])
      w.stop?.()
      w.stop = w.__fleetboard.useInbox.subscribe(() => {
        const is = now() ? (now().approval?.command ?? 'not read yet') : 'none'
        if (is !== (log.at(-1) ?? 'none')) log.push(is)
      })
    }, id)
    await send(id, 'clean up')
    await asks('ls -la')
    await new Promise((r) => setTimeout(r, 700))
    await answer()
    await asks('rm -rf dist')
    assert.equal(await app.status(id), 'needs-you', how)
    await app.click('.it-card .it-actions button', 'Allow once')
    await app.waitStatus(id, 'idle')
    const cards = (await app.eval(() => (window as any).cards as string[])).filter((c) => c !== 'not read yet' && c !== 'none')
    assert.deepEqual(cards, ['ls -la', 'rm -rf dist'], how)
  }
  await app.invoke('remote:disable')
  assert.deepEqual(app.rendererErrors, [])
})

// ---------------------------------------------------------------- with a real mouse and real keys

const input = (kind: 'Mouse' | 'Key', params: object) => (app as any).cdp.send(`Input.dispatch${kind}Event`, params)
type Point = { x: number; y: number }
const down = (at: Point, clickCount = 1) => input('Mouse', { type: 'mousePressed', ...at, button: 'left', buttons: 1, clickCount })
const up = (at: Point, clickCount = 1) => input('Mouse', { type: 'mouseReleased', ...at, button: 'left', buttons: 0, clickCount })
const box = (selector: string, text = '') =>
  app.eval(({ selector, text }) => {
    const r = [...document.querySelectorAll(selector)].find((e) => e.textContent?.includes(text))!.getBoundingClientRect()
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 }
  }, { selector, text })
const key = (type: string, key: string, code: number, more = {}) => input('Key', { type, key, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode: code, ...(type === 'keyDown' && code !== 27 ? { text: key === ' ' ? ' ' : '\r' } : {}), ...more })
const hold = async (name: string, code: number) => {
  await key('keyDown', name, code)
  for (let i = 0; i < 20; i++) await key('keyDown', name, code, { autoRepeat: true }).then(() => wait(50))
  await key('keyUp', name, code)
}
/** 130 ms apart, as a person does */
const twice = async (name: string, code: number) => {
  for (let i = 0; i < 2; i++) await key('keyDown', name, code).then(() => key('keyUp', name, code)).then(() => wait(130))
}
const BAR = '.command-bar .command-input'
/** With the focus there a question in a window of its own comes up, long enough for an answer. */
const askOver = async (focus: string) => {
  await app.eval((focus) => {
    document.querySelector<HTMLElement>(focus)!.focus()
    void (window as any).__fleetboard.useApp.getState().confirm({ title: 'Discard it?', body: 'It cannot be undone.', confirm: 'Discard' })
  }, focus)
  await app.waitFor(async () => (await app.texts('.modal.confirm')).length, { label: 'the question' })
  await wait(700)
}
const once = (name: string, code: number, more = {}) => key('keyDown', name, code, more).then(() => key('keyUp', name, code, more))
const type = async (text: string) => { for (const c of text) await once(c, c === ' ' ? 32 : c.toUpperCase().charCodeAt(0), { code: '', text: c }).then(() => wait(40)) }
const said = (text: string) => app.waitFor(() => app.fakeLog((e) => e.event === 'prompt' && e.prompt === text).length, { label: `"${text}" with the agent`, timeout: 5000 })
const nameOf = (id: string) => app.eval((id) => (window as any).__fleetboard.allConsoles().find((c: any) => c.id === id).data.name as string, id)
/** In the quick switcher, as a person does. */
const pick = async (name: string) => {
  await app.press('K', 'KeyK', 75, 10)
  await app.waitFor(() => app.eval(() => document.activeElement === document.querySelector('[aria-label^="Go to a console"]')), { label: 'the switcher', every: 20 })
  await (app as any).cdp.send('Input.insertText', { text: name })
  await app.waitFor(async () => (await app.texts('#switcher-list [aria-selected=true]'))[0]?.startsWith(name), { label: name, every: 20 })
  await once('Enter', 13)
}
const terminalOf = (id: string) => `[data-node-id="${id}"] .xterm-helper-textarea`
/** The console whose terminal has the keys. */
const keysIn = () => app.eval(() => document.activeElement?.closest('.console-body')?.closest<HTMLElement>('[data-node-id]')?.dataset.nodeId)
const ALLOW = '.it-card .it-actions button'
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const given = () => app.fakeLog((e) => e.event === 'dialog-answer').length
const front = (command: string) => app.waitFor(() => app.eval((command) => (window as any).__fleetboard.useInbox.getState().items[0]?.approval?.command === command && document.querySelector('.it-card')?.textContent?.includes(command), command), { label: `the card for ${command}` })
/** A console with one question right behind the other: the first is up, and long enough for an answer. */
async function twoQuestions(prompt = 'clean up') {
  const id = await spawnClaude()
  await app.waitStatus(id, 'idle')
  await send(id, prompt)
  await front('ls -la')
  await wait(800)
  return id
}
/** Both are answered and the console is closed: on Windows a quit ends one after the other. */
async function answerBoth(id: string) {
  await app.waitFor(async () => (await app.status(id)) === 'idle' || app.click(ALLOW, 'Allow once').then(() => false, () => false), { label: 'both answered' })
  await app.invoke('pty:kill', id)
}

test('a double click on a card that is folded away opens it, and allows nothing', async () => {
  const id = await twoQuestions()
  const allow = await box(ALLOW, 'Allow once')
  await app.click('.it-top button[title="Fold the card away"]')
  await wait(800)
  const line = await box('.it-card.folded .it-head')
  // where the button will be, on the line
  const at = { x: allow.x, y: (Math.max(allow.top, line.top) + Math.min(allow.bottom, line.bottom)) / 2 }
  assert.ok(at.y > allow.top && at.y < allow.bottom && at.y > line.top && at.y < line.bottom, 'the second click is on the button')
  const before = given()
  await down(at)
  await up(at)
  await wait(120)
  await down(at, 2)
  await up(at, 2)
  await wait(900)
  assert.equal(await app.eval(() => !!document.querySelector('.it-card.folded')), false, 'it is open')
  assert.deepEqual([given() - before, await app.status(id)], [0, 'needs-you'])
  await answerBoth(id)
})

test('a button that went down for one question, and an Enter that is held, do not answer the next', async () => {
  const enter = (type: string, more = {}) => input('Key', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', ...more })
  // Enter is held where the focus is; the mouse is held on the button while the first is answered in the console itself
  for (const focus of ['.command-bar .command-input', ALLOW, null]) {
    const id = await twoQuestions()
    const before = given()
    const at = await box(ALLOW, 'Allow once')
    if (focus) {
      await app.eval((s) => document.querySelector<HTMLElement>(s)!.focus(), focus)
      await enter('keyDown')
    } else {
      await down(at)
      await app.eval((id) => (window as any).fb.send('pty:write', id, '\r'), id)
    }
    await front('rm -rf dist')
    for (let i = 0; i < 25; i++) {
      if (focus) await enter('keyDown', { autoRepeat: true })
      await wait(60)
    }
    await (focus ? enter('keyUp') : up(at))
    await wait(300)
    assert.deepEqual([given() - before, await app.status(id)], [1, 'needs-you'], focus ?? 'the mouse')
    await answerBoth(id)
  }
})

test('a console that hangs after an answer: its question comes back, and nothing more is typed into it until it goes on', async () => {
  const id = await twoQuestions('tidy up')
  const before = given()
  const keys = () => app.fakeLog((e) => e.event === 'keys' && e.data.includes('\r')).length
  const enter = () => app.eval(() => void document.querySelector('.command-bar .command-input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
  const pressed = keys()
  await enter()
  await app.waitFor(async () => (await app.status(id)) === 'working', { label: 'answered' })
  await app.waitFor(async () => (await app.status(id)) === 'needs-you', { label: 'the question is back' })
  await front('ls -la')
  await wait(700)
  await enter()
  const says = await app.waitFor(async () => (await app.texts('.toast')).find((t) => /has not reacted/.test(t)), { label: 'why it was not sent' })
  assert.match(says, /has not reacted to the last answer yet, so nothing was sent\. If it stays like that, open its console and answer there\./)
  // the Windows console draws its screen anew for a new size, also while the CLI hangs. Asked of main: the card can lose its
  // command at 90 columns, and as a new question it takes no key at first
  await app.eval((id) => (window as any).fb.send('pty:resize', id, 90, 40), id)
  await wait(700)
  assert.deepEqual(await app.invoke('pty:answer', id, { option: 'Yes' }), { ok: false, reason: 'silent' })
  // it goes on, and nothing that was pressed meanwhile is there for the next question
  await front('rm -rf dist')
  await wait(500)
  assert.deepEqual([given() - before, keys() - pressed, await app.status(id)], [1, 1, 'needs-you'])
  await answerBoth(id)
})

/** Push-to-talk on that key: how often it has listened. Nothing listens and nothing is loaded here. */
async function pushToTalk(key: 'Space' | 'AltSpace') {
  await app.eval((key) => {
    const w = window as any
    w.__fleetboard.useApp.setState((s: any) => ({ settings: { ...s.settings, pushToTalkKey: key } }))
    w.listened = 0
    navigator.mediaDevices.getUserMedia = () => (w.listened++, Promise.reject(new Error('not here')))
    w.Worker = class { postMessage() {} terminate() {} }
  }, key)
  return () => app.eval(() => (window as any).listened as number)
}

test('Space presses the button that the keyboard is on, for the question that was there when it went down; on one that was clicked it is push-to-talk as before', async () => {
  const listened = await pushToTalk('Space')
  const space = (type: string, more = {}) => input('Key', { type, key: ' ', code: 'Space', windowsVirtualKeyCode: 32, ...(type === 'keyDown' ? { text: ' ' } : {}), ...more })
  let id = await twoQuestions()
  let before = given()
  await app.press('Shift', 'ShiftLeft', 16)
  await app.eval((s) => document.querySelector<HTMLElement>(s)!.focus(), ALLOW)
  await space('keyDown')
  await wait(100)
  await space('keyUp')
  await front('rm -rf dist')
  assert.deepEqual([given() - before, await listened()], [1, 0])
  await answerBoth(id)

  // held while the next question comes
  id = await twoQuestions()
  before = given()
  await app.eval((s) => document.querySelector<HTMLElement>(s)!.focus(), ALLOW)
  await space('keyDown')
  await app.eval((id) => (window as any).fb.send('pty:write', id, '\r'), id)
  await front('rm -rf dist')
  for (let i = 0; i < 15; i++) await space('keyDown', { autoRepeat: true }).then(() => wait(60))
  await space('keyUp')
  await wait(300)
  assert.deepEqual([given() - before, await app.status(id), await listened()], [1, 'needs-you', 0])
  await answerBoth(id)

  // a click too early leaves the focus on the button, and nobody means that button by Space
  id = await twoQuestions()
  before = given()
  const at = await box(ALLOW, 'Allow once')
  await app.eval((id) => (window as any).fb.send('pty:write', id, '\r'), id)
  await front('rm -rf dist')
  await down(at)
  await up(at)
  await wait(800)
  assert.equal(await app.eval((s) => document.activeElement === document.querySelector(s), ALLOW), true)
  await space('keyDown')
  await wait(50)
  await space('keyUp')
  await wait(300)
  assert.deepEqual([given() - before, await app.status(id), await listened()], [1, 'needs-you', 1])
  await answerBoth(id)
  await app.eval(() => (window as any).__fleetboard.useApp.setState((s: any) => ({ settings: { ...s.settings, pushToTalkKey: 'AltSpace' } })))
})

test('for a moment the buttons of a new question look as if they take nothing yet: they stay where they are, and keep the focus', async () => {
  const id = await twoQuestions()
  await app.eval((s) => document.querySelector<HTMLElement>(s)!.focus(), ALLOW)
  const look = () => app.eval((s) => {
    const all = [...document.querySelectorAll<HTMLElement>(s)]
    return { off: all.map((b) => b.getAttribute('aria-disabled')), opacity: Number(getComputedStyle(all[0]!).opacity), at: all.map((b) => { const r = b.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round).join() }), focus: document.activeElement === all[0] }
  }, ALLOW)
  const ready = await look()
  assert.deepEqual([ready.off, ready.opacity, ready.focus], [['false', 'false', 'false'], 1, true])
  await app.eval((id) => (window as any).fb.send('pty:write', id, '\r'), id)
  await front('rm -rf dist')
  await wait(200)
  const fresh = await look()
  if (process.env.E2E_SHOTS) await app.screenshot(path.join(process.env.E2E_SHOTS, 'not-ready.png'))
  assert.deepEqual([fresh.off, fresh.opacity < 0.7, fresh.focus], [['true', 'true', 'true'], true, true])
  await wait(700)
  const after = await look()
  if (process.env.E2E_SHOTS) await app.screenshot(path.join(process.env.E2E_SHOTS, 'ready.png'))
  assert.deepEqual([after.off, after.opacity, after.focus, after.at], [ready.off, 1, true, fresh.at])
  await answerBoth(id)
  assert.deepEqual(app.rendererErrors, [])
})

test('messages cover nothing of a question in a window of its own, however small the window is', async () => {
  await app.eval(() => {
    const { useApp } = (window as any).__fleetboard
    void useApp.getState().confirm({ title: 'Send this to devserver?', body: 'It runs what it is sent. ' + 'npm run migrate -- --all && '.repeat(60), confirm: 'Send' })
    for (const text of ['Nothing was answered. Click a button in the open question first.', 'Rowan is asking you something, so nothing was typed. Answer that first. '.repeat(3), 'Copied']) useApp.getState().toast(text, 'warn')
  })
  for (const [width, height] of [[900, 620], [1280, 720], [2560, 1440]] as const) {
    await app.resize(width, height)
    await wait(300)
    const dialog = await box('.modal.confirm')
    const toasts = await app.eval(() => [...document.querySelectorAll('.toast')].map((e) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, bottom: r.bottom } }))
    if (process.env.E2E_SHOTS) await app.screenshot(path.join(process.env.E2E_SHOTS, `toasts-${width}.png`))
    assert.equal(toasts.length, 3)
    for (const t of toasts) assert.ok(t.right < dialog.left && t.left > 0 && t.bottom < height && t.right - t.left > 60, `${width}: ${JSON.stringify([t, dialog])}`)
  }
  await app.eval(() => (window as any).__fleetboard.useApp.getState().confirms[0].resolve(false))
  await app.resize(1280, 800)
})

test('a word answers no question that a panel covers, nor one that a drawer reaches over where a console fills the screen', async () => {
  const id = await twoQuestions()
  const before = given()
  const open = (panel: string, drawer = '', full = false) =>
    app.eval(({ id, panel, drawer, full }) => (window as any).__fleetboard.useApp.setState({ panel: panel ? { name: panel } : null, drawer: drawer ? { name: drawer } : null, focusedNode: full ? id : null }), { id, panel, drawer, full })
  const say = (text: string) => app.eval((text) => void (window as any).__fleetboard.voice.say(text), text)
  const NOT = 'Nothing was answered. Close the open panel first.'
  for (const where of [['settings'], ['help'], ['', 'accounts', true]] as [string, string?, boolean?][]) {
    if (where[1]) await app.resize(900, 600)
    await open(...where)
    await app.waitFor(() => app.eval(() => {
      const card = [...document.querySelectorAll('.inbox-tray')].at(-1)!
      const r = card.getBoundingClientRect()
      return !card.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
    }), { label: `the card behind ${where[0] || where[1]}` })
    await wait(1000)
    await app.eval(() => (window as any).__fleetboard.useApp.setState({ toasts: [] }))
    for (const word of ['yes', 'allow once', 'option one']) await say(word)
    await app.waitFor(async () => (await app.texts('.toast')).includes(NOT), { label: `why nothing was answered behind ${where[0] || where[1]}` })
    await wait(300)
    assert.deepEqual([given() - before, await app.status(id)], [0, 'needs-you'], String(where))
  }
  await app.resize(1280, 800)
  // the panel gone, what was hidden takes its moment; and a drawer beside it is in nobody's way
  await open('', 'chat')
  await front('ls -la')
  await wait(800)
  await say('yes')
  await front('rm -rf dist')
  assert.equal(given() - before, 1)
  await open('')
  await answerBoth(id)
})

test('two questions in windows of their own, one behind the other: one press, doubled or held, answers the first only', async () => {
  const ask = () => app.eval(() => {
    const w = window as any
    w.said = []
    document.querySelector<HTMLElement>('.command-bar .command-input')!.focus()
    for (const n of [1, 2]) void w.__fleetboard.useApp.getState().confirm({ title: `Question ${n}`, body: 'It cannot be undone.', confirm: 'Go on' }).then((ok: boolean) => w.said.push([n, ok]))
  })
  const said = () => app.eval(() => (window as any).said as [number, boolean][])
  const YES = '.modal.confirm .modal-foot button:last-child'
  const focusYes = () => app.eval((s) => document.querySelector<HTMLElement>(s)!.focus(), YES)
  const presses: Record<string, [() => Promise<unknown>, boolean]> = {
    'a double click': [async () => { const at = await box(YES); await down(at); await up(at); await wait(120); await down(at, 2); await up(at, 2) }, true],
    'a double click whose second half is held': [async () => { const at = await box(YES); await down(at); await up(at); await wait(120); await down(at, 2); await wait(800); await up(at, 2) }, true],
    'Enter held': [async () => { await focusYes(); await hold('Enter', 13) }, true],
    'Enter twice': [async () => { await focusYes(); for (let i = 0; i < 2; i++) { await key('keyDown', 'Enter', 13); await key('keyUp', 'Enter', 13); await wait(120) } }, true],
    'Space, and then held': [async () => { await focusYes(); await key('keyDown', ' ', 32); await key('keyUp', ' ', 32); await wait(120); await hold(' ', 32) }, true],
    'Escape held': [() => hold('Escape', 27), false]
  }
  for (const [how, [press, ok]] of Object.entries(presses)) {
    await ask()
    await app.waitFor(async () => (await app.texts('.modal.confirm .modal-title'))[0] === 'Question 1', { label: 'the first' })
    await wait(700)
    await press()
    await wait(300)
    assert.deepEqual([await said(), await app.texts('.modal.confirm .modal-title'), await app.eval(() => document.activeElement?.textContent?.trim())], [[[1, ok]], ['Question 2'], how.includes('click') ? 'Go on' : 'Cancel'], how)
    // and that one is there to be answered in its turn
    await wait(700)
    const at = await box(YES)
    await down(at)
    await up(at)
    await app.waitFor(async () => (await said()).length === 2, { label: `the second after ${how}` })
    assert.deepEqual([(await said())[1], await app.eval(() => document.activeElement?.className)], [[2, true], 'command-input'], 'the focus is back where it was')
    await wait(700)
  }
})

test('a key that is pressed twice or held on a question in a window of its own goes nowhere after that: not to the card behind it, and not into a terminal', async () => {
  const id = await twoQuestions()
  const before = given()
  const keys = () => app.fakeLog((e) => e.event === 'keys').length
  const typed = keys()
  const TERMINAL = `[data-node-id="${id}"] .xterm-helper-textarea`
  for (const focus of [BAR, TERMINAL])
    for (const [how, press] of Object.entries({
      'Enter twice': () => twice('Enter', 13), 'Enter held': () => hold('Enter', 13), 'Space twice': () => twice(' ', 32), 'Space held': () => hold(' ', 32), 'Escape twice': () => twice('Escape', 27), 'Escape held': () => hold('Escape', 27)
    })) {
      await askOver(focus)
      await press()
      await wait(400)
      assert.deepEqual(
        [given() - before, keys() - typed, await app.status(id), (await app.texts('.modal.confirm')).length, await app.eval((s) => document.activeElement === document.querySelector(s), focus), await app.eval((s) => document.querySelector<HTMLInputElement>(s)!.value, BAR)],
        [0, 0, 'needs-you', 0, true, ''], `${how}, ${focus}`)
    }
  // letters go through, and after its moment Enter does as well
  await askOver(BAR)
  await key('keyDown', 'Enter', 13)
  await key('keyUp', 'Enter', 13)
  await input('Key', { type: 'keyDown', key: 'x', code: 'KeyX', windowsVirtualKeyCode: 88, text: 'x' })
  assert.equal(await app.eval((s) => document.querySelector<HTMLInputElement>(s)!.value, BAR), 'x')
  await wait(700)
  await app.press('Backspace', 'Backspace', 8)
  await twice('Enter', 13)
  await front('rm -rf dist')
  assert.equal(given() - before, 1)
  // beside it, the second half of a double click does not close the panel that it lay over
  await app.eval(() => (window as any).__fleetboard.useApp.getState().openPanel('help'))
  await askOver(BAR)
  for (const n of [1, 2]) await down({ x: 6, y: 300 }, n).then(() => up({ x: 6, y: 300 }, n)).then(() => wait(120))
  assert.deepEqual([(await app.texts('.modal.confirm')).length, await app.eval(() => (window as any).__fleetboard.useApp.getState().panel?.name)], [0, 'help'])
  await app.eval(() => (window as any).__fleetboard.useApp.getState().closePanel())
  await wait(700)
  await answerBoth(id)
})

test('a key that is pressed twice or held in a panel says nothing to the terminal that has the keys behind it; one a moment later, or after a click into it, does', async () => {
  const id = await twoQuestions()
  const before = given()
  const keys = () => app.fakeLog((e) => e.event === 'keys').length
  const typed = keys()
  const TERMINAL = `[data-node-id="${id}"] .xterm-helper-textarea`
  const has = (s: string) => app.waitFor(() => app.eval((s) => document.activeElement === document.querySelector(s), s), { label: `the keys in ${s}` })
  const switcher = async () => {
    await app.eval((s) => document.querySelector<HTMLElement>(s)!.focus(), BAR)
    await app.press('K', 'KeyK', 75, 10)
    await has('[aria-label^="Go to a console"]')
    assert.match((await app.texts('#switcher-list [aria-selected=true]'))[0]!, /needs you/i, 'who needs you is first')
  }
  const help = async () => {
    await app.eval((s) => (document.querySelector<HTMLElement>(s)!.focus(), (window as any).__fleetboard.useApp.getState().openPanel('help')), TERMINAL)
    await has('.modal .modal-head button')
  }
  for (const [where, open] of Object.entries({ switcher, help }))
    for (const [how, press] of Object.entries({ 'Enter twice': () => twice('Enter', 13), 'Enter held': () => hold('Enter', 13), ...(where === 'help' && { 'Space twice': () => twice(' ', 32) }) })) {
      await open()
      await wait(700)
      await press()
      await wait(400)
      await has(TERMINAL)
      assert.deepEqual([given() - before, keys() - typed, await app.status(id), (await app.texts('.modal')).length], [0, 0, 'needs-you', 0], `${how}, ${where}`)
    }
  const once = () => key('keyDown', 'Enter', 13).then(() => key('keyUp', 'Enter', 13))
  await switcher()
  await wait(700)
  await once()
  await has(TERMINAL)
  // (Shift on its own is no other key)
  for (const type of ['keyDown', 'keyUp']) await key(type, 'Shift', 16, { text: undefined })
  await once()
  await wait(700)
  assert.deepEqual([given() - before, await app.status(id)], [0, 'needs-you'], 'Enter, Shift, Enter')
  await once()
  await front('rm -rf dist')
  assert.equal(given() - before, 1)
  await wait(700)
  await switcher()
  await once()
  await has(TERMINAL)
  const { left, top } = await box(`[data-node-id="${id}"] .xterm-screen`)
  await down({ x: left + 30, y: top + 30 })
  await up({ x: left + 30, y: top + 30 })
  await once()
  await app.waitFor(() => given() - before === 2, { label: 'the answer after a click' })
  await app.waitStatus(id, 'idle')
  await app.invoke('pty:kill', id)
})

test('another key than the one that closed a panel, or went to a console, is meant, and goes through at once', async () => {
  const id = await spawnClaude()
  await app.waitStatus(id, 'idle')
  const typed = () => app.fakeLog((e) => e.event === 'keys').map((e) => e.data as string).join('')
  const inTerminal = () => app.waitFor(() => app.eval(() => !!document.activeElement?.closest('.xterm')), { label: 'the keys in the terminal', every: 20 })
  const panel = () => app.eval(() => (window as any).__fleetboard.useApp.getState().panel?.name as string | undefined)
  // a panel is closed, and what is in the bar is sent
  for (const how of ['Escape', 'a click']) {
    await app.eval(({ s, id }) => (document.querySelector<HTMLElement>(s)!.focus(), (window as any).__fleetboard.useApp.setState({ selection: [id] })), { s: BAR, id })
    await (app as any).cdp.send('Input.insertText', { text: `after ${how}` })
    await app.eval(() => (window as any).__fleetboard.useApp.getState().openPanel('help'))
    await app.waitFor(async () => (await app.texts('.modal')).length, { label: 'the panel' })
    if (how === 'Escape') await once('Escape', 27)
    else { const at = await box('.modal .modal-head button'); await down(at); await up(at) }
    await app.waitFor(async () => !(await panel()), { label: 'it closed', every: 20 })
    await once('Enter', 13)
    await said(`after ${how}`)
    await app.waitStatus(id, 'idle')
  }
  // the switcher goes to a console, and Escape is for its agent; or it is opened again
  const name = await nameOf(id)
  // (from where it is off screen, and nothing in it can have the keys)
  await app.eval(() => (window as any).__fleetboard.useApp.getState().zoomToRect({ x: 40000, y: 40000, w: 500, h: 400 }, 40, 1))
  await app.waitFor(() => app.eval((id) => !document.querySelector(`[data-node-id="${id}"] .xterm-helper-textarea`)!.checkVisibility(), id), { label: 'the tile off screen' })
  await pick(name)
  await inTerminal()
  const before = typed()
  await once('Escape', 27)
  await app.waitFor(() => typed() === `${before}\x1b`, { label: 'the Escape in the terminal', timeout: 5000 })
  await wait(700)
  await pick(name)
  await pick(name)
  await app.waitFor(async () => !(await panel()), { label: 'the second Enter in the switcher', timeout: 5000 })
  // a new console, and its first words
  await wait(700)
  await app.eval((s) => document.querySelector<HTMLElement>(s)!.focus(), BAR)
  await type('/new')
  await once('Enter', 13)
  await inTerminal()
  await type('fix it')
  await once('Enter', 13)
  await said('fix it')
  for (const c of await app.eval(() => (window as any).__fleetboard.useApp.getState().selection as string[])) if (c !== id) await app.invoke('pty:kill', c)
  await app.invoke('pty:kill', id)
})

/** One agent that asks something, and another one beside it, in a group. */
async function askingBeside() {
  const [asks, other] = await app.eval(() => {
    const { spawnConsoles } = (window as any).__fleetboard
    return [...spawnConsoles({ agentId: 'claude' }), ...spawnConsoles({ agentId: 'claude', group: { name: 'Beside', role: 'General' } })] as string[]
  }) as [string, string]
  await Promise.all([asks, other].map((id) => app.waitStatus(id, 'idle')))
  await send(asks, 'please deploy')
  await app.waitStatus(asks, 'needs-you')
  await dialogOf(asks)
  /** Beside it again, and the keys are with the one that asks. */
  const back = async ({ folded = false, full = false }) => {
    await app.eval(({ asks, other, folded, full }) => {
      const { useApp, activeWs } = (window as any).__fleetboard
      const s = useApp.getState()
      s.exitFocus()
      const at = (id: string) => activeWs().nodes.find((n: any) => n.id === id)
      const group = at(other).groupId
      s.updateGroup(group, { collapsed: folded })
      s.moveNodes([group, other], at(asks).x + 860 - at(other).x, at(asks).y - at(other).y)
      s.focusItem(asks)
      if (full) s.enterFocus(asks)
    }, { asks, other, folded, full })
    await wait(700)
    await app.eval((s) => document.querySelector<HTMLElement>(s)!.focus(), terminalOf(asks))
    assert.equal(await keysIn(), asks)
  }
  return { asks, other, name: await nameOf(other), back }
}
/** Not drawn, as a tile is that is still to come. */
const drawn = (id: string, yes: boolean) => app.eval(({ id, yes }) => void (document.querySelector<HTMLElement>(`[data-node-id="${id}"]`)!.style.display = yes ? '' : 'none'), { id, yes })

test('going to a console opens its folded group and leaves the full screen of another one, and its terminal has the keys, not the one of an agent that asks something', async () => {
  const { asks, other, name, back } = await askingBeside()
  const before = given()
  const view = () => app.eval((id) => {
    const { useApp, activeWs } = (window as any).__fleetboard
    const { groups, nodes } = activeWs()
    return [!!groups.find((g: any) => g.id === nodes.find((n: any) => n.id === id).groupId).collapsed, useApp.getState().focusedNode]
  }, other)
  const aloud = () => app.eval((text) => void (window as any).__fleetboard.voice.say(text), `go to ${name}`)
  for (const [how, from, go] of [
    ['folded', { folded: true }, () => pick(name)],
    ['full screen', { full: true }, () => pick(name)],
    ['both', { folded: true, full: true }, () => pick(name)],
    ['both and aloud', { folded: true, full: true }, aloud]
  ] as const) {
    await back(from)
    await go()
    await wait(700)
    assert.deepEqual([await keysIn(), ...(await view())], [other, false, null], how)
    await type(how)
    await once('Enter', 13)
    await said(how)
    await app.waitStatus(other, 'idle')
    assert.deepEqual([given() - before, await app.status(asks)], [0, 'needs-you'], how)
  }
  // its terminal cannot have them at all
  await back({})
  await drawn(other, false)
  await pick(name)
  for (const ms of [300, 1200]) {
    await wait(ms)
    await once('Enter', 13)
    assert.equal(await keysIn(), undefined, `after ${ms} ms`)
  }
  await wait(300)
  assert.deepEqual([given() - before, await app.status(asks)], [0, 'needs-you'])
  for (const id of [asks, other]) await app.invoke('pty:kill', id)
})

test('a terminal that is late takes the keys from nobody: not after a click, and not once another console was gone to', async () => {
  const { asks, other, name, back } = await askingBeside()
  const says = () => app.eval((s) => document.querySelector<HTMLInputElement>(s)!.value, BAR)
  await back({})
  await drawn(other, false)
  await pick(name)
  await wait(200)
  const at = await box(BAR)
  await down(at)
  await up(at)
  await type('hel')
  await drawn(other, true)
  await wait(500)
  await type('lo')
  assert.equal(await says(), 'hello')
  for (let i = 0; i < 5; i++) await app.press('Backspace', 'Backspace', 8)
  const third = await spawnClaude()
  await app.waitStatus(third, 'idle')
  await back({})
  await drawn(other, false)
  await pick(name)
  await app.press('K', 'KeyK', 75, 10)
  await app.waitFor(() => app.eval(() => document.activeElement === document.querySelector('[aria-label^="Go to a console"]')), { label: 'the switcher', every: 20 })
  await drawn(other, true)
  await wait(300)
  await (app as any).cdp.send('Input.insertText', { text: await nameOf(third) })
  await wait(200)
  await once('Enter', 13)
  await wait(1200)
  assert.equal(await keysIn(), third)
  for (const id of [asks, other, third]) await app.invoke('pty:kill', id)
})

test('a panel or a question that was opened from the terminal of an agent that asks something gives the keys back to it, but not once another console was gone to', async () => {
  const { asks, other, name, back } = await askingBeside()
  const before = given()
  const aloud = () => app.eval((text) => void (window as any).__fleetboard.voice.say(text), `go to ${name}`)
  const help = async (from: string, go?: () => Promise<unknown>) => {
    await app.eval((s) => (document.querySelector<HTMLElement>(s)!.focus(), (window as any).__fleetboard.useApp.getState().openPanel('help')), from)
    await app.waitFor(() => app.eval(() => !!document.activeElement?.closest('.modal')), { label: 'the keys in the panel' })
    await go?.()
    await wait(500)
    assert.equal(await app.eval(() => !!document.activeElement?.closest('.modal')), true, 'they stay there while it is open')
    await once('Escape', 27)
    await wait(800)
  }
  await back({})
  await help(terminalOf(asks), aloud)
  await once('Enter', 13)
  await wait(300)
  assert.deepEqual([await keysIn(), given() - before, await app.status(asks)], [other, 0, 'needs-you'], 'a panel')
  // a question that comes up before the board has moved
  await back({})
  await app.eval(() => {
    const { useApp } = (window as any).__fleetboard
    const stop = useApp.subscribe(({ panel }: any, was: any) => {
      if (panel || !was.panel) return
      stop()
      setTimeout(() => void useApp.getState().confirm({ title: 'Discard it?', body: 'It cannot be undone.', confirm: 'Discard' }), 20)
    })
  })
  await pick(name)
  await app.waitFor(async () => (await app.texts('.modal.confirm')).length, { label: 'the question' })
  await wait(700)
  await once('Escape', 27)
  await wait(800)
  await once('Enter', 13)
  await wait(300)
  assert.deepEqual([await keysIn(), given() - before, await app.status(asks)], [other, 0, 'needs-you'], 'a question')
  // from the bar, and with nobody gone to, it is as ever
  await back({})
  await help(BAR, aloud)
  assert.equal(await app.eval((s) => document.activeElement === document.querySelector(s), BAR), true)
  await back({})
  await help(terminalOf(asks))
  assert.equal(await keysIn(), asks)
  await once('Enter', 13)
  await app.waitFor(() => given() - before === 1, { label: 'the answer of the one that has the keys' })
  await app.waitStatus(asks, 'idle')
  for (const id of [asks, other]) await app.invoke('pty:kill', id)
})

test('"go to Maya" waits for whoever types in a terminal, and is dropped when they go elsewhere or do not stop', async () => {
  const { asks, other, name, back } = await askingBeside()
  const before = given()
  const maya = await nameOf(asks)
  const aloud = () => app.eval((text) => void (window as any).__fleetboard.voice.say(text), `go to ${maya}`)
  const begin = async (text: string) => {
    await back({})
    await app.eval((s) => document.querySelector<HTMLElement>(s)!.focus(), terminalOf(other))
    await type(text)
    await aloud()
  }
  await begin('go on with')
  await type(' step 1 of 2 is done')
  assert.equal(await keysIn(), other, 'in the middle of the sentence')
  await wait(1600)
  assert.deepEqual([await keysIn(), given() - before, await app.status(asks)], [asks, 0, 'needs-you'], 'once they have stopped')
  await pick(name)
  await wait(700)
  await once('Enter', 13)
  await said('go on with step 1 of 2 is done')
  await app.waitStatus(other, 'idle')
  // the last one counts
  await begin('and')
  await app.eval((id) => (window as any).__fleetboard.useApp.getState().focusItem(id), other)
  await wait(1600)
  assert.equal(await keysIn(), other, 'gone elsewhere')
  // too late to still be expected
  await begin(' then')
  for (const until = Date.now() + 5200; Date.now() < until; ) await type('.')
  await wait(1600)
  assert.equal(await keysIn(), other, 'never stopped')
  assert.deepEqual([given() - before, await app.status(asks)], [0, 'needs-you'])
  for (const id of [asks, other]) await app.invoke('pty:kill', id)
})

test('with the diagrams beside the board the terminal of the console that one goes to has the keys, too', async () => {
  const { asks, other, name, back } = await askingBeside()
  await app.eval(() => (window as any).__fleetboard.useApp.getState().openPanel('diagrams'))
  await app.waitFor(() => app.eval(() => !!document.querySelector('.dg-panel')), { label: 'the diagrams' })
  await back({})
  await app.eval((text) => void (window as any).__fleetboard.voice.say(text), `go to ${name}`)
  await wait(700)
  assert.equal(await keysIn(), other)
  await app.eval(() => (window as any).__fleetboard.useApp.getState().closePanel())
  for (const id of [asks, other]) await app.invoke('pty:kill', id)
})

test('Enter right behind the one that sent words answers nothing: not the card of another agent; a moment later it does', async () => {
  const { asks, other } = await askingBeside()
  const before = given()
  await app.eval((id) => (window as any).__fleetboard.useApp.setState({ selection: [id] }), other)
  await front('rm -rf build')
  await wait(800)
  for (const [words, ms] of [['hello maya', 100], ['go on', 300], ['once more', 500], ['/compact', 0]] as const) {
    await app.eval((s) => document.querySelector<HTMLElement>(s)!.focus(), BAR)
    await type(words)
    await once('Enter', 13)
    await wait(ms)
    await once('Enter', 13)
    await wait(300)
    assert.deepEqual([given() - before, await app.status(asks)], [0, 'needs-you'], `"${words}", then ${ms} ms`)
    await said(words)
    await app.waitStatus(other, 'idle')
    await wait(700)
  }
  await app.eval((s) => document.querySelector<HTMLElement>(s)!.focus(), BAR)
  await type('and then')
  await once('Enter', 13)
  await wait(800)
  await once('Enter', 13)
  await app.waitFor(() => given() - before === 1, { label: 'the answer' })
  await app.waitStatus(asks, 'idle')
  for (const id of [asks, other]) await app.invoke('pty:kill', id)
})

test('a space that is typed right after a question in a window of its own arrives, and push-to-talk listens then, whatever answered', async () => {
  const listened = await pushToTalk('AltSpace')
  const says = () => app.eval((s) => document.querySelector<HTMLInputElement>(s)!.value, BAR)
  const click = async () => { const at = await box('.modal.confirm .modal-foot button'); await down(at); await up(at) }
  for (const [how, answer] of [['Enter', () => once('Enter', 13)], ['Escape', () => once('Escape', 27)], ['a click', click], ['Space', () => once(' ', 32)]] as const) {
    await app.eval((s) => document.querySelector<HTMLElement>(s)!.focus(), BAR)
    await (app as any).cdp.send('Input.insertText', { text: 'fix it' })
    await askOver(BAR)
    await answer()
    await app.waitFor(async () => !(await app.texts('.modal.confirm')).length, { label: how, every: 20 })
    for (const c of ' x y') await (c === ' ' ? once(' ', 32) : once(c, c.toUpperCase().charCodeAt(0), { code: `Key${c.toUpperCase()}`, text: c }))
    assert.equal(await says(), 'fix it x y', how)
    await wait(700)
    await askOver(BAR)
    await answer()
    const heard = await listened()
    await once(' ', 32, { modifiers: 1, text: '' })
    assert.equal(await listened() - heard, 1, `push-to-talk after ${how}`)
    await wait(700)
    await once('Escape', 27)
    await app.waitFor(async () => (await says()) === '' || once('Escape', 27).then(() => false), { label: 'an empty bar' })
    await wait(700)
  }
})

test('Escape that is held closes one thing', async () => {
  const id = await spawnClaude()
  await app.waitStatus(id, 'idle')
  const is = () => app.eval((bar) => {
    const { panel, focusedNode } = (window as any).__fleetboard.useApp.getState()
    return [panel?.name ?? '', !!focusedNode, document.querySelector<HTMLInputElement>(bar)!.value]
  }, BAR)
  await app.eval((s) => document.querySelector<HTMLElement>(s)!.focus(), BAR)
  await (app as any).cdp.send('Input.insertText', { text: 'a goal' })
  await app.eval(() => (window as any).__fleetboard.useApp.getState().openPanel('settings'))
  await app.waitFor(async () => (await app.texts('.modal')).length, { label: 'the panel' })
  await hold('Escape', 27)
  assert.deepEqual(await is(), ['', false, 'a goal'])
  await hold('Escape', 27)
  assert.deepEqual(await is(), ['', false, ''])
  await app.eval((id) => ((document.activeElement as HTMLElement).blur(), (window as any).__fleetboard.useApp.setState({ focusedNode: id, panel: { name: 'diagrams' } })), id)
  await wait(500)
  await app.eval(() => (document.activeElement as HTMLElement).blur())
  await hold('Escape', 27)
  assert.deepEqual(await is(), ['diagrams', false, ''])
  await app.eval(() => (window as any).__fleetboard.useApp.setState({ panel: null, focusedNode: null }))
  await app.invoke('pty:kill', id)
})

test('no word and no key answers a command of which a drawer or the diagrams hide a part', async () => {
  const id = await spawnClaude()
  await app.waitStatus(id, 'idle')
  await send(id, 'build it all')
  await app.waitFor(async () => (await app.texts('.it-cmd'))[0]?.includes('npm run build'), { label: 'its card' })
  const before = given()
  const open = (panel: string, drawer: string) => app.eval(({ panel, drawer }) => (window as any).__fleetboard.useApp.setState({ toasts: [], panel: panel ? { name: panel } : null, drawer: drawer ? { name: drawer } : null }), { panel, drawer })
  const yes = () => app.eval(() => void (window as any).__fleetboard.voice.say('yes'))
  for (const [width, height, panel, drawer] of [[1024, 700, '', 'accounts'], [900, 600, 'diagrams', '']] as const) {
    await app.resize(width, height)
    await open(panel, drawer)
    await wait(900)
    await yes()
    await app.eval((s) => document.querySelector<HTMLElement>(s)!.focus(), BAR)
    await key('keyDown', 'Enter', 13)
    await key('keyUp', 'Enter', 13)
    await wait(500)
    assert.deepEqual([given() - before, await app.texts('.toast')], [0, ['Nothing was answered. Close the open panel first.']], panel || drawer)
  }
  // one that hides none of it is in nobody's way
  await app.resize(1600, 900)
  await open('', 'accounts')
  await wait(900)
  await yes()
  await app.waitFor(() => given() - before === 1, { label: 'the answer' })
  await open('', '')
  await app.resize(1280, 800)
  await app.waitStatus(id, 'idle')

  // a long one, whose card shows a part of it beside the console that fills the screen: it goes by that part
  await app.eval((id) => (window as any).__fleetboard.useApp.setState({ focusedNode: id, drawer: { name: 'accounts' } }), id)
  await wait(900)
  await send(id, 'one after the other')
  await app.waitFor(async () => (await app.texts('.it-cmd')).at(-1)?.includes('step-21'), { label: 'its card' })
  await wait(900)
  const at = await app.eval(() => {
    const [cmd] = [...document.querySelectorAll('.it-cmd')].slice(-1)
    cmd!.scrollTop = 1e4
    return [document.querySelector('.drawer')!, cmd!, cmd!.querySelector('span')!].map((e) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom } })
  })
  const [drawer, cmd, text] = at as [typeof at[0], typeof at[0], typeof at[0]]
  assert.ok(drawer!.bottom <= cmd!.top && text!.top < drawer!.bottom && drawer!.left < text!.right, `the drawer ends above what shows: ${JSON.stringify(at)}`)
  await yes()
  await app.waitFor(() => given() - before === 2, { label: 'the answer' })
  await app.eval(() => (window as any).__fleetboard.useApp.setState({ focusedNode: null, drawer: null }))
  await app.waitStatus(id, 'idle')
  await app.invoke('pty:kill', id)
})

test('no word and no key merges what a team has finished while the diagrams hide a part of what is worth a look', async () => {
  await app.eval(() => {
    const { useApp, useFleet } = (window as any).__fleetboard
    const { project } = useApp.getState()
    useFleet.setState({
      state: {
        projectId: project.id, projectPath: project.path, tasks: [], messages: [], asks: [],
        members: { lead: { agentId: 'claude', projectId: project.id, cwd: '/x', status: 'reported', id: 'lead', role: 'lead', name: 'Lead', branch: 'fleet/x', createdAt: 1 } },
        ready: { leadId: 'lead', branch: 'fleet/x', summary: '- Added the login', commits: 1, files: ['src/auth/session.ts'], at: Date.now(), head: 'abc', risks: [{ file: 'src/auth/session.ts', flag: 'auth', why: 'who may sign in' }], risksUnread: [] }
      }
    })
    useApp.setState({ toasts: [], panel: { name: 'diagrams' } })
  })
  await app.resize(1024, 700)
  await app.waitFor(async () => (await app.texts('.it-card[data-kind="ready"] .it-claim')).length, { label: 'the Ready card' })
  await wait(900)
  const [panel, card, look] = await app.eval(() => ['.dg-panel', '.inbox-tray', '.it-review'].map((s) => { const r = document.querySelector(s)!.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom } }))
  assert.ok(panel!.right > look!.left && panel!.right < (card!.left + card!.right) / 2, `it hides the start and not the middle: ${JSON.stringify([panel, card, look])}`)
  await app.eval((s) => document.querySelector<HTMLElement>(s)!.focus(), BAR)
  await app.press('Enter', 'Enter', 13)
  await wait(500)
  assert.deepEqual(await app.texts('.toast'), ['Nothing was answered. Close the open panel first.'])
  await app.eval(() => ((window as any).__fleetboard.useFleet.setState({ state: null }), (window as any).__fleetboard.useApp.setState({ toasts: [], panel: null })))
  await app.resize(1280, 800)
})

test('a stale answer is refused and types nothing', async () => {
  const id = await spawnClaude()
  await app.waitStatus(id, 'idle')
  const keysBefore = app.fakeLog((e) => e.event === 'keys').length
  const res = await app.invoke('pty:answer', id, { option: 'Yes' })
  assert.deepEqual(res, { ok: false, reason: 'gone' })
  assert.equal(app.fakeLog((e) => e.event === 'keys').length, keysBefore, 'no keystrokes reached the agent')
  assert.deepEqual(await app.invoke('pty:answer', 'no-such-console', { enter: true }), { ok: false, reason: 'not-live' })
})

test("a team rule's answer types nothing unless the dialog asks for exactly its command", async () => {
  const id = await spawnClaude()
  await app.waitStatus(id, 'idle')
  await send(id, 'please run the tests')
  await app.waitStatus(id, 'needs-you')
  await dialogOf(id)
  const fp = await app.invoke('pty:ruleFingerprint', id)
  assert.equal(typeof fp, 'string', 'the definition files of the console’s folder')
  const keysBefore = app.fakeLog((e) => e.event === 'keys').length
  assert.deepEqual(await app.invoke('pty:answerByRule', id, { option: 'Yes' }, 'npm', 'Maya', fp), { ok: false, reason: 'changed' }, 'a prefix is not the command')
  assert.deepEqual(await app.invoke('pty:answerByRule', id, { option: 'Yes' }, '', 'Maya', fp), { ok: false, reason: 'changed' })
  assert.deepEqual(await app.invoke('pty:answerByRule', id, { option: 'Yes' }, 'npm test', 'Maya', 'other'), { ok: false, reason: 'redefined' }, 'its scripts are not what the user said yes to')
  assert.equal(app.fakeLog((e) => e.event === 'keys').length, keysBefore, 'no keystrokes reached the agent')
  assert.deepEqual(await app.invoke('pty:answerByRule', id, { option: 'Yes' }, 'npm test', 'Maya', fp), { ok: true })
  await app.waitStatus(id, 'idle')
})

test('a team rule never answers a command a rule may not cover, even word for word', async () => {
  const id = await spawnClaude()
  await app.waitStatus(id, 'idle')
  await send(id, 'please deploy')
  await app.waitStatus(id, 'needs-you')
  await dialogOf(id)
  const fp = await app.invoke('pty:ruleFingerprint', id)
  const keysBefore = app.fakeLog((e) => e.event === 'keys').length
  assert.deepEqual(await app.invoke('pty:answerByRule', id, { option: 'Yes' }, 'rm -rf build', 'Maya', fp), { ok: false, reason: 'changed' })
  assert.equal(app.fakeLog((e) => e.event === 'keys').length, keysBefore, 'no keystrokes reached the agent')
})

test('pty:prompt reads the dialog structurally', async () => {
  const id = await spawnClaude()
  await app.waitStatus(id, 'idle')
  await send(id, 'deploy again')
  await app.waitStatus(id, 'needs-you')
  const p = await dialogOf(id)
  assert.equal(p.kind, 'menu')
  assert.equal(p.question, 'Do you want to proceed?')
  assert.deepEqual(
    p.options.map((o: any) => o.label),
    ['Yes', "Yes, and don't ask again for this command", 'No']
  )
  assert.deepEqual(await app.invoke('pty:answer', id, { option: 'Yes' }), { ok: true })
  await app.waitStatus(id, 'idle')
  assert.equal(app.fakeLog((e) => e.event === 'dialog-answer').at(-1).choice, 0)
})

test('a first prompt waits behind a startup question instead of answering it', async () => {
  const sb2 = makeSandbox()
  const repo2 = makeRepo(sb2)
  const app2 = await App.launch({
    sandbox: sb2,
    scenario: {
      startupMenu: { question: 'Make auto mode your default permission mode?', explain: 'Auto mode lets Claude handle permission prompts automatically.', options: ['Yes, set auto mode as my default permission mode', 'No, keep manual mode'] },
      solo: [{ match: 'hello', reply: 'hi there' }]
    }
  })
  try {
    await app2.openProject(repo2)
    const id = await app2.eval(() => (window as any).__fleetboard.spawnConsoles({ agentId: 'claude', initialPrompt: 'hello' })[0] as string)
    await app2.waitStatus(id, 'needs-you')
    await new Promise((r) => setTimeout(r, 3000))
    assert.equal(app2.fakeLog((e) => e.event === 'startup-answer').length, 0, 'nothing answered the question for the user')
    assert.equal(app2.fakeLog((e) => e.event === 'prompt').length, 0, 'the prompt is still waiting')
    const card = await app2.waitFor(async () => (await app2.texts('.it-card[data-kind="approval"]')).find((t) => /auto mode your default/.test(t)), { label: 'Inbox card' })
    assert.match(card, /No, keep manual mode/)
    await app2.click('.it-card[data-kind="approval"] .it-actions button', 'No, keep manual mode')
    await app2.waitFor(() => app2.fakeLog((e) => e.event === 'prompt' && e.prompt === 'hello').length, { label: 'prompt delivered after the answer' })
    assert.equal(app2.fakeLog((e) => e.event === 'startup-answer')[0].choice, 'No, keep manual mode')
  } finally {
    await app2.close()
  }
})
