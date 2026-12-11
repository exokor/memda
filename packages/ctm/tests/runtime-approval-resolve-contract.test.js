'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  APPROVAL_RESOLVE_STATES,
  approvalResolveResultIsTerminal,
  decisionForRuntimeApprovalStatus,
  publicApprovalResolveBody,
  stateForRuntimeApprovalStatus,
  statusForApprovalResolveResult,
} = require('../lib/runtime-approval-resolve-contract');
const {
  createDeliveryBlockedApprover,
  createHumanApprovalResolver,
} = require('../lib/human-approval-resolver');

test('resolve states are a closed public vocabulary', () => {
  assert.deepEqual(APPROVAL_RESOLVE_STATES, [
    'resolved', 'already_resolved', 'unverified', 'expired',
    'cancelled', 'superseded', 'unknown', 'invalid',
  ]);
});

test('durable statuses map to public state and prior semantic decision', () => {
  assert.equal(stateForRuntimeApprovalStatus('approved'), 'already_resolved');
  assert.equal(stateForRuntimeApprovalStatus('denied'), 'already_resolved');
  assert.equal(stateForRuntimeApprovalStatus('expired'), 'expired');
  assert.equal(stateForRuntimeApprovalStatus('cancelled'), 'cancelled');
  assert.equal(stateForRuntimeApprovalStatus('superseded'), 'superseded');
  assert.equal(stateForRuntimeApprovalStatus('surprise'), 'unknown');
  assert.equal(decisionForRuntimeApprovalStatus('approved'), 'allow');
  assert.equal(decisionForRuntimeApprovalStatus('denied'), 'deny');
  assert.equal(decisionForRuntimeApprovalStatus('expired'), '');
});

test('HTTP status selection distinguishes invalid, gone, conflict, and unknown', () => {
  assert.equal(statusForApprovalResolveResult({ ok: true, state: 'resolved' }), 200);
  assert.equal(statusForApprovalResolveResult({ ok: true, state: 'already_resolved' }), 200);
  assert.equal(statusForApprovalResolveResult({ ok: false, state: 'invalid' }), 400);
  assert.equal(statusForApprovalResolveResult({ ok: false, state: 'unknown' }), 404);
  assert.equal(statusForApprovalResolveResult({ ok: false, state: 'expired' }), 410);
  assert.equal(statusForApprovalResolveResult({ ok: false, state: 'cancelled' }), 410);
  assert.equal(statusForApprovalResolveResult({ ok: false, state: 'superseded' }), 409);
  assert.equal(statusForApprovalResolveResult({ ok: false, state: 'unverified' }), 409);
});

test('only terminal outcomes may clear a server attention projection', () => {
  for (const state of ['resolved', 'already_resolved', 'expired', 'cancelled', 'superseded', 'unknown']) {
    assert.equal(approvalResolveResultIsTerminal({ state }), true, state);
  }
  assert.equal(approvalResolveResultIsTerminal({ state: 'unverified' }), false);
  assert.equal(approvalResolveResultIsTerminal({ state: 'invalid' }), false);
});

test('public body exposes only the typed contract and never provider execution internals', () => {
  const body = publicApprovalResolveBody({
    ok: true,
    state: 'resolved',
    decision: 'allow',
    execution: { cleanText: 'secret terminal content' },
    durable: true,
    viaHook: true,
  }, 'approval-1', 17);
  assert.deepEqual(body, {
    ok: true,
    state: 'resolved',
    decision: 'allow',
    approval_id: 'approval-1',
    approval_seq: 17,
  });

  assert.deepEqual(publicApprovalResolveBody({
    ok: false, state: 'expired', error: 'approval_gone',
  }, 'approval-2', 3), {
    ok: false,
    state: 'expired',
    approval_id: 'approval-2',
    approval_seq: 3,
    error: 'approval_gone',
  });

  assert.deepEqual(publicApprovalResolveBody({
    ok: false,
    state: 'unverified',
    error: 'provider_internal_status_with_terminal_text',
    execution: { cleanText: 'must not leave the server' },
  }, 'approval-3', 4), {
    ok: false,
    state: 'unverified',
    approval_id: 'approval-3',
    approval_seq: 4,
    error: 'approval_unverified',
  });
});

