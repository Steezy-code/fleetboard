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
