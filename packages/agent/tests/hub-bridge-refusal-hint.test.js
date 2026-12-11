'use strict';
// @test-inputs: ../memory/hub-bridge-client.js

// The
// refusal HINT a `hub_grant_required` body is turned into. The hint is Memda's own rendering of
// CTM's refusal body (bridgeRefusalError), so it is asserted on Memda's side; CTM's
// tests/exec-grant-where-checked.test.js no longer requires a Memda module.
//
//   The hint names the SERVING machine + the pending id + the "need-you inbox", and never
//          says "session toolbar or Machines page" — the ask is answered where the gate that
//          refused lives, so the old pointer sends the user to a store the check never reads.

const test = require('node:test');
const assert = require('node:assert/strict');

const { bridgeRefusalError } = require('../memory/hub-bridge-client');
// The shared label policy's own id predicate, so the hint is asserted to carry a NAME
// and never an id — the assertion the review asked every owner-facing case to add.
const { looksLikeMachineId } = require('@memda/shared/machine-owner-label');

const SELF = 'box-serving-2b'; // the SERVING machine
const SELF_NAME = 'Serving Box';
const CALLER_NAME = 'Caller Laptop';
const SESSION = 'caller-session-7';
const OP = 'exec';

// The refusal body CTM's gate returns for a `hub_grant_required` (the shape now returned): the
// serving machine's own id/display name, the ask's pending id, and the caller's identity.
function refusalBody({ code = 'hub_grant_required', pendingId = 'ask-7' } = {}) {
  const error = {
    code,
    message: code === 'hub_grant_required'
      ? `${OP} on ${SELF_NAME} is not granted for session ${SESSION} (from ${CALLER_NAME}); approve ask ${pendingId} in the need-you inbox`
      : `${OP} on ${SELF_NAME} is not granted for session ${SESSION} (from ${CALLER_NAME}); it was denied by the owner on ${SELF_NAME}`,
    tier: OP,
    servingMachine: SELF,
    servingName: SELF_NAME,
    callerName: CALLER_NAME,
    callerSessionId: SESSION,
  };
  if (code === 'hub_grant_required') error.pendingId = pendingId;
  return error;
}

