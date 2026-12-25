// The charter on the command bar: the Inbox item the card is drawn from, which of its two
// renderings a charter gets, and the two things the Inbox itself does to a team — a reply typed on a
// Ready card, and the Merge the charter's exclusions refuse.
import { ipc } from '../support/renderer-env'
import { test, beforeEach, describe, mock } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { coerceCharter, type Charter } from '@shared/charter'

const { useApp } = await import('@/state/store')
const { clearGate, openGate, useCharter } = await import('@/fleet/charter')
const { useFleet } = await import('@/engine/fleet')
const { charterHead, discardTeam, fullCard, refreshInbox, runAction, sayAnswered, seen, useInbox } = await import('@/fleet/inboxModel')

const project = { schema: 1, id: 'p', name: 'p', path: '/tmp/p', activeWorkspaceId: 'w', lastOpened: 0, extras: {}, workspaces: [{ id: 'w', name: 'W', nodes: [], groups: [], wires: [], ink: [], camera: { x: 0, y: 0, zoom: 1 }, extras: {} }] }

// createdAt now: a lead working since the epoch is a stalled one, and that is a notice of its own
const lead = { id: 'lead-1', name: 'Rowan', role: 'lead', status: 'working', agentId: 'claude', projectId: 'p', cwd: '/tmp/p', createdAt: Date.now() }

const fleet = (patch: Record<string, unknown>) =>
  useFleet.setState({ state: { projectId: 'p', projectPath: '/tmp/p', members: {}, tasks: [], messages: [], asks: [], ready: null, ...patch } as any })

/** build() is debounced onto a timer, so the list is read after it has run. */
const list = async () => {
  refreshInbox()
  await new Promise((r) => setTimeout(r, 10))
  return useInbox.getState().items
}
const charterItem = async () => {
  const i = (await list()).find((x) => x.kind === 'charter')
  assert.ok(i, 'a charter item is in the Inbox')
  return i
}
const labels = (i: { actions: { label: string }[] }) => i.actions.map((a) => a.label)
const primaries = (i: { actions: { label: string; primary?: boolean }[] }) => i.actions.filter((a) => a.primary).map((a) => a.label)

beforeEach(() => {
  ipc.reset()
  clearGate()
  useFleet.setState({ state: null })
  // the real confirm waits on a dialog nobody is here to answer, and Discard asks for one
  useApp.setState({ project: project as any, statuses: {}, live: {}, toast: () => {}, confirm: async () => false } as any)
  useInbox.setState({ items: [], front: null, open: false, folded: false, shownAt: 0 })
  ipc.handle('usage:spentIn', () => ({}))
  ipc.handle('fleet:userMessage', () => true)
  ipc.handle('fleet:mergeReady', () => ({ ok: true }))
})

// ---------------------------------------------------------------- how long it waits

test('a question waits since it was asked, not since the first one that its console asked', async () => {
  const at = Date.now()
  mock.timers.enable({ apis: ['Date'], now: at })
  try {
    const is = async (status: string, minutes: number) => {
      mock.timers.setTime(at + minutes * 60_000)
      useApp.setState({ statuses: { a: status }, live: { a: true } } as any)
      return ((await list())[0]?.since ?? at) - at
    }
    assert.equal(await is('needs-you', 0), 0)
    assert.equal(await is('needs-you', 8), 0, 'the same one goes on waiting')
    await is('working', 9)
    assert.equal(await is('needs-you', 10), 10 * 60_000)

    // one right behind the other, with nothing in between
    mock.timers.setTime(1000)
    assert.equal(seen('approval:b'), 1000)
    mock.timers.setTime(2000)
    assert.equal(seen('approval:b', 'npm test'), 1000, 'the question is read a moment after it is asked')
    mock.timers.setTime(3000)
    assert.deepEqual([seen('approval:b'), seen('approval:b', 'npm test')], [1000, 1000])
    assert.equal(seen('approval:b', 'npm run build'), 3000)
  } finally {
    mock.timers.reset()
  }
})

// ---------------------------------------------------------------- the item

