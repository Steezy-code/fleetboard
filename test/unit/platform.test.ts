// Windows support that can be checked anywhere: reading npm's .cmd wrappers, cmd.exe quoting, PATH
// lookup whatever the variable's case. (Process trees and PowerShell consoles are covered by CI on Windows.)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { cmdExpansion, cmdQuote, findExecutable, launch, launchOptions, pathOf, shimScript } from '../../src/main/platform'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-platform-'))

test("an npm .cmd wrapper gives the script it runs with node; anything else doesn't", () => {
  const pkg = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code')
  fs.mkdirSync(pkg, { recursive: true })
  fs.writeFileSync(path.join(pkg, 'cli.js'), '')
  const shim = path.join(dir, 'claude.cmd')
  // what npm writes (cmd-shim), CRLF and all
  fs.writeFileSync(
    shim,
    [
      '@ECHO off',
      'GOTO start',
      ':find_dp0',
      'SET dp0=%~dp0',
      'EXIT /b',
      ':start',
      'SETLOCAL',
      'CALL :find_dp0',
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ') ELSE (',
      '  SET "_prog=node"',
      '  SET PATHEXT=%PATHEXT:;.JS;=;%',
      ')',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*'
    ].join('\r\n')
  )
  assert.equal(shimScript(shim), path.join(dir, 'node_modules\\@anthropic-ai\\claude-code\\cli.js'.replace(/\\/g, path.sep)))
  const other = path.join(dir, 'build.cmd')
  fs.writeFileSync(other, '@echo off\r\nmsbuild %*\r\n')
  assert.equal(shimScript(other), null)
  assert.equal(shimScript(path.join(dir, 'missing.cmd')), null)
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

test('what cmd.exe would expand on a command line is recognised, and nothing else is', () => {
  const env = { FOO: '1', 'MY VAR': '2', 'FOO BAR': '3', Path: 'C:\\bin', 'ProgramFiles(x86)': 'x', 'Q" "Q': 'x' }
  const yes: [string[], string][] = [
    [['print %GITHUB_TOKEN%'], '%GITHUB_TOKEN%'],
    [['%PATH%'], '%PATH%'],
    [['a %x% b'], '%x%'],
    [['%TOKEN:~0, 99%'], '%TOKEN:~0, 99%'],
    [['%TOKEN:a= b%'], '%TOKEN:a= b%'],
    [['say %MY VAR% now'], '%MY VAR%'],
    [['%my var%'], '%my var%'],
    [['%MY VAR:~0, 9%'], '%MY VAR:~0, 9%'],
    [['%foo: anything%'], '%foo: anything%'],
    [['%programfiles(X86)%'], '%programfiles(X86)%'],
    // split across two arguments
    [['%FOO', 'BAR%'], '%FOO BAR%'],
    [['%FOO:1', '=x%'], '%FOO:1 =x%'],
    // the first % opens nothing, so the second does
    [['100% of %PATH%'], '%PATH%'],
    // characters cmd drops on the way to a batch file, which may expand what is left again
    [['hi %FAKE_\rTOKEN% x'], '%FAKE_TOKEN%'],
    [['%FAKE_TOKEN\r%'], '%FAKE_TOKEN%'],
    [['%MY\r VAR%'], '%MY VAR%'],
    [['%FAKE_TOKEN\r:~0,3%'], '%FAKE_TOKEN:~0,3%'],
    [['%MY^ VAR%'], '%MY VAR%'],
    [['%MY^\r^ VAR^%'], '%MY VAR%'],
    [['!MY\r VAR!'], '!MY VAR!'],
    // cmd's own, which no environment lists
    [['%=C:%'], '%=C:%'],
    [['%RANDOM%'], '%RANDOM%'],
    // one word between two % is refused whether or not it is set: a batch file may set it
    [['10%-20%'], '%-20%'],
    // a name that only the quoting makes
    [['%Q', 'Q%'], '%Q" "Q%'],
    // the delayed form, for a batch file that switches it on
    [['hi !FOO! there'], '!FOO!'],
    [['!my var!'], '!my var!'],
    [['!FOO:~0,9!'], '!FOO:~0,9!'],
    [['!F^OO!'], '!FOO!']
  ]
  for (const [args, span] of yes) assert.equal(cmdExpansion(['agent.cmd', ...args], env), span, JSON.stringify(args))
  assert.ok(cmdExpansion(['%TOKEN:"=%'], env))
  for (const no of ['100% done', '50% of it, then 20%', 'no percent', '% spaced %', '%"quoted"%', 'at 50% now: then 20%', '50%off: then 20%', '100%=all, 50%=half', '%NOT SET%', 'wow! really! yes', '!NOPE!'])
    assert.equal(cmdExpansion([no], env), null, no)
  assert.equal(cmdExpansion(['50%', '20%'], env), null, 'two arguments that name nothing between them')
  assert.equal(cmdExpansion(['up 50%\r\n20% down'], env), null, 'percentages on two lines')
})

test('an argument cmd.exe would expand is refused end to end', { skip: process.platform !== 'win32' }, () => {
  // a batch file that is not an npm shim, so it goes through cmd.exe; it writes down what reached it
  const seen = path.join(dir, 'seen.txt')
  const agent = path.join(dir, 'agent.cmd')
  fs.writeFileSync(agent, `@echo off\r\n>"${seen}" echo %*\r\n`)
  // started the way cli.ts starts one
  const env = { ...process.env, 'FB MY VAR': 'leaked', 'FB_A FB_B': 'leaked' }
  const start = (...prompt: string[]) => {
    fs.rmSync(seen, { force: true })
    const l = launch(agent, ['-p', ...prompt], env)
    const r = spawnSync(l.file, l.args, { env, ...launchOptions(l) })
    assert.equal(r.status, 0)
    return fs.readFileSync(seen, 'utf8').trim()
  }
  assert.equal(start('100% done, a & b'), '-p "100% done, a & b"', 'an ordinary prompt gets there as written')
  for (const prompt of ['who is %USERNAME%', '%USERNAME:~0, 99%', '%USERNAME:?= x%']) {
    assert.throws(() => start(prompt), /would replace %USERNAME/, prompt)
    assert.ok(!fs.existsSync(seen), 'nothing was started')
  }
  assert.equal(start('50%off: then 20%'), '-p "50%off: then 20%"', 'percentages that name no variable')
  assert.throws(() => start('it is %FB MY VAR%'), /would replace %FB MY VAR%/)
  assert.throws(() => start('%FB_A', 'FB_B%'), /would replace %FB_A FB_B%/)
  assert.ok(!fs.existsSync(seen), 'nothing was started')
  for (const prompt of ['hi %FB_\rTOKEN% x', '%FB_TOKEN\r%', '%FB\r MY VAR%', '%FB_TOKEN\r:~0,3%', '%FB^ MY VAR%']) assert.throws(() => start(prompt), /would replace %FB/, JSON.stringify(prompt))
  assert.ok(!fs.existsSync(seen), 'nothing was started')
  // Windows gives a child these even when the environment it is started with leaves them out
  assert.throws(() => launch(agent, ['%SystemRoot: x%'], {}), /would replace %SystemRoot: x%/)
})
