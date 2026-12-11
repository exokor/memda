'use strict';
const S = require('../state');
const installQueue = require('../parts/01-install-queue');
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');



test('a prompt picker response cannot move to a different view within the same genuine owner lease', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const residentA = { id: 'picker-view-A' };
  const residentB = { id: 'picker-view-B' };
  owners.sessions.set(residentA.id, residentA);
  owners.sessions.set(residentB.id, residentB);
  const lease = await owners.prepareNextOwner();
  assert.equal(owners.runtime.createAccessFacade().isCurrent(lease), true);
  const { context, effects, picker } = installQueue.createQueuePickerContext(owners, residentA.id, '51');
  const aItems = [{ id: 'A-view-item', type: 'inline', text: 'A view', title: 'A', status: 'pending', images: [] }];
  const bItems = [{ id: 'B-view-item', type: 'inline', text: 'B view', title: 'B', status: 'pending', images: [] }];
  context.qpItems = aItems;

  let releaseBody;
  let bodyRead;
  let pending;
  const bodyEntered = new Promise(resolve => { context.onPickerBodyEntered = resolve; });
  const response = new Response(JSON.stringify({ title: 'A view prompt', content: 'A view prompt body', images: [] }), { status: 200 });
  const nativeJson = response.json.bind(response);
  response.json = () => new Promise((resolve, reject) => {
    context.onPickerBodyEntered();
    releaseBody = () => {
      if (!bodyRead) bodyRead = nativeJson().then(resolve, reject);
      return bodyRead;
    };
  });
  context.fetch = async () => response;
  t.after(async () => {
    owners.runtime.invalidate();
    releaseBody?.();
    if (pending) await pending;
  });

  pending = vm.runInContext('addSelectedPromptToQp()', context);
  const reachedBody = await Promise.race([
    bodyEntered.then(() => true),
    pending.then(() => false, error => { throw error; }),
  ]);
  assert.equal(reachedBody, true, 'actual picker must reach the held native response body');
  context.qpCurrentSession = residentB.id;
  context.qpDraftLoadSeq += 1;
  context.qpItems = bItems;
  picker.value = '52';
  releaseBody();
  await pending;

  assert.equal(context.qpItems, bItems, 'the captured A view cannot adopt the same-lease B view array');
  assert.deepEqual(bItems, [{ id: 'B-view-item', type: 'inline', text: 'B view', title: 'B', status: 'pending', images: [] }]);
  assert.deepEqual({ saves: effects.saves, renders: effects.renders, picker: picker.value }, {
    saves: 0, renders: 0, picker: '52',
  }, 'the stale same-owner view cannot save, render, or clear the current view picker');
  assert.equal(owners.runtime.createAccessFacade().isCurrent(lease), true,
    'the test changes view identity without replacing or faking the real owner lease');
});

test('a prompt picker response cannot adopt a same-lease replacement resident with the same ID', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const sessionId = 'picker-replaced-resident';
  const residentA = { id: sessionId, owner: 'A' };
  owners.sessions.set(sessionId, residentA);
  const lease = await owners.prepareNextOwner();
  const { context, effects, picker } = installQueue.createQueuePickerContext(owners, sessionId, '');
  const bItems = [{ id: 'B-resident-item', type: 'inline', text: 'B resident', title: 'B', status: 'pending', images: [] }];
  const held = await installQueue.startHeldQueuePicker(t, owners, context, picker, 61, {
    title: 'A resident prompt', content: 'A resident prompt body', images: [],
  });
  context.state.sessions.set(sessionId, { id: sessionId, owner: 'B' });
  context.qpItems = bItems;
  picker.value = '62';
  held.gate.release();
  await held.pending;

  assert.equal(context.qpItems, bItems);
  assert.deepEqual(bItems, [{ id: 'B-resident-item', type: 'inline', text: 'B resident', title: 'B', status: 'pending', images: [] }]);
  assert.deepEqual({ saves: effects.saves, renders: effects.renders, errors: effects.errors, picker: picker.value }, {
    saves: 0, renders: 0, errors: [], picker: '62',
  });
  assert.equal(owners.runtime.createAccessFacade().isCurrent(lease), true,
    'resident replacement is detected independently of genuine owner-lease retirement');
});

test('a prompt picker response fails closed on raw auth replacement without UI reprepare', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const sessionId = 'picker-raw-auth-replacement';
  owners.sessions.set(sessionId, { id: sessionId });
  const lease = await owners.prepareNextOwner();
  assert.equal(owners.runtime.createAccessFacade().isCurrent(lease), true);
  const { context, effects, picker } = installQueue.createQueuePickerContext(owners, sessionId, '71');
  const aItems = [{ id: 'original-item', type: 'inline', text: 'original', title: 'original', status: 'pending', images: [] }];
  context.qpItems = aItems;
  const held = await installQueue.startHeldQueuePicker(t, owners, context, picker, 71, {
    title: 'Raw owner prompt', content: 'Raw owner prompt body', images: [],
  });
  owners.changeOwnerWithoutPrepare();
  held.gate.release();
  await held.pending;

  assert.equal(context.qpItems, aItems);
  assert.deepEqual(aItems, [{ id: 'original-item', type: 'inline', text: 'original', title: 'original', status: 'pending', images: [] }]);
  assert.deepEqual({ saves: effects.saves, renders: effects.renders, errors: effects.errors, picker: picker.value }, {
    saves: 0, renders: 0, errors: [], picker: '71',
  }, 'genuine verifyCurrent, not a fake auth flag, denies the raw-auth replacement');
});

test('a prompt picker keeps a newer selection made while its original result is held', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const sessionId = 'picker-selection-change';
  owners.sessions.set(sessionId, { id: sessionId });
  await owners.prepareNextOwner();
  const { context, effects, picker } = installQueue.createQueuePickerContext(owners, sessionId, '81');
  const items = [];
  context.qpItems = items;
  const held = await installQueue.startHeldQueuePicker(t, owners, context, picker, 81, {
    title: 'Original selection', content: 'Original selection body', images: [],
  });
  picker.value = '82';
  held.gate.release();
  await held.pending;

  assert.equal(items.length, 1);
  assert.equal(items[0].promptId, 81, 'the response stays bound to the original click intent');
  assert.equal(picker.value, '82', 'a newer picker selection is not cleared by the old completion');
  assert.deepEqual({ saves: effects.saves, renders: effects.renders, savedTarget: effects.savedOwners[0]?.id }, {
    saves: 1, renders: 1, savedTarget: sessionId,
  });
});

test('non-OK and malformed prompt responses report safely without changing picker or queue', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const sessionId = 'picker-failed-response';
  owners.sessions.set(sessionId, { id: sessionId });
  await owners.prepareNextOwner();
  const { context, effects, picker } = installQueue.createQueuePickerContext(owners, sessionId, '91');
  const items = [{ id: 'stable-item', type: 'inline', text: 'stable', title: 'stable', status: 'pending', images: [] }];
  context.qpItems = items;
  const nonOk = new Response(JSON.stringify({ message: 'private fixture detail' }), { status: 503 });
  const malformed = new Response('not-json', { status: 200 });
  const responses = [nonOk, malformed];
  context.fetch = async () => responses.shift();

  await vm.runInContext('addSelectedPromptToQp()', context);
  assert.equal(picker.value, '91');
  picker.value = '92';
  await vm.runInContext('addSelectedPromptToQp()', context);

  assert.equal(context.qpItems, items);
  assert.deepEqual(items, [{ id: 'stable-item', type: 'inline', text: 'stable', title: 'stable', status: 'pending', images: [] }]);
  assert.deepEqual({ saves: effects.saves, renders: effects.renders, errors: effects.errors, picker: picker.value }, {
    saves: 0, renders: 0, errors: ['queue-picker', 'queue-picker'], picker: '92',
  }, 'only a fixed diagnostic category escapes; response body details stay private');
});