describe('the charter item', () => {
  test('a charter waiting is the first thing in the Inbox: nothing blocks the user harder than work that has not started', async () => {
    fleet({ members: { [lead.id]: lead }, asks: [{ id: 'a1', from: lead.id, question: 'which?', options: ['x'], at: 1 }] })
    void openGate(coerceCharter({ understood: 'Add a --json flag' }, 'add a json flag'))
    const items = await list()
    assert.deepEqual(items.map((i) => i.kind), ['charter', 'ask'])
  })

  test('with no team it is a new one; with a Lead running it names that Lead', async () => {
    void openGate(coerceCharter({ understood: 'u' }, 'add a json flag'))
    const fresh = await charterItem()
    assert.equal(fresh.who, 'New team')
    assert.match(fresh.sub, /add a json flag/)
    clearGate()
    fleet({ members: { [lead.id]: lead } })
    void openGate({ ...coerceCharter({ understood: 'u' }, 'also the empty case'), followUpTo: lead.id })
    assert.equal((await charterItem()).who, 'Rowan')
  })

  // A playbook always starts its own Lead, and startLead clears the running team's tasks and Ready
  // card. "New team starts with this" made that look like a fresh start beside the running one.
  test('a charter that will take a running team\'s place says so, and is still one question', async () => {
    fleet({ members: { [lead.id]: lead } })
    void openGate({ ...coerceCharter({ understood: 'u' }, 'r'), replaces: 'Rowan' })
    const item = await charterItem()
    assert.equal(item.who, 'New team')
    assert.equal(charterHead(item.charter), 'starts with this, replacing Rowan’s team')
    assert.deepEqual(labels(item), ['Confirm', 'Dismiss'], 'the warning is copy, not a second thing to answer')
    useCharter.getState().edit({ understood: 'v' })
    assert.equal(useCharter.getState().pending?.replaces, 'Rowan', 'and an edit does not lose it')
  })

  test('with nothing to replace, and for a follow-up, the card reads as it did', () => {
    assert.equal(charterHead(coerceCharter({ understood: 'u' }, 'r')), 'starts with this')
    assert.equal(charterHead({ ...coerceCharter({ understood: 'u' }, 'r'), followUpTo: lead.id }), 'gets this next')
  })

  test('a long request is clipped on the card', async () => {
    void openGate(coerceCharter({ understood: 'u' }, 'x'.repeat(300)))
    assert.ok((await charterItem()).sub.length < 120)
  })

  test('confirm is the primary answer and resolves the gate with what the card showed', async () => {
    const p = openGate(coerceCharter({ understood: 'Add a --json flag', doneWhen: 'npm test' }, 'add a json flag'))
    const item = await charterItem()
    assert.equal(labels(item)[0], 'Confirm')
    assert.equal(item.actions[0]?.primary, true)
    assert.equal(labels(item).at(-1), 'Dismiss')
    await runAction(item, 0)
    assert.equal((await p)?.understood, 'Add a --json flag')
    assert.equal(useCharter.getState().pending, null)
  })

  test('dismiss settles it with nothing, and the item leaves the Inbox', async () => {
    const p = openGate(coerceCharter({ understood: 'u' }, 'r'))
    const item = await charterItem()
    await runAction(item, item.actions.length - 1)
    assert.equal(await p, null)
    assert.deepEqual((await list()).map((i) => i.kind), [])
  })

  test('typing in the bar edits what was understood, and sends nothing anywhere', async () => {
    const p = openGate(coerceCharter({ understood: 'Add a flag', doneWhen: 'npm test' }, 'add a json flag'))
    const item = await charterItem()
    assert.ok(item.replyTo, 'the bar goes to the card')
    await item.replyTo!.send('Add a --json flag to the CLI')
    assert.equal(useCharter.getState().pending?.understood, 'Add a --json flag to the CLI')
    assert.equal(useCharter.getState().pending?.doneWhen, 'npm test', 'and leaves the rest of the charter alone')
    assert.equal(ipc.calls.length, 0, 'nothing is sent while the charter is still being agreed')
    await runAction(await charterItem(), 0)
    assert.equal((await p)?.understood, 'Add a --json flag to the CLI')
  })

  test('the one question becomes a button each; picking one answers it and starts nothing', async () => {
    const asked = coerceCharter(
      {
        understood: 'Fix the split thing',
        assumptions: [{ text: 'commands live in cli.ts', known: true, from: 'src/main/cli.ts' }],
        wontTouch: ['src/renderer'],
        doneWhen: 'npm test',
        question: { text: 'Which split?', options: ['the PDF command', 'the CSV splitter'] },
        ambiguity: 'subject'
      },
      'fix the split thing'
    )
    const p = openGate(asked)
    const item = await charterItem()
    assert.equal(asked.confidence, 70, 'the question caps what the charter can claim')
    assert.deepEqual(labels(item), ['Confirm', 'the PDF command', 'the CSV splitter', 'Dismiss'])
    await runAction(item, 1)
    const after = useCharter.getState().pending!
    assert.ok(after, 'answering the question does not start the work')
    assert.equal(after.question, undefined, 'the question is answered, so it is not asked again')
    assert.equal(after.ambiguity, undefined)
    assert.match(after.understood, /the PDF command/, 'and what the user chose is in what the Lead will be told')
    assert.equal(after.confidence, 100, 'the cap the question put on confidence is gone with it')
    assert.deepEqual(labels(await charterItem()), ['Confirm', 'Dismiss'])
    await runAction(await charterItem(), 0)
    assert.match((await p)!.understood, /the PDF command/)
  })

  test('a charter takes the front from whatever was there, unfolded: the gate is the one card that cannot be missed', async () => {
    fleet({ members: { [lead.id]: lead }, asks: [{ id: 'a1', from: lead.id, question: 'which?', options: ['x'], at: 1 }] })
    await list()
    useInbox.setState({ folded: true })
    assert.equal(useInbox.getState().front, 'ask:a1')
    void openGate(coerceCharter({ understood: 'u' }, 'r'))
    const items = await list()
    assert.equal(useInbox.getState().front, items[0]?.key)
    assert.equal(items[0]?.kind, 'charter')
    assert.equal(useInbox.getState().folded, false)
  })
})

