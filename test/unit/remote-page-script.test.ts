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

test('an approval card on the phone says why it is asking, right under the command', () => {
  assert.match(PAGE_JS, /if \(a\.detail\)[^\n]*\n\s*if \(a\.why\) card\.appendChild\(el\('div', 'muted', a\.why\)\)/)
})
