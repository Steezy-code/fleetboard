# Product hardening

This pass follows the path from a first goal to a reviewed result, with recovery and performance checks around it.

## Verification

Ready cards label the Lead's prose as **agent-reported**. Fleetboard's own completion checks record command, exit code, bounded output, time, and commit. A passing verdict requires the offered SHA, a clean worktree before and after the run, unchanged HEAD, and a successful process result. A dirty worktree or different SHA is explicitly unverified. The phone shows the same distinction.

The Ready card's **Run completion check** runs the charter's agreed command again in the integration worktree. It refuses a changed card or a branch that moved. A check does not make a worker's prose independently verified: worker rows say reported and merged. Merge remains a user decision, including when there is no observed check.

**Worth a look**, on the Ready card, on the phone and in a console's Finish, comes from fixed rules over the diff and never from what an agent says. It informs and never blocks a merge or a push; Finish waits for one more click where its own commit brought something new. The rules know:

- **Tests.** A test file that is deleted, left empty or renamed to something that is no test. Tests that are gone from a file that stays, counted by where they are declared; one that turns up in another file of the same changes was moved, and is not counted. One marked to run alone (`.only`), which skips all others, and one that is skipped, by itself or with its whole module (`pytestmark`).
- **Secrets.** Lines with the published shape of a GitHub, GitLab, npm or Slack token, of an Anthropic, OpenAI, AWS, Google or Stripe key, or of a private key, and a password in a `.env` file that is no example. Every commit of the branch is looked through as well, merge commits aside: a merge or a push takes each of them along, so a key that a later commit took out again is still in the history. Such a key has to be replaced, not only removed. One that was copied from a file you have already, and taken out again, is named too, though it is nothing new. A row names the file and the kind, never the secret.
- **Checks.** Files that say what a check, a hook, a build or CI runs. A `package.json` counts when its scripts, or its settings for a test runner or for hooks, differ between the two versions as npm reads them. A file that moved from one subfolder to another, with the same name and text, raises no row, since that is how a package moves. Whether the rest of the package moved along is not looked at, so a config that alone went to an `old` folder inside its package is not named. One that left the top folder or came to it does raise a row, since a runner looks for it there; `.husky`, `.githooks`, `.cargo` and `scripts` in the top folder count as part of it.
- **What git does with files.** A `.gitattributes` that is new, changed or moved: a line in it can choose how git merges a file, or hide in a diff what the file contains.
- **Size and dependencies.** More than 200 lines removed and fewer than 20 added, and a lockfile that changed without its manifest.

What they cannot see: a test that still has its name but checks less, with a weaker assertion or none; tests that were replaced by almost as many others; a test skipped by a condition in its options (`{ skip: !WIN }`), or declared in a way the rules do not know; tests that are switched off by what is around them, such as `if (false)`, a block comment or a build tag; tests inside `src` in Rust; a secret of any other shape, or one in a commit message; a private key that is put between a first and a last line that were there before, or one that is in base64 as a whole. A changed `.gitmodules` raises no row. A file that git gives no text for is named as not read, and where the patch is larger than 16 MB the card says so. Finish looks at what is committed, so files that are not committed yet are looked through right after it has committed them; while that look fails, nothing can be merged or pushed. If it brings a row, or a file that was not read, which was not on screen before, nothing is merged or pushed until you click again. A row that only has another number in it does not count, unless more tests are gone. Nor does a further change in a file that had a row of that kind before: a second key of the same kind, one more skipped test, or another change to what a check runs. A Ready card from a version without these rules says that nobody looked.

Merging, from a team's Ready card or a console's Finish, runs no hooks, neither from a hooks folder nor named in a git config (git 2.54 and later), but git still runs the programs the repository's own configuration names for it: merge drivers, content filters (`clean`, `smudge`, `process`), and `gpg.program` when it is set to sign commits. Merge drivers run twice, first to see how the merge would end. Looking at the changes runs none of them, nor the filters that `merge.renormalize` asks for. The commit that a console's Finish makes first, of files that are not committed yet, runs no hooks either. Commit and Push in the Git card are your own: they run your hooks, so a check in a `pre-commit` hook runs there and not in Finish.

Nor does such a merge, or one that a Lead makes of a worker's branch, go by options in a git config that settle a conflict without a word or leave the work out: `branch.<name>.mergeOptions` and `pull.twohead` (git 2.31 and later) and `merge.default`. A file goes where the changes show it, also where you have renamed its folder meanwhile (`merge.directoryRenames` is off). An attribute for a file still counts, as a merge driver does. With `merge=union` git takes both sides of a conflict and says nothing. In a `.gitattributes` that is a line you see in the changes, a team's Ready card, the phone and Finish name the file under **Worth a look**, and it counts from the next merge on; in `.git/info/attributes`, or in a file that `core.attributesFile` in the repository's config names, it counts at once, and no diff shows it.

A merge is refused where git would write the files to another folder than that of its repository. `core.worktree` in the repository's own config can name one: above the project, beside it, or another repository. The refusal says which folder, and where the setting is. The same goes for undoing a merge, for the commit that a console's Finish makes first, and for Pull and Checkout in the Git card. A submodule, a linked worktree and a `.git` that is kept elsewhere are merged into as ever.

An agent could set that right after the question. So Fleetboard also names the folder to every git that it starts for its own work: the nearest one with a `.git`, from where it works upwards (`GIT_WORK_TREE`, which git ranks above `core.worktree`). What it merges, the files of a worktree it makes, and what it commits there for a team or in Finish are of that folder, whatever the config says by then. Git hands the name on to the programs it starts, such as content filters, and git-lfs is given it too. The Git card and the sweep go by your config instead, as git does in your terminal; Pull and Checkout ask right before they write.

A merge, and undoing one, is refused as well where a link to another folder is in the place of a file that it changes, or on the way to one. On Windows git goes through a junction as if it were a folder, and writes, overwrites and deletes behind it. Git itself says which files a merge changes (`git merge-tree`, git 2.38 and later), so one that you have moved since the agent began counts in its new place. The refusal names the link. A link that nothing of the merge leads through stops none, such as one to a folder that you keep elsewhere, or to a package that npm has linked, and the project itself may lie behind one. The link to your own `node_modules` that Fleetboard puts into a worktree stops only a branch that has files under it.

Where work of yours that is not committed is in the way, the merge is refused before git tries it, and the refusal names your files. Git finds that out by itself too, but then puts back every file of the last commit, and on Windows also those behind a junction, where nothing comes in. Undoing a merge is refused in the same way, and the refusal says not to commit the work: Undo works only while the merge is the last commit.