test('a held prompt body remains denied after lease retirement without AbortController', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const sessionId = 'picker-no-abort-controller';
  owners.sessions.set(sessionId, { id: sessionId });
  await owners.prepareNextOwner();
  const { context, effects, picker } = installQueue.createQueuePickerContext(owners, sessionId, '101');
  installQueue.installQueuePickerSubject(context, { AbortController: false });
  const items = [{ id: 'still-current', type: 'inline', text: 'held', title: 'held', status: 'pending', images: [] }];
  context.qpItems = items;
  const held = await installQueue.startHeldQueuePicker(t, owners, context, picker, 101, {
    title: 'Held prompt', content: 'Held prompt body', images: [],
  });
  owners.runtime.invalidate();
  held.gate.release();
  await held.pending;

  assert.deepEqual(items, [{ id: 'still-current', type: 'inline', text: 'held', title: 'held', status: 'pending', images: [] }]);
  assert.deepEqual({ saves: effects.saves, renders: effects.renders, errors: effects.errors, picker: picker.value }, {
    saves: 0, renders: 0, errors: [], picker: '101',
  }, 'original lease checks deny the continuation even when no abort signal exists');
});

test('load does not cache or render after its optional save resumes under a genuine same-id B owner', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const residentA = { id: 'same-session', owner: 'A' };
  const leaseA = await owners.prepareNextOwner();
  assert.equal(owners.runtime.createAccessFacade().isCurrent(leaseA), true,
    'the held load starts under a prepared genuine A owner');
  const signals = { responseBody: null, saveEntered: null, releaseBody: null, releaseSave: null };
  const bodyEntered = new Promise(resolve => { signals.responseBody = resolve; });
  const saveEntered = new Promise(resolve => { signals.saveEntered = resolve; });
  const saveGate = new Promise(resolve => { signals.releaseSave = resolve; });
  let pending;
  t.after(async () => {
    owners.runtime.invalidate();
    signals.releaseBody?.();
    signals.releaseSave?.();
    if (pending) await pending;
  });
  const effects = { renders: 0 };
  const responseA = new Response(JSON.stringify({ mode: 'manual', items: [{ id: 'A-item', type: 'inline',
    text: 'A private draft', title: 'A', status: 'confirming', statusUpdatedAt: 1, images: [] }] }), { status: 200 });
  const nativeJson = responseA.json.bind(responseA);
  responseA.json = () => {
    signals.responseBody();
    let bodyRead;
    return new Promise((resolve, reject) => {
      signals.releaseBody = () => {
        if (!bodyRead) bodyRead = nativeJson().then(resolve, reject);
        return bodyRead;
      };
    });
  };
  let reportedLoadError = null;
  const context = vm.createContext({
    state: { token: 'token-A', sessions: new Map([['same-session', residentA]]) },
    qpCurrentSession: null, qpDraftLoadSeq: 0, qpEditingIdx: -1, qpEditDraft: null,
    qpItems: [], qpMode: 'manual', qpDraftLoading: false, qpDraftLoadError: '',
    qpDraftLoadState: new Map(), qpDraftFailureEpisodeActive: false, qpDeferredDraftReloads: new Map(),
    qpDraftSaveChains: new Map(), qpDraftSavePendingCounts: new Map(), qpDraftLastSavedSignatures: new Map(),
    qpDraftRevalidateTimers: new Map(), qpAgentDraftSaveTimers: new Map(),
    fetch: async () => responseA,
    qpEnsureItemsMetadata: items => items,
    qpCloneDraftItems: items => JSON.parse(JSON.stringify(items || [])),
    qpDisposeQueueItems() {}, qpClearEditDraft() {}, qpSetRefreshHint() {}, renderQpItems: () => { effects.renders += 1; },
    updateQpModeBtn() {}, clearDegradedIndicator() {}, clearToastByKey() {}, qpDraftFailureDetail() {}, toast() {},
    qpReconcilePersistedSubmissionItems: async () => false,
    qpNormalizeUnresolvedAfterReload: items => items.some(item => item.status === 'confirming'),
    qpSerializeQueueItemsForDraft: items => JSON.parse(JSON.stringify(items)),
    refreshQpPromptItems: async () => {}, syncQpDraftWithServerQueue: async () => false,
    qpQueuePanelVisible: () => true, qpDraftSavePending: () => false, qpScheduleDraftRevalidate() {},
    saveQpDraft: () => { signals.saveEntered(); return saveGate; },
    window: { fetch: async () => responseA, ClientErrors: { report: (_scope, error) => { reportedLoadError = error; } } },
    document: { getElementById: () => null },
    AbortSignal,
    Date,
  });
  context.ownerFixture = owners;
  installQueue.installQueueLoadSubject(context);

  pending = vm.runInContext('loadQpDraftForSession("same-session")', context);
  const bodyProgress = await Promise.race([
    bodyEntered.then(() => ({ kind: 'body' })),
    pending.then(
      () => ({ kind: 'settled' }),
      error => ({ kind: 'rejected', error }),
    ),
  ]);
  assert.equal(bodyProgress.kind, 'body',
    `load must reach the held native response body; it settled early (${bodyProgress.kind}: ${reportedLoadError?.message || bodyProgress.error?.message || 'no captured error'})`);
  signals.releaseBody();
  const saveProgress = await Promise.race([
    saveEntered.then(() => ({ kind: 'save' })),
    pending.then(
      () => ({ kind: 'settled' }),
      error => ({ kind: 'rejected', error }),
    ),
  ]);
  assert.equal(saveProgress.kind, 'save',
    `load must reach its optional save continuation; it settled early (${saveProgress.kind}: ${reportedLoadError?.message || saveProgress.error?.message || 'no captured error'})`);
  owners.runtime.invalidate();
  const leaseB = await owners.prepareNextOwner();
  assert.equal(owners.runtime.createAccessFacade().isCurrent(leaseB), true);
  const residentB = { id: 'same-session', owner: 'B' };
  context.state.sessions.set('same-session', residentB);
  const bState = { generation: 2, lastGoodItems: ['B-cache'], lastGoodMode: 'auto', lastGoodAt: 2 };
  context.qpDraftLoadState.set('same-session', bState);
  context.state.token = 'token-B';
  signals.releaseSave();
  await pending;
  assert.equal(context.qpDraftLoadState.get('same-session'), bState,
    'the retired A continuation must not replace B cache state');
  assert.deepEqual(bState.lastGoodItems, ['B-cache']);
  assert.equal(effects.renders, 1, 'only A’s synchronous loading paint happened before retirement');

  // B's current load still publishes and caches its own response.
  context.fetch = async () => new Response(JSON.stringify({ mode: 'manual', items: [{ id: 'B-item', type: 'inline',
    text: 'B current draft', title: 'B', status: 'pending', statusUpdatedAt: 2, images: [] }] }), { status: 200 });
  await vm.runInContext('loadQpDraftForSession("same-session")', context);
  assert.equal(context.qpDraftLoadState.get('same-session').lastGoodItems[0].text, 'B current draft');
  assert.ok(effects.renders > 1);
  owners.runtime.invalidate();
});

