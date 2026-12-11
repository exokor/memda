'use strict';
// @test-inputs: ../../../public/m/app.js ../../../public/js/stream-view.js ../../../public/js/setup.js ../../../public/js/memda.js ../../../public/js/memda-session.js
const S = require('../state');
const createQueue = require('../parts/01-create-queue');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { readLogicalSource } = require('../../helpers/source-slice.js');
// The ONE shared declaration of the Queue Builder draft-recovery globals a slicing harness needs.
const { createQpDraftRecoveryGlobals } = require('../../helpers/qp-draft-recovery-stubs');



{ const __split_t = require('../../helpers/dashboard-client-source'); S.readDashboardClientSource = __split_t.readDashboardClientSource; }

{ const __split_t = require('node:test'); S.test = __split_t.test; S.afterEach = __split_t.afterEach; }




{ const __split_t = require('node:crypto'); S.webcrypto = __split_t.webcrypto; }
S.PrivateStateScope = require('../../../public/js/private-state-scope');
S.RootPrivateStateRuntime = require('../../../public/js/root-private-state-runtime');
S.RootQueueBuilderLifetime = require('../../../public/js/root-queue-builder-lifetime');
S.PromptOutbox = require('../../../public/js/prompt-outbox');
S.PromptSubmissionClient = require('../../../public/js/prompt-submission-client');

S.root = path.join(S.__dirname, '..');
S.read = (file) => file === 'public/js/memda.js'
  ? readLogicalSource(path.join(__dirname, '..', '..', '..', 'public', 'js', 'memda.js'))
  : fs.readFileSync(path.join(S.root, file), 'utf8');
S.index = S.readDashboardClientSource(path.join(S.__dirname, '..'));
S.mobile = S.read('public/m/app.js');
S.streamSource = S.read('public/js/stream-view.js');
S.setup = S.read('public/js/setup.js');
S.memda = S.read('public/js/memda.js');
S.memdaSession = S.read('public/js/memda-session.js');

S.originalGlobals = {
  document: global.document,
  fetch: global.fetch,
  window: global.window,
  state: global.state,
  ws: global._ws,
};

S.afterEach(() => {
  global.document = S.originalGlobals.document;
  global.fetch = S.originalGlobals.fetch;
  global.window = S.originalGlobals.window;
  if (S.originalGlobals.state === undefined) delete global.state;
  else global.state = S.originalGlobals.state;
  if (S.originalGlobals.ws === undefined) delete global._ws;
  else global._ws = S.originalGlobals.ws;
  delete S.__require.cache[S.__require.resolve('../public/js/stream-view')];
});

S.test('conversation prime failures report and clear syncing only for the current token/view owner', () => {
  const reports = [];
  global.document = {
    addEventListener() {},
    visibilityState: 'visible',
  };
  global.window = { ClientErrors: { report: (...args) => reports.push(args) } };
  const stream = require('../../../public/js/stream-view');
  const chip = { removed: false, remove() { this.removed = true; } };
  const currentView = {
    dataset: { syncing: '1' },
    querySelector: () => chip,
  };
  currentView._ctmConversationStructure = { statusSlot: currentView };
  const staleView = {
    dataset: { syncing: '1' },
    querySelector: () => ({ remove() { throw new Error('stale view was cleared'); } }),
  };
  stream._streamState._primeToken.set('session-1', 3);
  stream._streamState._primedTarget.set('session-1', currentView);

  stream._handleConversationPrimeFailure('session-1', 3, staleView, new Error('stale failed'));
  assert.equal(staleView.dataset.syncing, '1');

  stream._handleConversationPrimeFailure('session-1', 3, currentView, new Error('current failed'));
  assert.equal(currentView.dataset.syncing, '0');
  assert.equal(chip.removed, true);
  assert.equal(reports.length, 2);
  assert.equal(reports[1][0], 'conversation-prime');
});

S.test('stream status poll reports non-OK responses and network failures', async () => {
  const reports = [];
  const { webcrypto } = require('node:crypto');
  const { createPrivateStateScope } = require('../../../public/js/private-state-scope');
  const { createRootPrivateStateRuntime } = require('../../../public/js/root-private-state-runtime');
  const document = { visibilityState: 'visible', readyState: 'complete', addEventListener() {}, getElementById: () => null, querySelector: () => null };
  const socket = { readyState: 1 };
  const auth = {
    authenticated: true, source: 'microsoft-owner-session', principal: { kind: 'owner' },
    ownerSessionId: 'client-error-stream-status-owner', ownerGeneration: 8, isLoopback: false,
  };
  const backing = new Map();
  global.document = document;
  global.window = {
    ClientErrors: { report: (...args) => reports.push(args) },
    crypto: webcrypto,
    document,
    location: { origin: 'https://stream-status.test' },
    localStorage: {
      getItem: (key) => backing.get(key) ?? null,
      setItem: (key, value) => backing.set(key, String(value)),
      removeItem: (key) => backing.delete(key),
    },
    _ws: socket,
    WebSocket: { OPEN: 1, CLOSING: 2 },
  };
  global.state = { ws: socket, sessions: new Map() };
  let fetchCount = 0;
  global.fetch = async () => {
    fetchCount += 1;
    if (fetchCount === 1) return { ok: false, status: 503 };
    throw new Error('offline');
  };
  const scope = createPrivateStateScope({
    fetch: async (url) => url === '/api/auth/identity'
      ? { ok: true, status: 200, json: async () => ({ ok: true, auth,
        manifest: { ok: true, instanceId: 'stream-status-instance', identity: { instanceId: 'stream-status-instance' } } }) }
      : Promise.reject(new Error(`unexpected private scope fetch: ${url}`)),
    location: global.window.location,
    crypto: webcrypto,
    storage: global.window.localStorage,
  });
  const runtime = createRootPrivateStateRuntime({
    window: global.window,
    desktopAccess: { getRawFetch: () => async () => null },
    scopeApi: { createPrivateStateScope: () => scope },
  });
  try {
    const lease = await runtime.prepare();
    assert.ok(lease, 'root status polling starts only after a real shared private lease is prepared');
    global.window.CTMRootPrivateAccess = runtime.createAccessFacade();
    const stream = require('../../../public/js/stream-view');

    assert.equal(await stream.refreshStreamStatuses({ force: true }), false);
    assert.equal(reports[0][0], 'stream-status-poll');
    assert.match(reports[0][1].message, /503/);

    assert.equal(await stream.refreshStreamStatuses({ force: true }), false);
    assert.equal(reports[1][0], 'stream-status-poll');
    assert.equal(reports[1][1].message, 'offline');

    const activeReports = reports.length;
    global.window._ws = { readyState: 1 };
    assert.equal(await stream.refreshStreamStatuses({ force: true }), false);
    assert.equal(fetchCount, 2, 'a stale socket cannot start another private status request');
    assert.equal(reports.length, activeReports, 'a stale socket cannot report a status error');

    global.window._ws = socket;
    runtime.invalidate();
    assert.equal(await stream.refreshStreamStatuses({ force: true }), false);
    assert.equal(fetchCount, 2, 'an invalidated lease cannot start another private status request');
    assert.equal(reports.length, activeReports, 'an invalidated lease cannot report a status error');
  } finally {
    runtime.invalidate();
  }
});

