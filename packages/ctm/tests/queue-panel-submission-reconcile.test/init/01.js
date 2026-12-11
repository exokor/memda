'use strict';
// @test-inputs: ../../../public/index.html ../../../public/js/terminal/runtime-21.js ../../../server.js ../../../lib/api/session-runtime-diagnostics.js ../../../public/js/index/
const S = require('../state');
const installQueue = require('../parts/01-install-queue');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');








{ const __split_t = require('node:crypto'); S.webcrypto = __split_t.webcrypto; }
{ const __split_t = require('../../helpers/source-slice'); S.extractFunctionSource = __split_t.extractFunctionSource; }
{ const __split_t = require('../../../../../tools/wait-for'); S.waitFor = __split_t.waitFor; }
S.PrivateStateScope = require('../../../public/js/private-state-scope');
S.RootPrivateStateRuntime = require('../../../public/js/root-private-state-runtime');
S.RootQueueBuilderLifetime = require('../../../public/js/root-queue-builder-lifetime');
require('../../../public/js/terminal-attachment-draft');
S.TerminalQueueAttachments = require('../../../public/js/terminal-queue-attachments');

S.indexHtml = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'index.html'), 'utf8');
S.runtime21Source = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'runtime-21.js'), 'utf8');
S.serverSource = require('../../helpers/source-slice').readLogicalSource('packages/ctm/server.js');
// apiDiagnosticsSubmissions's body moved here from server.js.
S.sessionRuntimeDiagnosticsSource = fs.readFileSync(
  path.join(S.__dirname, '..', 'lib', 'api', 'session-runtime-diagnostics.js'), 'utf8',
);

test('queue builder lifetime binds the actual root facade, lease, resident and raw auth proof', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  t.after(() => owners.runtime.invalidate());
  const session = { id: 'same-session' };
  owners.sessions.set(session.id, session);
  const lease = await owners.prepareNextOwner();
  const view = { sessionId: session.id, seq: 3 };
  const lifetime = S.RootQueueBuilderLifetime.createRootQueueBuilderLifetime({
    window: owners.window,
    getAccess: () => owners.window.CTMRootPrivateAccess,
    sessions: owners.sessions,
    getView: () => view,
    getToken: () => 'captured-token',
  });
  const context = lifetime.capture(session.id, 3);
  assert.ok(context);
  assert.equal(context.access, owners.window.CTMRootPrivateAccess);
  assert.equal(context.lease, lease);
  assert.equal(context.token, 'captured-token');
  assert.equal(await lifetime.verify(context), true);

  owners.changeOwnerWithoutPrepare();
  assert.equal(await lifetime.verify(context), false,
    'a genuine auth identity change without UI reprepare invalidates the captured context');
  assert.equal(lifetime.current(context), false, 'loss is sticky for this original context');
  owners.runtime.invalidate();
});

test('queue builder lifetime is deny-only on resident replacement and cleans owned resources', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const session = { id: 'same-session' };
  owners.sessions.set(session.id, session);
  await owners.prepareNextOwner();
  t.after(() => owners.runtime.invalidate());
  const timers = new Map();
  const cleared = [];
  const lifetime = S.RootQueueBuilderLifetime.createRootQueueBuilderLifetime({
    window: owners.window,
    getAccess: () => owners.window.CTMRootPrivateAccess,
    sessions: owners.sessions,
    getView: () => ({ sessionId: session.id, seq: 4 }),
    setTimeout: callback => { const handle = { callback }; timers.set(handle, callback); return handle; },
    clearTimeout: handle => { cleared.push(handle); timers.delete(handle); },
  });
  const context = lifetime.capture(session.id, 4, { viewScoped: false });
  assert.ok(context);
  assert.equal(lifetime.schedule(context, 'retry', () => assert.fail('retired callback must not run'), 5), true);
  let requestSignal;
  let requestStarted;
  const started = new Promise(resolve => { requestStarted = resolve; });
  const waiting = lifetime.request(context, (_url, init) => {
    requestSignal = init.signal;
    requestStarted();
    return new Promise((_resolve, reject) => init.signal.addEventListener('abort',
      () => reject(new Error('owned request aborted')), { once: true }));
  }, '/private');
  await started;

  owners.sessions.set(session.id, { id: session.id });
  assert.equal(lifetime.current(context), false,
    'same-id replacement invalidates the old target even while its owner lease remains current');
  owners.runtime.invalidate();
  assert.equal(requestSignal.aborted, true, 'lease retirement aborts the old owned request');
  assert.equal(cleared.length, 1, 'lease retirement clears the old owned timer');
  await assert.rejects(waiting, /owned request aborted/);
});