An Undo that fails while git writes, as when another program holds one of the files open, git leaves half done, and so it does with a merge that puts a file in the place of a folder. Fleetboard then puts back each file that is as git was to make it, or gone, and takes away one that an Undo has brought, so that the next try can work. It does not touch a file that is neither as it was nor as git was to make it, or one that a merge has brought. The message names those. Nor does it touch what someone has staged since, as while a signature waits for its password: `git merge --abort` and `git reset --merge` would throw that out as well. Only a merge that is in a conflict is still taken back with `git merge --abort`, and with a git before 2.38 every merge that is not finished.

Nor is a merge started that would end in a conflict. Git is asked first (`git merge-tree`, git 2.38 and later), with the merge drivers that the merge would run, and the refusal names the files. Some drivers work in the file in your checkout itself, as one that has the package manager mend a lock file. So git is asked first which files a driver would get. Where you have work in one of those, none is started, and the merge is refused. What a driver has made of them is put back before the merge. One that is not done after two minutes is ended together with git, or it could write there later; on macOS and Linux only git itself is ended. What git had not cleaned up by then, as `.merge_file_*` in your checkout, stays there. To take back a merge that is in a conflict, git puts those files back as the last commit has them. One that the agent has deleted or renamed it may have left as it was until then, without a word about an edit of yours in there that is not committed, and that edit would be gone. Where git starts a merge and cannot finish it all the same, as when the commit cannot be signed, Fleetboard takes it back, and says so where that did not work.

Files that git ignores count as nothing to a merge: it writes over them, takes away a folder that has only such files in it where the branch has a file of its name, and takes away such a file where the branch has a folder. Undoing a merge does the same with a file that the merge took out of the repository. So Fleetboard looks for them first, and refuses the merge or the Undo with their names. In a sparse checkout git writes over any file that it does not track, so there all of them count, also one outside the part that is checked out, which git would leave alone.

Where a file takes the place of a submodule, or of a folder above it, git deletes the submodule's folder with everything in it, and does not ask. So Fleetboard refuses that merge or Undo while there is something in the folder that would be lost: files that are changed, new or ignored, any file where the submodule was never initialized, and, where the repository itself is in the folder, commits that are on no branch of a remote. Commits in a submodule that git set up stay in `.git/modules`, and stop nothing. Nor does a submodule with nothing of the kind.

Where a Lead merges a worker's branch into its own worktree, all of this is looked at in the same way.

Finish and the Ready card show what the merge changes on your branch, also where the two were merged into each other before and git has more than one commit to measure from: a change of yours that the agent's branch has undone since is in there. With more than one such commit, and a conflict or a file that a merge driver would have to merge, also between those commits, the branch is shown against yours as it is, and the list also has files that only you have changed since, and **Worth a look** can have rows for them too. No driver runs where changes are only looked at, and git would leave out a change without a word. Finish looks again when you commit in your checkout or change its branch, and it merges, or opens a pull request, only while your checkout is at the commit that it was shown against. A team's card is made for the branch that you have checked out then. Where the same work would change a file on another branch that the card does not show, it is not merged there, and the team has to finish again.

What this does not cover:

- A link that is made between that look and the merge, or in a new worktree before its files are there.
- On Windows, a merge that fails while git writes, as when another program holds one of the files open. Git then puts back every file of the last commit, those behind a junction too, and after that what you had changed in them. A file that is new it leaves there, and the message names it. What you had changed it leaves out where git was told not to look for changes (`git update-index --assume-unchanged`), which an agent can do. To close this, every merge would have to be refused while a file behind a link is not as it was committed, which it may well be in a package that npm has linked.
- A merge or an Undo that only has to delete a file which another program holds open. Git goes on with a warning, and the file stays there, untracked.
- A merge driver that writes into other files of your checkout than the one it is asked for, and what you write into that one while it runs. Where git has more than one common commit it merges those with each other first, and what a driver writes into your checkout for that can stay there after the merge, not committed. A merge that you start with git itself leaves the same.
- With more than one common commit, a file that you have given another name since: git can hand a driver the new name too, and tells only the old one beforehand. If that driver writes into the file itself, work of yours in there that is not committed is lost, and without any the merge can be refused over what the driver wrote.
- What is staged after a merge has ended in a conflict all the same: `git merge --abort` throws it out.
- A file that a team's card does show, and that the merge changes further on another branch than the card was made for: the files are compared by name.
- In a submodule that has its whole repository in its folder, as a clone has that was added as it is: a commit that no branch, tag or stash has, and that is not checked out. With a merge that puts a file in its place it goes, unless something else in there stops the merge.
- A git before 2.38 cannot say what a merge will change. With one, a file that you moved behind a junction is changed there, nobody looks for a junction with the name that git gives a file whose place a folder takes, such as `docs~HEAD`, and a merge that cannot start puts all files back, unless what stops it is staged. A merge that is not finished, as when it cannot be signed, is taken back with `git merge --abort`, which throws out what someone has staged since, and the message still says that your checkout is as it was. A merge that ends in a conflict is started and taken back, and an edit that is not committed can be lost with it (above).
- Pull and Checkout in the Git card do not look for links, for files that git ignores or for submodules, and a `core.worktree` that is set after their question counts.
- A worktree's own `.git` file says which repository it belongs to. Where an agent has it name another one, what Fleetboard commits in that worktree goes there. The files stay where they are.
- A project that lies inside another repository, whose own `.git` is taken away for just that moment: the folder of the outer one is named then.

Checks can execute repository code, which agents may just have edited, so they run without the shell's credentials: a variable is withheld when its name contains, in any case, `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `CREDENTIAL`, `_AUTH` (unless it is followed by `OR` and that is not followed by `I`: `GIT_AUTHOR_NAME` is kept, `HTTP_AUTHORIZATION` is withheld), `API_KEY` or `APIKEY`, `ACCESS_KEY` or `PRIVATE_KEY`, or is `SSH_AUTH_SOCK` or `GPG_AGENT_INFO`. The Ready card, the plan and the phone name what was withheld ("Ran without: GH_TOKEN"), and so does a loop's note when its goal command fails, since a check that needs one will fail without it.

This goes by name only and is not a sandbox. A credential under any other name (`GITHUB_PAT`, `STRIPE_KEY`, `DB_PASS`, a password inside `DATABASE_URL`) still reaches the check, and a check can still use the network and read files, including credential files. On Linux and macOS the check runs in a login shell, whose profile would export the same names again, so the shell unsets them before the command. That has limits: a variable the profile marks readonly cannot be unset (bash runs the check with it still set; sh stops the check with an error), shells without POSIX `unset` semantics (csh/tcsh, nushell) are not covered, and if reading the login environment failed, names exported only by the profile are neither unset nor listed.

Cleanliness is sampled at the start and end; it is not proof that a test is meaningful.

Every completion check leaves a receipt in the Night log with its command, commit, result and the names of the variables withheld from it (up to the first 30, and how many there were), never what it printed. A completion check that was stopped is recorded as unverified. One cut off by quitting Fleetboard may leave none. A loop's goal command leaves no receipt.

