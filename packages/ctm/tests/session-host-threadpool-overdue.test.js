'use strict';

// Unit-level coverage for what lib/session-host-manager.js does with a
// threadpool frame's `sessionOps` -- keep a sanitized, capped copy in the
// stored snapshot, and write at most ONE report-only `headless-op-overdue`
// diagnostic per (hostId, sid8, seq) at or above 30 000 ms.
//
// Fakes only: _handleThreadpoolFrame is called on a plain object with the
// fields it touches, so no host is spawned, no socket is dialed and no port is
// touched (this is the same prototype-call style as
// tests/restart-preflight-code-differs.test.js).

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { SessionHostManager } = require('../lib/session-host-manager');
const { createOverdueEdgeTrigger, HEADLESS_OP_OVERDUE_MS } = require('../lib/headless-inflight-ops');

const FRAME_TYPE = 'host-threadpool';
const OVERDUE_EVENT = 'headless-op-overdue';

function makeFake({ hostSessionIds = [], withDiagnostic = true, diagnosticThrows = false } = {}) {
  const diagnostics = [];
  const reports = [];
  const warnings = [];
  const fake = {
    logger: { warn: (line) => warnings.push(String(line)) },
    hosts: new Map(hostSessionIds.map((id) => [id, { _hostId: 'pool-1', sessionId: id }])),
    _threadpoolStates: new Map(),
    _onThreadpoolReport: (snapshot) => reports.push(snapshot),
    _headlessOpOverdue: createOverdueEdgeTrigger(),
    _noteHostFrame: () => {}, // main's per-host frame clock; not under test here
    diagnostics,
    reports,
    warnings,
  };
  if (withDiagnostic) {
    fake._onSessionDiagnostic = (sessionId, event, details) => {
      if (diagnosticThrows) throw new Error('diagnostic sink exploded');
      diagnostics.push({ sessionId, event, details });
    };
  }
  return fake;
}

function handleFrame(fake, hostId, msg) {
  return SessionHostManager.prototype._handleThreadpoolFrame.call(fake, hostId, msg);
}

const entry = (sid8, ageMs, seq, extra = {}) => ({ sid8, op: 'feed', ageMs, queued: 0, seq, ...extra });

test('the stored snapshot carries at most 5 sessionOps, sanitized and oldest first', () => {
  const fake = makeFake();
  handleFrame(fake, 'pool-1', {
    type: FRAME_TYPE,
    state: 'ok',
    sessionOps: [
      entry('s1', 10, 1),
      entry('s2', 900, 2, { op: 'serialize', queued: 4 }),
      entry('s3', 40, 3),
      entry('s4', 7_000, 4),
      entry('s5', 12, 5),
      entry('s6', 33_000, 6),
      entry('s7', 1, 7),
    ],
  });

  const stored = fake._threadpoolStates.get('pool-1');
  assert.equal(stored.sessionOps.length, 5);
  assert.deepEqual(stored.sessionOps.map((e) => e.sid8), ['s6', 's4', 's2', 's3', 's5']);
  for (const e of stored.sessionOps) {
    assert.equal(typeof e.sid8, 'string');
    assert.equal(typeof e.op, 'string');
    for (const k of ['ageMs', 'queued', 'seq']) assert.equal(typeof e[k], 'number');
  }
  assert.equal(fake.reports.length, 1, 'the frame is still forwarded to onThreadpoolReport');
});

test('exactly one headless-op-overdue diagnostic per (host, session, seq) at >= 30000 ms', () => {
  const fake = makeFake();
  const overdue = entry('deadbeef', HEADLESS_OP_OVERDUE_MS, 42, { op: 'serialize', queued: 2 });

  handleFrame(fake, 'pool-1', { type: FRAME_TYPE, sessionOps: [overdue] });
  assert.equal(fake.diagnostics.length, 1);
  assert.equal(fake.diagnostics[0].sessionId, 'deadbeef', 'unresolvable sid8 falls back to the prefix');
  assert.equal(fake.diagnostics[0].event, OVERDUE_EVENT);
  assert.deepEqual(fake.diagnostics[0].details, {
    hostId: 'pool-1', op: 'serialize', ageMs: HEADLESS_OP_OVERDUE_MS, queued: 2, seq: 42,
  });

  // The same op, still running, in three more frames: no repeat.
  for (const age of [31_000, 40_000, 90_000]) {
    handleFrame(fake, 'pool-1', { type: FRAME_TYPE, sessionOps: [entry('deadbeef', age, 42, { op: 'serialize', queued: 2 })] });
  }
  assert.equal(fake.diagnostics.length, 1, 'a still-running op must report once, not once per frame');
});