test('the hint names the serving machine and the need-you inbox, never the Machines page', () => {
  const err = bridgeRefusalError({ ok: false, error: refusalBody() });

  assert.equal(err.code, 'hub_grant_required');
  assert.match(err.message, new RegExp(`${OP} on ${SELF_NAME} is not granted`), 'the bridge message rides whole');
  assert.match(err.message, new RegExp(`waiting on ${SELF_NAME}`), 'names the serving machine');
  assert.match(err.message, /ask #ask-7/, 'the ask is named the card\'s way, never a bare UUID');
  assert.match(err.message, /need-you inbox/);
  assert.doesNotMatch(err.message, /retry once/, 'the agent waits for the owner instead of re-calling');
  assert.match(err.message, /Do not re-call before the owner approves/);
  assert.match(
    err.message,
    /call memda_owner_ask_status \{"ref":"ask-7","machine":"Serving Box","wait_s":60\} with wait_s instead of re-calling\./,
    'the hint points at the read-only status tool, keyed by the ref and the serving machine',
  );
  assert.doesNotMatch(
    err.message,
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/,
    'no 36-char UUID is ever spelled in the hint',
  );
  assert.doesNotMatch(err.message, /Machines page/, 'the old hint pointed at a store the gate never reads');
  assert.doesNotMatch(err.message, /session toolbar/);
  assert.deepEqual(
    err.data,
    { servingMachine: SELF, pendingId: 'ask-7', tier: OP, shortRef: 'ask-7', askTitle: '' },
    'copies the three fields; the hint adds the shared cue and the card title an old CTM never sends',
  );
  assert.equal(err.body.error.code, 'hub_grant_required', 'the whole bridge body is still carried');
});

test('the hint names the ask expiry and carries it in data', () => {
  const askExpiresAt = Date.UTC(2026, 0, 2, 3, 4, 5);
  const err = bridgeRefusalError({ ok: false, error: { ...refusalBody(), askExpiresAt } });
  assert.match(err.message, /The ask stays open until 2026-01-02T03:04:05\.000Z\./);
  assert.equal(err.data.askExpiresAt, askExpiresAt);
  const none = bridgeRefusalError({ ok: false, error: { ...refusalBody(), askExpiresAt: 'soon' } });
  assert.doesNotMatch(none.message, /stays open until/, 'a non-numeric expiry is never rendered');
  assert.equal('askExpiresAt' in none.data, false);
});

test('a refusal with no servingName still names the target machine and the inbox', () => {
  const err = bridgeRefusalError({ ok: false, error: { code: 'hub_grant_required', message: 'nope', tier: 'read' } });
  assert.match(err.message, /waiting on the target machine/);
  assert.doesNotMatch(err.message, /Machines page|session toolbar/);
  assert.deepEqual(err.data, { servingMachine: '', pendingId: '', tier: 'read', shortRef: '', askTitle: '' });
});

test('error.programLane adds the EM-session sentence, and only then', () => {
  const withLane = bridgeRefusalError({ ok: false, error: { ...refusalBody(), programLane: true } });
  assert.match(
    withLane.message,
    / Your EM can show the owner this ask in the EM session; the owner can approve it there\.$/,
    'the sentence is appended verbatim and last',
  );
  // The earlier hint is still there, byte for byte, ahead of it.
  assert.match(withLane.message, /waiting on Serving Box: ask #ask-7 in the CTM need-you inbox/);

  // Absent (an older CTM) and explicitly false both render the old hint.
  for (const error of [refusalBody(), { ...refusalBody(), programLane: false }]) {
    const err = bridgeRefusalError({ ok: false, error });
    assert.doesNotMatch(err.message, /EM session/, 'no lane → no EM-session sentence');
    assert.doesNotMatch(err.message, /approve it there/);
  }

  // A non-grant-required refusal never grows a hint at all, programLane or not.
  const denied = bridgeRefusalError({ ok: false, error: { ...refusalBody({ code: 'hub_grant_denied' }), programLane: true } });
  assert.doesNotMatch(denied.message, /EM session/);
});

// ---------------------------------------------------------------------------------------------
// A peer that announced a planned restart is NOT down. The hint says so and says when to look again.
// ---------------------------------------------------------------------------------------------

const PEER = 'peer-box-1';
const PEER_NAME = 'Peer Box';

// The refusal body CTM's gate returns for a held/restarting peer.
function restartBody({ outcome = 'unknown', retryAfterMs = 5000, restartingSince = 1764710400000, graceEndsAt = 1764710520000 } = {}) {
  const error = {
    code: 'peer_restarting',
    message: `${PEER_NAME} is restarting its CTM (planned restart announced 2026-12-02T21:20:00.000Z)`,
    machine: { instanceId: PEER, displayName: PEER_NAME },
    restartingSince,
    graceEndsAt,
    retryAfterMs,
    outcome,
    source: 'close-1012',
  };
  return error;
}

test('peer_restarting hint says "restarting, not down" and when to call again', () => {
  const err = bridgeRefusalError({ ok: false, error: restartBody() });
  assert.equal(err.code, 'peer_restarting');
  assert.match(err.message, /^peer_restarting: /, 'the CTM code prefixes the message');
  assert.match(err.message, /Peer Box is restarting, not down\./, 'names the machine and says it is not down');
  assert.match(err.message, /Call again in about 5 s;/, 'round(retryAfterMs/1000)');
  assert.match(err.message, /it is back when the Situation notice or hub_list shows it up\./);
  assert.doesNotMatch(err.message, /NaN/, 'an absent numeric field is never rendered as NaN');
  assert.match(
    err.message,
    /may already have run there — check before re-running a command that is not safe to repeat\./,
    'outcome:unknown adds the "may have run" caution',
  );
});

test('outcome not_sent omits the "may already have run" caution and still gives a retry time', () => {
  const err = bridgeRefusalError({ ok: false, error: restartBody({ outcome: 'not_sent', retryAfterMs: 12000 }) });
  assert.match(err.message, /Call again in about 12 s;/);
  assert.doesNotMatch(err.message, /may already have run/);
});

test('the machine is named by the label ladder, never the raw instance id', () => {
  // The hint names the machine through the shared ladder — a display name outright,
  // else the host parsed from a `ctm-<host>-<port>` id, else the fixed placeholder. The raw id is
  // never printed; it stays in the machine-readable `err.data.machine` asserted below.
  const byHost = bridgeRefusalError({ ok: false, error: { ...restartBody(), machine: { instanceId: 'ctm-peer-box-3456', displayName: '' } } });
  assert.match(byHost.message, /peer-box is restarting, not down\./, 'an empty display name falls back to the id\'s host');
  assert.equal(byHost.message.includes('ctm-peer-box-3456'), false, 'the raw instance id is never printed');
  assert.equal(looksLikeMachineId(byHost.message), false, 'the hint carries a name, never a machine id');

  const unnamed = bridgeRefusalError({ ok: false, error: { ...restartBody(), machine: { instanceId: PEER, displayName: '' } } });
  assert.match(unnamed.message, /Unnamed machine is restarting, not down\./, 'an id the ladder cannot name reads as the fixed placeholder');
  assert.equal(unnamed.message.includes(PEER), false, 'an unnameable id is still not printed');
  assert.equal(looksLikeMachineId(unnamed.message), false, 'the hint carries a name, never a machine id');
});

test('err.data carries the five restart fields', () => {
  const err = bridgeRefusalError({ ok: false, error: restartBody() });
  assert.equal(err.data.retryAfterMs, 5000);
  assert.equal(err.data.restartingSince, 1764710400000);
  assert.equal(err.data.graceEndsAt, 1764710520000);
  assert.equal(err.data.outcome, 'unknown');
  assert.deepEqual(err.data.machine, { instanceId: PEER, displayName: PEER_NAME });
  assert.equal(err.body.error.code, 'peer_restarting', 'the whole bridge body is still carried');
  // The existing data fields are kept for this code too.
  assert.equal(err.data.servingMachine, '');
  assert.equal(err.data.tier, '');
  assert.equal(err.data.shortRef, '');
  assert.equal(err.data.askTitle, '');
});

test('missing/invalid numeric fields are omitted from data, and retry defaults to 5 s', () => {
  const err = bridgeRefusalError({
    ok: false,
    error: { ...restartBody(), retryAfterMs: 'soon', restartingSince: null, graceEndsAt: undefined },
  });
  assert.match(err.message, /Call again in about 5 s;/, 'an invalid retry falls back to 5 s');
  assert.doesNotMatch(err.message, /NaN/);
  assert.equal('retryAfterMs' in err.data, false);
  assert.equal('restartingSince' in err.data, false);
  assert.equal('graceEndsAt' in err.data, false);
  assert.equal(err.data.outcome, 'unknown', 'a valid outcome still rides data');

  // A non-positive retry is not a usable wait either — never "about 0 s".
  for (const retryAfterMs of [0, -1000]) {
    const zero = bridgeRefusalError({ ok: false, error: { ...restartBody(), retryAfterMs } });
    assert.match(zero.message, /Call again in about 5 s;/, `${retryAfterMs} falls back to 5 s`);
    assert.equal('retryAfterMs' in zero.data, false, `${retryAfterMs} is omitted from data`);
  }
});

test('an absent machine is not invented, and an unknown outcome value is dropped', () => {
  const err = bridgeRefusalError({ ok: false, error: { ...restartBody(), machine: undefined, outcome: 'weird' } });
  assert.match(err.message, /the target machine is restarting, not down\./, 'the nearest-neighbour fallback name is used');
  assert.equal('machine' in err.data, false);
  assert.equal('outcome' in err.data, false);
  assert.doesNotMatch(err.message, /may already have run/);
});

test('every other code keeps its exact data fields (no peer fields leak)', () => {
  const err = bridgeRefusalError({ ok: false, error: { code: 'hub_unreachable', message: 'peer is not connected' } });
  assert.equal(err.message, 'hub_unreachable: peer is not connected', 'no hint is appended for a plain refusal');
  for (const key of ['retryAfterMs', 'restartingSince', 'graceEndsAt', 'outcome', 'machine']) {
    assert.equal(key in err.data, false, `${key} must not appear for a non-peer_restarting code`);
  }
});
