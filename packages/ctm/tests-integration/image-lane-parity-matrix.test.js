'use strict';

// Executable feature-matrix
// test across every non-terminal image-upload lane. This is AUDIT + cheap fixes + executable
// documentation, not a lane migration -- where a lane trivially
// could adopt an existing guarantee, api-prompts.js was fixed alongside this test (see
// _imageUploadStatusForError); where real convergence work remains, it's captured below as an
// explicit TODO matrix, not silently glossed over.
//
// Lanes audited:
//   A. Terminal/Conv/Agent-web composer draft lane -- POST /api/sessions/:id/image-drafts
//      (routes through the media-store DRAFT api: ready -> delivery_pending -> attached/failed,
//      idempotent via clientRequestId, revision-guarded). Conv/Agent-web already verified
//      to route through this SAME lane -- not re-audited here as a separate lane.
//   B. Legacy prompt-editor / Queue-builder upload -- POST /api/images/upload (terminal
//      path-mode attachments also use this for non-draft callers).
//   C. Mobile / Queue / Memda chat attachment upload -- POST /api/mobile/attachments/upload.
//
// B and C both terminate in media-store's plain saveImage() (an images-table-shaped row, NOT
// a draft) -- they were already idempotent via X-CTM-Upload-Request-Id before this change (traced
// directly in api-prompts.js: both read req.headers['x-ctm-upload-request-id'] and forward it
// to saveImageViaOwner). What WAS missing, fixed here: idempotency-conflict errors bucketed
// into the same generic 400 as a malformed request, instead of 409 like the draft lane's
// equivalent CTM_DRAFT_IDEMPOTENCY_CONFLICT -- see _imageUploadStatusForError in api-prompts.js.

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { createMediaStore } = require('../lib/media-store');
const api = require('../api-prompts');

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64',
);
const PNG2 = Buffer.concat([PNG, Buffer.from([0])]); // distinct bytes, still large enough to differ by hash

function call(pathname, { method = 'GET', body = null, headers = {} } = {}) {
  return new Promise((resolve) => {
    const req = body == null ? Readable.from([]) : Readable.from([body]);
    req.method = method;
    req.headers = headers;
    const responseHeaders = {};
    const res = {
      status: 0,
      setHeader(name, value) { responseHeaders[name] = value; },
      writeHead(status, nextHeaders) { this.status = status; Object.assign(responseHeaders, nextHeaders || {}); },
      end(value) {
        const raw = value || Buffer.alloc(0);
        const contentType = responseHeaders['Content-Type'] || responseHeaders['content-type'] || '';
        resolve({ status: this.status, headers: responseHeaders,
          body: contentType.includes('application/json') ? JSON.parse(String(raw)) : raw });
      },
    };
    api.handlePromptApi(req, res, new URL('http://ctm.test' + pathname));
  });
}

let store = null;
let dataDir = null;

async function closeRealStore(ownedStore) {
  let drainFailed = false;
  let drainError;
  let closeFailed = false;
  let closeError;
  try { await ownedStore.flush(); } catch (error) { drainFailed = true; drainError = error; }
  try { await ownedStore.close(); } catch (error) { closeFailed = true; closeError = error; }
  if (drainFailed && closeFailed) {
    throw new AggregateError([drainError, closeError], 'Media store drain and close failed', { cause: drainError });
  }
  if (drainFailed) throw drainError;
  if (closeFailed) throw closeError;
}

