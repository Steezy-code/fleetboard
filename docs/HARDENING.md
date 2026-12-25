# Product hardening

This pass follows the path from a first goal to a reviewed result, with recovery and performance checks around it.

## Verification

Ready cards label the Lead's prose as **agent-reported**. Fleetboard's own completion checks record command, exit code, bounded output, time, and commit. A passing verdict requires the offered SHA, a clean worktree before and after the run, unchanged HEAD, and a successful process result. A dirty worktree or different SHA is explicitly unverified. The phone shows the same distinction.

The Ready card's **Run completion check** runs the charter's agreed command again in the integration worktree. It refuses a changed card or a branch that moved. A check does not make a worker's prose independently verified: worker rows say reported and merged. Merge remains a user decision, including when there is no observed check.

Merging, from a team's Ready card or a console's Finish, runs no hooks, neither from a hooks folder nor named in a git config (git 2.54 and later), but git still runs the programs the repository's own configuration names for it: merge drivers, content filters (`clean`, `smudge`, `process`), and `gpg.program` when it is set to sign commits.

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

## Morning sweep

The sweep runs git in repositories that nobody has opened in Fleetboard, so no program that a repository names may run there. It reads the repository's own git config first, which runs nothing. Where a setting names a program (a filter, a credential helper, an ssh command and the like), the sweep leaves the repository alone and its row says why. Two things do not count: git-crypt's own filter, and `filter.lfs.*`, because the sweep switches that filter off. Programs named in your own git config still run, except the filter `lfs`.

- **Files in Git LFS.** The sweep never starts git-lfs, which takes programs from a repository's settings in ways the check cannot see. Without it git calls LFS files changed that are not: some in a fresh clone and all in a copied folder, until your own git has looked at them. So the sweep compares those files with their pointers itself, first the size and then the SHA-256. It reads up to 512 MB in each repository, about a second's worth, and counts 512 KB more for each file. Files beyond that are not counted as changed, and the row says how many there are: "2 Git LFS files not checked for changes: too much to read in a sweep". A pointer written with an extension of git-lfs does not say what the file itself is, so such a file can show as changed.
- **What that costs.** One sweep of one repository, before and after, on Windows: 0.4 s both times once your own git has looked at it. A fresh clone with 360 MB in 60 files took 1.4 s and takes 2.7 s, a copied folder of it 1.9 s and 2.1 s, and a copied folder with 3,000 small files 5.3 s and 1.7 s, with 1,017 of them compared. Most of it is git reading the files. A copied folder with 3 GB is still too much for git's 8 seconds, and its row says that git timed out.
- **Fetch remotes** uses only the kinds of address that are git's own: `file`, `git`, `http`, `https` and `ssh`. An `ftp://` remote is refused, and so is one that needs a helper of your own, unless you set `GIT_ALLOW_PROTOCOL` yourself. Without a fetch git may use no address at all.
- **Known limit.** A repository's config can name a file on a network share (`include.path = //host/...`, `core.excludesFile`, or a `.git` file that points there). Git opens it at nearly every call, the check itself included, and Windows may offer your login to that host. Any git command in that folder does the same.

## IPC

`shared/ipc.ts` declares separate invoke/send/event surfaces. Both preload and the main boundary validate requests; main additionally accepts only the application's own top frame. Web tiles and child frames cannot invoke privileged handlers. The application renderer now uses Electron's sandbox.

`shared/ipc-contract.ts` and renderer `request()` provide inferred argument/result types for state, files, git, teams, process control, completion checks and recovery. The central state and console call sites use them. Legacy feature-specific channels still use `invoke<T>` and should migrate as they change; runtime checks supplement their existing handler checks. Unit tests require every registered channel to appear in the allowlist.

## Accessibility

Shared modals and confirmations announce their title and dialog role, contain keyboard focus, handle Escape at the top dialog, and restore focus to the invoker. Confirmation dialogs focus Cancel first. Switches announce their state and setting name; segmented buttons announce selection. Drawers have named close controls and toasts use a polite live region. This is a shared-component improvement, not a complete screen-reader audit of the canvas or every custom panel.

## Performance