test('a queued A draft save cannot use B token or mutate B same-session save state', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const leaseA = await owners.prepareNextOwner();
  assert.equal(owners.runtime.createAccessFacade().isCurrent(leaseA), true);
  const residentA = { id: 'same-session', owner: 'A' };

  let releasePrior;
  const prior = new Promise(resolve => { releasePrior = resolve; });
  t.after(() => { owners.runtime.invalidate(); releasePrior(); });
  const requests = [];
  const effects = { failures: [], degraded: [], schedules: [] };
  const context = vm.createContext({
    state: { token: 'token-A', sessions: new Map([['same-session', residentA]]) },
    qpCurrentSession: 'same-session', qpDraftLoadSeq: 12,
    qpItems: [{ id: 'A-item', type: 'inline', text: 'A draft', title: 'A', status: 'pending', statusUpdatedAt: 1, images: [] }],
    qpMode: 'manual',
    qpEditingIdx: -1,
    qpDraftSaveChains: new Map([['same-session', prior]]),
    qpDraftSavePendingCounts: new Map(),
    qpDeferredDraftReloads: new Map(),
    qpDraftLastSavedSignatures: new Map(),
    qpDraftLoadState: new Map([['same-session', { generation: 1, lastGoodItems: ['initial'], lastGoodMode: 'manual', lastGoodAt: 1 }]]),
    qpDraftLoading: false,
    qpSerializeQueueItemsForDraft: items => JSON.parse(JSON.stringify(items)),
    qpCreateItemId: () => 'unexpected-generated-id',
    qpDraftFailureDetail: (...args) => effects.degraded.push(args),
    qpScheduleDraftRevalidate: (...args) => effects.schedules.push(args),
    qpRetryAfterMs: () => 0,
    fetch: async (url, options) => {
      requests.push({ url, options });
      return new Response(null, { status: 204 });
    },
    window: {
      TerminalQueueAttachments: { hydrate() {} },
      ClientErrors: { report: (...args) => effects.failures.push(args) },
    },
    console: { warn() {} },
    Date,
    JSON,
    Promise,
    setTimeout,
  });
  Object.assign(owners.window, context.window);
  context.window = owners.window;
  context.ownerFixture = owners;
  installQueue.installQueueSaveSubject(context);

  const ownerA = vm.runInContext('qpDraftLifetime.capture("same-session", 12, { viewScoped: false })', context);
  context.qpDraftLoadState.get('same-session')._qpOwnerIdentity = ownerA.identity;
  context.qpDraftSaveChains.set('same-session', { identity: ownerA.identity, promise: prior });

  const pending = vm.runInContext('saveQpDraft()', context);
  await S.waitFor(() => context.qpDraftSavePendingCounts.get('same-session')?.count === 1, {
    intervalMs: 10, label: 'A save entered its controlled chain',
  });
  assert.equal(context.qpDraftSavePendingCounts.get('same-session').count, 1);
  owners.runtime.invalidate();
  const leaseB = await owners.prepareNextOwner();
  assert.equal(owners.runtime.createAccessFacade().isCurrent(leaseB), true);
  const residentB = { id: 'same-session', owner: 'B' };
  context.state.sessions.set('same-session', residentB);
  context.state.token = 'token-B';
  const ownerB = vm.runInContext('qpDraftLifetime.capture("same-session", 12, { viewScoped: false })', context);

  // Same-SID entries now represent B's live state. The old queued completion
  // must neither issue A's captured payload under B's token nor touch these.
  context.qpDraftSavePendingCounts.set('same-session', { identity: ownerB.identity, count: 7 });
  context.qpDraftLastSavedSignatures.set('same-session', { identity: ownerB.identity, signature: 'B-signature' });
  context.qpDeferredDraftReloads.set('same-session', ownerB.identity);
  context.qpDraftLoadState.set('same-session', {
    generation: 2, lastGoodItems: ['B-cache'], lastGoodMode: 'auto', lastGoodAt: 22, _qpOwnerIdentity: ownerB.identity,
  });
  releasePrior();
  await pending;

  assert.equal(requests.length, 0, 'retired A must not issue its queued draft PUT');
  assert.equal(context.qpDraftSavePendingCounts.get('same-session').count, 7,
    'retired A must not decrement B pending count');
  assert.equal(context.qpDraftLastSavedSignatures.get('same-session').signature, 'B-signature');
  assert.equal(context.qpDeferredDraftReloads.get('same-session'), ownerB.identity,
    'retired A must not consume B deferred reload');
  assert.equal(context.state.sessions.get('same-session'), residentB,
    'same-id resident replacement remains B when stale A save settles');
  assert.deepEqual(context.qpDraftLoadState.get('same-session').lastGoodItems, ['B-cache'],
    'retired A must not replace B cache');

  // A fresh B save remains permitted and uses B state while B owns the runtime.
  context.qpItems = [{ id: 'B-item', type: 'inline', text: 'B draft', title: 'B', status: 'pending', statusUpdatedAt: 2, images: [] }];
  context.qpDraftSavePendingCounts.delete('same-session');
  context.qpDeferredDraftReloads.delete('same-session');
  await vm.runInContext('saveQpDraft()', context);
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /token=token-B/);
  assert.equal(JSON.parse(requests[0].options.body).items[0].text, 'B draft');

  // Same-owner serial saves each own one pending decrement; only the final
  // completion may consume the owner’s deferred reload.
  context.qpDeferredDraftReloads.set('same-session', ownerB.identity);
  let releaseFirstPut;
  let releaseSecondPut;
  let enterFirstPut;
  let enterSecondPut;
  const firstPutEntered = new Promise(resolve => { enterFirstPut = resolve; });
  const secondPutEntered = new Promise(resolve => { enterSecondPut = resolve; });
  let putIndex = 0;
  t.after(() => { owners.runtime.invalidate(); releaseFirstPut?.(); releaseSecondPut?.(); });
  context.fetch = async (url, options) => {
    requests.push({ url, options });
    putIndex += 1;
    return new Promise(resolve => {
      if (putIndex === 1) { releaseFirstPut = () => resolve(new Response(null, { status: 204 })); enterFirstPut(); }
      else { releaseSecondPut = () => resolve(new Response(null, { status: 204 })); enterSecondPut(); }
    });
  };
  context.qpItems = [{ id: 'B-save-1', type: 'inline', text: 'B save one', title: 'B', status: 'pending', statusUpdatedAt: 3, images: [] }];
  const saveOne = vm.runInContext('saveQpDraft()', context);
  await S.waitFor(() => context.qpDraftSavePendingCounts.get('same-session')?.count === 1, {
    intervalMs: 10, label: 'first serial save entered its controlled chain',
  });
  await firstPutEntered;
  context.qpItems = [{ id: 'B-save-2', type: 'inline', text: 'B save two', title: 'B', status: 'pending', statusUpdatedAt: 4, images: [] }];
  const saveTwo = vm.runInContext('saveQpDraft()', context);
  await S.waitFor(() => context.qpDraftSavePendingCounts.get('same-session')?.count === 2, {
    intervalMs: 10, label: 'second serial save entered its controlled chain',
  });
  releaseFirstPut();
  await secondPutEntered;
  const deferredAfterFirst = context.qpDeferredDraftReloads.get('same-session');
  releaseSecondPut();
  await Promise.all([saveOne, saveTwo]);
  assert.equal(deferredAfterFirst, ownerB.identity,
    'the first serial finalizer must leave the deferred reload for the later pending save');
  assert.equal(context.qpDeferredDraftReloads.has('same-session'), false);
  assert.equal(effects.schedules.length, 1);
  owners.runtime.invalidate();
});

