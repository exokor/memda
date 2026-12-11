'use strict';
// "CTM must NEVER unlink files under ~/.codex/ itself." Pruning must go through codex's own
// `codex archive <id>` / `codex delete <id>` subcommands. This asserts both the behavior (the
// prune module shells out to `codex`, never touches the filesystem directly) and, as defense in
// depth, that the source text of the prune module and server.js's session-store endpoints never
// reference a raw unlink/rm primitive.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { mock } = require('node:test');

const { pruneCodexSession, UUID_RE, ALLOWED_ACTIONS } = require('../lib/codex-session-prune');

const ROOT = path.join(__dirname, '..');

test('source scan: lib/codex-session-prune.js never calls an unlink/rm primitive', () => {
  const source = fs.readFileSync(path.join(ROOT, 'lib', 'codex-session-prune.js'), 'utf8');
  assert.doesNotMatch(source, /\bunlink(Sync)?\s*\(/);
  assert.doesNotMatch(source, /\brm(Sync)?\s*\(/);
  assert.doesNotMatch(source, /\brmdir(Sync)?\s*\(/);
  assert.match(source, /execFile/, 'pruning must shell out to the codex CLI, not touch fs directly');
});

test('source scan: session-store prune endpoint never calls an unlink/rm primitive', () => {
  // The /api/codex/session-store/prune endpoint
  // body moved from server.js's legacy handleApi chain to
  // lib/api/codex-store.js (registered via lib/api-router.js) -- scan the
  // new home instead of server.js's text.
  const codexStore = fs.readFileSync(path.join(ROOT, 'lib', 'api', 'codex-store.js'), 'utf8');
  const start = codexStore.indexOf('handleCodexSessionStorePrune');
  assert.ok(start >= 0, 'prune endpoint must exist');
  const end = codexStore.indexOf('\n}\n', start) + 3;
  const block = codexStore.slice(start, end);
  assert.doesNotMatch(block, /\bunlink(Sync)?\s*\(/);
  assert.doesNotMatch(block, /\brm(Sync)?\s*\(/);
  assert.match(block, /pruneCodexSession/, 'must delegate to the codex-CLI-only prune module');
  assert.match(block, /confirm\s*!==\s*true/, 'must require explicit confirm:true — never automatic');
});

test('behavior: pruneCodexSession("archive") shells out to `codex archive <id>` and touches no file directly', async (t) => {
  const calls = [];
  t.mock.method(cp, 'execFile', (bin, args, opts, cb) => {
    calls.push({ bin, args });
    cb(null, 'archived\n', '');
  });

  const id = '5e55bb95-5e55-438c-8a2f-9d74ff8c570b';
  const result = await pruneCodexSession({ sessionId: id, action: 'archive' });

  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, 'codex');
  assert.deepEqual(calls[0].args, ['archive', id]);
});

test('behavior: pruneCodexSession("delete") shells out to `codex delete <id>`', async (t) => {
  const calls = [];
  t.mock.method(cp, 'execFile', (bin, args, opts, cb) => {
    calls.push({ bin, args });
    cb(null, 'deleted\n', '');
  });

  const id = 'c0de0022-1234-4abc-8def-0123456789ab';
  const result = await pruneCodexSession({ sessionId: id, action: 'delete' });

  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['delete', id]);
});

test('rejects a non-UUID sessionId without shelling out at all', async (t) => {
  const calls = [];
  t.mock.method(cp, 'execFile', (...args) => { calls.push(args); args[args.length - 1](null, '', ''); });

  const result = await pruneCodexSession({ sessionId: '../../etc/passwd', action: 'delete' });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'invalid_session_id');
  assert.equal(calls.length, 0, 'must never reach execFile with an unvalidated id');
});

test('rejects an action outside {archive, delete} without shelling out', async (t) => {
  const calls = [];
  t.mock.method(cp, 'execFile', (...args) => { calls.push(args); args[args.length - 1](null, '', ''); });

  const id = '5e55bb95-5e55-438c-8a2f-9d74ff8c570b';
  const result = await pruneCodexSession({ sessionId: id, action: 'rm-rf' });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'invalid_action');
  assert.equal(calls.length, 0);
});

test('module constants: exactly archive and delete are allowed actions', () => {
  assert.deepEqual([...ALLOWED_ACTIONS].sort(), ['archive', 'delete']);
  assert.ok(UUID_RE.test('5e55bb95-5e55-438c-8a2f-9d74ff8c570b'));
  assert.ok(!UUID_RE.test('not-a-uuid'));
});

test('surfaces a non-zero CLI exit as ok:false instead of throwing', async (t) => {
  t.mock.method(cp, 'execFile', (bin, args, opts, cb) => {
    const err = new Error('Command failed');
    err.code = 1;
    cb(err, '', 'session not found');
  });

  const id = '5e55bb95-5e55-438c-8a2f-9d74ff8c570b';
  const result = await pruneCodexSession({ sessionId: id, action: 'archive' });
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /session not found/);
});
