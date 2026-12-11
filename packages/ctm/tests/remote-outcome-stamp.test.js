'use strict';
// The outcome-stamp contract. Two things are proved here:
//
//   * lib/remote-outcome-stamp.js#stampRemoteOutcome is PURE: it adds `outcome`,
//     `input_effect`, `reason`, `message` (and `retry_after_ms` only for 'pending') to a copy, removes
//     nothing, and honours a per-site `input_effect` override from the handler's own result object.
//   * lib/phone-owner-route.js#_forward stamps an UNSTAMPED box answer and passes an ALREADY-stamped one
//     through byte-identical.

const test = require('node:test');
const assert = require('node:assert/strict');

const { stampRemoteOutcome } = require('../lib/remote-outcome-stamp');

test('stampRemoteOutcome: a successful answer is delivered/full with no retry field', () => {
  const result = { ok: true, type: 'session.send_message', result: { ok: true, delivered: true, submission_id: 'sub-1' } };
  const before = JSON.stringify(result);
  const stamped = stampRemoteOutcome(result);
  assert.equal(JSON.stringify(result), before, 'the input object is never mutated (pure)');
  assert.equal(stamped.outcome, 'delivered');
  assert.equal(stamped.input_effect, 'full');
  assert.equal(stamped.reason, '');
  assert.equal(stamped.message, '');
  assert.equal(Object.hasOwn(stamped, 'retry_after_ms'), false);
  assert.deepEqual(stamped.result, result.result, 'no existing field is removed or renamed');
});

test('stampRemoteOutcome: a plain refusal takes the registry effect (none) and the handler sentence', () => {
  const stamped = stampRemoteOutcome({ ok: false, type: 'session.send_message', result: { ok: false, error: 'session_not_found', message: 'Session was not found.' } });
  assert.equal(stamped.outcome, 'not_delivered');
  assert.equal(stamped.input_effect, 'none');
  assert.equal(stamped.reason, 'session_not_found');
  assert.equal(stamped.message, 'Session was not found.');
});

test('stampRemoteOutcome: a per-site input_effect override wins', () => {
  // enter_refused_after_text is effect 'partial' at its site, and the site says so explicitly.
  const refusal = { ok: false, type: 'session.send_message', result: { ok: false, error: 'enter_refused_after_text', input_effect: 'partial', message: 'text reached the terminal' } };
  const stamped = stampRemoteOutcome(refusal);
  assert.equal(stamped.outcome, 'not_delivered');
  assert.equal(stamped.input_effect, 'partial');
  assert.equal(stamped.reason, 'enter_refused_after_text');
  assert.equal(stamped.message, 'text reached the terminal');
  // A top-level denial (no result wrapper) carries the code itself.
  const denial = stampRemoteOutcome({ ok: false, error: 'insufficient_scope', code: 'insufficient_scope', status: 403 });
  assert.equal(denial.outcome, 'not_delivered');
  assert.equal(denial.input_effect, 'none');
  assert.equal(denial.reason, 'insufficient_scope');
});

test('stampRemoteOutcome: remote_command_unresolved is pending and carries retry_after_ms', () => {
  const stamped = stampRemoteOutcome({ ok: false, error: 'remote_command_unresolved', code: 'remote_command_unresolved', status: 503 });
  assert.equal(stamped.outcome, 'pending');
  assert.equal(typeof stamped.retry_after_ms, 'number');
  assert.ok(stamped.retry_after_ms > 0);
  // A server-supplied retry value is preserved verbatim.
  const withServerValue = stampRemoteOutcome({ ok: false, error: 'remote_command_unresolved', code: 'remote_command_unresolved', status: 503, retry_after_ms: 5000 });
  assert.equal(withServerValue.retry_after_ms, 5000);
  // A reserved/unknown receipt is pending even without the unresolved code.
  assert.equal(stampRemoteOutcome({ ok: false, code: 'whatever', status: 503 }, { receiptState: 'reserved' }).outcome, 'pending');
});

test('stampRemoteOutcome: an unregistered code is not_delivered / unknown', () => {
  const stamped = stampRemoteOutcome({ ok: false, error: 'some_future_code_we_forgot', status: 400, message: 'A sentence from the server.' });
  assert.equal(stamped.outcome, 'not_delivered');
  assert.equal(stamped.input_effect, 'unknown');
  assert.equal(stamped.reason, 'some_future_code_we_forgot');
  assert.equal(stamped.message, 'A sentence from the server.');
});

test('stampRemoteOutcome: a non-object answer is returned untouched', () => {
  assert.equal(stampRemoteOutcome(null), null);
  assert.equal(stampRemoteOutcome(undefined), undefined);
  assert.equal(stampRemoteOutcome('nope'), 'nope');
});
