'use strict';
const S = require('../state');
const createRoot = require('../parts/01-create-root');
const ifElse = require('../parts/02-if-else');
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');



test('upload-cancel dismissal returns the actual DELETE cleanup completion to its caller', async t => {
  for (const status of ['uploading', 'materializing']) await t.test(status + ' row', async t => {
    const h = await createRoot.createRootDraftDeleteHarness(t);
    const { row, uploadSignal } = ifElse.addCancelableDraftRow(h, { clientId: 'client-cancel', status });
    const capture = ifElse.captureRemovalPromise(h);
    let uploadAborts = 0;
    uploadSignal.addEventListener('abort', () => { uploadAborts += 1; });
    let pending = null;
    let focused = null;
    let settlement = null;
    let settled = false;
    try {
      pending = h.browser.dismissDraft('same-id', row);
      // Before awaiting anything, track settlement and attach the keyboard caller's real
      // continuation: the focus transfer is keyed to the dismissal result.
      settlement = Promise.resolve(pending).then(() => { settled = true; });
      focused = Promise.resolve(pending).then(result => {
        h.browser.focusAfter('same-id', 'adjacent', result, h.contextA);
        return result;
      });
      await h.entered;
      assert.equal(capture.calls, 1, 'the real removal owns the cancel cleanup');
      assert.equal(pending, capture.promise,
        'dismiss forwards the removal promise itself rather than a discarded acceptance literal');
      assert.equal(settled, false, 'completion is still pending while the DELETE response is held');
      assert.equal(h.contextA.draft.attachments.includes(row), true, 'the row is retained until cleanup completes');
      assert.deepEqual(h.effects, { render: 0, metric: 0, release: 0 });
      assert.deepEqual(h.metricEvents, [], 'no success metric is recorded before the DELETE settles');
      assert.equal(h.extra.focus, 0, 'focus must not move before the DELETE settles');
      assert.equal(uploadSignal.aborted, true, 'the cancel path aborts the exact upload controller');
      assert.equal(uploadAborts, 1, 'the upload abort event fires once');
      assert.equal(h.requests.length, 1);
      const request = h.requests[0];
      const url = new URL(request.url, 'https://draft.test');
      assert.equal(url.pathname, '/api/sessions/same-id/image-drafts');
      assert.equal(url.searchParams.get('request_id'), 'client-cancel');
      assert.equal(url.searchParams.get('purge'), '1');
      assert.equal(url.searchParams.get('token'), 'root-A-token');
      assert.equal(request.options.method, 'DELETE');
      const deleteSignal = h.readFetchSignal();
      assert.notEqual(deleteSignal, uploadSignal, 'the DELETE carries its own signal, distinct from the aborted upload');
      assert.equal(deleteSignal.aborted, false);
      h.resolveResponse({ ok: true, status: 200 });
      assert.equal(await pending, true, 'the caller observes the real cleanup result');
      assert.equal(await focused, true, 'the keyboard continuation observes the same result');
      assert.equal(capture.promise, pending, 'both callers joined the one cleanup completion');
      assert.equal(settled, true);
      assert.equal(h.contextA.draft.attachments.includes(row), false, 'the cancelled row is removed once cleanup completes');
      assert.deepEqual(h.effects, { render: 1, metric: 1, release: 1 });
      assert.deepEqual(h.metricEvents, ['upload_cancelled'], 'exactly one success metric is recorded');
      assert.equal(h.extra.focus, 1, 'exactly one adjacent focus transfer happens after the DELETE settles');
    } finally {
      h.resolveResponse({ ok: true, status: 200 });
      await ifElse.joinHeldPromises(pending, capture.promise, focused, settlement);
    }
  });
});

test('upload-cancel refusal reports false and keeps its retryable local row', async t => {
  for (const status of ['uploading', 'materializing']) await t.test(status + ' row HTTP 409', async t => {
    const h = await createRoot.createRootDraftDeleteHarness(t);
    const { row, uploadSignal } = ifElse.addCancelableDraftRow(h, { status });
    const capture = ifElse.captureRemovalPromise(h);
    let pending = null;
    let focused = null;
    try {
      pending = h.browser.dismissDraft('same-id', row);
      focused = Promise.resolve(pending).then(result => {
        h.browser.focusAfter('same-id', 'adjacent', result, h.contextA);
        return result;
      });
      await h.entered;
      h.resolveResponse({ ok: false, status: 409 });
      assert.equal(await pending, false, 'a refused cancel is not a completed cleanup');
      assert.equal(await focused, false);
      assert.equal(h.contextA.draft.attachments.includes(row), true, 'the row survives a refused cancel');
      assert.equal(h.effects.release, 0, 'no upload source is released for a refused cancel');
      assert.equal(h.effects.render, 1, 'the existing cleanup-failure render remains');
      assert.equal(h.effects.metric, 1, 'the existing cleanup-failure metric remains');
      assert.deepEqual(h.metricEvents, ['provider_delete_cleanup_failed']);
      assert.equal(h.metricEvents.includes('upload_cancelled'), false, 'a refusal is never a cancellation success');
      assert.equal(h.warnings.length, 1, 'the existing cleanup-failure warning remains');
      assert.equal(h.extra.focus, 0, 'a refused cancel never moves keyboard focus');
      assert.equal(uploadSignal.aborted, true, 'the upload is still aborted before the refused DELETE');
      assert.equal(h.requests.length, 1, 'HTTP 409 is deliberately nonretryable');
    } finally {
      h.resolveResponse({ ok: false, status: 409 });
      await ifElse.joinHeldPromises(pending, capture.promise, focused);
    }
  });
});

test('upload-cancel completion writes nothing into a replacement root', async t => {
  const h = await createRoot.createRootDraftDeleteHarness(t);
  const { row } = ifElse.addCancelableDraftRow(h, { status: 'uploading' });
  const capture = ifElse.captureRemovalPromise(h);
  let pending = null;
  let focused = null;
  try {
    pending = h.browser.dismissDraft('same-id', row);
    focused = Promise.resolve(pending).then(result => {
      h.browser.focusAfter('same-id', 'adjacent', result, h.contextA);
      return result;
    });
    await h.entered;
    const deleteSignal = h.readFetchSignal();
    h.replaceWithB();
    h.resolveResponse({ ok: true, status: 200 });
    assert.equal(await pending, false, 'a late DELETE is not success for the retired root');
    assert.equal(await focused, false);
    assert.equal(deleteSignal.aborted, true, 'the retiring lifetime aborts the actual DELETE signal');
    assert.equal(h.contextA.draft.attachments.includes(row), true, 'the retired draft is never mutated');
    assert.deepEqual(h.effects, { render: 0, metric: 0, release: 0 });
    assert.deepEqual(h.metricEvents, [], 'a late response records no metric in the replacement root');
    assert.equal(h.extra.toast, 0);
    assert.equal(h.extra.focus, 0);
    assert.equal(h.sessions.get('same-id')._terminalAttachmentDraft.attachments.length, 0,
      'the replacement root holds no mutation from the retired cancel');
  } finally {
    h.resolveResponse({ ok: true, status: 200 });
    await ifElse.joinHeldPromises(pending, capture.promise, focused);
  }
});

test('upload-cancel refuses ineligible rows synchronously without touching the transport', async t => {
  const ineligible = [
    ['a missing attachment', () => undefined],
    ['a ready row', h => h.attachment],
    ['an attached row', h => { h.attachment.status = 'attached'; return h.attachment; }],
    ['a failed row', h => { h.attachment.status = 'failed'; return h.attachment; }],
  ];
  for (const [name, select] of ineligible) await t.test(name, async t => {
    const h = await createRoot.createRootDraftDeleteHarness(t);
    const controller = new AbortController();
    h.attachment._uploadAbortController = controller;
    const capture = ifElse.captureRemovalPromise(h);
    const result = h.browser.cancelUpload('same-id', select(h));
    assert.equal(result, false, 'an ineligible cancel entry is refused synchronously');
    assert.equal(capture.calls, 0, 'the real removal is never reached for an ineligible row');
    assert.equal(h.effects.render, 0);
    assert.equal(h.requests.length, 0, 'no HTTP request is made for an ineligible cancel');
    assert.equal(controller.signal.aborted, false, 'an ineligible cancel never aborts the upload');
  });
});