test('finishing a picker operation releases its held response, timer, and signal cleanup without owner retirement', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const session = { id: 'finish-owned-resources' };
  owners.sessions.set(session.id, session);
  const lease = await owners.prepareNextOwner();
  t.after(() => owners.runtime.invalidate());
  const timers = [];
  const cleared = [];
  const retiredOwners = [];
  const currentBDraft = [{ id: 'B-item', text: 'B current draft' }];
  const lifetime = S.RootQueueBuilderLifetime.createRootQueueBuilderLifetime({
    window: owners.window,
    getAccess: () => owners.window.CTMRootPrivateAccess,
    sessions: owners.sessions,
    getView: () => ({ sessionId: session.id, seq: 7 }),
    setTimeout: callback => { const handle = { callback }; timers.push(handle); return handle; },
    clearTimeout: handle => { cleared.push(handle); },
    AbortSignal,
    onRetire: owner => { retiredOwners.push(owner); currentBDraft.splice(0); },
  });
  const context = lifetime.capture(session.id, 7, { viewScoped: false });
  const response = new Response('unread response body', { status: 200 });
  let requestSignal;
  const externalController = new AbortController();
  const externalSignal = externalController.signal;
  const returnedResponse = await lifetime.request(context, async (_url, init) => {
    requestSignal = init.signal;
    return response;
  }, '/api/prompts/unfinished', { signal: externalSignal });
  assert.equal(returnedResponse, response, 'the request has received headers while its body is unread');
  assert.equal(lifetime.schedule(context, 'picker-cleanup', () => {}, 1000), true);
  assert.equal(context.requests.size, 1);
  assert.equal(context.signalCleanups.size, 0, 'native AbortSignal.any does not install the manual fallback listener');

  assert.equal(lifetime.finish(context), true);
  assert.equal(requestSignal.aborted, true, 'finish aborts the operation-owned response controller');
  assert.equal(context.requests.size, 0);
  assert.equal(context.signalCleanups.size, 0);
  assert.equal(context.timers.size, 0);
  assert.deepEqual(cleared, [timers[0]], 'finish cancels the operation-owned scheduled callback');
  assert.equal(lifetime.release(context, response), false,
    'the response-to-controller association is released when its operation finishes');
  assert.equal(lifetime.current(context), false, 'completed operation context is no longer current');
  assert.deepEqual(retiredOwners, [], 'finishing an operation is not actual owner retirement');
  assert.deepEqual(currentBDraft, [{ id: 'B-item', text: 'B current draft' }]);
  assert.equal(owners.runtime.createAccessFacade().isCurrent(lease), true,
    'resource cleanup preserves the genuine current lease');
});

test('finishing a picker operation removes fallback external signal listeners via native methods', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const session = { id: 'finish-fallback-signal' };
  owners.sessions.set(session.id, session);
  const lease = await owners.prepareNextOwner();
  t.after(() => owners.runtime.invalidate());
  const retiredOwners = [];
  const currentBDraft = [{ id: 'B-item', text: 'B current draft' }];
  const lifetime = S.RootQueueBuilderLifetime.createRootQueueBuilderLifetime({
    window: owners.window,
    getAccess: () => owners.window.CTMRootPrivateAccess,
    sessions: owners.sessions,
    getView: () => ({ sessionId: session.id, seq: 8 }),
    AbortSignal: {}, // Explicitly disable AbortSignal.any to test the fallback listener lifecycle.
    onRetire: owner => { retiredOwners.push(owner); currentBDraft.splice(0); },
  });
  const context = lifetime.capture(session.id, 8, { viewScoped: false });
  const response = new Response('unread fallback response body', { status: 200 });
  const externalController = new AbortController();
  const externalSignal = externalController.signal;
  const nativeRemoveExternalListener = externalSignal.removeEventListener.bind(externalSignal);
  let removedExternalListener = 0;
  externalSignal.removeEventListener = (type, listener, options) => {
    if (type === 'abort') removedExternalListener += 1;
    return nativeRemoveExternalListener(type, listener, options);
  };
  let requestSignal;
  const returnedResponse = await lifetime.request(context, async (_url, init) => {
    requestSignal = init.signal;
    return response;
  }, '/api/prompts/fallback', { signal: externalSignal });
  assert.equal(returnedResponse, response);
  assert.equal(context.signalCleanups.size, 1);

  assert.equal(lifetime.finish(context), true);
  assert.equal(requestSignal.aborted, true);
  assert.equal(context.requests.size, 0);
  assert.equal(context.signalCleanups.size, 0);
  assert.equal(removedExternalListener, 1,
    'the cleanup wrapper delegates removal to the original AbortSignal method exactly once');
  assert.equal(lifetime.release(context, response), false);
  assert.equal(lifetime.current(context), false);
  assert.deepEqual(retiredOwners, []);
  assert.deepEqual(currentBDraft, [{ id: 'B-item', text: 'B current draft' }]);
  assert.equal(owners.runtime.createAccessFacade().isCurrent(lease), true);
});

test('a finished queue operation is denied without reporting genuine owner retirement', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  t.after(() => owners.runtime.invalidate());
  const session = { id: 'finished-current-session' };
  owners.sessions.set(session.id, session);
  const lease = await owners.prepareNextOwner();
  const currentBDraft = [{ id: 'B-item', text: 'B current draft' }];
  const retiredOwners = [];
  const lifetime = S.RootQueueBuilderLifetime.createRootQueueBuilderLifetime({
    window: owners.window,
    getAccess: () => owners.window.CTMRootPrivateAccess,
    sessions: owners.sessions,
    getView: () => ({ sessionId: session.id, seq: 6 }),
    onRetire: owner => { retiredOwners.push(owner); currentBDraft.splice(0); },
  });
  const context = lifetime.capture(session.id, 6, { viewScoped: false });
  assert.ok(context);
  assert.equal(lifetime.finish(context), true);

  assert.equal(lifetime.current(context), false,
    'a completed operation context must be denied if a late callback checks it again');
  assert.equal(owners.runtime.createAccessFacade().isCurrent(lease), true,
    'finishing an operation does not invalidate the genuine owner lease');
  assert.deepEqual(retiredOwners, [], 'a finished operation is not evidence of native owner retirement');
  assert.deepEqual(currentBDraft, [{ id: 'B-item', text: 'B current draft' }],
    'a stale check on the finished operation cannot run retirement UI cleanup');
});