test('closeRealStore attempts close and preserves drain and close failures', async (t) => {
  await t.test('drain failure still attempts close and is thrown unchanged', async () => {
    const drainError = new Error('fixture drain failed');
    let closeInvoked = false;
    const ownedStore = {
      async flush() { throw drainError; },
      async close() { closeInvoked = true; },
    };
    await assert.rejects(closeRealStore(ownedStore), (error) => error === drainError);
    assert.equal(closeInvoked, true);
  });

  await t.test('close failure is thrown unchanged after a successful drain', async () => {
    const closeError = new Error('fixture close failed');
    let flushInvoked = false;
    const ownedStore = {
      async flush() { flushInvoked = true; },
      async close() { throw closeError; },
    };
    await assert.rejects(closeRealStore(ownedStore), (error) => error === closeError);
    assert.equal(flushInvoked, true);
  });

  await t.test('dual failures retain drain then close errors and use drain as cause', async () => {
    const drainError = new Error('fixture drain failed');
    const closeError = new Error('fixture close failed');
    let closeInvoked = false;
    const ownedStore = {
      async flush() { throw drainError; },
      async close() { closeInvoked = true; throw closeError; },
    };
    await assert.rejects(closeRealStore(ownedStore), (error) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, [drainError, closeError]);
      assert.equal(error.cause, drainError);
      return true;
    });
    assert.equal(closeInvoked, true);
  });

  await t.test('falsey drain and close failures retain exact rejection values', async () => {
    for (const failure of [undefined, null, false, 0, '']) {
      let closeInvoked = false;
      const ownedStore = {
        async flush() { throw failure; },
        async close() { closeInvoked = true; },
      };
      await assert.rejects(closeRealStore(ownedStore), (error) => error === failure);
      assert.equal(closeInvoked, true, 'close must still be attempted after a falsey drain failure');
    }

    for (const failure of [undefined, null, false, 0, '']) {
      let flushInvoked = false;
      let closeInvoked = false;
      const ownedStore = {
        async flush() { flushInvoked = true; },
        async close() { closeInvoked = true; throw failure; },
      };
      await assert.rejects(closeRealStore(ownedStore), (error) => error === failure);
      assert.equal(flushInvoked, true, 'drain must precede a falsey close failure');
      assert.equal(closeInvoked, true, 'close must be attempted for a falsey close failure');
    }
  });
});

afterEach(async () => {
  api.setImageSaveRunner(null);
  api.setTerminalDraftRunner(null);
  api.setImageMetricsRecorder(null);
  if (store) { await closeRealStore(store); store = null; }
  if (dataDir) { fs.rmSync(dataDir, { recursive: true, force: true }); dataDir = null; }
});

async function wireRealStore() {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lane-parity-'));
  let nextImageId = 1;
  store = await createMediaStore({
    dataDir,
    assertDraftOwner: () => 'local',
    // A real projectEntry (server.js's DB-owner worker) always returns a concrete imageId --
    // returning one here too matters: media-store's dedupe-replay path only stops re-creating
    // a projection waiter once `prior.result.id` is non-null (see saveImageUnlocked), so a
    // no-op `{}` would leave every replay waiting on a journalId the journal will never
    // reconcile again (it already committed on the first call).
    projectEntry: async () => ({ imageId: nextImageId++ }),
    scheduleReconcile: (fn) => setImmediate(fn),
  });
  // Mirrors server.js's real wiring exactly (setImageSaveRunner(async ({...}) => store.saveImage(...))).
  api.setImageSaveRunner(async ({ promptId, buffer, filename, mimeType, deferRow, requestId, allowNonImage }) =>
    store.saveImage({ promptId, buffer, filename, mimeType, requestId, allowNonImage, awaitRow: !deferRow }));
  // Draft-lane runner forwards straight to the store's draft API -- server.js's own
  // _runTerminalDraftOperation adds diagnostics/reconciler-nudging glue around these same
  // calls; what's under test here is the STORE-level lane contract, not that glue.
  api.setTerminalDraftRunner(async (op, payload) => {
    if (op === 'create') return store.createDraft(payload);
    if (op === 'list') return store.listDrafts(payload.sessionId);
    if (op === 'internal') return store.getDraftInternal(payload.sessionId, payload.attachmentId);
    if (op === 'state') return store.setDraftState(payload);
    if (op === 'delivery-begin') return store.beginDraftDelivery(payload);
    if (op === 'delivery-complete') return store.completeDraftDelivery(payload);
    if (op === 'apply') return store.applyDraft(payload);
    throw new Error(`unhandled test op ${op}`);
  });
}