test('upload-cancel contains a throwing abort and still returns the real owned cleanup completion', async t => {
  for (const status of ['uploading', 'materializing']) await t.test(status + ' row with a throwing abort', async t => {
    const h = await createRoot.createRootDraftDeleteHarness(t);
    const { row } = ifElse.addCancelableDraftRow(h, { status });
    row._uploadAbortController = { abort() { throw new Error('abort exploded'); } };
    const capture = ifElse.captureRemovalPromise(h);
    let pending = null;
    let focused = null;
    try {
      pending = h.browser.cancelUpload('same-id', row);
      focused = Promise.resolve(pending).then(result => {
        h.browser.focusAfter('same-id', 'adjacent', result, h.contextA);
        return result;
      });
      await h.entered;
      assert.equal(capture.calls, 1, 'a throwing abort is contained and the real cleanup still runs');
      assert.equal(pending, capture.promise, 'the caller receives the exact cleanup completion');
      h.resolveResponse({ ok: true, status: 200 });
      assert.equal(await pending, true);
      assert.equal(await focused, true);
      assert.equal(h.contextA.draft.attachments.includes(row), false);
      assert.deepEqual(h.effects, { render: 1, metric: 1, release: 1 });
      assert.deepEqual(h.metricEvents, ['upload_cancelled']);
      assert.equal(h.extra.focus, 1);
    } finally {
      h.resolveResponse({ ok: true, status: 200 });
      await ifElse.joinHeldPromises(pending, capture.promise, focused);
    }
  });
});

test('draft DELETE permits a current orphan cleanup but never invents a missing root owner', async t => {
  await t.test('a detached upload receipt is intentionally no longer a draft member', async t => {
    const h = await createRoot.createRootDraftDeleteHarness(t);
    S.TerminalAttachmentDraft.removeAttachment(h.contextA.draft, h.attachment.clientId);
    h.resolveResponse({ ok: true, status: 200 });
    assert.equal(await h.browser.deleteDraft('same-id', { ...h.attachment }, { purge: true }), true);
    assert.equal(h.requests.length, 1);
    assert.equal(new URL(h.requests[0].url, 'https://draft.test').searchParams.get('purge'), '1');
    assert.deepEqual(h.effects, { render: 0, metric: 0, release: 0 });
  });
  await t.test('a live undispatched local row needs no HTTP request', async t => {
    const h = await createRoot.createRootDraftDeleteHarness(t);
    h.attachment.attachmentId = '';
    assert.equal(await h.browser.deleteDraft('same-id', h.attachment), true);
    assert.equal(h.requests.length, 0);
    h.sessionA._terminalAttachmentDraftContext = null;
    assert.equal(await h.browser.deleteDraft('same-id', h.attachment), false);
    assert.equal(h.requests.length, 0);
  });
});

test('draft failed-discard stops its own continuation when the root is replaced during cleanup', async t => {
  const h = await createRoot.createRootDraftDeleteHarness(t);
  S.TerminalAttachmentDraft.markFailed(h.contextA.draft, h.attachment.clientId, 'fixture failure');
  const next = S.TerminalAttachmentDraft.addUploading(h.contextA.draft, {
    clientId: 'client-next', attachmentId: 'server-next', etag: 'etag-next', mode: 'path',
  });
  S.TerminalAttachmentDraft.markFailed(h.contextA.draft, next.clientId, 'fixture failure');
  const pending = h.browser.discardFailed('same-id', { userAuthorized: true });
  await h.entered;
  assert.equal(h.effects.release, 1, 'explicit discard releases its first local row before cleanup');
  h.replaceWithB();
  h.resolveResponse({ ok: true, status: 200 });
  const discarded = await pending;
  assert.equal(discarded.length, 1);
  assert.equal(h.contextA.draft.attachments.includes(next), true);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.effects, { render: 0, metric: 0, release: 1 });
  assert.equal(h.extra.diagnostic, 0);
});

test('draft dismissal toast and keyboard focus never act for a retired root context', async t => {
  const h = await createRoot.createRootDraftDeleteHarness(t);
  h.attachment.status = 'attached';
  const pending = h.browser.dismissDraft('same-id', h.attachment);
  await h.entered;
  h.replaceWithB();
  h.resolveResponse({ ok: true, status: 200 });
  assert.equal(await pending, false);
  await Promise.resolve();
  assert.equal(h.extra.toast, 0);
  h.browser.focusAfter('same-id', 'adjacent', true, h.contextA);
  assert.equal(h.extra.focus, 0);
  const current = h.sessions.get('same-id')._terminalAttachmentDraftContext;
  h.browser.focusAfter('same-id', 'adjacent', true, current);
  assert.equal(h.extra.focus, 1, 'the live keyboard focus-transfer purpose remains');
});

test('a live detach preserves its existing composer reminder toast', async t => {
  const h = await createRoot.createRootDraftDeleteHarness(t);
  h.attachment.status = 'attached';
  h.resolveResponse({ ok: true, status: 200 });
  assert.equal(await h.browser.dismissDraft('same-id', h.attachment), true);
  assert.deepEqual(h.effects, { render: 1, metric: 1, release: 1 });
  assert.equal(h.extra.toast, 1);
});

test('a completed live detach does not toast if its caller root retires before the toast continuation', async t => {
  const h = await createRoot.createRootDraftDeleteHarness(t);
  h.attachment.status = 'attached';
  const originalRemove = h.browser._terminalRemoveDraftAttachment;
  h.browser._terminalRemoveDraftAttachment = (...args) => originalRemove(...args).then(result => {
    assert.equal(result, true, 'the real removal completes under its original live owner');
    h.replaceWithB();
    return result;
  });
  h.resolveResponse({ ok: true, status: 200 });
  assert.equal(await h.browser.dismissDraft('same-id', h.attachment), true);
  assert.deepEqual(h.effects, { render: 1, metric: 1, release: 1 });
  assert.equal(h.extra.toast, 0, 'a later caller continuation cannot act for the retired root');
});

test('keyboard dismissal focus is bound to its captured context, not just a reused session id', async t => {
  const h = await createRoot.createRootDraftDeleteHarness(t);
  const current = h.replaceWithB();
  h.browser.focusAfter('same-id', 'adjacent', true, h.contextA);
  assert.equal(h.extra.focus, 0);
  h.browser.focusAfter('same-id', 'adjacent', true, current);
  assert.equal(h.extra.focus, 1, 'the live focus-transfer behavior is preserved');
});

test('draft DELETE requires its own factory context binding, not only another live context shape', async t => {
  const h = await createRoot.createRootDraftDeleteHarness(t);
  const other = S.RootDraftLifetime.createRootDraftLifetime({
    access: h.fixture.runtime.createAccessFacade(), sessions: h.sessions, setTimeout, clearTimeout,
  });
  const foreign = other.createDraft('same-id', h.sessionA, () => h.contextA.draft);
  t.after(() => other.retire(foreign));
  assert.notEqual(foreign, h.contextA);
  assert.equal(h.lifetime.current(foreign), true,
    'the existing generic lifetime shape check is not a request-registration ownership check');
  let fetches = 0;
  const result = await h.lifetime.deleteServerDraft({ id: 'same-id', attachment: h.attachment,
    context: foreign, token: '', retry: async () => { fetches += 1; return { ok: true, status: 200 }; } });
  assert.equal(result, false);
  assert.equal(fetches, 0);
});