test('a same-owner background draft retains its target while the panel moves to another session', async () => {
  const owners = installQueue.createQueueOwnerFixture();
  const sessionA = { id: 'draft-A' };
  owners.sessions.set(sessionA.id, sessionA);
  owners.sessions.set('view-B', { id: 'view-B' });
  await owners.prepareNextOwner();
  let view = { sessionId: sessionA.id, seq: 5 };
  const lifetime = S.RootQueueBuilderLifetime.createRootQueueBuilderLifetime({
    window: owners.window, getAccess: () => owners.window.CTMRootPrivateAccess,
    sessions: owners.sessions, getView: () => view,
  });
  const owner = lifetime.capture(sessionA.id, 5, { viewScoped: false });
  assert.ok(owner);
  view = { sessionId: 'view-B', seq: 6 };
  assert.equal(await lifetime.verify(owner), true,
    'same-owner background persistence remains scoped to the original resident target');
  owners.runtime.invalidate();
});

test('a view-scoped child operation retains provenance and resources after its parent finishes', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  t.after(() => owners.runtime.invalidate());
  const session = { id: 'view-scoped-child' };
  owners.sessions.set(session.id, session);
  const lease = await owners.prepareNextOwner();
  const timers = [];
  const cleared = [];
  const lifetime = S.RootQueueBuilderLifetime.createRootQueueBuilderLifetime({
    window: owners.window, getAccess: () => owners.window.CTMRootPrivateAccess,
    sessions: owners.sessions, getView: () => ({ sessionId: session.id, seq: 4 }),
    setTimeout: callback => { const handle = { callback }; timers.push(handle); return handle; },
    clearTimeout: handle => { cleared.push(handle); },
  });
  const parent = lifetime.capture(session.id, 4);
  assert.ok(parent);
  assert.equal(lifetime.schedule(parent, 'parent-only', () => {}, 1), true);
  assert.equal(typeof lifetime.fork, 'function',
    'the lifetime helper must provide a view-preserving independent child context');
  const child = lifetime.fork(parent);
  assert.ok(child);
  assert.equal(child.access, parent.access);
  assert.equal(child.lease, lease);
  assert.equal(child.session, session);
  assert.equal(child.identity, parent.identity);
  assert.equal(child.viewScoped, true, 'fork preserves the original view-scoping policy');
  assert.equal(lifetime.schedule(child, 'child-owned', () => {}, 2), true);

  assert.equal(lifetime.finish(parent), true);
  assert.equal(lifetime.current(child), true,
    'finishing the caller context does not retire its independently owned scheduled child');
  assert.deepEqual(cleared, [timers[0]], 'parent finish cleans only parent resources');
  assert.equal(child.timers.size, 1);
  assert.equal(await lifetime.verify(child), true,
    'the child remains bound to the same genuine current lease and resident');
  owners.runtime.invalidate();
});

test('the actual delayed agent-save handler retains A target and payload while view changes to B during verification', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const residentA = { id: 'session-A', owner: 'A' };
  const residentB = { id: 'session-B', owner: 'B' };
  const sessions = new Map([['session-A', residentA], ['session-B', residentB]]);
  await owners.prepareNextOwner();
  const requests = [];
  const timers = [];
  const context = vm.createContext({
    state: { token: 'token-A', sessions },
    qpCurrentSession: 'session-A', qpDraftLoadSeq: 8,
    qpItems: [{ id: 'A-item', type: 'inline', text: 'A captured draft', title: 'A', status: 'pending', statusUpdatedAt: 1, images: [] }],
    qpMode: 'manual', qpEditingIdx: -1,
    qpAgentDraftSaveTimers: new Map(), qpDraftSaveChains: new Map(), qpDraftSavePendingCounts: new Map(),
    qpDraftLastSavedSignatures: new Map(), qpDeferredDraftReloads: new Map(), qpDraftLoadState: new Map(),
    qpSerializeQueueItemsForDraft: items => JSON.parse(JSON.stringify(items)),
    qpDraftFailureDetail() {}, qpScheduleDraftRevalidate() {}, qpRetryAfterMs: () => 0,
    fetch: async (url, options) => { requests.push({ url, options }); return new Response(null, { status: 204 }); },
    window: { TerminalQueueAttachments: { hydrate() {} }, ClientErrors: { report() {} } },
    console: { warn() {} }, Date, JSON, Promise,
    qpLifetimeSetTimeout: callback => { const timer = { callback, cleared: false }; timers.push(timer); return timer; },
    qpLifetimeClearTimeout: timer => { timer.cleared = true; },
  });
  context.ownerFixture = owners;
  installQueue.installQueueSaveSubject(context);
  const ownerA = vm.runInContext('qpDraftLifetime.capture("session-A", 8, { viewScoped: false })', context);
  const ownerB = vm.runInContext('qpDraftLifetime.capture("session-B", 8, { viewScoped: false })', context);
  context.qpDraftLoadState.set('session-A', { generation: 1, _qpOwnerIdentity: ownerA.identity });
  context.qpDraftLoadState.set('session-B', { generation: 1, _qpOwnerIdentity: ownerB.identity });
  context.qpOwnerForAgentTimer = ownerA;
  const authGate = owners.holdNextAuthRead();
  t.after(() => { owners.runtime.invalidate(); authGate.release(); });
  const scheduling = vm.runInContext('qpScheduleAgentDraftSave("session-A", qpOwnerForAgentTimer)', context);
  const enteredVerification = await Promise.race([
    authGate.entered.then(() => true),
    scheduling.then(() => false, () => false),
  ]);
  assert.equal(enteredVerification, true, 'the actual owner verification must be held before changing views');

  context.qpCurrentSession = 'session-B';
  context.qpDraftLoadSeq = 9;
  context.state.token = 'token-B';
  context.qpItems = [{ id: 'B-item', type: 'inline', text: 'B private draft', title: 'B', status: 'pending', statusUpdatedAt: 2, images: [] }];
  authGate.release();
  await scheduling;
  assert.equal(timers.length, 1);

  const actualSave = vm.runInContext('saveQpDraft', context);
  context.saveQpDraft = (...args) => {
    context.qpAgentSaveCompletion = actualSave(...args);
    return context.qpAgentSaveCompletion;
  };
  timers[0].callback();
  await context.qpAgentSaveCompletion;

  assert.equal(requests.length, 1, 'A’s background draft remains saveable after selecting B');
  assert.match(requests[0].url, /queue-draft\/session-A\?token=token-A/);
  assert.equal(JSON.parse(requests[0].options.body).items[0].text, 'A captured draft',
    'the payload must be captured before verification yields to B');
  owners.runtime.invalidate();
});