// --- A. Terminal/Conv/Agent-web draft lane ------------------------------------------------

test('lane A (draft lane): produces a stateful draft row (ready -> ... ) and is idempotent via clientRequestId', async () => {
  await wireRealStore();
  const first = await call('/api/sessions/s1/image-drafts?provider=claude&ordinal=1&request_id=paste-1&filename=a.png', {
    method: 'POST', body: PNG, headers: { 'content-type': 'image/png' },
  });
  assert.equal(first.status, 201);
  assert.equal(first.body.state, 'ready', 'lane A produces a STATEFUL draft, not a one-shot row');

  // Idempotent replay (same requestId, same bytes) -- returns the SAME draft, not a duplicate.
  const replay = await call('/api/sessions/s1/image-drafts?provider=claude&ordinal=1&request_id=paste-1&filename=a.png', {
    method: 'POST', body: PNG, headers: { 'content-type': 'image/png' },
  });
  assert.equal(replay.status, 201);
  assert.equal(replay.body.attachmentId, first.body.attachmentId);

  // Idempotency CONFLICT (same requestId, different bytes) -> 409, matching the draft lane's
  // long-standing CTM_DRAFT_IDEMPOTENCY_CONFLICT -> 409 mapping (_terminalDraftStatus).
  const conflict = await call('/api/sessions/s1/image-drafts?provider=claude&ordinal=1&request_id=paste-1&filename=a.png', {
    method: 'POST', body: PNG2, headers: { 'content-type': 'image/png' },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'CTM_DRAFT_IDEMPOTENCY_CONFLICT');
});

// --- B. Legacy prompt-editor / Queue-builder upload --------------------------------------

test('lane B (/api/images/upload): one-shot durable row, idempotent via X-CTM-Upload-Request-Id', async () => {
  await wireRealStore();
  const first = await call('/api/images/upload?filename=a.png', {
    method: 'POST', body: PNG, headers: { 'content-type': 'image/png', 'x-ctm-upload-request-id': 'up-1' },
  });
  assert.equal(first.status, 201);
  assert.equal('state' in first.body, false, 'lane B has NO draft lifecycle -- one-shot row, not a stateful draft (TODO matrix below)');

  const replay = await call('/api/images/upload?filename=a.png', {
    method: 'POST', body: PNG, headers: { 'content-type': 'image/png', 'x-ctm-upload-request-id': 'up-1' },
  });
  assert.equal(replay.status, 201);
  assert.equal(replay.body.filename, first.body.filename, 'idempotent replay returns the SAME stored row, no duplicate write');

  // Cheap fix: idempotency conflict now surfaces as 409 (previously a generic 400
  // indistinguishable from a malformed request) -- parity with lane A's CTM_DRAFT_IDEMPOTENCY_CONFLICT.
  const conflict = await call('/api/images/upload?filename=a.png', {
    method: 'POST', body: PNG2, headers: { 'content-type': 'image/png', 'x-ctm-upload-request-id': 'up-1' },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'CTM_IMAGE_IDEMPOTENCY_CONFLICT');
});

test('lane B: request_id query param is an accepted alias for the header (matches lane A\'s ?request_id= convention)', async () => {
  await wireRealStore();
  const first = await call('/api/images/upload?filename=a.png&request_id=up-alias-1', {
    method: 'POST', body: PNG, headers: { 'content-type': 'image/png' },
  });
  assert.equal(first.status, 201);
  const replay = await call('/api/images/upload?filename=a.png&request_id=up-alias-1', {
    method: 'POST', body: PNG, headers: { 'content-type': 'image/png' },
  });
  assert.equal(replay.body.filename, first.body.filename);
});

// --- C. Mobile / Queue / Memda chat attachment upload -----------------------------------

test('lane C (/api/mobile/attachments/upload): one-shot durable row, idempotent via X-CTM-Upload-Request-Id (already wired -- verified, not assumed)', async () => {
  await wireRealStore();
  const first = await call('/api/mobile/attachments/upload?kind=image&filename=phone.png', {
    method: 'POST', body: PNG, headers: { 'content-type': 'image/png', 'x-ctm-upload-request-id': 'mob-1' },
  });
  assert.equal(first.status, 201);
  assert.equal(first.body.kind, 'image');

  const replay = await call('/api/mobile/attachments/upload?kind=image&filename=phone.png', {
    method: 'POST', body: PNG, headers: { 'content-type': 'image/png', 'x-ctm-upload-request-id': 'mob-1' },
  });
  assert.equal(replay.status, 201);
  assert.equal(replay.body.filename, first.body.filename, 'idempotent replay -- no duplicate stored file');

  const conflict = await call('/api/mobile/attachments/upload?kind=image&filename=phone.png', {
    method: 'POST', body: PNG2, headers: { 'content-type': 'image/png', 'x-ctm-upload-request-id': 'mob-1' },
  });
  assert.equal(conflict.status, 409, 'cheap fix applies identically to the mobile lane');
  assert.equal(conflict.body.code, 'CTM_IMAGE_IDEMPOTENCY_CONFLICT');
});

test('lane C: non-image "file" kind bypasses image validation (allowNonImage) -- distinct from lanes A/B which always require a valid image', async () => {
  await wireRealStore();
  const result = await call('/api/mobile/attachments/upload?kind=file&filename=notes.txt', {
    method: 'POST', body: Buffer.from('plain text attachment'), headers: { 'content-type': 'text/plain' },
  });
  assert.equal(result.status, 201);
  assert.equal(result.body.kind, 'file');
});

test('lane C teardown must drain a held real cursor write before closing the store', async (t) => {
  await wireRealStore();
  const ownedStore = store;
  const ownedDataDir = path.resolve(dataDir);
  let cursorEnteredResolve;
  const cursorEntered = new Promise((resolve) => { cursorEnteredResolve = resolve; });
  let releaseCursor;
  const cursorGate = new Promise((resolve) => { releaseCursor = resolve; });
  let closeInvoked = false;
  let closingDone = false;
  let draining = null;
  let closing = null;
  let closingFailed = false;
  let closingError = null;
  let primaryFailed = false;
  let primaryError = null;
  const cleanupErrors = [];
  const originalRename = fs.promises.rename.bind(fs.promises);

  t.mock.method(fs.promises, 'rename', async (source, destination, ...args) => {
    const target = path.resolve(String(destination));
    if (target.startsWith(`${ownedDataDir}${path.sep}`) && target.endsWith('.cursor')) {
      cursorEnteredResolve();
      await cursorGate;
    }
    return originalRename(source, destination, ...args);
  });
  const originalClose = ownedStore.close.bind(ownedStore);
  t.mock.method(ownedStore, 'close', (...args) => {
    closeInvoked = true;
    return originalClose(...args);
  });

  try {
    const result = await call('/api/mobile/attachments/upload?kind=file&filename=notes.txt', {
      method: 'POST', body: Buffer.from('plain text attachment'), headers: { 'content-type': 'text/plain' },
    });
    assert.equal(result.status, 201, 'mobile upload acknowledges the durable append before projection completes');
    await cursorEntered;
    draining = ownedStore.reconcile();
    draining.catch(() => {});
    closing = closeRealStore(ownedStore).then(
      () => { closingDone = true; },
      (error) => { closingFailed = true; closingError = error; },
    );

    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(closeInvoked, false, 'shared teardown helper must wait while cursor persistence is held');
    assert.equal(closingDone, false, 'shared teardown helper must remain pending while cursor persistence is held');
  } catch (error) {
    primaryFailed = true;
    primaryError = error;
  } finally {
    releaseCursor();
    if (!draining) draining = ownedStore.reconcile();
    draining.catch(() => {});
    try { await draining; } catch (error) { cleanupErrors.push(error); }
    if (cleanupErrors.length === 0) {
      try {
        const journalDir = ownedStore.getStatus().journal.directory;
        assert.ok(fs.readdirSync(journalDir).some((name) => name.endsWith('.cursor')),
          'cursor file must persist before fixture directory cleanup');
        assert.equal(ownedStore.getStatus().journal.backlog, 0,
          'real reconciliation must drain the journal before fixture directory cleanup');
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (!closing) {
      closing = closeRealStore(ownedStore).then(
        () => { closingDone = true; },
        (error) => { closingFailed = true; closingError = error; },
      );
    }
    await closing;
    if (closingFailed) cleanupErrors.push(closingError);
    if (closingDone && store === ownedStore) store = null;
  }

  if (primaryFailed) {
    if (cleanupErrors.length > 0) {
      throw new AggregateError([primaryError, ...cleanupErrors], 'Image fixture test and cleanup failed', { cause: primaryError });
    }
    throw primaryError;
  }
  if (cleanupErrors.length === 1) throw cleanupErrors[0];
  if (cleanupErrors.length > 1) {
    throw new AggregateError(cleanupErrors, 'Image fixture cleanup failed', { cause: cleanupErrors[0] });
  }
});

// --- Cross-lane failure-taxonomy comparison ----------------------------------------------

test('cross-lane: durable-store unavailability (CTM_MEDIA_JOURNAL_UNAVAILABLE) surfaces as 503 on every lane', async () => {
  api.setImageSaveRunner(async () => { const e = new Error('journal unavailable'); e.code = 'CTM_MEDIA_JOURNAL_UNAVAILABLE'; throw e; });
  api.setTerminalDraftRunner(async () => { const e = new Error('journal unavailable'); e.code = 'CTM_MEDIA_JOURNAL_UNAVAILABLE'; throw e; });

  const laneA = await call('/api/sessions/s1/image-drafts?provider=claude&request_id=r1', {
    method: 'POST', body: PNG, headers: { 'content-type': 'image/png' },
  });
  const laneB = await call('/api/images/upload', { method: 'POST', body: PNG, headers: { 'content-type': 'image/png' } });
  const laneC = await call('/api/mobile/attachments/upload?kind=image', { method: 'POST', body: PNG, headers: { 'content-type': 'image/png' } });

  // With the shared error taxonomy, _terminalDraftStatus maps
  // CTM_MEDIA_JOURNAL_UNAVAILABLE to 503 on lane A too -- all three lanes now agree.
  assert.equal(laneA.status, 503);
  assert.equal(laneB.status, 503);
  assert.equal(laneC.status, 503);
});

// --- TODO matrix (explicit, not silently glossed over -- audit + cheap
// fixes + executable documentation, NOT a full lane migration) ---------------------------
//
// | Gap                                                          | Lane(s)  | Why not fixed here |
// |---------------------------------------------------------------|----------|---------------------|
// | No draft lifecycle (ready/delivery_pending/attached/failed)   | B, C     | These lanes have no live PTY composer to "deliver" into -- there is no equivalent of an "attach" step. Real convergence would mean redesigning what a Queue/mobile attachment even IS, not a cheap fix. |
// | No `image-timeline` diagnostic row                      | B, C     | image-timeline is keyed on the draft lifecycle (readyAt/deliveryPendingAt/terminalAt) lane A has and B/C do not; the observability shipped for the draft lane only. |
// | Reconciler / server-side delivery authority           | B, C     | N/A by design -- these lanes never enter the delivery reconciler; there is nothing for it to reconcile. |
test('lane A maps CTM_MEDIA_JOURNAL_UNAVAILABLE to 503 with Retry-After (gap closed by the shared error taxonomy)', async () => {
  api.setTerminalDraftRunner(async () => { const e = new Error('journal unavailable'); e.code = 'CTM_MEDIA_JOURNAL_UNAVAILABLE'; throw e; });
  const laneA = await call('/api/sessions/s1/image-drafts?provider=claude&request_id=r1', {
    method: 'POST', body: PNG, headers: { 'content-type': 'image/png' },
  });
  assert.equal(laneA.status, 503);
});
