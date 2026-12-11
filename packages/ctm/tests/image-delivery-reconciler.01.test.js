'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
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
// --- planSessionTick: table-driven state x event x deadline ----------------------------

const NOW = 1_000_000;
const READY = { ready: true, waitReason: 'none' };
const BUSY = { ready: false, waitReason: 'provider_busy' };
function trackedMap(entries) {
  return new Map(Object.entries(entries));
}
const CASES = [
  {
    name: 'ready + readiness.ready -> deliver',
    params: { now: NOW, drafts: [{ attachmentId: 'a1', state: 'ready', revision: 1 }], readiness: READY },
    expect: [{ type: 'deliver', attachmentId: 'a1', revision: 1 }],
  },
  {
    name: 'ready + not ready -> wait with the session waitReason',
    params: { now: NOW, drafts: [{ attachmentId: 'a1', state: 'ready', revision: 1 }], readiness: { ready: false, waitReason: 'approval_open' } },
    expect: [{ type: 'wait', attachmentId: 'a1', waitReason: 'approval_open' }],
  },
  {
    name: 'ready + forceDeliverIds -> deliver even when not ready',
    params: {
      now: NOW, drafts: [{ attachmentId: 'a1', state: 'ready', revision: 3 }], readiness: BUSY,
      forceDeliverIds: new Set(['a1']),
    },
    expect: [{ type: 'deliver', attachmentId: 'a1', revision: 3, forced: true }],
  },
  {
    name: 'two ready drafts, readiness true -> only the first (ordinal order) delivers, the rest wait',
    params: {
      now: NOW,
      drafts: [{ attachmentId: 'a1', state: 'ready', revision: 1 }, { attachmentId: 'a2', state: 'ready', revision: 1 }],
      readiness: READY,
    },
    expect: [
      { type: 'deliver', attachmentId: 'a1', revision: 1 },
      { type: 'wait', attachmentId: 'a2', waitReason: 'provider_busy' },
    ],
  },
  {
    name: 'a ready draft while another is delivery_pending -> serialized, waits regardless of readiness',
    params: {
      now: NOW,
      drafts: [
        { attachmentId: 'a1', state: 'delivery_pending', revision: 1, deliveryAttemptId: 'att1' },
        { attachmentId: 'a2', state: 'ready', revision: 1 },
      ],
      readiness: READY,
      tracked: trackedMap({ a1: { attemptId: 'att1', deadlineAt: NOW + 5000, retries: 0, baselineComposerKnown: false, baselineComposerTokens: [], baselineBufferTokens: [] } }),
    },
    expect: [{ type: 'wait', attachmentId: 'a2', waitReason: 'provider_busy' }],
  },
  {
    name: 'delivery_pending untracked -> adopt with the store attemptId',
    params: {
      now: NOW,
      drafts: [{ attachmentId: 'a1', state: 'delivery_pending', revision: 2, deliveryAttemptId: 'legacy-attempt' }],
      readiness: READY,
    },
    expect: [{ type: 'adopt', attachmentId: 'a1', revision: 2, attemptId: 'legacy-attempt' }],
  },
  {
    name: 'delivery_pending tracked, before deadline, no probe evidence -> no action',
    params: {
      now: NOW,
      drafts: [{ attachmentId: 'a1', state: 'delivery_pending', revision: 1, deliveryAttemptId: 'att1' }],
      readiness: READY,
      tracked: trackedMap({ a1: { attemptId: 'att1', deadlineAt: NOW + 5000, retries: 0, baselineComposerKnown: true, baselineComposerTokens: [], baselineBufferTokens: [] } }),
      probes: new Map([['a1', { known: true, composerTokens: [], bufferTokens: [] }]]),
    },
    expect: [],
  },
  {
    name: 'delivery_pending tracked, composer probe shows the added token -> confirm',
    params: {
      now: NOW,
      drafts: [{ attachmentId: 'a1', state: 'delivery_pending', revision: 1, deliveryAttemptId: 'att1' }],
      readiness: READY,
      tracked: trackedMap({ a1: { attemptId: 'att1', deadlineAt: NOW + 5000, retries: 0, baselineComposerKnown: true, baselineComposerTokens: [], baselineBufferTokens: [] } }),
      probes: new Map([['a1', { known: true, composerTokens: ['[Image #4]'], bufferTokens: [] }]]),
    },
    expect: [{ type: 'confirm', attachmentId: 'a1', ordinal: 4, label: '[Image #4]' }],
  },
  {
    name: 'delivery_pending tracked, composer unknown this tick but BUFFER scan shows the token -> confirm (fallback)',
    params: {
      now: NOW,
      drafts: [{ attachmentId: 'a1', state: 'delivery_pending', revision: 1, deliveryAttemptId: 'att1' }],
      readiness: READY,
      tracked: trackedMap({ a1: { attemptId: 'att1', deadlineAt: NOW + 5000, retries: 0, baselineComposerKnown: true, baselineComposerTokens: [], baselineBufferTokens: [] } }),
      probes: new Map([['a1', { known: false, composerTokens: [], bufferTokens: ['[Image #4]'] }]]),
    },
    expect: [{ type: 'confirm', attachmentId: 'a1', ordinal: 4, label: '[Image #4]' }],
  },
  {
    name: 'delivery_pending tracked, deadline expired, retries < max -> retry',
    params: {
      now: NOW,
      drafts: [{ attachmentId: 'a1', state: 'delivery_pending', revision: 1, deliveryAttemptId: 'att1' }],
      readiness: READY,
      tracked: trackedMap({ a1: { attemptId: 'att1', deadlineAt: NOW - 1, retries: 0, baselineComposerKnown: true, baselineComposerTokens: [], baselineBufferTokens: [] } }),
      maxAckRetries: 1,
      evidenceEnabled: false,
    },
    expect: [{ type: 'retry', attachmentId: 'a1', revision: 1, retries: 1 }],
  },
  {
    name: 'delivery_pending tracked, deadline expired, retries >= max -> fail(ack_timeout)',
    params: {
      now: NOW,
      drafts: [{ attachmentId: 'a1', state: 'delivery_pending', revision: 1, deliveryAttemptId: 'att1' }],
      readiness: READY,
      tracked: trackedMap({ a1: { attemptId: 'att1', deadlineAt: NOW - 1, retries: 1, baselineComposerKnown: true, baselineComposerTokens: [], baselineBufferTokens: [] } }),
      maxAckRetries: 1,
      evidenceEnabled: false,
    },
    expect: [{ type: 'fail', attachmentId: 'a1', reason: 'ack_timeout' }],
  },
  {
    name: 'delivery_pending tracked, composer probe shows TWO added tokens -> confirm the lowest ordinal, marked ambiguous',
    params: {
      now: NOW,
      drafts: [{ attachmentId: 'a1', state: 'delivery_pending', revision: 1, deliveryAttemptId: 'att1' }],
      readiness: READY,
      tracked: trackedMap({ a1: { attemptId: 'att1', deadlineAt: NOW + 5000, retries: 0, baselineComposerKnown: true, baselineComposerTokens: [], baselineBufferTokens: [] } }),
      probes: new Map([['a1', { known: true, composerTokens: ['[Image #1]', '[Image #2]'], bufferTokens: [] }]]),
    },
    expect: [{ type: 'confirm', attachmentId: 'a1', ordinal: 1, label: '[Image #1]', ambiguous: true }],
  },
  {
    name: 'terminal draft state (attached) that is still tracked -> gc, no absorbing state left behind',
    params: {
      now: NOW,
      drafts: [{ attachmentId: 'a1', state: 'attached', revision: 1 }],
      readiness: READY,
      tracked: trackedMap({ a1: { attemptId: 'att1', deadlineAt: NOW + 5000, retries: 0, baselineComposerKnown: true, baselineComposerTokens: [], baselineBufferTokens: [] } }),
    },
    // 'attached' is filtered out of the reconciler's activeDrafts by the orchestrator before
    // planSessionTick ever sees it in production, but the pure function itself must still be
    // safe if a terminal-state row is ever passed in directly (defense in depth for the table).
    expect: [{ type: 'gc', attachmentId: 'a1' }],
  },
  {
    name: 'terminal draft state, untracked -> no action (never absorbs, never re-processes)',
    params: { now: NOW, drafts: [{ attachmentId: 'a1', state: 'failed', revision: 1 }], readiness: READY },
    expect: [],
  },
  {
    name: 'tracked attachment that disappeared from the draft list entirely -> gc (orphan cleanup)',
    params: {
      now: NOW,
      drafts: [],
      readiness: READY,
      tracked: trackedMap({ ghost: { attemptId: 'att1', deadlineAt: NOW + 5000, retries: 0, baselineComposerKnown: true, baselineComposerTokens: [], baselineBufferTokens: [] } }),
    },
    expect: [{ type: 'gc', attachmentId: 'ghost' }],
  },
];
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
// --- computeReadiness -------------------------------------------------------------------

