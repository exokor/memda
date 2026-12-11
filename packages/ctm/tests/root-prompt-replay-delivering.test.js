'use strict';
// @test-inputs: ../lib/root-prompt-flow.js ../lib/root-delivery-selection.js ../lib/root-prompt-admission.js
//
// A hub browser re-sends a prompt with the SAME clientMessageId after 20 s of silence.
// On the box the receipt is deduped, so `lib/root-prompt-flow.js` `submit()` takes the
// replay-recovery branch: it reads the parent's latest delivery receipt, classifies it,
// and (today) answers `review` for anything that is not provably `sent` or `resend`.
//
// The defect: a prompt whose latest delivery child COMPLETED successfully -- text and
// Enter written, wrapped result `ok:true` -- but whose parent row is still `observing` was
// classified UNKNOWN and flagged for human review, though the durable transcript already
// contained the prompt. The fix adds the missing `delivering` verdict plus one read-only
// lifetime-free durable-transcript check.
//
// The classifier (selection) returns `delivering` for a valid completed ok child,
//        `unknown` when any identity field is altered, and `selectRootDeliveryAttempt` is
//        unchanged on the existing fixtures.
// Replay + delivering + durable match  => row `durable_user_message_seen`, reply sent/duplicate.
// Replay + delivering + no match       => NO row write, reply carries the row's current status.
// Replay with a reserved child still writes `blocked` + REVIEW; a certified no-effect
//        child still answers `resend`.
// An absent/throwing/non-object `confirmDurablePrompt` behaves as "no match", reports
//        `replay_durable_check_failed` on a failed check, and never throws to the request.
//
// The flow tests drive the REAL flow (real admission, real classifier) against a stubbed
// scoped receipt store: no sqlite, no port, no data home, invented ids only.

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const { createRootPromptFlow } = require('../lib/root-prompt-flow');
const remoteCommandStore = require('../lib/remote-command-store');
const rootPromptIntent = require('../lib/root-prompt-intent');
const {
  selectRootDeliveryAttempt, selectRootDeliveryRecovery, RECOVERY_DELIVERING_STATE,
} = require('../lib/root-delivery-selection');
const { ROOT_DELIVERY_ACTION } = require('../lib/remote-command-purpose');

const NOW = 1_700_000_000_000;
const CREATED_AT = NOW - 1_000;
const EXPIRES_AT = CREATED_AT + 24 * 60 * 60 * 1000;
const SESSION_ID = 'b7d10000-0000-4000-8000-0000000000c1';
const INSTANCE_ID = 'replay-delivering-instance';
const NAMESPACE_HASH = 'd'.repeat(64);
const DB_PATH = '/fixture/root-prompt-replay-delivering.db';
const TEXT = 'replay this already-delivered prompt';
const PUBLIC_ID = 'replay-delivering-1';
const SOURCE = 'http';
const REVIEW_MESSAGE =
  'CTM could not safely confirm this desktop delivery. Review the submission before resending.';
const RESEND_MESSAGE = 'Your prompt is saved and was not sent. Choose Resend to try again.';
const DURABLE_MESSAGE = 'The agent transcript contains this prompt.';

const TEXT_HASH = crypto.createHash('sha256').update(TEXT, 'utf8').digest('hex');
const TEXT_BYTES = Buffer.byteLength(TEXT, 'utf8');
const INTENT_HASH = rootPromptIntent.captureRootPromptIntent(
  { sessionId: SESSION_ID, text: TEXT, source: SOURCE }, { maxPromptBytes: 4096 },
).body.intent_hash;
const PARENT_RECEIPT_ID = remoteCommandStore.remoteCommandReceiptId(NAMESPACE_HASH, PUBLIC_ID);

