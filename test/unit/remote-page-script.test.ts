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

/** Just enough of a page to run app.js: elements that remember their text and children. */
class El {
  className = ''
  children: El[] = []
  private own = ''
  addEventListener() {}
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
    setTimeout: () => 0,
    clearTimeout() {}
  })
  await new Promise((r) => setImmediate(r))
  return byId.main!
}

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
  for (const ready of [{ risks: [] }, {}, { risks: [], risksPartial: false }]) {
    const main = await pageFor(ready)
    assert.match(main.textContent, /Ada finished/)
    assert.doesNotMatch(main.textContent, /Worth a look/)
  }
})

test('a diff that could not be read in full is said on the phone, with rows or without', async () => {
  for (const risks of [[], [{ flag: 'large-deletion', file: 'a.ts', why: 'removes 201 lines and adds 0' }]]) {
    const main = await pageFor({ risks, risksPartial: true })
    assert.match(main.textContent, /The diff could not be read in full, so secrets and skipped tests were not looked for\./)
    assert.equal(main.all('risk').length, risks.length)
  }
})
