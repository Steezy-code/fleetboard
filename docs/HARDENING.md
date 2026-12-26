# Product hardening

This pass follows the path from a first goal to a reviewed result, with recovery and performance checks around it.

## Verification

Ready cards label the Lead's prose as **agent-reported**. Fleetboard's own completion checks record command, exit code, bounded output, time, and commit. A passing verdict requires the offered SHA, a clean worktree before and after the run, unchanged HEAD, and a successful process result. A dirty worktree or different SHA is explicitly unverified. The phone shows the same distinction.

The Ready card's **Run completion check** runs the charter's agreed command again in the integration worktree. It refuses a changed card or a branch that moved. A check does not make a worker's prose independently verified: worker rows say reported and merged. Merge remains a user decision, including when there is no observed check.

Merging, from a team's Ready card or a console's Finish, runs none of the repository's hooks, but git still runs the programs the repository's own configuration names for it: merge drivers, content filters (`clean`, `smudge`, `process`), and `gpg.program` when it is set to sign commits.

Checks can execute repository code, which agents may just have edited, so they run without the shell's credentials: a variable is withheld when its name contains, in any case, `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `CREDENTIAL`, `_AUTH` (unless it is followed by `OR` and that is not followed by `I`: `GIT_AUTHOR_NAME` is kept, `HTTP_AUTHORIZATION` is withheld), `API_KEY` or `APIKEY`, `ACCESS_KEY` or `PRIVATE_KEY`, or is `SSH_AUTH_SOCK` or `GPG_AGENT_INFO`. The Ready card, the plan and the phone name what was withheld ("Ran without: GH_TOKEN"), and so does a loop's note when its goal command fails, since a check that needs one will fail without it.

This goes by name only and is not a sandbox. A credential under any other name (`GITHUB_PAT`, `STRIPE_KEY`, `DB_PASS`, a password inside `DATABASE_URL`) still reaches the check, and a check can still use the network and read files, including credential files. On Linux and macOS the check runs in a login shell, whose profile would export the same names again, so the shell unsets them before the command. That has limits: a variable the profile marks readonly cannot be unset (bash runs the check with it still set; sh stops the check with an error), shells without POSIX `unset` semantics (csh/tcsh, nushell) are not covered, and if reading the login environment failed, names exported only by the profile are neither unset nor listed.

Cleanliness is sampled at the start and end; it is not proof that a test is meaningful.

Every completion check leaves a receipt in the Night log with its command, commit, result and the names of the variables withheld from it (up to the first 30, and how many there were), never what it printed. A completion check that was stopped is recorded as unverified. One cut off by quitting Fleetboard may leave none. A loop's goal command leaves no receipt.

## Integration capabilities

Claude Code, Codex and Gemini are labeled **Integrated**, with teams, prompt detection, native sessions, local usage, and read-only planning. Other catalog entries are **Terminal only**; launching a CLI does not claim validated orchestration. Shell has a separate label. These tiers describe Fleetboard's integration, not a guarantee that every installed CLI version is compatible. Existing recorded-session, flag and real-CLI tests remain the compatibility checks.

## Team tokens

Each team member calls the fleet server with a token of its own. For Claude Code, Codex and Gemini it is only in that console's environment: Claude's config file and Gemini's settings hold `${FB_MCP_TOKEN}`, which the CLI expands as it starts, and Codex is given the variable's name. For Gemini this rests on reading the published source of Gemini CLI 0.74.1; the real-CLI team test (`test/e2e/real/gemini-team.test.ts`) has not been run since the change.

Antigravity and Freebuff members still have the token in their own profile file under `agent-profiles/` (readable by the user only), because neither documents expanding variables in MCP headers.

This narrows who can pick up another member's token. It is not isolation: a process of the same user may be able to read another process's environment, and commands an agent runs may inherit its console's.

## Team rules

A rule made with **Allow for the team** is bound to the files that define the command (`package.json`, a Makefile, runner configs) in the folder where you allowed it, and it answers only for members whose files match. The folder compared is the one the console started in: a command the agent runs from a subfolder uses that folder's files, which are not compared. Allowing again on a card that says the files differ rebinds the rule to that member's current files, so members that still have the earlier ones are asked again.

Rules last until the window reloads or the team ends. Only the top-level files that define the command (and `.cargo/config.toml`) are compared: a script or a test that those files run can change without the rule asking again.

## Deleting folders that hold links

