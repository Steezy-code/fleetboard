# Trust, Speed, Proactive: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Fleetboard something you can leave agent teams running in unattended on Windows: close the remaining trust gaps, remove the known main-thread and re-render drags, and make the existing smart features act before being asked.

**Architecture:** No new processes, no new dependencies, no rewrite. Each phase extends a module that already owns the concern (`goal.ts`, `store.ts`, `usage.ts`, `helm/`). Every task ends in a test that fails without the change; each phase ends in a measured gate.

**Tech Stack:** Electron 44, TypeScript 7, React 19, zustand 5, node-pty, `node:test`, the CDP e2e harness, GitHub Actions (hosted Windows + Ubuntu).

**Spec:** There is no separate design doc; Luke opted to dive in on 2026-12-24. The "Decisions" section below is the spec. Background: `docs/engineering-audit.md` (§14 lists what is still partly done) and `docs/HARDENING.md`.

## Decisions

- "Team" means agent teams. Fleetboard stays one person, one machine, nothing uploaded.
- Order: Phase 1 Trust → Phase 2 Speed → Phase 3 Proactive. Each phase is one branch and one PR, and is shippable alone.
- Windows is the primary platform (it is where Luke runs it). Every phase gate runs on Windows.
- Hermes was considered and taken out by Luke on 2026-12-24.
- Proactive features reuse Oracle, the Inbox and the Night log. No new panels.

### Considered and left out

| Idea | Why not |
|---|---|
| OS sandbox for checks (bubblewrap, restricted job objects) | Large and per-OS; the env scrub in Task 1.2 removes the credentials, which is the realistic theft target. Add when a check has to run with network denied. |
| I/O worker thread for saves | Async writes with a per-file queue (Task 2.3) remove the stall with far less code. Add a worker if `JSON.stringify` of a board ever shows in the bench. |
| Splitting `fleet.ts` (1,699 lines) | Pure refactor with no user-visible gain; do it the next time a team feature needs that file. |
| Auto-update | README promises "nothing downloads or installs itself". |
| Crash reporting / telemetry | Breaks "nothing is uploaded". `~/.fleetboard/logs` already exists. |
| Multi-human collaboration | Out of scope by decision above. |

## Needs Luke (cannot be done by an agent)

1. **Code-signing certificate** for the Windows installer (Azure Trusted Signing is the cheap route). Until then SmartScreen warns. Task 1.6 adds everything that does not need the certificate.
2. **Gemini CLI** is not installed here, so Task 1.3's real-CLI check has to run wherever it is.

## Global Constraints

- Node >= 22 (`.nvmrc`); no new runtime or dev dependencies.
- Every commit passes: `npm run typecheck`, `npm run typecheck:strict`, `npm run lint`, `npm test`.
- A new IPC channel goes in `src/shared/ipc.ts` and `src/shared/ipc-contract.ts` and is called through `request()`; `UNTYPED_CHANNELS` never grows (`test/unit/ipc-contract.test.ts`).
- Tests are `test/unit/<name>.test.ts` with `node:test` + `node:assert/strict`; run one with `node --import ./test/support/register.mjs --test test/unit/<name>.test.ts`.
- Never weaken an approval path: nothing in this plan answers a prompt, merges, pushes or deletes on the user's behalf.
- UI copy follows the README's voice: plain sentences, no exclamation marks.
- Do not touch (audit §13.7): `writeDurable` semantics, `guardedIpc`/`trustedSender`, `localserver.ts`/`remote.ts` request checks, `sanitizeHtml`/`safeUrl`.
- Commit style matches `git log`: a sentence stating the behavior, e.g. "Checks run without the shell's tokens".

## Review Focus

1. A check that legitimately needs a scrubbed variable (e.g. `DATABASE_URL` is kept, `NPM_TOKEN` is not): the result must name what was withheld so the failure is explainable. → Task 1.2.
2. The app quits within the save debounce after a pan: the camera position must still be on disk at next launch. → Task 2.2.
3. Two saves of the same board overlap (async writes): the later snapshot must be the one on disk. → Task 2.3.
4. A proactive Oracle card appears while the user is typing in the command bar: it must not steal focus, and Enter must not run it. → Task 3.1.

---

## Phase 1: Trust

