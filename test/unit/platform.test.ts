// Windows support that can be checked anywhere: reading npm's .cmd wrappers, cmd.exe quoting, PATH
// lookup whatever the variable's case. (Process trees and PowerShell consoles are covered by CI on Windows.)
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { cmdQuote, findExecutable, launch, launchOptions, pathOf, shimTarget, type Launch } from '../../src/main/platform'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-platform-'))
// it holds copies of node.exe
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))
const windows = { skip: process.platform !== 'win32' }

/** What npm's cmd-shim writes for a program, and for one it runs with node (generated with npm's own, CRLF and all). */
const SHIM_HEAD = '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n'
const exeShim = (target: string) => SHIM_HEAD + '"%dp0%\\' + target + '"   %*\r\n'
const nodeShim = (target: string) =>
  SHIM_HEAD +
  '\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\n' +
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\' + target + '" %*\r\n'
/** What pnpm writes (@zkochan/cmd-shim): it names the script twice, by %~dp0, and the script is outside the shim's folder. */
const pnpmShim = (target: string) =>
  '@SETLOCAL\r\n@IF NOT DEFINED NODE_PATH (\r\n  @SET "NODE_PATH=C:\\pnpm\\global\\v11\\node_modules"\r\n) ELSE (\r\n  @SET "NODE_PATH=C:\\pnpm\\global\\v11\\node_modules;%NODE_PATH%"\r\n)\r\n' +
  '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\' + target + '" %*\r\n) ELSE (\r\n  @SET PATHEXT=%PATHEXT:;.JS;=;%\r\n  node  "%~dp0\\' + target + '" %*\r\n)\r\n'
const shims = path.join(dir, 'npm')
const shim = (name: string, text: string) => {
  const file = path.join(shims, name + '.cmd')
  fs.mkdirSync(shims, { recursive: true })
  fs.writeFileSync(file, text)
  return file
}
/** An empty file in the folder the shims are in. Only one that may be run counts as a program, off Windows. */
const target = (...rel: string[]) => {
  const file = path.join(shims, ...rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '', { mode: 0o755 })
  return file
}

test("an npm .cmd wrapper gives what it runs, and whether with node; anything else doesn't", () => {
  const js = target('node_modules', '@x', 'cli', 'cli.js')
  const bare = target('node_modules', 'cline', 'bin', 'cline')
  const exe = target('node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')
  assert.deepEqual(shimTarget(shim('js', nodeShim('node_modules\\@x\\cli\\cli.js'))), { file: js, node: true })
  assert.deepEqual(shimTarget(shim('bare', nodeShim('node_modules\\cline\\bin\\cline'))), { file: bare, node: true })
  assert.deepEqual(shimTarget(shim('exe', exeShim('node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe'))), { file: exe, node: false })
  assert.deepEqual(shimTarget(shim('dots', exeShim('node_modules\\x\\..\\@anthropic-ai\\claude-code\\bin\\claude.exe'))), { file: exe, node: false })

  // a .js script may be anywhere: project-local node_modules\.bin and pnpm's global bin both point outside their folder
  for (const f of ['outside.exe', 'outside.js', 'outside']) fs.writeFileSync(path.join(dir, f), '', { mode: 0o755 })
  assert.deepEqual(shimTarget(shim('up', nodeShim('..\\outside.js'))), { file: path.join(dir, 'outside.js'), node: true })
  assert.deepEqual(shimTarget(shim('pnpm', pnpmShim('..\\outside.js'))), { file: path.join(dir, 'outside.js'), node: true })
  fs.mkdirSync(path.join(shims, 'folder.exe'))
  fs.mkdirSync(path.join(shims, 'node_modules', 'folder.js'))
  const plainExe = '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n'
  for (const [why, text] of [
    ['outside its folder', exeShim('..\\outside.exe')],
    ['a script without .js outside its folder', nodeShim('..\\outside')],
    ['a script that is a folder', nodeShim('node_modules\\folder.js')],
    ['outside, the long way round', exeShim('node_modules\\..\\..\\outside.exe')],
    ['not there', exeShim('node_modules\\gone.exe')],
    ['a script that is not there', nodeShim('node_modules\\gone')],
    ['a folder', exeShim('folder.exe')],
    ['a script without .js for another program', nodeShim('node_modules\\cline\\bin\\cline').replace('_prog=node"', '_prog=python"')],
    ['a wrapper that does something of its own first', '@echo off\r\nset KEY=1\r\n' + plainExe],
    ['more after the program', exeShim('node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe') + 'echo done\r\n'],
    ['not a shim', '@echo off\r\nmsbuild %*\r\n']
  ] as const) assert.equal(shimTarget(shim('other', text)), null, why)
  assert.equal(shimTarget(path.join(shims, 'missing.cmd')), null)
})