`npm run bench` runs 20 and 50 real shell terminals (on Linux without Xvfb, `FB_E2E_HEADLESS=1 npm run bench`). Other terminals emit output while the test pans/zooms and probes a terminal echo. After a two-second camera warmup, it samples eight seconds of p95/max animation-frame intervals, echo latency (including automation round trips/polling), and renderer JS heap. Set `FB_BENCH_OUT=/tmp/fleetboard-benchmark.jsonl` to retain JSON. Limits are 250 ms p95, 3 seconds echo, and 1 GiB JS heap; these are regression ceilings, not a 60 FPS claim. Run on an otherwise idle machine. The consoles run a Bash loop on POSIX and a PowerShell one on Windows, where sampling starts five seconds after every terminal has printed.

The JSON line also has:

- `startupMs`: from starting the process to the first painted board. The profile is new each time, and the harness connecting to the window and opening the project are in it.
- `savesDuringPan`: board saves during the eight sampled seconds.
- `saveMs` and `saveMedianMs`: p95 and median time main spends inside `saveProject`, not counting receiving and checking the board, over at least 100 saves made one after another once the frames, echo and heap are measured. On Windows the terminals still print meanwhile; on POSIX their loop may have ended. Main prints them only under `FB_BENCH=1`, which the runner sets.
- `rendersDuringPan`: what React renders over 480 camera steps, one in each frame: `commits`, `total` component renders, and the count for each component in `by` (`anonymous` is the shared body of every icon). `rendersAtRest` is the same over 480 frames with the camera still. A component that runs and leaves its output unchanged is not counted; it shows only as a commit. The counting comes last, so it is in none of the other figures, and goes per step rather than per second, so a busy machine does not change them much. The app has no code for this; the benchmark watches React's finished tree.
- `hostLoadBefore`: how busy all cores were in the three seconds before the app started. For 50 terminals that includes whatever is left of closing the 20.

### Before the speed work (Windows, 2026-12-24)

Median of five runs, lowest to highest in brackets. Three were planned; p95 frames at 50 terminals differed by 27% across them, so two more were run.

| Terminals | p95 frame interval | Worst frame | Echo response | Renderer JS heap | Save p95 | Save median | Saves during pan | Start to board |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 20 | 17.6 ms (16.1–19.7) | 28.8 ms (22.6–61.0) | 528 ms (520–652) | 19 MiB (14–24) | 4.8 ms (4.0–5.3) | 2.7 ms (2.5–3.1) | 0 (0–0) | 1694 ms (1631–1958) |
| 50 | 28.4 ms (22.3–30.3) | 49.6 ms (32.6–54.2) | 570 ms (534–682) | 33 MiB (25–40) | 5.3 ms (4.5–7.5) | 3.2 ms (3.1–3.5) | 0 (0–0) | 1677 ms (1600–2048) |

To reproduce: `npm run bench`, five times, and take the median of each figure.

Machine: AMD Ryzen 7 5800X (8 cores, 16 threads), 32 GB RAM, GeForce RTX 4070 Ti, 2560×1440 at 165 Hz and 125% scale, Windows 11 Home 26H2 (build 26300.10251), Electron 44.9.3, PowerShell 7.7.1 consoles, which load the user's own PowerShell profile. The printing loop runs in a Windows PowerShell 5.1 nested in each of them, without a profile.

- The machine was not idle. The user's own programs stayed open, Roblox Studio among them, and `hostLoadBefore` was 17–56%. A change in p95 frames or save p95 smaller than the ranges above is not evidence of anything; the save median is the steadiest of the save figures.
- The window was on screen, as a user has it. Off screen (`FB_E2E_HEADLESS=1`) measured the same within the noise: p95 of 16.1 and 19.1 ms at 20 terminals and 21.9 and 24.4 ms at 50, against 17.7 and 21.8 ms and 23.0 and 22.3 ms on screen, in alternating runs.
- No save happens during the pan because each camera frame puts the 350 ms save delay off again. The save comes once the camera stops.
- Echo response includes the pause the app leaves between typing a line and pressing Enter.

### Measured, not changed: the camera in the board's state

A camera step writes the camera into the open project, so everything that selects the whole project renders again. The plan was to keep cameras apart from the project. The counts say it would win very little, so it was not done. At 50 terminals, 480 camera steps with zoom, three runs:

