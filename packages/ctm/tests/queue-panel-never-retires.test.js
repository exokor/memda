'use strict';
// The Queue Builder
// (desktop client) never retires an unsent item as failed. A failed/blocked/
// needs_attention send lands the item back on 'pending' (with `lastAttempt`
// describing what happened, for display only) so "Send Next" scans it again;
// each item keeps ONE submission identity (`_submissionClientMessageId`)
// across retries, minted lazily and reused, only replaced when the text is
// edited. Source-gate style (see tests/queue-panel-honesty.test.js): these
// assert on the actual source of the qp* helpers and the reconcile module
// rather than re-implementing them.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { webcrypto } = require('node:crypto');
const { extractFunctionSource } = require('./helpers/source-slice.js');
const PrivateStateScope = require('../public/js/private-state-scope');
const RootPrivateStateRuntime = require('../public/js/root-private-state-runtime');
const RootQueueBuilderLifetime = require('../public/js/root-queue-builder-lifetime');

const ROOT = path.join(__dirname, '..');
const dashboard = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const queueSubmissionReconcile = require('../public/js/queue-panel-submission-reconcile');

function extractFunction(name) {
  return extractFunctionSource(dashboard, name, { kind: 'function' }).text;
}

const qpItemStatusSrc = extractFunction('qpItemStatus');
const qpItemIsPendingSrc = extractFunction('qpItemIsPending');
const qpItemIsQueuedSrc = extractFunction('qpItemIsQueued');
const qpHasAcceptedQueueItemsSrc = extractFunction('qpHasAcceptedQueueItems');
const qpItemClientMessageIdSrc = extractFunction('qpItemClientMessageId');
const qpSetItemStatusSrc2 = extractFunction('qpSetItemStatus');
const qpStatusTimestampSrc2 = extractFunction('qpStatusTimestamp');
const resendQpItemSrc = extractFunction('resendQpItem');
const saveQpEditSrc = extractFunction('saveQpEdit');
const qpCreateItemIdSrc = extractFunction('qpCreateItemId');
const qpStatusTimestampSrc = extractFunction('qpStatusTimestamp');
const qpEnsureItemMetadataSrc = extractFunction('qpEnsureItemMetadata');
const qpSetItemStatusSrc = extractFunction('qpSetItemStatus');
const qpNormalizeUnresolvedAfterReloadSrc = extractFunction('qpNormalizeUnresolvedAfterReload');
const qpReconcilePersistedSubmissionItemsSrc = extractFunction('qpReconcilePersistedSubmissionItems');
const isQpDraftLoadCurrentSrc = extractFunction('isQpDraftLoadCurrent');