Branch `trust/windows-and-checks`.

### Task 1.1: Windows is verified, not assumed

Audit §14 lists M-12, M-13, L-10 as fixed but never run on Windows.

**Files:**
- Modify: `test/unit/suspend.test.ts`, `test/unit/platform.test.ts`
- Create: `test/e2e/windows-pause.test.ts`
- Modify: `.github/workflows/ci.yml:123` (add the new file to the "Windows end-to-end" step)

- [ ] **Step 1:** Run `npm test` on this Windows machine. Record pass/fail/skip counts in the PR description. Any failure is fixed first, by the systematic-debugging skill, before anything else in this plan.
- [ ] **Step 2: Failing tests (Windows-only, `{ skip: process.platform !== 'win32' }`).**
  - `suspend.test.ts` › `"suspend then resume in quick succession leaves the tree running"`: spawn `powershell -NoProfile -Command "while(1){Start-Sleep -Milliseconds 100}"`, call `suspendTree(pid,'suspend')` and `suspendTree(pid,'resume')` without awaiting the first, await both, then assert every thread of the process reports a wait reason other than `Suspended` (via `Get-Process -Id <pid> | % Threads`).
  - `suspend.test.ts` › `"a process older than its recorded parent is not suspended"`: real PIDs; assert `treeOf` output passed to the PowerShell side excludes it.
  - `platform.test.ts` › `"an argument cmd.exe would expand is refused end to end"`: launch through the real cmd fallback with `%USERNAME%` in a prompt arg and assert it throws before spawn.
- [ ] **Step 3:** `windows-pause.test.ts`: one console running a counting loop; Pause; assert output stops within 2 s; Resume; assert it continues; close the console; assert no child PID survives.
- [ ] **Step 4:** Fix whatever these expose in `src/main/suspend.ts` / `src/main/platform.ts`.
- [ ] **Step 5:** Run on Windows: all four pass. Commit.

### Task 1.2: Checks run without the shell's credentials

A check (`npm test`) runs code agents just edited, with the full login environment (`src/main/goal.ts:53`).

**Files:**
- Modify: `src/main/goal.ts`, `src/main/live.ts` (pass `withheld` through `CheckRun`), `src/shared/live.ts` (type), the Ready card and plan row that render a `CheckRun`
- Test: `test/unit/goal-check.test.ts`

**Interfaces:**
- Produces: `export function checkEnv(env: Record<string, string>): { env: Record<string, string>; withheld: string[] }` in `goal.ts`; `GoalCheck.withheld?: string[]`; `CheckRun.withheld?: string[]`.

- [ ] **Step 1: Failing tests.**

```ts
test('checkEnv withholds credentials and keeps the rest', () => {
  const r = checkEnv({ PATH: '/bin', DATABASE_URL: 'x', GH_TOKEN: 'a', ANTHROPIC_API_KEY: 'b', AWS_SECRET_ACCESS_KEY: 'c', NPM_CONFIG__AUTH: 'd', FB_MCP_TOKEN: 'e', SSH_AUTH_SOCK: '/s', MY_PASSWORD: 'f' })
  assert.deepEqual(Object.keys(r.env).sort(), ['DATABASE_URL', 'PATH'])
  assert.deepEqual(r.withheld.sort(), ['ANTHROPIC_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'FB_MCP_TOKEN', 'GH_TOKEN', 'MY_PASSWORD', 'NPM_CONFIG__AUTH', 'SSH_AUTH_SOCK'])
})
test('a check cannot read a withheld variable', async () => { /* runGoalCheck with a command that prints GH_TOKEN; tail is empty of the value; result.withheld includes 'GH_TOKEN' */ })
```

- [ ] **Step 2:** Run; both fail.
- [ ] **Step 3:** Implement `checkEnv`. Withheld when the name matches `/(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|_AUTH|API_?KEY|ACCESS_KEY|PRIVATE_KEY)/i` or is `SSH_AUTH_SOCK`/`GPG_AGENT_INFO`. Use it at the spawn in `runGoalCheck`. Mark with `// ponytail: name-pattern scrub, not a sandbox; a check can still reach the network and read files. Upgrade path: OS sandbox behind a capability probe.`
- [ ] **Step 4:** Render: where a check result shows, add one muted line "Ran without: GH_TOKEN, NPM_TOKEN" when `withheld` is non-empty. Same line on the phone page (`remote-page.ts`).
- [ ] **Step 5:** Run unit + `npm run test:e2e:one -- test/e2e/live-work.test.ts`. Update `docs/HARDENING.md` "Verification" paragraph (it currently says checks run as before). Commit.