S.test('a no-response verification stays ready; JSON/identity verification failures are not transport 0', async () => {
  // A verification read that reaches the page as "no response" (status 0) no longer retires the
  // scope — it fails the operation only, and the scope stays ready. Status 0 is still the
  // transport discriminator for a PREPARATION read (below) and for every other read.
  for (const [label, mutate, expected] of [
    ['http 401', fixture => fixture.setDeny(401), { code: 'private_scope_auth_unavailable', status: 401 }],
    ['http 403', fixture => fixture.setDeny(403), { code: 'private_scope_auth_unavailable', status: 403 }],
    ['http 500', fixture => fixture.setDeny(500), { code: 'private_scope_auth_unavailable', status: 500 }],
    ['invalid json', fixture => fixture.setMalformed('json'), { code: 'private_scope_auth_unavailable', status: null }],
    ['malformed principal', fixture => fixture.setMalformed('principal'), { code: 'private_scope_principal_unavailable', status: null }],
    ['instance mismatch', fixture => fixture.setMalformed('identity'), { code: 'private_scope_identity_unavailable', status: null }],
  ]) {
    const fixture = createQueue.createQueueFixture();
    const lease = await fixture.runtime.prepare();
    assert.ok(lease, `${label}: fixture prepared a genuine lease`);
    mutate(fixture);
    assert.equal(await fixture.runtime.verifyCurrent(lease), false, `${label}: verification fails`);
    const snapshot = fixture.runtime.snapshot();
    assert.equal(snapshot.code, expected.code, `${label}: error classification`);
    assert.equal(snapshot.httpStatus ?? null, expected.status, `${label}: transport discriminator`);
  }
  // A rejected raw fetch during a VERIFICATION is a transport miss, not a verdict: the operation
  // fails, the scope stays ready and the lease stays current.
  const verification = createQueue.createQueueFixture();
  const verificationLease = await verification.runtime.prepare();
  assert.ok(verificationLease, 'rejected fetch: fixture prepared a genuine lease');
  verification.setOutage(true);
  assert.equal(await verification.runtime.verifyCurrent(verificationLease), false, 'rejected fetch: verification fails');
  assert.equal(verification.runtime.isCurrent(verificationLease), true, 'rejected fetch: the lease stays current');
  const verificationSnapshot = verification.runtime.snapshot();
  assert.equal(verificationSnapshot.status, 'ready', 'rejected fetch: the scope stays ready');
  assert.equal(verificationSnapshot.httpStatus ?? null, null, 'rejected fetch: no transport status is stamped');
  // ...while a rejected raw fetch during PREPARATION is still transport status 0.
  const preparation = createQueue.createQueueFixture();
  preparation.setOutage(true);
  assert.equal(await preparation.runtime.prepare(), null, 'preparation outage: no lease is handed back');
  const preparationSnapshot = preparation.runtime.snapshot();
  assert.equal(preparationSnapshot.code, 'private_scope_auth_unavailable', 'preparation outage: error classification');
  assert.equal(preparationSnapshot.httpStatus, 0, 'preparation outage: transport discriminator');
});

S.test('a live transient verification retires resources and queues exactly one retry', async () => {
  const fixture = createQueue.createQueueFixture();
  const lease = await fixture.runtime.prepare();
  assert.ok(fixture.runtime.isCurrent(lease));
  // A no-response verification no longer retires the scope, so a response-bearing transient
  // failure on the identity read is the trigger that still retires + queues one recovery. The status
  // is 502, not 503: the desktop scope opts into `transientVerifyKeepsReady`, so an ANSWERED 503/429 now
  // fails the operation while the scope stays ready (see tests/ctm-uploader-authority.test.js);
  // every other 5xx is what still reaches rejectFor and queues here (private-state-scope.js:875-879).
  fixture.setDeny(502);
  assert.equal(await fixture.runtime.verifyCurrent(lease), false);
  assert.equal(fixture.runtime.isCurrent(lease), false, 'the retired lease is denied');
  assert.equal(fixture.counter.retired, 1, 'retirement stopped the old reconnect coordinator');
  assert.equal(fixture.timers.size, 1, 'exactly one recovery record is queued');
  assert.equal(fixture.delays()[0], 500, 'the first source delay is 500ms');
  assert.equal(fixture.state._reconnecting, false, 'the old reconnect FSM flag is reset');
  assert.equal(fixture.state._restarting, false, 'the old restart flag is reset');
});

S.test('repeated transient callbacks coalesce onto the active owner', async () => {
  const fixture = createQueue.createQueueFixture();
  await fixture.runtime.prepare();
  fixture.runtime.invalidate({ recover: true });
  fixture.runtime.invalidate({ recover: true });
  fixture.runtime.invalidate({ recover: true });
  assert.equal(fixture.timers.size, 1, 'duplicate callbacks leave exactly one owner');
  assert.equal(fixture.counter.connects, 0, 'no callback connects directly');
  assert.equal(fixture.runtime.snapshot().code, 'private_scope_invalidated',
    'the first trigger owns the scope diagnostic; later triggers do not reinvalidate');
});

