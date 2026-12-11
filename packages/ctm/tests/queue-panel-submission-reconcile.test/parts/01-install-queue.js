'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const vm = require('node:vm');
// B2: the ONE shared declaration of the Queue Builder draft-recovery globals a slicing harness needs.
const { createQpDraftRecoveryGlobals } = require('../../helpers/qp-draft-recovery-stubs');



function createQueueOwnerFixture() {
  const values = new Map();
  const storage = {
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
  let ownerGeneration = 1;
  let authReadBlocker = null;
  const owner = () => ({ authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId: `queue-owner-${ownerGeneration}`, ownerGeneration });
  const rawFetch = async url => {
    // The private scope reads auth + manifest in ONE atomic request.
    if (url === '/api/auth/identity') {
      const blocker = authReadBlocker;
      authReadBlocker = null;
      if (blocker) { blocker.enter(); await blocker.gate; }
      return { ok: true, status: 200, json: async () => ({ ok: true, auth: owner(),
        manifest: { ok: true, instanceId: 'queue-owner-test-instance', identity: { instanceId: 'queue-owner-test-instance' } } }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, instanceId: 'queue-owner-test-instance', identity: { instanceId: 'queue-owner-test-instance' } }) };
  };
  const window = {
    location: { origin: 'https://queue-owner-test.example' }, crypto: S.webcrypto,
    localStorage: storage, console, clearTimeout,
  };
  const desktopAccess = {
    prepareDesktopAccess: async () => ({ mode: 'owner' }),
    getRawFetch: () => rawFetch,
    isMutationBlocked: () => false,
  };
  const runtime = S.RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window, desktopAccess, scopeApi: S.PrivateStateScope,
  });
  window.CTMRootPrivateAccess = runtime.createAccessFacade();
  return {
    runtime,
    window,
    sessions: new Map(),
    holdNextAuthRead() {
      let enter;
      let release;
      const entered = new Promise(resolve => { enter = resolve; });
      const gate = new Promise(resolve => { release = resolve; });
      authReadBlocker = { enter, gate };
      return { entered, release };
    },
    changeOwnerWithoutPrepare() { ownerGeneration += 1; },
    async prepareNextOwner() {
      if (ownerGeneration > 1) runtime.invalidate();
      ownerGeneration += 1;
      const lease = await runtime.prepare();
      assert.ok(lease, 'the fixture must prepare a genuine private owner lease');
      assert.equal(runtime.createAccessFacade().isCurrent(lease), true);
      return lease;
    },
  };
}

function installQueueSyncSubject(context) {
  const functions = [
    'isQpDraftLoadCurrent',
    'syncQpDraftWithServerQueue',
  ].map(name => S.extractFunctionSource(S.indexHtml, name, { kind: 'function' }).text).join('\n');
  vm.runInContext(functions, context);
  installQueueLifetime(context, context.ownerFixture);
}

function installQueueAdvanceSubject(context) {
  const source = S.extractFunctionSource(S.indexHtml, 'advanceQpAcceptedQueue', { kind: 'function' }).text;
  vm.runInContext(`${source}\nthis.advanceQpAcceptedQueue = advanceQpAcceptedQueue;`, context);
  installQueueLifetime(context, context.ownerFixture);
}