### Task 1.3: No team token on disk for Gemini

Audit M-6 left Gemini's bearer token in `gemini-homes/<id>/.gemini/settings.json`. Gemini CLI expands `${VAR}` in `settings.json` strings.

**Files:**
- Modify: `src/main/gemini-home.ts` (`geminiTeamHome`), `src/main/fleet.ts:412-418`
- Test: `test/unit/gemini-home.test.ts`

- [ ] **Step 1: Failing test** `"the member's token is not written to the Gemini home"`: call `geminiTeamHome('m1', { url, token: 'SECRET123' }, env)`; read every file under the returned home; assert none contains `SECRET123` and `settings.json`'s fleet header is exactly `Bearer ${FB_MCP_TOKEN}`.
- [ ] **Step 2:** Implement; set `env.FB_MCP_TOKEN = memberToken(m.id)` in the Gemini branch of `fleetLaunch`, as the Claude and Codex branches already do.
- [ ] **Step 3:** Real-CLI check (needs Gemini; see "Needs Luke" 2): `FLEETBOARD_REAL_GEMINI=$(which gemini) npm run test:e2e:one -- test/e2e/real/gemini-team.test.ts`. If Gemini does not expand the header, revert this task and record that in audit §14; do not ship an untested auth change.
- [ ] **Step 4:** Antigravity/Freebuff (`agent-profile.ts:42`) keep the token in their profile file: neither documents header expansion. Leave as is and say so in `docs/HARDENING.md`. Commit.

### Task 1.4: Every path-taking handler is confined, proven by a source test

**Files:**
- Create: `test/unit/handlers-confined.test.ts`

- [ ] **Step 1:** Write the invariant test in the style of `test/unit/html-safety.test.ts`: read every `src/main/*.ts`; for each `ctx.ipc.handle('<channel>', (_e, ...params) =>` whose parameter list contains a name in `cwd|dir|root|file|path|folder|projectPath`, assert the handler body (to the matching closing of the arrow) contains `allowedPath(` or `validCwd(` or the channel is in an `EXEMPT` map whose values are a one-line reason.
- [ ] **Step 2:** Run. Each failure is either a real gap (fix it with `allowedPath`, add a case to `test/unit/fsops-confine.test.ts`) or an exemption with a written reason. Expected exemptions: handlers that only take paths under `dirs.root` they build themselves.
- [ ] **Step 3:** Commit.

### Task 1.5: Typed IPC for the three riskiest areas

81 of 116 invoke channels are untyped (`test/unit/ipc-contract.test.ts:33`).

**Files:**
- Modify: `src/shared/ipc-contract.ts`, `src/shared/ipc.ts`, every renderer call site of `fs:*`, `git:*`, `fleet:*`
- Test: `test/unit/ipc-contract.test.ts`

- [ ] **Step 1:** Lower the ratchet in the test from `<= 81` to `<= 40`. Run; fails.
- [ ] **Step 2:** For each `fs:*`, then `git:*`, then `fleet:*` channel: add its `[args, result]` to `IpcContract` using the handler's real types, remove it from `UNTYPED_CHANNELS`, replace `invoke<...>('x', ...)` with `request('x', ...)`. One commit per area. Type errors this surfaces are fixed at the call site, never with `any`.
- [ ] **Step 3:** If fewer than 41 channels remain untyped, set the ratchet to the exact count. Run typecheck (both), unit, e2e. Commit.

### Task 1.6: Release provenance and a signing slot

**Files:**
- Modify: `.github/workflows/release.yml`, `README.md` (Windows section)

