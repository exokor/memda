'use strict';

// packages/shared/platform/shell.js.
//
// quoteCmdArg is checked against cross-spawn's own published vectors. cross-spawn is not a
// dependency of this repository (and this repository forbids adding one), so the reference escaper below
// is copied VERBATIM from cross-spawn@7.0.6 lib/util/escape.js (MIT, (c) 2014 IndigoUnited), and the
// argument list is cross-spawn's own published test data from test/index.test.js
// ("should handle arguments with shell special chars", plus the node_modules/.bin shim case
// "should double escape when executing `node_modules/.bin/<file>.cmd`").

const assert = require('node:assert/strict');
const { test } = require('node:test');

const shell = require('../../packages/shared/platform/shell.js');

// ── reference implementation, copied verbatim from cross-spawn@7.0.6 lib/util/escape.js (MIT) ──
const CMD_META_CHARS_RE = /([()\][%!^"`<>&|;, *?])/g;
function referenceEscapeCommand(arg) {
  return String(arg).replace(CMD_META_CHARS_RE, '^$1');
}
function referenceEscapeArgument(arg, doubleEscapeMetaChars) {
  let text = `${arg}`;
  text = text.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"');
  text = text.replace(/(?=(\\+?)?)\1$/, '$1$1');
  text = `"${text}"`;
  text = text.replace(CMD_META_CHARS_RE, '^$1');
  if (doubleEscapeMetaChars) text = text.replace(CMD_META_CHARS_RE, '^$1');
  return text;
}
// ── end reference implementation ──

// cross-spawn's published argument vectors, verbatim.
const CROSS_SPAWN_ARGV = [
  'foo', '()', 'foo', '[]', 'foo', '%!', 'foo', '^<', 'foo', '>&', 'foo', '|;', 'foo', ', ',
  'foo', '!=', 'foo', '\\*', 'foo', '"f"', 'foo', '?.', 'foo', '=`', 'foo', '\'', 'foo', '\\"',
  'bar\\', '"foo|bar>baz"', '"(foo|bar>baz|foz)"',
];
// cross-spawn's shim case: a .cmd under node_modules/.bin double-escapes its meta characters.
const CROSS_SPAWN_SHIM_ARG = '"(foo|bar>baz|foz)"';

test('quoteCmdArg matches cross-spawn for its published argument vectors', () => {
  for (const value of CROSS_SPAWN_ARGV) {
    assert.equal(shell.quoteCmdArg(value), referenceEscapeArgument(value, false), `argument ${JSON.stringify(value)}`);
  }
});

test('quoteCmdArg matches cross-spawn hand-computed values', () => {
  // The wrapping quotes are meta characters too, so cross-spawn escapes them (^") as well.
  assert.equal(shell.quoteCmdArg('foo'), '^"foo^"');
  assert.equal(shell.quoteCmdArg('foo bar'), '^"foo^ bar^"');
  assert.equal(shell.quoteCmdArg('a"b'), '^"a\\^"b^"');
  assert.equal(shell.quoteCmdArg('a\\'), '^"a\\\\^"');
  assert.equal(shell.quoteCmdArg('|'), '^"^|^"');
  assert.equal(shell.quoteCmdArg(1234), '^"1234^"');
});

test('quoteCmd escapes meta characters without quoting, as cross-spawn does', () => {
  assert.equal(shell.quoteCmd('C:\\Program Files\\node.exe'), referenceEscapeCommand('C:\\Program Files\\node.exe'));
  assert.equal(shell.quoteCmd('my command'), 'my^ command');
});

test('quotePowerShell is the single-quote rule; quotePosix is the sh rule', () => {
  assert.equal(shell.quotePowerShell("it's"), "'it''s'");
  assert.equal(shell.quotePowerShell('plain'), "'plain'");
  assert.equal(shell.quotePosix("it's"), "'it'\\''s'");
});

test('a .cmd shim under node_modules/.bin is double-escaped, as cross-spawn does', () => {
  const shim = 'C:\\app\\node_modules\\.bin\\claude.cmd';
  const files = [shim];
  const fs = { statSync: (p) => { if (files.some((file) => file.toLowerCase() === p.toLowerCase())) return { isFile: () => true }; const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error; } };
  const env = { PATH: 'C:\\app\\node_modules\\.bin', ComSpec: 'C:\\Windows\\System32\\cmd.exe', PATHEXT: '.COM;.EXE;.BAT;.CMD', SystemRoot: 'C:\\Windows' };
  const resolved = shell.where('claude', { platform: 'win32', env, fs });
  const plan = shell.resolveCommand('claude', [CROSS_SPAWN_SHIM_ARG], { platform: 'win32', env, fs });
  assert.equal(plan.verbatim, true);
  assert.deepEqual(plan.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(plan.args[3], `"${referenceEscapeCommand(resolved)} ${referenceEscapeArgument(CROSS_SPAWN_SHIM_ARG, true)}"`);
});

test('where looks a program up on PATH for both platforms', () => {
  const winFiles = ['C:\\app\\bin\\claude.cmd'];
  const winFs = { statSync: (p) => { if (winFiles.some((file) => file.toLowerCase() === p.toLowerCase())) return { isFile: () => true }; const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error; } };
  const winEnv = { PATH: 'C:\\app\\bin', PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  assert.equal(shell.where('claude', { platform: 'win32', env: winEnv, fs: winFs }), 'C:\\app\\bin\\claude.CMD');
  assert.equal(shell.where('missing', { platform: 'win32', env: winEnv, fs: winFs }), null);

  const posixFs = { statSync: (p) => { if (p === '/usr/local/bin/node') return { isFile: () => true }; const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error; } };
  assert.equal(shell.where('node', { platform: 'linux', env: { PATH: '/usr/bin:/usr/local/bin' }, fs: posixFs }), '/usr/local/bin/node');
  assert.equal(shell.where('node', { platform: 'linux', env: { PATH: '' }, fs: posixFs }), null);
  assert.equal(shell.where('', { platform: 'linux', env: { PATH: '/usr/bin' }, fs: posixFs }), null);
});

test("resolveCommand is a bare absolute path for an .exe and %ComSpec% /d /s /c for a .cmd", () => {
  const files = ['C:\\app\\bin\\node.exe', 'C:\\app\\bin\\npm.cmd'];
  const fs = { statSync: (p) => { if (files.some((file) => file.toLowerCase() === p.toLowerCase())) return { isFile: () => true }; const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error; } };
  const env = { PATH: 'C:\\app\\bin', ComSpec: 'C:\\Windows\\System32\\cmd.exe', PATHEXT: '.EXE;.CMD', SystemRoot: 'C:\\Windows' };
  const exe = shell.resolveCommand('node', ['--version'], { platform: 'win32', env, fs });
  assert.equal(exe.file, 'C:\\app\\bin\\node.exe');
  assert.deepEqual(exe.args, ['--version']);
  assert.equal(exe.verbatim, false);

  const cmd = shell.resolveCommand('npm', ['install'], { platform: 'win32', env, fs });
  assert.equal(cmd.file, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(cmd.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.match(cmd.args[3], /^"C:\\app\\bin\\npm\.CMD \^"install\^""$/i);
  assert.equal(cmd.verbatim, true);

  const posix = shell.resolveCommand('node', ['--version'], { platform: 'linux', env: { PATH: '/usr/bin' }, fs: { statSync: () => ({ isFile: () => true }) } });
  assert.equal(posix.file, '/usr/bin/node');
  assert.equal(posix.verbatim, false);
});

test('resolveCommand refuses a .ps1 and reports a missing command', () => {
  // Only build.PS1 exists, and NTFS lookups are case-insensitive.
  const fs = { statSync: (p) => { if (p.toLowerCase() === 'c:\\app\\bin\\build.ps1') return { isFile: () => true }; const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error; } };
  const env = { PATH: 'C:\\app\\bin', ComSpec: 'C:\\Windows\\System32\\cmd.exe', PATHEXT: '.EXE;.PS1', SystemRoot: 'C:\\Windows' };
  assert.throws(() => shell.resolveCommand('build', [], { platform: 'win32', env, fs }), (error) => error.code === 'PS1_REFUSED');
  assert.throws(() => shell.resolveCommand('nope', [], { platform: 'win32', env, fs }), (error) => error.code === 'COMMAND_NOT_FOUND');
  assert.throws(() => shell.resolveCommand('nope', [], { platform: 'linux', env: { PATH: '/usr/bin' }, fs }), (error) => error.code === 'COMMAND_NOT_FOUND');
});

test('defaultSessionShell is pwsh or Windows PowerShell on win32 and $SHELL on posix', () => {
  const env = { SystemRoot: 'C:\\Windows', SHELL: '/bin/zsh' };
  assert.deepEqual(
    shell.defaultSessionShell({ platform: 'win32', env, where: () => 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' }),
    { file: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', args: [] },
  );
  assert.deepEqual(
    shell.defaultSessionShell({ platform: 'win32', env, where: () => null }),
    { file: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', args: [] },
  );
  assert.deepEqual(shell.defaultSessionShell({ platform: 'linux', env, where: () => null }), { file: '/bin/zsh', args: [] });
});

test('userCommandInvocation runs a user command string under sh or PowerShell', () => {
  const env = { SystemRoot: 'C:\\Windows' };
  assert.deepEqual(shell.userCommandInvocation('Get-Date', { platform: 'win32', env, where: () => null }), {
    file: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-Command', 'Get-Date'],
    dialect: 'powershell',
  });
  assert.deepEqual(shell.userCommandInvocation('echo hi', { platform: 'linux' }), {
    file: '/bin/sh',
    args: ['-c', 'echo hi'],
    dialect: 'sh',
  });
});

test('windowsPtyInfo names ConPTY and the build on win32; windowsPtyMetadata omits the key elsewhere', () => {
  const info = { backend: 'conpty', buildNumber: 26100 };
  assert.deepEqual(shell.windowsPtyInfo({ platform: 'win32', release: '10.0.26100' }), info);
  assert.equal(shell.windowsPtyInfo({ platform: 'linux', release: '6.17.0' }), null);
  assert.deepEqual(shell.windowsPtyMetadata({ platform: 'win32', release: '10.0.26100' }), { windowsPty: info });
  assert.deepEqual(shell.windowsPtyMetadata({ platform: 'linux', release: '6.17.0' }), {});
});

test('envValue folds the name case on win32 (exact spelling wins) and is case-sensitive on linux', () => {
  const env = { Path: 'C:\\bin', PATH: 'C:\\exact', ComSpec: 'C:\\cmd.exe' };
  assert.equal(shell.envValue(env, 'PATH', 'win32'), 'C:\\exact', 'the exact spelling wins a collision');
  assert.equal(shell.envValue(env, 'COMSPEC', 'win32'), 'C:\\cmd.exe', 'win32 folds case');
  assert.equal(shell.envValue({ Path: 'a', PATh: 'b' }, 'PATH', 'win32'), 'a', 'otherwise the first key wins');
  assert.equal(shell.envValue(env, 'COMSPEC', 'linux'), undefined, 'posix is case-sensitive');
  assert.equal(shell.envValue(env, 'Path', 'linux'), 'C:\\bin');
  assert.equal(shell.envValue(null, 'PATH', 'win32'), undefined);
});

// ── npm's extension-less sh shim vs the launchable .cmd sibling ─────────────────────────────────
function fakeFs(files) {
  // files: { 'C:\\dir\\name': 'contents' }; readdirSync lists one directory's entries.
  const fds = new Map();
  return {
    openSync(file) { if (!(file in files)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); const fd = fds.size + 3; fds.set(fd, Buffer.from(files[file], 'latin1')); return fd; },
    readSync(fd, buf, off, len, pos) { return fds.get(fd).copy(buf, off, pos, pos + len); },
    closeSync(fd) { fds.delete(fd); },
    readdirSync(dir) {
      const names = Object.keys(files).filter((f) => f.slice(0, f.lastIndexOf('\\')) === dir).map((f) => f.slice(f.lastIndexOf('\\') + 1));
      if (names.length === 0) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return names;
    },
  };
}

test('win32PathExtensions splits PATHEXT and falls back to the default list', () => {
  assert.deepEqual(shell.win32PathExtensions('.EXE; .CMD;;'), ['.EXE', '.CMD']);
  assert.deepEqual(shell.win32PathExtensions(''), ['.COM', '.EXE', '.BAT', '.CMD']);
  assert.deepEqual(shell.win32PathExtensions(undefined), ['.COM', '.EXE', '.BAT', '.CMD']);
});

test('isPeImage / isLaunchableWin32File tell a PE image from npm\'s POSIX sh shim', () => {
  const fs = fakeFs({ 'C:\\npm\\codex': '#!/bin/sh\n', 'C:\\npm\\real': 'MZ\x90\x00' });
  assert.equal(shell.isPeImage('C:\\npm\\real', { fs }), true);
  assert.equal(shell.isPeImage('C:\\npm\\codex', { fs }), false);
  assert.equal(shell.isPeImage('C:\\npm\\absent', { fs }), false);
  assert.equal(shell.isLaunchableWin32File('C:\\npm\\codex', { fs }), false);
  assert.equal(shell.isLaunchableWin32File('C:\\npm\\real', { fs }), true);
  assert.equal(shell.isLaunchableWin32File('C:\\npm\\codex.cmd', { fs }), true);
});

test('win32LaunchableSibling finds the real-spelled .cmd beside the sh shim, .exe preferred', () => {
  const env = { PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  let fs = fakeFs({ 'C:\\npm\\codex': '#!/bin/sh\n', 'C:\\npm\\codex.cmd': '@echo off' });
  assert.equal(shell.win32LaunchableSibling('C:\\npm\\codex', { fs, env }), 'C:\\npm\\codex.cmd');
  fs = fakeFs({ 'C:\\npm\\codex': '#!/bin/sh\n', 'C:\\npm\\codex.cmd': '@echo off', 'C:\\npm\\codex.exe': 'MZ..' });
  assert.equal(shell.win32LaunchableSibling('C:\\npm\\codex', { fs, env }), 'C:\\npm\\codex.exe');
  assert.equal(shell.win32LaunchableSibling('C:\\none\\codex', { fs, env }), null);
});

test('win32PtyCommandLine joins only the seam\'s %ComSpec% wrapper, and only on win32', () => {
  const args = ['/d', '/s', '/c', '"C:\\npm\\codex.cmd" --version'];
  assert.equal(shell.win32PtyCommandLine('C:\\Windows\\System32\\cmd.exe', args, { platform: 'win32' }), args.join(' '));
  assert.deepEqual(shell.win32PtyCommandLine('C:\\Windows\\System32\\cmd.exe', args, { platform: 'linux' }), args);
  assert.deepEqual(shell.win32PtyCommandLine('C:\\npm\\codex.exe', ['--version'], { platform: 'win32' }), ['--version']);
});