// ---------------------------------------------------------------- which rendering

describe('the two renderings', () => {
  const at = (c: Partial<Charter>) => coerceCharter(c, 'r')

  test('an unsure charter with work to show opens the full card', () => {
    const c = at({ understood: 'u', assumptions: [{ text: 'tests live in test/', known: false }], doneWhen: 'npm test' })
    assert.ok(c.confidence < 80)
    assert.equal(fullCard(c), true)
  })

  test('a confident charter that rules nothing out is a one-line glance', () => {
    const c = at({ understood: 'u', assumptions: [{ text: 'a', known: true, from: 'package.json' }], doneWhen: 'npm test' })
    assert.equal(c.confidence, 90)
    assert.equal(fullCard(c), false)
  })

  // The one-line form shows `understood` and `doneWhen` and has nowhere to put an exclusion. A
  // charter that scores 100 on all-known assumptions would have gone through as one line with
  // "src/renderer" on it, unseen — and then refused the user's own merge for touching it.
  test('an exclusion opens the full card however confident the charter is: it is what a merge is refused for', () => {
    const c = at({ understood: 'u', assumptions: [{ text: 'a', known: true, from: 'package.json' }], wontTouch: ['src/renderer'], doneWhen: 'npm test' })
    assert.equal(c.confidence, 100)
    assert.equal(fullCard(c), true)
  })

  test('a one-line message has nothing to put in a full card, whatever it scores', () => {
    const c = coerceCharter(null, "tell Kaz it's Windows-only")
    assert.ok(c.confidence < 80, 'a charter nobody wrote scores low')
    assert.equal(fullCard(c), false, 'and a card of empty headings is worse than the line itself')
  })

  test('a question, or an exclusion the one-line form cannot show, is enough to open it', () => {
    assert.equal(fullCard(at({ understood: 'u', question: { text: 'which?', options: [] } })), true)
    assert.equal(fullCard(at({ understood: 'u', wontTouch: ['src/main'] })), true)
  })
})