test('draft DELETE refuses null transport results and rechecks ownership after request finalization', async t => {
  await t.test('a missing response is not a successful deletion', async t => {
    const h = await createRoot.createRootDraftDeleteHarness(t);
    assert.equal(await h.lifetime.deleteServerDraft({ id: 'same-id', attachment: h.attachment,
      context: h.contextA, token: '', retry: async () => null }), false);
  });
  await t.test('the root may retire after response validation but before request finalization', async t => {
    const h = await createRoot.createRootDraftDeleteHarness(t);
    const response = { status: 200, get ok() {
      queueMicrotask(() => h.lifetime.retire(h.contextA));
      return true;
    } };
    assert.equal(await h.lifetime.deleteServerDraft({ id: 'same-id', attachment: h.attachment,
      context: h.contextA, token: '', retry: async () => response }), false);
    assert.equal(h.lifetime.current(h.contextA), false);
  });
});

test('draft DELETE caller pins the actual captured lifetime instance even when session and draft shapes survive', async t => {
  const h = await createRoot.createRootDraftDeleteHarness(t);
  const pending = h.browser.removeDraft('same-id', h.attachment, 'fixture-removed');
  await h.entered;
  const replacement = S.RootDraftLifetime.createRootDraftLifetime({
    access: h.fixture.runtime.createAccessFacade(), sessions: h.sessions, setTimeout, clearTimeout,
  });
  const context = replacement.createDraft('same-id', h.sessionA, () => h.contextA.draft);
  h.sessionA._terminalAttachmentDraftContext = context;
  h.browser._terminalRootDraftLifetime = replacement;
  t.after(() => replacement.retire(context));
  assert.equal(h.lifetime.current(h.contextA), true,
    'the old generic shape remains live, so the caller must also pin its factory instance');
  h.resolveResponse({ ok: true, status: 200 });
  assert.equal(await pending, false);
  assert.deepEqual(h.effects, { render: 0, metric: 0, release: 0 });
});

test('root draft lifetime pins the genuine lease, exact session and exact draft while owning requests and timer zero', async () => {
  const fixture = createRoot.createRootRuntimeFixture();
  let createCount = 0;
  const deniedSessions = new Map();
  const inert = S.RootDraftLifetime.createRootDraftLifetime({
    access: fixture.runtime.createAccessFacade(), sessions: deniedSessions,
    setTimeout: () => { throw new Error('constructor or denied scope scheduled work'); },
    clearTimeout() {},
  });
  assert.equal(inert.createDraft('missing', {}, () => { createCount += 1; return {}; }), null);
  assert.equal(createCount, 0, 'missing session is denied before private draft creation');

  const leaseA = await fixture.runtime.prepare();
  const sessionA = {};
  const sessions = new Map([['same-id', sessionA]]);
  const timers = [];
  const cleared = [];
  const lifetime = S.RootDraftLifetime.createRootDraftLifetime({
    access: fixture.runtime.createAccessFacade(), sessions,
    setTimeout: callback => { timers.push(callback); return 0; },
    clearTimeout: handle => cleared.push(handle),
  });
  const contextA = lifetime.createDraft('same-id', sessionA, () => ({ attachments: [] }));
  assert.ok(contextA);
  assert.equal(lifetime.current(contextA), true);
  let fired = 0;
  lifetime.schedule(contextA, 'recovery', () => { fired += 1; }, 1000);
  assert.equal(timers.length, 1);
  const sessionB = { _terminalAttachmentDraft: { attachments: [] } };
  sessions.set('same-id', sessionB);
  assert.equal(lifetime.current(contextA), false, 'same id does not transfer A ownership to a new session object');
  timers[0]();
  assert.equal(fired, 0, 'stale callback does not run');

  sessions.set('same-id', sessionA);
  const nextDraft = { attachments: [] };
  sessionA._terminalAttachmentDraft = nextDraft;
  assert.equal(lifetime.current(contextA), false, 'replacing the draft revokes its old context');
  sessionA._terminalAttachmentDraft = contextA.draft;
  const abortContext = lifetime.capture('same-id', sessionA, contextA.draft);
  lifetime.schedule(abortContext, 'recovery', () => { fired += 1; }, 1000);
  const request = lifetime.request(abortContext, signal => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  }));
  fixture.runtime.invalidate();
  await request.catch(() => null);
  assert.equal(lifetime.current(abortContext), false);
  assert.deepEqual(cleared, [0], 'lease disposal clears the owned zero-valued timer');
  assert.notEqual(leaseA, null);
});

// A versioned list restore that names the local request must
// be ADOPTED onto that row instead of being re-created as a second `server_` chip, and a stale
// (lower-version) row can never replace the newer adopted state.
test('list restore adopting a versioned row joins the local request and rejects a stale version', async () => {
  const fixture = createRoot.createRootRuntimeFixture();
  await fixture.runtime.prepare();
  const sessions = new Map();
  const session = {};
  sessions.set('same-id', session);
  const lifetime = S.RootDraftLifetime.createRootDraftLifetime({
    access: fixture.runtime.createAccessFacade(), sessions, setTimeout, clearTimeout,
    Draft: S.TerminalAttachmentDraft,
  });
  const context = lifetime.createDraft('same-id', session, () => S.TerminalAttachmentDraft.createDraft());
  const attachment = S.TerminalAttachmentDraft.addUploading(context.draft, {
    clientId: 'client-A', ownerHostId: 'root-owner-host',
  });
  const row = {
    provider: "codex", mode: "token", submittedInputId: "", deliveryConfirmed: false, deliveryConfirmedAt: "", stateReason: "", mimeType: "image/png", editable: true, updatedAt: "2026-10-14T00:00:00.000Z", revision: 1, etag: "etag-fixture",
    attachmentId: 'server-image-A', sessionId: 'same-id', clientRequestId: 'client-A',
    ownerHostId: 'root-owner-host',
    deliveryAttemptId: 'attempt-1', stateVersion: 3, state: 'attached', ordinal: 11,
    providerOrdinal: 11, providerLabel: '[Image #11]', previewUrl: '/api/image-preview',
    createdAt: '2026-10-10T00:00:00.000Z',
  };
  const attachAfter = lifetime.mergeServerSnapshot(context, [row], 'tok', S.TerminalAttachmentDraft);
  assert.deepEqual(attachAfter, [], 'an attached row is never scheduled for a native attach');
  assert.equal(context.draft.attachments.length, 1, 'no duplicate server_ chip for the matching request');
  assert.equal(attachment.clientId, 'client-A');
  assert.equal(attachment.attachmentId, 'server-image-A');
  assert.equal(attachment.status, 'attached');
  assert.equal(attachment.providerOrdinal, 11);
  assert.match(attachment.previewUrl, /token=tok$/);

  // A delayed older list body cannot roll the row back.
  lifetime.mergeServerSnapshot(context, [{
    ...row, state: 'ready', stateVersion: 1, providerOrdinal: null, providerLabel: '',
  }], 'tok', S.TerminalAttachmentDraft);
  assert.equal(attachment.status, 'attached');
  assert.equal(attachment.stateVersion, 3);

  // An unrelated server row with no local request still materializes exactly once.
  lifetime.mergeServerSnapshot(context, [{
    provider: "codex", mode: "token", submittedInputId: "", deliveryConfirmed: false, deliveryConfirmedAt: "", stateReason: "", mimeType: "image/png", editable: true, updatedAt: "2026-10-14T00:00:00.000Z", revision: 1, etag: "etag-fixture", providerOrdinal: null, providerLabel: "",
    attachmentId: 'server-image-B', sessionId: 'same-id', ownerHostId: 'root-owner-host',
    clientRequestId: 'server-request-B', deliveryAttemptId: '',
    stateVersion: 2, state: 'ready', ordinal: 12, previewUrl: '/api/image-preview-b',
    createdAt: '2026-10-10T00:00:01.000Z',
  }], 'tok', S.TerminalAttachmentDraft);
  assert.equal(context.draft.attachments.length, 2);
  assert.equal(context.draft.attachments[1].clientId, 'server_server-image-B');
  assert.equal(context.draft.attachments[1].status, 'ready');
  fixture.runtime.invalidate();
});