function parentRow(overrides = {}) {
  return {
    receiptId: PARENT_RECEIPT_ID, namespaceHash: NAMESPACE_HASH, commandId: PUBLIC_ID,
    instanceId: INSTANCE_ID, sessionId: SESSION_ID, intentHash: INTENT_HASH,
    textHash: TEXT_HASH, textBytes: TEXT_BYTES, source: SOURCE,
    createdAt: CREATED_AT, expiresAt: EXPIRES_AT, attempts: 0, status: 'observing',
    ...overrides,
  };
}

// A completed child receipt whose identity is exactly what the reader would recompute.
function childReceipt({ sequence = 1, result, overrides = {} } = {}) {
  const commandId = `${PARENT_RECEIPT_ID}:delivery:${String(sequence).padStart(16, '0')}`;
  return {
    namespaceHash: NAMESPACE_HASH, instanceId: INSTANCE_ID, action: ROOT_DELIVERY_ACTION,
    sessionId: SESSION_ID, claimNonce: `claim-${sequence}`, state: 'completed', sequence,
    commandId,
    receiptId: remoteCommandStore.remoteCommandReceiptId(NAMESPACE_HASH, commandId),
    payloadHash: remoteCommandStore.remoteCommandPayloadHash({
      parent_receipt_id: PARENT_RECEIPT_ID, intent_hash: INTENT_HASH,
      text_hash: TEXT_HASH, session_id: SESSION_ID, delivery_sequence: sequence,
    }),
    result,
    ...overrides,
  };
}

// The wrapped result of a successful delivery drive: text + Enter written.
const DELIVERED_RESULT = Object.freeze({
  ok: true, type: ROOT_DELIVERY_ACTION, result: Object.freeze({ ok: true }),
});

// The wrapped result of a certified preflight no-effect drive (nothing written).
function noEffectResult(blocker = 'provider_not_ready') {
  return {
    ok: false, type: ROOT_DELIVERY_ACTION,
    result: {
      ok: false, error: blocker, retryable: true,
      delivery_evidence: {
        version: 1, kind: 'preflight_no_effect', parent_receipt_id: PARENT_RECEIPT_ID,
        intent_hash: INTENT_HASH, text_hash: TEXT_HASH, session_id: SESSION_ID,
        delivery_sequence: 1, blocker,
      },
    },
  };
}

function snapshot({ latest, parentStatus = 'observing' } = {}) {
  return Object.freeze({
    ok: true, parent: Object.freeze(parentRow({ status: parentStatus })),
    latest: latest === undefined ? childReceipt({ result: DELIVERED_RESULT }) : latest,
  });
}

// ---------------------------------------------------------------------------------------------
// The classifier alone.
// ---------------------------------------------------------------------------------------------
test('a valid completed ok child classifies as delivering', () => {
  const verdict = selectRootDeliveryRecovery(snapshot());
  assert.equal(verdict.deliveryState, 'delivering');
  assert.equal(verdict.recoveryAction, 'none');
  assert.equal(RECOVERY_DELIVERING_STATE, 'delivering');
  // Frozen singleton: a caller can never mutate a verdict.
  assert.throws(() => { verdict.deliveryState = 'sent'; }, TypeError);
  assert.equal(selectRootDeliveryRecovery(snapshot()).deliveryState, 'delivering');
});

test('a delivered parent status still classifies as sent, never delivering', () => {
  const verdict = selectRootDeliveryRecovery(snapshot({ parentStatus: 'durable_user_message_seen' }));
  assert.equal(verdict.deliveryState, 'sent');
});

test('altering any identity field of the completed child classifies as unknown', () => {
  const mutations = {
    namespaceHash: 'e'.repeat(64),
    instanceId: 'other-instance',
    action: 'web.submit_prompt',
    sessionId: 'b7d10000-0000-4000-8000-0000000000ff',
    claimNonce: '',
    state: 'reserved',
    sequence: 2,
    commandId: `${PARENT_RECEIPT_ID}:delivery:0000000000000002`,
    receiptId: 'f'.repeat(64),
    payloadHash: 'a'.repeat(64),
  };
  for (const [field, value] of Object.entries(mutations)) {
    const latest = childReceipt({ result: DELIVERED_RESULT, overrides: { [field]: value } });
    const verdict = selectRootDeliveryRecovery({ ok: true, parent: parentRow(), latest });
    assert.equal(verdict.deliveryState, 'unknown', `mutating ${field} must fall back to review`);
    assert.equal(verdict.recoveryAction, 'review', `mutating ${field} must fall back to review`);
  }
});