| Rendered | Times | Why |
|---|---:|---|
| All components | 8,388 (8,388–8,575) | about 17 a step; none in 480 frames with the camera still |
| `Board`, `InkLayer`, `Minimap`, `ZoomControl` | 480 each | they draw the camera: the world's transform, the ink's, the view box, the percentage |
| The four icons in `ZoomControl` | 3,840 | two components each, 480 times; they render with the percentage beside them, though they do not change |
| `WirePreview` | 480 | a child of `Board`; draws nothing unless the connector is armed |
| `FocusBar` | 480 | selects the workspace; draws nothing outside focus mode |
| Console tiles, all 50 together | 98 (98–109) | a tile renders when it goes off screen or comes back, not on each step |

- About 4,800 of the 8,388 (57%) do not need the camera. 3,840 are the icons: small static SVGs, which moving the camera out of the project would not have stopped, because the percentage beside them still changes. The other 960 (11%) are `WirePreview` and `FocusBar`, which return nothing. Those are the most it could have stopped.
- A separate probe with 50 idle shells timed `setCamera` until React's microtasks had finished: a median of 1.4–1.6 ms with zoom and 1.2 ms without, p95 at most 2.8 ms. It did not measure later animation-frame, observer and timer callbacks, terminal drawing, style, layout, paint or compositing. The p95 frame with 50 printing terminals was 22.6–25.6 ms in these runs, so about 1.5 ms of it is accounted for, and what takes the rest is not known from this.
- The memory, knowledge, code, Markdown and documents panels do render on each step if the camera moves while one is open. In the same probe a step then took 1.0–1.4 ms, against 0.8–1.6 ms with the other panels and drawers. The panels had little in them: a large open file or a long memory list was not measured.
- Against that, the camera would live in two places, and each save, restore, import and switch would have to put them together or lose the view.

### On Windows a closed console gives its memory back

node-pty 1.1.0 reads each console's output on a thread of its own and ends that thread only in its own `kill()`, which Fleetboard does not use: it ends a console's process tree with taskkill. So every console ever opened kept its thread until the app quit. Now the thread is ended about a second after the console has.

One console opened and closed first, so that what loads once is not counted. Then 1 and 20 more one after another, half closed and half ending by themselves, then 10 at once, through the real `PtyManager` in Electron's Node outside the running app. The figures are 30 s after the last one closed, with a forced garbage collection, for each of those 31:

| Kept by each closed console | Before | After |
|---|---:|---:|
| node-pty's threads | 1 | 0 |
| Main's private memory | 30 MB | 0 |
| Main's handles | 22 | 4 |
| Named pipes | 3 | 2 |
| `conhost.exe` processes, 1.4 MB private each | 1 | 1 |

- Main's private memory went from 111 to 1,043 MB over the 31 before, and from 93 to 84 MB after. Before, it did not come back by itself. In plain Node each kept 42 MB.
- While it is open a console costs main about 34 MB, before and after, besides its `conhost.exe` and the programs in it.
- The `conhost.exe` and what belongs to it stay until the app quits. It would end if main closed the console's input pipe, but so would whatever the console had left running in its terminal (`start /b` in cmd), as a test with such a program showed. node-pty has let go of the console by then, so nothing says whether there is one.
- The programs a console leaves behind run on as before, seen on Windows build 26300, the only one tried. What they print is now dropped; it used to fill a pipe that nobody read, which holds such a program up once the pipe is full.
- node-pty has no public way to do this. Its `kill()` is not one for a console that has ended: it starts `process.execPath`, which is Fleetboard itself in the packaged app, and ends what has the console's old process number. So `releaseReader` in `pty.ts` reaches for the thread's own `dispose()`, and `test/unit/pty-release.test.ts` fails on Windows if an upgrade changes that.

### On Windows consoles closed together are ended one after another

node-pty 1.1.0 keeps its consoles in one list and takes each out on a thread of its own when it ends, without a lock. Two that end within some millionths of a second can crash main, which ends every agent on every board. So Fleetboard ends the consoles it closes one after another: each once the `taskkill` before it is done, or after half a second.

Runs of the real `PtyManager` in plain Node, each in a process of its own, with consoles that only wait:

| What happens | Crashed before | Crashed after | Last one ended, before | After |
|---|---:|---:|---:|---:|
| 6 closed together | 0 of 20 | 0 of 20 | 0.3 s | 1.5 s |
| 10 closed together | 1 of 25 | 0 of 20 | 0.5 s, busy 1.0 s | 2.3 s, busy 5.3 s |
| 30 closed together | 0 of 23 | 0 of 20 | 1.7 s, busy 2.7 s | 7.5 s, busy 15 s |
| Quit with 10 | 0 of 13 | 0 of 10 | 2.2 s | 2.5 s |
| 6 that end by themselves together | 10 of 66 | not run again: nothing changed for them | | |