## Pushing

**Open draft PR**, on a team's Ready card or in a console's Finish, pushes the commit you looked at to one branch on `origin`, without tags or push options that a config would add, and then opens the pull request with `gh`. It runs no hooks. Push in the Git card goes by your own settings instead, except for `core.sshCommand` (below).

- **What you are shown.** The changes, every address the push goes to (without a user name or password), the branch the pull request is for, and how many commits of your own that are not on `origin` go up with it. Git counts those by what it last saw there. Changes that are too long to show say so in their last line.
- **What goes up first.** Files in Git LFS. Git does not push those: git-lfs does from a hook, and no hook runs here. So Fleetboard has git-lfs upload them, and pushes nothing when that fails, when a file is missing here, or after an hour. Where git-lfs is not installed the push goes on without them.
- **What stops the push.** The Ready card changed since you looked at it, or its work was merged or discarded meanwhile. The worktree, or your own checkout, is on another branch now. `.lfsconfig`, which can say what server LFS files go to, is not the one in the commit, or takes settings from another file. Git could not say what goes up with the commit. The Ready card does not name its commit, as one from an older version may not.
- **What can still run.** The programs that git's configuration, the repository's own included, names for a push: `credential.helper`, `remote.<name>.receivepack` and the like, and the hooks of a remote that is a folder on this disk. For the upload git-lfs starts `credential.helper` too, and what `lfs.customtransfer` names. `core.sshCommand` does not run, neither here nor in the Git card: for every git it starts, Fleetboard sets the ssh command itself, to one that asks nothing, or leaves the `GIT_SSH_COMMAND` of your own environment.
- **Known limits.** The addresses are read when you are asked. One that is changed after that, and before the push, is not noticed. Nothing of a submodule goes up. The changes show which commit of it the work names (`Subproject commit`), but not whether anyone else can fetch that commit. And an attribute can make a text file show only as "Binary files differ": that line in the changes means that the content was not shown.

## Integration capabilities

Claude Code, Codex and Gemini are labeled **Integrated**, with teams, prompt detection, native sessions, local usage, and read-only planning. Other catalog entries are **Terminal only**; launching a CLI does not claim validated orchestration. Shell has a separate label. These tiers describe Fleetboard's integration, not a guarantee that every installed CLI version is compatible. Existing recorded-session, flag and real-CLI tests remain the compatibility checks.

## Team tokens

Each team member calls the fleet server with a token of its own. For Claude Code, Codex and Gemini it is only in that console's environment: Claude's config file and Gemini's settings hold `${FB_MCP_TOKEN}`, which the CLI expands as it starts, and Codex is given the variable's name. For Gemini this rests on reading the published source of Gemini CLI 0.74.1; the real-CLI team test (`test/e2e/real/gemini-team.test.ts`) has not been run since the change.

Antigravity and Freebuff members still have the token in their own profile file under `agent-profiles/` (readable by the user only), because neither documents expanding variables in MCP headers.

This narrows who can pick up another member's token. It is not isolation: a process of the same user may be able to read another process's environment, and commands an agent runs may inherit its console's.

## Team rules

A rule made with **Allow for the team** is bound to the files that define the command (`package.json`, a Makefile, runner configs) in the folder where you allowed it, and it answers only for members whose files match. The folder compared is the one the console started in: a command the agent runs from a subfolder uses that folder's files, which are not compared. Allowing again on a card that says the files differ rebinds the rule to that member's current files, so members that still have the earlier ones are asked again.

One question is answered without a rule. A team member's Claude asks whether it may trust its folder, and Fleetboard says yes when you have already trusted, in Claude Code, the project that folder was made from. Otherwise the question goes to your Inbox.

Rules last until the window reloads or the team ends. Only the top-level files that define the command (and `.cargo/config.toml`) are compared: a script or a test that those files run can change without the rule asking again.

## Deleting folders that hold links

