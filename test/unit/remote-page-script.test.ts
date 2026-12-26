import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Script } from 'node:vm'
import { PAGE_HTML, PAGE_JS } from '../../src/main/remote-page'
test('phone page inline scripts parse after TypeScript template-string escaping', () => {
  const scripts = [...PAGE_HTML.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)]
  assert.ok(scripts.length)
  for (const [, source] of scripts) assert.doesNotThrow(() => new Script(source!))
})

test('the phone page’s app.js parses, and says what a check ran without', () => {
  assert.doesNotThrow(() => new Script(PAGE_JS))
  assert.match(PAGE_JS, /'Ran without: ' \+ withheld\.join\(', '\)/)
})

test('Pause all on the phone is one tap: it asks nothing, and is offered only while something runs', async () => {
  const element = (tag: string): any => ({
    tag, className: '', textContent: '', children: [] as any[], on: {} as Record<string, () => void>,
    appendChild(c: any) { this.children.push(c) },
    addEventListener(type: string, fn: () => void) { this.on[type] = fn },
    querySelectorAll: () => []
  })
  const run = async (status: string, pausing = false) => {
    const byId = new Map<string, any>()
    const posts: { path: string; body: string }[] = []
    const state = { project: { id: 'p', name: 'p' }, consoles: [{ id: 'a', name: 'Maya', status, pausing }], approvals: [], asks: [], ready: null }
    new Script(PAGE_JS).runInNewContext({
      location: { hash: '#secret', pathname: '/' },
      history: { replaceState() {} },
      sessionStorage: { setItem() {}, getItem: () => 'secret' },
      document: {
        hidden: false,
        addEventListener() {},
        createElement: element,
        createTextNode: (t: string) => ({ textContent: t }),
        getElementById: (id: string) => byId.get(id) ?? byId.set(id, element(id)).get(id)
      },
      confirm: () => assert.fail('it asked'),
      performance,
      setTimeout: () => 0,
      clearTimeout() {},
      fetch: async (path: string, o: any) => {
        if (o.method === 'POST') posts.push({ path, body: o.body })
        return { status: 200, json: async () => (path === '/api/state' ? state : { ok: false, paused: 1, notes: ['maya only in part: something it started is still running'], others: 2 }) }
      }
    })
    await new Promise((r) => setTimeout(r, 10))
    const main = byId.get('main').children
    const word = main.find((c: any) => c.className === 'row').children.find((c: any) => c.className.startsWith('st ')).textContent
    return { button: main.find((c: any) => c.textContent === 'Pause all'), word, posts, toast: () => byId.get('toast')?.textContent }
  }
  const page = await run('working')
  page.button.on.click()
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(page.posts, [{ path: '/api/pause-all', body: '{}' }])
  assert.equal(page.toast(), 'Paused 1. maya only in part: something it started is still running. 2 not on this board still running.')
  const paused = await run('paused')
  assert.equal(paused.button, undefined, 'nothing left to pause')
  assert.equal(paused.word, 'paused')
  // its processes are not frozen yet: it says so, and is as little to be paused as one that is
  const pausing = await run('paused', true)
  assert.equal(pausing.button, undefined)
  assert.equal(pausing.word, 'pausing…')
})

test('an approval card on the phone says why it is asking, right under the command', () => {
  assert.match(PAGE_JS, /if \(a\.detail\)[^\n]*\n\s*if \(a\.why\) card\.appendChild\(el\('div', 'muted', a\.why\)\)/)
})

/** Just enough of a page to run app.js: elements that remember their text and children. */
class El {
  className = ''
  children: El[] = []
  on: Record<string, (e?: object) => void> = {}
  private own = ''
  addEventListener(type: string, fn: (e?: object) => void) {
    this.on[type] = fn
  }
  appendChild(c: El) {
    this.children.push(c)
    return c
  }
  querySelectorAll() {
    return []
  }
  set textContent(t: string) {
    this.own = t
    this.children = []
  }
  get textContent(): string {
    return this.own + this.children.map((c) => c.textContent).join('')
  }
  all(cls: string): El[] {
    return [...(this.className.split(' ').includes(cls) ? [this] : []), ...this.children.flatMap((c) => c.all(cls))]
  }
}

