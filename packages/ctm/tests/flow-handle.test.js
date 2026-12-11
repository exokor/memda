'use strict';

// Drives the REAL flow-control handler + helpers sliced from server.js:
//   _rawEligibleConsumerCount / _hasRawEligiblePrimary / _applyFlowPause /
//   _applyFlowResume / _forceFlowResume / _flowPruneStalePausers /
//   _flowOnViewerChange / handleFlow
// with a fake PTY (pause/resume spies), fake clients, fake timers + clock. Proves:
//   - pause/resume reach ptyProcess only when the pauser set covers raw consumers
//   - the gen guard drops a stale resume so it can't cancel a fresh pause
//   - the watchdog force-resumes a wedged pause
//   - a viewer leaving (detach/close) releases a pause it was holding
//   - a secondary viewer cannot drive a pause

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const flowControl = require('../lib/flow-control');
const isSubscribed = (client, sessionId) => (
  client?.subscribedSessions instanceof Set && client.subscribedSessions.has(sessionId)
);

function slice(startAnchor, endAnchor) {
  const start = serverSrc.indexOf(startAnchor);
  const end = serverSrc.indexOf(endAnchor, start);
  assert.ok(start >= 0 && end > start, `anchors must be present: ${startAnchor} .. ${endAnchor}`);
  return serverSrc.slice(start, end);
}

const src = slice('function _rawEligibleConsumerCount', '\nfunction _serializeSessionSnapshotAtDims');

function makeHarness(opts = {}) {
  let now = 1_000_000;
  const timers = [];
  const fakeSetTimeout = (fn, ms) => { const t = { fn, at: now + ms, done: false, unref() {} }; timers.push(t); return t; };
  const fakeClearTimeout = (t) => { if (t) t.done = true; };
  const fireDue = () => {
    for (const t of timers) if (!t.done && t.at <= now) { t.done = true; t.fn(); }
  };
  const diagnostics = [];
  const sessions = new Map();
  // The PTY-width raw-eligibility check: a ws is eligible unless explicitly flagged.
  const _wsIsRawStreamEligible = (ws, session, sessionId) => {
    if (!ws) return false;
    if (session && session._primaryWs === ws) return true;
    return ws._rawEligible !== false;
  };
  const factory = new Function(
    'flowControl', 'sessions', 'recordSessionDiagnostic', '_wsIsRawStreamEligible', 'isSubscribed',
    'CTM_FLOW_CONTROL_ENABLED', 'CTM_FLOW_MAX_PAUSE_MS', 'setTimeout', 'clearTimeout', 'Date',
    src + '\n; return { handleFlow, _applyFlowPause, _forceFlowResume, _flowOnViewerChange, _flowPruneStalePausers, _rawEligibleConsumerCount, _hasRawEligiblePrimary };'
  );
  const api = factory(
    flowControl, sessions, (id, ev, d) => diagnostics.push({ id, ev, d }), _wsIsRawStreamEligible, isSubscribed,
    opts.enabled !== false, opts.maxPauseMs || 5000, fakeSetTimeout, fakeClearTimeout, { now: () => now }
  );
  return { api, sessions, diagnostics, timers, fireDue, setNow: (t) => { now = t; }, getNow: () => now };
}

function makePty() {
  const calls = [];
  return { calls, pause() { calls.push('pause'); }, resume() { calls.push('resume'); } };
}
function makeWs(extra = {}) {
  return { readyState: 1, subscribedSessions: new Set([extra.sid || 'sess-1']), ...extra };
}
function makeSession(clients, pty) {
  return { ptyProcess: pty, clients, _primaryWs: clients[0] || null, _flowPausers: null, _flowPaused: false };
}

test('pause then resume reach the PTY for a sole saturated primary', () => {
  const h = makeHarness();
  const pty = makePty();
  const ws = makeWs();
  const session = makeSession([ws], pty);
  h.sessions.set('sess-1', session);

  h.api.handleFlow(ws, { id: 'sess-1', action: 'pause', gen: 1 });
  assert.deepEqual(pty.calls, ['pause']);
  assert.equal(session._flowPaused, true);

  h.api.handleFlow(ws, { id: 'sess-1', action: 'resume', gen: 2 });
  assert.deepEqual(pty.calls, ['pause', 'resume']);
  assert.equal(session._flowPaused, false);
});