- [ ] **Step 1:** Add `actions/attest-build-provenance` (pinned to a SHA, like every other action here) for the installer, with `permissions: id-token: write, attestations: write` on that job only.
- [ ] **Step 2:** Add the signing step guarded by `if: ${{ vars.SIGNING_ENABLED == 'true' }}` (a repository variable; `secrets` cannot be read in an `if`) so the workflow is ready the day a certificate exists. No certificate, no signing; the README keeps its SmartScreen note and gains one line: `gh attestation verify Fleetboard-Setup-<version>.exe --repo Steezy-code/fleetboard`.
- [ ] **Step 3:** Verify with a pre-release tag `v0.2.2-win.1`: the release has the installer, `SHA256SUMS.txt` and an attestation; `gh attestation verify` passes. Commit.

### Task 1.7: "Untested CLI version" is shown, not discovered

Prompt detection reads third-party TUIs; a CLI update can silently break approvals (audit §13.3 risk 2).

**Files:**
- Modify: `src/shared/capabilities.ts`, `src/main/agents.ts` (version probe), the console header chip component
- Test: `test/unit/capabilities.test.ts`

**Interfaces:**
- Produces: `export const TESTED: Record<string, string>` (agent id → highest `major.minor` the recorded casts and real-CLI suites were run against) and `export function versionState(id: string, installed: string | null): 'tested' | 'newer' | 'unknown'`.

- [ ] **Step 1: Failing tests:** `versionState('claude','2.1.310') === 'tested'` when `TESTED.claude === '2.1'`; `'2.2.0'` → `'newer'`; `null` → `'unknown'`; a non-integrated id → `'unknown'`.
- [ ] **Step 2:** Implement. `agents.ts` runs `<bin> --version` once per launch per integrated CLI (it already probes PATH) and sends the result with the agent list.
- [ ] **Step 3:** UI: when `'newer'`, the console header and its Inbox approval cards show a chip "Newer than tested" with the title "Fleetboard was checked against <TESTED>. Read the terminal before approving." Nothing is blocked.
- [ ] **Step 4:** `test/unit/agent-flags.test.ts` already runs against installed CLIs: add an assertion that fails when the installed integrated CLI is newer than `TESTED`, with the message "re-record casts, then bump TESTED". That makes the bump a deliberate act. Commit.

### Phase 1 gate

- [ ] On Windows: typecheck ×2, lint, `npm test`, build, `test/e2e/windows.test.ts`, `smoke.test.ts`, `windows-pause.test.ts` all green.
- [ ] `npm run test:linux` green (Docker).
- [ ] Update audit §14: M-6, M-15, L-4 rows reflect the new state.
- [ ] Open the PR; request review with the requesting-code-review skill.

---

## Phase 2: Speed

Branch `speed/camera-saves-usage`. Rule: measure, change one thing, measure again. A task that does not move its number is reverted.

### Task 2.1: A benchmark that runs where the app runs

`npm run bench` uses Bash and skips Windows (`docs/HARDENING.md`).

**Files:**
- Modify: the benchmark test under `test/e2e/` (the file `scripts/test-e2e.mjs --benchmark` selects), `docs/HARDENING.md`

- [ ] **Step 1:** Make the output workload shell-agnostic: on Windows the consoles run `powershell -NoProfile -Command "while(1){Get-Date -Format o; Start-Sleep -Milliseconds 50}"`; on POSIX the existing loop.
- [ ] **Step 2:** Add three measurements to the JSON line: `saveMs` (p95 duration of `store:saveProject` in main, timed around the handler), `savesDuringPan` (count of saves during the 8 s sample), `startupMs` (process start to first board paint; the harness already knows both moments).
- [ ] **Step 3:** Run 20 and 50 terminals on this machine, three times each, idle machine. Commit the median as the "before" table in `docs/HARDENING.md`. These are the numbers Tasks 2.2–2.4 must beat.

### Task 2.2: Panning does not save or re-render the app

`setCamera` writes into the persisted project (`src/renderer/src/state/store.ts:616`), so each pan frame re-renders every `s.project` selector and queues a save.

**Files:**
- Modify: `src/renderer/src/state/store.ts`, `src/renderer/src/board/Board.tsx`, other components selecting the whole project only to read the camera
- Test: `test/unit/board-save.test.ts`

**Interfaces:**
- Produces: store field `cameras: Record<string /* workspace id */, Camera>`; selector `cameraOf(wsId): Camera`; `function withCameras(p: Project, cameras: Record<string, Camera>): Project` (pure, used at save time).