test('nothing below 30000 ms reports, and a different host or seq is its own report', () => {
  const fake = makeFake();
  handleFrame(fake, 'pool-1', { type: FRAME_TYPE, sessionOps: [entry('aabbccdd', HEADLESS_OP_OVERDUE_MS - 1, 1)] });
  assert.equal(fake.diagnostics.length, 0);

  handleFrame(fake, 'pool-1', { type: FRAME_TYPE, sessionOps: [entry('aabbccdd', HEADLESS_OP_OVERDUE_MS, 1)] });
  assert.equal(fake.diagnostics.length, 1);

  // Same session, new op (new seq): reports again -- this is a NEW wedge, not a redelivery.
  handleFrame(fake, 'pool-1', { type: FRAME_TYPE, sessionOps: [entry('aabbccdd', HEADLESS_OP_OVERDUE_MS, 2)] });
  assert.equal(fake.diagnostics.length, 2);

  // Same session+seq on ANOTHER host: its own key.
  handleFrame(fake, 'pool-2', { type: FRAME_TYPE, sessionOps: [entry('aabbccdd', HEADLESS_OP_OVERDUE_MS, 2)] });
  assert.equal(fake.diagnostics.length, 3);

  // A frame with no sessionOps at all is harmless (older hosts send none).
  handleFrame(fake, 'pool-1', { type: FRAME_TYPE, state: 'stalled' });
  assert.equal(fake.diagnostics.length, 3);
});

test('the diagnostic uses the FULL sessionId when this host has an adapter whose id starts with the sid8', () => {
  const fullId = 'deadbeef-cafe-4b1e-9c77-001122334455';
  const fake = makeFake({ hostSessionIds: ['11111111-0000-0000-0000-000000000000', fullId] });
  handleFrame(fake, 'pool-1', { type: FRAME_TYPE, sessionOps: [entry('deadbeef', 31_000, 7)] });
  assert.equal(fake.diagnostics.length, 1);
  assert.equal(fake.diagnostics[0].sessionId, fullId);
});

test('report-only: a missing or throwing onSessionDiagnostic sink never breaks the frame', () => {
  const noSink = makeFake({ withDiagnostic: false });
  assert.doesNotThrow(() => handleFrame(noSink, 'pool-1', { type: FRAME_TYPE, sessionOps: [entry('deadbeef', 60_000, 1)] }));
  assert.equal(noSink.reports.length, 1);

  const throwing = makeFake({ diagnosticThrows: true });
  assert.doesNotThrow(() => handleFrame(throwing, 'pool-1', { type: FRAME_TYPE, sessionOps: [entry('deadbeef', 60_000, 1)] }));
  assert.equal(throwing.reports.length, 1, 'the threadpool report still goes out');
  assert.ok(throwing.warnings.some((w) => w.includes('onSessionDiagnostic hook threw')));
  // ...and the failure still counts as reported, so it cannot spam every frame.
  const hookWarnings = () => throwing.warnings.filter((w) => w.includes('onSessionDiagnostic hook threw')).length;
  assert.equal(hookWarnings(), 1);
  assert.doesNotThrow(() => handleFrame(throwing, 'pool-1', { type: FRAME_TYPE, sessionOps: [entry('deadbeef', 61_000, 1)] }));
  assert.equal(hookWarnings(), 1);
});

test('report-only: the handler never rejects, times out or retries an op (source pin)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'session-host-manager.js')));
  const body = src.slice(src.indexOf('_handleThreadpoolFrame(hostId, msg) {'));
  const handler = body.slice(0, body.indexOf('\n  }\n'));
  for (const forbidden of ['Promise.race', 'setTimeout', 'reject(', 'retry']) {
    assert.ok(!handler.includes(forbidden), `_handleThreadpoolFrame must not contain ${forbidden}`);
  }
});
