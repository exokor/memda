'use strict';
// @test-inputs: ../server/parts/51-compute-worktree.js
// The DELETE handler
// must not read a session the OWNER is closing as "in use by session". A closing session is waited
// for (bounded, on its real exit), then the delete proceeds; a wait that times out is a typed 409.
//
// Hermetic: the shipped handler is compiled as written (Module._compile — the seam the existing
// worktree-delete tests use) with only its server-side deps substituted; git is never invoked and
// no port is bound. Session exit is driven through a real EventEmitter and through the same
// `_parkExitResolve` contract (server/parts/26-record-lifecycle.js) implements.

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const Module = require('node:module');

const REMOVE_HANDLER_PATH = path.join(__dirname, '..', 'server', 'parts', '51-compute-worktree.js');
const WT_PATH = '/tmp/ctm-wt-closing-session/wt-alpha';

// The production exit promise (server/parts/26-record-lifecycle.js:476-481), mirrored so the test
// stubs the module boundary the handler actually requires and not a different contract.
function lifecycleExit(session) {
  if (session._parkExitedAt) return Promise.resolve({ exitedAt: session._parkExitedAt });
  if (session._parkExitPromise) return session._parkExitPromise;
  session._parkExitPromise = new Promise((resolve) => { session._parkExitResolve = resolve; });
  return session._parkExitPromise;
}

// A deterministic barrier for the exit wait: the wait is armed exactly when the handler subscribes
// to `session:exited` on the stub bus, so a test can emit the exit as a consequence of that
// subscription instead of sleeping (no timer, no wall-clock budget).
function armedBarrier(sessionEvents) {
  let armed = 0;
  let waiting = [];
  const nativeOn = sessionEvents.on.bind(sessionEvents);
  sessionEvents.on = (event, listener) => {
    const result = nativeOn(event, listener);
    if (event === 'session:exited') { armed += 1; const pending = waiting; waiting = []; for (const resolve of pending) resolve(); }
    return result;
  };
  return {
    count: () => armed,
    wait: () => (armed > 0 ? Promise.resolve() : new Promise((resolve) => { waiting.push(resolve); })),
  };
}

async function flushUntil(predicate, turns = 50) {
  for (let i = 0; i < turns; i += 1) {
    if (predicate()) return true;
    await Promise.resolve();
  }
  return predicate();
}

function loadHandler({ sessions = [], cwd = '/tmp/ctm-wt-closing-session', ops = {} } = {}) {
  const calls = [];
  const invalidations = [];
  const sessionEvents = new EventEmitter();
  const sessionMap = new Map(sessions.map((s) => [s.id, s]));
  const state = { _projectRoot: cwd, sessions: sessionMap, sessionEvents };
  const exitArmed = armedBarrier(sessionEvents);
  const resolve = async (op, opts) => {
    calls.push({ op, opts });
    if (ops[op]) return ops[op](opts);
    if (op === 'prepareWorktreeRemoval') return { target: { path: WT_PATH, branch: 'wt-branch' }, commits: [] };
    if (op === 'removeWorktree') return { removed: true, path: opts.worktreePath, branchDeleted: !!opts.deleteBranch };
    throw new Error(`unexpected worktree worker op: ${op}`);
  };
  const m = new Module(REMOVE_HANDLER_PATH, module);
  m.filename = REMOVE_HANDLER_PATH;
  m.paths = Module._nodeModulePaths(path.dirname(REMOVE_HANDLER_PATH));
  const native = m.require.bind(m);
  m.require = (id) => {
    if (id === '../state') return state;
    if (id === './06-run-ctm') return { _runWorktreeWorkerOp: resolve };
    if (id === './50-api-capabilities') return { _resolveWorktreeApiCwd: async () => cwd };
    if (id === './26-record-lifecycle') return { _waitForLifecycleExit: lifecycleExit };
    if (id === './39-handle-kill') {
      return {
        _safePathForCompare: (p) => (p ? path.posix.normalize(String(p).replace(/\/+$/, '')) : ''),
        _invalidateWorktreeCaches: (c) => invalidations.push(c),
      };
    }
    if (id.startsWith('./')) return {};
    return native(id);
  };
  m._compile(fs.readFileSync(REMOVE_HANDLER_PATH, 'utf8'), REMOVE_HANDLER_PATH);
  return { handler: m.exports, calls, invalidations, state, sessionEvents, sessionMap, exitArmed };
}

function fakeRes() {
  return {
    status: 0,
    body: null,
    writeHead(status) { this.status = status; return this; },
    end(body) { this.body = body === undefined ? null : JSON.parse(body); return this; },
  };
}

// The response, not the handler's return value, is the completion signal: apiRemoveWorktree answers
// from its own async continuation.
async function callRemove(handler, url) {
  const res = fakeRes();
  let answered;
  const response = new Promise((resolve) => { answered = resolve; });
  const end = res.end.bind(res);
  res.end = (body) => { const out = end(body); answered(); return out; };
  await handler({ url }, res);
  await response;
  return res;
}