- [ ] **Step 1: Failing tests.**
  - `"setCamera does not change the project object"`: `const before = useApp.getState().project; setCamera({ x: 5 }); assert.equal(useApp.getState().project, before)`.
  - `"setCamera alone saves once, two seconds after the last move"`: with fake timers, 60 `setCamera` calls over 1 s → zero `store:saveProject` at 1.5 s after the last, exactly one at 2.1 s, and its payload's active workspace camera equals the last value.
  - `"a board change saves the current camera with it"`: `setCamera` then `addNode` → the 350 ms save carries the new camera.
  - Review Focus 2, `"quitting right after a pan keeps the camera"`: `setCamera`, then the quit-flush path (`app:confirmQuit` handler) → the flushed project has the new camera.
- [ ] **Step 2:** Implement: `cameras` initialised from the project at load and on restore/import; `setCamera` writes only `cameras`; every path that calls `request('store:saveProject', p)` passes `withCameras(p, get().cameras)`; a camera-only change schedules a 2000 ms trailing save.
- [ ] **Step 3:** Replace camera reads from `ws.camera` in `Board.tsx` (lines 90, 132, 171, 253, 303, 308) and elsewhere with `cameraOf`. `Board` selects `nodes`, `groups`, `wires`, `ink` separately instead of the whole project.
- [ ] **Step 4:** Bench. Required: `savesDuringPan` ≤ 5 (was one per debounce window) and p95 frame at 50 terminals no worse than before. Run `test/e2e/board*.test.ts`, `recovery.test.ts`, `motion.test.ts`. Commit.

### Task 2.3: Board saves stop blocking the main process

`saveProject` in `src/main/store.ts` pretty-prints, writes and fsyncs synchronously on the thread carrying terminal output.

**Files:**
- Modify: `src/main/paths.ts`, `src/main/store.ts`
- Test: `test/unit/atomic-write.test.ts`, `test/unit/store-save-bookkeeping.test.ts`

**Interfaces:**
- Produces: `export function writeDurableAsync(file: string, data: string, mode?: number): Promise<void>` in `paths.ts` (same tmp + fsync + rename steps via `fs.promises`; calls for the same `file` run strictly in order, and a call queued behind a newer one for the same file is dropped); `export function flushWrites(): void` (synchronously completes anything queued, using the existing `writeDurable`; called from the quit path).

- [ ] **Step 1: Failing tests.**
  - Review Focus 3, `"overlapping saves leave the last one on disk"`: fire `writeDurableAsync(f,'1')`, `('2')`, `('3')` without awaiting; await all; file reads `'3'`; no `.tmp` remains.
  - `"flushWrites puts a queued save on disk before returning"`.
  - `"a failed async write rejects and leaves the previous file intact"`.
- [ ] **Step 2:** Implement with a `Map<string, { running: Promise<void>; next?: string }>`. `// ponytail: stringify still runs on main; move to a worker only if saveMs shows it.`
- [ ] **Step 3:** `saveProject` uses `writeDurableAsync` with compact JSON (`pretty: false`); snapshots and `app.json` keep the sync path (small, rare). The quit handshake calls `flushWrites()` before exit. Board files stay readable by `loadProject` (compact JSON parses the same).
- [ ] **Step 4:** Bench: `saveMs` p95 must drop by at least half. Run `store-*.test.ts`, `recovery.test.ts`, `portable-board.test.ts`, e2e `smoke` and `sessions`. Commit.

### Task 2.4: The usage cache stops growing with history

`usage-cache.json` holds every event ever (`src/main/usage.ts:73-150`).

**Files:**
- Modify: `src/main/usage.ts`
- Test: `test/unit/usage.test.ts`

**Interfaces:**
- Produces: `FileEntry.daily?: Record<string /* YYYY-MM-DD */, Record<string /* model */, [input: number, output: number, cacheCreate: number, cacheRead: number]>>`; `export function fold(entry: FileEntry, now: number): FileEntry` (events older than 35 days move into `daily`); `CACHE_VERSION = 5`.

- [ ] **Step 1: Failing tests.**
  - `"fold keeps totals"`: an entry with events at 1, 40 and 100 days old → after `fold`, `events.length === 1`, and the all-time total computed from `events + daily` equals the total before.
  - `"fold is idempotent"`.
  - `"limits() windows are unaffected"`: session and week windows computed before and after `fold` are deep-equal (they only look back 7 days).
  - `"a v4 cache is discarded and rebuilt"`.