test('a malformed or failed child never classifies as delivering', () => {
  // absent latest
  assert.equal(selectRootDeliveryRecovery({ ok: true, parent: parentRow() }).deliveryState, 'unknown');
  // latest explicitly null (proven no-child) -> resend, unchanged
  assert.equal(selectRootDeliveryRecovery({ ok: true, parent: parentRow(), latest: null }).deliveryState, 'not_started');
  // completed but wrapped ok:false (certified no-effect) -> resend, unchanged
  assert.equal(selectRootDeliveryRecovery(snapshot({ latest: childReceipt({ result: noEffectResult() }) })).deliveryState,
    'not_started');
  // completed ok:true but inner result not ok -> still unknown
  const partial = childReceipt({ result: { ok: true, type: ROOT_DELIVERY_ACTION, result: { ok: false } } });
  assert.equal(selectRootDeliveryRecovery(snapshot({ latest: partial })).deliveryState, 'unknown');
});

test('selectRootDeliveryAttempt is unchanged by the delivering verdict', () => {
  // A successful child never authorises a second delivery: selection still refuses it.
  const delivered = snapshot();
  const refused = selectRootDeliveryAttempt(delivered, { automatic: false, nowMs: NOW });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'remote_command_unresolved');

  // A certified no-effect child still selects the next sequence.
  const noEffect = snapshot({ latest: childReceipt({ result: noEffectResult() }) });
  const selected = selectRootDeliveryAttempt(noEffect, { automatic: false, nowMs: NOW });
  assert.equal(selected.ok, true);
  assert.equal(selected.sequence, 2);

  // A proven no-child snapshot still selects sequence 1.
  const empty = selectRootDeliveryAttempt({ ok: true, parent: parentRow(), latest: null },
    { automatic: false, nowMs: NOW });
  assert.equal(empty.ok, true);
  assert.equal(empty.sequence, 1);

  // A reserved child of unknown effect is still refused.
  const reserved = childReceipt({ result: DELIVERED_RESULT, overrides: { state: 'reserved' } });
  const reservedRead = selectRootDeliveryAttempt({ ok: true, parent: parentRow(), latest: reserved },
    { automatic: false, nowMs: NOW });
  assert.equal(reservedRead.ok, false);
  assert.equal(reservedRead.code, 'remote_command_unresolved');
});

