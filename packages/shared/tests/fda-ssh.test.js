'use strict';

// packages/shared/tests/fda-ssh.test.js — the SSH path probe/quoter.
// No test here starts a real ssh: probeFdaSsh/fdaSpawn take an injected spawnImpl, and the
// quoting test only runs the local `sh`.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

const {
  probeFdaSsh,
  fdaSpawn,
  shellQuote,
  classifyOutcome,
} = require('../fda-ssh');

// A child shaped like child_process.spawn's: EventEmitter + stdout/stderr emitters + kill().
// Emissions are deferred a tick so the caller has attached its listeners first.
function fakeChild({ code = 0, stdout = '', stderr = '', error = null, close = true } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; return true; };
  setImmediate(() => {
    if (stdout) child.stdout.emit('data', stdout);
    if (stderr) child.stderr.emit('data', stderr);
    if (error) child.emit('error', error);
    else if (close) child.emit('close', code, null);
  });
  return child;
}

function captureSpawn(child) {
  const calls = [];
  const impl = (command, args, options) => { calls.push({ command, args, options }); return child; };
  return { impl, calls };
}

const EPERM_JSON = JSON.stringify([
  { path: '/Users/x/Library/Messages/chat.db', code: 'EPERM' },
  { path: '/Users/x/Library/Safari/Bookmarks.plist', code: 'EPERM' },
]);
const OK_JSON = JSON.stringify([
  { path: '/Users/x/Library/Messages/chat.db', code: 'ok' },
  { path: '/Users/x/Library/Safari/Bookmarks.plist', code: 'EPERM' },
]);

test('ok JSON maps to {ok:true, reason:ok}', async () => {
  const { impl, calls } = captureSpawn(fakeChild({ stdout: OK_JSON }));
  const result = await probeFdaSsh({ spawnImpl: impl, platform: 'darwin' });
  assert.deepEqual(result, { ok: true, reason: 'ok' });
  assert.equal(calls[0].command, 'ssh');
});