test('HTTP and websocket resolve sites share the exact public contract mapper', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const websocket = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ws', 'terminal-attach.js'), 'utf8');
  assert.match(server, /statusForApprovalResolveResult\(result\)/);
  assert.match(server, /publicApprovalResolveBody\(result, approvalId, attention\.seq\)/);
  assert.match(websocket, /publicApprovalResolveBody\(result, approvalId, attention\.seq\)/);
  assert.doesNotMatch(server, /result\.ok \? 200 : 409, \{ \.\.\.result, approval_id/);
  const mobileStart = server.indexOf('async function _respondToRemoteApproval(');
  const mobileEnd = server.indexOf('\n// Spacing between navigation keystrokes', mobileStart + 1);
  assert.notEqual(mobileStart, -1);
  assert.notEqual(mobileEnd, -1);
  // The remote (phone) path maps through the human-approval resolver, which owns
  // the same public contract mapper call.
  assert.match(server.slice(mobileStart, mobileEnd), /_humanApprovalResolver\.resolveHumanApproval\(/);
  const resolver = fs.readFileSync(path.join(__dirname, '..', 'lib', 'human-approval-resolver.js'), 'utf8');
  assert.match(resolver, /publicApprovalResolveBody\(result, approvalId, seq\)/);
});

// ---- human approval resolver: phone approval.respond routing ----

const SID = 'session-1';
const SHADOW_ID = 'shadow:1791669946060:358:' + 'a'.repeat(32);

function harness(state, overrides = {}) {
  const calls = { executeRuntime: [], resolveDecisionRow: [], approveDeliveryBlocked: [], clearAttention: [] };
  let seq = 10;
  const deps = {
    attentionFrame: () => ({ seq, state }),
    executeRuntime: async (input) => { calls.executeRuntime.push(input); return { ok: true, state: 'resolved', decision: input.decision }; },
    resolveDecisionRow: async (input) => { calls.resolveDecisionRow.push(input); return { ok: true }; },
    approveDeliveryBlocked: async (sid, id) => { calls.approveDeliveryBlocked.push([sid, id]); return { ok: true, status: 'sent' }; },
    clearAttention: (sid, id, reason) => { calls.clearAttention.push([sid, id, reason]); seq += 1; return { seq }; },
    ...overrides,
  };
  return { resolver: createHumanApprovalResolver(deps), calls };
}

const reviewState = (extra = {}) => ({
  kind: 'pending_review', state: 'waiting', requestId: SHADOW_ID, decisionRowId: 67161, ...extra,
});

test('pending_review resolves through the desktop decision-row function', async () => {
  const { resolver, calls } = harness(reviewState());
  const out = await resolver.resolveHumanApproval({ sessionId: SID, approvalId: SHADOW_ID, decision: 'allow' });
  assert.deepEqual(calls.resolveDecisionRow, [{ id: 67161, decision: 'approved', sessionId: SID }]);
  assert.equal(out.ok, true);
  assert.equal(out.state, 'resolved');
  assert.equal(out.decision, 'allow');
  assert.equal(out.delivered, true);
  assert.equal(out.lane, 'pending_review');
  assert.equal(out.approval_id, SHADOW_ID);
  assert.equal(calls.clearAttention.length, 1);
  assert.equal(calls.clearAttention[0][2], 'mobile-resolve:resolved');
  assert.equal(out.approval_seq, 11, 'seq is the post-clear sequence');
  assert.equal(calls.executeRuntime.length, 0);
});

test('pending_review deny maps to denied; expired / notFound / other outcomes map to states', async () => {
  const cases = [
    [{ ok: false, expired: true, reasonCode: 'approval_prompt_expired' }, 'expired', true],
    [{ ok: false, expired: true }, 'expired', true],
    [{ ok: false, expired: true, reasonCode: 'transition_unverified' }, 'unverified', false],
    [{ ok: false, expired: true, reasonCode: 'revalidation_failed' }, 'unverified', false],
    [{ ok: false, notFound: true }, 'already_resolved', true],
    [{ ok: false }, 'unverified', false],
    [{ ok: false, invalidDecision: true }, 'unverified', false],
  ];
  for (const [outcome, state, cleared] of cases) {
    const { resolver, calls } = harness(reviewState(), { resolveDecisionRow: async (i) => { calls.resolveDecisionRow.push(i); return outcome; } });
    const out = await resolver.resolveHumanApproval({ sessionId: SID, approvalId: SHADOW_ID, decision: 'deny' });
    assert.equal(calls.resolveDecisionRow[0].decision, 'denied');
    assert.equal(out.ok, false);
    assert.equal(out.state, state);
    assert.equal(out.lane, 'pending_review');
    assert.equal(calls.clearAttention.length, cleared ? 1 : 0, `${state} terminal-ness`);
    assert.equal('delivered' in out, false);
  }
});

test('delivery_blocked allow calls the approver; deny is refused with no downstream call', async () => {
  const state = { kind: 'delivery_blocked', state: 'waiting', requestId: 'blocked-1', actionable: true };
  const allow = harness(state);
  const ok = await allow.resolver.resolveHumanApproval({ sessionId: SID, approvalId: 'blocked-1', decision: 'allow' });
  assert.deepEqual(allow.calls.approveDeliveryBlocked, [[SID, 'blocked-1']]);
  assert.equal(ok.ok, true);
  assert.equal(ok.state, 'resolved');
  assert.equal(ok.decision, 'allow');
  assert.equal(ok.lane, 'delivery_blocked');
  assert.equal(allow.calls.clearAttention[0][2], 'mobile-resolve:resolved');

  const deny = harness(state);
  const refused = await deny.resolver.resolveHumanApproval({ sessionId: SID, approvalId: 'blocked-1', decision: 'deny' });
  assert.equal(refused.ok, false);
  assert.equal(refused.state, 'invalid');
  assert.equal(refused.error, 'invalid_approval_request');
  assert.equal(refused.lane, 'refused');
  assert.equal(deny.calls.approveDeliveryBlocked.length, 0);
  assert.equal(deny.calls.executeRuntime.length, 0);
  assert.equal(deny.calls.resolveDecisionRow.length, 0);
  assert.equal(deny.calls.clearAttention.length, 0, 'invalid is not terminal');
});

test('pending_review execution that ran but could not verify is unverified (approval_unverified), not expired', async () => {
  for (const [reasonCode, state, error] of [
    ['transition_unverified', 'unverified', 'approval_unverified'],
    ['approval_prompt_expired', 'expired', 'approval_gone'],
    [undefined, 'expired', 'approval_gone'],
  ]) {
    const { resolver, calls } = harness(reviewState(), { resolveDecisionRow: async () => ({ ok: false, expired: true, ...(reasonCode ? { reasonCode } : {}) }) });
    const out = await resolver.resolveHumanApproval({ sessionId: SID, approvalId: SHADOW_ID, decision: 'allow' });
    assert.equal(out.ok, false);
    assert.equal(out.state, state, String(reasonCode));
    assert.equal(out.error, error, String(reasonCode));
    assert.equal(calls.clearAttention.length, state === 'expired' ? 1 : 0);
  }
});

test('delivery_blocked approver errors: prompt_not_visible / approval_not_pending -> superseded, others -> unverified', async () => {
  const state = { kind: 'delivery_blocked', state: 'waiting', requestId: 'blocked-1', actionable: true };
  for (const [error, expected, cleared] of [
    ['prompt_not_visible', 'superseded', 1], ['approval_not_pending', 'superseded', 1],
    ['session_not_found', 'unverified', 0], ['not_sent', 'unverified', 0],
  ]) {
    const { resolver, calls } = harness(state, { approveDeliveryBlocked: async () => ({ ok: false, error }) });
    const out = await resolver.resolveHumanApproval({ sessionId: SID, approvalId: 'blocked-1', decision: 'allow' });
    assert.equal(out.state, expected, error);
    assert.equal(out.ok, false);
    assert.equal(calls.clearAttention.length, cleared, error);
  }
});

test('hook_park and recovered go to the executor with exactly {sessionId, approvalId, decision, source}', async () => {
  for (const state of [
    { kind: 'hook_park', state: 'waiting', requestId: 'hook:abc' },
    { kind: 'recovered', state: 'verified', requestId: 'rec-1', actionable: true },
  ]) {
    for (const decision of ['allow', 'deny']) {
      const { resolver, calls } = harness(state);
      const out = await resolver.resolveHumanApproval({ sessionId: SID, approvalId: state.requestId, decision });
      assert.deepEqual(calls.executeRuntime, [{ sessionId: SID, approvalId: state.requestId, decision, source: 'mobile' }]);
      assert.equal(out.ok, true);
      assert.equal(out.lane, state.kind);
      assert.equal(calls.resolveDecisionRow.length, 0);
      assert.equal(calls.approveDeliveryBlocked.length, 0);
    }
  }
});

test('executor viaHook is carried through; a non-actionable recovered frame is refused', async () => {
  const hook = harness({ kind: 'hook_park', state: 'waiting', requestId: 'hook:abc' }, {
    executeRuntime: async () => ({ ok: true, state: 'resolved', decision: 'allow', viaHook: true }),
  });
  assert.equal((await hook.resolver.resolveHumanApproval({ sessionId: SID, approvalId: 'hook:abc', decision: 'allow' })).viaHook, true);

  const rec = harness({ kind: 'recovered', state: 'waiting', requestId: 'rec-1', actionable: false });
  const out = await rec.resolver.resolveHumanApproval({ sessionId: SID, approvalId: 'rec-1', decision: 'allow' });
  assert.equal(out.state, 'invalid');
  assert.equal(rec.calls.executeRuntime.length, 0);
});

test('a non-current approvalId goes to the executor; approval_id_not_actionable becomes superseded', async () => {
  const current = harness(reviewState(), {
    executeRuntime: async () => ({ ok: false, state: 'unverified', error: 'approval_id_not_actionable' }),
  });
  const out = await current.resolver.resolveHumanApproval({ sessionId: SID, approvalId: 'hook:old', decision: 'allow' });
  assert.equal(out.ok, false);
  assert.equal(out.state, 'superseded');
  assert.equal(out.error, 'approval_superseded');
  assert.equal(out.lane, 'non_current');
  assert.equal(current.calls.resolveDecisionRow.length, 0, 'the current review row is never touched for another id');

  const passthrough = harness(null);
  const ok = await passthrough.resolver.resolveHumanApproval({ sessionId: SID, approvalId: 'hook:old', decision: 'deny' });
  assert.deepEqual(passthrough.calls.executeRuntime, [{ sessionId: SID, approvalId: 'hook:old', decision: 'deny', source: 'mobile' }]);
  assert.equal(ok.ok, true);
  assert.equal(ok.lane, 'non_current');
});

test('pending_review without decisionRowId is invalid with no downstream call', async () => {
  for (const decisionRowId of [undefined, null, 0]) {
    const { resolver, calls } = harness(reviewState({ decisionRowId }));
    const out = await resolver.resolveHumanApproval({ sessionId: SID, approvalId: SHADOW_ID, decision: 'allow' });
    assert.equal(out.state, 'invalid');
    assert.equal(out.error, 'invalid_approval_request');
    assert.equal(out.lane, 'refused');
    assert.equal(calls.executeRuntime.length + calls.resolveDecisionRow.length + calls.approveDeliveryBlocked.length, 0);
  }
});

test('terminal attention states and empty requestId are refused for the current id', async () => {
  const { resolver, calls } = harness({ kind: 'hook_park', state: 'resolved', requestId: 'hook:abc' });
  const out = await resolver.resolveHumanApproval({ sessionId: SID, approvalId: 'hook:abc', decision: 'allow' });
  assert.equal(out.state, 'invalid');
  assert.equal(calls.executeRuntime.length, 0);
});

test('a second call for the same id while the first is pending shares the first call', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { resolver, calls } = harness(reviewState(), {
    resolveDecisionRow: async (input) => { calls.resolveDecisionRow.push(input); await gate; return { ok: true }; },
  });
  const first = resolver.resolveHumanApproval({ sessionId: SID, approvalId: SHADOW_ID, decision: 'allow' });
  const second = resolver.resolveHumanApproval({ sessionId: SID, approvalId: SHADOW_ID, decision: 'allow' });
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls.resolveDecisionRow.length, 1, 'one downstream call');
  assert.equal(calls.clearAttention.length, 1);
  assert.deepEqual(a, b);
  assert.equal(first, second, 'the same promise');

  // Entry is deleted in finally: a later call runs again.
  await resolver.resolveHumanApproval({ sessionId: SID, approvalId: SHADOW_ID, decision: 'allow' });
  assert.equal(calls.resolveDecisionRow.length, 2);
});