- The times are medians. Busy is a load above 60%, mostly 90% and more, from other programs. A tile is gone at once either way, but its agent works on until its turn comes. A panic stop meanwhile freezes it like the rest, and it ends all the same. The bar counts what was closed until it has ended, so it says "All paused" only when that is so.
- Undo and a new start while the closed console still waits for its turn bring back the old one, which then ends. Starting it once more works.
- One crash in 25 is too few to show by counting that it is gone. The distance between two ends is what shows it: down to 1 µs before, never under 187 ms after, in 950 pairs.
- Still exposed: consoles that end by themselves at the same moment, and in theory one that ends while another starts or is resized (0 of 20 runs each). Only a lock in node-pty closes that. It is in the 1.2.0 betas.
- A console that ends while it waits is left alone: node-pty knows of the end by its own handle, a second before it reports it, and from then on the process number can be another program's. What is left is the time `taskkill` takes to start and look the number up, 0.2 to 0.7 s: the console would have to end in that time and its number be given out again.
- One that waits to be ended still counts as running, because it is. Quitting does not ask about it, and ends it. Replacing the board from a backup is refused until it has ended, the phone lists it, and the message after a window crash counts it.
- One that `taskkill` could not end and that still runs two seconds later does not count as closed: the user is told, a quit asks about it, and a panic stop still pauses and counts it though its tile is gone. Closing it again tries again, but that takes a tile, which only the Undo after Delete or after closing a workspace brings back. Tried with programs that refuse to be ended: the `taskkill` at quit is refused as well, but once the app is gone Windows closes its consoles, and all three had ended within 8 s, two of them with a program that ignores the closing. One that refuses to be suspended too could not be paused, which the bar then says.

### Board saves hold main for about half as long; they are still synchronous

A save holds main, which also carries every console's output. Two things changed. A save no longer reads the previous one back, and the board file is written on one line. Whole `saveProject`, the two versions taking turns save by save, 300 saves of each, 400 ms apart, in Electron's Node outside the running app, median and p95:

| Tiles | File before | File after | Before | After | Change |
|---:|---:|---:|---:|---:|---:|
| 200 | 1.2 MiB | 0.8 MiB | 20 ms (27) | 11 ms (14) | −45% (−47%) |
| 500 | 4.0 MiB | 2.4 MiB | 53 ms (67) | 26 ms (35) | −49.7% (−48%) |
| 1,000 | 9.2 MiB | 5.3 MiB | 126 ms (165) | 54 ms (65) | −57% (−60%) |

- Only 1,000 tiles is down by half or more, which is where the bar was set beforehand. 200 and 500 tiles fall just short of it.
- That was the second set of three rounds of 100, at 24–34% machine load. In the first, at 28–34%, one round's p95 at 1,000 tiles was 0.2 points short of half, and its single samples had not been kept to pool. So one more set was run, with the decision to judge it on its 300 pooled saves made before it started. The first set, by round, median and p95: 200 tiles −40 to −45% and −40 to −51%; 500 tiles −48 to −50% and −46 to −51%; 1,000 tiles −56 to −57% and −50 to −61%.
- The boards are the made-up ones described below.
- Every save first checks that no newer Fleetboard wrote the file (`schemaOf`). The answer is remembered by the file's size and time, but the save itself changed both, so each save read and parsed the whole of the one before: 100 of 100. A save now remembers the size, time and file number (inode) of the file it wrote, taken before the rename puts it in place. A newer version's file that lands at that moment or later differs in at least one of them, so it is read and refused; only a file system that gives no usable numbers and has coarse times could hide one of the very same size.
- A board file that is there but cannot be read, held by a virus scanner or a sync client for example, is not written over either: it may be a newer one. Such a save used to go ahead. Now it is refused, the user is told, the board stays open with its changes, and the window tries again after five seconds, then at intervals that double up to a minute, until it works. An edit is still saved after the usual 350 ms, and it starts the waiting over. Closing the project, opening another and quitting wait a second, try once more, and then ask; changes made while main is writing are saved too before the board is let go of.
- A board file that can be read but is not valid JSON, such as one a sync client has written only in part, is still written over by a save: nothing in it says which version wrote it.
- A newer file that arrives between the check and the rename, a few tens of milliseconds on a big board, can still be replaced.
- The board file under `~/.fleetboard/projects` and its regular snapshots are compact. Indented boards and snapshots open as before, and v0.2.1 opens compact ones and recovers from them. The backup made before a restore is compact too: indented, a very large board's could pass the 20 MiB limit and be left out of the list. Exports are still indented.
- The disk pause remains: usually a few milliseconds, sometimes over 100.

