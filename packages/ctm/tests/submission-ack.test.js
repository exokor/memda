'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  CLIENT_SUBMISSION_INACTIVITY_MS,
  REMOTE_SUBMISSION_OBSERVE_DELAYS_MS,
  classifyDuplicateSubmission,
  createInFlightSubmissionRegistry,
  queuedMemdaRuntimeInputId,
  markerEvidence,
  redactSubmissionPreview,
  memdaSubmissionStatusFrame,
} = require('../lib/submission-ack');
// Property access (not destructuring) for the helper the in-flight protocol
// still needs: a missing export must surface as an explicit `typeof` assertion
// failure rather than as a call into `undefined`.
const submissionAck = require('../lib/submission-ack');

test('memda submission frames echo the canonical client message id', () => {
  assert.deepEqual(memdaSubmissionStatusFrame('session-1', 'client-1', 'sent', {
    reason: 'durable_user_message_appended',
    message: 'Sent',
    signal: 'durable_row',
  }), {
    type: 'submit-prompt-status',
    id: 'session-1',
    clientMessageId: 'client-1',
    status: 'sent',
    reason: 'durable_user_message_appended',
    message: 'Sent',
    signal: 'durable_row',
    retryable: false,
    queued: false,
    lane: 'memda',
  });
});

test('every queue dispatch uses the original Memda envelope identity', () => {
  assert.equal(queuedMemdaRuntimeInputId({
    id: 'client-1',
    metadata: { origin: 'history_deferred', clientMessageId: 'client-1' },
  }, 'queue:client-1'), 'memda:client-1');
  assert.equal(queuedMemdaRuntimeInputId({
    id: 'ordinary',
    metadata: { origin: 'composer' },
  }, 'queue:ordinary'), 'memda:ordinary');
});

test('broadcast copies omit prompt previews while preserving status evidence', () => {
  assert.deepEqual(redactSubmissionPreview({
    type: 'submit-prompt-status',
    clientMessageId: 'client-1',
    text_preview: 'private prompt',
    submission: { message_id: 'client-1', text_preview: 'private prompt', status: 'observing' },
  }), {
    type: 'submit-prompt-status',
    clientMessageId: 'client-1',
    submission: { message_id: 'client-1', status: 'observing' },
  });
});

test('client inactivity budget dominates every observer rung', () => {
  assert.ok(CLIENT_SUBMISSION_INACTIVITY_MS > Math.max(...REMOTE_SUBMISSION_OBSERVE_DELAYS_MS));
});

// ctm_runtime_input_envelopes has no
// text_hash column — the caller already looks the envelope up BY its fixed input_id
// (identity-scoped per clientMessageId), so finding a row at all IS the identity match.
// Classification is by `result` alone now: delivered/confirmed is a real duplicate to replay;
// everything else is safe to retry.
test('duplicate submissions replay only on a delivered/confirmed identity match', () => {
  assert.deepEqual(classifyDuplicateSubmission(null), { action: 'proceed' });
  assert.deepEqual(classifyDuplicateSubmission({ result: 'delivered' }), {
    action: 'replay', replayStatus: 'sent', reason: 'duplicate_replay',
  });
  assert.deepEqual(classifyDuplicateSubmission({ result: 'confirmed' }), {
    action: 'replay', replayStatus: 'sent', reason: 'duplicate_replay',
  });
  assert.deepEqual(classifyDuplicateSubmission({ result: 'accepted' }), {
    action: 'proceed', reason: 'accepted_retry',
  });
  assert.deepEqual(classifyDuplicateSubmission({ result: 'deferred' }), {
    action: 'proceed', reason: 'deferred_retry',
  });
  assert.deepEqual(classifyDuplicateSubmission({ result: 'orphaned' }), {
    action: 'proceed', reason: 'orphaned_retry',
  });
});

// CTM_CONV_TAIL_TRUTH='0' must preserve the earlier text-hash path exactly, defect and all —
// this is the flag-off regression guard, not an endorsement of the old behavior.
test('CTM_CONV_TAIL_TRUTH=0 preserves the legacy text-hash classification path', () => {
  const originalFlag = process.env.CTM_CONV_TAIL_TRUTH;
  process.env.CTM_CONV_TAIL_TRUTH = '0';
  delete require.cache[require.resolve('../lib/submission-ack')];
  const legacy = require('../lib/submission-ack');
  try {
    assert.deepEqual(legacy.classifyDuplicateSubmission(null, 'hash-a'), { action: 'proceed' });
    assert.deepEqual(legacy.classifyDuplicateSubmission({ result: 'delivered', metadata: { text_hash: 'hash-a' } }, 'hash-a'), {
      action: 'replay', replayStatus: 'sent', reason: 'duplicate_replay',
    });
    assert.deepEqual(legacy.classifyDuplicateSubmission({ result: 'accepted', metadata: { text_hash: 'hash-a' } }, 'hash-a'), {
      action: 'replay', replayStatus: 'accepted', reason: 'duplicate_replay',
    });
    assert.deepEqual(legacy.classifyDuplicateSubmission({ result: 'accepted', metadata: { text_hash: 'hash-a' } }, 'hash-b'), {
      action: 'conflict', reason: 'idempotency_conflict',
    });
    assert.deepEqual(legacy.classifyDuplicateSubmission({ result: 'deferred', metadata: { text_hash: 'hash-a' } }, 'hash-a'), {
      action: 'proceed', reason: 'deferred_retry',
    });
  } finally {
    if (originalFlag === undefined) delete process.env.CTM_CONV_TAIL_TRUTH;
    else process.env.CTM_CONV_TAIL_TRUTH = originalFlag;
    delete require.cache[require.resolve('../lib/submission-ack')];
  }
});