function createQueueAdvanceContext(owners, sessionId) {
  const effects = { requests: [], applied: [], synced: [], queueRenders: 0, itemRenders: 0,
    handled: 0, toasts: [], resets: 0 };
  const controls = { button: { disabled: false, textContent: 'Send Next' } };
  const context = vm.createContext({
    state: { token: 'token-A', sessions: owners.sessions },
    qpCurrentSession: sessionId, qpDraftLoadSeq: 42, qpItems: [], queueState: null,
    document: { getElementById: id => id === 'qp-send-btn' ? controls.button : null },
    fetch: async (...args) => { effects.requests.push(args); return new Response('{}', { status: 200 }); },
    applyQueueStateSnapshot: data => { effects.applied.push(data); context.queueState = data; return true; },
    renderQueueBar: () => { effects.queueRenders += 1; },
    syncQpItemsFromQueueState: data => {
      effects.synced.push(data);
      context.qpItems = Array.isArray(data.items) ? data.items : [];
      return true;
    },
    renderQpItems: () => { effects.itemRenders += 1; },
    resetQpAcceptedItemsToPending: () => { effects.resets += 1; return 0; },
    syncQpDraftWithServerQueue: async () => false,
    qpDraftFailureDetail: () => 'fixture failure',
    toast: (...args) => effects.toasts.push(args),
    window: {}, MemdaSession: {},
    AbortSignal, Date, JSON, Promise, setTimeout, clearTimeout, console,
  });
  context.ownerFixture = owners;
  installQueueAdvanceSubject(context);
  const handleQueueState = () => { effects.handled += 1; };
  context.window.MemdaSession = { handleQueueState };
  context.MemdaSession = context.window.MemdaSession;
  return { context, controls, effects };
}

function installQueueManualSendSubject(context, lifetimeOptions = {}) {
  const helpers = [
    'qpStatusTimestamp', 'qpSetItemStatus', 'qpItemStatus', 'qpItemIsPending', 'qpItemIsQueued',
    'qpItemClientMessageId', 'qpReconcileSubmissionMessage',
    'qpStartEditDraft', 'startQpEdit', 'qpSerializeImageForDraft', 'syncQpItemsFromQueueState',
    '_reviewQpItems',
  ].map(name => S.extractFunctionSource(S.indexHtml, name, { kind: 'function' }).text).join('\n');
  const source = S.extractFunctionSource(S.indexHtml, 'sendQueueFromPanel', { kind: 'function' }).text;
  vm.runInContext(`let _qpManualSendInFlight = null;\n`
    + `this.getManualSendInFlight = () => !!_qpManualSendInFlight;\n`
    + `this.setManualSendInFlight = value => { _qpManualSendInFlight = value; };\n`
    + `${helpers}\n${source}\nthis.sendQueueFromPanel = sendQueueFromPanel;`, context);
  installQueueLifetime(context, context.ownerFixture, lifetimeOptions);
  context.window.QueuePanelSubmissionReconcile = S.subject;
  // The review surface's renderer deps live on the page; only the page functions the queue wrapper
  // names are needed here, and each test decides what the tray renderer does.
  context._ensurePromptSubmissionTray = () => ({ style: {} });
  context._positionPromptSubmissionTray = () => {};
  context._recoverPromptSubmission = () => {};
  context.window.TerminalQueuePlan = {
    buildTerminalQueuePlan: () => ({ substituted: false, steps: [] }),
  };
}

function createQueueManualSendContext(owners, sessionId, item, lifetimeOptions = {}) {
  const effects = { submits: [], saves: 0, renders: 0, waitingClears: [], scrolls: 0,
    toasts: [], items: null };
  const controls = { button: { disabled: false, textContent: 'Send' } };
  const context = vm.createContext({
    state: { token: 'token-A', sessions: owners.sessions },
    qpCurrentSession: sessionId, qpDraftLoadSeq: 43, qpDraftLoading: false,
    qpItems: [item], qpMode: 'manual', qpEditingIdx: -1, qpEditDraft: null,
    // An explicit resend drops the item's identity, so the next send mints one -- in the page that
    // is `crypto.randomUUID()`, which a vm context does not provide on its own.
    crypto: S.webcrypto,
    getQpSessionId: () => context.qpCurrentSession,
    qpHasAcceptedQueueItems: () => false,
    qpItemIsPending: candidate => candidate.status === 'pending',
    qpFirstUnreadyAttachment: () => null,
    qpBuildDisplayText: candidate => candidate.text,
    qpMaybeRouteWorkflow: async () => false,
    isMemdaQueueSession: () => false,
    qpClearEditDraft() {},
    saveQpDraft: () => { effects.saves += 1; effects.items = context.qpItems; },
    renderQpItems: () => { effects.renders += 1; effects.items = context.qpItems; },
    clearWaitingState: id => effects.waitingClears.push(id),
    _shouldTerminalAutoFollow: () => true,
    _ensureScrolledToBottom: session => { effects.scrolls += 1; effects.lastScrolled = session; },
    qpScheduleAgentDraftSave: () => { effects.agentDraftSaves = (effects.agentDraftSaves || 0) + 1; },
    renderQueueBar: () => { effects.queueRenders = (effects.queueRenders || 0) + 1; },
    queueState: null,
    document: { getElementById: id => id === 'qp-send-btn' ? controls.button : null },
    toast: (...args) => effects.toasts.push(args),
    window: {},
    _sendTerminalInputThroughResumeGate: (_id, data) => effects.inputWrites.push(data),
    AbortSignal, Date, Math, Number, Array, JSON, Promise, setTimeout, clearTimeout, console,
  });
  effects.inputWrites = [];
  if (lifetimeOptions.setTimeout) context.qpLifetimeSetTimeout = lifetimeOptions.setTimeout;
  if (lifetimeOptions.clearTimeout) context.qpLifetimeClearTimeout = lifetimeOptions.clearTimeout;
  context.ownerFixture = owners;
  installQueueManualSendSubject(context, lifetimeOptions);
  return { context, controls, effects };
}