test('verified A continuations cannot replace or schedule over genuine same-id B draft state', async t => {
  for (const entryPoint of [
    'qpScheduleDraftRevalidate',
    'qpRevalidateStaleDraft',
    '_handleQpDraftLoadFailure',
    'loadQpDraftForSession',
  ]) {
    await t.test(entryPoint, async t => {
      const owners = installQueue.createQueueOwnerFixture();
      owners.sessions.set('same-session', { id: 'same-session', owner: 'A' });
      await owners.prepareNextOwner();
      const { context, effects, sessionId } = installQueue.createQueueVerifyHandoffContext(owners);
      const handoff = installQueue.installQueueVerifyHandoffSubject(context, entryPoint);
      const lifetime = context.qpDraftLifetime;
      const ownerA = vm.runInContext('qpDraftLifetime.capture("same-session", qpDraftLoadSeq)', context);
      assert.ok(ownerA, 'A captures an operation under the genuine prepared facade and lease');
      if (entryPoint === 'qpRevalidateStaleDraft') {
        context.qpDraftLoadState.set(sessionId, { stale: true, _qpOwnerIdentity: ownerA.identity });
      }
      context.ownerA = ownerA;
      const run = {
        qpScheduleDraftRevalidate: () => vm.runInContext('qpScheduleDraftRevalidate("same-session", "handoff")', context),
        qpRevalidateStaleDraft: () => vm.runInContext('qpRevalidateStaleDraft("handoff")', context),
        _handleQpDraftLoadFailure: () => vm.runInContext('_handleQpDraftLoadFailure("same-session", 1, new Error("A failure"), ownerA)', context),
        loadQpDraftForSession: () => vm.runInContext('loadQpDraftForSession("same-session")', context),
      }[entryPoint];
      t.after(async () => { owners.runtime.invalidate(); handoff.release(); });
      const pending = run();
      assert.equal(await handoff.entered, true,
        'the actual function reached its held, completed verification result');

      owners.runtime.invalidate();
      const leaseB = await owners.prepareNextOwner();
      assert.equal(owners.runtime.createAccessFacade().isCurrent(leaseB), true);
      owners.sessions.set(sessionId, { id: sessionId, owner: 'B' });
      context.state.token = 'token-B';
      const ownerB = vm.runInContext('qpDraftLifetime.capture("same-session", qpDraftLoadSeq)', context);
      assert.ok(ownerB, 'B captures a genuine replacement context');
      const bState = {
        phase: 'loaded', stale: true, generation: 12,
        lastGoodItems: ['B-cache'], lastGoodMode: 'auto', lastGoodAt: 42,
        _qpOwnerIdentity: ownerB.identity,
      };
      context.qpDraftLoadState.set(sessionId, bState);
      assert.equal(lifetime.schedule(ownerB, 'revalidate', () => {}, 60_000), true);
      context.qpDraftRevalidateTimers.set(sessionId, ownerB);
      context.qpDraftLoading = false;
      context.qpDraftLoadError = 'B-visible error';
      context.qpDraftFailureEpisodeActive = true;
      const bError = context.qpDraftLoadError;
      const bLoading = context.qpDraftLoading;
      handoff.release();
      await pending;

      assert.equal(context.qpDraftLoadState.get(sessionId), bState,
        `${entryPoint} must not replace B's identity-bearing cache state`);
      assert.deepEqual(bState.lastGoodItems, ['B-cache']);
      assert.equal(context.qpDraftRevalidateTimers.get(sessionId), ownerB,
        `${entryPoint} must not clear or replace B's scheduled revalidation`);
      assert.equal(lifetime.current(ownerB), true, 'B’s timer context remains live');
      assert.equal(context.qpDraftLoadError, bError, 'A cannot replace B’s visible load error');
      assert.equal(context.qpDraftLoading, bLoading, 'A cannot change B’s loading indicator');
      assert.equal(context.qpDraftFailureEpisodeActive, true);
      assert.deepEqual(effects.errors, [], 'A failure reporting cannot leak into B');
      assert.equal(effects.requests, 0, 'A’s continuation cannot start a request under B');
      assert.deepEqual(effects.clearedTimers, [], 'A cannot cancel B’s timer');
      assert.equal(owners.runtime.createAccessFacade().isCurrent(leaseB), true);
    });
  }
});