test('marker evidence never treats a dead session as accepted', () => {
  assert.deepEqual(markerEvidence({ sessionAlive: false, markerBefore: 'a', markerNow: 'b', elapsedMs: 100 }), {
    accepted: false, reason: 'session_exited_during_observation',
  });
  assert.equal(markerEvidence({ sessionAlive: true, markerBefore: 'a', markerNow: 'b', elapsedMs: 100 }).accepted, true);
});

// ---------------------------------------------------------------------------
// Process-local readiness. Neither outcome certifies a SQL commit, no-post
// boundary, provider execution or cancellation. The recorded decision, not this
// promise, supplies the client-visible phase. Only a released-unready claim may
// allow the caller to acquire a new claim; joined ready callers never re-enter.

test('in-flight readiness distinguishes owner-ready from released-unready', async () => {
  const registry = createInFlightSubmissionRegistry();
  const key = 'session-typed:client-1';
  const owner = registry.begin(key, 'hash-1');
  const duplicate = registry.begin(key, 'hash-1');
  assert.equal(owner.owner, true);
  assert.equal(duplicate.owner, false);
  assert.equal(duplicate.conflict, false);
  assert.equal(registry.begin(key, 'different-hash').conflict, true);
  assert.equal(registry.markReady(key, owner.token), true);
  assert.equal(await owner.ready, 'owner_ready');
  assert.equal(await duplicate.ready, 'owner_ready');
  assert.equal(registry.markReady(key, owner.token), false);
  assert.equal(registry.finish(key, owner.token), true);
  assert.equal(await owner.ready, 'owner_ready', 'finish cannot change the settled outcome');
  assert.equal(registry.size(), 0);
});

test('finishing an unready claim releases waiters without claiming acceptance', async () => {
  const registry = createInFlightSubmissionRegistry();
  const owner = registry.begin('session-typed:client-2', 'hash-2');
  assert.equal(registry.finish('session-typed:client-2', owner.token), true);
  assert.equal(await owner.ready, 'released_unready');
  assert.equal(registry.size(), 0);
});

test('wrong and retired tokens cannot settle or delete a newer claim', async () => {
  const registry = createInFlightSubmissionRegistry();
  const key = 'session-typed:client-3';
  const first = registry.begin(key, 'hash-3');
  assert.equal(registry.markReady(key, Symbol('foreign')), false);
  assert.equal(registry.finish(key, Symbol('foreign')), false);
  assert.equal(registry.size(), 1);
  assert.equal(registry.markReady(key, first.token), true);
  assert.equal(await first.ready, 'owner_ready');
  assert.equal(registry.finish(key, first.token), true);
  const second = registry.begin(key, 'hash-3');
  assert.notEqual(second.token, first.token);
  assert.equal(registry.markReady(key, first.token), false);
  assert.equal(registry.finish(key, first.token), false);
  assert.equal(registry.size(), 1);
  assert.equal(registry.markReady(key, second.token), true);
  assert.equal(await second.ready, 'owner_ready');
  assert.equal(registry.finish(key, second.token), true);
});

test('ready waiters reconcile exact recorded phase codes, never a blanket proceed', () => {
  const reconcile = submissionAck.classifyInFlightSubmissionDecision;
  assert.equal(typeof reconcile, 'function', 'the in-flight reconciliation helper must exist');
  const replay = status => ({ action: 'replay', replayStatus: status, reason: 'duplicate_replay' });
  const unavailable = { action: 'error', reason: 'dedup_unavailable' };
  const cases = [
    ['accepted', replay('accepted')],
    ['rejected', replay('failed')],
    ['cancelled', replay('failed')],
    ['deferred', { ...replay('blocked'), retryable: true }],
    ['pending', unavailable],
    ['received', unavailable],
    ['orphaned', unavailable],
  ];
  for (const [phase, expected] of cases) {
    const stored = classifyDuplicateSubmission({ result: phase });
    assert.equal(stored.action, 'proceed', 'this matrix exercises the modern retry path');
    assert.deepEqual(reconcile(stored, 'owner_ready'), expected, phase);
    assert.equal(reconcile(stored, 'released_unready'), stored, 'release preserves existing retry policy');
  }
  assert.deepEqual(reconcile({ action: 'proceed' }, 'owner_ready'), unavailable);
  assert.deepEqual(reconcile({ action: 'proceed', reason: 'future_phase_retry' }, 'owner_ready'), unavailable);
});

