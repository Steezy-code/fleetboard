# Changelog

## 0.3.0

### Read this first if you used Gemini in Fleetboard on Windows

Dismissing a **Gemini** team member could empty folders inside your `~/.gemini`: chats, history, skills. Builds from `master` since 2026-10-25 could do the same with **Antigravity**, also after a brainstorm or a plan, and lose its conversations. Deleting a skill or an account profile that was a link, or held one, did the same to the folder behind it. There was no error.

- **Look at** `history`, `tmp`, `skills` and `antigravity-cli/conversations` in `C:\Users\<you>\.gemini`.
- **If something is missing**, only a backup of your own brings it back (File History, OneDrive, a copy of the disk). Fleetboard has none.
- **Not touched:** files directly in `~/.gemini`, such as the sign-in and the settings.

It was seen with a newer Electron than the one in the releases up to 0.2.1, which was not tried. This version takes out the link and leaves alone what it leads to.

### New

- **Oracle speaks first:** it points out an agent that is stuck, two workers on the same file, a team that is ready with tasks left over, and a console close to its token limit. It asks and never acts. Settings › Planning and teams turns it off.
- **Worth a look**, on the Ready card, on the phone and in Finish: where to read first before you merge, such as tests that were taken out, what looks like a key, or a change to what CI runs.
- **Write digest** puts today on the board as one document.
- An empty board offers three things to do, and says when your agent is missing or does not run.
- A plan shows what past teams suggest it will take, and which of its tasks claim the same file.
- Brainstorm ideas name the files they rest on.

### Safer

- **An answer counts only for what was on screen.** Pressing Enter twice, or a "yes" that comes late, no longer approves a question that nobody has read.
- **What you see is what is merged and pushed.** A merge that would end in a conflict, or that would go over work you have not committed or files that git ignores, is not started, and the message says what is in the way.
- The emergency stop freezes every agent with all that it has started, and says when it could not.
- Files outside your projects are out of reach for the app's own handlers, and a program that lies in a project folder no longer runs in place of `git` or `gh`.
- Checks run without your credentials.
- A save that fails is tried again, and you are asked before changes are lost.
- What you open while a playbook starts its team stays open, with what you typed in it.

### Faster and lighter

- On Windows a closed console gives back about 30 MB.
- Closing many consoles at once no longer risks a crash.
- Saving a large board takes about half as long.

### Works differently now

- **A plain terminal gets only what you send it by name.** What you type in the bar with a terminal selected starts a new agent instead.
- The commit that Finish makes runs no hooks, so a formatter in a `pre-commit` hook does not run there. Commit in the Git card runs them as before.
- A pull over uncommitted work is refused also where git is set to stash it for you.
- Closing ten agents takes about two seconds, since they are ended one after another.

What is known and still open is in [docs/HARDENING.md](docs/HARDENING.md).