function installActualQueueSnapshotOrdering(context, effects) {
  const functions = [
    S.extractFunctionSource(S.indexHtml, 'queueStateRevisionValue', { kind: 'function' }).text,
    S.extractFunctionSource(S.runtime21Source, 'shouldApplyQueueStateSnapshot', { kind: 'function' }).text,
    S.extractFunctionSource(S.runtime21Source, 'applyQueueStateSnapshot', { kind: 'function' }).text,
  ].join('\n');
  vm.runInContext(functions, context);
  const actualApply = context.applyQueueStateSnapshot;
  context.applyQueueStateSnapshot = snapshot => {
    effects.snapshotApplications = (effects.snapshotApplications || 0) + 1;
    return actualApply(snapshot);
  };
}

function installQueueSaveSubject(context) {
  const functions = [
    'qpDraftCanSave',
    'qpDraftStateFor',
    'qpFetchDraftWithRetry',
    'qpCloneDraftItems',
    'qpEnsureItemsMetadata',
    'qpEnsureItemMetadata',
    'qpPutQueueDraft',
    'qpScheduleAgentDraftSave',
    'saveQpDraft',
  ].map(name => S.extractFunctionSource(S.indexHtml, name, { kind: 'function' }).text).join('\n');
  vm.runInContext(functions, context);
  installQueueLifetime(context, context.ownerFixture);
}

function installQueueLoadSubject(context) {
  const functions = [
    'isQpDraftLoadCurrent',
    'qpDraftStateFor',
    'qpFetchDraftWithRetry',
    '_handleQpDraftLoadFailure',
    'loadQpDraftForSession',
  ].map(name => S.extractFunctionSource(S.indexHtml, name, { kind: 'function' }).text).join('\n');
  vm.runInContext(functions, context);
  installQueueLifetime(context, context.ownerFixture);
}

function installQueueVerifyHandoffSubject(context, entryPoint) {
  const names = [
    'isQpDraftLoadCurrent',
    'qpDraftStateFor',
    'qpDraftReloadBlocked',
    'qpFetchDraftWithRetry',
    '_handleQpDraftLoadFailure',
    'loadQpDraftForSession',
    'qpScheduleDraftRevalidate',
    'qpRevalidateStaleDraft',
  ];
  const functions = names.map(name => S.extractFunctionSource(S.indexHtml, name, { kind: 'function' }).text).join('\n');
  vm.runInContext(functions, context);
  installQueueLifetime(context, context.ownerFixture);

  let signalEntered;
  let releaseResult;
  const entered = new Promise(resolve => { signalEntered = resolve; });
  const gate = new Promise(resolve => { releaseResult = resolve; });
  const actualLifetime = context.qpDraftLifetime;
  const verify = actualLifetime.verify;
  let held = false;
  context.qpDraftLifetime = {
    ...actualLifetime,
    verify: async owner => {
      const result = await verify(owner);
      if (!held && entryPoint && result === true) {
        held = true;
        signalEntered(result);
        await gate;
      }
      return result;
    },
  };
  return { entered, release: releaseResult };
}