test('retired Queue image progress and successful upload cannot publish into B same-session state', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  await installQueue.prepareQueueImageUploadOwnerA(owners);
  const fixture = installQueue.createQueueImageUploadFixture(owners, 'inline');
  fixture.tAfter(t);
  await installQueue.replaceQueueImageUploadOwner(owners, fixture);
  const before = { progress: fixture.image.progress, error: fixture.image.error, status: fixture.image.status };
  const progressAccepted = await fixture.context.uploadOptions.onChange({
    requestId: 'late-A-request', progress: 0.9, reason: '', status: 'uploading',
  });
  const progressObservation = {
    metadata: { progress: fixture.image.progress, error: fixture.image.error, status: fixture.image.status },
    renders: fixture.effects.renders + fixture.effects.inlineRenders + fixture.effects.editRenders,
    saves: fixture.effects.saves,
    flushes: fixture.effects.flushes,
    toasts: fixture.effects.toasts.slice(),
  };
  fixture.resolveUpload({ path: 'uploaded://image-A', filename: 'a.png' });
  await fixture.pending;
  assert.deepEqual(progressObservation.metadata, before,
    'A progress must not alter the aliased B image metadata');
  assert.equal(progressObservation.renders, 0, 'A progress must not render B');
  assert.equal(progressObservation.saves, 0, 'A progress must not save B');
  assert.equal(progressObservation.flushes, 0, 'A progress must not flush B edits');
  assert.deepEqual(progressObservation.toasts, [], 'A progress must not toast for B');
  assert.equal(progressAccepted, false, 'a retired progress update reports that it was discarded');
  assert.deepEqual({ progress: fixture.image.progress, error: fixture.image.error, status: fixture.image.status }, before,
    'A success must not mark B metadata ready');
  assert.equal(fixture.effects.renders + fixture.effects.inlineRenders + fixture.effects.editRenders, 0);
  assert.equal(fixture.effects.saves, 0);
  assert.equal(fixture.effects.flushes, 0);
  assert.deepEqual(fixture.effects.toasts, []);
});

test('retired Queue image rejection cannot fail or toast against B same-session state', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  await installQueue.prepareQueueImageUploadOwnerA(owners);
  const fixture = installQueue.createQueueImageUploadFixture(owners, 'inline');
  fixture.tAfter(t);
  await installQueue.replaceQueueImageUploadOwner(owners, fixture);
  const before = { progress: fixture.image.progress, error: fixture.image.error, status: fixture.image.status };
  fixture.rejectUpload(new Error('late A upload failure'));
  await fixture.pending;
  assert.deepEqual({ progress: fixture.image.progress, error: fixture.image.error, status: fixture.image.status }, before,
    'A rejection must not mark B metadata failed');
  assert.equal(fixture.effects.renders + fixture.effects.inlineRenders + fixture.effects.editRenders, 0);
  assert.equal(fixture.effects.saves, 0);
  assert.equal(fixture.effects.flushes, 0);
  assert.deepEqual(fixture.effects.toasts, []);
});

test('current Queue image upload keeps its ready, edit flush, render and save behavior', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  await installQueue.prepareQueueImageUploadOwnerA(owners);
  const fixture = installQueue.createQueueImageUploadFixture(owners, 'edit');
  fixture.tAfter(t);
  await fixture.uploadEntered;
  fixture.resolveUpload({ path: 'uploaded://image-A', filename: 'a.png' });
  await fixture.pending;
  assert.equal(fixture.image.status, 'ready');
  assert.equal(fixture.image.path, 'uploaded://image-A');
  assert.equal(fixture.effects.editRenders, 1);
  assert.equal(fixture.effects.flushes, 1);
  assert.equal(fixture.effects.saves, 2,
    'edit uploads save once before upload and once after ready metadata is applied');
  assert.equal(fixture.timers.length, 1, 'the current owner still schedules object URL cleanup');
});

test('retired Queue image cleanup timer must not revoke a B-owned object URL', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  await installQueue.prepareQueueImageUploadOwnerA(owners);
  const fixture = installQueue.createQueueImageUploadFixture(owners, 'inline');
  fixture.tAfter(t);
  await fixture.uploadEntered;
  fixture.resolveUpload({ path: 'uploaded://image-A', filename: 'a.png' });
  await fixture.pending;
  assert.equal(fixture.timers.length, 1);
  const cleanupCallback = fixture.timers[0].callback;
  await installQueue.replaceQueueImageUploadOwner(owners, fixture);
  cleanupCallback();
  assert.deepEqual(fixture.revoked, ['blob:queue-image-A'],
    'retirement releases the captured A URL once and never revokes B URL');
  assert.equal(fixture.image.objectUrl, 'blob:B-owned');
  assert.equal(fixture.timers[0].delay, 1000, 'the live preview retains its one-second grace period');
});

// "+ Add during image upload": addInlineToQp() splices the very same image
// objects out of the inline collection into a brand-new queue item while the
// upload is still held. The held upload must follow the object into its current
// collection instead of stranding it in 'uploading' forever — but the pending
// inline image is the ONLY thing that may cross that transition.
test('a held inline Queue image upload publishes ready into the item collection it moved into', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  await installQueue.prepareQueueImageUploadOwnerA(owners);
  const fixture = installQueue.createQueueImageUploadFixture(owners, 'inline');
  fixture.tAfter(t);
  await fixture.uploadEntered;
  const { item, moved } = fixture.moveImagesToNewItem(fixture.context.qpInlineImages, 'moved-inline-item');
  assert.equal(moved.length, 1, 'the + Add move carries the held image out of the inline collection');
  assert.equal(moved[0], fixture.image, 'the move must transfer the exact same image object');
  assert.equal(fixture.context.qpInlineImages.length, 0);
  fixture.resolveUpload({ path: 'uploaded://image-A', filename: 'a.png' });
  const result = await fixture.pending;
  assert.equal(result, true, 'a same-owner draft-internal move must still publish the ready upload');
  assert.equal(fixture.image.status, 'ready');
  assert.equal(fixture.image.path, 'uploaded://image-A');
  assert.deepEqual(fixture.markCalls.map(call => call.kind), ['ready'],
    'markReady must run exactly once for the moved image');
  assert.equal(fixture.markCalls[0].collection, item.images,
    'markReady must target the collection the image now lives in');
  assert.equal(fixture.effects.saves, 1, 'the ready image is persisted from the moved collection');
  assert.equal(fixture.effects.inlineRenders, 1);
  assert.equal(fixture.effects.renders, 1);
  assert.equal(fixture.timers.length, 1, 'object URL cleanup is still scheduled exactly once');
  assert.equal(fixture.timers[0].delay, 1000);
  assert.deepEqual(fixture.revoked, [], 'the live preview keeps its object URL until the cleanup timer runs');
});

test('a moved Queue image replaced by a same-id clone never inherits the held upload', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  await installQueue.prepareQueueImageUploadOwnerA(owners);
  const fixture = installQueue.createQueueImageUploadFixture(owners, 'inline');
  fixture.tAfter(t);
  await fixture.uploadEntered;
  const { item } = fixture.moveImagesToNewItem(fixture.context.qpInlineImages, 'moved-inline-item');
  const replacement = { ...fixture.image, status: 'uploading', progress: 0, error: '' };
  item.images[0] = replacement;
  fixture.resolveUpload({ path: 'uploaded://image-A', filename: 'a.png' });
  assert.equal(await fixture.pending, false,
    'a same-clientId replacement object must not inherit the in-flight request');
  assert.equal(replacement.status, 'uploading', 'the replacement keeps its own state');
  assert.equal(replacement.path, undefined);
  assert.deepEqual(fixture.markCalls, [], 'no publish may target a collection that does not hold the captured object');
  assert.deepEqual(fixture.revoked, ['blob:queue-image-A'], 'the captured object URL is released once');
  assert.equal(fixture.effects.saves, 0);
  assert.equal(fixture.effects.inlineRenders + fixture.effects.renders + fixture.effects.editRenders, 0);
});