test('in-flight entry is released when the downstream call throws; different ids do not coalesce', async () => {
  let fail = true;
  const { resolver, calls } = harness(reviewState(), {
    resolveDecisionRow: async (input) => { calls.resolveDecisionRow.push(input); if (fail) throw new Error('boom'); return { ok: true }; },
  });
  await assert.rejects(resolver.resolveHumanApproval({ sessionId: SID, approvalId: SHADOW_ID, decision: 'allow' }), /boom/);
  fail = false;
  const out = await resolver.resolveHumanApproval({ sessionId: SID, approvalId: SHADOW_ID, decision: 'allow' });
  assert.equal(out.ok, true);

  const other = harness(null);
  await Promise.all([
    other.resolver.resolveHumanApproval({ sessionId: SID, approvalId: 'hook:a', decision: 'allow' }),
    other.resolver.resolveHumanApproval({ sessionId: SID, approvalId: 'hook:b', decision: 'allow' }),
  ]);
  assert.equal(other.calls.executeRuntime.length, 2);
});

test('the resolver object is frozen', () => {
  const { resolver } = harness(null);
  assert.equal(Object.isFrozen(resolver), true);
});

// ---- createDeliveryBlockedApprover: one test per exit ----

function approverHarness({ state, session = { id: SID }, snapshot = { state: 'present', text: 'Allow? (y/n)' }, result = { sent: true, status: 'sent' } } = {}) {
  const calls = { interaction: [], cleared: [] };
  const approver = createDeliveryBlockedApprover({
    attentionFrame: () => ({ seq: 5, state }),
    getSession: () => session,
    requestSnapshot: async () => snapshot,
    providerIdForSession: () => 'claude',
    executeProviderInteraction: async (input) => { calls.interaction.push(input); return result; },
    clearDeliveryBlocked: (sid, reason) => { calls.cleared.push([sid, reason]); return { seq: 6 }; },
  });
  return { approver, calls };
}