S.test('advancing the fake timer re-verifies fully and connects exactly once', async () => {
  const fixture = createQueue.createQueueFixture();
  const retired = await fixture.runtime.prepare();
  // A response-bearing transient failure (502 — see the opt-in note above) still retires.
  fixture.setDeny(502);
  assert.equal(await fixture.runtime.verifyCurrent(retired), false);
  assert.equal(fixture.counter.connects, 0, 'nothing connects before the timer fires');
  assert.equal(fixture.delays()[0], 500);
  fixture.setDeny(null);
  await fixture.fireNext();
  assert.equal(fixture.counter.connects, 1, 'the recovery connects exactly once');
  assert.equal(fixture.counter.health, 1, 'client health runs before the connect');
  assert.equal(fixture.counter.prefs, 1, 'preferences load through the same bootstrap path');
  const next = fixture.runtime.capture();
  assert.ok(next && next !== retired, 'a fresh lease owns the next connect');
  assert.equal(fixture.runtime.isCurrent(retired), false, 'the retired lease stays denied');
  assert.equal(fixture.timers.size, 0, 'a successful recovery clears the owner');
});

S.test('a recovery that is still blocked backs off on the source schedule', async () => {
  const fixture = createQueue.createQueueFixture();
  await fixture.runtime.prepare();
  fixture.setOutage(true);
  fixture.runtime.invalidate({ recover: true });
  const observed = [];
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const [entry] = fixture.pending();
    assert.ok(entry, `attempt ${attempt + 1} holds one queued timer`);
    observed.push(entry.ms);
    await fixture.fireNext();
  }
  assert.deepEqual(observed, [500, 1000, 2000, 4000, 5000, 5000], 'doubling backoff capped at 5000ms');
  assert.equal(fixture.counter.connects, 0, 'a still-blocked scope never connects');
});

S.test('non-transport scope failures never queue an automatic recovery', async () => {
  for (const [label, mutate] of [
    ['http 401', fixture => fixture.setDeny(401)],
    ['http 403', fixture => fixture.setDeny(403)],
    ['invalid json', fixture => fixture.setMalformed('json')],
    ['malformed principal', fixture => fixture.setMalformed('principal')],
    // A malformed manifest (top-level vs identity instanceId disagree) stays invalid
    // for any lease; a consistent new instance id is a LEGITIMATE fresh preparation.
    ['malformed manifest', fixture => fixture.setMalformed('manifest')],
  ]) {
    const fixture = createQueue.createQueueFixture();
    const lease = await fixture.runtime.prepare();
    assert.equal(fixture.timers.size, 0, `${label}: a ready preparation schedules nothing`);
    mutate(fixture);
    assert.equal(await fixture.runtime.verifyCurrent(lease), false, `${label}: verification fails`);
    assert.equal(fixture.timers.size, 0, `${label}: a non-transport failure schedules no recovery`);
  }
});

S.test('a raw non-transport failure cancels a queued transient retry', async () => {
  // The raw scope bypasses the desktop-auth callback, so a queued transient retry
  // must learn from onStateChange that the outage became terminal.
  for (const [label, mutate] of [
    ['http 401', fixture => fixture.setDeny(401)],
    ['http 403', fixture => fixture.setDeny(403)],
    ['invalid json', fixture => fixture.setMalformed('json')],
    ['malformed principal', fixture => fixture.setMalformed('principal')],
    // A malformed manifest (top-level vs identity instanceId disagree) stays invalid
    // for any lease; a consistent new instance id is a LEGITIMATE fresh preparation.
    ['malformed manifest', fixture => fixture.setMalformed('manifest')],
  ]) {
    const fixture = createQueue.createQueueFixture();
    await fixture.runtime.prepare();
    fixture.runtime.invalidate({ recover: true });
    assert.equal(fixture.timers.size, 1, `${label}: a transient trigger queues one retry`);
    mutate(fixture);
    assert.equal(await fixture.runtime.prepare(), null, `${label}: the raw scope prepare fails`);
    assert.equal(fixture.timers.size, 0, `${label}: the terminal failure cancels the queued retry`);
    assert.equal(fixture.counter.connects, 0, `${label}: no connect happens through the terminal failure`);
  }
});

S.test('a preparing notification without a code neither requests nor cancels recovery', async () => {
  const fixture = createQueue.createQueueFixture();
  await fixture.runtime.prepare();
  fixture.runtime.invalidate({ recover: true });
  assert.equal(fixture.timers.size, 1, 'one retry is queued');
  // `prepare()` synchronously notifies blocked-with-no-code before the raw reads run.
  const preparing = fixture.runtime.prepare();
  assert.equal(fixture.timers.size, 1, 'a code-less preparing notification keeps the queued retry');
  await preparing;
  assert.equal(fixture.timers.size, 1, 'a successful re-preparation does not cancel or duplicate');
});

S.test('a mutation-blocked authority never schedules recovery', async () => {
  const fixture = createQueue.createQueueFixture();
  await fixture.runtime.prepare();
  fixture.setMutationBlocked(true);
  fixture.runtime.invalidate({ recover: true });
  assert.equal(fixture.timers.size, 0, 'a blocked authority fails closed and schedules nothing');
});

