import { test } from 'node:test'
import assert from 'node:assert/strict'
import { capabilitiesOf, TESTED, versionState } from '../../src/shared/capabilities'
test('terminal-only catalog entries do not claim validated orchestration', () => {
  for (const id of ['aider', 'opencode', 'custom-local']) {
    const c = capabilitiesOf(id)
    assert.equal(c.tier, 'Terminal only')
    assert.equal(c.teams, false); assert.equal(c.prompts, false); assert.equal(c.resume, false); assert.equal(c.usage, false)
  }
  assert.equal(capabilitiesOf('claude').teams, true)
  assert.equal(capabilitiesOf('codex').readOnlyPlanner, true)
  assert.equal(capabilitiesOf('gemini').resume, true)
  assert.equal(capabilitiesOf('shell').tier, 'Shell')
  for (const id of ['antigravity', 'freebuff']) {
    assert.equal(capabilitiesOf(id).teams, true)
    assert.equal(capabilitiesOf(id).usage, false)
    assert.equal(capabilitiesOf(id).resume, false)
  }
  assert.equal(capabilitiesOf('antigravity').readOnlyPlanner, true)
  assert.equal(capabilitiesOf('freebuff').readOnlyPlanner, false)
})

test('versionState: a CLI newer than what the recordings were made against says so', () => {
  assert.equal(TESTED.claude, '2.1')
  assert.equal(versionState('claude', '2.1.310'), 'tested', 'a patch release is not a new version')
  assert.equal(versionState('claude', '2.1.314 (Claude Code)'), 'tested', 'as the CLI prints it')
  assert.equal(versionState('claude', '2.0.9'), 'tested', 'older is not newer')
  assert.equal(versionState('claude', '1.9.0'), 'tested')
  assert.equal(versionState('claude', '2.2.0'), 'newer')
  assert.equal(versionState('claude', '2.10.0'), 'newer', 'compared as numbers, not as text')
  assert.equal(versionState('claude', '3.0.0'), 'newer')
  assert.equal(versionState('codex', `codex-cli ${TESTED.codex}.0`), 'tested')
})

test('versionState: unknown when the version or the CLI is not one Fleetboard can judge', () => {
  assert.equal(versionState('claude', null), 'unknown')
  assert.equal(versionState('claude', ''), 'unknown')
  assert.equal(versionState('claude', 'command not found'), 'unknown')
  for (const id of ['aider', 'shell', 'custom-local', 'constructor']) assert.equal(versionState(id, '99.0.0'), 'unknown', id)
})