test('an all-EPERM JSON is fda_denied', async () => {
  const { impl } = captureSpawn(fakeChild({ stdout: EPERM_JSON }));
  const result = await probeFdaSsh({ spawnImpl: impl, platform: 'darwin' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'fda_denied');
});

test('publickey stderr is auth_failed', async () => {
  const { impl } = captureSpawn(fakeChild({ code: 255, stderr: 'Permission denied (publickey).\n' }));
  const result = await probeFdaSsh({ spawnImpl: impl, platform: 'darwin' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'auth_failed');
});

test('a host key verification failure is host_key_unknown', async () => {
  const { impl } = captureSpawn(fakeChild({ code: 255, stderr: 'Host key verification failed.\n' }));
  const result = await probeFdaSsh({ spawnImpl: impl, platform: 'darwin' });
  assert.equal(result.reason, 'host_key_unknown');
});

test('a refused connection is ssh_unavailable', async () => {
  const { impl } = captureSpawn(fakeChild({ code: 255, stderr: 'ssh: connect to host localhost port 22: Connection refused\n' }));
  const result = await probeFdaSsh({ spawnImpl: impl, platform: 'darwin' });
  assert.equal(result.reason, 'ssh_unavailable');
});

test('a child that never closes is killed at the deadline and is timeout', async () => {
  const { impl } = captureSpawn(fakeChild({ close: false }));
  const started = Date.now();
  const result = await probeFdaSsh({ spawnImpl: impl, platform: 'darwin', timeoutMs: 30 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'timeout');
  assert.ok(Date.now() - started < 2000, 'the deadline resolves promptly');
});

test('a non-darwin platform is not_darwin and never spawns', async () => {
  let spawned = 0;
  const result = await probeFdaSsh({ spawnImpl: () => { spawned += 1; }, platform: 'linux' });
  assert.deepEqual(result, { ok: false, reason: 'not_darwin' });
  assert.equal(spawned, 0);
});

test('a synchronous throw from spawnImpl never escapes', async () => {
  const result = await probeFdaSsh({
    spawnImpl: () => { throw new Error('boom'); },
    platform: 'darwin',
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'ssh_unavailable');
});

test('a spawn error event (ssh missing) is ssh_unavailable', async () => {
  const err = new Error('spawn ssh ENOENT');
  err.code = 'ENOENT';
  const { impl } = captureSpawn(fakeChild({ error: err }));
  const result = await probeFdaSsh({ spawnImpl: impl, platform: 'darwin' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'ssh_unavailable');
});

test('classifyOutcome covers a zero-exit run with no JSON as fda_denied', () => {
  assert.equal(classifyOutcome({ spawnError: null, code: 0, stdout: '', stderr: '', timedOut: false }), 'fda_denied');
});

test('the probe argv pins BatchMode + StrictHostKeyChecking and forbids TOFU/identity flags', async () => {
  const { impl, calls } = captureSpawn(fakeChild({ stdout: OK_JSON }));
  await probeFdaSsh({ spawnImpl: impl, platform: 'darwin', nodePath: '/usr/local/bin/node' });
  const { args } = calls[0];
  assert.ok(args.includes('BatchMode=yes'), 'BatchMode=yes is present');
  assert.ok(args.includes('ConnectTimeout=3'), 'ConnectTimeout=3 is present');
  assert.ok(args.includes('StrictHostKeyChecking=yes'), 'StrictHostKeyChecking=yes is present');
  assert.ok(args.includes('-T'), '-T is present');
  assert.ok(args.includes('localhost'), 'localhost is the target');
  assert.ok(args.includes('--'), '-- ends option parsing before the remote command');
  assert.ok(args.includes('/usr/local/bin/node'), 'the node path is forwarded');
  assert.ok(!args.some((a) => /accept-new/i.test(a)), 'never trust-on-first-use');
  assert.ok(!args.includes('StrictHostKeyChecking=no'), 'never disable host key checking');
  assert.ok(!args.includes('-i'), 'never inject an identity file');
});

test('fdaSpawn argv carries the same options and forwards the script and args', () => {
  const { impl, calls } = captureSpawn(fakeChild());
  fdaSpawn({
    spawnImpl: impl,
    nodePath: '/usr/local/bin/node',
    script: '/opt/memda/chat-db-serve.js',
    args: ['/Users/x/Library/Messages/chat.db'],
  });
  const { command, args, options } = calls[0];
  assert.equal(command, 'ssh');
  assert.ok(args.includes('BatchMode=yes'));
  assert.ok(args.includes('StrictHostKeyChecking=yes'));
  assert.ok(!args.some((a) => /accept-new/i.test(a)));
  assert.ok(!args.includes('-i'));
  assert.ok(args.includes('/opt/memda/chat-db-serve.js'), 'the run script is forwarded');
  assert.ok(args.includes('/Users/x/Library/Messages/chat.db'), 'the db path is forwarded');
  assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe'], 'the child speaks over stdio pipes');
});

test('fdaSpawn refuses a relative script path', () => {
  assert.throws(
    () => fdaSpawn({ spawnImpl: () => fakeChild(), script: 'relative/chat-db-serve.js' }),
    /absolute path/,
  );
});

test('fda-ssh.js never writes to the key directory and never mentions a TOFU/identity flag', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'fda-ssh.js'), 'utf8');
  assert.ok(!/accept-new/i.test(source), 'no accept-new anywhere in the source');
  assert.ok(!/StrictHostKeyChecking=no/.test(source), 'no StrictHostKeyChecking=no anywhere in the source');
  assert.ok(!/\.ssh\b/.test(source), 'the key directory is never named, so nothing under it can be written');
  assert.ok(
    !/generateKey|writeFileSync|appendFileSync|createWriteStream|\bssh-keygen\b/.test(source),
    'this module writes no files and generates no keys',
  );
});

test('shellQuote round-trips through a POSIX shell parse', () => {
  const words = [
    'a b',        // space
    "it's",       // apostrophe
    '$HOME',      // dollar expansion
    '',           // empty
    'plain',      // nothing special
    'a; rm -rf /', // command separator
    '`whoami`',   // backtick substitution
    'a"b',        // double quote
    'a\\b',       // backslash
    'line\nbreak', // newline
  ];
  for (const word of words) {
    const printed = execFileSync('sh', ['-c', `printf %s ${shellQuote(word)}`], { encoding: 'utf8' });
    assert.equal(printed, word, `round trip for ${JSON.stringify(word)}`);
  }
});

test('shellQuote leaves shell-safe words untouched and single-quotes the rest', () => {
  assert.equal(shellQuote('/usr/local/bin/node'), '/usr/local/bin/node');
  assert.equal(shellQuote('a b'), "'a b'");
  assert.equal(shellQuote("it's"), "'it'\\''s'");
  assert.equal(shellQuote('$HOME'), "'$HOME'");
  assert.equal(shellQuote(''), "''");
});
