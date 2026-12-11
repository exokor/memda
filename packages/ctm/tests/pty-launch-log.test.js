'use strict';

// pty-launch-log: the pool's spawn site logs ONE line naming the resolved binary, the argument vector
// (or the single command-line string ConPTY receives on win32) and the cwd, so a launch that never
// reaches a prompt can be read back from the host log.
//
// The module is pure apart from the injected logger, so no case here reaches a spawn, a pty or a real
// process: each one passes its own `log` and inspects the line.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { ptyLaunchArgs, MAX_LINE_CHARS } = require('../lib/pty-launch-log');

const CMD_EXE = String.raw`C:\Windows\System32\cmd.exe`;
const POSIX_BIN = '/opt/tools/node';

/** A logger that keeps the lines it is handed. */
function capture() {
  const lines = [];
  return { lines, log: (line) => lines.push(line) };
}

test('POSIX: the argv array is returned unchanged and the line names the bin, args and cwd', () => {
  const { lines, log } = capture();
  const args = ['--version', '--color=never'];
  const result = ptyLaunchArgs({ cmd: POSIX_BIN, args, cwd: '/work/tree' }, { platform: 'linux', log });

  assert.deepEqual(result, args, 'the spawn argument is the same array');
  assert.equal(lines.length, 1, 'exactly one line per launch');
  assert.equal(lines[0], `[pty-launch] bin=${POSIX_BIN} cwd=/work/tree args=--version --color=never`);
  assert.ok(!lines[0].includes('\n'), 'the line carries no newline of its own');
});

test('win32: a ComSpec wrapper is one command-line string, and any other argv stays an array', () => {
  const wrapped = capture();
  const line = ptyLaunchArgs(
    { cmd: CMD_EXE, args: ['/d', '/s', '/c', '"C:\\tools\\agent.cmd" --flag'], cwd: 'C:\\work' },
    { platform: 'win32', log: wrapped.log },
  );
  assert.equal(typeof line, 'string', 'node-pty must receive the ready command line as one string');
  assert.equal(line, '/d /s /c "C:\\tools\\agent.cmd" --flag');
  assert.equal(wrapped.lines.length, 1);
  assert.match(wrapped.lines[0], /^(.* )?cmdline=\/d \/s \/c "C:\\tools\\agent\.cmd" --flag$/);
  assert.match(wrapped.lines[0], /bin=C:\\Windows\\System32\\cmd\.exe cwd=C:\\work/);

  // A normal win32 program keeps its array: node-pty's own quoting is correct for it.
  const plain = capture();
  const kept = ptyLaunchArgs({ cmd: 'C:\\tools\\node.exe', args: ['--version'], cwd: '' }, { platform: 'win32', log: plain.log });
  assert.deepEqual(kept, ['--version']);
  assert.match(plain.lines[0], /args=--version$/);
});

test('a credential argument is redacted, in both the separate and the joined flag spelling', () => {
  const separate = capture();
  ptyLaunchArgs({ cmd: POSIX_BIN, args: ['--api-key', 'sk-x', '--verbose'], cwd: '' }, { log: separate.log });
  assert.match(separate.lines[0], /args=--api-key <redacted> --verbose$/);
  assert.ok(!separate.lines[0].includes('sk-x'), 'the key value never reaches the line');

  const joined = capture();
  ptyLaunchArgs({ cmd: POSIX_BIN, args: ['--api-key=sk-abcdefghijklmnop'], cwd: '' }, { log: joined.log });
  assert.match(joined.lines[0], /args=--api-key=<redacted>$/);

  const bearer = capture();
  ptyLaunchArgs({ cmd: POSIX_BIN, args: ['--header', 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz'], cwd: '' }, { log: bearer.log });
  assert.ok(!bearer.lines[0].includes('abcdefghijklmnopqrstuvwxyz'), 'a bearer-shaped value never reaches the line');
  assert.ok(bearer.lines[0].includes('<redacted>') || bearer.lines[0].includes('[REDACTED]'));
});

test('the environment is never printed', () => {
  const { lines, log } = capture();
  ptyLaunchArgs(
    { cmd: POSIX_BIN, args: ['--version'], cwd: '/work', env: { CTM_ENV_CANARY: 'envcanaryvalue', PATH: '/usr/bin' } },
    { log },
  );
  assert.ok(!lines[0].includes('envcanaryvalue'), 'no env VALUE is printed');
  assert.ok(!lines[0].includes('CTM_ENV_CANARY'), 'nor an env KEY');
  assert.ok(!lines[0].includes('env='), 'the line names no env object at all');
});

test('a caller with no args is still total, and a multi-line argument stays on one line', () => {
  const bare = capture();
  assert.deepEqual(ptyLaunchArgs({ cmd: POSIX_BIN }, { log: bare.log }), [], 'a missing args field is no args, not a throw');
  assert.equal(bare.lines.length, 1);
  assert.match(bare.lines[0], /args=$/);

  const absent = capture();
  assert.deepEqual(ptyLaunchArgs(undefined, { log: absent.log }), [], 'a missing message cannot throw at the spawn site');
  assert.match(absent.lines[0], /^\[pty-launch\] bin= cwd= args=$/);

  const multi = capture();
  ptyLaunchArgs({ cmd: POSIX_BIN, args: ['-p', 'line one\nline two'], cwd: '' }, { log: multi.log });
  assert.equal(multi.lines.length, 1, 'one launch is one line');
  assert.match(multi.lines[0], /args=-p line one\\nline two$/);
});

test('the line is capped at 2000 characters, and the returned argument is not', () => {
  const { lines, log } = capture();
  const long = 'x'.repeat(4096);
  const result = ptyLaunchArgs({ cmd: POSIX_BIN, args: [long], cwd: '/work' }, { log });
  assert.equal(lines[0].length, MAX_LINE_CHARS);
  assert.equal(MAX_LINE_CHARS, 2000);
  assert.deepEqual(result, [long], 'the spawn still gets the whole argument');
});