S.test('a fresh principal failure is classified on its own status, not the stale transient snapshot', async () => {
  // A response-bearing transient verification failure (502 — see the opt-in note above) leaves
  // the scope stamped transient status 502. When the recovery's own `prepareDesktopAccess` (the real principal
  // phase) then fails, the CURRENT error decides transience: the stale transient status must
  // not make a 401/403/600 or an unclassified principal error look retryable.
  for (const [label, makeError] of [
    ['http 401', () => ({ status: 401, code: 'private_scope_principal_unavailable' })],
    ['http 403', () => ({ status: 403, code: 'private_scope_principal_unavailable' })],
    ['http 600', () => ({ status: 600, code: 'private_scope_principal_unavailable' })],
    ['unknown error', () => new Error('principal resolution failed')],
  ]) {
    const fixture = createQueue.createQueueFixture();
    const lease = await fixture.runtime.prepare();
    assert.ok(lease, `${label}: the fixture holds a genuine lease`);
    fixture.setDeny(502);
    assert.equal(await fixture.runtime.verifyCurrent(lease), false, `${label}: the transient verification fails`);
    assert.equal(fixture.runtime.snapshot().httpStatus, 502, `${label}: the transient failure stamps status 502`);
    assert.equal(fixture.timers.size, 1, `${label}: the transient failure queues one retry`);
    // The transient failure clears, but the fresh principal phase itself now fails.
    fixture.setDeny(null);
    fixture.setPrincipalError(makeError());
    const reachedConnect = await fixture.fireNext();
    assert.equal(reachedConnect, false, `${label}: the recovery run never reached connect`);
    assert.equal(fixture.counter.principalStarted, 1, `${label}: the run really entered the principal phase`);
    assert.equal(fixture.counter.connects, 0, `${label}: a non-transient principal failure never connects`);
    assert.equal(fixture.timers.size, 0, `${label}: a non-transient principal failure schedules no retry`);
  }
  // A CURRENT 5xx is transient even though the stale snapshot is also transient-status 502: the
  // attempt backs off once, then a recovered principal connects exactly once.
  const transient = createQueue.createQueueFixture();
  const original = await transient.runtime.prepare();
  transient.setDeny(502);
  assert.equal(await transient.runtime.verifyCurrent(original), false, 'the transient verification fails');
  assert.equal(transient.timers.size, 1, 'the transient failure queues one retry');
  transient.setDeny(null);
  transient.setPrincipalError({ status: 503, code: 'private_scope_principal_unavailable' });
  const reached = await transient.fireNext();
  assert.equal(reached, false, 'the 503 run never reached connect');
  assert.equal(transient.counter.connects, 0, 'a 503 principal failure does not connect');
  assert.equal(transient.timers.size, 1, 'a current 5xx principal failure queues exactly one backoff timer');
  assert.equal(transient.delays()[0], 1000, 'the next attempt follows the source doubling schedule');
  transient.setPrincipalError(null);
  await transient.fireNext();
  assert.equal(transient.counter.connects, 1, 'the recovered attempt connects exactly once');
  assert.equal(transient.counter.health, 1, 'client health runs before the connect');
  assert.equal(transient.counter.prefs, 1, 'preferences load through the same bootstrap path');
  const next = transient.runtime.capture();
  assert.ok(next && next !== original, 'the fresh attempt owns a new lease');
  assert.equal(transient.runtime.isCurrent(original), false, 'the original lease stays denied');
  assert.equal(transient.timers.size, 0, 'a successful recovery clears the owner');
});

S.test('a retry that stays non-transport cannot connect', async () => {
  // The failure is permanent and non-transport, so each retry attempt re-enters the
  // same typed block with no transient status and is never eligible to connect.
  for (const [label, mutate] of [
    ['http 401', fixture => fixture.setDeny(401)],
    ['http 403', fixture => fixture.setDeny(403)],
    ['invalid json', fixture => fixture.setMalformed('json')],
  ]) {
    const fixture = createQueue.createQueueFixture();
    await fixture.runtime.prepare();
    mutate(fixture);
    fixture.runtime.invalidate({ recover: true });
    assert.equal(fixture.timers.size, 1, `${label}: an explicit transient callback owns one retry`);
    await fixture.fireNext();
    assert.equal(fixture.counter.connects, 0, `${label}: the retry cannot connect through a terminal failure`);
    assert.equal(fixture.timers.size, 0, `${label}: a terminal retry does not reschedule`);
  }
});

S.test('a new transient failure during an ongoing recovery retires the fresh lease without connecting', async () => {
  const fixture = createQueue.createQueueFixture();
  await fixture.runtime.prepare();
  fixture.runtime.invalidate({ recover: true });
  // The recovery's own preparation succeeds (outage cleared), but health is held, so
  // the run has already acquired a fresh active lease when the next failure lands.
  fixture.holdHealth();
  const running = fixture.fireNext();
  await fixture.healthEntered();
  const freshLease = fixture.runtime.capture();
  assert.ok(freshLease, 'the ongoing recovery acquired a fresh lease before connecting');
  fixture.runtime.key('probe', freshLease); // valid before the failure lands
  fixture.runtime.invalidate({ recover: true });
  assert.equal(fixture.runtime.isCurrent(freshLease), false, 'the newly unverifiable lease is retired');
  assert.notEqual(fixture.runtime.snapshot().status, 'ready', 'the scope is no longer ready');
  assert.throws(() => fixture.runtime.key('probe', freshLease), /stale_private_scope/,
    'the retired lease cannot produce a scoped storage key');
  assert.throws(() => fixture.runtime.databaseName('probe', freshLease), /stale_private_scope/,
    'the retired lease cannot produce a scoped database name');
  assert.equal(fixture.runtime.storageFor(freshLease), null, 'the retired lease has no storage access');
  fixture.releaseHealth();
  const reachedConnect = await running;
  assert.equal(reachedConnect, false, 'the run reports it never reached connect');
  assert.equal(fixture.counter.connects, 0, 'no connect happens with the retired lease');
  assert.equal(fixture.timers.size, 1, 'exactly one next attempt is queued');
});

