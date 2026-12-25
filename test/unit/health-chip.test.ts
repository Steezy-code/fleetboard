// The chip as the page gets it, and that the top bar has it. (health.test.ts: when it is there.)
import '../support/renderer-env'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { useHealth } from '@/lib/health'
import { HealthChip } from '@/chrome/HealthChip'
import { TopBar } from '@/chrome/TopBar'

test('the top bar has the chip: the figure and the advice to see, the same without the figure to hear', () => {
  const bar = () => renderToStaticMarkup(createElement(TopBar))
  const advice = 'Fleetboard is behind. Fewer visible consoles or a smaller board will help.'
  assert.equal(renderToStaticMarkup(createElement(HealthChip)), '<span class="sr-only" role="status"></span>', 'nothing to see while nothing is slow')
  assert.ok(bar().includes('<span class="sr-only" role="status"></span>'))

  // rendered to a string, a component is given the state its store began with
  useHealth.getInitialState().slow = { what: 'frames', ms: 310 }
  const chip = renderToStaticMarkup(createElement(HealthChip))
  assert.ok(bar().includes(chip))
  const [, heard, seen] = /^<span class="sr-only" role="status">([^<]*)<\/span>(.*)$/.exec(chip)!
  assert.equal(heard, `Slow frames. ${advice}`)
  assert.ok(seen!.includes(`title="${advice}"`))
  assert.equal(seen!.replace(/<[^>]*>/g, '').trim(), 'Slow frames · 310 ms')
  assert.match(seen!, /class="[^"]*\bslow-chip\b/, 'its place is outside the row of buttons (board.css)')
})
