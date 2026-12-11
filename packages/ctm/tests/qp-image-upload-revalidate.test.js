'use strict';

// Pasting an image and pressing "+ Add" while the upload is still in flight ran
// saveQpDraft, whose queue-draft echo armed the 2 s revalidate. The timer then called
// loadQpDraftForSession(), which bumps qpDraftLoadSeq — the upload's owner went stale,
// qpUploadImageBlob returned null, and the re-hydrated item image became `failed`
// ("Upload was interrupted before it completed").
//
// The single reload guard must also consider in-flight queue image uploads. The count
// lives in the real `RootQueueBuilderLifetime` so it is incremented exactly
// once per `resolveImageUpload` call and released from that call's own `finally`, which
// then notifies the page through the `settled` dependency so a deferred reload can flush.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const { extractFunctionSource } = require('./helpers/source-slice');
const PrivateStateScope = require('../public/js/private-state-scope');
const RootPrivateStateRuntime = require('../public/js/root-private-state-runtime');
const RootQueueBuilderLifetime = require('../public/js/root-queue-builder-lifetime');
// `qpDraftStateFor` (sliced below) records the owner's stable private-scope signature through the
// module the page destructures off window.CTMQueueDraftRecovery, so the harness declares it too.
const QueueDraftRecovery = require('../public/js/queue-draft-recovery');

const index = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function sliceFunction(name) {
  return extractFunctionSource(index, name, { kind: 'function' }).text;
}

function createQueueOwnerFixture() {
  const values = new Map();
  const storage = {
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
  const auth = { authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId: 'qp-image-test-owner', ownerGeneration: 1 };
  const rawFetch = async url => url === '/api/auth/identity'
    ? { ok: true, status: 200, json: async () => ({ ok: true, auth,
      manifest: { ok: true, instanceId: 'qp-image-test-instance', identity: { instanceId: 'qp-image-test-instance' } } }) }
    : { ok: true, status: 200, json: async () => ({ ok: true, instanceId: 'qp-image-test-instance', identity: { instanceId: 'qp-image-test-instance' } }) };
  const window = { location: { origin: 'https://qp-image-test.example' }, crypto: webcrypto,
    localStorage: storage, console, clearTimeout };
  const desktopAccess = {
    prepareDesktopAccess: async () => ({ mode: 'owner' }), getRawFetch: () => rawFetch,
    isMutationBlocked: () => false,
  };
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window, desktopAccess, scopeApi: PrivateStateScope,
  });
  window.CTMRootPrivateAccess = runtime.createAccessFacade();
  return { runtime, window, sessions: new Map(), async prepare() {
    const lease = await runtime.prepare();
    assert.ok(lease, 'fixture prepares a genuine private owner lease');
    assert.equal(runtime.createAccessFacade().isCurrent(lease), true);
    return lease;
  } };
}

async function createHarness(t) {
  const owners = createQueueOwnerFixture();
  owners.sessions.set('session-a', { id: 'session-a' });
  await owners.prepare();
  t.after(() => owners.runtime.invalidate());
  const context = vm.createContext({
    state: { token: 'token', sessions: owners.sessions },
    qpCurrentSession: 'session-a', qpDraftLoadSeq: 1, qpDraftLoading: false,
    qpItems: [], qpMode: 'manual', qpEditingIdx: -1, qpEditDraft: null,
    qpDraftLastSavedSignatures: new Map(), qpDraftSavePendingCounts: new Map(),
    qpDraftSaveChains: new Map(), qpDeferredDraftReloads: new Map(), qpDraftLoadState: new Map(),
    qpOwnerScopeSignature: QueueDraftRecovery.ownerScopeSignature,
    qpDraftRevalidateTimers: new Map(), qpDraftRevalidateLastRun: new Map(),
    qpAgentDraftSaveTimers: new Map(), qpDraftFailureEpisodeActive: false,
    qpImageCollection: () => null, qpInlineImages: [],
    qpUploadImageBlob: async () => null, qpRefreshAfterImageStateChange: () => false,
    qpFlushEditText() {}, saveQpDraft() {},
    qpSerializeQueueItemsForDraft: items => JSON.parse(JSON.stringify(items)),
    qpEnsureItemsMetadata: items => items,
    qpCloneDraftItems: items => JSON.parse(JSON.stringify(items || [])),
    qpDraftFailureDetail() {}, qpProcessDeferredDraftReload() {},
    qpQueuePanelVisible: () => true, qpDraftSavePending: () => false,
    qpDraftCanSave: () => true,
    qpRetryAfterMs: () => 0,
    qpDraftFetchTimeoutMs: 0, qpDraftFetchRetries: 0, qpDraftFetchBackoffMs: [],
    qpSetRefreshHint() {}, renderQpItems() {}, updateQpModeBtn() {},
    qpClearEditDraft() {}, qpDisposeQueueItems() {}, clearDegradedIndicator() {}, clearToastByKey() {},
    qpNormalizeUnresolvedAfterReload: () => false, qpReconcilePersistedSubmissionItems: async () => {},
    refreshQpPromptItems: async () => {}, syncQpDraftWithServerQueue: async () => true,
    toast() {}, document: { getElementById: () => ({ style: {} }) },
    window: owners.window, console: { warn() {} }, Date, JSON, Promise, Map, Set, Math, Number, Array,
    encodeURIComponent, AbortController, AbortSignal,
    fetch: async () => new Response('{}', { status: 200 }),
  });
  context.window.ClientErrors = { report() {} };
  context.window.TerminalQueueAttachments = { markReady() {}, markFailed() {} };
  // The real lifetime owns the in-flight upload count. Timers are captured so a
  // test decides when (or whether) a revalidate fires.
  context.qpDraftLifetime = RootQueueBuilderLifetime.createRootQueueBuilderLifetime({
    window: owners.window, getAccess: () => owners.window.CTMRootPrivateAccess,
    sessions: owners.sessions,
    getView: () => ({ sessionId: context.qpCurrentSession, seq: context.qpDraftLoadSeq }),
    getToken: () => context.state.token, AbortController, AbortSignal,
    setTimeout: callback => { const timer = { callback, cleared: false }; return timer; },
    clearTimeout: timer => { if (timer) timer.cleared = true; },
  });
  return { owners, context };
}