On Windows, dismissing a Gemini or Antigravity team member, and the end of a background run with Antigravity (planning, brainstorms, documents, handoffs and the like), could delete files of yours. Each had a home of its own with the folders of your `~/.gemini` linked into it (chats, history, Antigravity's conversations), and deleting that home emptied the folders behind the links, without an error. This was seen with Electron 44.9.3; the releases up to 0.2.1 have 44.9.0, which was not tried. Files directly in `~/.gemini`, such as the sign-in and the settings, were not touched. Gemini members have had such a home since the first Windows version (0.1.0-win.1, 2026-10-19), Antigravity since 2026-10-25, after 0.2.1. Deleting a skill or a profile that was a link or held one did the same to the folder behind it.

Fleetboard now takes out the link and leaves alone what it leads to. It has no copy of what was lost.

## First team

The dismissible **Your first team** guide follows goal, progress/blockers, and review/merge. Its draft button fills the command bar without starting an agent. Dismissal is saved per project. Advanced tools remain accessible in their existing places.

## IPC

`shared/ipc.ts` declares separate invoke/send/event surfaces. Both preload and the main boundary validate requests; main additionally accepts only the application's own top frame. Web tiles and child frames cannot invoke privileged handlers. The application renderer now uses Electron's sandbox.

`shared/ipc-contract.ts` and renderer `request()` provide inferred argument/result types for state, files, git, teams, process control, completion checks and recovery. The central state and console call sites use them. Legacy feature-specific channels still use `invoke<T>` and should migrate as they change; runtime checks supplement their existing handler checks. Unit tests require every registered channel to appear in the allowlist.

## Accessibility

Shared modals and confirmations announce their title and dialog role, contain keyboard focus, handle Escape at the top dialog, and restore focus to the invoker. Confirmation dialogs focus Cancel first. Switches announce their state and setting name; segmented buttons announce selection. Drawers have named close controls and toasts use a polite live region. This is a shared-component improvement, not a complete screen-reader audit of the canvas or every custom panel.

## Performance

`FB_E2E_HEADLESS=1 npm run bench` runs 20 and 50 real shell terminals. Other terminals emit output while the test pans/zooms and probes a terminal echo. After a two-second camera warmup, it samples eight seconds of p95/max animation-frame intervals, echo latency (including automation round trips/polling), and renderer JS heap. Set `FB_BENCH_OUT=/tmp/fleetboard-benchmark.jsonl` to retain JSON. Limits are 250 ms p95, 3 seconds echo, and 1 GiB JS heap; these are regression ceilings, not a 60 FPS claim. Run on an otherwise idle machine. The workload uses Bash and skips Windows.

Offscreen tile contents skip rendering with `content-visibility: hidden` plus overscan. Nodes remain mounted, so PTYs, subscriptions, and buffers stay alive; returning to the tile shows the ongoing session. Focused nodes always render. Console frames also skip React rerenders for scale changes that do not cross the click-to-focus threshold. The default E2E suite skips the opt-in benchmark.

The E2E runner now actually bypasses Xvfb when `FB_E2E_HEADLESS=1`, matching the documented workflow, and reports missing executables rather than silently failing.

## Recovery

Settings → Data offers timestamped snapshot selection, a preview, export/import, and explicit replacement. The current board is snapshotted before replacement, even inside the normal five-minute interval. Running consoles and an undismissed team prevent replacement; reused/expired preview tokens are refused. Restoring flushes/cancels pending saves before changing state.

Portable JSON contains board content and path references, not app settings or profile directories. Import and restore bind the board to the open repository, keep saved documents and project memory while clearing automation/workspace metadata and console account/command overrides, and make every console wait for a click. Newer schemas, invalid geometry and duplicate IDs are rejected. Assets are not bundled: images and external file references must be copied separately. Recovery does not roll back repository files or revive a running team.

## Review and local validation

The final review checked stale-commit evidence, worktree changes during checks, generated phone JavaScript, nested-dialog focus, recovery save ordering, import side effects, live-console/team protection, and offscreen terminal continuity. Regression tests cover these boundaries. A generated-script syntax error and dropping passive saved documents during import were found and fixed during review.

On Linux, with an Intel Core i5-5350U, the final steady-state benchmark measured:

| Terminals | p95 frame interval | Worst frame | Echo response | Renderer JS heap |
|---|---:|---:|---:|---:|
| 20 | 51 ms | 197 ms | 235 ms | 13 MiB |
| 50 | 95 ms | 918 ms | 224 ms | 25 MiB |

Both cases met the regression ceilings. The long worst frame remains a performance limitation; these figures do not imply smooth 60 FPS. The benchmark uses a controlled shell-output workload and headless Chromium, not 50 live model sessions. Windows and real authenticated agent compatibility were not exercised in this pass. Legacy IPC result types and custom canvas accessibility remain incremental work, as described above.

Validation completed: strict and standard typechecking, lint (existing advisory React warnings remain), production build, 805 passing unit tests with 25 skips, and both benchmark cases. A full E2E run passed 113 tests and exposed the phone-script issue; the subsequent 33-test targeted run passed 30 and exposed the HEAD/diff-panel issues. After those fixes, all 11 checks in the affected live-work and smoke files passed. The other targeted phone, recovery, offscreen, board, session, web and approval checks passed. No Windows or authenticated real-agent tests were run.