test('existing sent/conflict/read-error decisions dominate local readiness', () => {
  const reconcile = submissionAck.classifyInFlightSubmissionDecision;
  assert.equal(typeof reconcile, 'function', 'the in-flight reconciliation helper must exist');
  const decisions = [
    classifyDuplicateSubmission({ result: 'delivered' }),
    classifyDuplicateSubmission({ result: 'confirmed' }),
    { action: 'conflict', reason: 'idempotency_conflict' },
    { action: 'error', reason: 'dedup_unavailable' },
  ];
  for (const decision of decisions) {
    for (const readiness of ['owner_ready', 'released_unready', undefined]) {
      assert.equal(reconcile(decision, readiness), decision);
    }
  }
  const proceed = classifyDuplicateSubmission({ result: 'accepted' });
  for (const readiness of [undefined, null, '', 'accepted', 'released', 'OWNER_READY', 0, {}]) {
    assert.deepEqual(reconcile(proceed, readiness), { action: 'error', reason: 'dedup_unavailable' },
      'unknown readiness supplies neither acceptance nor release authority');
  }
});

test('stored response presentation preserves accepted and sent wire semantics', () => {
  const present = submissionAck.memdaStoredSubmissionResponse;
  assert.equal(typeof present, 'function', 'pure stored-response presentation must exist');
  const cases = [
    ['accepted', 'Already accepted - still confirming...', ''],
    ['sent', 'Sent (already delivered)', 'durable_row'],
  ];
  for (const [status, message, signal] of cases) {
    const response = present({ action: 'replay', replayStatus: status, reason: 'duplicate_replay' }, 'composer');
    assert.equal(response.status, status);
    assert.equal(response.details.source, 'composer');
    const frame = memdaSubmissionStatusFrame('s', 'c', response.status, response.details);
    assert.equal(frame.message, message);
    assert.equal(frame.signal, signal);
    assert.equal(frame.retryable, false);
    assert.deepEqual(response.result, { ok: true, deduplicated: true });
  }
});

test('recorded negative responses neither invent acceptance nor claim no effects', () => {
  const present = submissionAck.memdaStoredSubmissionResponse;
  assert.equal(typeof present, 'function', 'pure stored-response presentation must exist');
  const cases = [
    ['failed', false, 'The original submission has a recorded unsuccessful outcome. This replay did not start another attempt.'],
    ['blocked', true, 'The original submission is recorded as deferred. This replay did not start another attempt.'],
  ];
  for (const [status, retryable, message] of cases) {
    const response = present({ action: 'replay', replayStatus: status, reason: 'duplicate_replay', retryable }, 'remote-api');
    const frame = memdaSubmissionStatusFrame('s', 'c', response.status, response.details);
    assert.equal(frame.status, status);
    assert.equal(frame.retryable, retryable);
    assert.equal(frame.message, message);
    assert.equal(frame.signal, '');
    assert.deepEqual(response.result, { ok: true, deduplicated: true });
    assert.doesNotMatch(frame.message, /Already accepted|not submitted|safe to retry/i);
  }
});

test('unavailable stored responses retain retryability without a false not-submitted claim', () => {
  const present = submissionAck.memdaStoredSubmissionResponse;
  assert.equal(typeof present, 'function', 'pure stored-response presentation must exist');
  for (const decision of [
    { action: 'error', reason: 'private-error-not-for-the-client' },
    { action: 'proceed' },
    { action: 'replay', replayStatus: 'future_status', reason: 'private-error-not-for-the-client' },
  ]) {
    const response = present(decision, 'composer');
    const frame = memdaSubmissionStatusFrame('s', 'c', response.status, response.details);
    assert.equal(frame.status, 'blocked');
    assert.equal(frame.reason, 'dedup_unavailable');
    assert.equal(frame.retryable, true);
    assert.equal(frame.message, 'CTM cannot yet reconcile the original request. This replay has not started an additional attempt.');
    assert.doesNotMatch(frame.message, /not submitted|safe to retry|private-error/i);
    assert.deepEqual(response.result, { ok: false, code: 'dedup_unavailable' });
  }
  const conflict = present({ action: 'conflict', reason: 'idempotency_conflict' }, 'composer');
  assert.equal(conflict.status, 'blocked');
  assert.equal(conflict.details.message, 'This submission id was already used for different prompt text.');
  assert.equal(conflict.details.retryable, false);
  assert.deepEqual(conflict.result, { ok: false, code: 'idempotency_conflict' });
});

