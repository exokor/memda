'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const {
  createImageDeliveryReconciler,
  computeReadiness,
  planSessionTick,
  probeEvidence,
  WAIT_REASONS,
  DEFAULT_ACK_WINDOW_MS,
  UNCONFIRM_CEILING_MS,
  BLIND_RECHECK_MS,
  RETRO_CONFIRM_MS,
} = require('../lib/image-delivery-reconciler');
const {
  createTerminalDraftPublisher,
  normalizePublicationSnapshot,
  PUBLICATION_WAIT_REASONS,
  DRAFT_SNAPSHOT_FIELDS,
} = require('../lib/terminal-draft-publication');
const { buildImageDeliveryReadinessSignals } = require('../lib/image-delivery-readiness');
// --- createImageDeliveryReconciler: orchestrator I/O sequencing ------------------------

function fakeClock(start = 0) {
  let t = start;
  return { now: () => t, advance(ms) { t += ms; } };
}
// A complete canonical DraftSnapshot row — the shape the real store returns from publicDraft()
// (lib/media-draft-owner.js) and the only shape a publication accepts. Rows are immutable
// snapshots: a mutation replaces the map entry with a NEW object at a HIGHER stateVersion, exactly
// like the store's own stampDraftMutation.
function draftRow(overrides = {}) {
  const attachmentId = String(overrides.attachmentId);
  const revision = overrides.revision == null ? 1 : Number(overrides.revision);
  const sessionId = String(overrides.sessionId);
  return {
    attachmentId,
    sessionId,
    ownerHostId: overrides.ownerHostId || 'host-local',
    clientRequestId: overrides.clientRequestId == null ? `req-${attachmentId}` : String(overrides.clientRequestId),
    deliveryAttemptId: overrides.deliveryAttemptId == null ? '' : String(overrides.deliveryAttemptId),
    submittedInputId: overrides.submittedInputId == null ? '' : String(overrides.submittedInputId),
    stateVersion: overrides.stateVersion == null ? 1 : Number(overrides.stateVersion),
    revision,
    etag: `"terminal-draft-${attachmentId}-${revision}"`,
    state: overrides.state || 'ready',
    provider: overrides.provider || 'codex',
    mode: overrides.mode || 'token',
    ordinal: overrides.ordinal == null ? 1 : Number(overrides.ordinal),
    providerOrdinal: overrides.providerOrdinal === undefined ? null : overrides.providerOrdinal,
    providerLabel: overrides.providerLabel == null ? '' : String(overrides.providerLabel),
    deliveryConfirmed: overrides.deliveryConfirmed === true,
    deliveryConfirmedAt: overrides.deliveryConfirmedAt || '',
    stateReason: overrides.stateReason || '',
    mimeType: overrides.mimeType || 'image/png',
    previewUrl: overrides.previewUrl || `/api/sessions/${sessionId}/image-drafts/${attachmentId}/content?v=${revision}`,
    editable: overrides.editable === true,
    // Deliberately always present on a fixture row: the publisher must never be able to fall back
    // to a synthesized/internal field, and the tests assert it never reaches the wire.
    workingPath: `/tmp/ctm-drafts/${attachmentId}-r1.png`,
    createdAt: overrides.createdAt || '2026-10-14T00:00:00.000Z',
    updatedAt: overrides.updatedAt || '2026-10-14T00:00:00.000Z',
  };
}
// The real publication owner wired to a recording transport — the same object graph the server
// builds (lib/terminal-draft-publication.js + broadcastToAll), so these tests exercise the real
// validation, hint sequencing, write-evidence merge and duplicate suppression.
function makePublicationHarness() {
  const messages = [];
  const publisher = createTerminalDraftPublisher({
    transport: ({ sessionId, attachmentId, message }) => messages.push({ sessionId, attachmentId, message }),
    now: () => 1_700_000_000_000,
  });
  return {
    publisher,
    messages,
    publish: (sessionId, attachmentId, request) => publisher.publish({ sessionId, attachmentId, ...request }),
    states: () => messages.map((entry) => entry.message.state),
  };
}
function makeDraftStore(initial = []) {
  const drafts = new Map(initial.map((d) => [d.attachmentId, draftRow(d)]));
  const bump = (row, next) => {
    const replaced = { ...next, stateVersion: Number(row.stateVersion || 0) + 1 };
    drafts.set(replaced.attachmentId, replaced);
    return replaced;
  };
  return {
    drafts,
    listDrafts: async (sessionId) => [...drafts.values()].filter((d) => d.sessionId === sessionId),
    beginDelivery: async ({ sessionId, attachmentId, attemptId, expectedRevision, supersedeAttemptId }) => {
      const item = drafts.get(attachmentId);
      if (!item || item.sessionId !== sessionId) throw new Error('not found');
      if (item.revision !== expectedRevision) throw new Error('revision conflict');
      if (item.state === 'delivery_pending' && item.deliveryAttemptId !== attemptId
          && String(supersedeAttemptId || '') !== item.deliveryAttemptId) {
        const error = new Error('in flight');
        error.code = 'CTM_DRAFT_DELIVERY_IN_FLIGHT';
        throw error;
      }
      if (item.state === 'delivery_pending' && item.deliveryAttemptId === attemptId) return item;
      // A NEW attempt is a new committed entity: higher version, new attempt id (the store's
      // beginDraftDeliveryUnlocked behavior).
      return bump(item, { ...item, state: 'delivery_pending', deliveryAttemptId: attemptId, stateReason: '', deliveryConfirmedAt: '' });
    },
    completeDelivery: async ({ sessionId, attachmentId, attemptId, outcome, expectedRevision, providerOrdinal, providerLabel, reason }) => {
      const item = drafts.get(attachmentId);
      if (!item || item.sessionId !== sessionId) throw new Error('not found');
      if (item.deliveryAttemptId !== attemptId) throw new Error('superseded');
      if (expectedRevision != null && item.revision !== expectedRevision) throw new Error('revision conflict');
      const hasOrdinal = providerOrdinal !== undefined && providerOrdinal !== null;
      return bump(item, {
        ...item,
        state: outcome,
        // The store keeps the observed scanner evidence DISTINCT from the legacy staging rank.
        providerOrdinal: outcome === 'attached' && hasOrdinal ? Number(providerOrdinal) : item.providerOrdinal,
        providerLabel: outcome === 'attached' && typeof providerLabel === 'string' && providerLabel !== ''
          ? providerLabel.slice(0, 64)
          : item.providerLabel,
        ordinal: outcome === 'attached' && hasOrdinal ? Number(providerOrdinal) : item.ordinal,
        stateReason: outcome === 'attached' ? '' : String(reason || ''),
        deliveryConfirmed: outcome === 'attached' ? true : item.deliveryConfirmed,
        deliveryConfirmedAt: outcome === 'attached' ? '2026-10-14T00:00:01.000Z' : '',
      });
    },
  };
}
// --- Generation 2: typed validation, transport ordering, usable-proof states -----------------

