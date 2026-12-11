'use strict';
// A server-initiated
// retry re-entering _startDeferredRestoreSessionNow must announce
// `session-restore-deferred {starting:true, attempt}` to every attached OPEN client BEFORE
// prepare begins -- but ONLY on a retry (attempt >= 2), never on the very first attempt (attach
// already covers that via sendDeferredRestoreStatus).
//
// Unit-level assertions exercise lib/restore-wire-contract.js's announceDeferredRestoreRetry
// directly (require, injected deps). A structural assertion confirms server.js gates the call
// on attempt >= 2 before the prepare phase begins.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { announceDeferredRestoreRetry } = require('../lib/restore-wire-contract');

const SERVER_PATH = path.join(__dirname, '..', 'server.js');
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function fakeClient(readyState) {
  return { readyState };
}

test('sends exactly one session-restore-deferred{starting:true,attempt} per OPEN client', () => {
  const sent = [];
  const wsSend = (client, payload) => sent.push({ client, payload: JSON.parse(payload) });
  const openA = fakeClient(1);
  const openB = fakeClient(1);
  const closed = fakeClient(3);
  const session = { id: 'sess-9', clients: [openA, openB, closed] };

  announceDeferredRestoreRetry(session, { attempt: 2, maxAttempts: 4, source: 'auto-resume' }, { wsSend });

  assert.equal(sent.length, 2, 'exactly one send per OPEN client; none for readyState !== 1');
  for (const { client, payload } of sent) {
    assert.ok(client === openA || client === openB);
    assert.equal(payload.type, 'session-restore-deferred');
    assert.equal(payload.id, 'sess-9');
    assert.equal(payload.starting, true);
    assert.equal(payload.attempt, 2);
    assert.equal(payload.maxAttempts, 4);
    assert.equal(payload.source, 'auto-resume');
  }
});

test('a client whose readyState is not OPEN (1) never receives the announcement', () => {
  const sent = [];
  const wsSend = (client, payload) => sent.push({ client, payload });
  const session = { id: 'sess-10', clients: [fakeClient(0), fakeClient(2), fakeClient(3)] };
  announceDeferredRestoreRetry(session, { attempt: 3, maxAttempts: 4, source: 'backoff-wait' }, { wsSend });
  assert.equal(sent.length, 0);
});

test('a session with no clients array is a no-op, not a throw', () => {
  const sent = [];
  const wsSend = (client, payload) => sent.push({ client, payload });
  announceDeferredRestoreRetry({ id: 'sess-11' }, { attempt: 2, maxAttempts: 4, source: 'auto-resume' }, { wsSend });
  assert.equal(sent.length, 0);
});

// The
// MCP-readiness wait's progress callback reuses this same announce helper, tagged with a
// `phase`/`waitedMs` pair so a client can distinguish "still waiting on the launch-plan worker"
// from "still waiting on MCP readiness" -- but only when a caller actually asks for it; every
// existing caller (above) passes neither, and its payload must stay byte-identical.
test('with phase + waitedMs, the payload carries both fields', () => {
  const sent = [];
  const wsSend = (client, payload) => sent.push(JSON.parse(payload));
  const session = { id: 'sess-12', clients: [fakeClient(1)] };
  announceDeferredRestoreRetry(session, {
    attempt: 2, maxAttempts: 4, source: 'auto-resume', phase: 'mcp-wait', waitedMs: 6000,
  }, { wsSend });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].phase, 'mcp-wait');
  assert.equal(sent[0].waitedMs, 6000);
});

test('without phase, the payload keys are exactly the existing set (no loosening)', () => {
  const sent = [];
  const wsSend = (client, payload) => sent.push(JSON.parse(payload));
  const session = { id: 'sess-13', clients: [fakeClient(1)] };
  announceDeferredRestoreRetry(session, { attempt: 2, maxAttempts: 4, source: 'auto-resume' }, { wsSend });
  assert.equal(sent.length, 1);
  assert.deepEqual(Object.keys(sent[0]).sort(), ['attempt', 'id', 'maxAttempts', 'source', 'starting', 'type'].sort());
});

// Structural: verify _startDeferredRestoreSessionNow only invokes the announce helper when the
// backoff-tracked attempt count is >= 2 (a retry), and does so BEFORE the prepare phase (the
// _restoreBurstYield / Promise.all block) begins.
test('_startDeferredRestoreSessionNow gates the announce on attempt >= 2, before prepare', () => {
  const fnIdx = server.indexOf('async function _startDeferredRestoreSessionNow(session, opts = {}) {');
  assert.ok(fnIdx >= 0);
  const announceCallIdx = server.indexOf('_announceDeferredRestoreRetry(session, {', fnIdx);
  assert.ok(announceCallIdx > fnIdx, 'expected the announce call inside _startDeferredRestoreSessionNow');
  const gateRegionStart = server.lastIndexOf('if (_restoreAttemptNo >= 2)', announceCallIdx);
  assert.ok(gateRegionStart >= 0 && gateRegionStart < announceCallIdx, 'expected the announce call gated on attempt >= 2');
  const prepareIdx = server.indexOf('await _restoreBurstYield();', fnIdx);
  assert.ok(prepareIdx > announceCallIdx, 'the retry announcement must be sent BEFORE prepare begins');
});