test('a moved Queue image removed from the draft never publishes the held upload', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  await installQueue.prepareQueueImageUploadOwnerA(owners);
  const fixture = installQueue.createQueueImageUploadFixture(owners, 'inline');
  fixture.tAfter(t);
  await fixture.uploadEntered;
  const { item } = fixture.moveImagesToNewItem(fixture.context.qpInlineImages, 'moved-inline-item');
  item.images.splice(0, item.images.length);
  fixture.context.qpItems.splice(0, fixture.context.qpItems.length);
  fixture.resolveUpload({ path: 'uploaded://image-A', filename: 'a.png' });
  assert.equal(await fixture.pending, false,
    'an image that is no longer a current member of any owned collection must not publish');
  assert.equal(fixture.image.status, 'uploading', 'the released image keeps its last observed state');
  assert.deepEqual(fixture.markCalls, []);
  assert.deepEqual(fixture.revoked, ['blob:queue-image-A']);
  assert.equal(fixture.effects.saves, 0);
  assert.equal(fixture.effects.inlineRenders + fixture.effects.renders + fixture.effects.editRenders, 0);
});

test('a Queue image already bound to its queue item cannot be re-targeted to another item', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  await installQueue.prepareQueueImageUploadOwnerA(owners);
  const fixture = installQueue.createQueueImageUploadFixture(owners, 'inline');
  fixture.tAfter(t);
  await fixture.uploadEntered;
  const first = fixture.moveImagesToNewItem(fixture.context.qpInlineImages, 'moved-inline-item');
  const ownedProgress = await fixture.context.uploadOptions.onChange({
    requestId: 'moved-request', progress: 0.5, reason: '', status: 'uploading',
  });
  assert.equal(ownedProgress, true,
    'the pending inline image is bound to the + Add item, so its progress still owns the upload');
  const second = fixture.moveImagesToNewItem(first.item.images, 'other-queue-target');
  assert.equal(second.moved[0], fixture.image);
  fixture.resolveUpload({ path: 'uploaded://image-A', filename: 'a.png' });
  assert.equal(await fixture.pending, false,
    'once bound to its item, another collection change is a different queue target and must not publish');
  assert.equal(second.item.images[0].status, 'uploading');
  assert.deepEqual(fixture.markCalls, []);
  assert.deepEqual(fixture.revoked, ['blob:queue-image-A']);
});

test('a Queue image that started in an item is never re-targeted to another item', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  await installQueue.prepareQueueImageUploadOwnerA(owners);
  const fixture = installQueue.createQueueImageUploadFixture(owners, 'item');
  fixture.tAfter(t);
  await fixture.uploadEntered;
  const targetA = fixture.context.qpItems[0];
  assert.equal(targetA.images[0], fixture.image, 'the held upload must start bound to item A');
  assert.equal(fixture.context.qpInlineImages.includes(fixture.image), false);
  // An item-started image is not an inline pending image, so the pre-dispatch
  // non-inline save has already happened by the time the upload is held.
  const savesBeforeMove = fixture.effects.saves;
  const { item: targetB, moved } = fixture.moveImagesToNewItem(targetA.images, 'other-queue-target');
  assert.equal(moved[0], fixture.image, 'the move carries the exact same object');
  const progressAccepted = await fixture.context.uploadOptions.onChange({
    requestId: 'retargeted-request', progress: 0.7, reason: '', status: 'uploading',
  });
  assert.equal(progressAccepted, false, 'an item -> item change of target is not the inline -> item transition');
  fixture.resolveUpload({ path: 'uploaded://image-A', filename: 'a.png' });
  assert.equal(await fixture.pending, false, 'a re-targeted item image must not publish');
  assert.equal(targetB.images[0].status, 'uploading', 'the other item keeps its own state');
  assert.deepEqual(fixture.markCalls, []);
  assert.deepEqual(fixture.revoked, ['blob:queue-image-A'], 'the captured object URL is released once');
  assert.equal(fixture.effects.saves, savesBeforeMove, 'a re-targeted image must not be re-saved');
  assert.equal(fixture.effects.inlineRenders + fixture.effects.renders + fixture.effects.editRenders, 0);
});

test('a held inline Queue image that fails after moving marks the current collection failed', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  await installQueue.prepareQueueImageUploadOwnerA(owners);
  const fixture = installQueue.createQueueImageUploadFixture(owners, 'inline');
  fixture.tAfter(t);
  await fixture.uploadEntered;
  const { item } = fixture.moveImagesToNewItem(fixture.context.qpInlineImages, 'moved-inline-item');
  fixture.rejectUpload(new Error('moved upload failed'));
  assert.equal(await fixture.pending, false);
  assert.equal(fixture.image.status, 'failed');
  assert.equal(fixture.image.error, 'moved upload failed');
  assert.equal(fixture.image.progress, 0);
  assert.deepEqual(fixture.markCalls.map(call => call.kind), ['failed']);
  assert.equal(fixture.markCalls[0].collection, item.images,
    'markFailed must target the collection the image now lives in');
  assert.equal(fixture.markCalls[0].message, 'moved upload failed');
  assert.equal(fixture.effects.saves, 1, 'the failed moved image is persisted from the moved collection');
  assert.equal(fixture.effects.inlineRenders, 1);
  assert.equal(fixture.effects.toasts.length, 1);
});

test('a moved Queue image upload cannot publish after the root owner is replaced', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  await installQueue.prepareQueueImageUploadOwnerA(owners);
  const fixture = installQueue.createQueueImageUploadFixture(owners, 'inline');
  fixture.tAfter(t);
  await fixture.uploadEntered;
  fixture.moveImagesToNewItem(fixture.context.qpInlineImages, 'moved-inline-item');
  await installQueue.replaceQueueImageUploadOwner(owners, fixture);
  const before = { progress: fixture.image.progress, error: fixture.image.error, status: fixture.image.status };
  fixture.resolveUpload({ path: 'uploaded://image-A', filename: 'a.png' });
  assert.equal(await fixture.pending, false,
    'a retired owner must not publish even into a collection that holds the same object');
  assert.deepEqual({ progress: fixture.image.progress, error: fixture.image.error, status: fixture.image.status }, before,
    'the moved image must keep the replacement owner metadata untouched');
  assert.deepEqual(fixture.markCalls, []);
  assert.equal(fixture.effects.saves, 0);
  assert.equal(fixture.effects.inlineRenders + fixture.effects.renders + fixture.effects.editRenders, 0);
});

test('a moved Queue image upload cannot publish after the queue view sequence advances', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  await installQueue.prepareQueueImageUploadOwnerA(owners);
  const fixture = installQueue.createQueueImageUploadFixture(owners, 'inline');
  fixture.tAfter(t);
  await fixture.uploadEntered;
  fixture.moveImagesToNewItem(fixture.context.qpInlineImages, 'moved-inline-item');
  fixture.context.qpDraftLoadSeq = 2;
  fixture.resolveUpload({ path: 'uploaded://image-A', filename: 'a.png' });
  assert.equal(await fixture.pending, false,
    'a later queue view sequence must not inherit the earlier draft upload');
  assert.deepEqual(fixture.markCalls, []);
  assert.equal(fixture.effects.saves, 0);
  assert.equal(fixture.effects.inlineRenders + fixture.effects.renders + fixture.effects.editRenders, 0);
});

