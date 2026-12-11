// projectSessionStatus() in lib/session-status.js is a pure reducer, but nothing ever pushed it to
// the client -- this is that missing wire. _markTerminalLifecycleChanged is the existing single choke point
// every lifecycle-relevant mutation already funnels through; we extract the REAL server.js
// slice (no interpolation, no reimplementation) and drive it with a fake session + ws,
// asserting a 'session-status' broadcast fires on a real phase/flags change and is
// suppressed when nothing the projection cares about moved.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { projectSessionStatus } = require('../lib/session-status');

const src = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function slice(startAnchor, endAnchor) {
  const start = src.indexOf(startAnchor);
  const end = src.indexOf(endAnchor, start);
  assert.ok(start >= 0 && end > start, `anchors must be present: ${startAnchor} .. ${endAnchor}`);
  return src.slice(start, end);
}

const body = slice('function _markTerminalLifecycleChanged', '\nfunction _snapshotOutputMarker');

function loadMod({ diags = [], broadcasts = [], heartbeatDirty = [] } = {}) {
  // eslint-disable-next-line no-new-func — evaluating our OWN trusted server.js slice (no interpolation)
  return new Function(
    'recordSessionDiagnostic',
    '_scheduleFingerprintRefreshAfterOutputQuiet',
    'projectSessionStatus',
    'broadcastToSession',
    '_snapshotOutputMarker',
    '_markHeartbeatDirty',
    body + '\n; return { _markTerminalLifecycleChanged, _emitSessionStatusIfChanged };'
  )(
    (id, ev, d) => diags.push({ id, ev, d }),
    () => {},
    projectSessionStatus,
    (sessionId, session, data) => { broadcasts.push({ sessionId, data }); return 1; },
    () => 'marker',
    (session) => heartbeatDirty.push(session.id),
  );
}

function baseSession(over = {}) {
  return { id: 'sess-1', clients: [], ...over };
}

test('a real lifecycle change pushes a session-status broadcast with the projected phase', () => {
  const broadcasts = [];
  const { _markTerminalLifecycleChanged } = loadMod({ broadcasts });
  const session = baseSession({ _lifecycleState: 'live' });

  _markTerminalLifecycleChanged(session, 'attach-complete');

  assert.strictEqual(broadcasts.length, 1, 'expected exactly one session-status broadcast');
  const msg = broadcasts[0].data;
  assert.strictEqual(msg.type, 'session-status');
  assert.strictEqual(msg.sessionId, 'sess-1');
  assert.strictEqual(msg.phase, 'live');
  assert.deepStrictEqual(msg.activeFlags, []);
  assert.strictEqual(typeof msg.changedAt, 'number');
});

test('an unrelated lifecycle-changed reason that does not move the projection is suppressed', () => {
  const broadcasts = [];
  const { _markTerminalLifecycleChanged } = loadMod({ broadcasts });
  const session = baseSession({ _lifecycleState: 'live' });

  _markTerminalLifecycleChanged(session, 'attach-complete');
  assert.strictEqual(broadcasts.length, 1);

  // Same phase/flags, different reason string -- must NOT re-broadcast.
  _markTerminalLifecycleChanged(session, 'turn-finished');
  assert.strictEqual(broadcasts.length, 1, 'no second broadcast when phase+flags are unchanged');
});

test('a genuine phase transition (live -> degraded) broadcasts again with the new phase', () => {
  const broadcasts = [];
  const { _markTerminalLifecycleChanged } = loadMod({ broadcasts });
  const session = baseSession({ _lifecycleState: 'live' });

  _markTerminalLifecycleChanged(session, 'attach-complete');
  session._lifecycleState = 'degraded';
  _markTerminalLifecycleChanged(session, 'resume-degrade');

  assert.strictEqual(broadcasts.length, 2);
  assert.strictEqual(broadcasts[1].data.phase, 'degraded');
});

test('activeFlags-only changes (same phase) still broadcast', () => {
  const broadcasts = [];
  const { _markTerminalLifecycleChanged } = loadMod({ broadcasts });
  const session = baseSession({ _lifecycleState: 'live' });

  _markTerminalLifecycleChanged(session, 'attach-complete');
  assert.strictEqual(broadcasts.length, 1);
  assert.deepStrictEqual(broadcasts[0].data.activeFlags, []);

  session._pendingApproval = true;
  _markTerminalLifecycleChanged(session, 'waiting-for-input:approval');

  assert.strictEqual(broadcasts.length, 2);
  assert.strictEqual(broadcasts[1].data.phase, 'live');
  assert.deepStrictEqual(broadcasts[1].data.activeFlags, ['waiting-approval']);
});

test('a null/missing session never throws and never broadcasts', () => {
  const broadcasts = [];
  const { _markTerminalLifecycleChanged } = loadMod({ broadcasts });
  assert.doesNotThrow(() => _markTerminalLifecycleChanged(null, 'noop'));
  assert.strictEqual(broadcasts.length, 0);
});

test('every lifecycle transition invalidates the heartbeat projection immediately', () => {
  const heartbeatDirty = [];
  const { _markTerminalLifecycleChanged } = loadMod({ heartbeatDirty });
  const session = baseSession({ _lifecycleState: 'live' });

  _markTerminalLifecycleChanged(session, 'status-bus:idle');

  assert.deepStrictEqual(heartbeatDirty, ['sess-1']);
});