function createQueueReloadOwnerFixture(sessionId) {
  const values = new Map();
  const storage = {
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
  const owner = { authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId: 'queue-reload-owner', ownerGeneration: 1 };
  const rawFetch = async url => url === '/api/auth/identity'
    ? { ok: true, status: 200, json: async () => ({ ok: true, auth: owner, manifest: { ok: true, instanceId: 'queue-reload-test-instance', identity: { instanceId: 'queue-reload-test-instance' } } }) }
    : { ok: true, status: 200, json: async () => ({ auth: owner }) };
  const window = { location: { origin: 'https://queue-reload-test.example' }, crypto: webcrypto,
    localStorage: storage, console, clearTimeout };
  const desktopAccess = { prepareDesktopAccess: async () => ({ mode: 'owner' }),
    getRawFetch: () => rawFetch, isMutationBlocked: () => false };
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({ window, desktopAccess, scopeApi: PrivateStateScope });
  window.CTMRootPrivateAccess = runtime.createAccessFacade();
  const sessions = new Map([[sessionId, { id: sessionId, owner: 'queue-reload' }]]);
  return { window, runtime, sessions };
}

function loadQpItemIsPending() {
  return new Function(`${qpItemStatusSrc}\n${qpItemIsPendingSrc}\nreturn qpItemIsPending;`)();
}

function loadQpItemClientMessageId() {
  return new Function(`${qpItemClientMessageIdSrc}\nreturn qpItemClientMessageId;`)();
}

// Builds the REAL scanPending + qpHasAcceptedQueueItems
// decision (the exact branch sendQueueFromPanel uses at its "no pending items"
// fallthrough) against a REAL qpItems array, so a regression in qpItemIsPending's
// exclusion list fails this the same way it broke Memda's Send Next.
function loadSendNextDecision(items) {
  const factory = new Function(
    'initialItems',
    `
    ${qpItemStatusSrc}
    ${qpItemIsPendingSrc}
    ${qpItemIsQueuedSrc}
    let qpItems = initialItems;
    ${qpHasAcceptedQueueItemsSrc}
    const scanPending = (list) => (Array.isArray(list) ? list : []).filter(item => item && (qpItemIsPending(item) || item._forceResend));
    const pendingItems = scanPending(qpItems);
    if (pendingItems.length === 0) {
      return qpHasAcceptedQueueItems() ? 'advanceQpAcceptedQueue' : 'noop';
    }
    return 'sendPending';
    `
  );
  return factory(items);
}

// Builds the REAL reload sequence (qpEnsureItemMetadata -> the diagnostics
// cross-check -> qpNormalizeUnresolvedAfterReload) with stubbed I/O, so a
// regression in any one of those three functions -- or in their ORDER --
// fails this file, not just a unit in isolation. `qpItems` is real module
// state in index.html (qpReconcilePersistedSubmissionItems/
// qpNormalizeUnresolvedAfterReload both close over it rather than taking it
// as a parameter), so the harness declares the same module-scope variable
// and exposes it via a getter.
async function loadReloadSequence({ items, fetchImpl, saveQpDraftImpl } = {}) {
  const sessionId = 'session-1';
  const seq = 0;
  const owners = createQueueReloadOwnerFixture(sessionId);
  assert.ok(await owners.runtime.prepare(), 'reload fixtures use a genuine prepared Root owner');
  const state = { token: 'test-token', sessions: owners.sessions };
  const lifetime = RootQueueBuilderLifetime.createRootQueueBuilderLifetime({
    window: owners.window, getAccess: () => owners.window.CTMRootPrivateAccess,
    sessions: state.sessions, getView: () => ({ sessionId, seq }), getToken: () => state.token,
  });
  const factory = new Function(
    'window', 'fetch', 'state', 'saveQpDraft', 'initialItems', 'qpDraftLifetime', 'sessionId', 'seq',
    `
    ${isQpDraftLoadCurrentSrc}
    let qpItemIdCounter = 0;
    ${qpCreateItemIdSrc}
    ${qpStatusTimestampSrc}
    ${qpEnsureItemMetadataSrc}
    ${qpSetItemStatusSrc}
    ${qpItemStatusSrc}
    ${qpNormalizeUnresolvedAfterReloadSrc}
    let qpItems = initialItems.map(qpEnsureItemMetadata);
    ${qpReconcilePersistedSubmissionItemsSrc}
    return {
      get items() { return qpItems; },
      qpReconcilePersistedSubmissionItems,
      qpNormalizeUnresolvedAfterReload: () => qpNormalizeUnresolvedAfterReload(qpItems),
    };
    `
  );
  const window_ = { ...owners.window, TerminalQueueAttachments: { hydrate: () => {} }, QueuePanelSubmissionReconcile: queueSubmissionReconcile, ClientErrors: { report: () => {} } };
  const saveQpDraft = saveQpDraftImpl || (async () => {});
  const subject = factory(window_, fetchImpl, state, saveQpDraft, items, lifetime, sessionId, seq);
  return { get items() { return subject.items; },
    qpReconcilePersistedSubmissionItems: subject.qpReconcilePersistedSubmissionItems,
    qpNormalizeUnresolvedAfterReload: subject.qpNormalizeUnresolvedAfterReload,
    cleanup: () => owners.runtime.invalidate() };
}

// ---- reconcile: a failed/blocked/needs_attention send is never terminal ----

test('reconcile of a blocked frame lands the item back on pending with lastAttempt recorded', () => {
  const items = [{ id: 'i1', status: 'confirming', _submissionClientMessageId: 'sub-1' }];
  const result = queueSubmissionReconcile.reconcileSubmissionStatus(items, {
    itemId: 'i1', clientMessageId: 'sub-1',
    status: 'blocked', retryable: true, message: 'm',
  });
  assert.equal(result.changed, true);
  assert.equal(items[0].status, 'pending');
  assert.equal(items[0].lastAttempt.outcome, 'blocked');
  assert.equal(items[0].lastAttempt.message, 'm');
  assert.equal(items[0].lastAttempt.retryable, true);
  assert.equal(typeof items[0].lastAttempt.at, 'number');
});

test('reconcile of a failed frame lands the item back on pending with lastAttempt recorded', () => {
  const items = [{ id: 'i1', status: 'confirming', _submissionClientMessageId: 'sub-1' }];
  queueSubmissionReconcile.reconcileSubmissionStatus(items, {
    itemId: 'i1', clientMessageId: 'sub-1',
    status: 'failed', retryable: true, message: 'm',
  });
  assert.equal(items[0].status, 'pending');
  assert.equal(items[0].lastAttempt.outcome, 'failed');
  assert.equal(items[0].lastAttempt.message, 'm');
  assert.equal(items[0].lastAttempt.retryable, true);
  assert.equal(typeof items[0].lastAttempt.at, 'number');
});

test('reconcile of a needs_attention frame with retryable false still lands on pending, not a stuck failed state', () => {
  const items = [{ id: 'i1', status: 'confirming', _submissionClientMessageId: 'sub-1' }];
  queueSubmissionReconcile.reconcileSubmissionStatus(items, {
    itemId: 'i1', clientMessageId: 'sub-1',
    status: 'needs_attention', retryable: false, message: 'm',
  });
  assert.equal(items[0].status, 'pending');
  assert.equal(items[0].lastAttempt.outcome, 'needs_attention');
  assert.equal(items[0].lastAttempt.message, 'm');
  assert.equal(items[0].lastAttempt.retryable, false);
  assert.equal(typeof items[0].lastAttempt.at, 'number');
});

test('reconcile of a sent frame sets sent and removes lastAttempt', () => {
  const items = [{
    id: 'i1', status: 'pending', _submissionClientMessageId: 'sub-1',
    lastAttempt: { at: 1, outcome: 'blocked', message: 'm', retryable: true },
  }];
  const result = queueSubmissionReconcile.reconcileSubmissionStatus(items, {
    itemId: 'i1', clientMessageId: 'sub-1', status: 'sent',
  });
  assert.equal(result.changed, true);
  assert.equal(items[0].status, 'sent');
  assert.equal(Object.prototype.hasOwnProperty.call(items[0], 'lastAttempt'), false);
});

test('a blocked frame for an already-sent item is a no-op (sent is the only terminal state)', () => {
  const items = [{ id: 'i1', status: 'sent', _submissionClientMessageId: 'sub-1' }];
  const before = { ...items[0] };
  const result = queueSubmissionReconcile.reconcileSubmissionStatus(items, {
    itemId: 'i1', clientMessageId: 'sub-1',
    status: 'blocked', retryable: true, message: 'm',
  });
  assert.equal(result.changed, false);
  assert.deepEqual(items[0], before);
});

// ---- qpItemIsPending truth table: Send Next must scan everything not settled ----

test('qpItemIsPending truth table', () => {
  const qpItemIsPending = loadQpItemIsPending();
  const casesTrue = ['pending', 'failed', 'needs_attention'];
  // 'queued' moved here from casesTrue -- it is
  // syncQpItemsFromQueueState's marker that a Memda server-queue item is
  // ALREADY accepted by the durable queue, not an unsent draft. Counting it
  // as pending made Send Next re-scan and re-POST it via /api/queues instead
  // of reaching advanceQpAcceptedQueue's /api/queues/:id/next.
  const casesFalse = ['sent', 'skipped', 'sending', 'confirming', 'queued'];
  for (const status of casesTrue) {
    assert.equal(qpItemIsPending({ status }), true, `${status} must be pending-like`);
  }
  for (const status of casesFalse) {
    assert.equal(qpItemIsPending({ status }), false, `${status} must NOT be pending-like`);
  }
});

// With one 'queued' Memda item and no other pending items, Send Next's
// scanPending() must come back empty so the fallthrough reaches
// advanceQpAcceptedQueue -- not re-drive the whole queue via /api/queues.
test('with one queued Memda item and no pending items, Send Next reaches advanceQpAcceptedQueue', () => {
  const decision = loadSendNextDecision([{ id: 'i1', status: 'queued', _submissionClientMessageId: 'sub-1' }]);
  assert.equal(decision, 'advanceQpAcceptedQueue');
});

test('a queued item mixed with a real pending item still sends the pending one first', () => {
  const decision = loadSendNextDecision([
    { id: 'i1', status: 'queued', _submissionClientMessageId: 'sub-1' },
    { id: 'i2', status: 'pending' },
  ]);
  assert.equal(decision, 'sendPending');
});

// ---- id stability: one submission identity per item across retries ----

test('two sends of the same item reuse _submissionClientMessageId', () => {
  const qpItemClientMessageId = loadQpItemClientMessageId();
  const item = {};
  const first = qpItemClientMessageId(item);
  assert.ok(first, 'a client message id must be minted');
  const second = qpItemClientMessageId(item);
  assert.equal(second, first, 'a second call must reuse the same id, not mint a fresh one');
  assert.equal(item._submissionClientMessageId, first);
});

// ---- The reload sequence must not race the diagnostics cross-check ----
//
// qpEnsureItemMetadata used to normalize 'confirming'/'sending' to 'pending'
// BEFORE qpReconcilePersistedSubmissionItems ran -- which only looks at items
// still literally 'confirming'/'queued', so the normalization made the cross-
// check unreachable: a message the server actually delivered just before the
// reload would get resent by Send Next as a duplicate. The fix moves the
// fallback to AFTER the cross-check (qpNormalizeUnresolvedAfterReload), so
// only items the server could NOT resolve fall back to pending.

test('reload sequence: a message the server reports sent stays sent, never resent', async t => {
  const items = [{ id: 'i1', status: 'confirming', _submissionClientMessageId: 'sub-1' }];
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({ submissions: [{ clientMessageId: 'sub-1', status: 'sent', updated_at: 500 }] }),
  });
  const seq = await loadReloadSequence({ items, fetchImpl });
  t.after(() => seq.cleanup());
  await seq.qpReconcilePersistedSubmissionItems('session-1', 0);
  seq.qpNormalizeUnresolvedAfterReload();
  assert.equal(seq.items[0].status, 'sent');
});