test('a caller can finish after revalidation handoff while its view-scoped timer still reloads', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  t.after(() => owners.runtime.invalidate());
  const sessionId = 'same-session';
  owners.sessions.set(sessionId, { id: sessionId, owner: 'current' });
  await owners.prepareNextOwner();
  const { context } = installQueue.createQueueVerifyHandoffContext(owners);
  const handoff = installQueue.installQueueVerifyHandoffSubject(context, 'qpScheduleDraftRevalidate');
  t.after(() => handoff.release());
  const lifetime = context.qpDraftLifetime;
  const parent = vm.runInContext('qpDraftLifetime.capture("same-session", qpDraftLoadSeq)', context);
  assert.ok(parent);
  const reloads = [];
  let completeReload;
  const reloaded = new Promise(resolve => { completeReload = resolve; });
  context.loadQpDraftForSession = async sid => { reloads.push(sid); completeReload(); };
  context.parentOwner = parent;

  const scheduled = vm.runInContext(
    'qpScheduleDraftRevalidate("same-session", "load-complete", parentOwner)', context,
  );
  assert.equal(await handoff.entered, true,
    'the scheduler reached its held real verify result before caller cleanup');
  assert.equal(lifetime.finish(parent), true,
    'the original caller is allowed to release its own context immediately');
  handoff.release();

  assert.equal(await scheduled, true,
    'finishing the parent must not make an already handed-off current revalidation disappear');
  const timerOwner = context.qpDraftRevalidateTimers.get(sessionId);
  assert.ok(timerOwner);
  assert.notEqual(timerOwner, parent);
  assert.equal(timerOwner.viewScoped, true, 'the pending timer retains the original view scope');
  assert.equal(lifetime.current(timerOwner), true,
    'the independently owned timer remains current under the genuine original lease and resident');
  const timer = timerOwner.timers.get('revalidate');
  assert.ok(timer?.handle?.callback, 'the actual scheduler registered its owned timer');
  timer.handle.callback();
  await reloaded;
  assert.deepEqual(reloads, [sessionId], 'the current positive path invokes its queued reload');
});

test('queue draft 503 retry remains on the captured token without AbortController', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const session = { id: 'same-session' };
  owners.sessions.set(session.id, session);
  await owners.prepareNextOwner();
  t.after(() => owners.runtime.invalidate());
  let token = 'captured-token';
  const timers = [];
  let timerScheduled;
  const timerReady = new Promise(resolve => { timerScheduled = resolve; });
  const lifetime = S.RootQueueBuilderLifetime.createRootQueueBuilderLifetime({
    window: owners.window, getAccess: () => owners.window.CTMRootPrivateAccess,
    sessions: owners.sessions, getView: () => ({ sessionId: session.id, seq: 1 }),
    getToken: () => token, AbortController: false,
    setTimeout: callback => { const record = { callback, cleared: false }; timers.push(record); timerScheduled(); return record; },
    clearTimeout: record => { record.cleared = true; },
  });
  const owner = lifetime.capture(session.id, 1, { viewScoped: false });
  assert.ok(owner);
  token = 'later-token';
  const urls = [];
  const saving = lifetime.putDraft(owner, async url => {
    urls.push(url);
    return urls.length === 1
      ? new Response(null, { status: 503, headers: { 'Retry-After': '0' } })
      : new Response(null, { status: 204 });
  }, { items: [{ id: 'item' }], mode: 'manual' }, () => 0);
  await timerReady;
  timers[0].callback();
  assert.equal(await saving, true);
  assert.equal(urls.length, 2);
  assert.ok(urls.every(url => url.includes('token=captured-token')),
    'the retry cannot adopt a later token value');
  owners.runtime.invalidate();
});

test('failed GET response releases its body controller and a cleanup throw does not skip later resources', async () => {
  const owners = installQueue.createQueueOwnerFixture();
  const session = { id: 'same-session' };
  owners.sessions.set(session.id, session);
  await owners.prepareNextOwner();
  owners.window.console = { error() {} };
  const cleared = [];
  const cleanupReports = [];
  const lifetime = S.RootQueueBuilderLifetime.createRootQueueBuilderLifetime({
    window: owners.window, getAccess: () => owners.window.CTMRootPrivateAccess,
    sessions: owners.sessions, getView: () => ({ sessionId: session.id, seq: 9 }),
    setTimeout: callback => ({ callback }),
    clearTimeout: timer => { cleared.push(timer); if (cleared.length === 1) throw new Error('fixture cleanup failure'); },
    onCleanupError: phase => { cleanupReports.push(phase); throw new Error('diagnostic reporter failure'); },
  });
  const context = lifetime.capture(session.id, 9, { viewScoped: false });
  await assert.rejects(lifetime.fetchJsonWithRetry(context, async () =>
    new Response('temporarily unavailable', { status: 503 }), '/private', { retries: 0 }), /Request failed \(503\)/);
  const requestsAfterFailure = context.requests.size;
  assert.equal(lifetime.schedule(context, 'first-resource', () => {}, 10), true);
  assert.equal(lifetime.schedule(context, 'second-resource', () => {}, 10), true);
  owners.runtime.invalidate();
  assert.deepEqual({ requestsAfterFailure, cleanupCount: cleared.length }, { requestsAfterFailure: 0, cleanupCount: 2 },
    'failed response controllers release and every owned cleanup runs even if one cleanup throws');
  assert.deepEqual(cleanupReports, ['timer-clear'], 'the reporter receives only the sanitized cleanup phase');
  assert.deepEqual(lifetime.cleanupDiagnostics(), {
    phases: ['timer-clear', 'cleanup-reporter'], dropped: 0,
  }, 'diagnostic failure is recorded without retaining the thrown error or stopping cleanup');
});