async function pageFor(ready: Record<string, unknown>): Promise<El> {
  const byId: Record<string, El> = {}
  const text = (t: string) => Object.assign(new El(), { textContent: t })
  const state = { project: { id: 'p', name: 'P' }, consoles: [], approvals: [], asks: [], ready: { lead: 'Ada', goal: 'g', summary: 's', verification: 'unobserved', branch: 'fleet/x', commits: 1, files: 1, ...ready } }
  new Script(PAGE_JS).runInNewContext({
    location: { hash: '#t', pathname: '/' },
    history: { replaceState() {} },
    sessionStorage: { setItem() {}, getItem: () => '' },
    document: { hidden: false, getElementById: (id: string) => (byId[id] ??= new El()), createElement: () => new El(), createTextNode: text, addEventListener() {} },
    fetch: async () => ({ status: 200, json: async () => state }),
    performance,
    setTimeout: () => 0,
    clearTimeout() {}
  })
  await new Promise((r) => setImmediate(r))
  return byId.main!
}

/** The page with a clock and a finger of the test's own. A touch is a click on whatever is there when the finger goes up. */
async function phone(state: Record<string, any>) {
  const byId: Record<string, El> = {}
  const posts: string[] = []
  let now = 1_800_000_000_000
  let down = (_e: object) => {}
  let next = () => {}
  let up = true
  const drawn = () => new Promise((r) => setTimeout(r, 5))
  new Script(PAGE_JS).runInNewContext({
    performance: { now: () => now },
    location: { hash: '#t', pathname: '/' },
    history: { replaceState() {} },
    sessionStorage: { setItem() {}, getItem: () => '' },
    document: {
      hidden: false,
      getElementById: (id: string) => (byId[id] ??= new El()),
      createElement: () => new El(),
      createTextNode: (t: string) => Object.assign(new El(), { textContent: t }),
      addEventListener: (type: string, fn: (e: object) => void) => void (type === 'pointerdown' && (down = fn))
    },
    confirm: () => (posts.push('asked to confirm'), true),
    fetch: async (path: string, o: any) => {
      if (!up) throw new Error('out of reach')
      if (o.method === 'POST') posts.push(`${path} ${o.body}`)
      return { status: 200, json: async () => (o.method === 'POST' ? { ok: true, paused: 1, notes: [] } : structuredClone(state)) }
    },
    setTimeout: (fn: () => void, ms: number) => (ms === 2500 && (next = fn), 0),
    clearTimeout() {}
  })
  await drawn()
  const button = (label: string) => byId.main!.all('btn').find((b) => b.textContent === label)
  const page = {
    posts,
    button,
    wait: (ms: number) => void (now += ms),
    /** what the computer says now, and whether it can be reached */
    async redraw(is: Record<string, any> = state, reached = true) {
      state = is
      up = reached
      next()
      await drawn()
    },
    down: () => down({}),
    async up(label: string, how: object = { detail: 1 }) {
      button(label)!.on.click!(how)
      await drawn()
      return posts.splice(0)
    },
    async tap(label: string) {
      page.down()
      return page.up(label)
    },
    toast: () => byId.toast?.textContent
  }
  return page
}

const base = { project: { id: 'p', name: 'P' }, consoles: [{ id: 'a', name: 'Maya', status: 'needs-you' }], approvals: [], asks: [], ready: null }
const asking = (command: string, ...more: string[]) => ({ consoleId: 'a', name: 'Maya', title: 'Do you want to proceed?', detail: command, options: [...more, 'Allow once'].map((label) => ({ label, tone: 'allow', answer: { option: label, seen: command } })) })
const lead = (id: string, question: string) => ({ id, from: 'Lead', question, options: ['Yes'] })
const done = (head: string) => ({ lead: 'Ada', goal: 'g', summary: 's', verification: 'unobserved', branch: 'fleet/x', commits: 1, files: 1, head })
const CARDS: Record<string, { button: string; first: object; second: object; sent: RegExp }> = {
  'a question of a console': { button: 'Allow once', first: { ...base, approvals: [asking('ls')] }, second: { ...base, approvals: [asking('rm -rf build')] }, sent: /answer .*rm -rf build/ },
  'a question that grew': { button: 'Allow once', first: { ...base, approvals: [asking('src/a.ts')] }, second: { ...base, approvals: [asking('src/a.tsx')] }, sent: /answer .*a\.tsx/ },
  'a question with other buttons': { button: 'Allow once', first: { ...base, approvals: [asking('ls', 'Always')] }, second: { ...base, approvals: [asking('ls')] }, sent: /answer .*Allow once/ },
  'a question of the Lead': { button: 'Yes', first: { ...base, asks: [lead('1', 'Staging?')] }, second: { ...base, asks: [lead('2', 'Production?')] }, sent: /ask .*"2"/ },
  'the Ready card': { button: 'Merge into my checkout', first: { ...base, ready: done('aaa') }, second: { ...base, ready: done('bbb') }, sent: /merge .*bbb/ },
  'a card that another one moved down': { button: 'Yes', first: { ...base, asks: [lead('2', 'Production?')] }, second: { ...base, ready: done('aaa'), asks: [lead('2', 'Production?')] }, sent: /ask .*"2"/ }
}
for (const [what, { button, first, second, sent }] of Object.entries(CARDS)) {
  test(`a tap on the phone counts only for what was there when the finger came down, and for a moment: ${what}`, async () => {
    const page = await phone(first)
    page.wait(5000)
    // the finger is on the first when the page is drawn again with the second under it
    page.down()
    await page.redraw(second)
    page.wait(5000)
    assert.deepEqual(await page.up(button), [])
    assert.match(page.toast()!, /only just come up/)
    // it came up, and the finger comes down where something else was a moment ago
    await page.redraw(first)
    page.wait(5000)
    await page.redraw(second)
    page.wait(400)
    assert.deepEqual(await page.tap(button), [])
    // the same drawn again is nothing new, before the finger comes down and under it
    page.wait(300)
    await page.redraw(second)
    page.down()
    await page.redraw(structuredClone(second))
    assert.match((await page.up(button)).at(-1)!, sent)
  })
}