test('reload sequence: no server record for a confirming item falls back to pending with a reload lastAttempt', async t => {
  const items = [{ id: 'i1', status: 'confirming', _submissionClientMessageId: 'sub-1' }];
  const fetchImpl = async () => ({ ok: true, json: async () => ({ submissions: [] }) });
  const seq = await loadReloadSequence({ items, fetchImpl });
  t.after(() => seq.cleanup());
  await seq.qpReconcilePersistedSubmissionItems('session-1', 0);
  seq.qpNormalizeUnresolvedAfterReload();
  assert.equal(seq.items[0].status, 'pending');
  assert.equal(seq.items[0].lastAttempt.outcome, 'unknown_after_reload');
  assert.equal(seq.items[0].lastAttempt.message, 'CTM could not confirm this send before the reload.');
});

// 'sending' is the SERVER-QUEUE MIRROR's own in-flight
// marker (syncQpItemsFromQueueState reflecting the server's own queue-item
// status), never something the manual send branch writes -- unlike
// 'confirming', it is not a client-local transient state that goes stale
// once the send call that owned it is gone. Resetting it to 'pending' on
// reload would make Send Next re-POST a duplicate of something the server
// itself is still actively delivering. Neither the diagnostics cross-check
// nor the reload fallback touches it.
test('reload sequence: a "sending" item (server-queue mirror) is left alone, never reset to pending', async t => {
  const items = [{ id: 'i1', status: 'sending', _submissionClientMessageId: 'sub-1' }];
  const fetchImpl = async () => { throw new Error('must not be called for a sending item'); };
  const seq = await loadReloadSequence({ items, fetchImpl });
  t.after(() => seq.cleanup());
  await seq.qpReconcilePersistedSubmissionItems('session-1', 0);
  seq.qpNormalizeUnresolvedAfterReload();
  assert.equal(seq.items[0].status, 'sending');
  assert.equal(Object.prototype.hasOwnProperty.call(seq.items[0], 'lastAttempt'), false);
});