test('WAIT_REASONS: composer_unknown is in the vocabulary, immediately before none', () => {
  const index = WAIT_REASONS.indexOf('composer_unknown');
  assert.ok(index >= 0, 'composer_unknown must be part of the wait-reason vocabulary');
  assert.equal(WAIT_REASONS[index + 1], 'none', 'composer_unknown sits immediately before none');
});
test('computeReadiness: ready when every blocking signal is clear', () => {
  assert.deepEqual(
    computeReadiness({
      composerKnown: true, approvalActive: false, choiceActive: false,
      restoreActive: false, providerWorking: false, resuming: false,
    }),
    { ready: true, waitReason: 'none' },
  );
});
test('computeReadiness: waitReason priority — resuming > restoring > approval > choice > busy', () => {
  const base = { composerKnown: false, approvalActive: true, choiceActive: true, restoreActive: true, providerWorking: true, resuming: true };
  assert.equal(computeReadiness(base).waitReason, 'resuming');
  assert.equal(computeReadiness({ ...base, resuming: false }).waitReason, 'restoring');
  assert.equal(computeReadiness({ ...base, resuming: false, restoreActive: false }).waitReason, 'approval_open');
  assert.equal(computeReadiness({ ...base, resuming: false, restoreActive: false, approvalActive: false }).waitReason, 'choice_open');
  assert.equal(
    computeReadiness({ ...base, resuming: false, restoreActive: false, approvalActive: false, choiceActive: false }).waitReason,
    'provider_busy',
  );
});
test('computeReadiness: composer merely unknown (no other blocker) reports composer_unknown; a known composer under a busy provider reports provider_busy', () => {
  assert.deepEqual(
    computeReadiness({ composerKnown: false, approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: false }),
    { ready: false, waitReason: 'composer_unknown' },
  );
  assert.deepEqual(
    computeReadiness({ composerKnown: true, composerActive: false, providerWorking: true }),
    { ready: false, waitReason: 'provider_busy' },
  );
});
test('computeReadiness: mid-turn escape — a busy provider with an active composer still reports ready', () => {
  const busyBase = { composerKnown: true, approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: true };
  assert.deepEqual(computeReadiness({ ...busyBase, composerActive: true }), { ready: true, waitReason: 'none' });
  assert.deepEqual(computeReadiness({ ...busyBase, composerActive: false }), { ready: false, waitReason: 'provider_busy' });
  assert.deepEqual(computeReadiness({ ...busyBase, composerActive: true, approvalActive: true }), { ready: false, waitReason: 'approval_open' });
});
test('computeReadiness: probe-derived dialog and mirror seeding are hard readiness gates', () => {
  const ready = { composerKnown: true, composerActive: true, providerWorking: false };
  assert.deepEqual(computeReadiness({ ...ready, dialogActive: true }), { ready: false, waitReason: 'choice_open' });
  assert.deepEqual(computeReadiness({ ...ready, mirrorSeeding: true }), { ready: false, waitReason: 'resuming' });
});
test('probeEvidence: only a fresh, successful, known probe can support a negative verdict', () => {
  const record = { writeMutationSeq: 10 };
  assert.equal(probeEvidence(record, { known: true, mutationSeq: 11 }), 'negative-capable');
  assert.equal(probeEvidence(record, { known: true, mutationSeq: 10 }), 'blind');
  assert.equal(probeEvidence(record, { known: true, mutationSeq: 11, missing: true }), 'blind');
  assert.equal(probeEvidence(record, { known: true, mutationSeq: 11, timedOut: true }), 'blind');
  assert.equal(probeEvidence(record, { known: false, mutationSeq: 11 }), 'blind');
  assert.equal(probeEvidence(record, { known: false, bufferTokens: ['[Image #1]'] }, true), 'confirm-capable');
});
test('planSessionTick: a blind expired observer waits, then becomes unconfirmed without retrying', () => {
  const record = {
    attemptId: 'att1', startedAt: NOW - UNCONFIRM_CEILING_MS, deadlineAt: NOW - 1,
    retries: 0, writeMutationSeq: 10, baselineComposerKnown: true,
    baselineComposerTokens: [], baselineBufferTokens: [],
  };
  const common = {
    drafts: [{ attachmentId: 'a1', state: 'delivery_pending', revision: 1 }],
    tracked: trackedMap({ a1: record }), readiness: READY,
    probes: new Map([['a1', { known: true, mutationSeq: 10, composerTokens: [], bufferTokens: [] }]]),
  };
  assert.deepEqual(planSessionTick({ ...common, now: NOW - 1 }), [{
    type: 'wait', attachmentId: 'a1', waitReason: 'ack_blind', nextDeadlineAt: NOW - 1 + BLIND_RECHECK_MS,
  }]);
  assert.deepEqual(planSessionTick({ ...common, now: NOW }), [{
    type: 'unconfirm', attachmentId: 'a1', reason: 'observer_unavailable',
  }]);
});
test('planSessionTick: fresh negative evidence preserves retry then fail behavior', () => {
  const base = {
    now: NOW,
    drafts: [{ attachmentId: 'a1', state: 'delivery_pending', revision: 1 }],
    readiness: READY,
    probes: new Map([['a1', { known: true, mutationSeq: 12, composerTokens: [], bufferTokens: [] }]]),
  };
  assert.deepEqual(planSessionTick({
    ...base,
    tracked: trackedMap({ a1: { startedAt: NOW - 20_000, deadlineAt: NOW - 1, retries: 0, writeMutationSeq: 11, baselineComposerKnown: true, baselineComposerTokens: [], baselineBufferTokens: [] } }),
    maxAckRetries: 1,
  }), [{ type: 'retry', attachmentId: 'a1', revision: 1, retries: 1 }]);
  assert.deepEqual(planSessionTick({
    ...base,
    tracked: trackedMap({ a1: { startedAt: NOW - 20_000, deadlineAt: NOW - 1, retries: 1, writeMutationSeq: 11, baselineComposerKnown: true, baselineComposerTokens: [], baselineBufferTokens: [] } }),
    maxAckRetries: 1,
  }), [{ type: 'fail', attachmentId: 'a1', reason: 'ack_timeout' }]);
});
test('planSessionTick: user retry re-arms when blind and re-pastes only with negative evidence', () => {
  const record = {
    startedAt: NOW - 20_000, deadlineAt: NOW + 5_000, retries: 0, writeMutationSeq: 7,
    baselineComposerKnown: true, baselineComposerTokens: [], baselineBufferTokens: [],
  };
  const base = {
    now: NOW,
    drafts: [{ attachmentId: 'a1', state: 'delivery_pending', revision: 1 }],
    tracked: trackedMap({ a1: record }),
    readiness: READY,
    forceDeliverIds: new Set(['a1']),
  };
  assert.deepEqual(planSessionTick({
    ...base,
    probes: new Map([['a1', { known: false, timedOut: true, mutationSeq: 7, composerTokens: [], bufferTokens: [] }]]),
  }), [{ type: 'rearm', attachmentId: 'a1', nextDeadlineAt: NOW + DEFAULT_ACK_WINDOW_MS }]);
  assert.deepEqual(planSessionTick({
    ...base,
    probes: new Map([['a1', { known: true, mutationSeq: 8, composerTokens: [], bufferTokens: [] }]]),
  }), [{ type: 'retry', attachmentId: 'a1', revision: 1, retries: 1, userAuthorized: true }]);
});
test('planSessionTick: an unconfirmed draft retro-confirms on any token sighting', () => {
  assert.deepEqual(planSessionTick({
    now: NOW,
    drafts: [{ attachmentId: 'a1', state: 'unconfirmed', revision: 1 }],
    tracked: trackedMap({ a1: {
      attemptId: 'att1', startedAt: NOW - 90_000, retroDeadlineAt: NOW + RETRO_CONFIRM_MS,
      baselineComposerKnown: true, baselineComposerTokens: [], baselineBufferTokens: [],
    } }),
    probes: new Map([['a1', { known: false, missing: true, bufferTokens: ['[Image #3]'] }]]),
  }), [{ type: 'confirm', attachmentId: 'a1', ordinal: 3, label: '[Image #3]' }]);
});
for (const { name, params, expect: expected } of CASES) {
  test(`planSessionTick: ${name}`, () => {
    const actions = planSessionTick(params);
    assert.deepEqual(actions, expected);
  });
}
test('reconciler: full happy path — ready -> deliver -> mirror confirms -> attached, publishing a canonical snapshot at each step', async () => {
  const clock = fakeClock(0);
  const store = makeDraftStore([{ attachmentId: 'a1', sessionId: 's1', state: 'ready', revision: 1 }]);
  const harness = makePublicationHarness();
  let probeTokens = [];
  const reconciler = createImageDeliveryReconciler({
    listDrafts: store.listDrafts,
    beginDelivery: store.beginDelivery,
    completeDelivery: store.completeDelivery,
    composerProbe: async () => ({ known: true, composerTokens: probeTokens, bufferTokens: [] }),
    readinessSignals: () => ({ approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: false }),
    publish: harness.publish,
    now: clock.now,
    setInterval: () => 0,
    clearInterval: () => {},
  });

  await reconciler._tickSessionForTest('s1');
  assert.equal(store.drafts.get('a1').state, 'delivery_pending');
  assert.equal(harness.messages.at(-1).message.state, 'delivery_pending');

  probeTokens = ['[Image #7]'];
  await reconciler._tickSessionForTest('s1');
  assert.equal(store.drafts.get('a1').state, 'attached');
  assert.equal(harness.messages.at(-1).message.state, 'attached');
  assert.equal(harness.messages.at(-1).message.providerOrdinal, 7);
  assert.equal(harness.messages.at(-1).message.providerLabel, '[Image #7]');
  // Every publication carries the complete canonical identity/version — never the
  // sparse {state, waitReason, providerOrdinal} patch the defect shipped.
  for (const { message } of harness.messages) {
    for (const field of ['attachmentId', 'sessionId', 'ownerHostId', 'clientRequestId', 'deliveryAttemptId',
      'submittedInputId', 'stateVersion', 'revision', 'etag', 'state', 'provider', 'mode', 'ordinal',
      'providerOrdinal', 'providerLabel', 'deliveryConfirmed', 'deliveryConfirmedAt', 'stateReason',
      'mimeType', 'previewUrl', 'editable', 'createdAt', 'updatedAt']) {
      assert.ok(Object.prototype.hasOwnProperty.call(message, field), `${field} must be published`);
    }
    assert.equal('workingPath' in message, false, 'internal store fields must never reach the wire');
  }
  assert.ok(harness.messages.at(-1).message.stateVersion > harness.messages[0].message.stateVersion,
    'the attached publication advances the real lifecycle version');
});
test('reconciler: evidence flag off restores legacy readiness despite probe dialog/seeding fields', async () => {
  const store = makeDraftStore([{ attachmentId: 'a1', sessionId: 's1', state: 'ready', revision: 1 }]);
  const reconciler = createImageDeliveryReconciler({
    listDrafts: store.listDrafts,
    beginDelivery: store.beginDelivery,
    completeDelivery: store.completeDelivery,
    composerProbe: async () => ({
      known: true, composerActive: true, composerTokens: [], bufferTokens: [],
      dialog: { active: true, kind: 'trust' }, mirrorSeeding: true,
    }),
    readinessSignals: () => ({ providerWorking: false }),
    evidenceEnabled: () => false,
    setInterval: () => 0,
    clearInterval: () => {},
  });

  await reconciler._tickSessionForTest('s1');
  assert.equal(store.drafts.get('a1').state, 'delivery_pending');
});
test('reconciler: ack timeout retries once then fails with reason ack_timeout', async () => {
  const clock = fakeClock(0);
  const store = makeDraftStore([{ attachmentId: 'a1', sessionId: 's1', state: 'ready', revision: 1 }]);
  const harness = makePublicationHarness();
  const reconciler = createImageDeliveryReconciler({
    listDrafts: store.listDrafts,
    beginDelivery: store.beginDelivery,
    completeDelivery: store.completeDelivery,
    composerProbe: async () => ({ known: true, composerTokens: [], bufferTokens: [] }), // never confirms
    readinessSignals: () => ({ approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: false }),
    publish: harness.publish,
    now: clock.now,
    ackWindowMs: 8000,
    maxAckRetries: 1,
    evidenceEnabled: () => false,
    setInterval: () => 0,
    clearInterval: () => {},
  });

  await reconciler._tickSessionForTest('s1'); // ready -> deliver
  assert.equal(store.drafts.get('a1').state, 'delivery_pending');
  const firstAttemptId = store.drafts.get('a1').deliveryAttemptId;

  clock.advance(8001);
  await reconciler._tickSessionForTest('s1'); // deadline -> retry
  assert.equal(store.drafts.get('a1').state, 'delivery_pending');
  assert.notEqual(store.drafts.get('a1').deliveryAttemptId, firstAttemptId);
  // A retry is a NEW attempt — the publication proves it by carrying the new
  // deliveryAttemptId (and a higher canonical version), not by a hand-set `retried` flag.
  assert.equal(harness.messages.at(-1).message.state, 'delivery_pending');
  assert.equal(harness.messages.at(-1).message.deliveryAttemptId, store.drafts.get('a1').deliveryAttemptId);
  assert.notEqual(harness.messages.at(-1).message.deliveryAttemptId, firstAttemptId);
  const retryPublication = harness.messages.at(-1).message;

  clock.advance(8001);
  await reconciler._tickSessionForTest('s1'); // deadline again, retries exhausted -> fail
  assert.equal(store.drafts.get('a1').state, 'failed');
  assert.equal(harness.messages.at(-1).message.state, 'failed');
  assert.equal(harness.messages.at(-1).message.stateReason, 'ack_timeout');
  // A failed mutation is published as a failure only, and it ends the attempt's write evidence.
  assert.ok(harness.messages.at(-1).message.stateVersion > retryPublication.stateVersion);
});
test('reconciler: two deliverers race — a client-driven begin wins, the reconciler adopts it instead of overwriting', async () => {
  const clock = fakeClock(0);
  const store = makeDraftStore([{ attachmentId: 'a1', sessionId: 's1', state: 'ready', revision: 1 }]);
  let probeTokens = [];
  const reconciler = createImageDeliveryReconciler({
    listDrafts: store.listDrafts,
    beginDelivery: store.beginDelivery,
    completeDelivery: store.completeDelivery,
    composerProbe: async () => ({ known: true, composerTokens: probeTokens, bufferTokens: [] }),
    readinessSignals: () => ({ approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: false }),
    publish: () => {},
    now: clock.now,
    setInterval: () => 0,
    clearInterval: () => {},
  });

  // A "client" begins delivery directly against the store, landing before the reconciler's
  // own tick sees the draft as 'ready'.
  await store.beginDelivery({ sessionId: 's1', attachmentId: 'a1', attemptId: 'client-1', expectedRevision: 1 });
  assert.equal(store.drafts.get('a1').state, 'delivery_pending');

  // The reconciler's tick must not attempt its own 'deliver' write against this fenced draft.
  await reconciler._tickSessionForTest('s1');
  assert.equal(store.drafts.get('a1').deliveryAttemptId, 'client-1', 'the reconciler did not overwrite the client attempt');

  // Next tick: the reconciler adopts the untracked delivery_pending draft under the client's
  // attemptId, then the mirror probe confirms it.
  probeTokens = ['[Image #1]'];
  await reconciler._tickSessionForTest('s1');
  assert.equal(store.drafts.get('a1').state, 'attached');
});
test('reconciler: ack ambiguity (two composer additions) still confirms — carries ackAmbiguous, no retry, exactly one beginDelivery call', async () => {
  const clock = fakeClock(0);
  const store = makeDraftStore([{ attachmentId: 'a1', sessionId: 's1', state: 'ready', revision: 1 }]);
  let writes = 0;
  const completedPayloads = [];
  let probeTokens = [];
  const reconciler = createImageDeliveryReconciler({
    listDrafts: store.listDrafts,
    beginDelivery: async (input) => { writes += 1; return store.beginDelivery(input); },
    completeDelivery: async (input) => { completedPayloads.push(input); return store.completeDelivery(input); },
    composerProbe: async () => ({ known: true, composerTokens: probeTokens, bufferTokens: [] }),
    readinessSignals: () => ({ approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: false }),
    publish: () => {},
    now: clock.now,
    setInterval: () => 0,
    clearInterval: () => {},
  });

  await reconciler._tickSessionForTest('s1'); // ready -> deliver
  assert.equal(store.drafts.get('a1').state, 'delivery_pending');

  probeTokens = ['[Image #1]', '[Image #2]']; // duplicate deliverer echo
  await reconciler._tickSessionForTest('s1');
  assert.equal(store.drafts.get('a1').state, 'attached');
  assert.equal(writes, 1, 'no retry write from the ambiguous confirm');
  assert.equal(completedPayloads.length, 1);
  assert.equal(completedPayloads[0].ackAmbiguous, true);
  assert.equal(completedPayloads[0].providerOrdinal, 1);
});
test('reconciler: a blind observer writes once, becomes unconfirmed, then retro-confirms', async () => {
  const clock = fakeClock(0);
  const store = makeDraftStore([{ attachmentId: 'a1', sessionId: 's1', state: 'ready', revision: 1 }]);
  let writes = 0;
  let tokens = [];
  const terminal = [];
  const reconciler = createImageDeliveryReconciler({
    listDrafts: store.listDrafts,
    beginDelivery: async (input) => { writes += 1; return store.beginDelivery(input); },
    completeDelivery: async (input) => { terminal.push(input.outcome); return store.completeDelivery(input); },
    composerProbe: async () => ({
      known: true, missing: false, timedOut: false, mutationSeq: 10,
      composerTokens: tokens, bufferTokens: tokens,
    }),
    readinessSignals: () => ({ providerWorking: false }),
    publish: () => {},
    now: clock.now,
    ackWindowMs: DEFAULT_ACK_WINDOW_MS,
    setInterval: () => 0,
    clearInterval: () => {},
  });

  await reconciler._tickSessionForTest('s1');
  clock.advance(UNCONFIRM_CEILING_MS + 1);
  await reconciler._tickSessionForTest('s1');
  assert.equal(store.drafts.get('a1').state, 'unconfirmed');
  assert.equal(writes, 1, 'blind observation never authorizes a duplicate PTY write');
  assert.deepEqual(terminal, ['unconfirmed']);

  tokens = ['[Image #7]'];
  await reconciler._tickSessionForTest('s1');
  assert.equal(store.drafts.get('a1').state, 'attached');
  assert.equal(writes, 1);
  assert.deepEqual(terminal, ['unconfirmed', 'attached']);
});
test('reconciler: a batch of ready drafts drains within ONE external tick call (does not wait one RECONCILE_MS timer tick per image)', async () => {
  const clock = fakeClock(0);
  const store = makeDraftStore([
    { attachmentId: 'a1', sessionId: 's1', state: 'ready', revision: 1 },
    { attachmentId: 'a2', sessionId: 's1', state: 'ready', revision: 1 },
    { attachmentId: 'a3', sessionId: 's1', state: 'ready', revision: 1 },
  ]);
  // The probe always reflects whatever token is CURRENTLY in the store's delivery-attempt
  // path -- i.e. "the paste already landed" the instant beginDelivery ran, mirroring how
  // fast a real ackDelayMs:0 fixture confirms. The interesting thing under test is not ack
  // latency, it's whether a1's confirm in round 1 lets a2 START in round 2 of the SAME tick.
  let ordinal = 0;
  const attemptTokens = new Map(); // attachmentId -> label, set right after beginDelivery
  const reconciler = createImageDeliveryReconciler({
    listDrafts: store.listDrafts,
    beginDelivery: async (args) => {
      const result = await store.beginDelivery(args);
      ordinal += 1;
      attemptTokens.set(args.attachmentId, `[Image #${ordinal}]`);
      return result;
    },
    completeDelivery: store.completeDelivery,
    composerProbe: async () => ({
      known: true, composerTokens: [...attemptTokens.values()], bufferTokens: [...attemptTokens.values()],
    }),
    readinessSignals: () => ({ approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: false }),
    publish: () => {},
    now: clock.now,
    setInterval: () => 0,
    clearInterval: () => {},
  });

  await reconciler.nudge('s1'); // one external call
  assert.deepEqual(
    ['a1', 'a2', 'a3'].map((id) => store.drafts.get(id).state),
    ['attached', 'attached', 'attached'],
    'all three drain within the single nudge, not one per external tick',
  );
});
test('reconciler: bootRecover nudges every session with a pre-existing active draft, dedupes, ignores terminal/malformed rows', async () => {
  const store = makeDraftStore([
    { attachmentId: 'a1', sessionId: 's1', state: 'ready', revision: 1 },
    { attachmentId: 'a2', sessionId: 's2', state: 'delivery_pending', revision: 1, deliveryAttemptId: 'legacy-attempt' },
    { attachmentId: 'a3', sessionId: 's3', state: 'attached', revision: 1 }, // terminal -- must not be recovered
  ]);
  const reconciler = createImageDeliveryReconciler({
    listDrafts: store.listDrafts,
    beginDelivery: store.beginDelivery,
    completeDelivery: store.completeDelivery,
    composerProbe: async () => ({ known: true, composerTokens: [], bufferTokens: [] }),
    readinessSignals: () => ({ approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: false }),
    publish: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
  });

  const recovered = await reconciler.bootRecover([
    { sessionId: 's1', state: 'ready' },
    { sessionId: 's2', state: 'delivery_pending' },
    { sessionId: 's2', state: 'delivery_pending' }, // duplicate row -- must dedupe to one nudge
    { sessionId: 's3', state: 'attached' }, // terminal -- excluded
    { sessionId: '', state: 'ready' }, // missing sessionId -- ignored
    null, // malformed row -- ignored
  ]);
  assert.deepEqual(recovered.sort(), ['s1', 's2']);

  // s1 (a fresh 'ready' draft) was picked up and delivered by its nudge's own tick (no ack
  // token in this fixture's static probe, so it lands in delivery_pending, not attached --
  // the point here is that it moved AT ALL, proving the boot sweep drove it).
  assert.equal(store.drafts.get('a1').state, 'delivery_pending');
  assert.ok(reconciler._trackedForTest('s1').has('a1'));
  // s2 was in-flight under a DIFFERENT (pre-restart) attemptId -- bootRecover's nudge must have
  // adopted it (not left it absorbing) rather than erroring or ignoring it.
  assert.equal(store.drafts.get('a2').state, 'delivery_pending');
  assert.ok(reconciler._trackedForTest('s2').has('a2'), 'adopted the pre-existing in-flight draft');
  // s3 (already terminal) was never even added to activeSessions.
  assert.equal([...reconciler._activeSessionsForTest()].includes('s3'), false);
});
test('reconciler: forceDeliver ("Deliver now") bypasses a busy readiness gate', async () => {
  const clock = fakeClock(0);
  const store = makeDraftStore([{ attachmentId: 'a1', sessionId: 's1', state: 'ready', revision: 1 }]);
  const reconciler = createImageDeliveryReconciler({
    listDrafts: store.listDrafts,
    beginDelivery: store.beginDelivery,
    completeDelivery: store.completeDelivery,
    composerProbe: async () => ({ known: false, composerTokens: [], bufferTokens: [] }),
    readinessSignals: () => ({ approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: true }), // busy
    publish: () => {},
    now: clock.now,
    setInterval: () => 0,
    clearInterval: () => {},
  });

  await reconciler._tickSessionForTest('s1');
  assert.equal(store.drafts.get('a1').state, 'ready', 'stays ready while busy');

  // forceDeliver's own nudge fires an immediate tick; await it directly instead of racing it
  // against a second explicit tick (both would otherwise contend for the same per-session
  // ticking guard).
  await reconciler.forceDeliver('s1', 'a1');
  assert.equal(store.drafts.get('a1').state, 'delivery_pending', 'forceDeliver overrides readiness');
});
test('reconciler: one session throwing on tick does not starve every other session on the same timer', async () => {
  // Regression: a broken/torn-down session (e.g. its underlying terminal disappeared between
  // nudge and the next timer tick) must not prevent healthy sessions from ever being ticked
  // again -- tickAll iterates activeSessions in insertion order, and an unhandled throw from
  // one session used to abort that whole for-of loop on EVERY subsequent timer firing.
  const clock = fakeClock(0);
  const store = makeDraftStore([
    { attachmentId: 'broken1', sessionId: 'sBroken', state: 'ready', revision: 1 },
    { attachmentId: 'ok1', sessionId: 'sOk', state: 'ready', revision: 1 },
  ]);
  let timerFn = null;
  let probeTokens = [];
  const reconciler = createImageDeliveryReconciler({
    listDrafts: (sessionId) => {
      if (sessionId === 'sBroken') throw new Error('session torn down');
      return store.listDrafts(sessionId);
    },
    beginDelivery: store.beginDelivery,
    completeDelivery: store.completeDelivery,
    composerProbe: async () => ({ known: true, composerTokens: probeTokens, bufferTokens: [] }),
    readinessSignals: () => ({ approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: false }),
    publish: () => {},
    now: clock.now,
    setInterval: (fn) => { timerFn = fn; return { id: 1 }; },
    clearInterval: () => {},
  });

  // Nudge the broken session FIRST so it is ordered ahead of the healthy one in
  // activeSessions -- this is exactly the ordering that starved every later session.
  await reconciler.nudge('sBroken').catch(() => {});
  await reconciler.nudge('sOk');
  assert.equal(store.drafts.get('ok1').state, 'delivery_pending', 'the healthy session still delivered');

  probeTokens = ['[Image #1]'];
  // Simulate the external timer firing (this is what tickAll actually runs on) -- the broken
  // session throws every time; the healthy one must still confirm.
  await timerFn();
  assert.equal(store.drafts.get('ok1').state, 'attached', 'a broken sibling session must not block this session\'s tick forever');
});
test('reconciler: idle sessions are dropped and the timer only runs while non-terminal drafts exist', async () => {
  let intervalCalls = 0;
  let clearCalls = 0;
  let probeTokens = []; // empty until AFTER delivery begins, mirroring a real paste landing
  const store = makeDraftStore([{ attachmentId: 'a1', sessionId: 's1', state: 'ready', revision: 1 }]);
  const reconciler = createImageDeliveryReconciler({
    listDrafts: store.listDrafts,
    beginDelivery: store.beginDelivery,
    completeDelivery: store.completeDelivery,
    composerProbe: async () => ({ known: true, composerTokens: probeTokens, bufferTokens: [] }),
    readinessSignals: () => ({ approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: false }),
    publish: () => {},
    setInterval: (fn) => { intervalCalls += 1; return { id: intervalCalls, fn }; },
    clearInterval: () => { clearCalls += 1; },
  });

  await reconciler.nudge('s1'); // ready -> deliver -> delivery_pending (baseline probe: no tokens yet)
  assert.equal(intervalCalls, 1, 'timer arms once a session has a non-terminal draft');
  probeTokens = ['[Image #1]']; // the paste landed
  // A tick that makes progress (confirm) runs another internal round immediately (draining a
  // batch within one external call — see the drain test above), so this single tick both
  // confirms AND notices the session is now idle, tearing the timer down in the same call.
  await reconciler._tickSessionForTest('s1');
  assert.equal(store.drafts.get('a1').state, 'attached');
  assert.equal(clearCalls, 1, 'timer is torn down once a round finds no non-terminal drafts left');
  assert.equal([...reconciler._activeSessionsForTest()].length, 0);
});
test('reconciler: dedupes repeated identical wait publications but still emits on a genuine waitReason change', async () => {
  const store = makeDraftStore([{ attachmentId: 'a1', sessionId: 's1', state: 'ready', revision: 1 }]);
  const harness = makePublicationHarness();
  let signals = { approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: true };
  const reconciler = createImageDeliveryReconciler({
    listDrafts: store.listDrafts,
    beginDelivery: store.beginDelivery,
    completeDelivery: store.completeDelivery,
    composerProbe: async () => ({ known: true, composerTokens: [], bufferTokens: [] }),
    readinessSignals: () => signals,
    publish: harness.publish,
    setInterval: () => 0,
    clearInterval: () => {},
  });

  await reconciler._tickSessionForTest('s1');
  await reconciler._tickSessionForTest('s1');
  await reconciler._tickSessionForTest('s1');
  assert.equal(harness.messages.length, 1, 'three identical provider_busy ticks in a row only publish once');
  assert.equal(harness.messages[0].message.state, 'ready');
  assert.equal(harness.messages[0].message.waitReason, 'provider_busy');
  // A pre-attempt wait: no attempt exists yet, and a pending/ready state is never write proof.
  assert.equal(harness.messages[0].message.hint.deliveryAttemptId, '');
  assert.equal('providerWriteObserved' in harness.messages[0].message.hint, false);
  assert.equal(harness.messages[0].message.hint.hintSequence, 1);

  // A genuine change (approval opens instead) must still be published even though the draft
  // is still just 'ready' -- only the IDENTICAL repeat is suppressed, not every subsequent 'wait'.
  signals = { approvalActive: true, choiceActive: false, restoreActive: false, providerWorking: false };
  await reconciler._tickSessionForTest('s1');
  assert.equal(harness.messages.length, 2, 'a genuine waitReason change still gets through');
  assert.equal(harness.messages[1].message.state, 'ready');
  assert.equal(harness.messages[1].message.waitReason, 'approval_open');
  assert.equal(harness.messages[1].message.hint.hintSequence, 2, 'ordered wait diagnostics per live attachment');
  assert.equal(harness.messages[1].message.hint.stateVersion, harness.messages[0].message.hint.stateVersion);
});
test('reconciler: never dedupes a retry against the deliver that preceded it', async () => {
  const clock = fakeClock(0);
  const store = makeDraftStore([{ attachmentId: 'a1', sessionId: 's1', state: 'ready', revision: 1 }]);
  const harness = makePublicationHarness();
  const reconciler = createImageDeliveryReconciler({
    listDrafts: store.listDrafts,
    beginDelivery: store.beginDelivery,
    completeDelivery: store.completeDelivery,
    composerProbe: async () => ({ known: true, composerTokens: [], bufferTokens: [] }), // never confirms
    readinessSignals: () => ({ approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: false }),
    publish: harness.publish,
    now: clock.now,
    ackWindowMs: 8000,
    maxAckRetries: 1,
    evidenceEnabled: () => false,
    setInterval: () => 0,
    clearInterval: () => {},
  });

  await reconciler._tickSessionForTest('s1'); // ready -> deliver: publishes delivery_pending
  clock.advance(8001);
  await reconciler._tickSessionForTest('s1'); // ack-timeout -> retry: same state, NEW attempt + version
  const deliveryPending = harness.messages.filter((entry) => entry.message.state === 'delivery_pending');
  assert.equal(deliveryPending.length, 2, 'both the initial deliver AND the retry must reach clients');
  assert.notEqual(deliveryPending[0].message.deliveryAttemptId, deliveryPending[1].message.deliveryAttemptId);
  assert.ok(deliveryPending[1].message.stateVersion > deliveryPending[0].message.stateVersion,
    'the retry carries a strictly higher canonical lifecycle version');
});
test('reconciler: DEFAULT_ACK_WINDOW_MS matches the doc default (8s)', () => {
  assert.equal(DEFAULT_ACK_WINDOW_MS, 8000);
});
// --- wait-sample attribution + age alarms --------------------------