// ---------------------------------------------------------------------------
// The screen-change rung, directly. The end-to-end test cannot
// pin these: it asserts `reason === 'screen_changed'` for a send whose screen DOES change, so any
// fingerprint difference satisfies it. The rung's guards are the point — a command the terminal never
// took must not be stamped accepted — so each guard is exercised here on a fixture where everything
// else says "accepted".
const SCREEN_ACCEPT_BASE = Object.freeze({
  isSlashCommand: true,
  canonicalPrivateWeb: false,
  beforeSubmitFingerprint: 'fp-before',
  beforeSubmitCols: 120,
  beforeSubmitRows: 30,
  rowsKnown: true,
  composerStillHoldingText: false,
  elapsedMs: 3000,
  sessionId: 'session-1',
  readScreen: async () => ({ cols: 120, rows: 30, fingerprint: 'fp-after' }),
  isCurrent: () => true,
  attempt: 1,
  submissionLabel: 'phone reply',
  submissionSource: 'remote-api',
});
const screenAcceptance = (overrides = {}) =>
  submissionAck.screenChangedAcceptance({ ...SCREEN_ACCEPT_BASE, ...overrides });

test('the rung accepts a same-geometry screen change once the composer is clear', async () => {
  const verdict = await screenAcceptance();
  assert.equal(verdict.accepted, true);
  assert.equal(verdict.stale, false);
  assert.equal(verdict.details.reason, 'screen_changed');
  assert.equal(verdict.details.evidenceSource, 'screen');
  assert.equal(verdict.details.attempts, 1);
});

test('the rung refuses while the ❯ composer still holds the text', async () => {
  // The defect: the legacy `›`/`>`-only reader reports "gone" for a `❯` composer, so the echo
  // alone satisfied the rung. The caller's ❯-aware verdict is what refuses here.
  assert.deepEqual(await screenAcceptance({ composerStillHoldingText: true }), { accepted: false, stale: false, details: null });
});

test('the rung refuses a screen read at different geometry', async () => {
  // A resize flips the fingerprint (lib/terminal-fingerprint.js folds cols x rows in), so it must
  // not be read as the terminal taking the command.
  for (const screen of [{ cols: 80, rows: 30, fingerprint: 'fp-after' }, { cols: 120, rows: 40, fingerprint: 'fp-after' }]) {
    assert.deepEqual(await screenAcceptance({ readScreen: async () => screen }), { accepted: false, stale: false, details: null });
  }
  // An unreadable screen read is absence of evidence, never evidence.
  assert.deepEqual(await screenAcceptance({ readScreen: async () => null }), { accepted: false, stale: false, details: null });
  assert.deepEqual(await screenAcceptance({ readScreen: async () => { throw new Error('read failed'); } }),
    { accepted: false, stale: false, details: null });
});

test('the rung refuses an unchanged fingerprint', async () => {
  assert.deepEqual(
    await screenAcceptance({ readScreen: async () => ({ cols: 120, rows: 30, fingerprint: 'fp-before' }) }),
    { accepted: false, stale: false, details: null },
  );
});

test('the rung refuses anything that is not a `/`-prefixed send', async () => {
  assert.deepEqual(await screenAcceptance({ isSlashCommand: false }), { accepted: false, stale: false, details: null });
  // ... and a canonical private-web prompt, and a row set we could not read.
  assert.deepEqual(await screenAcceptance({ canonicalPrivateWeb: true }), { accepted: false, stale: false, details: null });
  assert.deepEqual(await screenAcceptance({ rowsKnown: false }), { accepted: false, stale: false, details: null });
});

test('the rung refuses without a submit baseline or a screen reader to give', async () => {
  assert.deepEqual(await screenAcceptance({ beforeSubmitFingerprint: '' }), { accepted: false, stale: false, details: null });
  assert.deepEqual(await screenAcceptance({ beforeSubmitCols: 0 }), { accepted: false, stale: false, details: null });
  assert.deepEqual(await screenAcceptance({ readScreen: undefined }), { accepted: false, stale: false, details: null });
  assert.deepEqual(await screenAcceptance({ elapsedMs: 1999 }), { accepted: false, stale: false, details: null });
});

test('the rung reports staleness, never acceptance, when the observation was retired mid-read', async () => {
  assert.deepEqual(await screenAcceptance({ isCurrent: () => false }), { accepted: false, stale: true, details: null });
  // A stale verdict outranks the screen evidence: the caller records its own skip and stops.
  assert.deepEqual(
    await screenAcceptance({ isCurrent: () => false, composerStillHoldingText: true }),
    { accepted: false, stale: false, details: null },
    'a guard evaluated before the read still refuses without reading',
  );
});