test('a card that is back after the phone could not reach the computer is new again, and a click without a finger waits as well', async () => {
  const page = await phone(CARDS['a question of a console']!.first)
  page.wait(5000)
  await page.redraw(undefined, false)
  await page.redraw()
  assert.deepEqual(await page.tap('Allow once'), [])
  assert.deepEqual(await page.up('Allow once', { detail: 0 }), [])
  page.wait(700)
  assert.equal((await page.up('Allow once', { detail: 0 })).length, 1)
})

test('the phone page is drawn again only where something has changed, or a button was tapped', async () => {
  const state = { ...base, approvals: [asking('ls')] }
  const page = await phone(state)
  const was = page.button('Allow once')
  await page.redraw(structuredClone(state))
  assert.equal(page.button('Allow once'), was, 'the focus and what is unfolded stay')
  // tapped buttons are switched off until the page is drawn again
  page.wait(700)
  await page.tap('Allow once')
  assert.notEqual(page.button('Allow once'), was)
  const then = page.button('Allow once')
  await page.redraw({ ...state, consoles: [{ id: 'a', name: 'Maya', status: 'working' }] })
  assert.notEqual(page.button('Allow once'), then)
  // and what was there before the phone lost the computer is there again after it
  await page.redraw(state, false)
  assert.equal(page.button('Allow once'), undefined)
  await page.redraw(state)
  assert.ok(page.button('Allow once'))
})

test('an answer that main did not take because the console hangs is not said to have been given', () => {
  assert.match(PAGE_JS, /silent: 'It has not reacted to the last answer yet, so nothing was sent\. If it stays like that, answer in its console on the computer\.'/)
})

test('Pause all on the phone waits for nothing', async () => {
  const page = await phone({ ...base, approvals: [asking('rm -rf build')] })
  assert.deepEqual(await page.tap('Pause all'), ['/api/pause-all {}'])
})

test('the phone’s Ready card lists what is worth a look, and still offers Merge', async () => {
  const main = await pageFor({ risks: [{ flag: 'secrets-like', file: 'src/a.ts', why: 'adds what looks like an AWS key' }, { flag: 'ci-config-changed', file: '.github/workflows/ci.yml', why: 'changes what CI runs' }] })
  assert.match(main.textContent, /Worth a look/)
  assert.deepEqual(
    main.all('risk').map((r) => r.textContent),
    ['src/a.tsadds what looks like an AWS key', '.github/workflows/ci.ymlchanges what CI runs']
  )
  assert.match(main.textContent, /Merge into my checkout/)
})

test('with nothing to flag the phone says nothing about it', async () => {
  for (const ready of [{ risks: [] }, {}, { risks: [], risksUnread: [] }]) {
    const main = await pageFor(ready)
    assert.match(main.textContent, /Ada finished/)
    assert.doesNotMatch(main.textContent, /Worth a look/)
  }
})

test('what nobody looked at is said on the phone, with rows or without', async () => {
  for (const risks of [[], [{ flag: 'large-deletion', file: 'a.ts', why: 'removes 201 lines and adds 0' }]]) {
    const main = await pageFor({ risks, risksUnread: ['Not read, because git gives no text for it: data.bin.', 'And more.'] })
    assert.match(main.textContent, /Worth a lookNot read, because git gives no text for it: data\.bin\.And more\./)
    assert.equal(main.all('risk').length, risks.length)
  }
})