test('reconciler: onWaitSample fires once per tick a draft spends waiting, attributing the CURRENT waitReason', async () => {
  const clock = fakeClock(0);
  const store = makeDraftStore([{ attachmentId: 'a1', sessionId: 's1', state: 'ready', revision: 1 }]);
  const samples = [];
  const reconciler = createImageDeliveryReconciler({
    listDrafts: store.listDrafts,
    beginDelivery: store.beginDelivery,
    completeDelivery: store.completeDelivery,
    composerProbe: async () => ({ known: false, composerTokens: [], bufferTokens: [] }),
    readinessSignals: () => ({ approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: true }),
    publish: () => {},
    now: clock.now,
    reconcileMs: 1000,
    onWaitSample: (sessionId, attachmentId, waitReason, elapsedMs) => samples.push({ sessionId, attachmentId, waitReason, elapsedMs }),
    setInterval: () => 0,
    clearInterval: () => {},
  });

  await reconciler._tickSessionForTest('s1');
  clock.advance(1000);
  await reconciler._tickSessionForTest('s1');
  clock.advance(1000);
  await reconciler._tickSessionForTest('s1');

  assert.equal(samples.length, 3);
  assert.equal(samples[0].waitReason, 'provider_busy');
  assert.equal(samples[0].elapsedMs, 1000, 'first sample uses reconcileMs as the approximate cadence');
  assert.equal(samples[1].elapsedMs, 1000);
  assert.equal(samples[2].elapsedMs, 1000);
});
test('reconciler: onAgeAlarm fires exactly once per attachment when it crosses ageAlarmMs, never again while it stays non-terminal', async () => {
  const clock = fakeClock(0);
  const store = makeDraftStore([{ attachmentId: 'a1', sessionId: 's1', state: 'ready', revision: 1 }]);
  const alarms = [];
  const reconciler = createImageDeliveryReconciler({
    listDrafts: store.listDrafts,
    beginDelivery: store.beginDelivery,
    completeDelivery: store.completeDelivery,
    composerProbe: async () => ({ known: false, composerTokens: [], bufferTokens: [] }),
    readinessSignals: () => ({ approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: true }),
    publish: () => {},
    now: clock.now,
    ageAlarmMs: 10_000,
    onAgeAlarm: (sessionId, attachmentId, details) => alarms.push({ sessionId, attachmentId, details }),
    setInterval: () => 0,
    clearInterval: () => {},
  });

  // A seeded stall (draft stuck 'ready' the whole time, readiness never turns true)
  // must produce an age diagnostic within <=15s of it entering the non-terminal state.
  for (let i = 0; i < 14; i += 1) {
    clock.advance(1000);
    // eslint-disable-next-line no-await-in-loop
    await reconciler._tickSessionForTest('s1');
  }
  assert.ok(alarms.length >= 1, 'age alarm must have fired by 14s (<=15s budget)');
  assert.equal(alarms[0].attachmentId, 'a1');
  assert.equal(alarms[0].sessionId, 's1');
  assert.ok(alarms[0].details.ageMs >= 10_000);
  assert.equal(alarms[0].details.state, 'ready');
  assert.equal(alarms[0].details.waitReason, 'provider_busy');
  assert.equal(alarms.length, 1, 'no repeat alarms on subsequent ticks while still stalled');
});
// A draft stalled on a BLIND probe must alarm with the honest
// wait reason (composer_unknown, not the old provider_busy catch-all) and the alarm details
// must carry the tick's signal snapshot plus the probe shape so one line explains itself.
test('reconciler: age alarm on a timed-out probe reports composer_unknown with the full signals/probe snapshot, exactly once', async () => {
  const clock = fakeClock(0);
  const store = makeDraftStore([{ attachmentId: 'a1', sessionId: 's1', state: 'ready', revision: 1 }]);
  const alarms = [];
  const reconciler = createImageDeliveryReconciler({
    listDrafts: store.listDrafts,
    beginDelivery: store.beginDelivery,
    completeDelivery: store.completeDelivery,
    // Stubbed probe: the worker never answered (client-side 2500 ms timeout) -> known:false.
    composerProbe: async () => ({
      known: false, composerActive: false, timedOut: true, missing: false,
      mutationSeq: 0, feedAgeMs: -1, composerTokens: [], bufferTokens: [],
    }),
    readinessSignals: () => ({ approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: false }),
    broadcast: () => {},
    now: clock.now,
    ageAlarmMs: 10_000,
    onAgeAlarm: (sessionId, attachmentId, details) => alarms.push({ sessionId, attachmentId, details }),
    setInterval: () => 0,
    clearInterval: () => {},
  });

  for (let i = 0; i < 12; i += 1) {
    clock.advance(1000);
    // eslint-disable-next-line no-await-in-loop -- deterministic fake-clock reconciliation
    await reconciler._tickSessionForTest('s1');
  }

  assert.equal(store.drafts.get('a1').state, 'ready', 'never delivered while the mirror is blind');
  assert.equal(alarms.length, 1, 'exactly one alarm per threshold crossing, none after');
  const { details } = alarms[0];
  assert.equal(details.waitReason, 'composer_unknown');
  assert.equal(details.signals.composerKnown, false);
  assert.equal(details.probe.timedOut, true);
  // The rest of the snapshot shape the console line and diagnostic rely on.
  assert.equal(details.signals.providerWorking, false);
  assert.equal(details.signals.composerActive, false);
  assert.equal(details.probe.known, false);
  assert.equal(details.probe.missing, false);
});
// The server.js console line is a source contract — it must name every
// readiness signal and probe field so the next incident is diagnosable from ONE log line.
test('server.js AGE ALARM console line names every readiness signal and probe field (source contract)', () => {
  const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = serverSource.indexOf('[image-delivery-reconciler] AGE ALARM');
  assert.ok(start >= 0, 'server.js must keep the AGE ALARM console.warn line');
  const end = serverSource.indexOf("recordSessionDiagnostic(sessionId, 'image-draft-age-alarm'", start);
  assert.ok(end > start, 'the image-draft-age-alarm diagnostic record must follow the console line');
  const consoleLine = serverSource.slice(start, end);
  for (const key of [
    'composerKnown=',
    'composerActive=',
    'providerWorking=',
    'ledgerStatus=',
    'legacyActiveTurnOpen=',
    'probe.timedOut=',
    'probe.missing=',
    'probe.feedAgeMs=',
  ]) {
    assert.ok(consoleLine.includes(key), `AGE ALARM template must contain ${key}`);
  }
  // The diagnostic payload itself is unchanged: the (now nested) details spread as-is.
  const recordCall = serverSource.slice(end, end + 300).replace(/\s+/g, ' ');
  assert.ok(
    recordCall.includes("recordSessionDiagnostic(sessionId, 'image-draft-age-alarm', { attachmentId, ...details })"),
    'recordSessionDiagnostic keeps spreading the details unchanged',
  );
});