// The normalization contract: the ACTUAL upload path (`_terminalUploadPastedImage`) must carry the
// complete raw server projection through to the verified completion, which then adopts it (versioned
// HTTP with no WebSocket publication involved). Display preview decoration stays local.
test('upload normalization preserves the complete versioned projection and finish adopts it', async () => {
  const fixture = createRoot.createRootRuntimeFixture();
  await fixture.runtime.prepare();
  const sessions = new Map();
  const session = {};
  sessions.set('same-id', session);
  const lifetime = S.RootDraftLifetime.createRootDraftLifetime({
    access: fixture.runtime.createAccessFacade(), sessions, setTimeout, clearTimeout,
    Draft: S.TerminalAttachmentDraft,
    continuityKey: () => 'scope-continuity-hash',
  });
  const context = lifetime.createDraft('same-id', session, () => S.TerminalAttachmentDraft.createDraft());
  const serverBody = {
    attachmentId: 'server-image-A', sessionId: 'same-id', clientRequestId: 'client-A',
    ownerHostId: 'root-owner-host', deliveryAttemptId: 'attempt-1', stateVersion: 6, state: 'attached',
    revision: 6, etag: 'etag-6', provider: 'claude', providerOrdinal: 11, providerLabel: '[Image #11]',
    submittedInputId: '', stateReason: '', deliveryConfirmed: true, deliveryConfirmedAt: '2026-10-10T00:00:02.000Z',
    mimeType: 'image/png', editable: true, previewUrl: '/api/image-preview', mode: 'path',
    createdAt: '2026-10-10T00:00:00.000Z', updatedAt: '2026-10-10T00:00:02.000Z', ordinal: 4,
  };
  const browser = {
    state: { token: 'root-token', sessions },
    window: { CTMUploader: { upload: async () => serverBody }, TerminalAttachmentDraft: S.TerminalAttachmentDraft },
    _terminalPasteImageExtension: () => '.png',
    _clientAgentTypeForSession: () => 'claude',
  };
  vm.createContext(browser);
  vm.runInContext(`${createRoot.maskedFunctionSourceFrom(S.runtime12Source, '_terminalCanonicalUploadProjection')}
${createRoot.maskedFunctionSourceFrom(S.rawHtml, '_terminalUploadPastedImage')}
this.upload = _terminalUploadPastedImage;`, browser);

  const uploaded = await browser.upload('same-id', { type: 'image/png' }, 1, { requestId: 'client-A' });
  assert.equal(uploaded.stateVersion, 6, 'the lifecycle version survives normalization');
  assert.equal(uploaded.sessionId, 'same-id');
  assert.equal(uploaded.clientRequestId, 'client-A');
  assert.equal(uploaded.ownerHostId, 'root-owner-host');
  assert.equal(uploaded.deliveryAttemptId, 'attempt-1');
  assert.equal(uploaded.providerOrdinal, 11);
  assert.equal(uploaded.providerLabel, '[Image #11]');
  assert.equal(uploaded.ordinal, 4, 'the legacy ordinal survives too');
  assert.equal(uploaded.mimeType, 'image/png');
  assert.equal(uploaded.deliveryConfirmedAt, '2026-10-10T00:00:02.000Z');
  assert.equal(uploaded.canonicalPreviewUrl, '/api/image-preview');
  assert.equal(uploaded.previewUrl, '/api/image-preview', 'canonical preview stays raw');
  assert.equal(uploaded.displayPreviewUrl, '/api/image-preview?token=root-token');
  assert.equal(uploaded.mode, 'path');

  const attachment = S.TerminalAttachmentDraft.addUploading(context.draft, {
    clientId: 'client-A', ownerHostId: 'root-owner-host',
  });
  assert.ok(lifetime.reserveImageUpload(context, attachment));
  const outcome = lifetime.finishImageUpload(context, lifetime.imageUploadReservation(context, 'client-A'), uploaded);
  assert.equal(outcome.outcome, 'adopted');
  assert.equal(outcome.source, 'http');
  assert.equal(attachment.status, 'attached');
  assert.equal(attachment.providerOrdinal, 11);
  assert.equal(attachment.label, '[Image #11]');
  assert.equal(attachment.stateVersion, 6);
  assert.equal(attachment.canonicalPreviewUrl, '/api/image-preview');
  assert.equal(attachment.previewUrl, '/api/image-preview?token=root-token');
  fixture.runtime.invalidate();
});

test('versioned upload normalization preserves missing and mistyped fields and excludes foreign mutation keys', () => {
  const browser = { state: { token: 'root-token' }, window: { TerminalAttachmentDraft: S.TerminalAttachmentDraft } };
  vm.createContext(browser);
  vm.runInContext(createRoot.maskedFunctionSourceFrom(S.runtime12Source, '_terminalCanonicalUploadProjection') +
    '\nthis.project = _terminalCanonicalUploadProjection;', browser);
  const normalized = browser.project({ stateVersion: 3, attachmentId: 'server-a', previewUrl: '/raw-preview',
    deliveryAttemptId: 42, mode: 'invalid-mode', deliveryConfirmed: 'true', status: 'attached', _providerWriteObserved: true,
    canonicalPreviewUrl: '/foreign-preview', clientId: 'foreign-client' }, 'local-request');
  assert.equal(normalized.clientRequestId, undefined, 'a missing server request identity is not guessed');
  assert.equal(normalized.deliveryAttemptId, 42, 'validation must see the original wrong type');
  assert.equal(normalized.mode, 'invalid-mode');
  assert.equal(normalized.deliveryConfirmed, 'true');
  assert.equal(normalized.status, undefined);
  assert.equal(normalized.clientId, undefined);
  assert.equal(normalized._providerWriteObserved, undefined);
  assert.equal(normalized.canonicalPreviewUrl, '/raw-preview', 'raw server aliases cannot override primary fields');
});

S.LIST_OPTIONS = { skipStreamStatusRefresh: true, deferRender: true };