S.test('takeover fences a held preparation and retires the scope before awaiting', async () => {
  const fixture = createQueue.createQueueFixture();
  await fixture.runtime.prepare();
  const scope = fixture.scope();
  const epochBefore = scope.snapshot().epoch;
  fixture.runtime.invalidate({ recover: true });
  // Hold the recovery's very first raw read; the run is parked mid-preparation.
  fixture.holdFetch();
  const running = fixture.fireNext();
  await fixture.readEntered();
  const readsWhileHeld = fixture.counter.reads;
  const factoriesWhileHeld = fixture.counter.factories;
  const onPreparedWhileHeld = fixture.counter.onPrepared;
  const storageWhileHeld = fixture.counter.storageReads;
  // Hold the FRESH preparation's principal resolution so the assertion window stays open.
  fixture.holdPrincipal();
  const superseded = fixture.runtime.retryBootstrap();
  try {
    // Takeover must fence + retire SYNCHRONOUSLY, before it awaits the parked run.
    assert.ok(scope.snapshot().epoch > epochBefore, 'the scope epoch advanced synchronously');
    assert.notEqual(scope.snapshot().status, 'ready', 'the scope is no longer ready');
    assert.equal(scope.capture(), null, 'the scope holds no lease');
    fixture.releaseFetch();
    await running;
    await fixture.principalEntered();
    // While the fenced run has settled and the fresh one is parked, nothing from the
    // obsolete run may have published or read private rows.
    assert.equal(fixture.counter.factories, factoriesWhileHeld,
      'the fenced run never creates factories (fresh prep is parked pre-factory)');
    assert.equal(fixture.counter.onPrepared, onPreparedWhileHeld, 'the fenced run never fires onPrepared');
    assert.equal(fixture.counter.reads, readsWhileHeld, 'the fenced run issues no further private reads');
    assert.equal(fixture.counter.storageReads, storageWhileHeld, 'the fenced run reads no private storage');
    assert.equal(scope.capture(), null, 'the retired scope lease stays denied');
  } finally {
    fixture.releaseFetch();
    fixture.releasePrincipal();
  }
  const result = await superseded;
  assert.equal(result.ok, true, 'manual retry keeps its public return shape');
  assert.equal(fixture.counter.factories, 1, 'exactly one fresh factory is created');
  assert.equal(fixture.counter.onPrepared, 1, 'exactly one fresh onPrepared fires');
  assert.equal(fixture.counter.connects, 1, 'exactly one connect, from the fresh manual preparation');
  assert.equal(fixture.counter.maxReadInFlight, 1, 'no two preparations are ever live at once');
});

S.test('a fresh successful manual preparation legitimately creates one factory and reads once', async () => {
  const fixture = createQueue.createQueueFixture();
  await fixture.runtime.prepare();
  fixture.runtime.invalidate({ recover: true });
  fixture.holdFetch();
  const running = fixture.fireNext();
  await fixture.readEntered();
  let result;
  try {
    fixture.releaseFetch();
    result = await fixture.runtime.retryBootstrap();
  } finally {
    fixture.releaseFetch();
  }
  await running;
  assert.equal(result.ok, true);
  assert.equal(fixture.counter.factories, 1, 'the fresh preparation creates exactly one factory');
  assert.equal(fixture.counter.onPrepared, 1, 'the fresh preparation fires onPrepared exactly once');
  assert.equal(fixture.counter.connects, 1);
  assert.equal(fixture.counter.maxReadInFlight, 1);
});

S.test('terminal invalidate then manual retry never overlaps a live preparation', async () => {
  const fixture = createQueue.createQueueFixture();
  await fixture.runtime.prepare();
  fixture.runtime.invalidate({ recover: true });
  fixture.holdFetch();
  const running = fixture.fireNext();
  await fixture.readEntered();
  // Terminal cancel while the run is parked: the outstanding drain must still be awaited.
  fixture.runtime.invalidate();
  assert.equal(fixture.runtime.snapshot().status, 'blocked', 'a terminal invalidate lowers the scope');
  const manual = fixture.runtime.retryBootstrap();
  let result;
  try {
    assert.equal(fixture.counter.maxReadInFlight, 1, 'no fresh preparation runs before the obsolete one settles');
  } finally {
    // Always release the held barrier, even if the assertion above throws.
    fixture.releaseFetch();
    result = await manual;
    await running;
  }
  assert.equal(result.ok, true);
  assert.equal(fixture.counter.connects, 1, 'exactly one connect after the obsolete run settles');
  assert.equal(fixture.counter.maxReadInFlight, 1, 'manual retry never overlaps a live preparation');
});

S.test('a new automatic run waits a prior outstanding lifetime before preparing', async () => {
  const fixture = createQueue.createQueueFixture();
  await fixture.runtime.prepare();
  fixture.runtime.invalidate({ recover: true });
  fixture.holdFetch();
  const obsolete = fixture.fireNext();
  await fixture.readEntered();
  const readsWhileHeld = fixture.counter.reads;
  // Terminal cancel clears the owner but keeps the outstanding lifetime.
  fixture.runtime.invalidate();
  // A later transient request starts a NEW automatic run.
  fixture.runtime.invalidate({ recover: true });
  assert.equal(fixture.timers.size, 1, 'the new automatic run is queued');
  const fresh = fixture.fireNext();
  try {
    // The new run must await the prior lifetime: no new read may enter yet.
    assert.equal(fixture.counter.reads, readsWhileHeld, 'the new run waits the prior lifetime');
    assert.equal(fixture.counter.maxReadInFlight, 1, 'never two live preparations');
  } finally {
    fixture.releaseFetch();
  }
  await obsolete;
  await fresh;
  assert.equal(fixture.counter.maxReadInFlight, 1, 'the drain never overlaps a live preparation');
});

S.test('a held prefs tail keeps the run outstanding so manual takeover waits it', async () => {
  const fixture = createQueue.createQueueFixture();
  await fixture.runtime.prepare();
  fixture.runtime.invalidate({ recover: true });
  fixture.holdPrefs();
  const running = fixture.fireNext();
  await fixture.prefsEntered();
  await fixture.connectEntered();
  // executeRecovery has connected and returned, but the prefs tail is still held, so
  // the run must remain an outstanding lifetime.
  const staleLease = fixture.runtime.capture();
  assert.ok(staleLease, 'the run connected before its prefs tail settled');
  const principalsBeforeTakeover = fixture.counter.principalStarted;
  const manual = fixture.runtime.retryBootstrap();
  try {
    assert.equal(fixture.runtime.isCurrent(staleLease), false, 'takeover retires the stale lease synchronously');
    assert.throws(() => fixture.runtime.key('probe', staleLease), /stale_private_scope/,
      'the stale lease can no longer produce a scoped key');
    assert.equal(fixture.counter.maxReadInFlight, 1, 'takeover waits the held prefs tail');
    assert.equal(fixture.counter.principalStarted, principalsBeforeTakeover,
      'fresh preparation does not start while the old preferences remain pending');
  } finally {
    fixture.releasePrefs();
  }
  const result = await manual;
  await running;
  assert.equal(result.ok, true);
  assert.equal(fixture.counter.connects, 2, 'one connect from the tail run, one from the fresh manual preparation');
  assert.equal(fixture.counter.maxReadInFlight, 1, 'no two preparations were ever live at once');
});