// ---------------------------------------------------------------- the Inbox's own doors

describe('the Ready card', () => {
  const ready = { leadId: lead.id, branch: 'fleet/x', summary: 'did it', commits: 2, files: ['src/a.ts'], hasRemote: true, at: 5 }
  const readyItem = async () => {
    const i = (await list()).find((x) => x.kind === 'ready')
    assert.ok(i, 'a Ready card is in the Inbox')
    return i
  }

  test('a reply typed on it is work for the team, so it crosses the gate before the Lead hears it', async () => {
    fleet({ members: { [lead.id]: lead }, ready })
    const item = await readyItem()
    assert.ok(item.replyTo)
    const sent = item.replyTo!.send('also cover the empty case')
    for (let i = 0; i < 100 && !useCharter.getState().pending; i++) await new Promise((r) => setTimeout(r, 2))
    assert.ok(useCharter.getState().pending, 'the charter is up')
    assert.equal(useCharter.getState().pending?.followUpTo, lead.id)
    assert.equal(ipc.callsTo('fleet:userMessage').length, 0, 'and nothing has reached the Lead')
    useCharter.getState().edit({ understood: 'also cover the empty list case' })
    useCharter.getState().confirm()
    await sent
    const [to, text] = (ipc.callsTo('fleet:userMessage')[0] ?? []) as [string, string]
    assert.equal(to, lead.id)
    assert.equal(text, 'also cover the empty list case.')
  })

  test('dismissed at the gate, the reply reaches nobody', async () => {
    fleet({ members: { [lead.id]: lead }, ready })
    const item = await readyItem()
    const sent = item.replyTo!.send('also this')
    for (let i = 0; i < 100 && !useCharter.getState().pending; i++) await new Promise((r) => setTimeout(r, 2))
    useCharter.getState().dismiss()
    await sent
    assert.equal(ipc.callsTo('fleet:userMessage').length, 0)
  })

  test('work that touched a file the charter ruled out cannot be merged from the card', async () => {
    fleet({ members: { [lead.id]: { ...lead, owns: ['src'] } }, ready, charter: coerceCharter({ understood: 'u', wontTouch: ['src/a.ts'] }, 'r') })
    const item = await readyItem()
    assert.equal(item.kind === 'ready' && item.review?.blocked, true)
    assert.ok(!labels(item).includes('Merge'), 'Merge is not on offer')
    assert.deepEqual(primaries(item), ['View diff'], 'reading it is what is left to do')
    assert.ok(labels(item).includes('Open draft PR'), 'pushing is not merging, and a draft PR is how someone else gets to see the file')
    for (let i = 0; i < item.actions.length; i++) await item.actions[i]!.run()
    assert.equal(ipc.callsTo('fleet:mergeReady').length, 0, 'and nothing on the card merges it')
  })

  test('a character in a file name that is not seen, or turns the text around, is written out on the card', async () => {
    const { Body } = await import('@/fleet/InboxTray')
    const { FleetDiffPanel } = await import('@/fleet/Inbox')
    const path = '.github/\u202egnp.\u200bяй\u2028.yml'
    const risks = [{ flag: 'ci-config-changed', file: '.github/workflows/ci.yml', why: `moves a workflow to ${path}, where CI does not run it` }, { flag: 'large-deletion', file: path, why: 'removes 201 lines and adds 0' }]
    fleet({ members: { [lead.id]: lead }, ready: { ...ready, files: [path], stat: [{ path, add: 1, del: 0 }], risks } })
    const item = await readyItem()
    assert.equal(item.kind === 'ready' && item.review?.flags[0]?.path, path, 'only the card writes it in another way')
    const html = renderToStaticMarkup(createElement(Body, { item }))
    assert.equal(html.split('.github/\\u{202e}gnp.\\u{200b}яй\\u{2028}.yml').length - 1, 5, 'among what is worth a look, where a file went, on its own row and in what that says when pointed at, and among the changes')
    assert.doesNotMatch(html, /[\u202e\u200b\u2028]/)
    const opened = renderToStaticMarkup(createElement(FleetDiffPanel, { file: path }))
    assert.ok(opened.includes('.github/\\u{202e}gnp.\\u{200b}яй\\u{2028}.yml'), 'and over the changes that its row opens')
    assert.doesNotMatch(opened, /[\u202e\u200b\u2028]/)
  })

  test('a blocked card with nothing to merge still has exactly one primary answer', async () => {
    // the PR is open, so the card closes the team rather than merging it: Done stays the primary and
    // View diff must not become a second one
    fleet({ members: { [lead.id]: { ...lead, owns: ['src'] } }, ready: { ...ready, prUrl: 'https://example.test/pr/1' }, charter: coerceCharter({ understood: 'u', wontTouch: ['src/a.ts'] }, 'r') })
    const item = await readyItem()
    assert.equal(item.kind === 'ready' && item.review?.blocked, true)
    assert.deepEqual(primaries(item), ['Done'])
  })

  // Opening another project swaps the board without a reload, and main keeps a team state per
  // project: an undo offered there would revert in the wrong checkout, or be refused for a reason
  // that is not true of it.
  test('the undo offered after a merge belongs to the project the merge was made in', async () => {
    ipc.handle('fleet:mergeReady', () => ({ ok: true, commit: 'abc1234', into: 'main' }))
    fleet({ members: { [lead.id]: lead }, ready })
    const item = await readyItem()
    await runAction(item, labels(item).indexOf('Merge'))
    fleet({ members: {}, ready: null })
    const merged = async () => (await list()).find((i) => i.key === 'merged:abc1234')
    assert.ok(await merged(), 'the project it was made in offers the undo')
    useApp.setState({ project: { ...project, id: 'q' } as any })
    assert.equal(await merged(), undefined, 'another project’s Inbox does not')
    useApp.setState({ project: project as any })
    const back = await merged()
    assert.ok(back, 'and coming back within the window offers it again')
    await runAction(back, labels(back).indexOf('Looks right'))
    assert.equal(await merged(), undefined)
  })

  test('“Open draft PR” says where the push goes and what goes along, and asks for the card and the branch it named', async () => {
    const asked: string[] = []
    const toasts: string[] = []
    let yes = false
    useApp.setState({ confirm: async (q: { body: string }) => (asked.push(q.body), yes), toast: (m: string) => void toasts.push(m) } as any)
    ipc.handle('fleet:openPr', () => ({ ok: true }))
    ipc.handle('fleet:beforePr', () => ({ into: 'main', to: ['https://one.invalid/r.git'], own: 0 }))
    fleet({ members: { [lead.id]: lead }, ready: { ...ready, head: 'abc', hasRemote: true } })
    const item = await readyItem()
    const press = () => runAction(item, labels(item).indexOf('Open draft PR'))
    await press()
    assert.equal(ipc.callsTo('fleet:openPr').length, 0)
    ipc.handle('fleet:beforePr', () => ({ into: 'dev', to: ['https://one.invalid/r.git', 'two.invalid:r.git'], own: 2 }))
    yes = true
    await press()
    assert.deepEqual(asked, [
      `Pushes ${ready.branch} to https://one.invalid/r.git. If the branch has no pull request yet, a draft into main is opened, with the team's summary as its description.`,
      `Pushes ${ready.branch} to https://one.invalid/r.git and two.invalid:r.git. If the branch has no pull request yet, a draft into dev is opened, with the team's summary as its description. 2 commits of your own that are not on origin go up with it.`
    ])
    assert.deepEqual(ipc.callsTo('fleet:openPr'), [['p', 'abc', 'dev']])
    assert.deepEqual(toasts, ['The branch is pushed and has its pull request.'])
    ipc.handle('fleet:beforePr', () => Promise.reject(new Error('Your checkout is not on a branch')))
    toasts.length = 0
    await press()
    assert.deepEqual([asked.length, toasts], [2, ['Your checkout is not on a branch']])
  })

  test('work inside what the charter allowed still merges with one click', async () => {
    fleet({ members: { [lead.id]: { ...lead, owns: ['src'] } }, ready, charter: coerceCharter({ understood: 'u', wontTouch: ['docs'] }, 'r') })
    const item = await readyItem()
    assert.equal(item.kind === 'ready' && item.review?.blocked, false)
    assert.equal(labels(item)[0], 'Merge')
    assert.equal(item.actions[0]?.primary, true)
  })
})