const blocked = { kind: 'delivery_blocked', state: 'waiting', requestId: 'blocked-1', groupKey: 'gk-1', actionable: true };

test('approver exit 1: attention is not this delivery_blocked request -> approval_not_pending', async () => {
  for (const state of [null, { ...blocked, requestId: 'other' }, { ...blocked, kind: 'pending_review' }]) {
    const { approver, calls } = approverHarness({ state });
    assert.deepEqual(await approver.approveDeliveryBlockedNow(SID, 'blocked-1'), { ok: false, error: 'approval_not_pending', seq: 5 });
    assert.equal(calls.interaction.length, 0);
  }
});

test('approver exit 2: no session -> session_not_found', async () => {
  const { approver } = approverHarness({ state: blocked, session: null });
  assert.deepEqual(await approver.approveDeliveryBlockedNow(SID, 'blocked-1'), { ok: false, error: 'session_not_found' });
});

test('approver exit 3: no present snapshot text -> prompt_not_visible', async () => {
  for (const snapshot of [null, { state: 'absent', text: 'x' }, { state: 'present', text: '' }]) {
    const { approver, calls } = approverHarness({ state: blocked, snapshot });
    assert.deepEqual(await approver.approveDeliveryBlockedNow(SID, 'blocked-1'), { ok: false, error: 'prompt_not_visible' });
    assert.equal(calls.interaction.length, 0);
  }
});

test('approver exit 4: sent -> ok, clears with approved-by-human, human_pending lane with the group key', async () => {
  const { approver, calls } = approverHarness({ state: blocked });
  assert.deepEqual(await approver.approveDeliveryBlockedNow(SID, 'blocked-1'), { ok: true, status: 'sent', seq: 6 });
  assert.deepEqual(calls.cleared, [[SID, 'approved-by-human']]);
  assert.deepEqual(calls.interaction, [{
    sessionId: SID, session: { id: SID }, cleanText: 'Allow? (y/n)', providerId: 'claude',
    source: 'human_pending', expectedPromptId: 'gk-1',
  }]);
});

test('approver exit 5: not sent -> reasonCode, then status, then not_sent', async () => {
  for (const [result, error] of [
    [{ sent: false, reasonCode: 'prompt_changed', status: 'refused' }, 'prompt_changed'],
    [{ sent: false, status: 'refused' }, 'refused'],
    [{ sent: false }, 'not_sent'],
  ]) {
    const { approver, calls } = approverHarness({ state: blocked, result });
    assert.deepEqual(await approver.approveDeliveryBlockedNow(SID, 'blocked-1'), { ok: false, error, status: result.status });
    assert.equal(calls.cleared.length, 0);
  }
});