#### Measured, not changed: writing the board asynchronously

The first plan was to write and flush the file asynchronously and to stop indenting it. Measured on the version before the change above, the disk is the small part, and the plan could not have halved the pause.

The boards are made up, from the app's own types: 40% consoles, the rest mostly notes, long text, Kanban, checklists and plans, with groups, wires, pen strokes of 80–150 points, saved documents of 8–20 KB, memory, and the voice thread. `saveProject` itself, 100 saves of each, 400 ms apart, in Electron's Node with nothing else on the thread:

| Tiles | Pen points | Documents | File | Whole save | Read back | Stringify | Encode, write, flush, rename |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 200 | 4,800 | 5 | 1.2 MiB | 21 ms (48) | 5 ms (8) | 6 ms (15) | 10 ms (16) |
| 500 | 24,000 | 15 | 4.0 MiB | 48 ms (114) | 13 ms (39) | 16 ms (33) | 18 ms (46) |
| 1,000 | 60,000 | 40 | 9.2 MiB | 109 ms (151) | 29 ms (37) | 42 ms (53) | 36 ms (67) |

Medians, p95 in brackets. Saves 20 ms apart gave medians within 5 ms of these and lower p95s for the whole save (20, 56 and 129 ms).

- Most of the last column is turning the text into UTF-8, which stays on main with asynchronous writes too. What they would take away is the disk alone, timed apart in six further rounds of 100 saves: at 1,000 tiles a median of 10–12 ms and a p95 of 14–37 ms, at 500 tiles 6–7 ms and 9–21 ms, at 200 tiles 4 ms and 4–10 ms. The flush (`fsync`) is about half of that median and most of the p95, and single flushes took up to 200 ms.

Adding up the separately timed parts of each save, three rounds of 100 at 1,000 tiles, change against the save as it was:

| Version | Median | p95 |
|---|---:|---:|
| Asynchronous write only | −9% | −7 to −14% |
| The plan: asynchronous write and compact JSON | −43 to −46% | −42 to −49% |
| No read back, still synchronous | −28 to −30% | −26 to −30% |
| No read back and compact JSON, still synchronous | −57 to −59% | −58 to −62% |
| All three | −63 to −65% | −63 to −66% |

- These count the disk as costing main nothing once asynchronous, so the plan's figures are its best case. It had to halve the pause to be kept, and did not in any round.
- Asynchronous writes would also need strict ordering, and a flush on every way out of the app, to be as safe as synchronous ones.
- Dropping the read back does more, with no change to how the file is written, so that and compact JSON were built instead. On top of them, asynchronous writes would take away the 7–8 ms median that the disk still costs at 1,000 tiles.
- A save comes 350 ms after the last change, not during steady typing or dragging. It also copies a snapshot at most every five minutes (2–4 ms, plus clearing old ones) and rewrites `app.json` only when the board's entry in it changes. Receiving the board from the window costs main an estimated 9–18 ms more at 1,000 tiles, which `saveMs` does not include.
- Same machine as above, not idle (23–54% load in the six rounds). The state folder was on a WD Blue SN570, an NVMe SSD, with NTFS and Defender's real-time protection on. A hard disk or a synced folder was not measured.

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

Both cases met the regression ceilings. The long worst frame remains a performance limitation; these figures do not imply smooth 60 FPS. The benchmark uses a controlled shell-output workload and headless Chromium, not 50 live model sessions. Windows and real authenticated agent compatibility were not exercised in that pass; the Windows figures are under Performance. Legacy IPC result types and custom canvas accessibility remain incremental work, as described above.

Validation completed: strict and standard typechecking, lint (existing advisory React warnings remain), production build, 805 passing unit tests with 25 skips, and both benchmark cases. A full E2E run passed 113 tests and exposed the phone-script issue; the subsequent 33-test targeted run passed 30 and exposed the HEAD/diff-panel issues. After those fixes, all 11 checks in the affected live-work and smoke files passed. The other targeted phone, recovery, offscreen, board, session, web and approval checks passed. No Windows or authenticated real-agent tests were run.