function install(context, names) {
  vm.runInContext(names.map(sliceFunction).join('\n'), context);
}

async function flushTurns(turns = 8) {
  for (let i = 0; i < turns; i += 1) await new Promise(resolve => setImmediate(resolve));
}

// Drive the REAL `qpResolveImageUpload` (and therefore the real lifetime count) with an
// `upload` dependency the test owns. The produced promise is kept unhandled-safe.
function beginUpload(context, { sessionId = 'session-a', upload } = {}) {
  const image = { label: '[Image #1]', clientId: 'client-1', status: 'uploading' };
  const collection = [image];
  context.qpCurrentSession = sessionId;
  context.qpImageCollection = () => collection;
  context.qpInlineImages = collection;
  context.__qpTestImage = image;
  let settle;
  context.qpUploadImageBlob = upload || (() => new Promise((resolve, reject) => { settle = { resolve, reject }; }));
  const pending = vm.runInContext("qpResolveImageUpload(__qpTestImage, null, 'x.png', 'inline')", context);
  pending.catch(() => {});
  // `settle` is assigned by the upload promise executor once the module reaches it.
  const handle = { pending, image, collection };
  Object.defineProperty(handle, 'settle', { get: () => settle });
  return handle;
}

// While an upload is in flight for the session, a revalidate that fires for
// that session must not reload the draft; the reload is deferred instead.
test('an in-flight image upload blocks a revalidate and defers the reload', async t => {
  const { context } = await createHarness(t);
  install(context, ['qpDraftStateFor', 'qpDraftReloadBlocked', 'qpScheduleDraftRevalidate',
    'qpProcessDeferredDraftReload', 'qpResolveImageUpload']);
  const loads = [];
  context.loadQpDraftForSession = sessionId => { loads.push(sessionId); };

  const upload = beginUpload(context);
  assert.equal(context.qpDraftLifetime.uploadsInFlight('session-a'), 1,
    'the in-flight upload holds one slot for its session');
  assert.equal(context.qpDraftLifetime.uploadsInFlight('session-b'), 0,
    'the count is scoped to the uploading session');
  await flushTurns(4); // let the module reach its (unsettled) upload await

  const scheduled = await vm.runInContext("qpScheduleDraftRevalidate('session-a', 'data-changed')", context);
  assert.equal(scheduled, false, 'no revalidate timer is armed while an image upload is in flight');
  assert.deepEqual(loads, [], 'loading the draft would retire the upload owner and drop the image');
  assert.equal(context.qpDeferredDraftReloads.has('session-a'), true,
    'the blocked revalidate is deferred, not dropped');

  upload.settle.resolve({ id: 'file-1', filename: 'x.png', url: '/api/images/file/x.png' });
  await upload.pending;
  await flushTurns();
});

// When the upload settles — resolve — exactly one deferred revalidate is
// scheduled with reason 'deferred' through the `settled` dependency.
test('a resolved upload releases the count and schedules exactly one deferred revalidate', async t => {
  const { context } = await createHarness(t);
  install(context, ['qpDraftStateFor', 'qpDraftReloadBlocked', 'qpScheduleDraftRevalidate',
    'qpProcessDeferredDraftReload', 'qpResolveImageUpload']);
  context.loadQpDraftForSession = () => {};
  const schedules = [];
  const schedule = context.qpScheduleDraftRevalidate;
  context.qpScheduleDraftRevalidate = (...args) => { schedules.push(args); return schedule(...args); };

  const upload = beginUpload(context);
  await flushTurns(4); // let the module reach its (unsettled) upload await
  await vm.runInContext("qpScheduleDraftRevalidate('session-a', 'data-changed')", context);
  assert.equal(context.qpDeferredDraftReloads.has('session-a'), true, 'the revalidate is held back');

  schedules.length = 0; // only the post-settle scheduling is of interest here
  upload.settle.resolve({ id: 'file-1', filename: 'x.png', url: '/api/images/file/x.png' });
  await upload.pending;
  await flushTurns();

  assert.equal(context.qpDraftLifetime.uploadsInFlight('session-a'), 0, 'the count is released when the upload settles');
  assert.equal(schedules.length, 1, 'exactly one deferred revalidate is scheduled after the upload settles');
  assert.equal(schedules[0][0], 'session-a');
  assert.equal(schedules[0][1], 'deferred');
});

