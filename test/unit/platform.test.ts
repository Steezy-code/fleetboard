// Windows support that can be checked anywhere: reading npm's .cmd wrappers, cmd.exe quoting, PATH
// lookup whatever the variable's case. (Process trees and PowerShell consoles are covered by CI on Windows.)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { cmdQuote, findExecutable, launch, launchOptions, pathOf, shimScript } from '../../src/main/platform'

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

/** Not an npm shim, so it goes through cmd.exe; it writes down what reached it. */
const seen = path.join(dir, 'seen.txt')
const agent = path.join(dir, 'agent.cmd')
fs.writeFileSync(agent, `@echo off\r\n>"${seen}" echo %*\r\n`)
const windows = { skip: process.platform !== 'win32' }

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

test('a .cmd in a folder named in any language still starts; one with a % or ! in its path does not', windows, () => {
  const home = path.join(dir, 'Jos\u00E9 \u4F60')
  fs.mkdirSync(home)
  const tool = path.join(home, 'tool.cmd')
  fs.copyFileSync(agent, tool)
  fs.rmSync(seen, { force: true })
  const l = launch(tool, ['--version'], process.env)
  assert.equal(spawnSync(l.file, l.args, { cwd: dir, env: process.env, ...launchOptions(l) }).status, 0)
  assert.equal(fs.readFileSync(seen, 'utf8').trim(), '--version')
  for (const bad of ['100%', 'hi!']) assert.throws(() => launch(path.join(dir, bad, 'agent.cmd'), [], process.env), /^Error: agent starts through a \.cmd file whose path has a % or !, which Windows could change on the way\. Install it in another folder to run it from here\.$/)
})

test('any other launch takes such text as it is', () => {
  const text = ['100% of %PATH%!', 'one\ntwo', '\u201Cquoted\u201D']
  const exe = path.join(dir, 'agent.exe')
  assert.deepEqual(launch(exe, text, process.env), { file: exe, args: text })
  // the npm wrapper of the first test: node runs its script
  if (process.platform === 'win32') assert.deepEqual(launch(path.join(dir, 'claude.cmd'), text, process.env).args.slice(1), text)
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