// ---------------------------------------------------------------- "Sent" means the agent will get it

describe('a message main did not take is never reported as sent', () => {
  let toasts: string[] = []
  beforeEach(() => {
    toasts = []
    useApp.setState({ toast: (t: string) => void toasts.push(t), confirm: async () => true } as any)
  })
  const press = async (kind: string, label: string) => {
    const item = (await list()).find((i) => i.kind === kind && labels(i).includes(label))
    assert.ok(item, `a ${kind} card with ${label}`)
    await runAction(item, labels(item).indexOf(label))
  }
  const ready = { leadId: lead.id, branch: 'fleet/x', summary: 'did it', commits: 2, files: ['src/a.ts'], at: 5 }

  for (const [taken, said] of [[true, 'Sent to Rowan'], [false, 'Rowan is not running, so nothing was sent.']] as const) {
    test(`a reply on a Ready card, ${taken ? 'taken' : 'refused'}`, async () => {
      ipc.handle('fleet:userMessage', () => taken)
      fleet({ members: { [lead.id]: lead }, ready })
      const item = (await list()).find((i) => i.kind === 'ready')
      const sent = item!.replyTo!.send('also cover the empty case')
      await new Promise((r) => setTimeout(r, 10))
      useCharter.getState().confirm()
      await sent
      assert.equal(ipc.callsTo('fleet:userMessage').length, 1)
      assert.deepEqual(toasts, [said])
    })
  }

  for (const [taken, said] of [[true, 'Asked Rowan for a status'], [false, 'Rowan is not running, so nothing was sent.']] as const) {
    test(`asking a silent member for a status, ${taken ? 'taken' : 'refused'}`, async () => {
      ipc.handle('fleet:userMessage', () => taken)
      // a card of its own for each run: a notice acted on is not shown again
      const quiet = { ...lead, id: `quiet-${taken}`, createdAt: Date.now() - 3 * 3600_000 }
      fleet({ members: { [quiet.id]: quiet } })
      await press('notice', 'Ask for a status')
      assert.deepEqual(toasts, [said])
      assert.equal((await list()).some((i) => i.key === `stalled:${quiet.id}`), !taken, taken ? 'acted on: the card goes' : 'nothing was sent: the card stays')
    })
  }

  test('a red CI card and a review card stay when their Lead did not get them, and go when it did', async () => {
    const { useCi } = await import('@/workbench/ciStore')
    const { useFeedback } = await import('@/workbench/prFeedback')
    const pr = { number: 3, title: 't', branch: 'feature', url: 'u', author: 'me', fork: false }
    const comments = [{ id: 'c1', kind: 'comment', author: 'bob', body: 'nit', createdAt: '2026-01-01T00:00:00Z', url: 'u' }]
    useCi.setState({ path: '/tmp/p', status: { ok: true, at: 1, branch: 'main', slug: 'o/r', runs: [], prs: [{ ...pr, isDraft: false, state: 'failing', checks: [{ name: 'test', state: 'failing', runId: 30 }] }] } } as any)
    const keys = async () => (await list()).filter((i) => i.kind === 'notice').map((i) => i.key.split(':')[0])
    useApp.setState((s) => ({ live: { [lead.id]: true }, settings: { ...s.settings, autoApprove: false } }))
    ipc.handle('ci:failedLog', () => ({ ok: true, log: 'boom' }))
    try {
      // the Lead owns the branch when the card is pressed; before that it is anybody's, which is when it shows
      const owned = () => fleet({ members: { [lead.id]: { ...lead, branch: 'feature' } } })
      const free = () => fleet({ members: { [lead.id]: lead } })
      for (const [name, label] of [['ci', 'Fix it'], ['review', 'Send to an agent']] as const) {
        if (name === 'review') {
          useCi.setState({ status: null } as any)
          useFeedback.setState({ result: { ok: true, at: 1, viewer: 'me', prs: [{ ...pr, comments }] } } as any)
        }
        for (const taken of [false, true]) {
          free()
          ipc.handle('fleet:fromGitHub', () => taken)
          const item = (await list()).find((i) => i.key.startsWith(`${name}:`))
          assert.ok(item, `the ${name} card is there`)
          owned()
          await runAction(item, labels(item).indexOf(label))
          free()
          assert.equal((await keys()).includes(name), !taken, `${name}, ${taken ? 'taken' : 'refused'}`)
        }
      }
    } finally {
      useCi.setState({ path: null, status: null } as any)
      useFeedback.setState({ result: null })
    }
  })

  test("an answer to a question that is gone says so, and tells the bar it was not sent", async () => {
    ipc.handle('fleet:answer', () => false)
    fleet({ members: { [lead.id]: lead }, asks: [{ id: 'a1', from: lead.id, question: 'which?', options: ['x'], at: 1 }] })
    const item = (await list()).find((i) => i.kind === 'ask')!
    assert.equal(await item.replyTo!.send('the second'), false)
    await press('ask', 'x')
    assert.deepEqual(toasts, Array(2).fill('That question is no longer waiting for an answer, so nothing was sent.'))
    ipc.handle('fleet:answer', () => true)
    assert.equal(await item.replyTo!.send('the second'), true)
    assert.equal(toasts.length, 2, 'the bar says it was sent, not this')
  })

  test('an answer to a Lead that has stopped is said to wait for it, not to have been sent', async () => {
    fleet({ members: { [lead.id]: lead }, asks: [{ id: 'a1', from: lead.id, question: 'which?', options: ['x'], at: 1 }] })
    const item = (await list()).find((i) => i.kind === 'ask')!
    assert.ok(item.kind === 'ask')
    useApp.setState({ live: { [lead.id]: true } })
    sayAnswered(item)
    useApp.setState({ live: {} })
    sayAnswered(item)
    assert.deepEqual(toasts, ['Sent to Rowan', 'Rowan has stopped. It gets your answer when you start it again.'])
  })

  test('discarding a team that is gone says nothing was discarded', async () => {
    ipc.handle('fleet:discard', () => false)
    await discardTeam('p', lead.id)
    assert.deepEqual(toasts, ['That team is no longer there, so nothing was discarded.'])
    ipc.handle('fleet:discard', () => true)
    await discardTeam('p', lead.id)
    assert.equal(toasts.length, 1)
  })
})

// ---------------------------------------------------------------- nothing is left waiting

test('a project closed lets every door still waiting at the gate go', async () => {
  const first = openGate(coerceCharter({ understood: 'a' }, 'a'))
  const second = openGate(coerceCharter({ understood: 'b' }, 'b'))
  clearGate()
  assert.deepEqual([await first, await second], [null, null], 'a promise nobody can answer any more is let go, not left hanging')
  assert.equal(useCharter.getState().pending, null)
  assert.deepEqual((await list()).map((i) => i.kind), [])
})

test('a team mirrored from the project just left shows nothing in this one', async () => {
  // fleet:state for the old project could land after the new one opened; its Ready card's buttons
  // would have paired that Lead and head with this project's id
  useFleet.setState({ state: { projectId: 'elsewhere', projectPath: '/tmp/other', members: { [lead.id]: { ...lead, projectId: 'elsewhere' } }, tasks: [], messages: [], asks: [], ready: { leadId: lead.id, branch: 'fleet/x', summary: 's', commits: 1, files: ['a'], at: Date.now(), head: 'abc' } } as any })
  const items = await list()
  assert.equal(items.filter((i) => i.kind === 'ready').length, 0)
})