S.test('a terminal cancel supersedes a manual/start preparation that is waiting', async () => {
  for (const externalScope of [false, true]) {
    for (const takeover of ['manual', 'start']) {
      const fixture = createQueue.createQueueFixture();
      await fixture.runtime.prepare();
      fixture.runtime.invalidate({ recover: true });
      fixture.holdFetch();
      const running = fixture.fireNext();
      await fixture.readEntered();
      const pending = takeover === 'manual' ? fixture.runtime.retryBootstrap()
        : fixture.runtime.startBootstrap();
      try {
        // Both root cancellation and a terminal scope notification supersede the waiter.
        if (externalScope) fixture.scope().invalidate();
        else fixture.runtime.invalidate();
      } finally {
        fixture.releaseFetch();
      }
      if (takeover === 'manual') assert.equal((await pending).ok, false);
      else await Promise.all([pending.ready, pending.clientHealth, pending.prefs]);
      await running;
      assert.equal(fixture.counter.connects, 0,
        `${takeover} stays canceled after ${externalScope ? 'scope' : 'root'} invalidation`);
    }
  }
});

S.test('repeated simultaneous takeover drains every outstanding run once', async () => {
  const fixture = createQueue.createQueueFixture();
  await fixture.runtime.prepare();
  fixture.runtime.invalidate({ recover: true });
  fixture.holdFetch();
  const running = fixture.fireNext();
  await fixture.readEntered();
  const first = fixture.runtime.retryBootstrap();
  const second = fixture.runtime.retryBootstrap();
  // Release before awaiting: both takeovers drain the parked run.
  fixture.releaseFetch();
  let results;
  try {
    results = await Promise.all([first, second]);
  } finally {
    fixture.releaseFetch();
    await running;
  }
  assert.equal(results.filter(result => result.ok).length, 1, 'exactly one simultaneous takeover wins');
  assert.equal(fixture.counter.connects, 1, 'the superseded takeover does not connect');
  assert.equal(fixture.counter.maxReadInFlight, 1, 'no two preparations are ever live at once');
});

S.test('a missing raw-fetch implementation is a configuration error, not a transient outage', async () => {
  for (const options of [{ missingGetRawFetch: true }, { nullGetRawFetch: true }]) {
    const fixture = createQueue.createQueueFixture(options);
    assert.equal(await fixture.runtime.prepare(), null, 'no lease without a raw fetch');
    assert.equal(fixture.runtime.snapshot().code, 'private_scope_unavailable');
    assert.equal(fixture.runtime.snapshot().httpStatus ?? null, null, 'a config error carries no transport status');
    assert.equal(fixture.timers.size, 0, 'a missing fetch never schedules automatic recovery');
    fixture.runtime.invalidate({ recover: true });
    assert.equal(fixture.timers.size, 0,
      'even an explicit transient callback schedules nothing for a configuration error');
    assert.equal(fixture.counter.connects, 0, 'nothing connects through a config error');
  }
});

S.test('hashing failure is non-transport and cancels recovery', async () => {
  const crypto = { subtle: { digest: async () => { throw new Error('hash unavailable'); } } };
  const fixture = createQueue.createQueueFixture({ crypto });
  const lease = await fixture.runtime.prepare();
  assert.equal(lease, null, 'a hash failure cannot produce a lease');
  assert.equal(fixture.runtime.snapshot().code, 'private_scope_hash_unavailable');
  assert.equal(fixture.runtime.snapshot().httpStatus ?? null, null);
  assert.equal(fixture.timers.size, 0, 'a hash failure is never auto-eligible');
});

S.test('explicit invalidate cancels a queued retry and a late pending continuation', async () => {
  const queued = createQueue.createQueueFixture();
  await queued.runtime.prepare();
  queued.runtime.invalidate({ recover: true });
  assert.equal(queued.timers.size, 1);
  queued.runtime.invalidate();
  assert.equal(queued.timers.size, 0, 'a terminal invalidate clears the queued timer');

  const pending = createQueue.createQueueFixture();
  await pending.runtime.prepare();
  pending.runtime.invalidate({ recover: true });
  pending.holdFetch();
  const running = pending.fireNext();
  // Release only after the run has reached the held read: no fixed turn count.
  await pending.readEntered();
  pending.runtime.invalidate();
  pending.releaseFetch();
  assert.equal(await running, false, 'the late canceled operation never reached connect');
  assert.equal(pending.counter.connects, 0, 'a late canceled continuation cannot connect');
  assert.equal(pending.timers.size, 0, 'a late canceled continuation cannot reschedule');
});

S.test('manual and start takeover share one live preparation', async () => {
  const manual = createQueue.createQueueFixture();
  await manual.runtime.prepare();
  manual.runtime.invalidate({ recover: true });
  assert.equal(manual.timers.size, 1);
  const result = await manual.runtime.retryBootstrap();
  assert.equal(result.ok, true);
  assert.equal(manual.counter.connects, 1, 'manual retry connects exactly once');
  assert.equal(manual.timers.size, 0, 'the queued automatic retry was canceled');
  assert.equal(manual.counter.maxReadInFlight, 1, 'manual takeover never overlaps two live preparations');

  const started = createQueue.createQueueFixture();
  await started.runtime.prepare();
  started.runtime.invalidate({ recover: true });
  const boot = started.runtime.startBootstrap();
  await Promise.all([boot.ready, boot.clientHealth]);
  await boot.prefs;
  assert.ok(boot.ready && boot.clientHealth && boot.prefs, 'startBootstrap keeps its ready/clientHealth/prefs shape');
  assert.equal(started.counter.connects, 1, 'startBootstrap owns exactly one connect');
  assert.equal(started.timers.size, 0, 'startBootstrap cancels the queued automatic retry');
  assert.equal(started.counter.maxReadInFlight, 1, 'startBootstrap never overlaps two live preparations');
});

