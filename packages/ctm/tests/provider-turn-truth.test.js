'use strict';

// The transcript-boundary observer must keep reading the Claude
// transcript while the PROVIDER turn is open even when the display turn already reads idle — a false ready-composer
// sighting closes the display turn, and the end_turn/interrupt record left by the provider is then the only close left.
// Bindings are built the way tests/session-status-final-fix-a.test.js does (real runtime + a fake fsp).

const test = require('node:test');
const assert = require('node:assert/strict');

const rt = require('../lib/session-status-runtime');
const { EVIDENCE } = require('../lib/session-status-ledger');

const T0 = Date.now() - 60_000;

// A fake fsp whose stat mtime is mutable, plus a count of the reads it served.
function fakeFsp(state) {
  return {
    open: async () => {
      state.reads += 1;
      return {
        stat: async () => ({ size: 200, mtimeMs: state.mtimeMs }),
        read: async (buf) => {
          Buffer.from(JSON.stringify({ type: 'assistant', message: { stop_reason: 'end_turn' } }) + '\n').copy(buf);
        },
        close: async () => {},
      };
    },
  };
}

function bindings(fsp) {
  return rt.createBindings({
    providerIdForSession: () => 'claude-code', recordDiagnostic: () => {}, markHeartbeatDirty: () => {}, wakeQueue: () => {},
    detectorFor: () => null, mouseProvoked: () => false, markTurnClosed: () => {}, broadcastList: () => {}, maybeAutoNudge: () => false,
    scheduleBackstop: () => {}, stallDefaultMs: () => 600000, restoreStarting: () => false, isLiveTerminal: () => true,
    hasPendingWake: () => false, fsp,
  });
}

// A session whose display turn was closed by a ready-composer sighting 12 s in, leaving the provider turn open.
function idleDisplayOpenProviderTurn(b) {
  const session = { id: 's1', type: 'pty', ptyProcess: {} };
  b.recordEvidence(session, EVIDENCE.AGENT_TURN_START, T0, 'hook-start');
  b.recordEvidence(session, EVIDENCE.AGENT_READY_COMPOSER, T0 + 12_000, 'idle:provider-ready-composer');
  const v = b.verdictFor(session, Date.now());
  assert.equal(v.status, 'idle', 'fixture: the display turn is closed');
  assert.ok(v.providerTurn && v.providerTurn.open, 'fixture: the provider turn is open');
  return session;
}

// Three visits: the observer reads on every 3rd one and one read in flight suppresses the rest.
async function observeThrice(b, session) {
  for (let i = 0; i < 3; i += 1) {
    b.observeTranscriptBoundary(session, '/tmp/does-not-exist.jsonl', Date.now());
    await new Promise((r) => setImmediate(r));
  }
}

test('the transcript is read while status is idle but the provider turn is open, and end_turn then clears it', async () => {
  const state = { mtimeMs: T0 + 20_000, reads: 0 };
  const b = bindings(fakeFsp(state));
  const session = idleDisplayOpenProviderTurn(b);
  await observeThrice(b, session);
  assert.ok(state.reads > 0, 'the tail was read despite the idle display turn');
  const v = b.verdictFor(session, Date.now());
  assert.equal(v.providerTurn, null, 'the provider turn is closed by its own end_turn record');
});

test('a boundary older than providerTurn.startedAt is ignored; one at the start closes it', async () => {
  const state = { mtimeMs: T0 - 1_000, reads: 0 };
  const b = bindings(fakeFsp(state));
  const session = idleDisplayOpenProviderTurn(b);
  await observeThrice(b, session);
  assert.ok(state.reads > 0, 'the stale boundary was still read');
  let v = b.verdictFor(session, Date.now());
  assert.ok(v.providerTurn && v.providerTurn.open, 'a boundary from before the turn start is ignored');

  state.mtimeMs = T0 + 1_000;
  await observeThrice(b, session);
  v = b.verdictFor(session, Date.now());
  assert.equal(v.providerTurn, null, 'a boundary at/after the start closes the provider turn');
});

test('an idle session with no open provider turn is never read', async () => {
  const state = { mtimeMs: T0 + 20_000, reads: 0 };
  const b = bindings(fakeFsp(state));
  const session = { id: 's2', type: 'pty', ptyProcess: {} };
  b.recordEvidence(session, EVIDENCE.AGENT_TURN_START, T0, 'hook-start');
  b.recordEvidence(session, EVIDENCE.AGENT_TURN_END, T0 + 2_000, 'turn-end');
  const v = b.verdictFor(session, Date.now());
  assert.equal(v.status, 'idle');
  assert.equal(v.providerTurn, null, 'fixture: no provider turn open');
  await observeThrice(b, session);
  assert.equal(state.reads, 0, 'idle with nothing open still skips the read');
});