test('gen guard: a stale resume (gen <= last) cannot cancel a fresh pause', () => {
  const h = makeHarness();
  const pty = makePty();
  const ws = makeWs();
  h.sessions.set('sess-1', makeSession([ws], pty));

  h.api.handleFlow(ws, { id: 'sess-1', action: 'pause', gen: 5 });
  assert.deepEqual(pty.calls, ['pause']);
  // A resume that arrived out of order (older gen) must be ignored.
  h.api.handleFlow(ws, { id: 'sess-1', action: 'resume', gen: 4 });
  assert.deepEqual(pty.calls, ['pause'], 'stale resume ignored');
  assert.equal(h.sessions.get('sess-1')._flowPaused, true);
});

test('two viewers: one saturated does NOT freeze the other; both saturated pauses', () => {
  const h = makeHarness();
  const pty = makePty();
  const a = makeWs(), b = makeWs();
  const session = makeSession([a, b], pty);
  h.sessions.set('sess-1', session);

  h.api.handleFlow(a, { id: 'sess-1', action: 'pause', gen: 1 });
  assert.deepEqual(pty.calls, [], 'one of two saturated: PTY keeps flowing for the fast viewer');
  h.api.handleFlow(b, { id: 'sess-1', action: 'pause', gen: 1 });
  assert.deepEqual(pty.calls, ['pause'], 'both saturated: pause');
});

test('secondary viewer cannot drive a pause', () => {
  const h = makeHarness();
  const pty = makePty();
  const primary = makeWs();
  const secondary = makeWs({ _rawEligible: false });
  const session = makeSession([primary], pty); // primary is the sole raw consumer
  session.clients = [primary, secondary];
  h.sessions.set('sess-1', session);

  h.api.handleFlow(secondary, { id: 'sess-1', action: 'pause', gen: 1 });
  assert.deepEqual(pty.calls, [], 'secondary is ignored — never pauses the PTY');
});

test('watchdog force-resumes a wedged pause after the cap', () => {
  const h = makeHarness({ maxPauseMs: 5000 });
  const pty = makePty();
  const ws = makeWs();
  h.sessions.set('sess-1', makeSession([ws], pty));

  h.api.handleFlow(ws, { id: 'sess-1', action: 'pause', gen: 1 });
  assert.deepEqual(pty.calls, ['pause']);
  // Client never sends resume (disconnected/wedged). Advance past the cap.
  h.setNow(h.getNow() + 5001);
  h.fireDue();
  assert.deepEqual(pty.calls, ['pause', 'resume'], 'watchdog resumed the PTY');
  assert.equal(h.sessions.get('sess-1')._flowPaused, false);
});

test('a viewer leaving releases the pause it was holding (no client left to pause for)', () => {
  const h = makeHarness();
  const pty = makePty();
  const ws = makeWs();
  const session = makeSession([ws], pty);
  h.sessions.set('sess-1', session);

  h.api.handleFlow(ws, { id: 'sess-1', action: 'pause', gen: 1 });
  assert.deepEqual(pty.calls, ['pause']);
  // Simulate detach: the client is removed from session.clients, then viewer-change runs.
  session.clients = [];
  session._primaryWs = null;
  h.api._flowOnViewerChange(session, 'sess-1', ws);
  assert.deepEqual(pty.calls, ['pause', 'resume'], 'no raw consumer remains -> resume');
  assert.equal(session._flowPaused, false);
});

test('flag off: handleFlow never pauses (byte-identical opt-out)', () => {
  const h = makeHarness({ enabled: false });
  const pty = makePty();
  const ws = makeWs();
  h.sessions.set('sess-1', makeSession([ws], pty));
  h.api.handleFlow(ws, { id: 'sess-1', action: 'pause', gen: 1 });
  assert.deepEqual(pty.calls, [], 'flow control disabled -> no pause ever');
});

test('prune: a dead pauser on reattach releases a stale pause', () => {
  const h = makeHarness();
  const pty = makePty();
  const dead = makeWs({ readyState: 3 }); // CLOSED
  const live = makeWs();
  const session = makeSession([live], pty);
  // Simulate a pause held by a now-dead socket.
  session._flowPaused = true;
  session._flowPausers = new Set([dead]);
  h.sessions.set('sess-1', session);

  h.api._flowPruneStalePausers(session, 'sess-1');
  assert.deepEqual(pty.calls, ['resume'], 'dead pauser pruned, survivors do not cover -> resume');
  assert.equal(session._flowPaused, false);
});