S.test('a runtime without an app connect binding never schedules recovery', async () => {
  const fixture = createQueue.createQueueFixture({ bootstrap: null });
  const lease = await fixture.runtime.prepare();
  // Use a response-bearing transient failure (502 — see the opt-in note above) so the trigger
  // genuinely asks for a recovery that a non-app runtime must still refuse to schedule.
  fixture.setDeny(502);
  assert.equal(await fixture.runtime.verifyCurrent(lease), false);
  assert.equal(fixture.timers.size, 0, 'a non-app runtime cannot invent a reconnect');
  fixture.runtime.invalidate({ recover: true });
  assert.equal(fixture.timers.size, 0, 'a non-app runtime ignores the recover flag');
});

S.test('a scoped draft survives retirement and reads from the verified replacement', async () => {
  const fixture = createQueue.createQueueFixture();
  const retired = await fixture.runtime.prepare();
  fixture.runtime.storageFor(retired).setItem('queue-draft', 'unsent text');
  // A response-bearing transient failure (502 — see the opt-in note above) still retires.
  fixture.setDeny(502);
  assert.equal(await fixture.runtime.verifyCurrent(retired), false);
  fixture.setDeny(null);
  await fixture.fireNext();
  const replacement = fixture.runtime.capture();
  assert.ok(replacement && replacement !== retired);
  assert.equal(fixture.runtime.storageFor(replacement).getItem('queue-draft'), 'unsent text',
    'the same principal/instance partition is read by the replacement lease');
  assert.equal(fixture.runtime.storageFor(retired), null, 'the retired lease has no storage access');
});

S.test('mobile stream subscription retries are bounded and remain scoped to the active session', () => {
  const fn = createQueue.sliceFunction(S.mobile, 'activeStreamSubscriptionRetryDecision');
  const context = {};
  vm.runInNewContext(`${fn}; this.decide = activeStreamSubscriptionRetryDecision;`, context);

  assert.deepEqual(
    JSON.parse(JSON.stringify(context.decide({
      sessionId: 'active',
      activeSessionId: 'active',
      attempt: 0,
      delays: [100, 200, 400],
    }))),
    { retry: true, attempt: 1, delayMs: 100 },
  );
  assert.equal(context.decide({
    sessionId: 'stale',
    activeSessionId: 'active',
    attempt: 0,
    delays: [100],
  }).retry, false);
  assert.equal(context.decide({
    sessionId: 'active',
    activeSessionId: 'active',
    attempt: 3,
    delays: [100, 200, 400],
  }).retry, false);

  const subscribe = createQueue.sliceFunction(S.mobile, 'subscribeActiveStream');
  const hello = createQueue.between(S.mobile, "ws.addEventListener('message', (event) => {", "ws.addEventListener('message', (event) => { if (privateLeaseCurrent(lease) && state.ws === ws) onWsMessage(event); });");
  assert.match(subscribe, /const subscribed = sendActiveStreamSubscription\(\)/);
  assert.match(subscribe, /if \(!subscribed\) scheduleActiveStreamSubscriptionRetry/);
  assert.match(hello, /if \(!sendActiveStreamSubscription\(\)\) scheduleActiveStreamSubscriptionRetry/);

  const guardedDispatch = createQueue.between(S.mobile,
    "ws.addEventListener('message', (event) => { if (privateLeaseCurrent(lease) && state.ws === ws) onWsMessage(event); });",
    "ws.addEventListener('error'");
  let registered;
  let currentLease = true;
  let dispatches = 0;
  const socket = { addEventListener(type, listener) { if (type === 'message') registered = listener; } };
  const guardedContext = {
    privateLeaseCurrent: (lease) => lease === 'lease-a' && currentLease,
    state: { ws: socket },
    ws: socket,
    lease: 'lease-a',
    onWsMessage: () => { dispatches += 1; },
  };
  vm.runInNewContext(guardedDispatch, guardedContext);
  assert.equal(typeof registered, 'function');
  registered({ data: '{"type":"session-activity"}' });
  assert.equal(dispatches, 1, 'the current lease and socket still dispatch ordinary messages');
  currentLease = false;
  registered({ data: '{"type":"session-activity"}' });
  assert.equal(dispatches, 1, 'a retired lease cannot dispatch a late message');
  currentLease = true;
  guardedContext.state.ws = { readyState: 1 };
  registered({ data: '{"type":"session-activity"}' });
  assert.equal(dispatches, 1, 'a replaced socket cannot dispatch into the new lease');
});

S.test('mobile websocket dispatch reports a throwing handler without escaping onmessage', () => {
  const reports = [];
  const context = {
    applySessionActivity() { throw new Error('activity render failed'); },
    ClientErrors: { report: (...args) => reports.push(args) },
    console: { error() {} },
    JSON,
    state: { activeSession: null },
    wsLiveness: require('../../../public/m/reconnect-policy').createWsLiveness(),
  };
  context.window = context;
  vm.runInNewContext(
    `${createQueue.sliceFunction(S.mobile, 'dispatchMobileWsMessage')}
     ${createQueue.sliceFunction(S.mobile, 'onWsMessage')}
     this.onMessage = onWsMessage;`,
    context,
  );

  assert.doesNotThrow(() => context.onMessage({ data: JSON.stringify({ type: 'session-activity' }) }));
  assert.equal(reports.length, 1);
  assert.equal(reports[0][0], 'mobile-ws-dispatch');
  assert.equal(reports[0][2].type, 'session-activity');
});

S.test('wake ping send failures report without closing the shared socket', () => {
  const reports = [];
  const socket = {
    closeCalls: [],
    close(...args) { this.closeCalls.push(args); },
    readyState: 1,
    send() { throw new Error('send failed'); },
  };
  const context = {
    ClientErrors: { report: (...args) => reports.push(args) },
    state: { ws: socket },
    WebSocket: { OPEN: 1 },
    _currentClientVisibility: () => 'visible',
    JSON,
    Date,
    window: {},
  };
  context.window.ClientErrors = context.ClientErrors;
  vm.runInNewContext(
    `${createQueue.sliceFunction(S.index, '_sendAppLevelPing')}
     this.sendPing = _sendAppLevelPing;`,
    context,
  );

  assert.equal(context.sendPing('wake-resync'), false);
  assert.deepEqual(socket.closeCalls, []);
  assert.equal(reports[0][0], 'client-ping-send');
});