On Windows, dismissing a Gemini or Antigravity team member, and the end of a background run with Antigravity (planning, brainstorms, documents, handoffs and the like), could delete files of yours. Each had a home of its own with the folders of your `~/.gemini` linked into it (chats, history, Antigravity's conversations), and deleting that home emptied the folders behind the links, without an error. This was seen with Electron 44.9.3; the releases up to 0.2.1 have 44.9.0, which was not tried. Files directly in `~/.gemini`, such as the sign-in and the settings, were not touched. Gemini members have had such a home since the first Windows version (0.1.0-win.1, 2026-10-19), Antigravity since 2026-10-25, after 0.2.1. Deleting a skill or a profile that was a link or held one did the same to the folder behind it.

Fleetboard now takes out the link and leaves alone what it leads to. It has no copy of what was lost.

## First team

The dismissible **Your first team** guide follows goal, progress/blockers, and review/merge. Its draft button fills the command bar without starting an agent. Dismissal is saved per project. Advanced tools remain accessible in their existing places. It stays away from an empty board, which offers first goals itself.

An empty board also says when the agent that the bar starts is missing or does not run, in place of the goals, which lead to it, and of the last conversation, which can be one of another agent and stays in **Sessions** (`/resume` in the bar). The home screen says it of every agent. "It does not run" means that `--version` ended with an error or could not be started, and the reason is the line of its output that names the error. A CLI that is only slow to answer (4 seconds) is called neither. **Open a terminal** takes the place of Start. Fleetboard never runs the install line: it is typed into the new shell once that waits for input, and Enter is left to you. If you have typed something there before that, the line is left out. The board shows and types it only where it fits the shell: OpenCode's is not for Windows, and Antigravity's is only for Windows.

Nor does the bar run it for you. A shell runs what it is sent, and a goal can have the repository's own words, so what you type in the bar does not go to a plain terminal because it is selected: it starts a new agent, as with nothing selected. The same goes for a console that was started for a command, such as a dev server. What you type in the bar or say reaches a terminal only when you name it, by its name or id: `@name …`, "*name*: …", or "tell *name* to …". "Get *name* to …" does not name it, and neither does it with make, have or let: that is how a goal is said. What you say aloud is only typed there, and the Enter is yours. "Everyone", a team, the name of an agent, "it" and the selection leave terminals out, and the reply says which ones. What a model wrote, Oracle or the planner, goes into a terminal only after a question that shows all of the text, also when it would only be typed there. An agent's CLI has commands too: it can run a text that starts with `!` in a shell, and take one that starts with `/`, `#` or `@` as something for itself. So a model's text that starts like that is asked about in the same way before it is sent, or only typed there for your next Enter to run, also to an agent that asks you about everything it does. That holds as well where characters that nobody sees come before the sign, and for the same signs in full width. The question writes out what is not seen or turns the text around, such as `\u{202e}`, and says how long a text is that does not fit in view. A plan reaches only the consoles that were there when it was made and the agents it starts itself, whatever you open, close or select before you answer. That goes for closing too: it always asks first and closes only the consoles that the question is about, not one that has joined their group since. Closing "all", a group or an agent's kind ("close claude") leaves an agent that the same plan has just started, such as one that takes over the work. In a handoff too, who hands off and who takes over are those that the question names. If one of them is gone by then, the reply says so, and if nobody is left on one side, nothing is handed off. A handoff that comes to nothing ends the plan, so "hand Zed's work to codex and close Zed" then leaves Zed open. After a start or a message that failed a plan closes nobody either, and the reply says what it did not do. The plan shows all of a text that goes to an agent it starts itself, where that agent approves its own prompts or the text starts with one of those signs. A brief that hands work on is a model's text too: where a model made the plan and the agent that takes over approves its own prompts, you are asked with all of the brief once it is written, and it goes to nobody before that. A terminal that a model starts gets no first line from it, no terminal takes over work from an agent or is offered for it, and **Shell** cannot be the default agent.

Two things to know. A goal that begins with a terminal's name, such as "web: add a flag" with a dev server called web, counts as naming it when you say it, or type it with the bar on **Team** or while Oracle's card or a "confirm?" is open. And a loop types its instruction into a terminal too, but only into one that you picked for it: a loop on all agents, as a new one is, leaves terminals out. It sends only the instruction, never what a check printed or a judge answered.

A short answer goes only where it can mean one thing. Enter in the empty bar, a number, "yes" and a word for one of the Inbox's buttons name nobody, and a plan that waits for "confirm", a card of Oracle's with a button and the card in front in the Inbox can be there at the same time. With two of them there, such an answer is for neither, and Fleetboard says what to do. While a plan waits, Enter and a number answer nothing at all, and "yes" confirms it only where neither of the other two is there. "Confirm" and "cancel" are for the plan, also when you type them while an agent asks something or is selected. "Close it" and "dismiss" close Oracle's card. Without one, and said aloud, they are for an Inbox card that has a Dismiss button, and they never drop a plan. A plan that has waited for more than a minute, or was made on another board, does nothing when you confirm it, and says so. An Inbox that is folded away counts as not there: no key and no word answers what you cannot see. An open panel, such as Finish or Settings, covers the Inbox and Oracle's card: until you close it no key and no word answers them, and Fleetboard says so. "Confirm" and "cancel" still go to a plan that waits. No word presses a button of the panel's own either, so with Finish open a spoken "merge" merges nothing. The panel for diagrams and the drawers on the right stand beside the Inbox. Where one of them hides any part of the command that shows on a card, in a small window or beside a console that fills the screen, that card counts as covered too. On a card without a command its middle counts, and what is under "Worth a look". While a question is open in a window of its own, such as the one about a text for a terminal, only its buttons answer anything, and what you say goes to nothing behind it. If another such question is waiting behind that one, a double click or a key that is held answers only the first. And for a moment after you have answered one, have closed a panel, or were taken to a console, the key that you did it with (Enter, Space or Escape) goes nowhere when it comes once more, whatever has the keys by then: a second Enter on "Cancel" or in the quick switcher neither merges the work on the card behind it nor says yes in a terminal. Enter goes into no terminal in that moment, whatever you did it with. Any other key ends the moment and goes through, and so does a space behind text. Enter in the empty bar does nothing for the same moment after an Enter that sent words. Shift, Ctrl, Alt and the Windows or Command key on their own are no other key. A terminal that you click into takes every key at once. When you go to a console, the keys leave the terminal of the agent that you come from, also when the other one cannot take them. If you say "go to" a console while you type in a terminal, or a plan goes there, the board stays until you have stopped for a second, and does not move at all if that takes longer than five seconds or you have gone to something else. A pause of more than a second counts as having stopped, also in the middle of a sentence. Only Enter is held back in the other terminal then, so a digit that you type first can answer what that agent asks. An answer counts only for what was on screen, as it was, for a moment (0.6 seconds) when you pressed the key or the mouse button, or began to speak. That goes for the Inbox's card, Oracle's card and a plan alike, and for keys, clicks and words. Finish does the same with its two buttons when the commit that they take has changed by itself, or when "Merge" has become "Commit and merge". Something new is also the next question of the same console, a question whose text has grown or shrunk, a card with other buttons, a card that you unfold, and one that a panel had covered. Until the moment is over the buttons are dimmed. If what is in front has changed or is gone by the time your words are written down, they answer nothing, and Fleetboard says so. "Confirm" goes by the plan alone. A key that is held down answers once, Escape that is held closes one thing, and Space on a button counts from when it went down. What you typed for an agent's question goes back into the bar if another one has just come to the front, also in an Inbox that is folded away. An answer that is given twice, on the phone and at the computer, counts once: until the CLI has drawn over the question, for two seconds at most, the second one is refused, because it would answer what the CLI asks next. If the CLI hangs, the question comes back after those two seconds, so that you see when a key was lost. But as long as the CLI has not reacted to the last answer, Fleetboard sends it no second one for 15 seconds, from the window or from the phone, because the CLI would read it for its next question, which nobody has seen. A reaction is that the question has gone from the screen or has changed, or that the CLI has reported a new one. That something was printed is none: a CLI can draw the same question once more and then hang, another program can print in the same console, and on Windows the console draws its screen anew whenever its size changes. Once another program has printed so many lines that the question is off the screen, about 15 or more and fewer in a low tile, Fleetboard does take that for a reaction, and a message for the console can then be typed there although its CLI still hangs. After a change of size it is the question as it reads then that has to go. If the next one is drawn by that time, it is taken for the last one: a team rule leaves it to you, and your answer waits for up to 15 seconds. If a CLI asks the same thing twice in a row and does not report it, the second answer therefore waits for up to 15 seconds. Fleetboard says so, and in the console itself you can type at any time. After the 15 seconds an answer of yours goes through again. A team rule has no such 15 seconds, because it cannot see that a console hangs, and it goes by the screen alone. What a CLI reports can come late and be about the question that was answered, or be about one of a subagent. Until the question has gone from the screen or has changed, a rule gives no second answer there, however long that takes: the question stays on its card for you, and the card says why. The same command, asked again before Fleetboard has seen the first question go (it looks every 0.7 seconds), therefore gets a card too. On the phone a tap counts for the card that was there when your finger came down, and only once that card has been there for the same moment. That goes for Merge as well. Pause all waits for nothing.

The rule about terminals holds outside the bar as well. The Orchestrator leaves a terminal out unless you `@name` it, and says so. Review comments and CI logs from GitHub never go into a terminal: a new agent gets them when the console on that branch is one. The lists for pushing memory and for using a skill do not offer terminals. Oracle can summarise what a stuck terminal tried, but has no button there that sends it the suggested next step.

**Check again** looks once more, but the PATH is read when Fleetboard starts, so a CLI in a folder that is new on the PATH is found after a restart.

## Morning sweep

The sweep runs git in repositories that nobody has opened in Fleetboard, so no program that a repository names may run there. It reads the repository's own git config first, which runs nothing. Where a setting names a program (a filter, a credential helper, an ssh command and the like), the sweep leaves the repository alone and its row says why. Two things do not count: git-crypt's own filter, and `filter.lfs.*`, because the sweep switches that filter off. Programs named in your own git config still run, except the filter `lfs`.

- **Files in Git LFS.** The sweep never starts git-lfs, which takes programs from a repository's settings in ways the check cannot see. Without it git calls LFS files changed that are not: some in a fresh clone and all in a copied folder, until your own git has looked at them. So the sweep compares those files with their pointers itself, first the size and then the SHA-256. It reads up to 512 MB in each repository, about a second's worth, and counts 512 KB more for each file, and it stops after 8 seconds. Files beyond that are not counted as changed, and the row says how many there are: "2 Git LFS files not checked for changes: too much to read in a sweep". A pointer written with an extension of git-lfs does not say what the file itself is, so such a file can show as changed.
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

To reproduce: `npm run bench`, five times, and take the median of each figure. The start is the exception: on Windows the app asked each installed agent CLI for its version when the starts here were measured. The app under test no longer finds them, so the benchmark now times another start.

Machine: AMD Ryzen 7 5800X (8 cores, 16 threads), 32 GB RAM, GeForce RTX 4070 Ti, 2560×1440 at 165 Hz and 125% scale, Windows 11 Home 26H2 (build 26300.10251), Electron 44.9.3, PowerShell 7.7.1 consoles, which load the user's own PowerShell profile. The printing loop runs in a Windows PowerShell 5.1 nested in each of them, without a profile.

- The machine was not idle. The user's own programs stayed open, Roblox Studio among them, and `hostLoadBefore` was 17–56%. A change in p95 frames or save p95 smaller than the ranges above is not evidence of anything; the save median is the steadiest of the save figures.
- The window was on screen, as a user has it. Off screen (`FB_E2E_HEADLESS=1`) measured the same within the noise: p95 of 16.1 and 19.1 ms at 20 terminals and 21.9 and 24.4 ms at 50, against 17.7 and 21.8 ms and 23.0 and 22.3 ms on screen, in alternating runs.
- No save happens during the pan because each camera frame puts the 350 ms save delay off again. The save comes once the camera stops.
- Echo response includes the pause the app leaves between typing a line and pressing Enter.

### After the speed work (Windows, 2026-12-25)

The table above was measured on screen and with an older harness. So the version from before Phase 2 (23fc576) was measured again, off screen on the same machine, five runs in turn with five of the one after it (90f4d5b), at a machine load of 11–31%. Median, lowest to highest in brackets:

| Terminals | p95 frame interval | Worst frame | Echo response | Renderer JS heap | Save p95 | Save median | Saves during pan | Start to board |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 20, before, measured again | 12.5 ms (12.2–15.9) | 19.3 ms (17.5–36.9) | 525 ms (511–540) | 15 MiB (13–20) | 2.69 ms (2.67–3.15) | 2.15 ms (2.13–2.49) | 0 (0–0) | 1406 ms (1366–1469) |
| 20, after | 14.1 ms (12.3–15.4) | 21.2 ms (18.6–22.0) | 528 ms (512–652) | 17 MiB (15–23) | 2.62 ms (2.50–2.88) | 2.03 ms (1.96–2.11) | 0 (0–0) | 1486 ms (1368–1511) |
| 50, before, measured again | 23.1 ms (19.9–24.2) | 30.3 ms (28.4–34.4) | 565 ms (558–578) | 31 MiB (26–33) | 3.57 ms (3.49–3.97) | 2.83 ms (2.69–2.95) | 0 (0–0) | 1599 ms (1555–1864) |
| 50, after | 20.8 ms (18.9–22.4) | 29.4 ms (24.2–30.5) | 556 ms (549–578) | 39 MiB (24–44) | 3.10 ms (2.92–3.45) | 2.44 ms (2.35–2.52) | 0 (0–0) | 1525 ms (1485–1756) |

- Saves are shorter: the median in 10 of 10 rounds, by 0.02 to 0.54 ms. The benchmark's board is small. What large boards gain is under "Board saves hold main for about half as long" below.
- Frames, echo, memory and start: no difference shown. The ranges overlap.

### Phase 2 did not make the start or the frames measurably slower

Five earlier benchmark runs of each version in turn had Phase 2 as it was then (c8f9711) at 19.1 ms p95 at 50 terminals, against 16.9 ms before it (da7b4a6), and its start about 100 ms later. More launches do not confirm it. Median and range of the launches; the difference is taken within a round, with a 95% bootstrap range over the rounds. In the launches timed for the start, stand-ins that print a version took the place of the installed agent CLIs:

| | Launches of each | Before | After | After minus before |
|---|---:|---:|---:|---:|
| Start to board | 24 | 1350 ms (1267–1782) | 1375 ms (1321–1693) | 10.5 ms (−8.5 to 47) |
| The same, c8f9711 built a second time | 24 | | 1362 ms (1295–1518) | 6.5 ms (−15 to 47) |
| p95 frame, 50 terminals | 12 | 17.3 ms (16.0–22.2) | 17.3 ms (16.2–30.9) | 0.0 ms (−0.8 to 3.9) |
| The same, c8f9711 built a second time | 12 | | 17.0 ms (16.1–25.6) | −0.6 ms (−2.4 to −0.1) |

- What was to count as slower was written down before the figures were read. What stays possible is a start up to 47 ms later and a p95 up to 3.9 ms longer.
- The two builds of the same source differ from each other as much as from the version before, so the noise is larger than any difference seen. Five launches against five of one version came out 2.2 ms apart or more in 15% of random draws from these.
- The plain medians of the start, not paired by round, are 25 ms apart (3 to 50). One small part of it was up in two series: the time until the window begins to load, by 6 to 15 ms. Its cause was not looked for.
- All versions ran from one folder, their builds swapped in turn. In two folders the same source differed by 40 ms at the start.

### Measured, not changed: where a frame's time goes

Performance traces of c8f9711 with the benchmark's camera movement, three launches of each case, 8 s each. Milliseconds per frame: the mean over the frames of a launch, then the median of the launches, lowest to highest in brackets. The window's main thread and the GPU process work side by side, so their times do not add up to the frame.

| | 50 printing, moving | 50 idle, moving | 50 printing, still | 20 printing, moving | 20 idle, moving |
|---|---:|---:|---:|---:|---:|
| **Frame** | 13.6 (12.7–17.0) | 14.0 (11.0–14.6) | 7.8 (7.7–8.1) | 8.7 (8.7–9.3) | 10.1 (8.8–11.3) |
| **GPU process, main thread** | 13.4 (12.7–16.4) | 13.9 (11.0–14.6) | 7.8 (7.7–8.1) | 8.6 (8.6–9.2) | 10.1 (8.6–11.3) |
| of it drawing the page's picture (raster) | 11.3 | 11.6 | 6.2 | 6.8 | 8.0 |
| of it putting the window together | 1.9 | 2.1 | 1.4 | 1.7 | 1.9 |
| **Window, main thread** | 11.3 (10.2–15.4) | 7.3 (5.8–7.7) | 5.5 (5.4–6.0) | 5.0 (4.9–5.1) | 4.2 (3.4–4.8) |
| Script: React | 1.3 | 1.4 | 0.1 | 0.8 | 1.0 |
| Script: xterm reading output | 0.5 | 0 | 0.3 | 0.2 | 0 |
| Script: xterm drawing | 0.4 | 0 | 0.3 | 0.1 | 0 |
| Script: other, mostly receiving output | 1.1 | 0.3 | 0.7 | 0.3 | 0.2 |
| Style | 1.6 | 0.5 | 0.9 | 0.6 | 0.2 |
| Layout | 0.7 | 0.1 | 0.4 | 0.3 | 0.1 |
| Paint | 2.2 | 1.9 | 1.1 | 1.1 | 1.0 |
| Layers and commit | 1.1 | 1.4 | 0.5 | 0.8 | 0.8 |
| Not named by the trace | 2.2 | 1.6 | 1.3 | 0.9 | 0.9 |
| **Window, compositor thread** | 1.4 | 1.5 | 1.0 | 1.1 | 1.3 |
| Median frame | 12.5 | 13.8 | 7.4 | 8.4 | 9.2 |
| p95 frame, traced | 22.0 (18.1–25.8) | 20.9 (16.3–21.5) | 10.7 (10.7–13.0) | 14.5 (12.6–14.9) | 17.1 (12.9–17.5) |
| p95 frame, same launches, not traced | 19.9 (19.8–22.3) | 19.4 (16.7–20.2) | 9.6 (9.3–10.5) | 14.1 (11.9–15.3) | 12.6 (12.5–15.3) |

- The GPU process sets the pace. Its main thread is busy for 96 to 100% of the time in all of these cases, nearly all of it processor time and not waiting. Each frame has 5 raster tasks with the camera moving and 4 with it still.
- 20 against 50 terminals is the tiles and not their output: idle ones go from 10.1 to 14.0 ms, printing ones from 8.7 to 13.6. Printing adds 4 ms to the main thread at 50, but nothing to the mean frame, because the GPU process takes longer than that anyway.
- The slowest 5% of the frames, with 50 printing, take 26 ms against 12.6 in the middle. The GPU process draws for 21 ms against 10.5. The main thread is busy for 25 ms against 10 and becomes a limit too: every part of it is larger, script (7.5 against 3.0), paint (4.5 against 1.9), style (3.7 against 1.4) and what the trace does not name (5.2 against 1.9) most of all. Idle, the main thread does little more (9.3 ms against 7.4), and the drawing takes 19 ms against 11.4.
- About a fifth of the main thread's time has no name in the trace, most of it inside the frame's own update.

**The largest cost is drawing the tiles' heads.** Below zoom 0.5 a tile shows only its head, stretched over the whole tile. The benchmark's camera stays between 0.3 and 0.5, so that is what it measures. Styles switched off in the page from outside, 50 printing, compared with the unchanged board in the same launch, 95% range over 7 or 8 launches:

| Switched off | Mean frame | p95 frame |
|---|---:|---:|
| The whole head | −6.7 ms (−9.3 to −5.2) | −10.1 ms (−12.8 to −9.5) |
| The head's gradient, with the plain colour in its place | −3.1 ms (−3.5 to −2.8) | −4.5 ms (−6.0 to −3.8) |
| What is in the head: label, dot, status, buttons | −2.4 ms (−2.6 to −1.9) | −2.7 ms (−3.6 to −2.2) |
| Rounded corners of the head alone | −0.3 ms (−0.7 to 0.3) | −0.5 ms (−1.2 to 0.6) |
| Rounded corners of the whole tile and all in it | −3.4 ms (−5.5 to −2.8) | −4.9 ms (−9.4 to −4.3) |
| The pulse of the status dot | 0.1 ms (−0.3 to 0.6) | 0.3 ms (−1.0 to 0.8) |
| Nothing (the unchanged board a second time) | −0.3 ms (−1.7 to 0.3) | −0.3 ms (−2.5 to 0.7) |

- The gradient runs from `--panel` to the same `--panel`. The plain colour would have saved about 3 ms of an 11.8 ms frame at 50 terminals, in all 8 launches between 2.0 and 5.2. That is about as large as the difference between two launches, and a later comparison between launches, 12 rounds, did not show it: −4.1 ms (−6.4 to 0.8). Above zoom 0.5 the head is a strip and the gain was not measured. It is not built, for that reason and because it does not look exactly the same. In all 21 pictures compared (three themes, four zooms, focus mode) some pixels differ: the gradient is dithered by one level, edges differ by up to 12 levels (the same style taken twice differed by up to 13 in some cases), and at zoom 1 the text of some heads is smoothed in grey with the gradient and in colour with the plain colour. It takes an enlarged picture to see it.
- The rows overlap and do not add up. Shadows, the dots of the board, blurred panels and the terminals' text did not pass the rule set for them one by one.
- **The benchmark never shows a terminal.** With the head over the whole tile its body has a height of 0. Zoomed to 0.8 to 1.0 instead, about 6 terminals can be read: a frame takes 10.7 ms (10.6–11.7), the GPU process 10.3 and the main thread 10.2, of which xterm's drawing 1.0, style 1.3 and layout 1.0. In the slowest 5% those three take 3.5, 3.1 and 3.1 ms of 20.
- **Zooming out resized the real consoles, and no longer does.** The body's height of 0 made xterm fit itself to 1 row and the console behind it to 5, and zooming in again made both large again: 21 rows, 5, then 22 in a test with 6 consoles. So the program in every visible console was told of a new window size each time the zoom passed 0.5 and 0.62. Now a terminal whose box has no height is not fitted, and it gets its size when it can be read again. Until then a console opened while zoomed out has xterm's own 24 rows, and one that main starts by itself, a team's, has 30. Once a console runs and its tile can be read, the tile tells main its size, and main passes it on only if the program has another.
- **The text of a terminal too small to read is not laid out.** The terminals now keep 21 rows when the board is zoomed out, where 38 of the 50 had 1 before, and xterm rewrites every row on each scroll although none of them is on show. With 49 of 50 printing and the camera moving, the p95 frame was longer than d823f58's in both measurements, of 12 rounds each: by 14.5 ms (7.1 to 18.7) on 20.4, and by 8.8 ms (4.9 to 12.8) on 18.8. That the rewriting of the rows is the cause was not isolated. So the rows of such a terminal now have `content-visibility: hidden`, as tiles off screen have. With that, compared with d823f58 in the 12 rounds of the second, 95% range of the difference within a round: mean frame +0.7 ms (−0.6 to 1.1) on 12.4, p95 frame +1.0 ms (−0.3 to 2.8). No difference was shown, but a small cost cannot be ruled out: both were up in 8 of the 12 rounds. Style is back where it was and layout below it. Script takes 0.8 ms a frame more (0.6 to 0.9), because xterm still writes the rows. The rule is on the rows and not on the whole body of the tile, because a console whose body is skipped loses the keyboard, or does not get it back from a dialog or another window. The load of the machine was under 30% before each launch.
- All 50 consoles use xterm's DOM renderer. There is no canvas in the page and no WebGL or canvas addon in the app, so Chromium's limit on live WebGL contexts does not matter here.
- Consoles that are off screen, or too small to read, still parse everything: about 30 pieces of output a second each, as many as the ones on show. xterm's own drawing does stop for them, but each scroll also refreshes the selection, and that rewrites every row whether xterm is paused or not: 307 rows a second for a skipped tile with 21 rows, against 697 for one on show with 22.
- Machine load before these launches: 13–29% (up to 60% before one of the launches with styles switched off). Same machine as above, window off screen, Roblox Studio open. Tracing slows the page, so none of the traced figures belongs beside the benchmark's table.

### Measured, not changed: idle consoles cost next to nothing

The plan was to blur the terminal of a console that is not focused and has been quiet for ten minutes, unless 50 idle consoles take less than 2% of one core. That was read on the window's process only, which stays below it while none is focused, so the plan was dropped. Main is at up to 3.3 and 5.5% in the table. Percent of one core over 20 or 30 s, lowest and highest:

| 50 idle consoles | Launches | Window | GPU process | Main |
|---|---:|---:|---:|---:|
| All 50 on screen, none focused | 2 | 0.02–0.05 | 0.07–0.13 | 0.4–3.3 |
| All 50 on screen, one focused | 2 | 0.01–0.4 | 0.07–0.15 | 0.4–0.6 |
| Zoom 1, about 6 on screen, none focused | 6 | 0.02–1.0 | 0.07–0.13 | 0.5–5.5 |
| Zoom 1, one focused | 3 | 6.3–7.9 | 2.1–2.4 | 0.5–0.7 |

- With all 50 on screen the zoom is 0.12, so no terminal is on show. That is why there are figures at zoom 1 too.
- A console that is not focused has no blinking cursor, so there was nothing for the plan to stop. The one that is focused costs 6 to 8%: its cursor blinks twice a second, but as a CSS animation, for which the page works out 165 frames a second. With that animation switched off from outside it was 0.2% (one launch).
- A console focused while zoomed out, and then left, kept the page at 165 frames a second after zooming in, at 4.3 to 6.0%, for as long as it was watched, up to three minutes, in 4 of 4 launches. In the two launches where it was looked at, two finished opacity transitions were still in the page's list of animations. Why they stay was not looked into.
- Machine load 11–29%.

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
- node-pty tells of an end only a second after the last output, so one that has ended would stay for as long as something it started (`start /b` in cmd) prints on. Two seconds after it was closed main stops reading it, and node-pty tells of the end a second or two later: the tile can be started again, and nothing counts the console any more. What it started runs on, as after any console that ends. The user is told that it cannot be paused or ended from here and that quitting ends it. Tried: after quitting, an ordinary program had ended within 1 s, one that ignores the closing within 5 s.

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

## Deliberate shortcuts

Each of these is marked in the code with a comment that begins with `ponytail:` and says the same in more words (`git grep -n "ponytail:"`). These are the ones that the work on trust, speed and a proactive Oracle added in December 2026. "Come back when" is what would make the longer way worth it. A dash means that the comment names nothing, so nobody will notice by themselves.

### Merging, worktrees and git

| Where | What stays open | Come back when |
|---|---|---|
| `src/main/fleet.ts`, new worktree | An app that ends between making a worktree and filling it leaves a folder without files, and its branch. The sweep keeps both. | Somebody has such folders: `git worktree remove --force` takes them away |
| `src/main/fleet.ts`, merge drivers | What a driver writes into other files stays there, and what somebody writes into the driver's own file while it runs does not. With two common commits, a file that you have renamed can reach a driver by its new name, unasked. | - |
| `src/main/fleet.ts`, before a push | What `origin` has is what git last saw there, so commits pushed from elsewhere since are counted as yours. | The number misleads: then the server has to be asked each time |
| `src/main/fleet.ts`, submodules | A commit in a submodule that no branch, tag or stash has, and that is not checked out, is not seen. | Such work gets lost: the reflog would name it |
| `src/main/fleet.ts`, links | Links are looked for once, so a junction made between the look and the merge gets past. | git itself refuses to write through a junction |
| `src/main/fleet.ts`, files behind links | A merge that fails while it writes puts files behind a junction back as well. | The same |
| `src/main/fleet.ts`, a team's card on another branch | Files are compared by name, so a further change in a file that the card shows is not noticed. | It misleads somebody: compare the two patches |
| `src/main/run.ts`, dangerous git settings | It is a list of what is known to be dangerous, and a new git can add a key. | After each upgrade of git or git-lfs: look through `git help config` |
| `src/main/run.ts`, hooks | One more git before every such call, some 35 ms on Windows. | - |
| `src/main/run.ts`, which `.git` | One that is taken away for just that moment, in a project inside another repository, has the outer folder named. | git tells what it found in the call that writes |
| `src/main/run.ts`, a `.git` file above | One in the folder above that names this repository passes, and the Git card writes there. | - |
| `src/main/run.ts`, time limits | A program that cannot be ended is not waited for, and Windows keeps its folder. | - |
| `src/main/run.ts`, LFS | Without git-lfs on the PATH a push goes on without a word. Files whose line in `.gitattributes` the commit does not have, or in a submodule, are not looked for. | Somebody misses such files: look for the pointers in what is pushed |
| `src/main/run.ts`, LFS in large commits | A commit of more than two million files is not pushed. | - |
| `src/shared/mergeReview.ts`, claimed files | Comparing them has a limit, at some 8,000 files against 100 patterns. What was not compared counts as outside. | A real merge gets there: compare folders first |

### Consoles, answers and stopping

| Where | What stays open | Come back when |
|---|---|---|
| `src/main/goal.ts` | A check gets no variables that are named like a secret. It can still reach the network and read files. | A sandbox of the operating system can be asked for |
| `src/main/platform.ts` | A batch file that adds much to its command line can still go over the limit of Windows. | - |
| `src/main/pty.ts`, closed consoles | About 1.4 MB stay for each closed console on Windows until the app quits. | There is a cheap way to know that nothing runs in it |
| `src/main/pty.ts`, failed starts | A start that fails inside node-pty keeps a thread. | - |
| `src/main/pty.ts`, consoles that end together | Those that end by themselves at the same moment can still crash the app on Windows. | node-pty 1.2.0 is out of beta |
| `src/main/pty.ts`, ending a tree | Its number can go to another program in the 0.2 to 0.7 seconds before `taskkill` looks it up. | Node or node-pty can end a program by its handle |
| `src/main/status.ts`, team rules | A command that is asked again before the first question was seen to go is left to you. | - |
| `src/main/status.ts`, the same question again | Its card takes an answer only after 15 seconds, where the first was never seen to go. | - |
| `src/main/suspend.ts`, macOS and Linux | The time a program was started is not compared, so another one with the number of a stopped job would be continued. | It happens: compare field 22 of `/proc/<pid>/stat`, or `lstart` |
| `src/main/suspend.ts`, Windows | Of a tree that keeps growing, what it started last runs on. | A native module for Windows job objects is worth it |
| `src/renderer/src/engine/consoles.ts`, plans | The next steps of a plan do not wait for "go to …" while you type. | - |
| `src/renderer/src/engine/consoles.ts`, after a reload | The bar of the emergency stop does not count a closed console that still runs. The stop itself pauses it. | - |
| `src/renderer/src/fleet/inboxModel.ts` | Two questions in a row that read the same count as one. | A "Continue?" that comes twice is answered by one key |
| `src/renderer/src/voice/planner.ts`, "tell maya, …" | One name that nothing ends is read as part of the message. | - |
| `src/renderer/src/voice/planner.ts`, closing | After a start or a message that failed a plan closes nobody, also not a console that has nothing to do with it. | - |
| `src/renderer/src/voice/actions.ts` | An ungroup is not followed, so a later step for that team means who was in it. | - |

### Oracle, the Inbox and the Night log

| Where | What stays open | Come back when |
|---|---|---|
| `src/renderer/src/voice/helm/notice.ts`, thresholds | They are fixed. | Somebody asks for settings |
| `src/renderer/src/voice/helm/notice.ts`, errors | An agent that gets from five errors to three to one is called stuck too. | - |
| `src/renderer/src/voice/helm/notice.ts`, "Not now" | It is kept in memory, so the half hour starts again with the app. | - |
| `src/renderer/src/voice/helm/notice.ts`, how much is read | 12,000 characters of each console. | - |
| `src/renderer/src/voice/helm/noticeScreen.ts`, numbers | Failures that differ only in a number look like one error coming back. | - |
| `src/renderer/src/voice/helm/noticeScreen.ts`, spinners | A CLI that swaps the words beside its spinner looks as if it had something new. | - |
| `src/renderer/src/voice/helm/noticeScreen.ts`, the last 200 lines | An error that arrives as another leaves them is not counted. | - |
| `src/renderer/src/voice/helm/tried.ts` | 12,000 characters, since a command line on Windows takes 32,767. | - |
| `src/renderer/src/fleet/away.ts` | More than 5,000 entries of one kind count as 5,000. | - |
| `src/renderer/src/nodes/PlanNode.tsx` | Up to 30 days of the Night log are read in one go, at most once a minute. | It is felt: keep the teams' records in a file of their own |
| `src/shared/types.ts` | Two projects whose paths share their first 200 characters count as one in the Night log. | - |
| `src/main/usage.ts` | Of a message more than 35 days old only the day is known. | - |
| `src/main/usage.ts`, logs that are away | Which log counts a shared history is kept in memory while a folder cannot be read. Where the cache is saved and the app started again before it is back, a fork can count its original's. | - |
| `src/main/sweep.ts` | A network folder that never answers holds up the morning sweep. | It happens: read in a process of its own |

### Planning, the empty board and tests

| Where | What stays open | Come back when |
|---|---|---|
| `src/shared/fleet.ts` | Two patterns that overlap only in part, such as `src/a*` and `src/*.ts`, are not pointed out. | Leads turn out to plan in patterns: compare them over `git ls-files` |
| `src/shared/live.ts` | Beyond the first 200 files of a worker, two workers on the same file go unseen. | - |
| `src/renderer/src/chrome/EmptyBoard.tsx` | A key in the few milliseconds before the install line is typed stands before it. Nothing runs without your Enter. | - |
| `src/renderer/src/chrome/readiness.ts` | Which shell an install line is for goes by how the line ends. | A third kind of line comes: it needs a field of its own |
| `scripts/test-unit.mjs`, the limit | A test that never ends is stopped after ten minutes, and a newer Node has no limit for a whole file. | - |
| `scripts/test-unit.mjs`, Ctrl+C | A run that is ended leaves its temp folder behind. | - |
| `test/e2e/harness.ts` | A test of pull requests has to look for a `gh.exe` before it starts. | - |

## Review and local validation

The final review checked stale-commit evidence, worktree changes during checks, generated phone JavaScript, nested-dialog focus, recovery save ordering, import side effects, live-console/team protection, and offscreen terminal continuity. Regression tests cover these boundaries. A generated-script syntax error and dropping passive saved documents during import were found and fixed during review.

On Linux, with an Intel Core i5-5350U, the final steady-state benchmark measured:

| Terminals | p95 frame interval | Worst frame | Echo response | Renderer JS heap |
|---|---:|---:|---:|---:|
| 20 | 51 ms | 197 ms | 235 ms | 13 MiB |
| 50 | 95 ms | 918 ms | 224 ms | 25 MiB |

Both cases met the regression ceilings. The long worst frame remains a performance limitation; these figures do not imply smooth 60 FPS. The benchmark uses a controlled shell-output workload and headless Chromium, not 50 live model sessions. Windows and real authenticated agent compatibility were not exercised in that pass; the Windows figures are under Performance. Legacy IPC result types and custom canvas accessibility remain incremental work, as described above.

Validation completed: strict and standard typechecking, lint (existing advisory React warnings remain), production build, 805 passing unit tests with 25 skips, and both benchmark cases. A full E2E run passed 113 tests and exposed the phone-script issue; the subsequent 33-test targeted run passed 30 and exposed the HEAD/diff-panel issues. After those fixes, all 11 checks in the affected live-work and smoke files passed. The other targeted phone, recovery, offscreen, board, session, web and approval checks passed. No Windows or authenticated real-agent tests were run.