// ---------------------------------------------------------------------------------------------
// The replay branch, driven through the real flow + real classifier against a stub store.
// ---------------------------------------------------------------------------------------------
async function runReplay({
  latest, parentStatus = 'observing', confirmDurablePrompt, includeDep = true,
} = {}) {
  const statuses = [];
  const diagnostics = [];
  const frames = [];
  let durableCalls = 0;
  const databaseHandle = { prepare: () => ({}) };
  const session = { id: SESSION_ID, type: 'claude' };
  const runReadPoolOp = async (op) => {
    if (op === 'getLatestRootJobDeliveryReceipt') {
      return snapshot({ latest, parentStatus });
    }
    throw new Error(`unexpected Root read operation: ${op}`);
  };
  // The coordinator returns the DEDUPED cached acceptance without dispatching: this is the
  // exact shape a same-id replay takes, so `getCommittedRootAdmission` yields no handle and
  // `submit` falls into the replay-recovery branch.
  const scope = {
    databaseHandle, dbPath: DB_PATH, instanceId: INSTANCE_ID,
    isCurrent: () => true,
    parent: { execute: async () => ({ ok: true, status: 'accepted', submission_id: PUBLIC_ID }) },
    deliveryFor: () => null,
  };
  const deps = {
    commandRuntime: {
      captureRootPromptCoordinator: () => scope,
      freshRootPromptContext: async () => ({
        ok: true,
        namespace: { instanceId: INSTANCE_ID, namespaceHash: NAMESPACE_HASH },
        actualInstanceId: INSTANCE_ID,
      }),
    },
    getDb: () => databaseHandle,
    getInstanceId: () => INSTANCE_ID,
    runReadPoolOp,
    captureTerminalTarget: () => ({ session, isCurrent: () => true }),
    createSubmissionRecord: async () => ({}),
    runtimeInputBase: (_sessionId, _session, input) => input,
    recordRuntimeAccepted: async () => ({ accepted: true }),
    preflight: () => null,
    buildWritePayload: (_session, text) => text,
    deliverTerminal: async () => ({ ok: true }),
    storeStatus: async (sessionId, receiptId, status, details) => {
      statuses.push({ sessionId, receiptId, status, details });
    },
    markUnresolved: async () => {},
    sendWsJson: (_ws, frame) => { frames.push(frame); },
    reportDiagnostic: (event) => { diagnostics.push(event); },
    maxPromptBytes: 4096,
    now: () => NOW,
  };
  if (includeDep) {
    deps.confirmDurablePrompt = async (sessionId, text, options) => {
      durableCalls += 1;
      return confirmDurablePrompt(sessionId, text, options);
    };
  }
  const flow = createRootPromptFlow(deps);
  const ws = { readyState: 1, auth: { accountId: 'local', deviceId: 'device-1', authenticated: true } };
  const result = await flow.submitWs(ws, SESSION_ID, TEXT, { clientMessageId: PUBLIC_ID, source: SOURCE });
  return { result, statuses, diagnostics, frames, durableCalls };
}

test('replay + delivering + durable match writes durable_user_message_seen and answers sent', async () => {
  const seen = [];
  const { result, statuses, diagnostics, frames, durableCalls } = await runReplay({
    confirmDurablePrompt: (sessionId, text, options) => {
      seen.push({ sessionId, text, options });
      return { matched: true, evidenceSource: 'transcript-tail' };
    },
  });

  assert.equal(durableCalls, 1, 'the durable check runs exactly once per replay');
  assert.equal(seen[0].sessionId, SESSION_ID);
  assert.equal(seen[0].text, TEXT);
  assert.equal(seen[0].options.minTimestampMs, CREATED_AT, 'the check is bounded to the parent row age');

  assert.deepEqual(statuses.map((entry) => entry.status), ['durable_user_message_seen']);
  const stored = statuses[0];
  assert.equal(stored.receiptId, PARENT_RECEIPT_ID);
  assert.equal(stored.details.reason, 'replay_durable_match');
  assert.equal(stored.details.retryable, false);
  assert.equal(stored.details.recoveryAction, 'none');
  assert.equal(stored.details.message, DURABLE_MESSAGE);
  assert.equal(stored.details.source, SOURCE);
  assert.equal(stored.details.evidenceSource, 'transcript-tail');

  assert.equal(result.ok, true);
  assert.equal(result.status, 'sent', 'durable_user_message_seen maps to the sent frame');
  assert.equal(result.duplicate, true);
  assert.equal(result.sessionId, SESSION_ID);

  assert.equal(frames.length, 1);
  assert.equal(frames[0].type, 'submit-prompt-status');
  assert.equal(frames[0].status, 'sent');
  assert.equal(frames[0].clientMessageId, PUBLIC_ID);

  assert.ok(!statuses.some((entry) => entry.status === 'blocked'), 'no blocked write on a delivered replay');
  assert.ok(!diagnostics.some((event) => event.code === 'replay_durable_check_failed'));
});