test('a rejected upload also releases the count and schedules one deferred revalidate', async t => {
  const { context } = await createHarness(t);
  install(context, ['qpDraftStateFor', 'qpDraftReloadBlocked', 'qpScheduleDraftRevalidate',
    'qpProcessDeferredDraftReload', 'qpResolveImageUpload']);
  context.loadQpDraftForSession = () => {};
  const schedules = [];
  const schedule = context.qpScheduleDraftRevalidate;
  context.qpScheduleDraftRevalidate = (...args) => { schedules.push(args); return schedule(...args); };

  const upload = beginUpload(context);
  await flushTurns(4); // let the module reach its (unsettled) upload await
  await vm.runInContext("qpScheduleDraftRevalidate('session-a', 'data-changed')", context);
  assert.equal(context.qpDeferredDraftReloads.has('session-a'), true, 'the revalidate is held back');

  schedules.length = 0;
  upload.settle.reject(new Error('upload failed'));
  await upload.pending;
  await flushTurns();

  assert.equal(context.qpDraftLifetime.uploadsInFlight('session-a'), 0, 'the count is released when the upload fails');
  assert.equal(schedules.length, 1, 'exactly one deferred revalidate is scheduled after the failure');
  assert.equal(schedules[0][1], 'deferred');
});

// The count is per-session — an upload in flight for another session must not
// block a reload of the visible session.
test('an upload in flight for another session does not block this session', async t => {
  const { owners, context } = await createHarness(t);
  owners.sessions.set('session-b', { id: 'session-b' });
  install(context, ['qpDraftStateFor', 'qpDraftReloadBlocked', 'qpScheduleDraftRevalidate',
    'qpProcessDeferredDraftReload', 'qpResolveImageUpload']);
  const loads = [];
  context.loadQpDraftForSession = sessionId => { loads.push(sessionId); };

  const upload = beginUpload(context, { sessionId: 'session-b' });
  await flushTurns(2); // let the session-b upload reach its (unsettled) upload await
  context.qpCurrentSession = 'session-a';
  assert.equal(context.qpDraftLifetime.uploadsInFlight('session-b'), 1, 'session-b upload is in flight');
  assert.equal(context.qpDraftLifetime.uploadsInFlight('session-a'), 0, 'session-a has nothing in flight');
  assert.equal(vm.runInContext('qpDraftReloadBlocked("session-a")', context), false,
    'another session\'s upload does not block this one');

  const scheduled = await vm.runInContext("qpScheduleDraftRevalidate('session-a', 'data-changed')", context);
  assert.equal(scheduled, true, 'session-a still revalidates on its own schedule');
  assert.equal(context.qpDraftRevalidateTimers.has('session-a'), true,
    'the revalidate timer really is armed for session-a');
  assert.equal(context.qpDeferredDraftReloads.has('session-a'), false, 'nothing was deferred');

  upload.settle.resolve({ id: 'file-b' });
  await flushTurns();
});

// If the upload dependency throws, the count still returns to 0 (key deleted).
test('a throwing upload dependency still releases the session count', async t => {
  const { context } = await createHarness(t);
  install(context, ['qpDraftStateFor', 'qpDraftReloadBlocked', 'qpScheduleDraftRevalidate',
    'qpProcessDeferredDraftReload', 'qpResolveImageUpload']);
  const upload = beginUpload(context, { upload: () => { throw new Error('uploader exploded'); } });

  assert.equal(context.qpDraftLifetime.uploadsInFlight('session-a'), 1,
    'the count is held while the upload is in flight');
  await upload.pending;
  await flushTurns();

  assert.equal(context.qpDraftLifetime.uploadsInFlight('session-a'), 0,
    'the count key is deleted, not left behind');
});

// A rejected Screenshot.open must not become an unhandled rejection, and must
// surface one toast keyed for de-duplication.
test('showQpImage reports a failed preview once and leaks no rejection', async t => {
  const { context } = await createHarness(t);
  const toasts = [];
  const rejections = [];
  const onUnhandled = reason => rejections.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.removeListener('unhandledRejection', onUnhandled));

  context.toast = (...args) => toasts.push(args);
  context.window.Screenshot = { open: () => Promise.reject(new Error('no preview host')) };
  install(context, ['showQpImage']);

  vm.runInContext("showQpImage('/api/images/file/x.png')", context);
  await flushTurns(4);

  assert.equal(toasts.length, 1, 'the owner is told once that the preview is unavailable');
  assert.equal(toasts[0][0], 'Image preview unavailable');
  // The options object is created inside the vm realm; compare field-wise.
  assert.equal(toasts[0][1].type, 'error');
  assert.equal(toasts[0][1].key, 'qp-image-preview');
  assert.deepEqual(rejections, [], 'the rejected preview promise is handled');
});