test('without AbortController, lease retirement still denies an unresolved request continuation', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const session = { id: 'same-session' };
  owners.sessions.set(session.id, session);
  await owners.prepareNextOwner();
  let enter;
  let release;
  const entered = new Promise(resolve => { enter = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  t.after(() => { owners.runtime.invalidate(); release(); });
  const lifetime = S.RootQueueBuilderLifetime.createRootQueueBuilderLifetime({
    window: owners.window, getAccess: () => owners.window.CTMRootPrivateAccess,
    sessions: owners.sessions, getView: () => ({ sessionId: session.id, seq: 10 }), AbortController: false,
  });
  const context = lifetime.capture(session.id, 10, { viewScoped: false });
  const pending = lifetime.request(context, async (_url, init) => {
    assert.equal(init.signal, undefined);
    enter();
    await held;
    return new Response('private', { status: 200 });
  }, '/private');
  const reachedFetch = await Promise.race([entered.then(() => true), pending.then(() => false, () => false)]);
  assert.equal(reachedFetch, true, 'the actual request must be held before owner retirement');
  owners.runtime.invalidate();
  release();
  assert.equal(await pending, null);
});

test('a request rechecks captured owner currentness after reading request options before dispatch', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const session = { id: 'request-options-reentrancy' };
  owners.sessions.set(session.id, session);
  const lease = await owners.prepareNextOwner();
  t.after(() => owners.runtime.invalidate());
  const lifetime = S.RootQueueBuilderLifetime.createRootQueueBuilderLifetime({
    window: owners.window,
    getAccess: () => owners.window.CTMRootPrivateAccess,
    sessions: owners.sessions,
    getView: () => ({ sessionId: session.id, seq: 11 }),
  });
  const context = lifetime.capture(session.id, 11, { viewScoped: false });
  assert.ok(context);
  let optionRead = false;
  let dispatches = 0;
  const requestOptions = Object.defineProperty({}, 'method', {
    enumerable: true,
    get() {
      optionRead = true;
      owners.runtime.invalidate();
      return 'POST';
    },
  });

  const result = await lifetime.request(context, async () => {
    dispatches += 1;
    return new Response('{}', { status: 200 });
  }, '/api/queues/request-options', requestOptions);

  assert.equal(optionRead, true, 'the real request option getter ran after original-owner verification');
  assert.equal(dispatches, 0,
    'synchronous retirement during request-option preparation must be rechecked before fetch dispatch');
  assert.equal(result, null);
  assert.equal(owners.runtime.createAccessFacade().isCurrent(lease), false);
});

S.subject = {};
try {
  S.subject = require('../../../public/js/queue-panel-submission-reconcile');
} catch (error) {
  if (error && error.code !== 'MODULE_NOT_FOUND') throw error;
}

test('a terminal acknowledgement updates the live replacement item after a draft reload', () => {
  assert.equal(typeof S.subject.reconcileSubmissionStatus, 'function',
    'queue submission reconciliation must be implemented');

  const detachedItem = {
    id: 'item-1',
    status: 'confirming',
    statusUpdatedAt: 100,
    _submissionClientMessageId: 'submission-1',
  };
  const liveItems = [{ ...detachedItem }];

  const result = S.subject.reconcileSubmissionStatus(liveItems, {
    itemId: detachedItem.id,
    clientMessageId: detachedItem._submissionClientMessageId,
    status: 'sent',
    observedAt: 300,
  });

  assert.equal(result.changed, true);
  assert.equal(result.item, liveItems[0], 'the current array item is the mutation target');
  assert.equal(liveItems[0].status, 'sent');
  assert.equal(liveItems[0].statusUpdatedAt, 300);
  assert.equal(detachedItem.status, 'confirming', 'the detached object is irrelevant');
});

test('duplicate terminal acknowledgements are idempotent and do not rewrite timestamps', () => {
  assert.equal(typeof S.subject.reconcileSubmissionStatus, 'function',
    'queue submission reconciliation must be implemented');

  const items = [{
    id: 'item-1',
    status: 'sent',
    statusUpdatedAt: 300,
    _submissionClientMessageId: 'submission-1',
  }];

  const result = S.subject.reconcileSubmissionStatus(items, {
    itemId: 'item-1',
    clientMessageId: 'submission-1',
    status: 'sent',
    observedAt: 900,
  });

  assert.equal(result.changed, false);
  assert.equal(items[0].statusUpdatedAt, 300);
});

test('direct terminal plans mark the current item by stable id instead of a detached reference', () => {
  assert.equal(typeof S.subject.markItemSentById, 'function',
    'direct queue sends need stable-id completion');

  const detachedItem = { id: 'item-1', status: 'pending', statusUpdatedAt: 100 };
  const liveItems = [{ ...detachedItem }];
  const result = S.subject.markItemSentById(liveItems, 'item-1', 250);

  assert.equal(result.changed, true);
  assert.equal(result.item, liveItems[0]);
  assert.equal(liveItems[0].status, 'sent');
  assert.equal(detachedItem.status, 'pending');
});