test('replay + delivering + no durable match writes nothing and answers the current status', async () => {
  const { result, statuses, diagnostics, frames, durableCalls } = await runReplay({
    confirmDurablePrompt: () => ({ matched: false }),
  });

  assert.equal(durableCalls, 1);
  assert.deepEqual(statuses, [], 'a miss must write no row');
  assert.equal(result.ok, true);
  assert.equal(result.status, 'accepted', 'observing maps to a non-terminal accepted frame');
  assert.equal(result.duplicate, true);
  assert.equal(result.recoveryAction, 'none');
  assert.equal(frames.length, 1);
  assert.equal(frames[0].status, 'accepted');
  assert.equal(frames[0].recoveryAction, 'none');
  assert.ok(!diagnostics.some((event) => event.code === 'replay_durable_check_failed'));
});

test('a miss answers the row\'s own non-terminal status when it is not observing', async () => {
  const { result, statuses } = await runReplay({
    parentStatus: 'typed_to_pty', confirmDurablePrompt: () => ({ matched: false }),
  });
  assert.deepEqual(statuses, []);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'accepted');
});

test('replay with a reserved child of unknown effect still writes blocked + review', async () => {
  const reserved = childReceipt({ result: DELIVERED_RESULT, overrides: { state: 'reserved' } });
  const { result, statuses, durableCalls } = await runReplay({ latest: reserved });

  assert.equal(durableCalls, 0, 'the durable check is never reached for a non-delivering verdict');
  assert.deepEqual(statuses.map((entry) => entry.status), ['blocked']);
  assert.equal(statuses[0].details.recoveryAction, 'review');
  assert.equal(statuses[0].details.message, REVIEW_MESSAGE);
  assert.equal(statuses[0].details.reason, 'root_job_unresolved');
  assert.equal(result.ok, false);
  assert.equal(result.status, 'blocked');
  assert.equal(result.code, 'root_job_unresolved');
  assert.equal(result.httpStatus, 409);
});

test('replay with a certified no-effect child still answers resend', async () => {
  const { result, statuses, durableCalls } = await runReplay({
    latest: childReceipt({ result: noEffectResult() }),
  });

  assert.equal(durableCalls, 0);
  assert.deepEqual(statuses.map((entry) => entry.status), ['needs_attention']);
  assert.equal(statuses[0].details.recoveryAction, 'resend');
  assert.equal(statuses[0].details.reason, 'provider_not_ready', 'the certified blocker is preserved');
  assert.equal(statuses[0].details.message, RESEND_MESSAGE);
  assert.equal(result.ok, false);
});

test('an absent confirmDurablePrompt behaves as no match and never throws', async () => {
  const { result, statuses, diagnostics } = await runReplay({ includeDep: false });
  assert.deepEqual(statuses, []);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'accepted');
  assert.ok(!diagnostics.some((event) => event.code === 'replay_durable_check_failed'));
});

test('a throwing confirmDurablePrompt behaves as no match and reports the failure', async () => {
  const { result, statuses, diagnostics } = await runReplay({
    confirmDurablePrompt: () => { throw new Error('transcript read boom'); },
  });
  assert.deepEqual(statuses, [], 'a failed check must never write a row');
  assert.equal(result.ok, true, 'the request is answered, never rejected by the check');
  assert.equal(result.status, 'accepted');
  assert.ok(
    diagnostics.some((event) => event.phase === 'replay_recovery' && event.code === 'replay_durable_check_failed'),
    'the failed durable check is reported',
  );
  assert.doesNotMatch(JSON.stringify(diagnostics), /boom/, 'the raw error never reaches the diagnostic');
});

test('a non-object confirmDurablePrompt result behaves as no match', async () => {
  const { result, statuses, diagnostics } = await runReplay({ confirmDurablePrompt: () => null });
  assert.deepEqual(statuses, []);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'accepted');
  assert.ok(diagnostics.some((event) => event.code === 'replay_durable_check_failed'));
});