test('what an npm wrapper runs is started without cmd.exe, and gets any text as written', windows, () => {
  const text = ['--append-system-prompt', 'You are w,\n100% of %PATH%! \u201C\u4F60\u597D\u201D \u{1F916}\r\n"x" & echo no ^ | <>', '', 'end\\']
  const report = "require('fs').writeFileSync(process.env.FB_SEEN, JSON.stringify(process.argv.slice(2)))"
  const out = path.join(dir, 'argv.json')
  const env = { ...process.env, FB_SEEN: out }
  fs.writeFileSync(target('dummy', 'cli.js'), report)
  fs.writeFileSync(target('dummy', 'cli'), report)
  // the program is a copy of node, which is given the script to run as its first argument
  fs.copyFileSync(process.execPath, target('dummy', 'tool.exe'))
  const script = path.join(shims, 'dummy', 'cli.js')
  for (const [file, before] of [
    [shim('t-js', nodeShim('dummy\\cli.js')), []],
    [shim('t-bare', nodeShim('dummy\\cli')), []],
    [shim('t-exe', exeShim('dummy\\tool.exe')), [script]]
  ] as [string, string[]][]) {
    fs.rmSync(out, { force: true })
    const l = launch(file, [...before, ...text], env)
    assert.equal(l.line, undefined, file)
    assert.equal(spawnSync(l.file, l.args, { env, ...launchOptions(l) }).status, 0)
    assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), text, file)
  }
  // a project's node_modules\.bin, and pnpm 11's global bin: the script is beside the shim's folder, not in it
  fs.writeFileSync(target('..', 'project', 'node_modules', 'pkg', 'cli.js'), report)
  fs.writeFileSync(target('..', 'pnpm', 'global', 'v11', 'node_modules', 'pkg', 'cli.js'), report)
  for (const [at, wrapper] of [
    [path.join(dir, 'project', 'node_modules', '.bin'), nodeShim('..\\pkg\\cli.js')],
    [path.join(dir, 'pnpm', 'bin'), pnpmShim('..\\global\\v11\\node_modules\\pkg\\cli.js')]
  ]) {
    fs.mkdirSync(at)
    fs.writeFileSync(path.join(at, 'tool.cmd'), wrapper)
    fs.rmSync(out, { force: true })
    const l = launch(path.join(at, 'tool.cmd'), text, env)
    assert.equal(l.line, undefined, at)
    assert.equal(spawnSync(l.file, l.args, { env, ...launchOptions(l) }).status, 0)
    assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), text, at)
  }
  fs.writeFileSync(target('..', 'beside'), report)
  for (const [bad, wrapper] of [['..\\outside.exe', exeShim('..\\outside.exe')], ['dummy\\gone.exe', exeShim('dummy\\gone.exe')], ['..\\beside', nodeShim('..\\beside')]]) {
    const file = shim('t-bad', wrapper)
    assert.throws(() => launch(file, text, env), /starts through a \.cmd file/, bad)
    assert.ok(launch(file, ['--version'], env).line)
  }
})

test('cmd.exe quoting keeps spaces, quotes and trailing backslashes intact', () => {
  assert.equal(cmdQuote('plain'), 'plain')
  assert.equal(cmdQuote('two words'), '"two words"')
  // doubled, not backslash-escaped: cmd.exe counts raw quotes, so \" would end the quoted run and
  // let whatever follows be read as shell syntax (model-written prompts reach this on Windows)
  assert.equal(cmdQuote('say "hi"'), '"say ""hi"""')
  assert.equal(cmdQuote('x" & calc & "y'), '"x"" & calc & ""y"', 'a quote cannot break out into a command')
  assert.equal(cmdQuote('C:\\dir with space\\'), '"C:\\dir with space\\\\"')
  assert.equal(cmdQuote(''), '""')
  assert.equal(cmdQuote('a&b'), '"a&b"')
})