test('failure reconciliation preserves retryability and rejects mismatched identities', () => {
  assert.equal(typeof S.subject.reconcileSubmissionStatus, 'function',
    'queue submission reconciliation must be implemented');

  const items = [{
    id: 'item-1',
    status: 'confirming',
    statusUpdatedAt: 100,
    _submissionClientMessageId: 'submission-1',
  }];

  const mismatched = S.subject.reconcileSubmissionStatus(items, {
    itemId: 'item-1',
    clientMessageId: 'another-submission',
    status: 'sent',
    observedAt: 200,
  });
  assert.equal(mismatched.changed, false);
  assert.equal(items[0].status, 'confirming');

  const retryable = S.subject.reconcileSubmissionStatus(items, {
    itemId: 'item-1',
    clientMessageId: 'submission-1',
    status: 'needs_attention',
    retryable: true,
    message: 'Agent is still busy',
    observedAt: 250,
  });
  assert.equal(retryable.changed, true);
  // A failed send is never a terminal state -- it lands back on 'pending' so Send Next scans it
  // again, with lastAttempt carrying what happened for display only.
  assert.equal(items[0].status, 'pending');
  assert.equal(items[0].lastAttempt.outcome, 'needs_attention');
  assert.equal(items[0].lastAttempt.message, 'Agent is still busy');
  assert.equal(items[0].lastAttempt.retryable, true);
});

test('reload recovery reconciles server-owned unresolved items from authoritative rows only', () => {
  assert.equal(typeof S.subject.reconcileSubmissionRows, 'function',
    'queue submission reload reconciliation must be implemented');

  const items = [
    {
      id: 'sent-item', status: 'confirming', statusUpdatedAt: 100,
      _submissionClientMessageId: 'submission-sent',
    },
    {
      id: 'pending-item', status: 'confirming', statusUpdatedAt: 100,
      _submissionClientMessageId: 'submission-pending',
    },
    {
      id: 'retry-item', status: 'queued', statusUpdatedAt: 100,
      _submissionClientMessageId: 'submission-retry',
    },
    {
      id: 'other-item', status: 'pending', statusUpdatedAt: 100,
      _submissionClientMessageId: 'submission-other',
    },
  ];

  const result = S.subject.reconcileSubmissionRows(items, [
    {
      clientMessageId: 'submission-sent', status: 'sent', updated_at: 400,
    },
    {
      message_id: 'submission-pending', status: 'accepted', updated_at: 500,
    },
    {
      message_id: 'submission-retry', status: 'sent', updated_at: 550,
    },
    {
      clientMessageId: 'submission-other', status: 'sent', updated_at: 600,
    },
  ]);

  assert.equal(result.changed, true);
  assert.equal(result.changedCount, 2);
  assert.equal(items[0].status, 'sent');
  assert.equal(items[0].statusUpdatedAt, 400);
  assert.equal(items[1].status, 'confirming', 'non-terminal evidence stays unresolved');
  assert.equal(items[2].status, 'sent', 'server-owned retry state can recover a missed sent verdict');
  assert.equal(items[3].status, 'pending', 'reload recovery does not own ordinary pending items');
});

test('reload recovery builds an exact bounded submission lookup instead of scanning recent rows', () => {
  assert.equal(typeof S.subject.buildSubmissionLookupQuery, 'function',
    'exact recovery lookup must be implemented');
  const query = S.subject.buildSubmissionLookupQuery('session 1', [
    { _submissionClientMessageId: 'submission-a' },
    { _submissionClientMessageId: 'submission-b' },
    { _submissionClientMessageId: 'submission-a' },
  ]);

  assert.equal(query,
    'sessionId=session+1&messageId=submission-a&messageId=submission-b');

  const bounded = new URLSearchParams(S.subject.buildSubmissionLookupQuery(
    'session-1',
    Array.from({ length: 205 }, (_, index) => ({
      _submissionClientMessageId: `submission-${index}`,
    })),
  ));
  assert.equal(bounded.getAll('messageId').length, 200);
});

test('the dashboard wires websocket verdicts and draft-load recovery into reconciliation', () => {
  assert.equal(S.indexHtml.includes('<script src="js/queue-panel-submission-reconcile.js'), true,
    'the reconciliation helper must be loaded by the dashboard');
  assert.equal(/case 'submit-prompt-status':[\s\S]{0,240}qpReconcileSubmissionMessage\(msg\)/.test(S.indexHtml), true,
    'websocket submission status must reach the reconciliation handler');
  const loadSource = S.extractFunctionSource(S.indexHtml, 'loadQpDraftForSession', { kind: 'function' }).text;
  assert.equal(/await qpReconcilePersistedSubmissionItems\(sessionId,\s*seq,\s*owner\)/.test(loadSource), true,
    'the load must pass its captured owner context into persisted-submission reconciliation');
  const reconcileSource = S.extractFunctionSource(S.indexHtml, 'qpReconcilePersistedSubmissionItems', { kind: 'function' }).text;
  assert.equal(/buildSubmissionLookupQuery\(sessionId, unresolved\)/.test(reconcileSource), true,
    'submission reconciliation must build its bounded lookup');
  assert.match(S.sessionRuntimeDiagnosticsSource, /searchParams\.getAll\('messageId'\)[\s\S]{0,240}\.slice\(0, 200\)/);
  assert.match(S.sessionRuntimeDiagnosticsSource, /sessionId, messageIds, limit/);
});