S.test('queue draft load failures are visible only while that request sequence owns the panel', async t => {
  const owners = createQueue.createQueueOwnerFixture();
  owners.sessions.set('current', { id: 'current' });
  owners.sessions.set('stale', { id: 'stale' });
  await owners.prepare();
  t.after(() => owners.runtime.invalidate());
  const reports = [];
  const toasts = [];
  const context = {
    // The recovery globals the sliced `_handleQpDraftLoadFailure` now reaches for (one shared helper).
    ...createQpDraftRecoveryGlobals(),
    ClientErrors: { report: (...args) => reports.push(args) },
    qpCurrentSession: 'current',
    qpDraftLoadSeq: 3,
    qpDraftLoadError: '',
    qpDraftFailureEpisodeActive: false,
    qpDraftStateFor: () => ({
      phase: 'idle', failCount: 0, lastError: '', nextRetryAt: 0,
    }),
    qpDraftFailureDetail() {},
    toast: (...args) => toasts.push(args),
    window: {},
    state: { token: 'token', sessions: owners.sessions },
    qpDraftLoadState: new Map(),
  };
  context.window.ClientErrors = context.ClientErrors;
  createQueue.installQueueLifetime(context, owners);
  vm.runInNewContext(
    `${createQueue.sliceFunction(S.index, 'isQpDraftLoadCurrent')}
     ${createQueue.sliceFunction(S.index, '_handleQpDraftLoadFailure')}
     this.fail = _handleQpDraftLoadFailure;`,
    context,
  );

  const staleOwner = context.qpDraftLifetime.capture('current', 3);
  assert.ok(staleOwner);
  context.qpDraftLoadSeq = 4; // A newer load now owns the same session's visible panel.
  assert.equal(await context.fail('current', 3, new Error('old request failed'), staleOwner), false);
  assert.equal(context.qpDraftLoadError, '');
  assert.equal(toasts.length, 0);
  assert.equal(reports.length, 0, 'a retired load generation is not reported as the current panel failure');

  const owner = context.qpDraftLifetime.capture('current', 4, { viewScoped: false });
  assert.ok(owner);
  assert.equal(await context.fail('current', 4, new Error('server unavailable'), owner), true);
  assert.match(context.qpDraftLoadError, /server unavailable/);
  assert.equal(toasts.length, 1);
  assert.equal(reports.length, 1, 'only the current load generation reports and changes visible UI');
  assert.equal(reports[0][2].seq, 4);
});

S.test('queue draft fetch failures execute the real error-state render path', async () => {
  const owners = createQueue.createQueueOwnerFixture();
  owners.sessions.set('session-queue', { id: 'session-queue' });
  await owners.prepare();
  const list = { innerHTML: '' };
  const count = { textContent: '' };
  const reports = [];
  const toasts = [];
  const sendStates = [];
  const context = {
    // The recovery globals the sliced load-failure path now reaches for (one shared helper).
    ...createQpDraftRecoveryGlobals(),
    AbortSignal,
    qpCurrentSession: '',
    qpDraftLoadSeq: 0,
    qpDraftLoadError: '',
    qpDraftLoading: false,
    qpEditingIdx: -1,
    qpItems: [],
    qpMode: 'manual',
    qpDraftFailureEpisodeActive: false,
    qpDeferredDraftReloads: new Map(),
    qpScheduleDraftRevalidate() {},
    qpDraftStateFor: () => ({
      phase: 'idle', generation: 0, lastGoodItems: null, lastGoodMode: 'manual',
      failCount: 0, lastError: '', nextRetryAt: 0, stale: false,
    }),
    qpCloneDraftItems: () => [],
    qpFetchDraftWithRetry: async () => { throw new Error('read pool unavailable'); },
    qpSerializeQueueItemsForDraft: items => items,
    clearDegradedIndicator() {},
    clearToastByKey() {},
    qpDraftFailureDetail() {},
    qpClearEditDraft() {},
    qpDisposeQueueItems() {},
    qpSetRefreshHint() {},
    qpEnsureItemsMetadata: (items) => items,
    refreshQpPromptItems: async () => {},
    syncQpDraftWithServerQueue: async () => false,
    updateQpModeBtn() {},
    qpItemIsPending: () => false,
    qpFirstUnreadyAttachment: () => null,
    qpItemStatus: () => 'pending',
    qpItemIsQueued: () => false,
    setQpSendState: (...args) => sendStates.push(args),
    escHtml: (value) => String(value),
    document: {
      getElementById: (id) => {
        if (id === 'qp-items-list') return list;
        if (id === 'qp-count') return count;
        if (id === 'qp-send-btn') return {};
        return null;
      },
    },
    state: { token: 'token', sessions: owners.sessions },
    toast: (...args) => toasts.push(args),
    window: {
      ClientErrors: { report: (...args) => reports.push(args) },
    },
    encodeURIComponent,
    qpDraftLoadState: new Map(),
    _qpInFlightNoticeUntil: 0,
  };
  createQueue.installQueueLifetime(context, owners);
  vm.runInNewContext(
    `${createQueue.sliceFunction(S.index, 'isQpDraftLoadCurrent')}
     ${createQueue.sliceFunction(S.index, '_handleQpDraftLoadFailure')}
     ${createQueue.sliceFunction(S.index, 'renderQpItems')}
     ${createQueue.sliceFunction(S.index, 'loadQpDraftForSession')}
     this.load = loadQpDraftForSession;`,
    context,
  );

  await context.load('session-queue');

  assert.equal(reports.length, 1);
  assert.equal(reports[0][0], 'queue-draft-load');
  assert.equal(reports[0][2].sessionId, 'session-queue');
  assert.equal(toasts.length, 1);
  assert.equal(count.textContent, 'Draft unavailable');
  assert.match(list.innerHTML, /class="error-state"/);
  assert.match(list.innerHTML, /role="alert"/);
  assert.match(list.innerHTML, /read pool unavailable/);
  assert.deepEqual(sendStates.at(-1), [
    'Queue unavailable',
    true,
    'Could not load this queue draft: read pool unavailable',
  ]);
  owners.runtime.invalidate();
});