function removeCalls(calls) {
  return calls.filter((c) => c.op === 'removeWorktree');
}

const DELETE_URL = `/api/worktrees/wt-alpha?delete_branch=1&force=true&path=${encodeURIComponent(WT_PATH)}`;

describe('worktree delete: a closing session does not block its own worktree', () => {
  test('the legacy default still counts a closing session as present', () => {
    const live = { id: 'live', label: 'live', ptyProcess: {}, worktree_path: WT_PATH };
    const closing = { id: 'box-a', label: 'box-a', _closing: true, ptyProcess: {}, worktree_path: WT_PATH };
    const userClosed = { id: 'box-a2', label: 'box-a2', _userCloseAccepted: true, ptyProcess: {}, worktree_path: WT_PATH };
    const h = loadHandler({ sessions: [live, closing, userClosed] });
    const wt = { path: WT_PATH };
    assert.strictEqual(h.handler._findActiveSessionForWorktree(wt).id, 'live');
    assert.strictEqual(h.handler._findActiveSessionForWorktree(wt, { includeClosing: false }).id, 'live');
    assert.deepStrictEqual(
      h.handler._findClosingSessionsForWorktree(wt).map((s) => s.id), ['box-a', 'box-a2'],
    );
    assert.strictEqual(h.handler._isClosingSession(live), false);
    assert.strictEqual(h.handler._isClosingSession(closing), true);
    assert.strictEqual(h.handler._isClosingSession(userClosed), true);
    assert.strictEqual(h.handler._isClosingSession(null), false);

    // Closing-only worktree: legacy callers still see the session, the DELETE handler does not.
    const only = loadHandler({ sessions: [closing] });
    assert.strictEqual(only.handler._findActiveSessionForWorktree(wt).id, 'box-a');
    assert.strictEqual(only.handler._findActiveSessionForWorktree(wt, { includeClosing: false }), null);
    assert.deepStrictEqual(only.handler._findClosingSessionsForWorktree(wt).map((s) => s.id), ['box-a']);
    assert.deepStrictEqual(only.handler._findClosingSessionsForWorktree({ path: '/tmp/elsewhere' }), []);
    assert.strictEqual(only.handler._findActiveSessionForWorktree({}), null);
  });

  test('a closing session whose process already exited is not in use → 200', async () => {
    const h = loadHandler({ sessions: [{ id: 'box-a', label: 'box-a', _userCloseAccepted: true, ptyProcess: null, _exitCode: 0, worktree_path: WT_PATH }] });
    const res = await callRemove(h.handler.apiRemoveWorktree, DELETE_URL);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.ok, true);
    assert.strictEqual(removeCalls(h.calls).length, 1);
    assert.strictEqual(h.exitArmed.count(), 0, 'an already-exited session is detected, never waited for');
    assert.strictEqual(h.sessionEvents.listenerCount('session:exited'), 0);
  });

  test('`_exitCode = 0` on a still-present session counts as exited', () => {
    const live = { id: 'live', ptyProcess: {} };
    const exited = { id: 'box-a', ptyProcess: {}, _exitCode: 0 };
    const h = loadHandler({ sessions: [live, exited] });
    assert.strictEqual(h.handler._sessionProcessAlreadyExited(exited), true);
    assert.strictEqual(h.handler._sessionProcessAlreadyExited(live), false, 'a live session is not "already exited"');
    assert.strictEqual(h.handler._sessionProcessAlreadyExited({ id: 'x', ptyProcess: null }), true);
    assert.strictEqual(h.handler._sessionProcessAlreadyExited({ id: 'x', ptyProcess: {}, _exited: true }), true);
    assert.strictEqual(h.handler._sessionProcessAlreadyExited({ id: 'gone', ptyProcess: {} }), true, 'not in the session map = gone');
    assert.strictEqual(h.handler._sessionProcessAlreadyExited(null), true);
  });

  test('the exit arrives on `session:exited` → 200, and only after the exit', async () => {
    const s = { id: 'box-a', label: 'box-a', _userCloseAccepted: true, ptyProcess: {}, worktree_path: WT_PATH };
    const h = loadHandler({ sessions: [s] });
    const run = callRemove(h.handler.apiRemoveWorktree, DELETE_URL);
    await h.exitArmed.wait(); // the wait is armed: nothing may have been removed yet
    assert.deepStrictEqual(removeCalls(h.calls), [], 'remove runs only after the exit');
    h.sessionEvents.emit('session:exited', { id: 'box-a', exitCode: 0 });
    const res = await run;
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(removeCalls(h.calls).length, 1);
    assert.strictEqual(h.sessionEvents.listenerCount('session:exited'), 0, 'the exit listener is released');
  });

  test('the lifecycle exit promise settling also releases the wait', async () => {
    const s = { id: 'box-a', label: 'box-a', _closing: true, ptyProcess: {}, worktree_path: WT_PATH };
    const h = loadHandler({ sessions: [s] });
    const run = callRemove(h.handler.apiRemoveWorktree, DELETE_URL);
    await h.exitArmed.wait();
    assert.ok(await flushUntil(() => typeof s._parkExitResolve === 'function'), 'the lifecycle exit promise is registered');
    assert.deepStrictEqual(removeCalls(h.calls), []);
    s._parkExitResolve({ exitedAt: 1 });
    const res = await run;
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(removeCalls(h.calls).length, 1);
    assert.strictEqual(h.sessionEvents.listenerCount('session:exited'), 0);
  });

  test('an unrelated session id does not release the wait', async () => {
    const s = { id: 'box-a', label: 'box-a', _closing: true, ptyProcess: {}, worktree_path: WT_PATH };
    const h = loadHandler({ sessions: [s] });
    const run = callRemove(h.handler.apiRemoveWorktree, DELETE_URL);
    await h.exitArmed.wait();
    let settled = false;
    run.then(() => { settled = true; });
    h.sessionEvents.emit('session:exited', { id: 'someone-else' });
    await flushUntil(() => false, 10); // a causal barrier: a settled run would have propagated by now
    assert.strictEqual(settled, false, 'another session exiting does not release this wait');
    h.sessionEvents.emit('session:exited', { id: 'box-a' });
    const res = await run;
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(removeCalls(h.calls).length, 1);
  });

  test('no exit inside the wait → 409 WORKTREE_SESSION_CLOSING, nothing removed, no leak', async () => {
    const s = { id: 'box-a', label: 'box-a', _closing: true, ptyProcess: {}, worktree_path: WT_PATH };
    const h = loadHandler({ sessions: [s] });
    const baseline = h.sessionEvents.listenerCount('session:exited');
    const previous = h.handler._setWorktreeDeleteCloseWaitMs(100);
    try {
      const res = await callRemove(h.handler.apiRemoveWorktree, DELETE_URL);
      assert.strictEqual(res.status, 409, JSON.stringify(res.body));
      assert.strictEqual(res.body.code, 'WORKTREE_SESSION_CLOSING');
      assert.strictEqual(res.body.sessionId, 'box-a');
      assert.strictEqual(res.body.error, 'Session box-a is still shutting down; try Delete again in a few seconds.');
      assert.deepStrictEqual(removeCalls(h.calls), [], 'remove must never run for a session still shutting down');
      assert.strictEqual(h.sessionEvents.listenerCount('session:exited'), baseline, 'the exit listener is back to baseline');
    } finally {
      h.handler._setWorktreeDeleteCloseWaitMs(previous);
    }
  });

  test('`_waitForClosingSessionExit` resolves false on timeout and releases its handle', async () => {
    const s = { id: 'box-a', ptyProcess: {}, worktree_path: WT_PATH };
    const h = loadHandler({ sessions: [s] });
    const baseline = h.sessionEvents.listenerCount('session:exited');
    assert.strictEqual(await h.handler._waitForClosingSessionExit(s, 60), false);
    assert.strictEqual(h.sessionEvents.listenerCount('session:exited'), baseline);
    // The wait settles true on the event, and settles exactly once.
    const s2 = { id: 'box-a2', ptyProcess: {}, worktree_path: WT_PATH };
    const h2 = loadHandler({ sessions: [s2] });
    const waiting = h2.handler._waitForClosingSessionExit(s2, 5000);
    h2.sessionEvents.emit('session:exited', { id: 'box-a2' });
    assert.strictEqual(await waiting, true);
    assert.strictEqual(h2.sessionEvents.listenerCount('session:exited'), baseline);
  });

  test('a live session still refuses with the legacy message and code', async () => {
    const h = loadHandler({ sessions: [{ id: 'live1', label: 'coding-2', ptyProcess: {}, worktree_path: WT_PATH }] });
    const res = await callRemove(h.handler.apiRemoveWorktree, DELETE_URL);
    assert.strictEqual(res.status, 409, JSON.stringify(res.body));
    assert.strictEqual(res.body.code, 'WORKTREE_IN_USE');
    assert.strictEqual(res.body.sessionId, 'live1');
    assert.strictEqual(res.body.error, 'Worktree in use by session: coding-2');
    assert.deepStrictEqual(removeCalls(h.calls), []);
  });

  test('a live session beside a closing one still refuses', async () => {
    const h = loadHandler({
      sessions: [
        { id: 'box-a', label: 'box-a', _closing: true, ptyProcess: {}, worktree_path: WT_PATH },
        { id: 'live1', label: 'coding-2', ptyProcess: {}, worktree_path: WT_PATH },
      ],
    });
    const res = await callRemove(h.handler.apiRemoveWorktree, DELETE_URL);
    assert.strictEqual(res.status, 409, JSON.stringify(res.body));
    assert.strictEqual(res.body.code, 'WORKTREE_IN_USE');
    assert.deepStrictEqual(removeCalls(h.calls), []);
  });
});
