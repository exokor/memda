'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  PHASES,
  OUTCOMES,
  POLICY_DECISIONS,
  DELIVERY_STATES,
  createApprovalEpisode,
  reduceApprovalEpisode,
  validateApprovalEpisode,
} = require('../lib/approval-episode-v2');

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'approval-liveness');

function opened(overrides = {}) {
  return createApprovalEpisode({
    approvalId: 'approval-1',
    episodeKey: 'codex:request-1',
    ctmSessionId: 'session-1',
    provider: 'codex',
    providerRequestIds: ['request-1'],
    actionHash: 'a'.repeat(32),
    requestedAtMs: 100,
    processGeneration: 7,
    ...overrides,
  });
}

function step(state, type, patch = {}) {
  const result = reduceApprovalEpisode(state, {
    type,
    sequence: state.sequence + 1,
    atMs: 100 + state.sequence + 1,
    ...patch,
  });
  assert.equal(result.ok, true, result.violation || type);
  return result.state;
}

test('incident fixtures are bounded, parseable, and contain no private payload material', () => {
  const files = fs.readdirSync(FIXTURE_DIR).sort();
  assert.deepEqual(files, [
    'old-host-writes-pending.json',
    'prewrite-unavailable.json',
    'repeated-prewrite-unavailable.json',
    'repeated-rescue.json',
    'tall-codex-widget.json',
  ]);
  for (const file of files) {
    const raw = fs.readFileSync(path.join(FIXTURE_DIR, file), 'utf8');
    assert.ok(Buffer.byteLength(raw) < 12_000, file);
    assert.doesNotMatch(raw, /(?:Bearer\s+|Authorization:|api[_-]?key|BEGIN [A-Z ]*PRIVATE KEY)/i);
    assert.doesNotMatch(raw, /\/Users\/|https?:\/\/|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/);
    assert.doesNotMatch(raw, /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/);
    assert.equal(JSON.parse(raw).fixtureVersion, 1);
  }
});

test('ApprovalEpisodeV2 exports the complete closed vocabularies', () => {
  assert.deepEqual([...PHASES], [
    'received', 'admitted', 'policy_decided', 'awaiting_evidence',
    'delivering', 'awaiting_provider', 'awaiting_user', 'terminal',
  ]);
  assert.deepEqual([...OUTCOMES], [
    'none', 'approved', 'denied', 'cancelled', 'unavailable', 'expired',
    'superseded', 'interrupted', 'provider_failed',
  ]);
  assert.deepEqual([...POLICY_DECISIONS], ['allow', 'ask', 'deny']);
  assert.deepEqual([...DELIVERY_STATES], ['not_attempted', 'not_sent', 'sent', 'acknowledged', 'unknown']);
});

test('new episodes separate lifecycle, policy, delivery, and outcome truth', () => {
  const state = opened();
  assert.equal(state.phase, 'received');
  assert.equal(state.outcome, 'none');
  assert.equal(state.policyDecision, null);
  assert.deepEqual(state.delivery, { state: 'not_attempted', attemptId: null, sentAtMs: 0, acknowledgedAtMs: 0, reasonCode: '' });
  assert.deepEqual(state.retry, { preflightAttempts: 0, nextAtMs: 0, maxAttempts: 3 });
  assert.equal(validateApprovalEpisode(state).valid, true);
  assert.equal(Object.isFrozen(state), true);
  assert.equal(Object.isFrozen(state.delivery), true);
});

test('pre-write unavailable stays retryable and never records approved', () => {
  let state = opened();
  state = step(state, 'admit');
  state = step(state, 'policy_decided', { decision: 'allow' });
  state = step(state, 'await_evidence');
  state = step(state, 'preflight_unavailable', { nextAtMs: 351, reasonCode: 'snapshot_missing' });
  assert.equal(state.phase, 'awaiting_evidence');
  assert.equal(state.outcome, 'none');
  assert.equal(state.policyDecision, 'allow');
  assert.equal(state.delivery.state, 'not_sent');
  assert.equal(state.retry.preflightAttempts, 1);
  assert.equal(state.retry.nextAtMs, 351);
});

test('provider resolution is the only path from policy allow to approved', () => {
  let state = opened();
  state = step(state, 'admit');
  state = step(state, 'policy_decided', { decision: 'allow' });
  state = step(state, 'delivery_started', { attemptId: 'attempt-1' });
  state = step(state, 'delivery_result', { deliveryState: 'sent', reasonCode: 'rpc_written' });
  assert.equal(state.phase, 'awaiting_provider');
  assert.equal(state.outcome, 'none');
  state = step(state, 'provider_resolved', { resolution: 'accepted', reasonCode: 'server_request_resolved' });
  assert.equal(state.phase, 'terminal');
  assert.equal(state.outcome, 'approved');
  assert.equal(state.delivery.state, 'acknowledged');
  assert.ok(state.terminalAtMs > 0);
});