// Table of (field, malformed value) pairs — every one of them is a value a coercing reader would have
// silently accepted (String(x), Number(x), truthiness, a guessed mode). The publisher must reject each.
const COERCION_CASES = [
  ['attachmentId', 42],
  ['attachmentId', ''],
  ['attachmentId', ' with space '],
  ['attachmentId', `a${'x'.repeat(129)}`],
  ['sessionId', ''],
  ['sessionId', ' padded '],
  ['sessionId', 7],
  ['ownerHostId', ''],
  ['ownerHostId', null],
  ['ownerHostId', 'x'.repeat(129)],
  ['clientRequestId', 12],
  ['clientRequestId', 'x'.repeat(129)],
  ['revision', '1'],
  ['revision', 0],
  ['revision', 1.5],
  ['revision', -1],
  ['ordinal', '3'],
  ['ordinal', -1],
  ['ordinal', 1.5],
  ['mode', 'PATH'],
  ['mode', 'token '],
  ['mode', true],
  ['deliveryConfirmed', 1],
  ['deliveryConfirmed', 'true'],
  ['editable', 0],
  ['etag', ''],
  ['etag', null],
  ['mimeType', ''],
  ['previewUrl', ''],
  ['createdAt', ''],
  ['updatedAt', ''],
  ['stateReason', 5],
  ['deliveryConfirmedAt', 5],
  ['submittedInputId', 5],
  ['deliveryAttemptId', 5],
  ['provider', 5],
  ['providerLabel', 5],
  ['providerLabel', 'x'.repeat(65)],
  ['providerOrdinal', 0],
  ['providerOrdinal', '11'],
  ['providerOrdinal', 1_000_001],
  ['providerOrdinal', 1.5],
  ['state', 'attaching'],
];
// --- The stuck-legacy-flag storm, driven through the real readiness module --
//
// The incident class: a local slash command (/model) leaves session._activeTurnOpen
// true forever, while the status ledger — the declared only verdict — says idle. Previously
// the reconciler's readiness read the legacy flag, so image delivery waited provider_busy for
// as long as the flag stayed stuck. Both tests below drive the reconciler for 300 ticks with
// readinessSignals built by buildImageDeliveryReadinessSignals from exactly such a session:
// the stuck flag must not stall delivery when the ledger says no open turn, and a GENUINELY
// open ledger turn must still wait provider_busy with the diagnostic signals on the alarm.

const STUCK_SESSION = { _activeTurnOpen: true };
 // permanently — nothing ever clears it

function readinessDeps({ hasOpenTurn, ledgerStatus }) {
  return { hasOpenTurn, ledgerStatus, restoreStartingActive: () => false };
}
test('reconciler: age alarm bookkeeping is cleared once the draft reaches a terminal state (no stale alarm state leak)', async () => {
  const clock = fakeClock(0);
  const store = makeDraftStore([{ attachmentId: 'a1', sessionId: 's1', state: 'ready', revision: 1 }]);
  const alarms = [];
  let probeTokens = [];
  const reconciler = createImageDeliveryReconciler({
    listDrafts: store.listDrafts,
    beginDelivery: store.beginDelivery,
    completeDelivery: store.completeDelivery,
    composerProbe: async () => ({ known: true, composerTokens: probeTokens, bufferTokens: [] }),
    readinessSignals: () => ({ approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: false }),
    publish: () => {},
    now: clock.now,
    ageAlarmMs: 10_000,
    onAgeAlarm: (sessionId, attachmentId, details) => alarms.push(details),
    setInterval: () => 0,
    clearInterval: () => {},
  });

  await reconciler._tickSessionForTest('s1'); // ready -> deliver (baseline composer tokens captured empty)
  assert.equal(store.drafts.get('a1').state, 'delivery_pending');
  probeTokens = ['[Image #1]']; // provider echoes the paste
  await reconciler._tickSessionForTest('s1'); // delivery_pending -> attached, well under the age threshold
  assert.equal(store.drafts.get('a1').state, 'attached');
  assert.equal(alarms.length, 0, 'delivered well under the age threshold -- no alarm');
  assert.deepEqual(reconciler.getAgeSummary().sessions, {}, 'session age summary is cleared once idle');
});
test('reconciler: getAgeSummary reports draftCount/oldestAgeMs/alarmedCount per session', async () => {
  const clock = fakeClock(0);
  const store = makeDraftStore([
    { attachmentId: 'a1', sessionId: 's1', state: 'ready', revision: 1 },
    { attachmentId: 'a2', sessionId: 's1', state: 'ready', revision: 1 },
  ]);
  const reconciler = createImageDeliveryReconciler({
    listDrafts: store.listDrafts,
    beginDelivery: store.beginDelivery,
    completeDelivery: store.completeDelivery,
    composerProbe: async () => ({ known: false, composerTokens: [], bufferTokens: [] }),
    readinessSignals: () => ({ approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: true }),
    publish: () => {},
    now: clock.now,
    ageAlarmMs: 10_000,
    setInterval: () => 0,
    clearInterval: () => {},
  });

  await reconciler._tickSessionForTest('s1');
  clock.advance(12_000);
  await reconciler._tickSessionForTest('s1');

  const summary = reconciler.getAgeSummary();
  assert.equal(summary.sessions.s1.draftCount, 2);
  assert.ok(summary.sessions.s1.oldestAgeMs >= 12_000);
  assert.equal(summary.sessions.s1.alarmedCount, 2);
  assert.equal(summary.alarmedCount, 2);
});
// --- canonical publication, ordered hints, explicit write proof ---------