test('a pending close survives a sessions list that still names the id, and clears only on evidence', async () => {
  const { context, toasts, sent, ensureCalls } = ifElse.loadPendingCloseClient();
  context.state.sessions.set('s-kill', { id: 's-kill', container: { remove() {} } });
  context.state.tabOrder = ['s-kill'];

  context.killSession('s-kill', { skipConfirm: true });
  assert.deepEqual(sent.map(m => ({ ...m })), [{ type: 'kill', id: 's-kill' }], 'the kill is sent once');
  assert.equal(context.state.pendingCloseIds.has('s-kill'), true, 'the close is recorded before any reply');
  assert.equal(context.state.sessions.has('s-kill'), false, 'killSession drops the tab locally');
  assert.deepEqual(Array.from(context.state.tabOrder), []);

  // Exactly the frame that used to resurrect the tab: a list built before the server accepted.
  await context.applyList({ type: 'sessions', sessions: [{ id: 's-kill', label: 'killed' }, { id: 's-fresh' }] }, S.LIST_OPTIONS);
  assert.equal(context.state.sessions.has('s-kill'), false, 'the list cannot re-create the stub');
  assert.deepEqual(Array.from(ensureCalls), ['s-fresh'], 'the pending id is never handed to the stub builder');
  assert.deepEqual(Array.from(context.state.tabOrder), ['s-fresh'], 'the list cannot re-push tabOrder for the pending id');
  assert.equal(context.state.pendingCloseIds.has('s-kill'), true, 'a list that still names the id is no evidence');

  // A restoring list is partial by design: omitting the id there is no evidence.
  await context.applyList({ type: 'sessions', restoring: true, sessions: [{ id: 's-fresh' }] }, S.LIST_OPTIONS);
  assert.equal(context.state.pendingCloseIds.has('s-kill'), true, 'a partial restoring list keeps the pending entry');

  // The server's own evidence — a full list that omits the id — is what clears it.
  await context.applyList({ type: 'sessions', sessions: [{ id: 's-fresh2' }] }, S.LIST_OPTIONS);
  assert.equal(context.state.pendingCloseIds.has('s-kill'), false, 'a list that omits the id clears the pending entry');

  // The right-click close records the same pending entry.
  context.state.sessions.set('s-silent', { id: 's-silent', container: { remove() {} } });
  context.state.tabOrder = ['s-silent'];
  context.killTabSilent('s-silent');
  assert.equal(context.state.pendingCloseIds.has('s-silent'), true);
  assert.deepEqual({ ...sent[sent.length - 1] }, { type: 'kill', id: 's-silent' });

  // A refused close says so, and the tab returns on the next list (which is truthful).
  context.state.pendingCloseIds.set('s-refused', Date.now());
  context.dispatchError({ type: 'error', id: 's-refused', code: 'owner_recovery_pending', message: 'Session owner recovery is pending.' });
  assert.equal(context.state.pendingCloseIds.has('s-refused'), false, 'a kill error clears the pending entry');
  assert.equal(toasts.length, 1, 'a refused kill toasts exactly once');
  assert.equal(toasts[0].message, 'Session owner recovery is pending.');
  assert.deepEqual({ ...toasts[0].options }, { type: 'error', key: 'kill-failed:s-refused' });
  context.dispatchError({ type: 'error', id: 's-never-closed', message: 'unrelated failure' });
  assert.equal(toasts.length, 1, 'an error frame for an id we never closed stays console-only');

  // An intentional exit frame is the other confirmation that the close landed.
  context.state.pendingCloseIds.set('s-exit', Date.now());
  context.onExit({ id: 's-exit', intentional: true, exitCode: 0 });
  assert.equal(context.state.pendingCloseIds.has('s-exit'), false, 'an intentional exit clears the pending entry');
  context.state.pendingCloseIds.set('s-crash', Date.now());
  context.onExit({ id: 's-crash', intentional: false, exitCode: 1 });
  assert.equal(context.state.pendingCloseIds.has('s-crash'), true, 'a crash is not evidence the close landed');
});