function createQueueVerifyHandoffContext(owners) {
  const sessionId = 'same-session';
  const effects = { errors: [], toasts: [], renders: 0, requests: 0, clearedTimers: [] };
  const context = vm.createContext({
    state: { token: 'token-A', sessions: owners.sessions },
    qpCurrentSession: sessionId, qpDraftLoadSeq: 0, qpEditingIdx: -1, qpEditDraft: null,
    qpItems: [{ id: 'A-item', type: 'inline', text: 'A draft', images: [] }],
    qpMode: 'manual', qpDraftLoading: false, qpDraftLoadError: '', qpDraftFailureEpisodeActive: false,
    qpDraftLoadState: new Map(), qpDraftRevalidateTimers: new Map(), qpDeferredDraftReloads: new Map(),
    qpQueuePanelVisible: () => true, qpDraftSavePending: () => false,
    qpClearEditDraft() {}, qpDisposeQueueItems() {}, qpEnsureItemsMetadata: items => items,
    qpCloneDraftItems: items => JSON.parse(JSON.stringify(items || [])),
    qpSetRefreshHint() {}, updateQpModeBtn() {}, clearDegradedIndicator() {}, clearToastByKey() {},
    renderQpItems() { effects.renders += 1; }, qpDraftFailureDetail() {},
    qpDraftFetchTimeoutMs: 1000, qpDraftFetchRetries: 0, qpDraftFetchBackoffMs: 0,
    qpLifetimeSetTimeout: callback => ({ callback }),
    qpLifetimeClearTimeout: timer => { effects.clearedTimers.push(timer); },
    toast: (...args) => effects.toasts.push(args),
    fetch: async () => { effects.requests += 1; return new Response('{}', { status: 200 }); },
    window: { ClientErrors: { report: (...args) => effects.errors.push(args) } },
    document: { getElementById: () => ({ style: { display: 'flex' } }) },
    AbortSignal, Date, JSON, Promise, setTimeout, clearTimeout, console,
  });
  context.ownerFixture = owners;
  return { context, effects, sessionId };
}

function installQueuePickerSubject(context, lifetimeOptions = {}) {
  const functions = [
    'qpCreateItemId',
    'qpStatusTimestamp',
    'qpEnsureItemMetadata',
    'promptContentToText',
    'qpImageUrl',
    'addSelectedPromptToQp',
  ].map(name => S.extractFunctionSource(S.indexHtml, name, { kind: 'function' }).text).join('\n');
  vm.runInContext(functions, context);
  installQueueLifetime(context, context.ownerFixture, lifetimeOptions);
}

function createQueuePickerContext(owners, sessionId, pickerValue) {
  const effects = { saves: 0, renders: 0, hydrated: [], errors: [], savedOwners: [] };
  const picker = { value: pickerValue };
  owners.window.TerminalQueueAttachments = {
    hydrate(images) { effects.hydrated.push(images); },
  };
  owners.window.ClientErrors = { report: scope => effects.errors.push(scope) };
  const context = vm.createContext({
    state: { token: 'token-A', sessions: owners.sessions },
    qpCurrentSession: sessionId,
    qpDraftLoadSeq: 17,
    qpDraftLoading: false,
    qpItems: [],
    qpItemIdCounter: 0,
    document: { getElementById: id => id === 'qp-prompt-select' ? picker : null },
    fetch: async () => { throw new Error('picker fixture must provide its controlled fetch'); },
    saveQpDraft(owner) { effects.saves += 1; effects.savedOwners.push({ id: owner?.id, identity: owner?.identity }); },
    renderQpItems() { effects.renders += 1; },
    window: owners.window,
    Date,
    Math,
    Number,
    Array,
    JSON,
    Promise,
    console,
  });
  context.ownerFixture = owners;
  installQueuePickerSubject(context);
  return { context, effects, picker };
}