- [ ] **Step 2:** Implement; call `fold` on each entry in `saveCache` before writing. The report code that sums all-time reads `daily` too. 35 days because the longest window any UI shows is 30.
- [ ] **Step 3:** Verify on Luke's real data: note `usage-cache.json` size before, launch, wait one save cycle (5 min), note size after and that the Usage panel's totals are unchanged. Record both sizes in the PR. Commit.

### Phase 2 gate

- [ ] "After" table in `docs/HARDENING.md` next to "before", same machine, median of three. Worst frame at 50 terminals is reported honestly even if it did not improve.
- [ ] If `startupMs` > 2000: profile once (`--trace-startup` is unavailable under fuses in a packaged build; use the dev build) and file the top cause as a follow-up task. Do not guess-optimise.
- [ ] Full unit + e2e on Windows and `npm run test:linux`. Update audit §14 rows M-10, M-11, M-14. PR.

---

## Phase 3: Proactive

Branch `feat/proactive`. Everything here surfaces through the existing Oracle card, Inbox and Night log. One setting gates the phase: Settings › Planning › **Oracle speaks first** (on / off, default on).

### Task 3.1: Oracle notices, the user decides

Today Oracle answers when asked. It already has the signals (`boardContext`, CI state, review comments, the sweep).

**Files:**
- Create: `src/renderer/src/voice/helm/notice.ts`
- Modify: `src/renderer/src/voice/helm/helm.ts` (`showHelm` gains `source: 'notice'`), `src/renderer/src/voice/helm/HelmCard.tsx`, `src/renderer/src/engine/engines.ts` (start the watcher), `SettingsPanel.tsx`
- Test: `test/unit/helm-notice.test.ts`

**Interfaces:**
- Produces: `export interface Signal { key: string; kind: 'stuck' | 'idle-with-plan' | 'conflict' | 'spend' | 'ci-red-unowned'; consoleIds: string[]; detail: string }`; `export function signals(now: number, snap: NoticeSnapshot): Signal[]` (pure; `NoticeSnapshot` is the plain data it needs: console statuses with `since`, team plan rows, per-worktree changed files, spend vs limit, CI state); `export function nextNotice(sigs: Signal[], shown: Record<string, number>, now: number): Signal | null`.

Rules, exact values:
- `stuck`: a console "working" with no new output for 10 min, or the same error line 3 times in its last 200 lines.
- `idle-with-plan`: every team member "ready" for 3 min while the plan has an unstarted task.
- `conflict`: two live worktrees of one team have changed the same file (from `git status --porcelain` per worktree, already polled by `live.ts`).
- `spend`: a console at 80% of its spend limit.
- `ci-red-unowned`: default-branch CI red for 5 min with no fixer console.
- One notice at a time; a given `key` is shown at most once per 30 min; never while the command bar has text or an Inbox card is in front.

- [ ] **Step 1: Failing tests,** one per rule with its boundary (9 min 59 s → none, 10 min → `stuck`), plus: `nextNotice` returns `null` for a key shown 29 min ago and the signal at 31 min; Review Focus 4, `"a notice does not take the Enter key"`: with a notice card showing and an empty bar, `primaryIndex()` is `null`, so Enter runs nothing.
- [ ] **Step 2:** Implement `signals`/`nextNotice` as pure functions; a 30 s interval in `engines.ts` builds the snapshot and calls them. No model call is made to decide whether to speak: rules only, so this costs zero tokens. `// ponytail: fixed thresholds; make them settings only when someone asks.`
- [ ] **Step 3:** The card: a notice renders in the Oracle card with a muted "Oracle noticed" label, the detail line, and up to two routes built from existing `HelmOption` kinds (`send` "Ask it what is blocking", `actions` "Pause both", `panel` "Open CI"). It never auto-runs (`autoSafe` returns false for `source === 'notice'`), never takes focus, and has a "Not now" that records the key.
- [ ] **Step 4:** Every notice shown is written to the Night log with what was offered and what the user chose.
- [ ] **Step 5:** e2e `test/e2e/notice.test.ts`: a scripted console that prints the same error three times → the card appears; typing in the bar hides it; Enter on an empty bar does nothing; "Not now" suppresses it. Commit.