test('retired Queue image normalization cannot dispatch an upload for owner B', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  await installQueue.prepareQueueImageUploadOwnerA(owners);
  const fixture = installQueue.createQueueImageNormalizationFixture(owners);
  t.after(async () => {
    fixture.releaseNormalization();
    try { await fixture.pending; }
    finally {
      fixture.context.qpDraftLifetime.finish(fixture.context.uploadOwner);
      owners.runtime.invalidate();
    }
  });
  await fixture.normalizationEntered;
  owners.runtime.invalidate();
  const leaseB = await owners.prepareNextOwner();
  assert.equal(owners.runtime.createAccessFacade().isCurrent(leaseB), true);
  fixture.context.qpCurrentSession = 'same-session';
  fixture.context.qpDraftLoadSeq = 2;
  fixture.context.state = { token: 'token-B', sessions: owners.sessions };
  owners.sessions.set('same-session', { id: 'same-session', owner: 'B', view: { seq: 2 } });
  fixture.releaseNormalization();
  await fixture.pending;
  assert.equal(fixture.uploaderCalls.length, 0,
    'normalization finishing under B must not call CTMUploader with A work');
});

test('current Queue image normalization uploads with its captured token, signal and request ID', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  await installQueue.prepareQueueImageUploadOwnerA(owners);
  const fixture = installQueue.createQueueImageNormalizationFixture(owners);
  t.after(async () => {
    fixture.releaseNormalization();
    try { await fixture.pending; }
    finally {
      fixture.context.qpDraftLifetime.finish(fixture.context.uploadOwner);
      owners.runtime.invalidate();
    }
  });
  await fixture.normalizationEntered;
  // The genuine A context captured token-A; a later mutable state.token value
  // must not replace that token at the provider dispatch boundary.
  fixture.context.state.token = 'token-after-capture';
  fixture.releaseNormalization();
  const result = await fixture.pending;
  assert.equal(fixture.uploaderCalls.length, 1);
  const upload = fixture.uploaderCalls[0];
  assert.equal(new URL(upload.url, 'https://queue-owner-test.example').searchParams.get('token'), 'token-A');
  assert.equal(upload.signal, fixture.signal);
  assert.equal(upload.requestId, 'stable-image-request-A');
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    id: 'attachment-A', filename: 'uploaded-a.jpg', url: '/api/images/file/uploaded-a.jpg',
    path: '/private/a.jpg', imageWidth: 640, imageHeight: 480,
    originalWidth: null, originalHeight: null, resizedForProvider: true,
  });
});