test('an incomplete legacy packet is rejected instead of being completed by guessing', () => {
  // The exact shape the defect shipped: {type,id,attachmentId,...sparse patch,timestamp}.
  assert.throws(
    () => normalizePublicationSnapshot({ state: 'delivery_pending', waitReason: 'none', revision: 2 }),
    (error) => error.code === 'CTM_DRAFT_PUBLICATION_INCOMPLETE',
  );
  assert.throws(() => normalizePublicationSnapshot(null), (error) => error.code === 'CTM_DRAFT_PUBLICATION_INCOMPLETE');
  // A malformed lifecycle version is never reclassified as "legacy 0" (readDraftStateVersion).
  assert.throws(
    () => normalizePublicationSnapshot({ ...draftRow({ attachmentId: 'a1', sessionId: 's1' }), stateVersion: 'five' }),
    (error) => error.code === 'CTM_DRAFT_STATE_VERSION_INVALID',
  );
  // Observed evidence keeps the store's own bounds: no ordinal > 1_000_000, no label > 64 chars.
  assert.throws(
    () => normalizePublicationSnapshot({ ...draftRow({ attachmentId: 'a1', sessionId: 's1' }), providerOrdinal: 1_000_001 }),
    (error) => error.code === 'CTM_DRAFT_PUBLICATION_INVALID',
  );
  assert.throws(
    () => normalizePublicationSnapshot({ ...draftRow({ attachmentId: 'a1', sessionId: 's1' }), providerLabel: 'x'.repeat(65) }),
    (error) => error.code === 'CTM_DRAFT_PUBLICATION_INVALID',
  );
  // No invented ninth server state.
  assert.throws(
    () => normalizePublicationSnapshot({ ...draftRow({ attachmentId: 'a1', sessionId: 's1' }), state: 'attaching' }),
    (error) => error.code === 'CTM_DRAFT_PUBLICATION_INVALID',
  );
});
test('the canonical snapshot is an allowlist — internal/mutable store fields are dropped, never trimmed', () => {
  const row = {
    ...draftRow({ attachmentId: 'a1', sessionId: 's1' }),
    path: '/private/tmp/leak.png',
    currentPath: '/private/tmp/current.png',
    currentFilename: 'current.png',
    currentHash: 'deadbeef',
    clientRequestHash: 'deadbeef',
    filename: 'leak.png',
    contentHash: 'deadbeef',
    someFutureMutableField: 'nope',
  };
  const snapshot = normalizePublicationSnapshot(row);
  assert.deepEqual(Object.keys(snapshot).sort(), [...DRAFT_SNAPSHOT_FIELDS].sort());
  for (const field of ['workingPath', 'path', 'currentPath', 'currentFilename', 'currentHash', 'clientRequestHash', 'filename', 'contentHash', 'someFutureMutableField']) {
    assert.equal(field in snapshot, false, `${field} must never be published`);
  }
  // Observed evidence is carried separately from the legacy staging rank, and unknown stays unknown.
  assert.equal(snapshot.ordinal, 1);
  assert.equal(snapshot.providerOrdinal, null);
  assert.equal(snapshot.providerLabel, '');
});
test('an absent lifecycle version normalizes to legacy 0; a present one is preserved verbatim', () => {
  const legacy = { ...draftRow({ attachmentId: 'a1', sessionId: 's1' }) };
  delete legacy.stateVersion;
  assert.equal(normalizePublicationSnapshot(legacy).stateVersion, 0);
  assert.equal(normalizePublicationSnapshot({ ...legacy, stateVersion: 0 }).stateVersion, 0);
  assert.equal(normalizePublicationSnapshot({ ...legacy, stateVersion: 9 }).stateVersion, 9);
});
test('a committed receipt publishes the real identity/version/etag — the same raw values HTTP and list carry', () => {
  const harness = makePublicationHarness();
  const row = draftRow({ attachmentId: 'a1', sessionId: 's1', stateVersion: 4, revision: 2, ordinal: 3 });
  const result = harness.publish('s1', 'a1', { kind: 'committed', receipt: row, hint: null });
  assert.equal(result.published, true);
  assert.equal(result.message.type, 'terminal-image-draft-state');
  assert.equal(result.message.id, 's1');
  assert.equal(result.message.attachmentId, 'a1');
  assert.equal(result.message.stateVersion, 4);
  assert.equal(result.message.revision, 2);
  assert.equal(result.message.etag, row.etag);
  assert.equal(result.message.clientRequestId, 'req-a1');
  assert.equal(result.message.hint, undefined, 'a committed snapshot with no diagnostic carries no hint');
  assert.equal(result.message.waitReason, 'none', 'legacy top-level waitReason stays wire-compatible');
  assert.equal(result.message.timestamp, 1_700_000_000_000);
  // A repeat of the SAME canonical snapshot is an idempotent no-op, not a second publication.
  assert.equal(harness.publish('s1', 'a1', { kind: 'committed', receipt: row, hint: null }).reason, 'duplicate');
  assert.equal(harness.messages.length, 1);
});
test('a failed/rejected mutation publishes no success, and identity mismatches are refused', () => {
  const harness = makePublicationHarness();
  // No receipt at all (the mutation threw): classified, nothing sent.
  assert.equal(harness.publish('s1', 'a1', { kind: 'committed', receipt: null, hint: null }).reason, 'invalid');
  // A receipt for a DIFFERENT attachment/session can never decorate this one.
  const otherRow = draftRow({ attachmentId: 'a2', sessionId: 's1' });
  assert.equal(harness.publish('s1', 'a1', { kind: 'committed', receipt: otherRow, hint: null }).reason, 'identity-mismatch');
  assert.equal(harness.messages.length, 0);
  // Equal canonical version with conflicting canonical content is a diagnostic, not timestamp
  // arbitration — the first committed snapshot stands and the conflict is dropped.
  const row = draftRow({ attachmentId: 'a1', sessionId: 's1', stateVersion: 5, state: 'attached' });
  assert.equal(harness.publish('s1', 'a1', { kind: 'committed', receipt: row, hint: null }).published, true);
  const conflicting = { ...row, stateReason: 'different canonical content at the same version' };
  assert.equal(harness.publish('s1', 'a1', { kind: 'committed', receipt: conflicting, hint: null }).reason, 'version-conflict');
  assert.equal(harness.messages.length, 1);
});
test('a wait before any attempt carries attemptId "" and no write proof; true-then-wait cannot revoke it', () => {
  const harness = makePublicationHarness();
  const ready = draftRow({ attachmentId: 'a1', sessionId: 's1', state: 'ready', stateVersion: 2, deliveryAttemptId: '' });
  // (1) ready wait — no attempt exists, so no attempt id and NO proof, whatever the caller passes.
  harness.publish('s1', 'a1', { kind: 'hint', receipt: ready, hint: { waitReason: 'approval_open' } });
  assert.equal(harness.messages[0].message.hint.deliveryAttemptId, '');
  assert.equal('providerWriteObserved' in harness.messages[0].message.hint, false);
  assert.equal('providerWriteObserved' in harness.messages[0].message, false);
  // A caller that tries to claim proof without an attempt is refused outright, not downgraded.
  assert.equal(
    harness.publish('s1', 'a1', { kind: 'hint', receipt: ready, hint: { waitReason: 'none', providerWriteObserved: true } }).reason,
    'write-evidence-without-attempt',
  );

  // (2) the write resolved for this attempt -> explicit proof, tied to attempt + version.
  const pending = draftRow({
    attachmentId: 'a1', sessionId: 's1', state: 'delivery_pending', stateVersion: 3, deliveryAttemptId: 'att-1',
  });
  harness.publish('s1', 'a1', { kind: 'committed', receipt: pending, hint: { providerWriteObserved: true } });
  const proof = harness.messages.at(-1).message;
  assert.equal(proof.hint.stateVersion, 3);
  assert.equal(proof.hint.deliveryAttemptId, 'att-1');
  assert.equal(proof.hint.providerWriteObserved, true);
  assert.equal(proof.providerWriteObserved, true);
  assert.equal(proof.hint.hintSequence, 2);

  // (3) a later wait hint for the SAME attempt that omits the evidence must not revoke it (OR-merge).
  harness.publish('s1', 'a1', { kind: 'hint', receipt: pending, hint: { waitReason: 'ack_blind' } });
  const laterWait = harness.messages.at(-1).message;
  assert.equal(laterWait.waitReason, 'ack_blind');
  assert.equal(laterWait.hint.providerWriteObserved, true, 'omission never revokes exact-attempt proof');
  assert.ok(laterWait.hint.hintSequence > proof.hint.hintSequence, 'hintSequence is strictly increasing');
  // (4) duplicate/reversed repeats of the identical diagnostic are not re-sent.
  assert.equal(harness.publish('s1', 'a1', { kind: 'hint', receipt: pending, hint: { waitReason: 'ack_blind' } }).reason, 'duplicate');
  assert.equal(harness.messages.length, 3);
});
test('an older captured callback cannot decorate a newer attempt/version, and a new attempt invalidates old proof', () => {
  const harness = makePublicationHarness();
  const pending1 = draftRow({
    attachmentId: 'a1', sessionId: 's1', state: 'delivery_pending', stateVersion: 4, deliveryAttemptId: 'att-1',
  });
  harness.publish('s1', 'a1', { kind: 'committed', receipt: pending1, hint: { providerWriteObserved: true } });
  assert.equal(harness.messages.at(-1).message.hint.providerWriteObserved, true);

  // A queued callback captured BEFORE the attempt (the ready row this tick started from) arriving
  // late is dropped — it can never decorate the newer committed version/attempt.
  const staleReady = draftRow({ attachmentId: 'a1', sessionId: 's1', state: 'ready', stateVersion: 3, deliveryAttemptId: '' });
  assert.equal(
    harness.publish('s1', 'a1', { kind: 'hint', receipt: staleReady, hint: { waitReason: 'ack_blind' } }).reason,
    'stale-version',
  );

  // A retry/new attempt: higher version, new attemptId, and NO carried-over proof.
  const pending2 = draftRow({
    attachmentId: 'a1', sessionId: 's1', state: 'delivery_pending', stateVersion: 5, deliveryAttemptId: 'att-2',
  });
  harness.publish('s1', 'a1', { kind: 'committed', receipt: pending2, hint: { providerWriteObserved: true } });
  const retry = harness.messages.at(-1).message;
  assert.equal(retry.deliveryAttemptId, 'att-2');
  assert.equal(retry.stateVersion, 5);
  assert.equal(retry.hint.providerWriteObserved, true, 'the NEW write attested itself');
  // ...but a retry publication that reports no completed write carries no proof at all.
  const pending3 = draftRow({
    attachmentId: 'a1', sessionId: 's1', state: 'delivery_pending', stateVersion: 6, deliveryAttemptId: 'att-3',
  });
  harness.publish('s1', 'a1', { kind: 'committed', receipt: pending3, hint: null });
  assert.equal('providerWriteObserved' in harness.messages.at(-1).message, false);

  // A ready/failed snapshot ends the attempt's usable write stamp.
  const failed = draftRow({
    attachmentId: 'a1', sessionId: 's1', state: 'failed', stateVersion: 7, deliveryAttemptId: 'att-3', stateReason: 'ack_timeout',
  });
  harness.publish('s1', 'a1', { kind: 'committed', receipt: failed, hint: null });
  const failedMessage = harness.messages.at(-1).message;
  assert.equal(failedMessage.state, 'failed');
  assert.equal('providerWriteObserved' in failedMessage, false);
});
test('purge/release/dispose release publication ownership; unknown ids allocate no counters', () => {
  const harness = makePublicationHarness();
  const row = draftRow({ attachmentId: 'a1', sessionId: 's1' });
  harness.publish('s1', 'a1', { kind: 'committed', receipt: row, hint: null });
  assert.equal(harness.publisher.trackedCount(), 1);

  // A permanent deletion drops the live bookkeeping — watermark, hint counter and evidence all go —
  // and the AUTHORITATIVE fence (isAdmitted, wired to the store's own retirement/purge state at the
  // server) is what refuses a late replay, so nothing accumulates here as a tombstone.
  assert.equal(harness.publisher.release('s1', 'a1'), true);
  assert.equal(harness.publisher.trackedCount(), 0);
  assert.equal(harness.publisher.release('s1', 'a1'), false, 'a second release is a no-op');
  assert.equal(harness.messages.length, 1);

  // Session retirement releases every attachment of that session.
  for (const id of ['b1', 'b2']) {
    harness.publish('s2', id, { kind: 'committed', receipt: draftRow({ attachmentId: id, sessionId: 's2' }), hint: null });
  }
  assert.equal(harness.publisher.trackedCount(), 2);
  assert.equal(harness.publisher.releaseSession('s2'), 2);
  assert.equal(harness.publisher.trackedCount(), 0);

  // Shutdown releases everything and stops all further publication.
  harness.publisher.dispose();
  assert.equal(harness.publisher.isDisposed(), true);
  assert.equal(
    harness.publish('s9', 'z1', { kind: 'committed', receipt: draftRow({ attachmentId: 'z1', sessionId: 's9' }), hint: null }).reason,
    'disposed',
  );

  // Bounded work: ids that never produce a canonical snapshot allocate nothing (no global buffer).
  const unknown = makePublicationHarness();
  for (let i = 0; i < 50; i += 1) {
    assert.equal(unknown.publish('s1', 'a1', { kind: 'hint', receipt: { state: 'ready' }, hint: { waitReason: 'provider_busy' } }).published, false);
  }
  assert.equal(unknown.publisher.trackedCount(), 0);
  assert.equal(unknown.messages.length, 0);
});
test('ownership fence: a retire/purge that lands BEFORE the first publication still refuses the late callback', () => {
  // The race this exists for: a reconciler tick reads its draft rows, then awaits the composer probe;
  // the session is retired (or the draft permanently deleted) inside that await, so the attachment has
  // NO published watermark yet and no release() call to run against. The authority is asked instead.
  let admitted = true;
  const messages = [];
  const publisher = createTerminalDraftPublisher({
    transport: ({ message }) => messages.push(message),
    isAdmitted: () => admitted,
    now: () => 1_700_000_000_000,
  });
  const row = draftRow({ attachmentId: 'a1', sessionId: 's1', state: 'ready' });
  // Held probe: nothing published yet (the "late ready-hint" the tick is about to emit).
  admitted = false;                       // retirement / permanent deletion wins the race
  const late = publisher.publish({ sessionId: 's1', attachmentId: 'a1', kind: 'hint', receipt: row, hint: { waitReason: 'provider_busy' } });
  assert.equal(late.published, false);
  assert.equal(late.reason, 'not-admitted');
  assert.equal(messages.length, 0, 'a late callback may not publish into a retired/purged owner');
  assert.equal(publisher.trackedCount(), 0, 'a refusal leaves no partial bookkeeping behind');

  // A still-admitted owner publishes normally, including the first publication for an id.
  admitted = true;
  assert.equal(publisher.publish({ sessionId: 's1', attachmentId: 'a1', kind: 'hint', receipt: row, hint: { waitReason: 'provider_busy' } }).published, true);
  assert.equal(messages.length, 1);
  // ...and every later publication for a still-live id keeps asking (a stale callback after a
  // retirement observed mid-flight is refused even though the watermark exists).
  admitted = false;
  assert.equal(
    publisher.publish({ sessionId: 's1', attachmentId: 'a1', kind: 'hint', receipt: row, hint: { waitReason: 'approval_open' } }).reason,
    'not-admitted',
  );
  assert.equal(messages.length, 1);
  assert.equal(publisher.trackedCount(), 0, 'the refusal released the live entry rather than keeping a tombstone');
});
test('published wait reasons cannot drift from the reconciler WAIT_REASONS', () => {
  assert.deepEqual(
    [...PUBLICATION_WAIT_REASONS].sort(),
    [...WAIT_REASONS].sort(),
  );
});
test('a write that has not resolved yet publishes nothing, and its resolution publishes state only (never proof)', async () => {
  const clock = fakeClock(0);
  const store = makeDraftStore([{ attachmentId: 'a1', sessionId: 's1', state: 'ready', revision: 1 }]);
  const harness = makePublicationHarness();
  let signalWriteStarted;
  const writeStarted = new Promise((resolve) => { signalWriteStarted = resolve; });
  let releaseWrite;
  const writeGate = new Promise((resolve) => { releaseWrite = resolve; });
  const reconciler = createImageDeliveryReconciler({
    listDrafts: store.listDrafts,
    // Mirrors server.js _deliverImageDraftAttempt: it resolves after the frame was POSTED, and reports
    // the committed pending snapshot. A post is not a write, so nothing here can claim proof — that
    // only ever comes from the matching host 'input-ack' (terminal-draft-api integration controls).
    beginDelivery: async (input) => {
      signalWriteStarted();
      await writeGate;
      const row = await store.beginDelivery(input);
      return { ...row, publication: row, providerWriteObserved: true };
    },
    completeDelivery: store.completeDelivery,
    composerProbe: async () => ({ known: true, composerTokens: [], bufferTokens: [] }),
    readinessSignals: () => ({ approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: false }),
    publish: harness.publish,
    now: clock.now,
    setInterval: () => 0,
    clearInterval: () => {},
  });

  const tick = reconciler._tickSessionForTest('s1');
  await writeStarted; // deterministic: the post is in flight, not merely "a while later"
  assert.equal(harness.messages.length, 0, 'a pending attempt is never proof that a write happened');

  releaseWrite();
  await tick;
  const published = harness.messages.at(-1).message;
  assert.equal(published.state, 'delivery_pending');
  assert.equal('providerWriteObserved' in published, false,
    'even a "posted successfully" delivery reports no proof — the host ack is the only source');
  assert.equal(published.hint, undefined);
});
test('a write that never left the process publishes the same pending snapshot, still without proof', async () => {
  const clock = fakeClock(0);
  const store = makeDraftStore([{ attachmentId: 'a1', sessionId: 's1', state: 'ready', revision: 1 }]);
  const harness = makePublicationHarness();
  const reconciler = createImageDeliveryReconciler({
    listDrafts: store.listDrafts,
    beginDelivery: async (input) => {
      const row = await store.beginDelivery(input);
      // A frame that never left this process cannot be acked, so no write-proof correlation exists to
      // resolve: the state still commits, and the publication still claims nothing.
      return { ...row, publication: row, providerWriteObserved: false };
    },
    completeDelivery: store.completeDelivery,
    composerProbe: async () => ({ known: true, composerTokens: [], bufferTokens: [] }),
    readinessSignals: () => ({ approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: false }),
    publish: harness.publish,
    now: clock.now,
    setInterval: () => 0,
    clearInterval: () => {},
  });

  await reconciler._tickSessionForTest('s1');
  const published = harness.messages.at(-1).message;
  assert.equal(published.state, 'delivery_pending');
  assert.equal('providerWriteObserved' in published, false);
});
test('a rejected write/cancel/timeout publishes no success — only a committed failure is announced', async () => {
  const clock = fakeClock(0);
  const store = makeDraftStore([{ attachmentId: 'a1', sessionId: 's1', state: 'ready', revision: 1 }]);
  const harness = makePublicationHarness();
  const reconciler = createImageDeliveryReconciler({
    listDrafts: store.listDrafts,
    beginDelivery: async () => {
      const error = new Error('Session is not ready to receive input');
      error.code = 'session_resume_not_ready'; // the deferred-restore/cancel path in _deliverImageDraftAttempt
      throw error;
    },
    completeDelivery: store.completeDelivery,
    composerProbe: async () => ({ known: true, composerTokens: [], bufferTokens: [] }),
    readinessSignals: () => ({ approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: false }),
    publish: harness.publish,
    now: clock.now,
    setInterval: () => 0,
    clearInterval: () => {},
  });

  await reconciler._tickSessionForTest('s1');
  assert.deepEqual(harness.states(), [], 'a write that threw must never announce delivery_pending/attached');

  // ...and a completion the store rejects (attempt superseded) publishes nothing either.
  const store2 = makeDraftStore([{
    attachmentId: 'a1', sessionId: 's1', state: 'delivery_pending', deliveryAttemptId: 'att-1', stateVersion: 3, revision: 1,
  }]);
  const harness2 = makePublicationHarness();
  const reconciler2 = createImageDeliveryReconciler({
    listDrafts: store2.listDrafts,
    beginDelivery: store2.beginDelivery,
    completeDelivery: async () => {
      const error = new Error('A newer image delivery attempt is active');
      error.code = 'CTM_DRAFT_DELIVERY_SUPERSEDED';
      throw error;
    },
    composerProbe: async () => ({ known: true, composerTokens: ['[Image #1]'], bufferTokens: ['[Image #1]'] }),
    readinessSignals: () => ({ approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: false }),
    publish: harness2.publish,
    now: clock.now,
    setInterval: () => 0,
    clearInterval: () => {},
  });

  await reconciler2._tickSessionForTest('s1');
  assert.equal(store2.drafts.get('a1').state, 'delivery_pending');
  assert.deepEqual(harness2.states(), [], 'a rejected completion announces neither attached nor failed');
});
test('the confirm path forwards the ACTUAL scanner label into the durable completion', async () => {
  const clock = fakeClock(0);
  const store = makeDraftStore([{ attachmentId: 'a1', sessionId: 's1', state: 'ready', revision: 1 }]);
  const harness = makePublicationHarness();
  const completedPayloads = [];
  let probeTokens = [];
  const reconciler = createImageDeliveryReconciler({
    listDrafts: store.listDrafts,
    beginDelivery: store.beginDelivery,
    completeDelivery: async (input) => {
      completedPayloads.push(input);
      return store.completeDelivery(input);
    },
    composerProbe: async () => ({ known: true, composerTokens: probeTokens, bufferTokens: probeTokens }),
    readinessSignals: () => ({ approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: false }),
    publish: harness.publish,
    now: clock.now,
    setInterval: () => 0,
    clearInterval: () => {},
  });

  await reconciler._tickSessionForTest('s1'); // ready -> delivery_pending
  probeTokens = ['[Image #7]'];
  await reconciler._tickSessionForTest('s1'); // mirror ack -> confirm

  assert.equal(completedPayloads.length, 1);
  assert.equal(completedPayloads[0].providerOrdinal, 7);
  assert.equal(completedPayloads[0].providerLabel, '[Image #7]',
    'the real scanner label must reach the durable completion, not be reconstructed later');
  // The publication is the committed receipt, so the label a client adopts is the one persisted.
  const attached = harness.messages.at(-1).message;
  assert.equal(attached.state, 'attached');
  assert.equal(attached.providerOrdinal, 7);
  assert.equal(attached.providerLabel, '[Image #7]');
  assert.equal(attached.deliveryConfirmed, true);
});
test('an unknown observation stays null/empty through the completion and the publication', async () => {
  const clock = fakeClock(0);
  // A completion that supplies no scanner evidence: ordinal/label stay unknown, and the
  // publication must say so instead of inventing the staging rank.
  const store = makeDraftStore([{ attachmentId: 'a1', sessionId: 's1', state: 'ready', revision: 1, ordinal: 4 }]);
  const harness = makePublicationHarness();
  let probeTokens = [];
  const reconciler = createImageDeliveryReconciler({
    listDrafts: store.listDrafts,
    beginDelivery: store.beginDelivery,
    completeDelivery: async ({ sessionId, attachmentId, attemptId, outcome, expectedRevision }) =>
      store.completeDelivery({ sessionId, attachmentId, attemptId, outcome, expectedRevision }),
    composerProbe: async () => ({ known: true, composerTokens: probeTokens, bufferTokens: probeTokens }),
    readinessSignals: () => ({ approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: false }),
    publish: harness.publish,
    now: clock.now,
    setInterval: () => 0,
    clearInterval: () => {},
  });

  await reconciler._tickSessionForTest('s1');
  probeTokens = ['[Image #1]'];
  await reconciler._tickSessionForTest('s1');
  const attached = harness.messages.at(-1).message;
  assert.equal(attached.state, 'attached');
  assert.equal(attached.providerOrdinal, null, 'an unobserved ordinal is null, never 0 or the staging rank');
  assert.equal(attached.providerLabel, '');
  assert.equal(attached.ordinal, 4, 'the legacy staging rank is preserved for existing callers');
});
test('schema: every canonical field is type-validated, never coerced', () => {
  for (const [field, malformed] of COERCION_CASES) {
    const receipt = { ...draftRow({ attachmentId: 'a1', sessionId: 's1' }), [field]: malformed };
    assert.throws(
      () => normalizePublicationSnapshot(receipt),
      (error) => error.code === 'CTM_DRAFT_PUBLICATION_INVALID'
        || error.code === 'CTM_DRAFT_PUBLICATION_IDENTITY_INVALID',
      `${field}=${JSON.stringify(malformed)} must be rejected`,
    );
  }
  // The positive control: the unmodified row is accepted, and the raw values survive untouched.
  const snapshot = normalizePublicationSnapshot(draftRow({
    attachmentId: 'a1', sessionId: 's1', clientRequestId: 'req:1', ownerHostId: 'instance-a',
  }));
  assert.equal(snapshot.clientRequestId, 'req:1');
  assert.equal(snapshot.ownerHostId, 'instance-a');
  assert.equal(snapshot.revision, 1);
  assert.equal(snapshot.providerOrdinal, null);
  // Documented legacy normalization: an ABSENT stateVersion is version 0, but a present malformed one
  // (including the empty string, which is not "absent") is rejected.
  const legacy = draftRow({ attachmentId: 'a1', sessionId: 's1' });
  delete legacy.stateVersion;
  assert.equal(normalizePublicationSnapshot(legacy).stateVersion, 0);
  // Contract + approved clarification: only a MISSING FIELD normalizes to 0. An own property that
  // is present — including null/undefined — is malformed, never silently treated as a legacy record.
  for (const malformed of [null, undefined, '', '5', -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => normalizePublicationSnapshot({ ...legacy, stateVersion: malformed }),
      (error) => error.code === 'CTM_DRAFT_STATE_VERSION_INVALID',
      `stateVersion=${JSON.stringify(malformed)} must be rejected`,
    );
  }
  assert.throws(
    () => normalizePublicationSnapshot({ ...draftRow({ attachmentId: 'a1', sessionId: 's1' }), stateVersion: undefined }),
    (error) => error.code === 'CTM_DRAFT_STATE_VERSION_INVALID',
    'an own-present undefined stateVersion is malformed, not a legacy record',
  );
});
test('transport: a throwing transport leaves the publication retryable, never recorded as sent', () => {
  const messages = [];
  let failNext = true;
  const publisher = createTerminalDraftPublisher({
    transport: ({ message }) => {
      if (failNext) throw new Error('transport down');
      messages.push(message);
    },
    now: () => 1_700_000_000_000,
  });
  const row = draftRow({ attachmentId: 'a1', sessionId: 's1', state: 'delivery_pending', deliveryAttemptId: 'att-1' });
  const first = publisher.publish({ sessionId: 's1', attachmentId: 'a1', kind: 'committed', receipt: row, hint: null });
  assert.equal(first.published, false);
  assert.equal(first.reason, 'transport-error');
  assert.equal(publisher.trackedCount(), 0, 'a failed transport must not commit bookkeeping');

  // The IDENTICAL publication must still go out once the transport recovers (no false "duplicate").
  failNext = false;
  const retry = publisher.publish({ sessionId: 's1', attachmentId: 'a1', kind: 'committed', receipt: row, hint: null });
  assert.equal(retry.published, true, 'a retry after a transport failure is not a duplicate');
  assert.equal(messages.length, 1);
  assert.equal(publisher.trackedCount(), 1);
  // ...and only now does an identical repeat count as a duplicate.
  assert.equal(
    publisher.publish({ sessionId: 's1', attachmentId: 'a1', kind: 'committed', receipt: row, hint: null }).reason,
    'duplicate',
  );
});
test('proof states: only pending/unconfirmed may carry usable proof; attached and terminal states are refused', () => {
  const harness = makePublicationHarness();
  const attached = draftRow({
    attachmentId: 'a1', sessionId: 's1', state: 'attached', stateVersion: 5, deliveryAttemptId: 'att-1',
  });
  // 'attached' already carries the committed provider acknowledgement — a write claim on it is a
  // malformed publication, not something to silently downgrade.
  assert.equal(
    harness.publish('s1', 'a1', { kind: 'committed', receipt: attached, hint: { providerWriteObserved: true } }).reason,
    'write-evidence-state',
  );
  assert.equal(harness.messages.length, 0);
  for (const state of ['ready', 'failed', 'orphaned', 'frozen', 'submitted']) {
    const row = draftRow({ attachmentId: 'b1', sessionId: 's1', state, stateVersion: 6, deliveryAttemptId: 'att-2' });
    assert.equal(
      harness.publish('s1', 'b1', { kind: 'committed', receipt: row, hint: { providerWriteObserved: true } }).reason,
      'write-evidence-state',
      `${state} must not be handed write proof`,
    );
  }
  // The usable states accept it, and the evidence is then OR-merged onto later hints for that attempt.
  const pending = draftRow({
    attachmentId: 'a1', sessionId: 's1', state: 'delivery_pending', stateVersion: 5, deliveryAttemptId: 'att-1',
  });
  assert.equal(harness.publish('s1', 'a1', { kind: 'committed', receipt: pending, hint: { providerWriteObserved: true } }).published, true);
  assert.equal(harness.messages.at(-1).message.hint.providerWriteObserved, true);
  harness.publish('s1', 'a1', { kind: 'hint', receipt: pending, hint: { waitReason: 'ack_blind' } });
  assert.equal(harness.messages.at(-1).message.hint.providerWriteObserved, true);
});
test('both-lane receipt projection: the shared committed-receipt check accepts every real store shape', () => {
  const { draftReceiptPublication } = require('../lib/terminal-draft-publication');
  // Media-store write-behind projection (lib/media-draft-owner.js publicDraft()).
  assert.deepEqual(
    draftReceiptPublication(draftRow({ attachmentId: 'a1', sessionId: 's1' })),
    { sessionId: 's1', attachmentId: 'a1', kind: 'committed', hint: null },
  );
  // Legacy per-operation projection (db.js _terminalDraftPublic()) — same camelCase keys, legacy
  // version 0 when the row predates state_version.
  const legacyRow = draftRow({ attachmentId: 'a2', sessionId: 's1', state: 'ready' });
  delete legacyRow.stateVersion;
  assert.deepEqual(draftReceiptPublication(legacyRow), { sessionId: 's1', attachmentId: 'a2', kind: 'committed', hint: null });
  assert.equal(normalizePublicationSnapshot(legacyRow).stateVersion, 0);
  // Anything that is not a committed receipt publishes nothing at all.
  assert.equal(draftReceiptPublication(null), null);
  assert.equal(draftReceiptPublication({ sessionId: 's1' }), null);
  assert.equal(draftReceiptPublication({ attachmentId: 'a1' }), null);
  assert.equal(draftReceiptPublication('a1'), null);
});
test('publication hooks await legacy authority reads and classify their rejected promises', async () => {
  const { createDraftPublicationHook } = require('../lib/terminal-draft-publication');
  let rejectAuthority;
  const authority = new Promise((resolve, reject) => { rejectAuthority = reject; });
  const diagnostics = [];
  const hook = createDraftPublicationHook({ publish: () => authority, log: (...args) => diagnostics.push(args) });
  const result = hook('s1', 'att-1', 'committed', {}, null);
  assert.equal(diagnostics.length, 0);
  rejectAuthority(new Error('authority refused'));
  assert.deepEqual(await result, { published: false, reason: 'threw' });
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0][0], 'publish-error');
});
test('complete draft publications preserve the legacy confirmation flag returned by HTTP and list', () => {
  for (const legacyUnconfirmed of [false, true]) {
    const row = { ...draftRow({ attachmentId: 'a1', sessionId: 's1' }), legacyUnconfirmed };
    const messages = [];
    const publisher = createTerminalDraftPublisher({ transport: ({ message }) => messages.push(message) });
    assert.equal(publisher.publish({ sessionId: 's1', attachmentId: 'a1', receipt: row }).published, true);
    assert.equal(messages[0].legacyUnconfirmed, legacyUnconfirmed);
    assert.equal(normalizePublicationSnapshot(row).legacyUnconfirmed, legacyUnconfirmed);
  }
  assert.throws(() => normalizePublicationSnapshot({ ...draftRow(), legacyUnconfirmed: 'false' }),
    error => error.code === 'CTM_DRAFT_PUBLICATION_INVALID');
});
test('stuck legacy flag: 300 ticks deliver on the FIRST tick and never record a provider_busy wait', async () => {
  const clock = fakeClock(0);
  const store = makeDraftStore([{ attachmentId: 'a1', sessionId: 's1', state: 'ready', revision: 1 }]);
  // The ledger verdict for this session: idle, no open turn.
  const deps = readinessDeps({ hasOpenTurn: () => false, ledgerStatus: () => 'idle' });
  // Ground the fixture in the module contract before driving the reconciler with it: the
  // legacy flag is visible as a diagnostic, but readiness follows the ledger.
  const built = buildImageDeliveryReadinessSignals(STUCK_SESSION, deps, clock.now());
  assert.equal(built.providerWorking, false);
  assert.equal(built.legacyActiveTurnOpen, true);

  const waitSamples = [];
  const alarms = [];
  const deliverTicks = [];
  let tick = 0;
  let stateAfterFirstTick = '';
  const reconciler = createImageDeliveryReconciler({
    listDrafts: store.listDrafts,
    beginDelivery: async (input) => { deliverTicks.push(tick); return store.beginDelivery(input); },
    completeDelivery: store.completeDelivery,
    // The probe knows the composer and it is NOT active — the exact multi-row-prompt shape
    // that used to wedge delivery behind the stuck flag.
    composerProbe: async () => ({ known: true, composerActive: false, composerTokens: [], bufferTokens: [] }),
    readinessSignals: () => buildImageDeliveryReadinessSignals(STUCK_SESSION, deps, clock.now()),
    broadcast: () => {},
    now: clock.now,
    ageAlarmMs: 10_000,
    onWaitSample: (sessionId, attachmentId, waitReason) => waitSamples.push({ sessionId, attachmentId, waitReason }),
    onAgeAlarm: (sessionId, attachmentId, details) => alarms.push({ sessionId, attachmentId, details }),
    setInterval: () => 0,
    clearInterval: () => {},
  });

  for (let i = 0; i < 300; i += 1) {
    tick += 1;
    clock.advance(1000);
    // eslint-disable-next-line no-await-in-loop -- deterministic fake-clock storm
    await reconciler._tickSessionForTest('s1');
    if (i === 0) stateAfterFirstTick = store.drafts.get('a1').state;
  }

  assert.equal(deliverTicks[0], 1, 'the FIRST tick emits the deliver attempt');
  assert.ok(deliverTicks.length >= 1);
  assert.equal(stateAfterFirstTick, 'delivery_pending', 'the draft left ready on tick 1');
  assert.equal(
    waitSamples.filter((s) => s.waitReason === 'provider_busy').length,
    0,
    'no tick of the 300-tick storm ever recorded a provider_busy wait',
  );
  // The ack lifecycle (never confirmed by this static probe) may alarm — but never as busy.
  assert.ok(alarms.every((a) => a.details.waitReason !== 'provider_busy'));
  // Diagnostics still reach the alarm: the stale flag is visible, the ledger is not busy.
  assert.ok(alarms.length >= 1, 'the unconfirmed draft raises its ack alarm');
  assert.equal(alarms[0].details.signals.providerWorking, false);
  assert.equal(alarms[0].details.signals.legacyActiveTurnOpen, true);
  assert.equal(alarms[0].details.signals.ledgerStatus, 'idle');
});
test('genuinely open ledger turn: the same storm waits provider_busy and alarms exactly once with both signals', async () => {
  const clock = fakeClock(0);
  const store = makeDraftStore([{ attachmentId: 'a1', sessionId: 's1', state: 'ready', revision: 1 }]);
  // Same stuck legacy flag, but this time the LEDGER also says the turn is open.
  const deps = readinessDeps({ hasOpenTurn: () => true, ledgerStatus: () => 'running' });
  const built = buildImageDeliveryReadinessSignals(STUCK_SESSION, deps, clock.now());
  assert.equal(built.providerWorking, true);

  const waitSamples = [];
  const alarms = [];
  const deliverTicks = [];
  let tick = 0;
  const reconciler = createImageDeliveryReconciler({
    listDrafts: store.listDrafts,
    beginDelivery: async (input) => { deliverTicks.push(tick); return store.beginDelivery(input); },
    completeDelivery: store.completeDelivery,
    composerProbe: async () => ({ known: true, composerActive: false, composerTokens: [], bufferTokens: [] }),
    readinessSignals: () => buildImageDeliveryReadinessSignals(STUCK_SESSION, deps, clock.now()),
    broadcast: () => {},
    now: clock.now,
    ageAlarmMs: 10_000,
    onWaitSample: (sessionId, attachmentId, waitReason) => waitSamples.push({ sessionId, attachmentId, waitReason }),
    onAgeAlarm: (sessionId, attachmentId, details) => alarms.push({ sessionId, attachmentId, details }),
    setInterval: () => 0,
    clearInterval: () => {},
  });

  for (let i = 0; i < 300; i += 1) {
    tick += 1;
    clock.advance(1000);
    // eslint-disable-next-line no-await-in-loop -- deterministic fake-clock storm
    await reconciler._tickSessionForTest('s1');
  }

  assert.equal(store.drafts.get('a1').state, 'ready', 'a genuinely busy provider still blocks delivery');
  assert.equal(deliverTicks.length, 0, 'no deliver attempt while the ledger says the turn is open');
  assert.equal(waitSamples.length, 300, 'every one of the 300 ticks recorded a wait');
  assert.ok(waitSamples.every((s) => s.waitReason === 'provider_busy'), 'each wait is provider_busy');
  assert.equal(alarms.length, 1, 'the age alarm fires exactly once at the threshold');
  const { details } = alarms[0];
  assert.equal(details.waitReason, 'provider_busy');
  assert.ok(details.ageMs >= 10_000 && details.ageMs <= 11_000, 'alarmed at the threshold crossing, not later');
  assert.equal(details.signals.providerWorking, true);
  assert.equal(details.signals.legacyActiveTurnOpen, true);
});
