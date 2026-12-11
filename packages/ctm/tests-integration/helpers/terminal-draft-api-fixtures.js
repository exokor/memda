'use strict';

// Fixtures extracted from tests-integration/terminal-draft-api.test.js so the test
// file stays under the file-size cap. Moved verbatim; only require paths changed.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const api = require('../../api-prompts');
const { call } = require('../../tests/helpers/terminal-draft-api-harness');
const { pathFlavor } = require('@memda/shared/platform/fs-path');

function loadDeliverImageDraftAttempt(deps) {
  const { extractFunctionSource } = require('../../tests/helpers/source-slice');
  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'image-draft-attempt-delivery.js'), 'utf8')
    .replace(/\b_deps\./g, '');
  const src = extractFunctionSource(source, '_deliverImageDraftAttempt').text;
  // Execute the production sender body with the same injected dependencies as before extraction.
  const names = ['_ownerRecovery', 'getSession', 'terminalDraftOperation', 'providerPathReferenceText',
    'providerPathPastePayload', 'restoreRuntime', 'recordSessionDiagnostic', '_attachmentTimeline',
    '_awaitRawInputSettle', '_writeLifecyclePty', '_markMeaningfulActivity', '_scheduleDeferredRestoreStart',
    'Buffer', '_imageWriteProofs', '_sessionHostOwnsLivePty',
    '_imageDeliveryAckWindowMs', '_imageWriteFailureReason', 'Date', '_runCtmDbWorkerOp', 'randomUUID',
    // Caller A: the module-scope flavor helper the sender body calls. The production module
    // spells it `pathFlavor(process.platform)` (packages/shared/platform/fs-path.js); every call site keeps
    // that behavior unless it injects its own (none needs to — the flavor is not asserted here).
    '_imagePathFlavor'];
  const values = names.map((name) => {
    if (name === '_imagePathFlavor') return deps._imagePathFlavor || (() => pathFlavor(process.platform));
    if (name === 'getSession') return deps.getSession || (id => deps.sessions.get(id));
    if (name === 'terminalDraftOperation') return { _runTerminalDraftOperation: deps._runTerminalDraftOperation };
    if (name === 'randomUUID') return require('node:crypto').randomUUID;
    // Body-only controls retain a synthetic decision; actual-funnel cases inject the real worker.
    if (name === '_runCtmDbWorkerOp') return deps[name] || (async () => ({ dispatchGranted: true, ok: true }));
    return deps[name];
  });
  return new Function(...names, `${src}\n; return _deliverImageDraftAttempt;`)(...values);
}

const { createMediaStore } = require('../../lib/media-store');
const CANCEL_RACE_PNG = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]),
  Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]),
]);

async function assertCancelledSenderDoesNotDispatch(mode) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cancel-settle-'));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let store;
  let sender;
  let writes = 0;
  try {
    store = await createMediaStore({
      dataDir, projectEntry: async () => ({ deleted: true }),
      assertDraftOwner: () => 'synthetic-owner', scheduleReconcile: fn => setImmediate(fn),
      cancelDraftDispatch: async (sessionId, requestId) => ({ dispatchCancelled: true,
        draft: (await store.listDrafts(sessionId)).find(item => item.clientRequestId === requestId) || null }),
    });
    const bridge = async (op, payload = {}) => {
      switch (op) {
        case 'create': return store.createDraft(payload);
        case 'cancel-request': return store.cancelDraftRequest(payload);
        case 'internal': return store.getDraftInternal(payload.sessionId, payload.attachmentId);
        case 'state': return store.setDraftState(payload);
        case 'delivery-begin': return store.beginDraftDelivery(payload);
        case 'delivery-complete': return store.completeDraftDelivery(payload);
        case 'purge-if-unreferenced': {
          const result = await store.purgeDraft(payload);
          return { purged: result.deleted !== false, reason: 'purged' };
        }
        case 'diagnostic': return {};
        default: throw new Error(`cancel seam: unexpected operation ${op}`);
      }
    };
    api.setTerminalDraftRunner(bridge);
    const deliver = loadDeliverImageDraftAttempt({
      _ownerRecovery: { assertAdmission() {} },
      sessions: new Map([['cancel-session', { id: 'cancel-session', ptyProcess: {} }]]),
      _runTerminalDraftOperation: bridge,
      providerPathReferenceText: value => JSON.stringify(value),
      providerPathPastePayload: value => value,
      _imagePathFlavor: () => pathFlavor(process.platform),
      restoreRuntime: { restoreStartingActive: () => false },
      recordSessionDiagnostic() {}, _attachmentTimeline: { onDeliveryBegin() {} },
      _awaitRawInputSettle: async () => {
        entered.resolve();
        await release.promise;
        return { rawInputGapMs: null, settleWaitMs: 0 };
      },
      _writeLifecyclePty: () => {
        writes += 1;
        return { posted: true, inputSeq: 1, dispatchDisposition: 'dispatch-asserted' };
      },
      _markMeaningfulActivity() {}, _scheduleDeferredRestoreStart() {}, Buffer,
      _imageWriteProofs: null, _sessionHostOwnsLivePty: () => false,
      _imageDeliveryAckWindowMs: () => 8000,
      _imageWriteFailureReason: error => String(error?.code || 'synthetic-failure'), Date,
    });
    const draft = await store.createDraft({
      sessionId: 'cancel-session', requestId: 'cancel-request', provider: 'codex', mode,
      filename: 'paste.png', mimeType: 'image/png', buffer: CANCEL_RACE_PNG,
    });
    sender = deliver('cancel-session', draft.attachmentId, 'cancel-attempt').then(
      value => ({ status: 'fulfilled', value }),
      reason => ({ status: 'rejected', reason }),
    );
    await Promise.race([
      entered.promise,
      sender.then(() => { throw new Error('sender settled before the controlled settle barrier'); }),
    ]);
    const response = await call('/api/sessions/cancel-session/image-drafts?request_id=cancel-request', { method: 'DELETE' });
    assert.equal(response.status, 200);
    assert.equal(response.body.cancelled, true);
    assert.equal(response.body.purged, true);
    assert.equal(writes, 0, 'the controlled sender is still held when cancellation is acknowledged');
    release.resolve();
    await sender;
    assert.equal(await store.getDraftInternal('cancel-session', draft.attachmentId), null);
    assert.equal(writes, 0, 'an acknowledged cancellation must not be followed by synthetic dispatch');
  } finally {
    release.resolve();
    if (sender) await sender;
    api.setTerminalDraftRunner(null);
    try { await store?.close?.(); }
    finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
  }
}

module.exports = {
  loadDeliverImageDraftAttempt,
  createMediaStore,
  CANCEL_RACE_PNG,
  assertCancelledSenderDoesNotDispatch,
};