test('Queue image refresh stops between render callbacks when the first render retires its owner', async t => {
  for (const imageContext of ['edit', 'item']) {
    await t.test(`${imageContext} branch`, async subtest => {
      const owners = installQueue.createQueueOwnerFixture();
      subtest.after(() => owners.runtime.invalidate());
      owners.sessions.set('same-session', { id: 'same-session', owner: 'A', view: { seq: 1 } });
      await installQueue.prepareQueueImageUploadOwnerA(owners);
      const calls = [];
      const context = vm.createContext({
        window: owners.window,
        state: { token: 'token-A', sessions: owners.sessions },
        qpCurrentSession: 'same-session',
        qpDraftLoadSeq: 1,
        qpEditingIdx: imageContext === 'edit' ? 0 : -1,
        fetch: async () => { throw new Error('refresh must not perform a request'); },
        qpLifetimeSetTimeout: setTimeout,
        qpLifetimeClearTimeout: clearTimeout,
        renderQpInlineImagePreviews: () => {
          calls.push('inline');
          owners.runtime.invalidate();
        },
        renderQpEditImageThumbnails: () => calls.push('edit'),
        renderQpItems: () => calls.push('items'),
      });
      installQueue.installQueueLifetime(context, owners);
      const source = S.extractFunctionSource(S.indexHtml, 'qpRefreshAfterImageStateChange', { kind: 'function' }).text;
      vm.runInContext(`${source}\nthis.refreshQueueImageState = qpRefreshAfterImageStateChange;`, context);
      context.refreshOwner = context.qpDraftLifetime.capture('same-session', 1);
      assert.ok(context.refreshOwner, 'refresh must start with a genuine owner A context');
      assert.equal(context.qpDraftLifetime.current(context.refreshOwner), true);

      vm.runInContext(`refreshQueueImageState('${imageContext}', refreshOwner)`, context);

      assert.deepEqual(calls, ['inline'],
        `the ${imageContext} render must stop when inline rendering synchronously retires owner A`);
      assert.equal(context.qpDraftLifetime.current(context.refreshOwner), false);
    });
  }
});
// ── Input ownership (split follow-up) ─────────────────────────────────────────────────────────
// The mechanical split moved four literal product reads out of the entry into init/01.js, where each
// path is built from S.__dirname -- a load-time property of the state object. tools/test-impact-graph.js
// cannot resolve that base, so the split's terminal READ union fell from 29 inputs to 27: two reads
// (server.js, lib/api/session-runtime-diagnostics.js) were lost outright, while the other two
// (public/index.html, public/js/terminal/runtime-21.js) stayed in the union only through the helper
// (tests/helpers/source-slice.js) the reader also requires. The physical reader therefore has to declare
// all four itself. This contract derives those four targets, the reading module and the entry's own
// `S.__dirname = __dirname` binding from the ACTUAL emitted AST, and proves per-target that the
// canonical header expansion carries each input into the final digest. It is a bounded declaration-only
// probe: the graph below has no read edges at all, and whether these files are also executed is a
// separate question the full graph comparison answers.
test('input ownership: the logical entry and its physical reader declare all four product reads', () => {
  const acorn = require('acorn');
  const crypto = require('node:crypto');
  const fsMod = require('node:fs');
  const pathMod = require('node:path');
  const graphLib = require('../../../../../tools/test-impact-graph.js');
  const digestLib = require('../../../../../tools/test-input-digest.js');
  const FIXED_ASSET = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210'; // held fixed

  const testsDir = S.__dirname;                                    // the LOGICAL entry directory
  const repoRoot = require('@memda/shared/repo-root').resolveRepoRoot(testsDir);
  // The CTM workspace directory, off the layout table: the created-sibling controls below name
  // repository-relative files.
  const ctmDir = require('../../../../../tools/lib-repo-layout').projectDirs().ctm;
  const fragment = 'queue-panel-submission-reconcile.test';
  const entryRel = `packages/ctm/tests/${fragment}.js`;
  const entryAbs = pathMod.join(testsDir, `${fragment}.js`);
  const toRepo = (rel) => pathMod.posix.normalize(pathMod.relative(repoRoot, pathMod.resolve(testsDir, rel)));
  const entrySource = fsMod.readFileSync(entryAbs, 'utf8');

  // The bounded corpus is the entry loader's REAL dependency set, resolved with the canonical APIs --
  // parseFile finds the raw specifiers, resolveSpecifier resolves them against the tree.
  const entryParsed = graphLib.parseFile(entryRel, entrySource);
  assert.equal(entryParsed.scanError, null, 'the entry loader parses cleanly');
  const ROOTS = graphLib.DEFAULT_ROOTS || ['packages/ctm', 'packages/agent'];
  const loadedRepoRels = [...new Set(entryParsed.edges
    .map((spec) => graphLib.resolveSpecifier(entryAbs, spec, repoRoot, ROOTS))
    .filter(Boolean)
    .map((abs) => pathMod.posix.normalize(pathMod.relative(repoRoot, abs))))].sort();
  const expectedLoaded = [`${fragment}/state.js`, `${fragment}/parts/01-install-queue.js`,
    `${fragment}/init/01.js`, `${fragment}/init/02.js`, `${fragment}/init/03.js`]
    .map((rel) => `packages/ctm/tests/${rel}`).sort();
  assert.deepEqual(loadedRepoRels, expectedLoaded,
    'the entry loader really imports state + the part + every init file, and nothing else');
  const readerRepoRels = [entryRel, ...loadedRepoRels];
  const readerRels = [fragment + '.js', ...expectedLoaded.map((rel) => rel.replace('packages/ctm/tests/', ''))];
  const sourceOf = new Map(readerRels.map((rel) => [rel, fsMod.readFileSync(pathMod.join(testsDir, rel), 'utf8')]));

  const visitAst = (node, visit) => {
    if (!node || typeof node.type !== 'string') return;
    visit(node);
    for (const key of Object.keys(node)) {
      if (['type', 'start', 'end', 'loc', 'range'].includes(key)) continue;
      const value = node[key];
      for (const child of Array.isArray(value) ? value : [value]) visitAst(child, visit);
    }
  };
  const moduleAlias = (node, spec) => (node.type === 'VariableDeclarator' && node.id.type === 'Identifier'
    && node.init && node.init.type === 'CallExpression' && node.init.callee.type === 'Identifier'
    && node.init.callee.name === 'require' && node.init.arguments[0] && node.init.arguments[0].value === spec
    ? node.id.name : null);
  const anchoredJoin = (node, pathNames) => {
    if (!node || node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return null;
    if (node.callee.property.name !== 'join' || node.callee.object.type !== 'Identifier' || !pathNames.has(node.callee.object.name)) return null;
    const [anchor, ...rest] = node.arguments;
    if (!anchor || anchor.type !== 'MemberExpression' || anchor.computed) return null;
    if (anchor.object.type !== 'Identifier' || anchor.object.name !== 'S' || anchor.property.name !== '__dirname') return null;
    if (!rest.every((argument) => argument.type === 'Literal' && typeof argument.value === 'string')) return null;
    return toRepo(pathMod.posix.join(...rest.map((argument) => argument.value)));
  };

  const readsByReader = new Map();
  const readKinds = new Set();
  const dirnameWrites = [];
  for (const [rel, source] of sourceOf) {
    const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
    const fsAliases = new Set(); const pathAliases = new Set(); const localPathVars = new Map();
    visitAst(ast, (node) => {
      for (const alias of [moduleAlias(node, 'node:fs'), moduleAlias(node, 'fs')]) if (alias) fsAliases.add(alias);
      for (const alias of [moduleAlias(node, 'node:path'), moduleAlias(node, 'path')]) if (alias) pathAliases.add(alias);
      if (node.type === 'AssignmentExpression' && node.left.type === 'MemberExpression' && !node.left.computed
        && node.left.object.type === 'Identifier' && node.left.object.name === 'S' && node.left.property.name === '__dirname') {
        dirnameWrites.push({ rel, operator: node.operator, rhs: node.right.type === 'Identifier' ? node.right.name : node.right.type });
      }
      if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
        const joined = anchoredJoin(node.init, pathAliases);
        if (joined) localPathVars.set(node.id.name, joined);
      }
    });
    // `path.join(...)` may also be passed straight in, so both shapes resolve to the same repo-relative path.
    visitAst(ast, (node) => {
      // A split entry's product source read through the logical view (readLogicalSource('<repo path>'),
      // tools/split-file/retarget-tests.js): one literal product read, its target the repo path itself.
      if (node.type === 'CallExpression' && node.arguments.length === 1 && node.arguments[0].type === 'Literal'
        && typeof node.arguments[0].value === 'string'
        && ((node.callee.type === 'Identifier' && node.callee.name === 'readLogicalSource')
          || (node.callee.type === 'MemberExpression' && !node.callee.computed && node.callee.property.name === 'readLogicalSource'))) {
        readKinds.add('logical-source');
        if (!readsByReader.has(rel)) readsByReader.set(rel, new Set());
        readsByReader.get(rel).add(pathMod.posix.normalize(node.arguments[0].value));
        return;
      }
      if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return;
      if (node.callee.property.name !== 'readFileSync' || node.callee.object.type !== 'Identifier' || !fsAliases.has(node.callee.object.name)) return;
      const argument = node.arguments[0];
      const direct = anchoredJoin(argument, pathAliases);
      const local = !direct && argument && argument.type === 'Identifier' ? localPathVars.get(argument.name) : null;
      const target = direct || local;
      if (!target) return;                                        // a fixture/temp read: never a product input
      readKinds.add(direct ? 'anchored-join' : 'local-binding');
      if (!readsByReader.has(rel)) readsByReader.set(rel, new Set());
      readsByReader.get(rel).add(target);
    });
  }

  // --- the derived readers ---------------------------------------------------------------------
  const entryAst = acorn.parse(entrySource, { ecmaVersion: 'latest', sourceType: 'script' });
  const programDirnameWrites = entryAst.body.filter((stmt) => stmt.type === 'ExpressionStatement'
    && stmt.expression.type === 'AssignmentExpression' && stmt.expression.operator === '='
    && stmt.expression.left.type === 'MemberExpression' && !stmt.expression.left.computed
    && stmt.expression.left.object.type === 'Identifier' && stmt.expression.left.object.name === 'S'
    && stmt.expression.left.property.name === '__dirname');
  assert.equal(dirnameWrites.length, 1, `exactly one file writes S.__dirname (got ${JSON.stringify(dirnameWrites)})`);
  assert.equal(dirnameWrites[0].rel, `${fragment}.js`, 'and it is the logical entry');
  assert.equal(dirnameWrites[0].operator, '=', 'the base is assigned, never compound-assigned');
  assert.equal(dirnameWrites[0].rhs, '__dirname', 'the base is the loader\'s own lexical __dirname');
  assert.equal(programDirnameWrites.length, 1, 'the entry Program writes S.__dirname exactly once');
  assert.equal(pathMod.resolve(__dirname, '..', '..'), testsDir, 'S.__dirname is the logical entry directory at runtime');
  assert.ok(testsDir.startsWith(repoRoot + pathMod.sep), 'the logical entry directory is inside the repository root');
  assert.deepEqual([...readsByReader.keys()], [`${fragment}/init/01.js`], 'exactly one physical reader performs the product reads');
  const physicalReader = `${fragment}/init/01.js`;
  const expectedTargets = [
    'packages/ctm/lib/api/session-runtime-diagnostics.js',
    'packages/ctm/public/index.html',
    'packages/ctm/public/js/terminal/runtime-21.js',
    'packages/ctm/server.js',
  ];
  assert.deepEqual([...readsByReader.get(physicalReader)].sort(), expectedTargets,
    'the four literal product reads the split relocated are all still performed');
  assert.deepEqual([...readKinds].filter((kind) => kind !== 'logical-source').sort(), ['anchored-join'],
    'every product read resolves through path.join(S.__dirname, ...) -- or names a split entry\'s repo path in readLogicalSource -- at the read site, so the target list is derived, not canned');
  assert.ok(!readKinds.has('local-binding'), 'no product read goes through a local path binding');

  // --- what the logical entry and the physical reader declare ----------------------------------
  const declaredPerReader = new Map();
  for (const rel of readerRels) {
    declaredPerReader.set(rel, digestLib.parseDeclaredInputsFromText(pathMod.join(testsDir, rel), sourceOf.get(rel))
      .map((abs) => pathMod.posix.normalize(pathMod.relative(repoRoot, abs))));
  }
  const declaredPatterns = [...declaredPerReader.values()].flat();
  assert.ok(declaredPatterns.length > 0, 'the readers must declare their product inputs');
  assert.ok(declaredPerReader.get(physicalReader).length > 0, 'the PHYSICAL reader carries its own declaration');
  assert.ok(declaredPerReader.get(`${fragment}.js`).length > 0, 'the LOGICAL entry carries its own declaration');
  for (const [reader, targets] of readsByReader) for (const target of targets) {
    assert.ok(declaredPerReader.get(reader).some((pattern) => graphLib.globRe(pattern).test(target)),
      `${reader} must declare its own read of ${target}`);
  }
  const entryCovers = (target) => declaredPerReader.get(`${fragment}.js`).some((pattern) => graphLib.globRe(pattern).test(target));
  for (const target of expectedTargets) assert.ok(entryCovers(target), `the logical entry must declare ${target}`);
  // The index.html split (`tools/split-file.js --block`) appends the layout directory to every
  // `@test-inputs:` header that names the split entry. It is a split pin, not one of the four relocated
  // product reads, so it is excluded from the exact union and asserted present instead.
  const LAYOUT_DIR_PATTERN = `${ctmDir}/public/js/index/**`;
  assert.ok(declaredPatterns.includes(LAYOUT_DIR_PATTERN), 'the split pins its layout directory on the readers');
  assert.deepEqual([...new Set(declaredPatterns)].filter((pattern) => pattern !== LAYOUT_DIR_PATTERN).sort(), [...expectedTargets].sort(),
    'the union of the declarations is exactly the four real reads -- no conservative excess and no missing input');
  for (const target of ['packages/ctm/public/index.html.map', 'packages/ctm/public/js/terminal/runtime-22.js',
    'packages/ctm/lib/api/session-runtime-diagnostics.test.js', 'packages/ctm/server.html']) {
    assert.equal([...new Set(declaredPatterns)].some((pattern) => graphLib.globRe(pattern).test(target)), false, `the declarations must not claim ${target}`);
  }

  // --- final digest + selection probes on a bounded, fully synthetic world -----------------------
  // Identities are real git blob SHA-1s (blob header + bytes); readText never falls back to the checkout.
  const gitBlobSha1 = (text) => crypto.createHash('sha1')
    .update(Buffer.concat([Buffer.from(`blob ${Buffer.byteLength(text, 'utf8')}\0`, 'utf8'), Buffer.from(text, 'utf8')])).digest('hex');
  const world = new Map([...sourceOf].map(([rel, text]) => [`packages/ctm/tests/${rel}`, text]));
  for (const rel of expectedTargets) world.set(rel, `synthetic-input:${rel}`);
  // The split pin is a directory glob, not a file: give it a matching synthetic identity so the
  // canonical declaration expansion finds it (its literal key self-matches the glob).
  world.set(LAYOUT_DIR_PATTERN, `synthetic-input:${LAYOUT_DIR_PATTERN}`);
  const controlRel = 'packages/ctm/api-prompts.js';
  world.set(controlRel, `synthetic-input:${controlRel}`);
  const readTextOf = (map) => (rel) => {
    if (!map.has(rel)) throw new Error(`unexpected digest read: ${rel}`);
    return map.get(rel);
  };
  const blobShaOf = (map) => new Map([...map].map(([rel, text]) => [rel, gitBlobSha1(text)]));
  const digestOf = (map) => digestLib.digestForTest(entryRel, {
    graph: { edges: new Map([[entryRel, new Set(readerRepoRels)]]), readEdges: new Map() },
    rootDir: repoRoot, tier: 'unit', fileTimeoutMs: 60000, resourceClass: ['pure'], component: 'ctm',
    blobShaOf: blobShaOf(map), readText: readTextOf(map), assetDigestFor: () => FIXED_ASSET,
  }).digest;
  const base = digestOf(world);
  assert.match(base, /^[0-9a-f]{64}$/, 'the bounded probe must produce a valid digest');
  assert.match(FIXED_ASSET, /^[0-9a-f]{64}$/, 'the asset digest is held at a fixed 64-hex value');
  assert.ok([...blobShaOf(world).values()].every((sha) => /^[0-9a-f]{40}$/.test(sha)), 'declared identities are valid git blob SHA-1s');
  for (const target of expectedTargets) {
    const mutated = new Map(world);
    mutated.set(target, `${world.get(target)}\n// wp4 ownership mutation\n`);
    assert.notEqual(digestOf(mutated), base, `${target} must move the logical entry's final input digest`);
  }
  const controlMutated = new Map(world);
  controlMutated.set(controlRel, `${world.get(controlRel)}\n// wp4 control mutation\n`);
  assert.equal(digestOf(controlMutated), base, 'an unrelated tracked file must not move the digest');
  // Creation round-trip: this family declares exact literals plus the split pin, and no glob over the
  // runtime/diagnostics files, so a NEW sibling file is deliberately NOT an input -- the declaration must not
  // silently widen, and it must not silently narrow either (deleting a declared literal below fails closed).
  for (const target of [`${ctmDir}/public/js/terminal/__wp4_created_runtime.js`,
    `${ctmDir}/lib/api/__wp4_created_diagnostics.js`]) {
    assert.equal(world.has(target), false, `${target} must not be pre-populated`);
    const created = new Map(world);
    created.set(target, `synthetic-future:${target}`);
    assert.equal(digestOf(created), base, `creating ${target} must not move the digest: it is outside the declared set`);
  }
  // Deletion of an exact declared literal is fail-closed, never a silent empty dependency.
  for (const target of expectedTargets) {
    const withoutLiteral = new Map(world);
    withoutLiteral.delete(target);
    assert.throws(() => digestOf(withoutLiteral), /declared input not found/, `a deleted exact literal (${target}) must fail closed`);
  }
  // Declaration-only probe: these four files are read as TEXT, never executed, so stripping the
  // `@test-inputs:` headers must remove all four inputs from the digest entirely.
  const stripped = new Map([...sourceOf].map(([rel, text]) => [`packages/ctm/tests/${rel}`,
    text.split('\n').filter((line) => !/^\/\/\s*@test-inputs:/.test(line)).join('\n')]));
  for (const rel of [...expectedTargets, controlRel]) stripped.set(rel, world.get(rel));
  const strippedBase = digestOf(stripped);
  for (const target of expectedTargets) {
    const mutated = new Map(stripped);
    mutated.set(target, `${stripped.get(target)}\n// wp4 ownership mutation\n`);
    assert.equal(digestOf(mutated), strippedBase, `${target} is covered only by the header, so stripping it removes the input`);
  }

  // --- the same identities must select the logical entry through the canonical selection API -----
  const declaredTargets = new Set(digestLib.declaredTestInputShas(repoRoot, new Set(readerRepoRels),
    { blobShaOf: blobShaOf(world), readText: readTextOf(world) }).map(([rel]) => rel));
  const selectGraph = {
    edges: new Map([[entryRel, new Set(readerRepoRels)]]),
    reverse: new Map(readerRepoRels.map((rel) => [rel, new Set([entryRel])])),
    readEdges: new Map([[entryRel, declaredTargets]]),
    readReverse: new Map([...declaredTargets].map((rel) => [rel, new Set([entryRel])])),
    execEdges: new Map(), execReverse: new Map(), dynamicCounts: new Map(),
  };
  for (const target of expectedTargets) {
    const hit = graphLib.selectTests(selectGraph, [target], { tests: [entryRel] });
    assert.ok(hit.selected.has(entryRel), `${target} must select the logical entry`);
    assert.deepEqual(hit.unmapped, [], `${target} must be a known graph input`);
  }
  assert.equal(graphLib.selectTests(selectGraph, [controlRel], { tests: [entryRel] }).selected.has(entryRel), false,
    'the unrelated control must not select the entry');
});