### Task 3.2: The Ready card says what deserves a second look

`shared/mergeReview.ts` already summarises a merge. Add risk flags computed from the diff, no model involved.

**Files:**
- Modify: `src/shared/mergeReview.ts`, the Ready card component, `src/main/remote-page.ts`
- Test: `test/unit/merge-review.test.ts`

**Interfaces:**
- Produces: `export type RiskFlag = 'tests-removed' | 'tests-skipped' | 'check-definition-changed' | 'lockfile-only-dep' | 'large-deletion' | 'secrets-like' | 'ci-config-changed'`; `export function riskFlags(files: { path: string; added: number; removed: number; patch?: string }[]): { flag: RiskFlag; file: string; why: string }[]`.

- [ ] **Step 1: Failing tests,** one per flag with a minimal patch: a deleted `*.test.ts`; an added `.skip(`/`xit(`/`@pytest.mark.skip`; a change to `package.json` `scripts`, `Makefile`, or `*.config.*`; a lockfile change with no manifest change; a file with > 200 lines removed and < 20 added; an added line matching the audit's secret patterns; any change under `.github/workflows/`. And `"a plain feature diff raises nothing"`.
- [ ] **Step 2:** Implement (reuse `definitionFingerprint`'s file list from `src/main/teamrules.ts` for `check-definition-changed`, so "what defines a check" has one source).
- [ ] **Step 3:** Ready card: flags render above the file list as "Worth a look" rows, each linking to that file's diff. No flag blocks Merge. Phone page shows the same rows. Commit.

### Task 3.3: Brainstorm ideas carry their evidence

Make the existing Brainstorm card more trustworthy rather than adding another brainstorm mode.

**Files:**
- Modify: `src/renderer/src/voice/helm/brainstorm.ts`, the Brainstorm card component
- Test: `test/unit/brainstorm.test.ts`

- [ ] **Step 1: Failing tests:** each panelist prompt asks for `evidence: { file: string; line?: number }[]` per idea; the merge step keeps the union of evidence for merged duplicates; an idea whose every cited file does not exist in the repo is marked `unverified: true`; ideas with evidence sort above unverified ones at equal score.
- [ ] **Step 2:** Implement; existence is checked through the existing typed `fs:` channel, so it is confined like every other read.
- [ ] **Step 3:** Card: each idea shows up to three clickable `file:line` chips; unverified ideas show "No file cited" in muted text. Commit.

### Task 3.4: The first five minutes

"Simple, yet intuitive": the app has many surfaces. Do not add a tour; make the empty board do the teaching.

**Files:**
- Modify: the empty-board component, `src/main/starter.ts`, the first-team guide (`docs/HARDENING.md` "First team")
- Test: `test/unit/first-run.test.ts`, `test/e2e/first-run.test.ts`

- [ ] **Step 1: Failing tests:** on a board with no nodes, exactly three things are offered and nothing else: the command bar with up to three repo-derived goals (exists), "Open a terminal", "What can this do?" (asks Oracle with a fixed prompt). When no integrated CLI is on PATH, the first item is replaced by the install line for Claude Code and a "Check again" button; when a CLI is installed but `--version` fails, it says which and why.
- [ ] **Step 2:** Implement. Remove any other empty-state affordances that duplicate the three.
- [ ] **Step 3:** Run the e2e at 1280×720 and 1920×1080; take screenshots (`E2E_SHOTS`) and attach to the PR. Commit.

### Phase 3 gate

- [ ] Unit + e2e on Windows, `npm run test:linux`.
- [ ] One hour of real use with "Oracle speaks first" on and a real team running: count notices shown, acted on, dismissed. If more than half were dismissed, raise the thresholds before merging; put the counts in the PR.
- [ ] README: "Oracle and playbooks" gains a short "Oracle speaks first" paragraph with the five rules and how to turn it off. PR.

---

## After all three

- [ ] Run `/code-review` on each PR before merge; run `ponytail:ponytail-debt` once at the end and list every `ponytail:` comment this plan added in `docs/HARDENING.md` so the shortcuts are tracked.
- [ ] Bump to `0.3.0`, tag, confirm the release has installer, checksums and attestation.