test('PATH is found whatever its case (Windows spells it Path)', () => {
  assert.equal(pathOf({ Path: 'C:\\bin' }), 'C:\\bin')
  assert.equal(pathOf({ PATH: '/usr/bin', Path: 'x' }), '/usr/bin')
  assert.equal(pathOf({}), '')
  const bin = path.join(dir, 'bin')
  fs.mkdirSync(bin)
  // Windows needs an extension from PATHEXT (and prefers it in that order); POSIX the executable bit
  const tool = path.join(bin, process.platform === 'win32' ? 'mytool.cmd' : 'mytool')
  fs.writeFileSync(tool, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', { mode: 0o755 })
  assert.equal(findExecutable('mytool', { Path: bin, PATHEXT: '.COM;.EXE;.BAT;.CMD' }), tool)
  assert.equal(findExecutable('nothere', { PATH: bin }), null)
})

/** How a C runtime (post-2008 MSVCRT/UCRT, CommandLineToArgvW) splits a command line into argv. */
function crtSplit(line: string): string[] {
  const out: string[] = []
  let i = 0
  while (i < line.length) {
    while (line[i] === ' ' || line[i] === '\t') i++
    if (i >= line.length) break
    let arg = ''
    let quoted = false
    while (i < line.length && (quoted || (line[i] !== ' ' && line[i] !== '\t'))) {
      if (line[i] === '\\') {
        let n = 0
        while (line[i] === '\\') (n++, i++)
        // backslashes count only before a quote: 2n give n and leave the quote to act; 2n+1 give n and a literal quote
        if (line[i] !== '"') arg += '\\'.repeat(n)
        else {
          arg += '\\'.repeat(Math.floor(n / 2))
          if (n % 2) (arg += '"', i++)
        }
      } else if (line[i] === '"') {
        if (quoted && line[i + 1] === '"') (arg += '"', (i += 2))
        else (quoted = !quoted, i++)
      } else arg += line[i++]
    }
    out.push(arg)
  }
  return out
}

test('a prompt with backslashes and quotes reaches a .cmd CLI as one argument', () => {
  for (const prompt of ['x\\" --dangerously-skip-permissions', 'a\\\\" b', 'path C:\\dir\\ "quoted" \\"end', 'ends with \\', 'plain " quote']) {
    const line = ['agent.exe', '-p', prompt].map(cmdQuote).join(' ')
    assert.deepEqual(crtSplit(line), ['agent.exe', '-p', prompt], JSON.stringify(prompt))
  }
})

/** Not an npm shim, so it goes through cmd.exe; it writes down what reached it. */
const seen = path.join(dir, 'seen.txt')
const agent = path.join(dir, 'agent.cmd')
fs.writeFileSync(agent, `@echo off\r\n>"${seen}" echo %*\r\n`)

test('text Windows could change on the way to a .cmd is refused, whole, before anything starts', windows, () => {
  const refused = [
    '100%', '%PATH%', 'hi!', '!FOO!', '!FAKE_%TOKEN!', '%MY! VAR%',
    'one\ntwo', 'one\rtwo', 'nul\0', '\x1b[31m', '\x7f',
    // characters a console codepage turns into cmd's own: % and !, a double quote, & | > and a line break
    '\uFF05', '\u066A', '\u2030', '\uFF01', '\u01C3', '\u00A1',
    '\u201Cquoted\u201D', '\u201F', '\u2036', '\uFF02',
    '\uFF06', '\uFF5C', '\u2223', '\u00A6', '\u203A', '\uFF1E', '\u25D9',
    // where cmd splits one argument into two
    '\u0085', '\u180E',
    // and any other, whatever it may turn into
    'caf\u00E9', 'it\u2019s', '\u4F60\u597D', '\u{1F916}'
  ]
  const why = /^Error: agent starts through a \.cmd file, and the text passed to it has a character Windows could change on the way \(anything other than plain English letters, digits and punctuation, or a % or !\)\. Install a version of agent that is a \.exe or a Node script to run it from here\.$/
  for (const bad of refused) for (const args of [[bad], ['-p', 'fine', 'a ' + bad + ' b', '--last']]) assert.throws(() => launch(agent, args, process.env), why, JSON.stringify(bad))
  assert.throws(() => launch(path.join(dir, 'agent.BAT'), ['%'], process.env), /starts through a \.bat file/)
  launch(agent, [Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join('').replace(/[%!]/g, '') + '\t'], process.env)
})

const PATH_REFUSED = /^Error: (.+) starts through a \.cmd file whose path has a character Windows could change on the way\. Move or reinstall \1 into a folder named with plain letters and digits to run it from here\.$/

test('a .cmd in a folder named with letters of any language still starts', windows, () => {
  const home = path.join(dir, 'Jos\u00E9 Du\u0161an \u4F60 (x86) #1 & co')
  fs.mkdirSync(home)
  const tool = path.join(home, 'tool.cmd')
  fs.copyFileSync(agent, tool)
  fs.rmSync(seen, { force: true })
  const l = launch(tool, ['--version'], process.env)
  assert.equal(spawnSync(l.file, l.args, { cwd: dir, env: process.env, ...launchOptions(l) }).status, 0)
  assert.equal(fs.readFileSync(seen, 'utf8').trim(), '--version')
})

test('a .cmd whose path has a character Windows could change is refused; a program or an npm wrapper there is not', windows, () => {
  const refused = [
    '100%', 'hi!', 'a\tb', '\x7f',
    // what a console codepage turns into a double quote, > & | or a line break, or splits a path at
    '\u201F', '\u201Cb\u201D', '\u203A', '\uFF06', '\uFF5C', '\u2223', '\u25D9', '\u0085', '\u180E',
    // the same among what Unicode calls letters and marks: \u01C3 becomes !, \u01C0 becomes |, the others a double quote
    '\u01C3', '\u01C0', '\u02B9', '\u02BA', 'u\u0308', '\u030E',
    // and whatever else is not a letter or a digit
    '\u2019', '\u00A0', '\u{1F916}', '\uD83E',
    // a long path is checked as quickly as a short one
    'a'.repeat(200) + '\u201F'
  ]
  for (const bad of refused) {
    for (const file of [path.join(dir, 'a' + bad + 'b', 'agent.cmd'), path.join(dir, 'agent' + bad + '.cmd')]) assert.throws(() => launch(file, ['--version'], process.env), PATH_REFUSED, JSON.stringify(bad))
    const exe = path.join(dir, 'a' + bad + 'b', 'agent.exe')
    assert.deepEqual(launch(exe, ['--version'], process.env), { file: exe, args: ['--version'] }, JSON.stringify(bad))
  }
  // an npm wrapper is not run by cmd.exe, so its folder may have any name
  const odd = path.join(dir, 'a\u201F & b\u203A')
  fs.mkdirSync(path.join(odd, 'pkg'), { recursive: true })
  fs.writeFileSync(path.join(odd, 'pkg', 'cli.js'), '')
  fs.writeFileSync(path.join(odd, 'tool.cmd'), nodeShim('pkg\\cli.js'))
  assert.equal(launch(path.join(odd, 'tool.cmd'), ['--version'], process.env).args[0], path.join(odd, 'pkg', 'cli.js'))
})

// These wrappers print their own path and read it back: the console's codepage makes a double quote of the
// curly one and > of the angle, and cmd.exe then runs what follows the &. (`ver` prints the Windows version.)
for (const [folder, body] of [
  ['a\u201F & ver\u203APWNED.txt & rem x', `for /f "delims=" %%a in ('echo "%~f0"') do cmd /d /c echo %%a`],
  ['a\u201Cb\u201D & ver\u203APWNED.txt & rem x', `for /f "delims=" %%a in ('dir /b /s "%~dp0o.cmd"') do cmd /d /c "%%a"`]
])
  test(`a .cmd in a folder named ${folder} is refused, and nothing is started`, windows, () => {
    const work = fs.mkdtempSync(path.join(dir, 'named-'))
    const tool = path.join(work, folder, 'tool.cmd')
    fs.mkdirSync(path.dirname(tool))
    fs.writeFileSync(tool, `@echo off\r\n${body}\r\n`)
    fs.writeFileSync(path.join(work, folder, 'o.cmd'), '@echo off\r\n')
    let started = false
    let refusal: unknown
    try {
      const l = launch(tool, ['--version'], process.env)
      started = true
      spawnSync(l.file, l.args, { cwd: work, env: process.env, ...launchOptions(l) })
    } catch (e) {
      refusal = e
    }
    assert.ok(!fs.existsSync(path.join(work, 'PWNED.txt')), 'the folder name ran as a command')
    assert.equal(started, false)
    assert.match(String(refusal), PATH_REFUSED)
  })

test('any other launch takes such text as it is', () => {
  const text = ['100% of %PATH%!', 'one\ntwo', '\u201Cquoted\u201D']
  const exe = path.join(dir, 'agent.exe')
  assert.deepEqual(launch(exe, text, process.env), { file: exe, args: text })
})

test('what is not refused reaches a .cmd as written, by the one line both ways of starting it use', windows, () => {
  const text = 'a & b | c < d > e ^ f (g) "h" it is, 5'
  const l = launch(agent, ['-p', text, 'x" & echo PWNED>PWNED.txt & rem '], process.env)
  assert.deepEqual(l.args, [l.line])
  const r = spawnSync(l.file, l.args, { cwd: dir, env: process.env, ...launchOptions(l) })
  assert.equal(r.status, 0)
  assert.match(fs.readFileSync(seen, 'utf8'), /^-p "a & b \| c < d > e \^ f \(g\) ""h"" it is, 5" "x"" & echo PWNED>PWNED\.txt & rem "/)
  assert.ok(!fs.existsSync(path.join(dir, 'PWNED.txt')))
})

test('text that is too long for a command line of Windows is refused before the start, and what just fits is not', windows, () => {
  const own = path.join(dir, 'length')
  fs.mkdirSync(own)
  const script = path.join(own, 'length.cjs')
  fs.writeFileSync(script, 'console.log(process.argv[2].length)')
  const batch = path.join(own, 'batch.cmd')
  // no paths in here: its own line has the same limit, and with a longer path to node it would be the first to go over it
  fs.writeFileSync(batch, '@node length.cjs %*\r\n')
  const env = { ...process.env, PATH: path.dirname(process.execPath) }
  const started = (l: Launch) => spawnSync(l.file, l.args, { encoding: 'utf8', cwd: own, env, ...launchOptions(l) })
  for (const [file, before, most, unit] of [
    [process.execPath, [script], '32,766', 'a "b\\" c\\ '],
    [batch, [], '8,191', 'word ']
  ] as const) {
    const text = (n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n)
    const refusal = (n: number) => {
      try {
        return void launch(file, [...before, text(n)], process.env)
      } catch (e) {
        return e as NodeJS.ErrnoException
      }
    }
    let fits = 1000
    let not = 40_000
    while (not - fits > 1) {
      const n = (fits + not) >> 1
      if (refusal(n)) not = n
      else fits = n
    }
    assert.equal(started(launch(file, [...before, text(fits)], process.env)).stdout.trim(), String(fits), 'as Windows hands it on')
    const { code, message } = refusal(not)!
    assert.equal(code, 'E2BIG')
    assert.ok(message.includes(` was not started: `) && message.includes(`Windows takes no more than ${most}.`), message)
    // and it is Windows that would not have taken it
    const line = `/d /s /c "${[batch, text(not)].map(cmdQuote).join(' ')}"`
    const raw = file === batch ? started({ file: process.env.ComSpec!, args: [line], line }) : started({ file, args: [...before, text(not)] })
    assert.match(`${raw.error} ${raw.stderr}`, /ENAMETOOLONG|too long/)
  }
})

test('a program whose name only ends in cmd.exe gets its arguments one by one, like any other', windows, () => {
  const out = path.join(dir, 'own-argv.json')
  const script = path.join(dir, 'own-argv.cjs')
  fs.writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)))`)
  // a copy of node, given the script to run as its first argument
  const exe = path.join(dir, 'my-cmd.exe')
  fs.copyFileSync(process.execPath, exe)
  const text = ['-p', 'fix the "login" page --dangerously-skip-permissions', '']
  const l = launch(exe, [script, ...text], process.env)
  assert.deepEqual(launchOptions(l), { windowsHide: true })
  assert.equal(spawnSync(l.file, l.args, { env: process.env, ...launchOptions(l) }).status, 0)
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), text)
  for (const cmd of ['cmd.exe', 'C:\\WINDOWS\\system32\\CMD.EXE', 'C:/Windows/System32/cmd.exe']) assert.deepEqual(launchOptions({ file: cmd, args: [] }), { windowsVerbatimArguments: true, windowsHide: true }, cmd)
})