function holdPickerJson(body) {
  let notifyEntered;
  let releaseRead;
  let nativeRead;
  const entered = new Promise(resolve => { notifyEntered = resolve; });
  const response = new Response(JSON.stringify(body), { status: 200 });
  const nativeJson = response.json.bind(response);
  response.json = () => new Promise((resolve, reject) => {
    notifyEntered();
    releaseRead = () => {
      if (!nativeRead) nativeRead = nativeJson().then(resolve, reject);
      return nativeRead;
    };
  });
  return { response, entered, release: () => releaseRead?.() };
}

function holdQueueNativeJson(body) {
  let controller;
  let notifyEntered;
  let released = false;
  const entered = new Promise(resolve => { notifyEntered = resolve; });
  const response = new Response(new ReadableStream({
    start(streamController) { controller = streamController; },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const nativeJson = response.json.bind(response);
  response.json = () => {
    notifyEntered();
    return nativeJson();
  };
  return {
    response,
    entered,
    release() {
      if (released) return false;
      released = true;
      controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
      controller.close();
      return true;
    },
  };
}

async function startHeldQueuePicker(t, owners, context, picker, promptId, payload) {
  const gate = holdPickerJson(payload);
  const requests = [];
  context.fetch = async url => { requests.push(url); return gate.response; };
  picker.value = String(promptId);
  const pending = vm.runInContext('addSelectedPromptToQp()', context);
  t.after(async () => {
    owners.runtime.invalidate();
    gate.release();
    await pending;
  });
  const reachedBody = await Promise.race([
    gate.entered.then(() => true),
    pending.then(() => false, error => { throw error; }),
  ]);
  assert.equal(reachedBody, true, 'actual picker handler must reach the held native response body');
  return { pending, gate, requests };
}

function installQueueLifetime(context, owners, lifetimeOptions = {}) {
  // B2: every subject installed here slices index.html functions (saveQpDraft, loadQpDraftForSession,
  // _handleQpDraftLoadFailure, qpRevalidateStaleDraft, …) that reach for the Queue Builder
  // draft-recovery globals. Declare them once, keeping whatever the harness set itself.
  for (const [name, value] of Object.entries(createQpDraftRecoveryGlobals())) {
    if (!(name in context)) context[name] = value;
  }
  const clientErrors = context.window?.ClientErrors;
  context.window = owners.window;
  if (clientErrors) context.window.ClientErrors = clientErrors;
  context.window.MemdaSession = context.window.MemdaSession || context.MemdaSession || {};
  context.MemdaSession = context.window.MemdaSession;
  context.window.fetch = (...args) => context.fetch(...args);
  context.qpDraftLifetime = S.RootQueueBuilderLifetime.createRootQueueBuilderLifetime({
    window: owners.window,
    getAccess: () => owners.window.CTMRootPrivateAccess,
    sessions: context.state.sessions,
    getView: () => ({ sessionId: context.qpCurrentSession, seq: context.qpDraftLoadSeq }),
    getToken: () => context.state.token,
    AbortController: Object.prototype.hasOwnProperty.call(lifetimeOptions, 'AbortController')
      ? lifetimeOptions.AbortController : AbortController,
    AbortSignal,
    setTimeout: context.qpLifetimeSetTimeout || setTimeout,
    clearTimeout: context.qpLifetimeClearTimeout || clearTimeout,
    onRetire: context.qpLifetimeOnRetire,
  });
}

// ---------------------------------------------------------------------------
// "Send Next" invokes the recovery policy the server published
// with an item's last failure instead of silently repeating an identity it already refused. These
// run the REAL sendQueueFromPanel manual branch through createQueueManualSendContext, so the
// policy gate, the identity it keeps or drops, and the single dispatch are the actual page code.
// ---------------------------------------------------------------------------

async function createSendNextPolicyFixture(sessionId, item, owners) {
  owners.sessions.set(sessionId, { id: sessionId, owner: 'A' });
  await owners.prepareNextOwner();
  const { context, effects } = createQueueManualSendContext(owners, sessionId, item);
  // Items that carry images reach the image-transport probe before dispatch; the fixture states it
  // explicitly instead of relying on an empty attachment list to short-circuit it.
  context._clientAgentTypeForSession = () => 'claude';
  context.window.TerminalImageTransport = { providerAcceptsImagePathPaste: () => false };
  context.window.submitPrompt = async (targetSessionId, text, options) => {
    effects.submits.push({ targetSessionId, text, options });
    return { status: 'sent', retryable: false, recoveryAction: 'none' };
  };
  return { context, effects };
}

// The tray's recovery gesture is the ONE route from a manager record into
// the queue, and it must reach the same item through the owner-fenced resend — or hand the record
// to the manager untouched. index.html keeps only the thin wrapper that supplies its own page state
// (qpItems/qpCurrentSession/resendQpItem) and the live manager.
function createRecoveryRouteFixture(options = {}) {
  const calls = [];
  const manager = options.manager || {
    records: new Map(),
    resend: (id, resendOptions) => { calls.push(['manager.resend', id, resendOptions]); return Promise.resolve({ ok: true }); },
    dismiss: id => { calls.push(['manager.dismiss', id]); return true; },
  };
  return {
    calls,
    deps: {
      getSessionId: () => options.viewedSession || 'session-A',
      getItems: () => options.items || [{ id: 'item-1', _submissionClientMessageId: 'sub-1' }],
      resendItem: async idx => { calls.push(['resendItem', idx]); return options.dispatched !== false; },
      getManager: () => manager,
    },
  };
}

// Fix: the review surface for a queue-owned item. It is a read-only snapshot of the
// exact live item, and it stays live only while the page identity it opened against still holds.
function createItemReviewHost(item) {
  const manager = { records: new Map() };
  const renders = [];
  const notices = [];
  const state = { items: [item], sessionId: 'session-A', manager };
  return {
    manager, renders, notices, state,
    deps: {
      getManager: () => state.manager,
      getSessionId: () => state.sessionId,
      getItems: () => state.items,
      notify: message => notices.push(message),
      renderReview: (record, isCurrent) => { renders.push({ record, isCurrent }); return record; },
    },
  };
}

function installQueueImageUploadSubject(context) {
  const functions = [
    'qpImageCollection',
    'qpReleaseImageObjectUrl',
    'qpRefreshAfterImageStateChange',
    'qpResolveImageUpload',
  ].map(name => S.extractFunctionSource(S.indexHtml, name, { kind: 'function' }).text).join('\n');
  vm.runInContext(`${functions}\nthis.resolveQueueImageUpload = qpResolveImageUpload;`, context);
}

function installQueueImageBlobUploadSubject(context) {
  const source = S.extractFunctionSource(S.indexHtml, 'qpUploadImageBlob', { kind: 'function' }).text;
  vm.runInContext(`${source}\nthis.uploadQueueImageBlob = qpUploadImageBlob;`, context);
}

function createQueueImageNormalizationFixture(owners) {
  let enterNormalization;
  let releaseNormalization;
  const normalizationEntered = new Promise(resolve => { enterNormalization = resolve; });
  const normalizationGate = new Promise(resolve => { releaseNormalization = resolve; });
  const uploaderCalls = [];
  const blob = { type: 'image/png', name: 'a.png' };
  const signalController = new AbortController();
  owners.sessions.set('same-session', { id: 'same-session', owner: 'A', view: { seq: 1 } });
  owners.window.CTMImage = {
    normalizeForProvider: async (input, options) => {
      enterNormalization({ input, options });
      await normalizationGate;
      return { blob: { type: 'image/jpeg', normalizedFrom: input }, filename: 'normalized-a.jpg',
        mimeType: 'image/jpeg', resized: true, width: 640, height: 480 };
    },
  };
  owners.window.CTMUploader = {
    upload: async options => {
      uploaderCalls.push(options);
      return { filename: 'uploaded-a.jpg', id: 'attachment-A', path: '/private/a.jpg' };
    },
  };
  const context = vm.createContext({
    window: owners.window,
    state: { token: 'token-A', sessions: owners.sessions },
    qpCurrentSession: 'same-session',
    qpDraftLoadSeq: 1,
    fetch: async () => { throw new Error('normalization test must not fetch'); },
    URLSearchParams,
    Promise,
    String,
    Number,
  });
  installQueueLifetime(context, owners);
  installQueueImageBlobUploadSubject(context);
  context.blob = blob;
  context.filename = 'a.png';
  context.uploadSignal = signalController.signal;
  context.uploadOwner = context.qpDraftLifetime.capture('same-session', 1);
  assert.ok(context.uploadOwner, 'normalization must start with a genuine owner A context');
  const pending = vm.runInContext(
    "uploadQueueImageBlob(blob, filename, uploadSignal, { requestId: 'stable-image-request-A', owner: uploadOwner })",
    context,
  );
  return {
    context, blob, uploaderCalls, normalizationEntered, pending, releaseNormalization,
    signal: signalController.signal,
  };
}

function createQueueImageUploadFixture(owners, contextName) {
  const effects = { renders: 0, inlineRenders: 0, editRenders: 0, saves: 0, flushes: 0, toasts: [] };
  const timers = [];
  const revoked = [];
  const markCalls = [];
  let entered;
  const uploadEntered = new Promise(resolve => { entered = resolve; });
  let resolveUpload;
  let rejectUpload;
  const uploadResult = new Promise((resolve, reject) => {
    resolveUpload = resolve;
    rejectUpload = reject;
  });
  const blob = { kind: 'held-image-blob' };
  const image = {
    clientId: 'queue-image-A', requestId: 'queue-image-request-A', filename: 'a.png',
    status: 'uploading', progress: 0, error: '', objectUrl: 'blob:queue-image-A',
    _uploadBlob: blob, _uploadFilename: 'a.png', _uploadAbortController: new AbortController(),
  };
  owners.sessions.set('same-session', { id: 'same-session', owner: 'A', view: { seq: 1 } });
  // Record the (collection, clientId) pair of every publish so a test can prove
  // WHICH collection a held upload resolved into, not just that the image object
  // changed status somewhere.
  owners.window.TerminalQueueAttachments = Object.freeze({
    ...S.TerminalQueueAttachments,
    markReady: (images, clientId, metadata) => {
      markCalls.push({ kind: 'ready', collection: images, clientId, metadata });
      return S.TerminalQueueAttachments.markReady(images, clientId, metadata);
    },
    markFailed: (images, clientId, message) => {
      markCalls.push({ kind: 'failed', collection: images, clientId, message });
      return S.TerminalQueueAttachments.markFailed(images, clientId, message);
    },
  });
  const context = vm.createContext({
    window: owners.window,
    state: { token: 'token-A', sessions: owners.sessions },
    qpCurrentSession: 'same-session',
    qpDraftLoadSeq: 1,
    qpInlineImages: contextName === 'inline' ? [image] : [],
    qpItems: contextName === 'inline' ? [] : [{ id: 'same-session-item-A', images: [image] }],
    qpEditingIdx: contextName === 'edit' ? 0 : -1,
    qpLifetimeSetTimeout: (callback, delay) => {
      const timer = { callback, delay, canceled: false };
      timers.push(timer);
      return timer;
    },
    qpLifetimeClearTimeout: timer => { if (timer) timer.canceled = true; },
    qpUploadImageBlob: (_blob, _filename, signal, options) => {
      context.uploadOptions = options;
      context.uploadSignal = signal;
      entered();
      return uploadResult;
    },
    renderQpInlineImagePreviews: () => { effects.inlineRenders += 1; },
    renderQpEditImageThumbnails: () => { effects.editRenders += 1; },
    renderQpItems: () => { effects.renders += 1; },
    qpFlushEditText: () => { effects.flushes += 1; },
    saveQpDraft: () => { effects.saves += 1; },
    toast: (...args) => effects.toasts.push(args),
    URL: { revokeObjectURL: url => revoked.push(url) },
    setTimeout: callback => { const timer = { callback }; timers.push(timer); return timer; },
    clearTimeout() {},
    Number, Array, Promise, Date, String, Error,
  });
  installQueueLifetime(context, owners);
  installQueueImageUploadSubject(context);
  const pending = vm.runInContext(`resolveQueueImageUpload(image, image._uploadBlob, image.filename, '${contextName}')`,
    Object.assign(context, { image }));
  // Mirrors addInlineToQp(): the SAME image objects are spliced out of the
  // source collection into a brand-new queue item while the upload is held.
  function moveImagesToNewItem(source, itemId) {
    const moved = source.splice(0, source.length);
    const item = {
      id: itemId, type: 'inline', promptId: null, title: itemId, text: '',
      status: 'pending', statusUpdatedAt: 1, images: moved,
    };
    context.qpItems.push(item);
    return { item, moved };
  }
  return {
    context, effects, image, timers, revoked, markCalls, uploadEntered, pending, resolveUpload, rejectUpload,
    moveImagesToNewItem,
    tAfter(t) {
      t.after(async () => {
        resolveUpload({ path: 'cleanup://released' });
        try { await pending; } finally { owners.runtime.invalidate(); }
      });
    },
  };
}

async function prepareQueueImageUploadOwnerA(owners) {
  const leaseA = await owners.prepareNextOwner();
  assert.equal(owners.runtime.createAccessFacade().isCurrent(leaseA), true,
    'the held upload must start under a genuine current owner A lease');
  return leaseA;
}

async function replaceQueueImageUploadOwner(owners, fixture) {
  await fixture.uploadEntered;
  owners.runtime.invalidate();
  const leaseB = await owners.prepareNextOwner();
  assert.equal(owners.runtime.createAccessFacade().isCurrent(leaseB), true);
  const context = fixture.context;
  context.qpCurrentSession = 'same-session';
  context.qpDraftLoadSeq = 2;
  context.state = { token: 'token-B', sessions: owners.sessions };
  const residentB = { id: 'same-session', owner: 'B', view: { seq: 2 } };
  owners.sessions.set('same-session', residentB);
  context.qpInlineImages = [];
  context.qpItems = [{ id: 'same-session-item-B', text: 'B draft', images: [fixture.image] }];
  // Keep A's image object resident in B so array membership alone incorrectly
  // makes an old callback look current; give it B-owned metadata to protect.
  Object.assign(fixture.image, { progress: 0.25, error: 'B metadata', status: 'uploading', objectUrl: 'blob:B-owned' });
}
exports.createQueueOwnerFixture = createQueueOwnerFixture;
exports.installQueueSyncSubject = installQueueSyncSubject;
exports.installQueueAdvanceSubject = installQueueAdvanceSubject;
exports.createQueueAdvanceContext = createQueueAdvanceContext;
exports.installQueueManualSendSubject = installQueueManualSendSubject;
exports.createQueueManualSendContext = createQueueManualSendContext;
exports.installActualQueueSnapshotOrdering = installActualQueueSnapshotOrdering;
exports.installQueueSaveSubject = installQueueSaveSubject;
exports.installQueueLoadSubject = installQueueLoadSubject;
exports.installQueueVerifyHandoffSubject = installQueueVerifyHandoffSubject;
exports.createQueueVerifyHandoffContext = createQueueVerifyHandoffContext;
exports.installQueuePickerSubject = installQueuePickerSubject;
exports.createQueuePickerContext = createQueuePickerContext;
exports.holdPickerJson = holdPickerJson;
exports.holdQueueNativeJson = holdQueueNativeJson;
exports.startHeldQueuePicker = startHeldQueuePicker;
exports.installQueueLifetime = installQueueLifetime;
exports.createSendNextPolicyFixture = createSendNextPolicyFixture;
exports.createRecoveryRouteFixture = createRecoveryRouteFixture;
exports.createItemReviewHost = createItemReviewHost;
exports.installQueueImageUploadSubject = installQueueImageUploadSubject;
exports.installQueueImageBlobUploadSubject = installQueueImageBlobUploadSubject;
exports.createQueueImageNormalizationFixture = createQueueImageNormalizationFixture;
exports.createQueueImageUploadFixture = createQueueImageUploadFixture;
exports.prepareQueueImageUploadOwnerA = prepareQueueImageUploadOwnerA;
exports.replaceQueueImageUploadOwner = replaceQueueImageUploadOwner;
