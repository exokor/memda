'use strict';

// _safePathForCompare must delegate to the TTL-memoized safeRealpath from
// lib/session-workspace-binding.js (not a raw fs.realpathSync per call), and
// _refreshSessionWorktreeStatusCache must hoist the per-worktree realpath resolution out of the
// per-session loop so a sweep over N sessions x M worktrees costs O(N+M) realpath calls, not
// O(N*M).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const nodePath = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const workspaceBinding = require('../lib/session-workspace-binding');

// Brace-matches a top-level function out of server.js source. Skips // and /* */ comments and
// string/template literals (apostrophes inside comments must not open a "string"), and keeps a
// leading `async ` so async functions stay async.
function extractNamedFunction(source, name) {
  let start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `missing ${name}`);
  if (source.slice(Math.max(0, start - 6), start) === 'async ') start -= 6;
  let params = 0;
  let open = -1;
  for (let i = source.indexOf('(', start); i < source.length; i += 1) {
    if (source[i] === '(') params += 1;
    if (source[i] === ')') params -= 1;
    if (params === 0 && source[i] === '{') {
      open = i;
      break;
    }
  }
  assert.notEqual(open, -1, `missing body for ${name}`);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    const char = source[i];
    if (char === '/' && source[i + 1] === '/') { i = source.indexOf('\n', i); continue; }
    if (char === '/' && source[i + 1] === '*') { i = source.indexOf('*/', i) + 1; continue; }
    if (char === '\'' || char === '"' || char === '`') {
      for (i += 1; source[i] !== char; i += 1) if (source[i] === '\\') i += 1;
      continue;
    }
    if (char === '{') depth += 1;
    if (char === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

function buildSandbox() {
  const source = [
    extractNamedFunction(serverSource, '_safePathForCompare'),
    extractNamedFunction(serverSource, '_findSessionWorktree'),
  ].join('\n');
  const sandbox = {
    path: nodePath,
    _memoizedSafeRealpath: workspaceBinding.safeRealpath,
  };
  vm.runInNewContext(
    `${source}\nthis.findSessionWorktree = _findSessionWorktree; this.safePathForCompare = _safePathForCompare;`,
    sandbox,
  );
  return sandbox;
}

function withRealpathSpy(fn) {
  const original = fs.realpathSync;
  let calls = 0;
  fs.realpathSync = function spiedRealpathSync(...args) {
    calls += 1;
    return original.apply(fs, args);
  };
  try {
    return { result: fn(), calls: () => calls };
  } finally {
    fs.realpathSync = original;
  }
}

test('_findSessionWorktree returns identical results with and without pre-resolved worktree paths', () => {
  workspaceBinding._clearRealpathCache();
  const sandbox = buildSandbox();
  const worktrees = [
    { id: 'w1', path: '/repo', branch: 'main' },
    { id: 'w2', path: '/repo/.claude/worktrees/feature-a', branch: 'feature-a' },
    { id: 'w3', path: '/repo/.claude/worktrees/feature-b', branch: 'feature-b' },
  ];
  const session = { worktree_path: '/repo/.claude/worktrees/feature-a/sub', branch: 'feature-a' };

  const withoutPreResolved = sandbox.findSessionWorktree(worktrees, session);
  const preResolved = worktrees.map(wt => ({ wt, resolvedPath: sandbox.safePathForCompare(wt.path || '') }));
  const withPreResolved = sandbox.findSessionWorktree(worktrees, session, preResolved);

  assert.equal(withoutPreResolved.id, 'w2');
  assert.deepEqual(withPreResolved, withoutPreResolved);
});

test('a sweep over N sessions x M worktrees calls fs.realpathSync at most N+M times', () => {
  workspaceBinding._clearRealpathCache();
  const sandbox = buildSandbox();

  const worktrees = Array.from({ length: 5 }, (_, i) => ({
    id: `w${i}`,
    path: `/tmp/ctm-sweep-test/worktree-${i}`,
    branch: `branch-${i}`,
  }));
  const sessions = Array.from({ length: 8 }, (_, i) => ({
    id: `s${i}`,
    worktree_path: `/tmp/ctm-sweep-test/worktree-${i % worktrees.length}/sub/dir`,
    branch: `branch-${i % worktrees.length}`,
  }));

  const { calls } = withRealpathSpy(() => {
    // Mirrors _refreshSessionWorktreeStatusCache: resolve every worktree ONCE for the sweep...
    const resolvedWorktrees = worktrees.map(wt => ({ wt, resolvedPath: sandbox.safePathForCompare(wt.path || '') }));
    // ...then resolve each session path once inside _findSessionWorktree.
    for (const session of sessions) {
      sandbox.findSessionWorktree(worktrees, session, resolvedWorktrees);
    }
  });

  assert.ok(calls() <= worktrees.length + sessions.length,
    `expected at most ${worktrees.length + sessions.length} realpathSync calls, got ${calls()}`);
});

test('repeated sweeps within the TTL window hit the memoized cache (no growth in realpathSync calls)', () => {
  workspaceBinding._clearRealpathCache();
  const sandbox = buildSandbox();
  const worktrees = [{ id: 'w1', path: '/tmp/ctm-sweep-test/worktree-0', branch: 'branch-0' }];

  const first = withRealpathSpy(() => sandbox.safePathForCompare(worktrees[0].path));
  const second = withRealpathSpy(() => sandbox.safePathForCompare(worktrees[0].path));

  assert.equal(first.calls(), 1);
  assert.equal(second.calls(), 0, 'second call within TTL must be served from the memoized cache');
});

// The worktree finish gate is the closer's decision -- it is sent only to the socket that
// closed the session, never broadcast. The real function source is run with stubbed collaborators
// (no git, no server boot).
function loadFinishGate({ wt, richThrows = false } = {}) {
  const source = extractNamedFunction(serverSource, '_maybeSendWorktreeFinishGate');
  const sent = [];
  const broadcasts = [];
  const session = { id: 's1', worktree_path: '/r/.claude/worktrees/feature-x', branch: 'feature-x' };
  const worktree = wt || { path: session.worktree_path, state: 'detached', branch: 'feature-x', dirtyFiles: 0, unmergedCommits: 0 };
  const sandbox = {
    path: nodePath,
    console: { error() {}, log() {} },
    _projectRoot: '/r',
    // The gate now resolves the SESSION's own repo toplevel; here that is /r.
    repoToplevelFor: () => '/r',
    _sessionWorkspaceBindingPayload: () => ({ worktreePath: session.worktree_path }),
    _resolveSessionWorkspaceBinding: () => ({ worktreePath: session.worktree_path }),
    sessionForWorkspaceBinding: () => session,
    _cachedRichWorktrees: async () => { if (richThrows) throw new Error('boom'); return [worktree]; },
    _findSessionWorktree: () => worktree,
    _worktreeFinishMessage: () => 'msg',
    _runWorktreeWorkerOp: async () => ({ commits: [{}] }),
    _wsSend: (ws, payload) => sent.push([ws, payload]),
    broadcastToAll: (payload) => broadcasts.push(payload),
  };
  vm.runInNewContext(`${source}\nthis.fn = _maybeSendWorktreeFinishGate;`, sandbox);
  return { run: (ws) => sandbox.fn(session, 's1', ws), sent, broadcasts };
}

test('an open closer socket gets exactly one finish gate; nothing is broadcast', async () => {
  const h = loadFinishGate();
  const ws = { readyState: 1 };
  await h.run(ws);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0][0], ws);
  assert.equal(h.sent[0][1].type, 'worktree-finish-gate');
  assert.equal(h.sent[0][1].sessionId, 's1');
  assert.deepEqual(h.broadcasts, []);
});

test('a closed closer socket gets nothing, and nothing is broadcast', async () => {
  const h = loadFinishGate();
  await h.run({ readyState: 3 });
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.broadcasts, []);
});

test('when rich status fails the fallback gate goes to the open closer only', async () => {
  const h = loadFinishGate({ richThrows: true });
  const ws = { readyState: 1 };
  await h.run(ws);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0][0], ws);
  assert.equal(h.sent[0][1].type, 'worktree-finish-gate');
  assert.deepEqual(h.broadcasts, []);
});

test('no socket means nothing is sent', async () => {
  const h = loadFinishGate();
  await h.run(undefined);
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.broadcasts, []);
});

test('a clean worktree produces no gate', async () => {
  const h = loadFinishGate({ wt: { path: '/r/.claude/worktrees/feature-x', state: 'clean', branch: 'feature-x', dirtyFiles: 0, unmergedCommits: 0 } });
  await h.run({ readyState: 1 });
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.broadcasts, []);
});