test('sent or unknown delivery cannot return to evidence or deliver again', () => {
  for (const deliveryState of ['sent', 'unknown']) {
    let state = opened({ approvalId: `approval-${deliveryState}` });
    state = step(state, 'admit');
    state = step(state, 'policy_decided', { decision: 'allow' });
    state = step(state, 'delivery_started', { attemptId: `attempt-${deliveryState}` });
    state = step(state, 'delivery_result', { deliveryState });
    for (const type of ['await_evidence', 'delivery_started']) {
      const result = reduceApprovalEpisode(state, { type, sequence: state.sequence + 1, atMs: 900, attemptId: 'duplicate' });
      assert.equal(result.ok, false, `${deliveryState}:${type}`);
      assert.equal(result.state, state);
    }
  }
});

test('terminal outcomes are idempotent and late events cannot reopen or downgrade', () => {
  let state = opened();
  state = step(state, 'admit');
  state = step(state, 'policy_decided', { decision: 'deny' });
  state = step(state, 'provider_resolved', { resolution: 'declined' });
  assert.equal(state.outcome, 'denied');
  for (const type of ['admit', 'policy_decided', 'delivery_started', 'provider_resolved', 'interrupt']) {
    const result = reduceApprovalEpisode(state, { type, sequence: state.sequence + 1, atMs: 999, decision: 'allow', resolution: 'accepted' });
    assert.equal(result.ok, true);
    assert.equal(result.ignored, 'terminal');
    assert.equal(result.state, state);
  }
});

test('duplicate and out-of-order sequences are ignored without mutation', () => {
  const state = step(opened(), 'admit');
  for (const sequence of [state.sequence, state.sequence - 1]) {
    const result = reduceApprovalEpisode(state, { type: 'policy_decided', sequence, atMs: 500, decision: 'allow' });
    assert.equal(result.ok, true);
    assert.equal(result.ignored, 'stale_sequence');
    assert.equal(result.state, state);
  }
});

test('process supersession and interruption close nonterminal episodes once', () => {
  const expired = step(opened(), 'process_superseded', { currentProcessGeneration: 8 });
  assert.equal(expired.outcome, 'expired');
  assert.equal(expired.phase, 'terminal');

  let interrupted = step(opened({ approvalId: 'approval-2' }), 'admit');
  interrupted = step(interrupted, 'interrupt');
  assert.equal(interrupted.outcome, 'interrupted');
  assert.equal(interrupted.phase, 'terminal');
});

test('manual review can start once and timeout is unavailable rather than denial', () => {
  let state = opened();
  state = step(state, 'admit');
  state = step(state, 'policy_decided', { decision: 'ask' });
  state = step(state, 'manual_review_started', { actionSurface: 'recovery' });
  assert.equal(state.phase, 'awaiting_user');
  assert.equal(state.actionSurface, 'recovery');
  const duplicate = reduceApprovalEpisode(state, {
    type: 'manual_review_started', sequence: state.sequence + 1, atMs: 700, actionSurface: 'pending',
  });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.ignored, 'reviewer_already_started');
  state = step(state, 'reviewer_unavailable');
  assert.equal(state.phase, 'terminal');
  assert.equal(state.outcome, 'unavailable');
  assert.equal(state.policyDecision, 'ask');
});

test('explicit unavailability closes an approved review without fabricating provider acknowledgement', () => {
  let state = opened();
  state = step(state, 'admit');
  state = step(state, 'policy_decided', { decision: 'allow' });
  state = step(state, 'await_evidence');
  state = step(state, 'manual_review_started', { actionSurface: 'recovery' });
  state = step(state, 'reviewer_decided', { decision: 'allow' });
  state = step(state, 'unavailable', { reasonCode: 'evidence_still_unavailable' });
  assert.equal(state.phase, 'terminal');
  assert.equal(state.outcome, 'unavailable');
  assert.equal(state.delivery.state, 'not_sent');
});

test('validator rejects impossible approved state without provider acknowledgement', () => {
  const invalid = {
    ...opened(),
    phase: 'terminal',
    outcome: 'approved',
    policyDecision: 'allow',
    delivery: { ...opened().delivery, state: 'sent' },
    terminalAtMs: 200,
  };
  const result = validateApprovalEpisode(invalid);
  assert.equal(result.valid, false);
  assert.equal(result.reasonCode, 'approved_requires_acknowledged_delivery');
});

test('seeded event sequences never reopen terminal state', () => {
  let seed = 0x51f15e;
  const next = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 0x100000000);
  const terminalEvents = ['interrupt', 'cancel', 'expire', 'supersede'];
  for (let run = 0; run < 500; run++) {
    let state = opened({ approvalId: `property-${run}`, episodeKey: `property:${run}` });
    const terminalEvent = terminalEvents[Math.floor(next() * terminalEvents.length)];
    state = step(state, terminalEvent);
    const terminal = state;
    for (let i = 0; i < 20; i++) {
      const result = reduceApprovalEpisode(state, {
        type: ['admit', 'policy_decided', 'delivery_started', 'provider_resolved'][Math.floor(next() * 4)],
        sequence: state.sequence + 1,
        atMs: 1000 + i,
        decision: 'allow',
        resolution: 'accepted',
        attemptId: `attempt-${i}`,
      });
      assert.equal(result.ok, true);
      assert.equal(result.state, terminal);
      state = result.state;
    }
  }
});