test('editing the text deletes the old submission id and lastAttempt so a fresh identity is minted next send', () => {
  // Source-gate (saveQpEdit is DOM-driven and not cleanly extractable for direct
  // execution -- see tests/queue-panel-honesty.test.js for the same pattern):
  // assert the actual committed-edit branch deletes both fields before resetting
  // to pending, whenever the saved text differs from the item's prior text.
  assert.match(
    saveQpEditSrc,
    /textChanged[\s\S]{0,600}delete item\._submissionClientMessageId/,
    'saving an edit with changed text must delete _submissionClientMessageId'
  );
  assert.match(
    saveQpEditSrc,
    /textChanged[\s\S]{0,700}delete item\.lastAttempt/,
    'saving an edit with changed text must delete lastAttempt'
  );
  assert.match(
    saveQpEditSrc,
    /textChanged[\s\S]{0,760}qpSetItemStatus\(item, ?'pending'\)/,
    'saving an edit with changed text must reset status to pending regardless of prior status'
  );
});

test('the resend wrapper delegates to the owner-fenced lifetime action', () => {
  assert.match(resendQpItemSrc, /qpDraftLifetime\.resendItem\(idx/);
  assert.match(resendQpItemSrc, /send: sendQueueFromPanel/);
});

// When the reconcile module's
// terminalState returns null for the manual send's result status (an
// unmapped/dismissed outcome, not sent/blocked/failed/needs_attention), the
// item must still come back to 'pending' with a lastAttempt -- not sit on
// 'confirming' (excluded from Send Next) until a reload.
const sendQueueFromPanelSrc = extractFunction('sendQueueFromPanel');

test('an unrecognized manual-send result status still returns the item to pending, never stranded on confirming', () => {
  // Source-gate: sendQueueFromPanel itself (DOM/fetch-driven, not cleanly
  // executable end to end) must carry the actual strand-guard, not just a
  // reimplementation of it in this test.
  assert.match(sendQueueFromPanelSrc, /!reconciled && liveItem && qpItemStatus\(liveItem\) === 'confirming'/,
    'the manual-send branch must guard against an unmapped reconcile result stranding the item on confirming');
  assert.match(sendQueueFromPanelSrc, /qpSetItemStatus\(liveItem, 'pending', Date\.now\(\)\)/);

  const item = { id: 'i1', status: 'confirming', _submissionClientMessageId: 'sub-1' };
  const liveItems = [item];
  const result = { status: 'dismissed', message: 'user dismissed the composer', retryable: false };
  // Mirrors sendQueueFromPanel's manual branch: reconcile first (returns
  // unchanged for an unmapped status), then the strand-guard.
  const reconciled = queueSubmissionReconcile.reconcileSubmissionStatus([item], {
    itemId: item.id, clientMessageId: 'sub-1',
    status: result.status, retryable: result.retryable, message: result.message,
  }).changed;
  assert.equal(reconciled, false, 'an unmapped status must leave the reconcile module with nothing to change');

  const qpItemStatus = new Function(`${qpItemStatusSrc}\nreturn qpItemStatus;`)();
  const qpSetItemStatus = new Function(`${qpStatusTimestampSrc2}\n${qpSetItemStatusSrc2}\nreturn qpSetItemStatus;`)();
  const liveItem = liveItems.find(candidate => candidate.id === item.id);
  if (!reconciled && liveItem && qpItemStatus(liveItem) === 'confirming') {
    if (qpSetItemStatus(liveItem, 'pending', Date.now())) {
      liveItem.lastAttempt = {
        at: Date.now(),
        outcome: result.status,
        message: result.message,
        retryable: result.retryable === true,
      };
    }
  }
  assert.equal(item.status, 'pending');
  assert.equal(item.lastAttempt.outcome, 'dismissed');
});