// ---- Physical source input ownership --------------------------------------------------------------
// Derive the original direct source readers from their actual const bindings and CJS entry anchors.
// Helper corpus ownership is qualified independently against the actual helper capture.
require('node:test').test('input ownership: the entry declares exactly the product files its emitted readers read', () => {
  const assert = require('node:assert/strict');
  const acorn = require('acorn');
  const crypto = require('node:crypto');
  const fs = require('node:fs');
  const path = require('node:path');
  const digestLib = require('../../../../../tools/test-input-digest.js');
  const graphLib = require('../../../../../tools/test-impact-graph.js');
  const { frontendReadSites } = require('../../helpers/frontend-read-sites');
  const FRAGMENT = 'terminal-bootstrap-client-wiring.test';
  const READER_RELS = ["terminal-bootstrap-client-wiring.test.js", "terminal-bootstrap-client-wiring.test/init/01.js", "terminal-bootstrap-client-wiring.test/init/02.js", "terminal-bootstrap-client-wiring.test/init/03.js", "terminal-bootstrap-client-wiring.test/init/04.js", "terminal-bootstrap-client-wiring.test/init/05.js", "terminal-bootstrap-client-wiring.test/init/06.js", "terminal-bootstrap-client-wiring.test/parts/01-create-root.js", "terminal-bootstrap-client-wiring.test/parts/02-if-else.js", "terminal-bootstrap-client-wiring.test/state.js"];
  const BINDING_OWNERS = {};
  const EXPECTED_READ_SITES = 33;
  // The LOGICAL entry directory: what `S.__dirname` stands for at runtime.
  const testsDir = S.__dirname;
  const repoRoot = require('@memda/shared/repo-root').resolveRepoRoot(testsDir);
  const entryAbs = path.join(testsDir, `${FRAGMENT}.js`);
  const readSource = (relPath) => fs.readFileSync(path.join(testsDir, relPath), 'utf8');

  const walk = (node, visit, parent = null) => {
    if (!node || typeof node.type !== 'string') return;
    visit(node, parent);
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
      const value = node[key];
      for (const child of Array.isArray(value) ? value : [value]) walk(child, visit, node);
    }
  };
  // `const fs = require('node:fs')` / `const fs = require('fs')`: the whole builtin object, never a
  // destructured lookalike. `path` is matched the same way.
  const moduleAlias = (node, spec) => (node.type === 'VariableDeclarator' && node.id.type === 'Identifier'
    && node.init && node.init.type === 'CallExpression' && node.init.callee.type === 'Identifier'
    && node.init.callee.name === 'require' && node.init.arguments.length === 1
    && node.init.arguments[0].type === 'Literal' && node.init.arguments[0].value === spec
    ? node.id.name : null);

  const bindingNames = (pattern) => {
    if (!pattern) return [];
    if (pattern.type === 'Identifier') return [pattern.name];
    if (pattern.type === 'RestElement') return bindingNames(pattern.argument);
    if (pattern.type === 'AssignmentPattern') return bindingNames(pattern.left);
    if (pattern.type === 'ArrayPattern') return pattern.elements.flatMap(bindingNames);
    if (pattern.type === 'ObjectPattern') return pattern.properties.flatMap((property) =>
      bindingNames(property.type === 'RestElement' ? property.argument : property.value));
    return [];
  };
  const asts = new Map();
  const parents = new WeakMap();
  const nodeOwners = new WeakMap();
  for (const relPath of READER_RELS) {
    const ast = acorn.parse(readSource(relPath).split('// ---- Physical source input ownership')[0],
      { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
    walk(ast, (node, parent) => { parents.set(node, parent); nodeOwners.set(node, ast); });
    asts.set(relPath, ast);
  }

  // The bounded execution corpus is the actual loader's resolved dependency set.
  const entryRelPath = `packages/ctm/tests/${FRAGMENT}.js`;
  const loader = graphLib.parseFile(entryRelPath, readSource(`${FRAGMENT}.js`));
  assert.equal(loader.scanError, null);
  const resolvedMembers = [...new Set(loader.edges.map((specifier) => graphLib.resolveSpecifier(
    entryAbs, specifier, repoRoot, graphLib.DEFAULT_ROOTS)).filter(Boolean)
    .map((absolute) => path.relative(repoRoot, absolute).split(path.sep).join('/')))].sort();
  assert.deepEqual(resolvedMembers, READER_RELS.filter((rel) => rel !== `${FRAGMENT}.js`)
    .map((rel) => `packages/ctm/tests/${rel}`).sort(), 'the corpus matches the actual entry imports');
  assert.equal(path.resolve(__dirname, '..', '..'), testsDir, 'the forwarded base is the logical tests directory');
  const expectedState = path.join(testsDir, FRAGMENT, 'state.js');
  const dirnameWrites = [];
  const forwardedRequireWrites = [];
  for (const [relPath, ast] of asts) {
    if (relPath !== `${FRAGMENT}/state.js`) {
      const states = ast.body.flatMap((stmt) => stmt.type === 'VariableDeclaration' ? stmt.declarations : [])
        .filter((decl) => decl.id.type === 'Identifier' && decl.id.name === 'S');
      assert.equal(states.length, 1, `${relPath} has one Program state import`);
      const state = states[0].init;
      assert.ok(state && state.type === 'CallExpression' && state.callee.name === 'require'
        && state.arguments.length === 1 && typeof state.arguments[0].value === 'string');
      assert.equal(graphLib.resolveSpecifier(path.join(testsDir, relPath), state.arguments[0].value,
        repoRoot, graphLib.DEFAULT_ROOTS), expectedState, `${relPath} loads the same physical state`);
    }
    walk(ast, (node) => {
      const target = node.type === 'AssignmentExpression' ? node.left
        : node.type === 'UpdateExpression' || node.type === 'UnaryExpression' && node.operator === 'delete' ? node.argument : null;
      const chain = [];
      let base = target;
      while (base && base.type === 'MemberExpression') {
        chain.unshift(base.computed ? base.property.value : base.property.name);
        base = base.object;
      }
      if (base && base.type === 'Identifier' && base.name === 'S' && chain[0] === '__require') {
        if (chain.length === 3 && chain[1] === 'cache' && node.type === 'UnaryExpression' && node.operator === 'delete') return;
        assert.ok(chain.length === 1 && node.type === 'AssignmentExpression' && node.operator === '='
          && ast.body.some((statement) => statement.type === 'ExpressionStatement' && statement.expression === node),
        'the forwarded require and its resolve method cannot be overwritten');
        forwardedRequireWrites.push({ relPath, rhs: node.right.type === 'Identifier' ? node.right.name : null });
      }
      if (node.type === 'CallExpression') assert.ok(!node.arguments.some((argument) => argument.type === 'Identifier' && argument.name === 'S'),
        'the state object does not escape to an opaque mutator');
      if (node.type !== 'AssignmentExpression' || node.left.type !== 'MemberExpression'
        || node.left.object.type !== 'Identifier' || node.left.object.name !== 'S') return;
      if ((node.left.computed ? node.left.property.value : node.left.property.name) === '__dirname') {
        dirnameWrites.push({ relPath, operator: node.operator, rhs: node.right.type === 'Identifier' ? node.right.name : null });
      }
    });
  }
  assert.deepEqual(forwardedRequireWrites, [{ relPath: `${FRAGMENT}.js`, rhs: 'require' }],
    'only the entry captures its own lexical require');
  assert.deepEqual(dirnameWrites, [{ relPath: `${FRAGMENT}.js`, operator: '=', rhs: '__dirname' }],
    'only the loader assigns its lexical dirname; no nested writer changes the base');

  // --- Program-level `S.<name>` writes: exactly one `S.__dirname` capture, and in the logical entry ---
  const dirnameCaptures = [];
  const programBindings = new Map();
  const duplicateBindings = [];
  let fsAliasCount = 0;
  let pathAliasCount = 0;
  for (const [relPath, ast] of asts) {
    for (const statement of ast.body) {
      if (statement.type !== 'ExpressionStatement' || statement.expression.type !== 'AssignmentExpression') continue;
      const { left, right } = statement.expression;
      if (left.type !== 'MemberExpression' || left.computed) continue;
      if (left.object.type !== 'Identifier' || left.object.name !== 'S' || left.property.type !== 'Identifier') continue;
      if (left.property.name === '__dirname') {
        dirnameCaptures.push({ relPath, value: right.type === 'Identifier' ? right.name : '<non-identifier>' });
        continue;
      }
      if (right.type !== 'CallExpression' || right.callee.type !== 'MemberExpression' || right.callee.computed) continue;
      if (right.callee.property.name !== 'join' || right.callee.object.type !== 'Identifier') continue;
      if (programBindings.has(left.property.name)) { duplicateBindings.push(left.property.name); continue; }
      programBindings.set(left.property.name, { relPath, expr: right, operator: statement.expression.operator });
    }
    const fsAliases = new Set();
    const pathAliases = new Set();
    walk(ast, (node) => {
      const fsAlias = moduleAlias(node, 'node:fs') || moduleAlias(node, 'fs');
      if (fsAlias) fsAliases.add(fsAlias);
      const pathAlias = moduleAlias(node, 'node:path') || moduleAlias(node, 'path');
      if (pathAlias) pathAliases.add(pathAlias);
    });
    // This extractor supports only this family's unique immutable Program/suite aliases. Reject a
    // nested/hoisted shadow instead of treating an identically spelled name as a binding.
    const aliases = new Set(['S', ...fsAliases, ...pathAliases]);
    const definitions = new Map([...aliases].map((name) => [name, []]));
    walk(ast, (node) => {
      const names = node.type === 'VariableDeclarator' ? bindingNames(node.id)
        : /Function/.test(node.type) || node.type === 'ArrowFunctionExpression'
          ? [...bindingNames(node.id), ...node.params.flatMap(bindingNames)]
          : node.type === 'CatchClause' ? bindingNames(node.param)
            : /Class/.test(node.type) ? bindingNames(node.id) : [];
      for (const name of names) {
        assert.ok(name !== 'require' && name !== '__dirname', `${relPath} cannot shadow a lexical CJS anchor`);
        if (definitions.has(name)) definitions.get(name).push(node);
      }
      const target = node.type === 'AssignmentExpression' ? node.left
        : node.type === 'UpdateExpression' || node.type === 'UnaryExpression' && node.operator === 'delete'
          ? node.argument : null;
      if (target && target.type === 'Identifier') {
        assert.ok(!aliases.has(target.name) && target.name !== 'require' && target.name !== '__dirname', `${relPath} cannot rebind a reader alias`);
      }
      if (target && target.type === 'MemberExpression' && target.object.type === 'Identifier') {
        const property = target.computed ? target.property.value : target.property.name;
        if (fsAliases.has(target.object.name) || pathAliases.has(target.object.name)) {
          assert.ok(!target.computed || typeof property === 'string', `${relPath} cannot write an unknown builtin property`);
          assert.ok(!(fsAliases.has(target.object.name) && property === 'readFileSync')
            && !(pathAliases.has(target.object.name) && property === 'join'),
          `${relPath} cannot overwrite a builtin reader method`);
        }
        if (target.object.name === 'S' && (property === '__dirname' || Object.hasOwn(BINDING_OWNERS, property))) {
          assert.ok(node.type === 'AssignmentExpression' && node.operator === '='
            && ast.body.some((statement) => statement.type === 'ExpressionStatement' && statement.expression === node),
          `${relPath} changes a path anchor outside its Program assignment`);
        }
        if (target.object.name === 'S' && target.computed) {
          assert.ok(target.property.type === 'Literal' && typeof target.property.value === 'string',
            `${relPath} cannot write an unknown state property`);
        }
      }
    });
    const aliasScopes = new Map();
    for (const name of aliases) {
      if (relPath === `${FRAGMENT}/state.js` && name === 'S') continue;
      const declarations = definitions.get(name);
      assert.ok(declarations.length > 0, `${relPath} binds ${name}`);
      if (name === 'S') assert.equal(declarations.length, 1, `${relPath} has one unshadowed state import`);
      const owners = [];
      for (const binding of declarations) {
        const declaration = parents.get(binding);
        const scope = declaration && parents.get(declaration);
        assert.ok(binding.type === 'VariableDeclarator' && declaration && declaration.type === 'VariableDeclaration'
          && declaration.kind === 'const' && scope && ['Program', 'BlockStatement'].includes(scope.type)
          && scope.body.includes(declaration), `${relPath} binds ${name} as a const in its actual scope`);
        if (name === 'S') assert.equal(scope.type, 'Program');
        else assert.ok(moduleAlias(binding, fsAliases.has(name) ? 'node:fs' : 'node:path')
          || moduleAlias(binding, fsAliases.has(name) ? 'fs' : 'path'), `${relPath} binds the whole builtin, never a shadow value`);
        owners.push({ declaration, scope });
      }
      aliasScopes.set(name, owners);
    }
    fsAliasCount += fsAliases.size;
    pathAliasCount += pathAliases.size;
    ast.info = { fsAliases, pathAliases, aliasScopes };
  }
  assert.deepEqual(dirnameCaptures, [{ relPath: `${FRAGMENT}.js`, value: '__dirname' }],
    'the family has exactly one Program-level S.__dirname capture, in the logical entry');
  assert.deepEqual(duplicateBindings, [], 'no Program-level `S.<name> = path.join(...)` binding is written twice');
  assert.ok(fsAliasCount > 0 && pathAliasCount > 0, 'the audited family contains builtin reader imports');

  const assertAliasUse = (name, node) => {
    const owners = nodeOwners.get(node).info.aliasScopes.get(name) || [];
    let scope = node;
    while (scope) {
      const bindings = owners.filter((owner) => owner.scope === scope);
      if (bindings.length) {
        assert.equal(bindings.length, 1, `${name} has one nearest lexical binding`);
        assert.ok(bindings[0].declaration.end <= node.start, `${name} is initialized before this read site`);
        return;
      }
      scope = parents.get(scope);
    }
    assert.fail(`${name} is not visible at this actual reader`);
  };

  // --- the product inputs, derived from the emitted readers' own bindings (never their spellings) ---
  const bindingReadCounts = new Map();
  const joinSegments = (node, pathNames) => {
    if (!node || node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return null;
    if (node.callee.property.name !== 'join' || node.callee.object.type !== 'Identifier') return null;
    if (!pathNames.has(node.callee.object.name)) return null;
    assertAliasUse(node.callee.object.name, node);
    const [base, ...rest] = node.arguments;
    let baseSegments;
    if (base && base.type === 'MemberExpression' && !base.computed && base.object.type === 'Identifier' && base.object.name === 'S'
      && base.property.type === 'Identifier') {
      if (base.property.name === '__dirname') {
        baseSegments = [];
      } else {
        const binding = programBindings.get(base.property.name);
        if (!binding) return null;
        bindingReadCounts.set(base.property.name, (bindingReadCounts.get(base.property.name) || 0) + 1);
        const inner = joinSegments(binding.expr, asts.get(binding.relPath).info.pathAliases);
        if (!inner) return null;
        baseSegments = inner.segments;
      }
    } else {
      return null; // a temp-dir / fixture read: not anchored at the logical entry, never a product input
    }
    const segments = [...baseSegments];
    const dynamicArgs = [];
    for (const argument of rest) {
      if (argument.type === 'Literal' && typeof argument.value === 'string') segments.push(argument.value);
      else if (argument.type === 'Identifier') dynamicArgs.push(argument.name);
      else dynamicArgs.push(null);
    }
    return { segments, dynamicArgs };
  };
  // An anchored read argument is either an inline `path.join(S.__dirname | S.<binding>, ...)` or a bare
  // `S.<binding>` naming one (`S.setupPath`). Both are resolved through the binding the reader really
  // declared -- never through an independent lookalike table of paths.
  const anchoredFrom = (node, pathNames) => {
    if (node.type === 'Identifier') {
      let fn = parents.get(node);
      while (fn && !['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(fn.type)) fn = parents.get(fn);
      assert.ok(fn && fn.body.type === 'BlockStatement', 'a local reader path has an explicit owning function');
      const candidates = [];
      walk(fn, (part) => {
        if (part.type === 'VariableDeclarator' && bindingNames(part.id).includes(node.name)) candidates.push(part);
        else if (['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(part.type)
          && (bindingNames(part.id).includes(node.name) || part.params.flatMap(bindingNames).includes(node.name))) candidates.push(part);
        else if (part.type === 'CatchClause' && bindingNames(part.param).includes(node.name)) candidates.push(part);
        const written = part.type === 'AssignmentExpression' ? part.left : part.type === 'UpdateExpression' ? part.argument : null;
        if (written) assert.ok(!bindingNames(written).includes(node.name), 'the local source pathname cannot be rebound');
      });
      assert.equal(candidates.length, 1, 'the local read path has one unshadowed binding in the actual function');
      const binding = candidates[0];
      const declaration = parents.get(binding);
      assert.ok(binding.type === 'VariableDeclarator' && declaration.type === 'VariableDeclaration'
        && declaration.kind === 'const' && parents.get(declaration) === fn.body && declaration.end <= node.start,
      'the source pathname is initialized by a direct function-body const before this read');
      return anchoredFrom(binding.init, pathNames);
    }

    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed
      && node.callee.property.name === 'resolve' && node.callee.object.type === 'MemberExpression'
      && !node.callee.object.computed && node.callee.object.property.name === '__require'
      && node.callee.object.object.type === 'Identifier' && node.callee.object.object.name === 'S') {
      assert.ok(node.arguments.length === 1 && node.arguments[0].type === 'Literal' && typeof node.arguments[0].value === 'string');
      const resolved = require('node:module').createRequire(entryAbs).resolve(node.arguments[0].value);
      return { segments: [path.relative(testsDir, resolved)], dynamicArgs: [] };
    }

    if (node.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier' && node.object.name === 'S'
      && node.property.type === 'Identifier') {
      const binding = programBindings.get(node.property.name);
      if (!binding) return null;
      bindingReadCounts.set(node.property.name, (bindingReadCounts.get(node.property.name) || 0) + 1);
      return joinSegments(binding.expr, asts.get(binding.relPath).info.pathAliases);
    }
    return joinSegments(node, pathNames);
  };

  const perFileDerived = new Map();
  const unresolvedDynamic = [];
  let readSites = 0;
  for (const [relPath, ast] of asts) {
    const { fsAliases, pathAliases } = ast.info;
    const inputs = new Set();
    const sourceRead = frontendReadSites(ast, { filename: path.join(testsDir, relPath), repoRoot });
    walk(ast, (node) => {
      const reader = sourceRead(node);
      if (reader) {
        const entry = reader.argument;
        let join;
        if (entry.type === 'Literal' && typeof entry.value === 'string') {
          assert.ok(!path.isAbsolute(entry.value), `${relPath} uses a literal root-relative reader path`);
          const root = reader.method === 'readLogicalSource' ? repoRoot : path.join(testsDir, '..', 'public');
          join = { segments: [path.relative(testsDir, path.resolve(root, entry.value)).split(path.sep).join('/')], dynamicArgs: [] };
        } else join = anchoredFrom(entry, pathAliases);
        assert.ok(join && join.dynamicArgs.length === 0, `${relPath} reads one concrete anchored product path`);
        readSites += 1;
        inputs.add(path.posix.join(...join.segments));
        return;
      }
      if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return;
      if (node.callee.property.name !== 'readFileSync') return;
      const object = node.callee.object;
      const inlineFs = object.type === 'CallExpression' && object.callee.type === 'Identifier'
        && object.callee.name === 'require' && object.arguments.length === 1
        && object.arguments[0].type === 'Literal' && ['fs', 'node:fs'].includes(object.arguments[0].value);
      if (!inlineFs && (object.type !== 'Identifier' || !fsAliases.has(object.name))) return;
      if (!inlineFs) assertAliasUse(object.name, node);
      const join = anchoredFrom(node.arguments[0], pathAliases);
      if (!join) return;
      readSites += 1;
      if (join.dynamicArgs.length === 0) { inputs.add(path.posix.join(...join.segments)); return; }
      unresolvedDynamic.push(`${relPath}: ${join.segments.join('/')}`);
    });
    perFileDerived.set(relPath, [...inputs].sort());
  }
  const derived = [...new Set([...perFileDerived.values()].flat())].sort();

  assert.ok(derived.length > 0, 'the emitted readers must read product files through the logical entry directory');
  assert.deepEqual(unresolvedDynamic, [], 'every anchored product read must be a literal path');
  assert.equal(readSites, EXPECTED_READ_SITES, 'the family still reads its product files through exactly the recorded anchored sites');
  for (const input of derived) assert.ok(fs.existsSync(path.join(testsDir, input)), `${input} exists`);
  for (const [name, owner] of Object.entries(BINDING_OWNERS)) {
    const binding = programBindings.get(name);
    assert.ok(binding, `S.${name} must be a Program-level path.join(...) binding`);
    assert.equal(binding.relPath, owner, `S.${name} must be bound in ${owner}`);
    assert.equal(binding.operator, '=', `S.${name} uses an ordinary assignment`);
    assert.ok((bindingReadCounts.get(name) || 0) > 0, `S.${name} must feed at least one real readFileSync call`);
  }

  const declaredOf = (relPath) => digestLib.parseDeclaredInputs(path.join(testsDir, relPath))
    .map((abs) => path.relative(testsDir, abs)).sort();
  // The index.html split appends the layout directory to every `@test-inputs:` header that names the split
  // entry. It is a split pin, not a product read, so it is filtered out of the derived comparison and
  // asserted present instead — the same treatment `../lib/lead-model-switch/` gets for its own split.
  const LAYOUT_DIR_TOKEN = '../public/js/index/**';
  const entryAll = declaredOf(`${FRAGMENT}.js`);
  assert.ok(entryAll.includes(LAYOUT_DIR_TOKEN), 'the split pins its layout directory on the logical entry');
  const entryDeclared = entryAll.filter((input) => input !== LAYOUT_DIR_TOKEN);
  assert.deepEqual(entryDeclared, derived,
    `the logical entry must declare exactly the product files its readers read (missing: ${derived.filter((input) => !entryDeclared.includes(input)).join(' ') || 'none'}; extra: ${entryDeclared.filter((input) => !derived.includes(input)).join(' ') || 'none'})`);
  for (const relPath of READER_RELS) {
    const own = declaredOf(relPath).filter((input) => input !== LAYOUT_DIR_TOKEN);
    const ownDerived = perFileDerived.get(relPath) || [];
    for (const input of ownDerived) assert.ok(own.includes(input), `${relPath} must declare ${input}, which its own AST reads`);
    for (const input of own) assert.ok(derived.includes(input), `${relPath} declares ${input}, which no emitted reader reads`);
    if (ownDerived.length > 0) assert.deepEqual(own, ownDerived, `${relPath} must declare exactly the product files it reads`);
  }

  // --- bounded declaration sensitivity, separate from the full execution graph proof ---
  const entryRel = `packages/ctm/tests/${FRAGMENT}.js`;
  const toRepoRel = (testsRel) => path.posix.normalize(path.relative(repoRoot, path.resolve(testsDir, testsRel)));
  const controlRel = 'packages/ctm/api-prompts.js'; // tracked, and outside the real entry's closure
  const assetRels = derived.map(toRepoRel);
  const world = new Map();
  for (const name of READER_RELS) world.set(`packages/ctm/tests/${name}`, readSource(name));
  // A digest probe needs input identities, not another read of the product files: only the actual reader
  // bytes go in as text, the asset/control identities are synthetic. The layout pin is a directory
  // glob, not a file, so it needs a synthetic identity too — its literal key self-matches the glob.
  const LAYOUT_DIR_ASSET = toRepoRel(LAYOUT_DIR_TOKEN);
  for (const relPath of [...assetRels, LAYOUT_DIR_ASSET, controlRel]) world.set(relPath, `synthetic-input:${relPath}`);
  const gitBlob = (text) => crypto.createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex');
  const identities = (map) => new Map([...map].map(([relPath, text]) => [relPath, gitBlob(text)]));
  const FIXED_ASSET = crypto.createHash('sha256').update('declaration-only-assets').digest('hex');
  const memberSet = new Set([entryRelPath, ...resolvedMembers]);
  const digestOf = (map) => digestLib.digestForTest(entryRel, {
    graph: { edges: new Map([[entryRel, new Set(READER_RELS.map((name) => `packages/ctm/tests/${name}`))]]), readEdges: new Map() },
    rootDir: repoRoot,
    tier: 'unit',
    fileTimeoutMs: 60000,
    component: 'ctm',
    resourceClass: ['pure'],
    blobShaOf: identities(map),
    readText: (relPath) => {
      const text = map.get(relPath);
      if (text === undefined) throw new Error(`unexpected digest read: ${relPath}`);
      return text;
    },
    assetDigestFor: () => FIXED_ASSET, // held fixed within each world
  }).digest;
  const base = digestOf(world);
  assert.match(base, /^[0-9a-f]{64}$/, 'the bounded probe must produce a valid digest');
  for (const assetRel of assetRels) {
    const mutated = new Map(world);
    mutated.set(assetRel, `${world.get(assetRel)}\n// ownership mutation\n`);
    assert.notEqual(digestOf(mutated), base, `${assetRel} must move the logical entry's input digest`);
  }
  const controlMutated = new Map(world);
  controlMutated.set(controlRel, `${world.get(controlRel)}\n// control mutation\n`);
  assert.equal(digestOf(controlMutated), base, 'an unrelated tracked file must not move the digest');
  assert.ok([...identities(world).values()].every((sha) => /^[0-9a-f]{40}$/.test(sha)));
  assert.match(FIXED_ASSET, /^[0-9a-f]{64}$/);
  for (const assetRel of assetRels) {
    const deleted = new Map(world);
    deleted.delete(assetRel);
    assert.throws(() => digestOf(deleted), (error) => error.code === 'DECLARED_INPUT_NOT_FOUND',
      `${assetRel} cannot silently disappear`);
  }
  const stripped = new Map(world);
  for (const member of memberSet) stripped.set(member, stripped.get(member).split('\n')
    .filter((line) => !/^\s*\/\/\s*@test-inputs:/.test(line)).join('\n'));
  const strippedBase = digestOf(stripped);
  for (const assetRel of assetRels) {
    const changed = new Map(stripped);
    changed.set(assetRel, `${stripped.get(assetRel)}\n// stripped-world mutation\n`);
    assert.equal(digestOf(changed), strippedBase, 'without the declarations no target moves this bounded world');
  }
  // Selection uses the same canonical header expansion and actual loader members. These are
  // terminal READ edges only; real executable closure is checked by the separate full-graph proof.
  const targets = new Set(digestLib.declaredTestInputShas(repoRoot, memberSet, {
    blobShaOf: identities(world), readText: (relPath) => {
      assert.ok(world.has(relPath), `unexpected selection read ${relPath}`);
      return world.get(relPath);
    },
  }).map(([relPath]) => relPath));
  const selectedGraph = {
    edges: new Map([[entryRel, new Set(resolvedMembers)]]),
    reverse: new Map(resolvedMembers.map((member) => [member, new Set([entryRel])])),
    readEdges: new Map([[entryRel, targets]]),
    readReverse: new Map([...targets].map((target) => [target, new Set([entryRel])])),
    execEdges: new Map(), execReverse: new Map(), dynamicCounts: new Map(),
  };
  for (const target of assetRels) {
    const selected = graphLib.selectTests(selectedGraph, [target], { tests: [entryRel] });
    assert.ok(selected.selected.has(entryRel), `${target} selects its logical entry`);
    assert.deepEqual(selected.unmapped, []);
  }
  assert.equal(graphLib.selectTests(selectedGraph, [controlRel], { tests: [entryRel] }).selected.has(entryRel), false);
});