test('the manual send path completes through stable identities after asynchronous work', () => {
  const source = S.extractFunctionSource(S.indexHtml, 'sendQueueFromPanel', { kind: 'function' }).text;

  assert.match(source, /const itemId = String\(item\.id \|\| ''\)/);
  assert.match(source, /qpReconcileSubmissionMessage\(\{[\s\S]{0,260}clientMessageId: submissionId/);
  assert.match(source, /markItemSentById\(qpItems, itemId/);
  assert.doesNotMatch(source, /qpSetItemStatus\(item, 'sent'\)/,
    'an awaited send must not mutate the possibly-detached captured item');
});

test('a held accepted-queue advance cannot publish A response or finalizer effects into same-id B', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const sessionId = 'queue-advance-same-session';
  const residentA = { id: sessionId, owner: 'A' };
  owners.sessions.set(sessionId, residentA);
  const leaseA = await owners.prepareNextOwner();
  assert.equal(owners.runtime.createAccessFacade().isCurrent(leaseA), true);
  const { context, controls, effects } = installQueue.createQueueAdvanceContext(owners, sessionId);
  const itemsA = [{ id: 'A-queue-item', status: 'queued' }];
  context.qpItems = itemsA;
  const held = installQueue.holdQueueNativeJson({
    sessionId, mode: 'auto', items: [{ id: 'same-item', status: 'sending', owner: 'A' }],
  });
  context.fetch = async (url, init) => { effects.requests.push([url, init]); return held.response; };
  let pendingA;
  t.after(async () => {
    owners.runtime.invalidate();
    held.release();
    if (pendingA) await pendingA;
  });

  pendingA = vm.runInContext(`advanceQpAcceptedQueue(${JSON.stringify(sessionId)})`, context);
  const reachedBody = await Promise.race([
    held.entered.then(() => true),
    pendingA.then(() => false, error => { throw error; }),
  ]);
  assert.equal(reachedBody, true, 'the actual advance handler must reach the held native JSON body');
  assert.equal(effects.requests.length, 1);
  assert.equal(effects.requests[0][1].method, 'POST');

  owners.runtime.invalidate();
  const leaseB = await owners.prepareNextOwner();
  assert.equal(owners.runtime.createAccessFacade().isCurrent(leaseB), true);
  const residentB = { id: sessionId, owner: 'B' };
  owners.sessions.set(sessionId, residentB);
  context.state.token = 'token-B';
  const itemsB = [{ id: 'B-queue-item', status: 'queued', owner: 'B' }];
  const queueStateB = { sessionId, owner: 'B', items: [{ id: 'B-state-item' }] };
  context.qpItems = itemsB;
  context.queueState = queueStateB;
  const buttonB = { disabled: true, textContent: 'B is advancing' };
  controls.button = buttonB;
  const bControlState = { ...buttonB };
  const beforeBCompletion = {
    applied: effects.applied.length, synced: effects.synced.length,
    queueRenders: effects.queueRenders, itemRenders: effects.itemRenders,
    handled: effects.handled, toasts: effects.toasts.length, resets: effects.resets,
  };

  held.release();
  await pendingA;
  assert.equal(context.state.sessions.get(sessionId), residentB);
  assert.equal(context.qpItems, itemsB, 'A must not replace B queue items');
  assert.deepEqual(itemsB, [{ id: 'B-queue-item', status: 'queued', owner: 'B' }]);
  assert.equal(context.queueState, queueStateB, 'A must not publish its snapshot into B queue state');
  assert.deepEqual({ ...buttonB }, bControlState, 'A must not alter B controls');
  assert.deepEqual({
    applied: effects.applied.length, synced: effects.synced.length,
    queueRenders: effects.queueRenders, itemRenders: effects.itemRenders,
    handled: effects.handled, toasts: effects.toasts.length, resets: effects.resets,
  }, beforeBCompletion, 'A must not invoke B publication, render, Memda, toast, reset, or finalizer effects');

  const currentBState = { sessionId, owner: 'B', items: [{ id: 'B-advanced', status: 'sending' }] };
  context.fetch = async (url, init) => {
    effects.requests.push([url, init]);
    return new Response(JSON.stringify(currentBState), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  await vm.runInContext(`advanceQpAcceptedQueue(${JSON.stringify(sessionId)})`, context);
  assert.equal(effects.requests.length, 2);
  assert.deepEqual(context.queueState, currentBState);
  assert.deepEqual(effects.applied, [currentBState]);
  assert.deepEqual(effects.synced, [currentBState]);
  assert.equal(effects.queueRenders, 1);
  assert.equal(effects.handled, 1);
  assert.equal(effects.toasts.length, 1);
  owners.runtime.invalidate();
});

test('accepted-queue advance fails closed before POST after raw auth changes without UI reprepare', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const sessionId = 'queue-advance-raw-auth';
  owners.sessions.set(sessionId, { id: sessionId, owner: 'A' });
  const leaseA = await owners.prepareNextOwner();
  const { context, controls, effects } = installQueue.createQueueAdvanceContext(owners, sessionId);
  t.after(() => owners.runtime.invalidate());
  owners.changeOwnerWithoutPrepare();
  assert.equal(owners.window.CTMRootPrivateAccess.capture(), leaseA,
    'the prepared A lease remains installed while raw auth now describes B');
  const buttonBefore = { ...controls.button };

  await vm.runInContext(`advanceQpAcceptedQueue(${JSON.stringify(sessionId)})`, context);

  assert.equal(effects.requests.length, 0, 'stale raw-auth identity must be denied before POST dispatch');
  assert.deepEqual({ ...controls.button }, buttonBefore, 'denial occurs before changing the action control');
  assert.equal(effects.applied.length, 0);
  assert.equal(effects.synced.length, 0);
  assert.equal(effects.queueRenders, 0);
  assert.equal(effects.itemRenders, 0);
});