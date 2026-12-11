'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

// A box the coordinator could not reach — or that is
// restarting — answers 503 with `retryable: true` and a `machine_unreachable` /
// `machine_restarting` code. Nothing was executed anywhere, so
// the phone may safely retry the SAME message id (the box dedups per (namespace, id)).
// The review state is gone entirely:
// every send settles to delivered, not_delivered or reconciling, and a no-effect `retry:'auto'`
// code re-mints the id under the bounded auto-requeue.
function policy() {
  return require('../public/m/command-outcome-policy');
}

function sendEntry() {
  return { id: 'phone_a', type: 'session.send_message', body: { text: 'Hello' }, status: 'sending' };
}

test('a box-unreachable 503 retries the same message id instead of parking it for review', () => {
  const p = policy();
  const entry = sendEntry();
  for (const code of ['machine_unreachable', 'machine_restarting']) {
    const err = Object.assign(new Error(code), {
      status: 503,
      code,
      payload: { ok: false, error: code, code, retryable: true, machine_name: 'Box', detail: 'peer_auth_refused:unauthorized' },
    });
    assert.equal(p.classifyFailure(entry, err), 'retry_same', code);
  }
});

test('a box-unreachable 503 agrees with the code carried only in payload.code', () => {
  const p = policy();
  const entry = sendEntry();
  const err = Object.assign(new Error('machine_unreachable'), {
    status: 503,
    payload: { ok: false, error: 'machine_unreachable', code: 'machine_unreachable', retryable: true, machine_name: 'Box' },
  });
  assert.equal(p.classifyFailure(entry, err), 'retry_same');
});

test('a box 503 without an explicit retryable flag re-queues with a NEW id, never parks', () => {
  // machine_unreachable is retry:'auto', effect:'none' in the ONE registry, so the phone
  // re-mints the id under the bounded auto-requeue — the review state it used to park in no longer exists.
  const p = policy();
  const entry = sendEntry();
  for (const retryable of [undefined, false]) {
    const payload = { ok: false, error: 'machine_unreachable', code: 'machine_unreachable', machine_name: 'Box' };
    if (retryable !== undefined) payload.retryable = retryable;
    const err = Object.assign(new Error('machine_unreachable'), { status: 503, code: 'machine_unreachable', payload });
    assert.equal(p.classifyFailure(entry, err), 'known_no_effect_new_id', String(retryable));
  }
});

test('a box 503 carrying submission evidence still retries the SAME id (the box dedups)', () => {
  // `retryable:true` is the box's own statement that nothing executed anywhere, so the same id
  // is replayed whether or not the payload also carries submission evidence (the box dedups per (namespace, id)).
  const p = policy();
  const entry = sendEntry();
  const withEvidence = Object.assign(new Error('machine_unreachable'), {
    status: 503,
    code: 'machine_unreachable',
    payload: { ok: false, error: 'machine_unreachable', code: 'machine_unreachable', retryable: true, machine_name: 'Box', submission_status: 'failed' },
  });
  assert.equal(p.classifyFailure(entry, withEvidence), 'retry_same');
  const delivered = Object.assign(new Error('machine_unreachable'), {
    status: 503,
    code: 'machine_unreachable',
    payload: { ok: false, error: 'machine_unreachable', code: 'machine_unreachable', retryable: true, machine_name: 'Box', delivered: true },
  });
  assert.equal(p.classifyFailure(entry, delivered), 'retry_same');
});

test('phone auth and validation refusals settle as not_delivered, never a review state', () => {
  // A refusal is a terminal not_delivered row carrying its registry action (pair / open_session);
  // the deleted review state and its fixed sentence are gone.
  const p = policy();
  const entry = sendEntry();
  assert.equal(p.classifyFailure(entry, Object.assign(new Error('unauthorized'), { status: 401, payload: { error: 'unauthorized' } })), 'not_delivered');
  assert.equal(p.classifyFailure(entry, Object.assign(new Error('forbidden'), { status: 403, payload: { error: 'forbidden' } })), 'not_delivered');
  assert.equal(p.classifyFailure(entry, Object.assign(new Error('session_not_found'), { status: 400, payload: { error: 'session_not_found' } })), 'not_delivered');
});
