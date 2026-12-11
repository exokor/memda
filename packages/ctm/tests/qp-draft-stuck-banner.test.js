'use strict';

// Reproduces the stuck "Draft not saved" Queue Builder banner (test only).
//
// A box-owned ("mirror") session's Queue Builder panel can show, permanently,
//   Draft not saved — Waiting for a successful queue draft reload. Retrying on the next change or reconnect.
// while the stored draft holds more sent items than the panel shows: after a hub restart the panel
// DROPS the stored history and keeps only the item added afterwards, and that save is refused, so the
// banner never clears.
//
// The mechanism this file pins (READ from source; the trigger is:
//   index.html:36355-36358  onRetryableFailure: _rootPrivateRuntime.invalidate({ recover: true })
//                           (the desktop owner-auth reconnect path — a /api/auth/ws-ticket read that
//                           fails with no response while the hub is still restarting classifies as
//                           'retry' and lands here; desktop-auth-bootstrap.js:1228-1242 -> :800-838)
//   root-private-state-runtime.js:266-293  invalidate() -> :289 retireCurrent() (drops activeLease)
//   root-queue-builder-lifetime.js:70-76  the lease disposer registered by track() retires every
//                           context and calls notifyRetired() for every owner on that lease
//   index.html:36690-36711 onRetire: deletes qpDraftLoadState.get(id) (generation -> 0) and empties
//                           qpItems — exactly the "panel kept only the item added afterwards" shape.
// After that, nothing ever reloads:
//   index.html:37538-37548 qpRevalidateStaleDraft returns early unless loadState.stale is set;
//   index.html:36714-36731 qpDraftStateFor mints a fresh state (generation 0, stale:false) for the
//                           new owner identity, and the only writer of stale is
//                           qpScheduleDraftRevalidate (index.html:37509), reached from a data-changed
//                           queue-draft echo — which never arrives on an idle queue.
// So the panel stays at generation 0 forever: every save is refused by
// index.html:38783-38788 (qpDraftCanSave needs generation > 0), which is the banner.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const { extractFunctionSource, maskStringsAndComments } = require('./helpers/source-slice');
const PrivateStateScope = require('../public/js/private-state-scope');
const RootPrivateStateRuntime = require('../public/js/root-private-state-runtime');
const RootQueueBuilderLifetime = require('../public/js/root-queue-builder-lifetime');
// The pure draft-recovery helpers now live in their own classic script so public/index.html stays
// inside its file-size freeze. The unit cases below exercise the module directly.
const QueueDraftRecovery = require('../public/js/queue-draft-recovery');
// The ONE shared declaration of the Queue Builder draft-recovery globals a slicing harness needs.
const { createQpDraftRecoveryGlobals, NO_RETRY_HINT } = require('./helpers/qp-draft-recovery-stubs');

const SESSION = 'session-a';
const index = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function sliceFunction(name) {
  return extractFunctionSource(index, name, { kind: 'function' }).text;
}

// A draft-recovery function may legitimately be absent (this file is run against the base
// public/index.html as the "fails on old code" proof). Slicing it then yields a stub that leaves the
// name undeclared, so the case that needs it fails on its own terms instead of the whole file
// blowing up in createHarness.
function sliceFunctionIfPresent(name) {
  try {
    return sliceFunction(name);
  } catch {
    return `/* ${name} is not defined in this public/index.html */`;
  }
}

// The real `const qpDraftLifetime = window.CTMRootQueueBuilderLifetime.createRootQueueBuilderLifetime({ ... });`
// statement, verbatim, so the real onRetire wiring (index.html:36690-36711) is what the test drives.
function lifetimeStatement() {
  const anchor = 'const qpDraftLifetime = ';
  const start = index.indexOf(anchor);
  assert.ok(start >= 0, 'qpDraftLifetime declaration is missing from public/index.html');
  let depth = 0;
  for (let cursor = start; cursor < index.length; cursor += 1) {
    const ch = index[cursor];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (ch === ';' && depth === 0) return index.slice(start, cursor + 1);
  }
  throw new Error('unterminated qpDraftLifetime declaration');
}

// The real read + destructuring of js/queue-draft-recovery.js — `const qpDraftRecoveryApi =
// window.CTMQueueDraftRecovery || {};` … `} = qpDraftRecoveryApi;` — verbatim, so the aliases the page
// actually calls are what the sliced functions resolve. Absent in an older public/index.html (the
// "fails on old code" run), where the aliases stay undeclared and the cases that need them fail on
// their own terms.
function recoveryAliasStatement() {
  const anchor = '} = qpDraftRecoveryApi;';
  const end = index.indexOf(anchor);
  if (end < 0) return '/* this public/index.html has no window.CTMQueueDraftRecovery destructuring */';
  const start = index.lastIndexOf('const qpDraftRecoveryApi = window.CTMQueueDraftRecovery', end);
  assert.ok(start >= 0, 'the CTMQueueDraftRecovery destructuring must start with the module read');
  return index.slice(start, end + anchor.length);
}

function createQueueOwnerFixture() {
  const values = new Map();
  const storage = {
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
  const auth = { authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId: 'qp-draft-banner-owner', ownerGeneration: 1 };
  const rawFetch = async url => url === '/api/auth/identity'
    ? { ok: true, status: 200, json: async () => ({ ok: true, auth,
      manifest: { ok: true, instanceId: 'qp-draft-banner-instance', identity: { instanceId: 'qp-draft-banner-instance' } } }) }
    : { ok: true, status: 200, json: async () => ({ ok: true, instanceId: 'qp-draft-banner-instance', identity: { instanceId: 'qp-draft-banner-instance' } }) };
  const window = { location: { origin: 'https://qp-draft-banner.example' }, crypto: webcrypto,
    localStorage: storage, console, clearTimeout };
  const desktopAccess = {
    prepareDesktopAccess: async () => ({ mode: 'owner' }), getRawFetch: () => rawFetch,
    isMutationBlocked: () => false,
  };
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window, desktopAccess, scopeApi: PrivateStateScope,
  });
  window.CTMRootPrivateAccess = runtime.createAccessFacade();
  // public/js/root-queue-builder-lifetime.js sets this on the page's window; the extracted
  // `const qpDraftLifetime = window.CTMRootQueueBuilderLifetime.create...` statement needs it.
  window.CTMRootQueueBuilderLifetime = RootQueueBuilderLifetime;
  // Same for the draft-recovery module: the page's `} = window.CTMQueueDraftRecovery;` destructuring needs it.
  // The fixture serves the module as-is; createHarness re-installs it bound to its own fake clock.
  window.CTMQueueDraftRecovery = QueueDraftRecovery;  return { runtime, window, sessions: new Map(), auth, async prepare() {
    const lease = await runtime.prepare();
    assert.ok(lease, 'fixture prepares a genuine private owner lease');
    assert.equal(runtime.createAccessFacade().isCurrent(lease), true);
    return lease;
  } };
}

function createFakeTimers() {
  const timers = [];
  let now = 0;
  return {
    timers,
    now: () => now,
    setTimeout(callback, delay) {
      const timer = { callback, delay: Number(delay || 0), at: now + Number(delay || 0), cleared: false, fired: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) { if (timer) timer.cleared = true; },
    armed() { return timers.filter(timer => !timer.cleared && !timer.fired); },
    // Microtask settle: no real sleeps (AGENTS.md §Test hygiene H-rules).
    async settle(rounds = 20) { for (let i = 0; i < rounds; i += 1) await Promise.resolve(); },
    fireArmed() {
      const launched = this.armed();
      for (const timer of launched) {
        timer.fired = true;
        now = Math.max(now, timer.at);
        timer.callback();
      }
      return launched.length;
    },
  };
}

// Drive `promise` to completion, alternating a microtask settle (which lets the code under test
// arm its next backoff timer) with firing whatever timers are armed. Bounded, so a genuinely
// stuck promise fails the test instead of hanging the file.
async function runToCompletion(harness, promise, rounds = 400) {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let round = 0; round < rounds && !settled; round += 1) {
    await harness.timers.settle(8);
    // Once the driven promise has settled, do not fire a timer it armed on its way out (the
    // recovery a failed load schedules is the caller's to drive, not this helper's).
    if (!settled) harness.timers.fireArmed();
  }
  return promise;
}

async function createHarness(t, { storedItems, initialGetStatus = () => 200, putStatus: initialPutStatus = 204, syncResult = true, realQueueSync = false, initialQueueStatus = () => 204, moduleMissing = false } = {}) {
  const owners = createQueueOwnerFixture();
  owners.sessions.set(SESSION, { id: SESSION });
  const lease = await owners.prepare();
  const timers = createFakeTimers();
  const indicators = new Map();
  const indicatorHistory = [];
  const draftGets = [];
  const savePuts = [];
  const queueGets = [];
  let getCount = 0;
  let getStatus = initialGetStatus;
  let putStatus = initialPutStatus;
  let queueStatus = initialQueueStatus;
  let panelVisible = true;

  const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json' },
  });

  const context = vm.createContext({
    // The Queue Builder draft-recovery globals, declared once in the shared helper; the harness
    // keys below and the sliced functions win over the helper's defaults.
    ...createQpDraftRecoveryGlobals(),
    state: { token: 'token', sessions: owners.sessions },
    qpCurrentSession: SESSION, qpDraftLoadSeq: 1, qpDraftLoading: false,
    qpItems: [], qpMode: 'manual', qpEditingIdx: -1, qpEditDraft: null,
    qpDraftLoadError: '', qpDraftFailureEpisodeActive: false,
    qpDraftLastSavedSignatures: new Map(), qpDraftSavePendingCounts: new Map(),
    qpDraftSaveChains: new Map(), qpDeferredDraftReloads: new Map(), qpDraftLoadState: new Map(),
    qpDraftRevalidateTimers: new Map(), qpDraftRevalidateLastRun: new Map(),
    qpAgentDraftSaveTimers: new Map(),
    // The two module-level maps come from the helper —
    // `context.qpUnloadedSaveSnapshots` / `context.qpDraftRecovery` are the page's.
    // The queue-state read: stubbed unless a case asks for the real sync (the queue-state cases below).
    applyQueueStateSnapshot: () => false, syncQpItemsFromQueueState: () => false,
    renderQueueBar() {}, resetQpAcceptedItemsToPending: () => 0,
    _qpManualSendInFlight: null, _qpInFlightNoticeOwner: null, _qpInFlightNoticeUntil: 0,
    qpSerializeQueueItemsForDraft: items => JSON.parse(JSON.stringify(items)),
    qpEnsureItemsMetadata: items => items,
    qpCloneDraftItems: items => JSON.parse(JSON.stringify(items || [])),
    qpQueuePanelVisible: () => panelVisible,
    qpDisposeQueueItems() {}, qpClearEditDraft() {}, qpSetRefreshHint() {},
    renderQpItems() {}, updateQpModeBtn() {}, clearToastByKey() {}, toast() {},
    refreshQpPromptItems: async () => {}, syncQpDraftWithServerQueue: async () => syncResult,
    qpReconcilePersistedSubmissionItems: async () => {},
    qpNormalizeUnresolvedAfterReload: () => false,
    // The hint is now the caller's 4th argument; record it so the copy cases can assert on it.
    qpDraftFailureDetail: (label, detail, count, recoveryHint) => {
      indicators.set('queue-draft', { label, detail, count, recoveryHint });
      indicatorHistory.push({ label, detail, recoveryHint });
    },
    setDegradedIndicator: (key, payload) => { indicators.set(key, payload); indicatorHistory.push(payload); },
    clearDegradedIndicator: key => { indicators.delete(key); },
    window: owners.window,
    document: { getElementById: () => null },
    console: { warn() {} }, Date, JSON, Promise, Map, Set, Math, Number, Array,
    encodeURIComponent, AbortController, AbortSignal,
    setTimeout: (callback, delay) => timers.setTimeout(callback, delay),
    clearTimeout: timer => timers.clearTimeout(timer),
    fetch: async (url, options = {}) => {
      const method = String(options.method || 'GET').toUpperCase();
      if (method === 'GET' && String(url).startsWith('/api/queues/')) {
        queueGets.push(String(url));
        const status = queueStatus();
        if (status === 204) return new Response(null, { status: 204 });
        if (status !== 200) return new Response('unavailable', { status });
        return jsonResponse({ sessionId: SESSION, items: [], acceptedItems: [], mode: 'manual' });
      }
      if (method === 'GET' && String(url).startsWith('/api/queue-draft/')) {
        getCount += 1;
        draftGets.push(String(url));
        const status = getStatus(getCount);
        if (status !== 200) return new Response('unavailable', { status });
        return jsonResponse({ items: storedItems, mode: 'manual' });
      }
      if (method === 'PUT' && String(url).startsWith('/api/queue-draft/')) {
        savePuts.push(JSON.parse(String(options.body || '{}')));
        return new Response(null, { status: putStatus });
      }
      return new Response('{}', { status: 200 });
    },
  });
  const clientErrorReports = [];
  context.window.ClientErrors = { report: (...args) => { clientErrorReports.push(args); } };
  context.window.fetch = (...args) => context.fetch(...args);
  // The page's recovery timer now rides js/queue-draft-recovery.js's schedule/cancel, so
  // install the module bound to THIS harness's fake clock — the ladder is still driven by
  // timers.settle()/fireArmed(), never a real sleep. (The page's `} = window.CTMQueueDraftRecovery;`
  // destructuring runs below, after this point.) `moduleMissing` reproduces a page whose script never
  // loaded (the deploy-skew case): the fixture's window.CTMQueueDraftRecovery is removed first.
  context.window.CTMQueueDraftRecovery = moduleMissing ? undefined : Object.assign({}, QueueDraftRecovery, {
    schedule: (fn, ms) => timers.setTimeout(fn, ms),
    cancel: handle => timers.clearTimeout(handle),
  });
  t.after(() => owners.runtime.invalidate());

  vm.runInContext([
    'qpDraftStateFor', 'qpDraftCanSave', 'qpCloneDraftItems', 'qpRetryAfterMs',
    'qpFetchDraftWithRetry', 'isQpDraftLoadCurrent', '_handleQpDraftLoadFailure',
    'qpDraftSavePending', 'qpDraftReloadBlocked', 'qpScheduleDraftRevalidate',
    'qpRevalidateStaleDraft', 'loadQpDraftForSession', 'qpPutQueueDraft', 'saveQpDraft',
    // The recovery scheduler, the deferred-reload flusher and the write retry. The pure helpers (qpDraftRecoveryDelayMs,
    // qpMergeUnloadedSnapshot, qpLocalChangesSince) are not functions in index.html any more — they
    // moved into js/queue-draft-recovery.js, and the page's own destructuring below binds them.
    'qpDraftRecoveryRow', 'qpDraftRecoveryHint', 'qpCancelDraftRecovery',
    'qpScheduleDraftRecovery', 'qpRunDraftRecovery',
    'qpScheduleDraftSaveRetry', 'qpReportQueueStateFailure', 'qpProcessDeferredDraftReload',
    // The real queue-state sync replaces the stub only when a case asks for it, so the failure
    // path (and the row marking that keeps the ladder) is the page's own code.
    ...(realQueueSync ? ['syncQpDraftWithServerQueue'] : []),
  ].map(sliceFunctionIfPresent).join('\n'), context);
  vm.runInContext(`${lifetimeStatement()}\n${recoveryAliasStatement()}\nthis.qpDraftLifetime = qpDraftLifetime;`, context);
  assert.ok(context.qpDraftLifetime, 'the real qpDraftLifetime statement is installed');

  return { owners, lease, context, timers, indicators, indicatorHistory, draftGets, queueGets, savePuts,
    clientErrorReports,
    getCount: () => getCount,
    setPanelVisible: value => { panelVisible = !!value; },
    setGetStatus: value => { getStatus = value; },
    setPutStatus: value => { putStatus = value; },
    setQueueStatus: value => { queueStatus = value; } };
}

const STORED_ITEMS = [
  { id: 'stored-1', text: 'first sent item', status: 'sent', statusUpdatedAt: 1, images: [] },
  { id: 'stored-2', text: 'second sent item', status: 'sent', statusUpdatedAt: 2, images: [] },
  { id: 'stored-3', text: 'third sent item', status: 'sent', statusUpdatedAt: 3, images: [] },
];

const NEW_ITEM = { id: 'added-after', text: 'added after the reconnect', status: 'pending', statusUpdatedAt: 9, images: [] };

// Load the stored draft, then reproduce the trigger.
//
// trigger 'lease-rotated' (default): the private-access lease rotates (the desktop owner-auth
// reconnect path's invalidate({recover:true})), which the lease disposer turns into a retirement.
// trigger 'session-replaced': `state.sessions` entry for the id is replaced by a fresh object --
// the plain restart + reconnect path: ws.onopen sends `{type:'list'}` (index.html:4474) and the
// list pass runs onSessionsList (index.html:24245 -> :24341 _ensureMemdaSessionClientShape ->
// :24120 state.sessions.set(id, newObject)). Retirement is lazy: the next lifetime
// verify/current call (saveQpDraft's `qpDraftLifetime.verify(owner)`, index.html:38782) sees
// `sessions.get(id) !== context.session` and retires the owner.
async function runStrandedScenario(t, options = {}) {
  const harness = await createHarness(t, Object.assign({ storedItems: STORED_ITEMS }, options));
  const { context } = harness;

  await runToCompletion(harness, vm.runInContext(`loadQpDraftForSession(${JSON.stringify(SESSION)})`, context));
  const loaded = context.qpDraftLoadState.get(SESSION);
  assert.equal(loaded.generation, 1, 'the stored draft loads as generation 1');
  assert.equal(context.qpItems.length, STORED_ITEMS.length, 'all stored items are on the panel');

  if (options.trigger === 'session-replaced') {
    const before = harness.owners.sessions.get(SESSION);
    harness.owners.sessions.set(SESSION, { id: SESSION });
    assert.notEqual(harness.owners.sessions.get(SESSION), before,
      'the session object for the id was replaced');
  } else {
    // Trigger: lease rotation (index.html:36356 -> root-private-state-runtime.js:289 retireCurrent()).
    harness.owners.runtime.invalidate();
    const rotated = await harness.owners.runtime.prepare();
    assert.ok(rotated, 'the recovery mints a replacement lease');
    assert.equal(harness.owners.runtime.createAccessFacade().isCurrent(harness.lease), false,
      'the retired lease is no longer current');
  }

  // The ws-reconnect reload path (index.html:4518) and its 2 s revalidate timer.
  await runToCompletion(harness, runReconnect(harness));

  // The owner adds one item and saves.
  vm.runInContext(`qpItems.push(${JSON.stringify(NEW_ITEM)})`, context);
  await runToCompletion(harness, vm.runInContext('saveQpDraft()', context));
  return harness;
}

// `qpRevalidateStaleDraft` only ARMS its 2 s revalidate timer; the reload itself runs inside that
// timer, unawaited. So settling the reconnect means firing timers and yielding microtasks until
// the whole chain has been quiet for several rounds.
async function runReconnect(harness) {
  await vm.runInContext("qpRevalidateStaleDraft('ws-reconnect')", harness.context);
  let quiet = 0;
  for (let round = 0; round < 400 && quiet < 6; round += 1) {
    await harness.timers.settle(10);
    if (harness.timers.fireArmed() === 0) quiet += 1; else quiet = 0;
  }
}

test('A: a ws-reconnect after the owner retires reloads the queue draft instead of stranding it', async t => {
  const harness = await runStrandedScenario(t);
  const generation = harness.context.qpDraftLoadState.get(SESSION)?.generation || 0;
  t.diagnostic(`A observed: queue-draft GETs=${harness.getCount()} generation=${generation} items=${harness.context.qpItems.length}`);
  assert.equal(harness.getCount(), 2,
    'the reconnect must re-GET the queue draft, not just re-mint an idle load state');
  assert.ok(generation > 0, 'the panel must end with a successful load (generation > 0)');
});

test('B: the stuck "Draft not saved" indicator is not left set after the reconnect', async t => {
  const harness = await runStrandedScenario(t);
  const remaining = harness.indicators.get('queue-draft') || null;
  t.diagnostic(`B observed: indicator=${JSON.stringify(remaining)} history=${JSON.stringify(harness.indicatorHistory)}`);
  assert.notEqual(remaining?.label, 'Draft not saved',
    'no "Draft not saved" degraded indicator may remain after the reconnect');
});

test('C: the save after the reconnect keeps the stored items alongside the new one', async t => {
  const harness = await runStrandedScenario(t);
  const lastPut = harness.savePuts.at(-1) || null;
  t.diagnostic(`C observed: PUTs=${harness.savePuts.length} body=${JSON.stringify(lastPut)}`);
  assert.ok(lastPut, 'the save after the reconnect must reach the server');
  const texts = (lastPut.items || []).map(item => item.text);
  for (const stored of STORED_ITEMS) assert.ok(texts.includes(stored.text), `the PUT must keep ${stored.id}`);
  assert.ok(texts.includes(NEW_ITEM.text), 'the PUT must include the newly added item');
});

// D/E/F: the same stranded shape, reached through the trigger that actually fires on a plain
// server restart + browser reconnect -- the sessions-list pass replacing the session object.
test('D: replacing the session object on reconnect reloads the queue draft instead of stranding it', async t => {
  const harness = await runStrandedScenario(t, { trigger: 'session-replaced' });
  const generation = harness.context.qpDraftLoadState.get(SESSION)?.generation || 0;
  t.diagnostic(`D observed: queue-draft GETs=${harness.getCount()} generation=${generation} items=${harness.context.qpItems.length}`);
  assert.equal(harness.getCount(), 2,
    'the reconnect must re-GET the queue draft, not just re-mint an idle load state');
  assert.ok(generation > 0, 'the panel must end with a successful load (generation > 0)');
});

test('E: replacing the session object on reconnect does not leave "Draft not saved" set', async t => {
  const harness = await runStrandedScenario(t, { trigger: 'session-replaced' });
  const remaining = harness.indicators.get('queue-draft') || null;
  t.diagnostic(`E observed: indicator=${JSON.stringify(remaining)}`);
  assert.notEqual(remaining?.label, 'Draft not saved',
    'no "Draft not saved" degraded indicator may remain after the reconnect');
});

test('F: replacing the session object on reconnect keeps the stored items in the next save', async t => {
  const harness = await runStrandedScenario(t, { trigger: 'session-replaced' });
  const lastPut = harness.savePuts.at(-1) || null;
  t.diagnostic(`F observed: PUTs=${harness.savePuts.length} body=${JSON.stringify(lastPut)}`);
  assert.ok(lastPut, 'the save after the reconnect must reach the server');
  const texts = (lastPut.items || []).map(item => item.text);
  for (const stored of STORED_ITEMS) assert.ok(texts.includes(stored.text), `the PUT must keep ${stored.id}`);
  assert.ok(texts.includes(NEW_ITEM.text), 'the PUT must include the newly added item');
});

// G/H (owner scope): the snapshot a RETIRING owner keeps may only be re-applied to that same
// private owner. The scope's stable signature is its continuity hash over (origin + instance +
// principal): a same-owner reconnect keeps it, an owner switch changes it. QpUnloadedSaveSnapshots is
// keyed by session id, so without the owner gate the retired owner's local text is written under the
// NEW owner's token — a same-id collision the owner gate prevents.
const LOCAL_UNSAVED_ITEM = { id: 'a-local-unsaved', text: 'A local item never saved', status: 'pending', statusUpdatedAt: 7, images: [] };
const CURRENT_ITEM = { id: 'current-owner-item', text: 'current owner item', status: 'pending', statusUpdatedAt: 8, images: [] };

// Load the draft as owner A, add one local (never-saved) item, then change the private scope. The
// retirement stashes A's local work; the reload and the save that follow belong to the NEW owner.
async function runOwnerScopeChange(t, { switchOwner = true } = {}) {
  const harness = await createHarness(t, { storedItems: [] });
  const { context, owners } = harness;
  await runToCompletion(harness, vm.runInContext(`loadQpDraftForSession(${JSON.stringify(SESSION)})`, context));
  assert.equal(context.qpDraftLoadState.get(SESSION).generation, 1, 'owner A loads the empty draft');
  vm.runInContext(`qpItems.push(${JSON.stringify(LOCAL_UNSAVED_ITEM)})`, context);
  assert.equal(harness.savePuts.length, 0, 'owner A never saved its local item');
  if (switchOwner) {
    owners.auth.ownerSessionId = 'qp-draft-banner-owner-b';
    owners.auth.ownerGeneration = 2;
  }
  owners.runtime.invalidate();
  assert.ok(await owners.runtime.prepare(), 'the changed scope mints a lease for the next owner');
  context.state.token = switchOwner ? 'token-B' : 'token';
  await runToCompletion(harness, runReconnect(harness));
  vm.runInContext(`qpItems.push(${JSON.stringify(CURRENT_ITEM)})`, context);
  await runToCompletion(harness, vm.runInContext('saveQpDraft()', context));
  return harness;
}

test('G: after a real owner switch no save carries the retired owner\'s stashed draft', async t => {
  const harness = await runOwnerScopeChange(t, { switchOwner: true });
  assert.ok(harness.savePuts.length >= 1, 'the new owner saves its own draft');
  for (const put of harness.savePuts) {
    assert.equal((put.items || []).some(item => item.id === LOCAL_UNSAVED_ITEM.id), false,
      'a retired owner\'s kept item must never be written under the new owner\'s identity');
  }
  assert.ok(harness.savePuts.some(put => (put.items || []).some(item => item.id === CURRENT_ITEM.id)),
    'the new owner\'s own item must still be saved');
});

test('H: a same-owner reconnect still re-applies the stashed draft (recovery is retained)', async t => {
  const harness = await runOwnerScopeChange(t, { switchOwner: false });
  assert.ok(harness.savePuts.length >= 1, 'the reconnect ends in a save');
  assert.ok(harness.savePuts.some(put => (put.items || []).some(item => item.id === LOCAL_UNSAVED_ITEM.id)),
    'the same owner\'s kept local item is re-applied after the reconnect');
});

// The store's four operations are keyed by (verified owner scope + session), so
// a same-session-id sequence across two owners neither overwrites nor consumes the other's retained
// work, and an unverifiable owner performs no operation at all.
test('the store keeps A\'s and B\'s work apart across stash and consume', async () => {
  const store = QueueDraftRecovery.createUnloadedSnapshotStore();
  const scopeA = 'a'.repeat(64);
  const scopeB = 'b'.repeat(64);

  assert.equal(store.set(scopeA, SESSION, { items: [LOCAL_UNSAVED_ITEM], mode: 'manual', savedAt: 1 }), true, 'A stashes');
  assert.equal(store.set(scopeB, SESSION, { items: [CURRENT_ITEM], mode: 'manual', savedAt: 2 }), true,
    'B stashes for the SAME session id');
  assert.equal(store.size(), 2, 'B\'s stash must not overwrite A\'s — the same-id loss this guards');
  assert.deepEqual(store.get(scopeA, SESSION).items, [LOCAL_UNSAVED_ITEM]);
  assert.deepEqual(store.get(scopeB, SESSION).items, [CURRENT_ITEM]);
  assert.equal(store.get(scopeA, SESSION).ownerSignature, scopeA, 'the record carries its own proof of ownership');

  // B consumes its own (its load merged and saved it); A's retained work must survive that delete...
  assert.equal(store.delete(scopeB, SESSION), true);
  assert.equal(store.has(scopeB, SESSION), false);
  assert.equal(store.has(scopeA, SESSION), true, 'B consuming its save must never erase A\'s kept work');
  assert.deepEqual(store.get(scopeA, SESSION).items, [LOCAL_UNSAVED_ITEM], 'A\'s own text is intact');
  // ...and then A consumes its own.
  assert.equal(store.delete(scopeA, SESSION), true);
  assert.equal(store.size(), 0);

  // No operation on unknown ownership: no write, no read, no delete, no phantom state.
  for (const unknown of [null, undefined, '', 0]) {
    assert.equal(store.set(unknown, SESSION, { items: [LOCAL_UNSAVED_ITEM] }), false, `set refuses ${JSON.stringify(unknown)}`);
    assert.equal(store.get(unknown, SESSION), null);
    assert.equal(store.has(unknown, SESSION), false);
    assert.equal(store.delete(unknown, SESSION), false);
  }
  assert.equal(store.set(scopeA, '', { items: [] }), false, 'a missing session id is refused too');
  assert.equal(store.size(), 0, 'an unverifiable owner wrote nothing');
});

// The continuity scope really is the owner's identity — two principals differ, and a lease
// rotation for the SAME principal is stable (which is exactly what keeps same-owner recovery working).
test('the continuity scope separates two principals and survives a lease rotation', async () => {
  const owners = createQueueOwnerFixture();
  owners.sessions.set(SESSION, { id: SESSION });
  const access = owners.window.CTMRootPrivateAccess;
  const firstLease = await owners.prepare();
  const firstScope = access.continuityKey(firstLease);
  assert.match(firstScope, /^[0-9a-f]{64}$/, 'the scope is the scope module\'s continuity hash');
  owners.runtime.invalidate();
  const secondLease = await owners.prepare();
  assert.notEqual(secondLease, firstLease, 'a reconnect mints a new lease');
  assert.equal(access.continuityKey(secondLease), firstScope, 'the same principal keeps its scope across the rotation');
  owners.runtime.invalidate();
  owners.auth.ownerSessionId = 'qp-draft-banner-owner-b';
  owners.auth.ownerGeneration = 2;
  const switchedLease = await owners.prepare();
  assert.notEqual(access.continuityKey(switchedLease), firstScope, 'a different principal must not share the retired owner\'s scope');
  owners.runtime.invalidate();
});

// The status reads are owner-scoped too — another owner's stashed snapshot must not change this
// owner's copy (that would expose another owner's unsaved status).
test('a snapshot kept for another owner never changes this owner\'s load-failure copy', async t => {
  const harness = await createHarness(t, { storedItems: [] });
  const { context, owners } = harness;
  const scopeA = owners.window.CTMRootPrivateAccess.continuityKey(harness.lease);
  await runToCompletion(harness, vm.runInContext(`loadQpDraftForSession(${JSON.stringify(SESSION)})`, context));
  assert.equal(context.qpUnloadedSaveSnapshots.set(scopeA, SESSION, { items: [LOCAL_UNSAVED_ITEM], mode: 'manual', savedAt: 1 }), true,
    'owner A has retained, unsaved work for this session');

  // The private scope changes to owner B, whose own draft is clean, and B's load fails.
  owners.auth.ownerSessionId = 'qp-draft-banner-owner-b';
  owners.auth.ownerGeneration = 2;
  owners.runtime.invalidate();
  assert.ok(await owners.runtime.prepare(), 'owner B mints its lease');
  harness.setGetStatus(() => 500);
  await runToCompletion(harness, vm.runInContext(`loadQpDraftForSession(${JSON.stringify(SESSION)})`, context));

  const copy = harness.indicators.get('queue-draft');
  assert.equal(copy?.label, 'Queue draft unavailable',
    'B must not be told its draft is "not saved yet" because A has unsaved work');
  assert.ok(!/not saved/i.test(String(copy?.recoveryHint || '')), 'and B is promised no "not saved" retry either');
  assert.equal(context.qpUnloadedSaveSnapshots.has(scopeA, SESSION), true, 'A\'s retained work is untouched');
});

test('a first GET that fails with 503 and then succeeds leaves the panel loaded, not stranded', async t => {
  const harness = await createHarness(t, {
    storedItems: STORED_ITEMS,
    initialGetStatus: attempt => (attempt === 1 ? 503 : 200),
  });
  const { context } = harness;
  const loading = vm.runInContext(`loadQpDraftForSession(${JSON.stringify(SESSION)})`, context);
  await runToCompletion(harness, loading);
  const generation = context.qpDraftLoadState.get(SESSION)?.generation || 0;
  t.diagnostic(`observed: queue-draft GETs=${harness.getCount()} generation=${generation} indicator=${JSON.stringify(harness.indicators.get('queue-draft') || null)}`);
  assert.ok(harness.getCount() >= 2, 'the 503 must be retried without a change or reconnect event');
  assert.ok(generation > 0, 'the panel must end loaded after the one-off 503');
  assert.equal(harness.indicators.has('queue-draft'), false, 'the degraded indicator must be cleared');
});

// ---------------------------------------------------------------------------------------------
// Recovery acceptance: the recovery ladder, the merge rule and the
// truthful failure copy.
// ---------------------------------------------------------------------------------------------

function plain(value) { return JSON.parse(JSON.stringify(value)); }

// Settle microtasks and fire whatever timers are armed until `predicate()` holds (or the round
// budget runs out). The load chain has many awaits, so the settle window is deliberately wide. The
// argument is a count of microtask turns against the harness's injected clock, never milliseconds.
async function driveUntil(harness, predicate, rounds = 60) {
  for (let round = 0; round < rounds; round += 1) {
    await harness.timers.settle(25); /* fake-clock: microtask turns, not a real delay */
    if (predicate()) return true;
    harness.timers.fireArmed();
  }
  await harness.timers.settle(25); /* fake-clock: final microtask drain before the verdict */
  return predicate();
}

// The ladder is min(1000*2^n, 30000) ms, held while the panel is visible, and released by a panel close or
// a session change. Driven with the session absent from `state.sessions`, so capture() returns null
// and every rung rides the window-timer ladder (the "no owner yet" path).
test('the capture-null recovery retries 1/2/4… s capped at 30 s and stops on close or switch', async t => {
  const harness = await createHarness(t, { storedItems: STORED_ITEMS });
  const { context, timers } = harness;
  assert.equal(context.state.sessions.delete(SESSION), true, 'the session is gone from state.sessions');

  await vm.runInContext(`qpScheduleDraftRecovery(${JSON.stringify(SESSION)}, 'test')`, context);
  const delays = [];
  for (let round = 0; round < 8; round += 1) {
    const armed = timers.armed();
    assert.equal(armed.length, 1, `round ${round}: exactly one recovery timer is armed`);
    delays.push(armed[0].delay);
    timers.fireArmed();
    await timers.settle(8);
  }
  t.diagnostic(`ladder: ${delays.join(', ')} ms`);
  assert.deepEqual(delays.slice(0, 6), [1000, 2000, 4000, 8000, 16000, 30000],
    'the ladder is min(1000*2^n, 30000) ms with no attempt cap while the panel is visible');
  assert.ok(delays.every(delay => delay <= 30000), 'no rung may exceed the 30 s cap');
  assert.equal(harness.getCount(), 0, 'a recovery that cannot capture an owner must not issue a GET');

  // Panel close: the next rung is not re-armed — the row is cancelled.
  harness.setPanelVisible(false);
  timers.fireArmed();
  await timers.settle(8);
  assert.equal(context.qpDraftRecovery.has(SESSION), false, 'a panel close cancels the recovery row');
  assert.equal(timers.armed().length, 0, 'a panel close arms no further retry');

  // Session change: re-open the panel and let the panel's session move elsewhere.
  harness.setPanelVisible(true);
  await vm.runInContext(`qpScheduleDraftRecovery(${JSON.stringify(SESSION)}, 'test')`, context);
  assert.equal(timers.armed().length, 1, 'the row is armed again once the panel is visible');
  context.qpCurrentSession = 'another-session';
  timers.fireArmed();
  await timers.settle(8);
  assert.equal(context.qpDraftRecovery.has(SESSION), false, 'a session change cancels the recovery row');
  assert.equal(timers.armed().length, 0, 'a session change arms no further retry');
});

// A load that burns its inline retries schedules recovery and the NEXT success
// clears the indicator. With no snapshot waiting, the copy must never claim "not saved".
test('a failed load schedules recovery, the next success clears it, and nothing says "not saved"', async t => {
  // 4 GET attempts fail (1 + 3 inline retries), then the recovery reload succeeds.
  const harness = await createHarness(t, {
    storedItems: STORED_ITEMS,
    initialGetStatus: attempt => (attempt <= 4 ? 503 : 200),
  });
  const { context, timers } = harness;

  const firstLoad = vm.runInContext(`loadQpDraftForSession(${JSON.stringify(SESSION)})`, context);
  await runToCompletion(harness, firstLoad);
  const firstGets = harness.getCount();
  t.diagnostic(`first load: GETs=${firstGets} indicator=${JSON.stringify(harness.indicators.get('queue-draft') || null)}`);
  assert.ok(firstGets >= 4, 'the inline retries are spent before the load is declared failed');
  assert.equal(context.qpDraftLoadState.get(SESSION)?.generation || 0, 0, 'the failed load leaves generation 0');
  const failed = harness.indicators.get('queue-draft');
  assert.equal(failed?.label, 'Queue draft unavailable', 'a load failure with no snapshot says "unavailable"');
  assert.ok(!/not saved/i.test(String(failed?.label || '')), 'no "not saved" copy without an unsaved snapshot');
  assert.match(String(failed?.recoveryHint || ''), /^Retrying in \d+ s\. Nothing here is unsaved\.$/,
    'the hint names the delay and says nothing is unsaved');
  assert.equal(context.qpUnloadedSaveSnapshots.size(), 0, 'no snapshot is kept for a plain load failure');
  assert.equal(context.qpDraftRecovery.has(SESSION), true, 'the failure scheduled a recovery');

  // The recovery rung runs the reload through the revalidate timer; the second load succeeds.
  const recovered = await driveUntil(harness, () => (context.qpDraftLoadState.get(SESSION)?.generation || 0) > 0
    && context.qpDraftRecovery.has(SESSION) === false);
  assert.ok(recovered, 'the recovery reload must succeed and cancel its row');
  const generation = context.qpDraftLoadState.get(SESSION)?.generation || 0;
  t.diagnostic(`after recovery: GETs=${harness.getCount()} generation=${generation} indicator=${JSON.stringify(harness.indicators.get('queue-draft') || null)}`);
  assert.ok(harness.getCount() > firstGets, 'the recovery must re-GET the draft');
  assert.ok(generation > 0, 'the next successful load ends the episode (generation > 0)');
  assert.equal(harness.indicators.has('queue-draft'), false, 'the success clears the degraded indicator');
  assert.equal(context.qpDraftRecovery.has(SESSION), false, 'the success cancels the recovery row');
});

// A blocked panel (an edit is open) defers the reload instead of firing it, and the
// deferred reload runs through the existing qpProcessDeferredDraftReload path once it unblocks.
test('recovery defers while the draft reload is blocked and runs after unblock', async t => {
  const harness = await createHarness(t, { storedItems: STORED_ITEMS });
  const { context, timers } = harness;

  // Blocked: an item is being edited (qpDraftReloadBlocked -> qpEditingIdx >= 0).
  context.qpEditingIdx = 0;
  await vm.runInContext(`qpScheduleDraftRecovery(${JSON.stringify(SESSION)}, 'test')`, context);
  await driveUntil(harness, () => context.qpDeferredDraftReloads.size === 1, 20);
  t.diagnostic(`blocked: GETs=${harness.getCount()} deferred=${context.qpDeferredDraftReloads.size}`);
  assert.equal(harness.getCount(), 0, 'no reload may fire while the draft reload is blocked');
  assert.equal(context.qpDeferredDraftReloads.size, 1, 'the reload is deferred, not dropped');

  // Unblock and flush: the deferred reload now runs (2 s revalidate timer -> load).
  context.qpEditingIdx = -1;
  await vm.runInContext('qpProcessDeferredDraftReload()', context);
  const reloaded = await driveUntil(harness, () => harness.getCount() >= 1
    && (context.qpDraftLoadState.get(SESSION)?.generation || 0) > 0);
  assert.ok(reloaded, 'the deferred reload must run after the unblock');
  t.diagnostic(`unblocked: GETs=${harness.getCount()} generation=${context.qpDraftLoadState.get(SESSION)?.generation || 0}`);
  assert.equal(context.qpDeferredDraftReloads.size, 0, 'the deferred entry is consumed');
});

// The client merge rule — snapshot items the server does not have are appended in
// snapshot order, and for a shared id the newer statusUpdatedAt wins.
test('the unloaded snapshot merges by id, newer statusUpdatedAt winning', async t => {
  const harness = await createHarness(t, { storedItems: STORED_ITEMS });
  const { context } = harness;

  const serverItems = [
    { id: 'a', text: 'shared pending', status: 'pending', statusUpdatedAt: 10, images: [] },
    { id: 'b', text: 'server only', status: 'sent', statusUpdatedAt: 20, images: [] },
  ];
  const snapshot = { items: [
    { id: 'a', text: 'shared sent', status: 'sent', statusUpdatedAt: 30, images: [] },
    { id: 'c', text: 'snapshot only 1', status: 'pending', statusUpdatedAt: 40, images: [] },
    { id: 'd', text: 'snapshot only 2', status: 'pending', statusUpdatedAt: 50, images: [] },
  ], mode: 'manual', savedAt: 1 };

  const result = plain(vm.runInContext(
    `qpMergeUnloadedSnapshot(${JSON.stringify(serverItems)}, ${JSON.stringify(snapshot)})`, context));
  t.diagnostic(`merged: ${JSON.stringify(result.items.map(item => item.id))} changed=${result.changed}`);
  assert.equal(result.changed, true, 'a newer snapshot item must report a change');
  assert.deepEqual(result.items.map(item => item.id), ['a', 'b', 'c', 'd'],
    'server order first, then snapshot-only items in snapshot order');
  assert.equal(result.items[0].status, 'sent', 'the newer statusUpdatedAt wins for a shared id');
  assert.equal(result.items[0].statusUpdatedAt, 30, 'the newer record is the one kept');

  // Nothing to change: the server copy is newer for every shared id, so changed is false.
  const stale = { items: [{ id: 'a', text: 'older', status: 'pending', statusUpdatedAt: 5, images: [] }], mode: 'manual', savedAt: 1 };
  const noop = plain(vm.runInContext(
    `qpMergeUnloadedSnapshot(${JSON.stringify(serverItems)}, ${JSON.stringify(stale)})`, context));
  assert.equal(noop.changed, false, 'an older snapshot item changes nothing');
  assert.deepEqual(noop.items.map(item => item.id), ['a', 'b'], 'the server list is left alone');
});

// Source assertion — the stale fixed promise is gone from public/index.html and every
// qpDraftFailureDetail( call site passes the hint as its 4th argument.
function countTopLevelArguments(source, openParenIndex) {
  let depth = 0;
  let args = 0;
  let sawContent = false;
  for (let cursor = openParenIndex; cursor < source.length; cursor += 1) {
    const ch = source[cursor];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) return sawContent ? args + 1 : 0;
    } else if (ch === ',' && depth === 1) args += 1;
    else if (depth >= 1 && !/\s/.test(ch)) sawContent = true;
  }
  throw new Error('unterminated qpDraftFailureDetail call');
}

test('the fixed "next change or reconnect" promise is gone and every call passes a hint', async t => {
  assert.equal(index.includes('Retrying on the next change or reconnect.'), false,
    "the literal 'Retrying on the next change or reconnect.' must not appear in public/index.html");

  const masked = maskStringsAndComments(index);
  const callSites = [];
  const needle = 'qpDraftFailureDetail(';
  for (let at = masked.indexOf(needle); at >= 0; at = masked.indexOf(needle, at + needle.length)) {
    if (masked.slice(Math.max(0, at - 9), at) === 'function ') continue; // the declaration
    callSites.push(at);
  }
  t.diagnostic(`call sites: ${callSites.length}`);
  assert.ok(callSites.length >= 5, 'there are 5 failure-copy sites, so at least 5 hints must be passed');
  for (const at of callSites) {
    const line = masked.slice(0, at).split('\n').length;
    assert.equal(countTopLevelArguments(masked, at + needle.length - 1), 4,
      `qpDraftFailureDetail(...) at index.html:${line} must pass the recovery hint (4 arguments)`);
  }
});

// ---------------------------------------------------------------------------------------------
// Follow-up cases: the end of a recovery episode, a retiring owner's new item, truthful retry copy
// and the separate recovery module.
// ---------------------------------------------------------------------------------------------

// Record every qpScheduleDraftRecovery call as { reason, delayMs }, so a case can read the ladder
// rung a particular failure used even while its own timer cascade keeps running. Delegates to the
// real function, so nothing about the page's behaviour changes.
function recordRecoveryDelays(context) {
  vm.runInContext(`(function () {
    const original = qpScheduleDraftRecovery;
    const log = [];
    qpScheduleDraftRecovery = async function (sessionId, reason) {
      const result = await original(sessionId, reason);
      const row = qpDraftRecovery.get(sessionId);
      log.push({ reason, delayMs: row ? row.delayMs : null });
      return result;
    };
    globalThis._qpRecoveryLog = log;
  })();`, context);
  return {
    clear: () => { vm.runInContext('globalThis._qpRecoveryLog.length = 0;', context); },
    entries: () => plain(vm.runInContext('globalThis._qpRecoveryLog', context)),
  };
}

// A load success must end the recovery row even when the queue sync reports no change — the sync
// returns false for an unchanged idle queue (syncQpDraftWithServerQueue -> resetQpAcceptedItemsToPending())
// as well as for a failure, so it cannot be the signal that ends the episode. The queue-state cases narrow this: the row
// is deleted after the sync, but only when the sync did not fail (qpReportQueueStateFailure stamps the
// row it re-armed). A row left behind keeps its attempt count, so the NEXT episode starts high on the ladder.
test('a successful load cancels the recovery row even when the queue sync changed nothing', async t => {
  const harness = await createHarness(t, {
    storedItems: STORED_ITEMS,
    initialGetStatus: attempt => (attempt <= 4 ? 503 : 200),
    syncResult: false,
  });
  const { context } = harness;
  const log = recordRecoveryDelays(context);

  await runToCompletion(harness, vm.runInContext(`loadQpDraftForSession(${JSON.stringify(SESSION)})`, context));
  assert.equal(context.qpDraftRecovery.has(SESSION), true, 'the failed load scheduled a recovery');
  t.diagnostic(`first failure: ${JSON.stringify(log.entries())}`);

  const recovered = await driveUntil(harness, () => (context.qpDraftLoadState.get(SESSION)?.generation || 0) > 0
    && context.qpDraftRecovery.has(SESSION) === false);
  assert.ok(recovered, 'the load success must cancel the row even though the sync reported no change');
  assert.equal(context.qpDraftRecovery.has(SESSION), false, 'no row may survive a successful load');

  // A later failure must start at the bottom of the ladder again.
  log.clear();
  harness.setGetStatus(() => 503);
  await runToCompletion(harness, vm.runInContext(`loadQpDraftForSession(${JSON.stringify(SESSION)})`, context));
  const entries = log.entries();
  t.diagnostic(`later failure: ${JSON.stringify(entries)}`);
  assert.ok(entries.length >= 1, 'the later failure scheduled a recovery');
  assert.equal(entries[0].reason, 'load-failed', 'the later failure is the one that scheduled');
  assert.equal(entries[0].delayMs, 1000, 'the next episode starts at the ladder bottom (1 s), not high on it');
});

// The item the user just added must survive the retirement the save itself triggers. The
// page's own load/save path hands saveQpDraft the load owner; `qpDraftLifetime.background`'s verify
// sees the replaced session object and retires it, and onRetire — which owns the visible
// collection — is the last thing that can still see the added item. The harness's default fixed
// qpDraftLoadSeq made ownsVisibleCollection false, so this case drives the real-page shape
// (owner.seq === qpDraftLoadSeq with the load state's owner identity).
test('a retiring visible owner keeps the item the user had just added', async t => {
  const harness = await createHarness(t, { storedItems: STORED_ITEMS });
  const { context } = harness;

  await runToCompletion(harness, vm.runInContext(`loadQpDraftForSession(${JSON.stringify(SESSION)})`, context));
  assert.equal(context.qpItems.length, 3, 'the stored draft is on the panel');
  // The owner the page's load/save path holds: captured at the visible sequence, while the session
  // object is still the one the load state's identity belongs to.
  vm.runInContext('globalThis._qpLoadOwner = qpDraftLifetime.capture(qpCurrentSession, qpDraftLoadSeq);', context);
  assert.ok(context._qpLoadOwner, 'the load owner is captured at the visible sequence');
  assert.equal(context._qpLoadOwner.seq, context.qpDraftLoadSeq, 'owner.seq === qpDraftLoadSeq (the real page shape)');

  vm.runInContext(`qpItems.push(${JSON.stringify(NEW_ITEM)})`, context);
  assert.equal(context.qpItems.length, 4, 'the user added one item');
  // The sessions-list pass replaces the session object; the next verify retires the owner.
  harness.owners.sessions.set(SESSION, { id: SESSION });

  await runToCompletion(harness, vm.runInContext('saveQpDraft(_qpLoadOwner)', context));
  const snapshots = plain([...context.qpUnloadedSaveSnapshots.entries()]);
  t.diagnostic(`after the save: snapshots=${JSON.stringify(snapshots)} PUTs=${harness.savePuts.length}`);
  assert.equal(snapshots.length, 1, 'the retiring owner stashed its local work for the reload');
  assert.deepEqual(snapshots[0][1].items.map(item => item.text), [NEW_ITEM.text],
    'exactly the item the last good copy never had is kept');

  // Wait for the whole reload: the merged items on the panel AND the one save that writes them.
  const recovered = await driveUntil(harness, () => harness.savePuts.length >= 1
    && (context.qpDraftLoadState.get(SESSION)?.generation || 0) > 0 && context.qpItems.length === 4);
  assert.ok(recovered, 'the recovery reload merges the stashed item and repaints the panel');

  const lastPut = harness.savePuts.at(-1) || null;
  t.diagnostic(`final PUT: ${JSON.stringify(lastPut)}`);
  assert.ok(lastPut, 'the merged draft must be saved');

  assert.equal(lastPut.items.length, 4, 'the PUT holds the 3 stored items plus the one added locally');
  for (const stored of STORED_ITEMS) {
    assert.ok(lastPut.items.some(item => item.text === stored.text), `the PUT must keep ${stored.id}`);
  }
  assert.ok(lastPut.items.some(item => item.text === NEW_ITEM.text), 'the PUT must include the added item');
  assert.equal(context.qpItems.length, 4, 'the panel ends with 4 items');
  assert.equal(harness.indicators.has('queue-draft'), false, 'no degraded indicator remains');
});

// The hint may only promise a retry while one is really armed. The first failure arms
// putDraft's single retry on the ladder's first rung; the retry's own failure has nothing armed, so
// it must not promise another.
test('only the first failed save promises a retry; the retry failure promises the next edit', async t => {
  const harness = await createHarness(t, { storedItems: STORED_ITEMS, putStatus: 400 });
  const { context } = harness;

  await runToCompletion(harness, vm.runInContext(`loadQpDraftForSession(${JSON.stringify(SESSION)})`, context));
  vm.runInContext(`qpItems.push(${JSON.stringify(NEW_ITEM)})`, context);
  await runToCompletion(harness, vm.runInContext('saveQpDraft()', context));

  const first = harness.indicators.get('queue-draft') || null;
  t.diagnostic(`first save failure: ${JSON.stringify(first)}`);
  assert.equal(first?.label, 'Draft not saved', 'a failed PUT says "Draft not saved"');
  assert.equal(first?.recoveryHint,
    'Your items stay in this panel. Retrying in 1 s; check that CTM on this machine is running.',
    'the first failure promises the retry it armed');

  // Let the armed retry run and fail too: nothing is armed after it, so the copy must change.
  const failedTwice = await driveUntil(harness, () => harness.indicatorHistory
    .filter(entry => entry.label === 'Draft not saved').length >= 2, 40);
  assert.ok(failedTwice, 'the armed retry ran and failed');
  const copies = harness.indicatorHistory.filter(entry => entry.label === 'Draft not saved');
  t.diagnostic(`hint copies: ${JSON.stringify(copies.map(entry => entry.recoveryHint))}`);
  assert.equal(copies.length, 2, 'exactly two "Draft not saved" hints: the save and its retry');
  assert.equal(copies[1].recoveryHint,
    'Your items stay in this panel and save on your next edit. Check that CTM on this machine is running.',
    'with no retry armed, the copy stops promising one');
});

// The pure helpers live in their own classic script (js/queue-draft-recovery.js) so the boot
// snapshot stays inside its file-size freeze. Exercised directly here, and the page is asserted to
// load it next to the queue-builder lifetime module. The recovery window timer lives here too.
test('js/queue-draft-recovery.js exposes the pure ladder, merge and local-diff helpers', async t => {
  const api = QueueDraftRecovery;
  assert.deepEqual(Object.keys(api).sort(), ['cancel', 'createUnloadedSnapshotStore', 'delayMs', 'localChangesSince',
    'mergeUnloadedSnapshot', 'ownerScopeSignature', 'schedule', 'unloadedSnapshotKey'],
    'the module exposes the pure helpers, the owner-scope store and the timer wrapper');

  // The ladder: min(1000*2^n, 30000) ms.
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 20].map(attempt => api.delayMs(attempt)),
    [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000], 'the ladder doubles from 1 s and caps at 30 s');
  for (const bad of [-1, undefined, null, 'nonsense', NaN]) {
    assert.equal(api.delayMs(bad), 1000, `delayMs(${String(bad)}) is the first rung`);
  }

  // Server order first, then snapshot-only ids in snapshot order; the newer statusUpdatedAt wins.
  const server = [{ id: 'a', status: 'pending', statusUpdatedAt: 10 }, { id: 'b', status: 'sent', statusUpdatedAt: 20 }];
  const merged = api.mergeUnloadedSnapshot(server, { items: [
    { id: 'a', status: 'sent', statusUpdatedAt: 30 }, { id: 'c', status: 'pending', statusUpdatedAt: 40 }] });
  assert.deepEqual(merged.items.map(item => item.id), ['a', 'b', 'c'], 'server order, then snapshot-only items');
  assert.equal(merged.changed, true, 'a newer snapshot item reports a change');
  assert.deepEqual(api.mergeUnloadedSnapshot(server, undefined), { items: server, changed: false },
    'no snapshot means no change');
  assert.deepEqual(api.mergeUnloadedSnapshot(null, null), { items: [], changed: false }, 'null-safe on both sides');

  // The local work a retiring owner must not lose — items lastGood never had, or newer copies.
  const lastGood = [{ id: 'a', statusUpdatedAt: 10 }, { id: 'b', statusUpdatedAt: 20 }];
  assert.deepEqual(api.localChangesSince(lastGood, [
    { id: 'a', statusUpdatedAt: 10 }, { id: 'b', statusUpdatedAt: 25 }, { id: 'c', statusUpdatedAt: 1 }],
  ).map(item => item.id), ['b', 'c'], 'only the newer copy and the new id are local changes');
  assert.deepEqual(api.localChangesSince(null, [{ id: 'a', statusUpdatedAt: 1 }]).map(item => item.id), ['a'],
    'with no last-good copy every item is local work');
  assert.deepEqual(api.localChangesSince(lastGood, []), [], 'nothing on the panel means nothing to keep');

  // The page loads the module next to the queue-builder lifetime script and destructures it.
  const tag = '<script src="js/queue-draft-recovery.js?v=__CTM_ASSET_EPOCH__"></script>';
  assert.ok(index.includes(tag), `public/index.html must load ${tag}`);
  assert.ok(index.indexOf(tag) > index.indexOf('js/root-queue-builder-lifetime.js?v=__CTM_ASSET_EPOCH__'),
    'the recovery module loads after the queue-builder lifetime script');
  // The page reads the module off window and reports a missing script instead of
  // throwing a TypeError that would kill the whole boot block; the destructuring reads the guarded copy.
  assert.ok(index.includes('const qpDraftRecoveryApi = window.CTMQueueDraftRecovery || {};'),
    'the page reads the module off window before destructuring it');
  assert.ok(index.includes('window.ClientErrors?.report(\'queue-draft-recovery-module\''),
    'a missing js/queue-draft-recovery.js is reported, not thrown');
  assert.ok(index.includes('} = qpDraftRecoveryApi;'), 'the page destructures the module API');
  // The page's recovery timer is the module's, not index.html's — index.html's own
  // setTimeout( count is what tests/fda-banner-target.test.js pins (the registry's ordinals).
  assert.ok(index.includes('row.handle = qpDraftRecoverySchedule('),
    'the page arms the recovery timer through the module');
  assert.ok(!/row\.handle = setTimeout\(/.test(index), 'the page no longer arms that timer itself');
  // Every copy site renders its hint through ONE helper, which prints the "N s"
  // promise only while the session really has a live handle; the no-retry fallback must stay in the page
  // (this literal is what the harness mirror in tests/helpers/qp-draft-recovery-stubs.js is compared to).
  assert.ok((index.match(/qpDraftRecoveryHint\(/g) || []).length >= 5,
    'qpDraftRecoveryHint is declared once and used by all four copy sites (load failure ×2, queue state, refused save)');
  assert.ok(!index.includes('qpDraftRecoverySeconds'), 'no site still renders a raw seconds value');
  assert.ok(index.includes(NO_RETRY_HINT), `the page owns the no-retry copy: ${NO_RETRY_HINT}`);
  assert.ok(!/reload the page/i.test(index.slice(index.indexOf('Automatic retry is off'), index.indexOf('Automatic retry is off') + 200)),
    'the fallback must never send the owner to a page reload (it would drop the in-memory snapshot)');
});

// Schedule/cancel are the thin wrapper the page's recovery timer rides. Driven with a
// stub clock, so nothing here waits on a real timer.
test('the module schedules and cancels the recovery timer through the injected clock', async t => {
  const api = QueueDraftRecovery;
  const armed = [];
  const cleared = [];
  const clock = {
    setTimeout: (fn, ms) => { const handle = { fn, ms }; armed.push(handle); return handle; },
    clearTimeout: handle => { cleared.push(handle); },
  };

  const handle = api.schedule(() => { armed.at(-1).fired = true; }, 2000, clock);
  assert.deepEqual(armed.map(entry => entry.ms), [2000], 'schedule arms the clock with the caller delay');
  assert.equal(handle, armed[0], 'schedule returns the clock handle');
  api.cancel(handle, clock);
  assert.deepEqual(cleared, [armed[0]], 'cancel clears exactly the handle schedule returned');
  api.cancel(null, clock);
  api.cancel(undefined, clock);
  assert.equal(cleared.length, 1, 'a null/undefined handle is not passed to the clock');

  // Without an injected clock the wrapper resolves the global one (the page's own window), not a
  // captured reference, so a swapped global is honoured.
  const swapped = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms) => { swapped.push(ms); return 'swapped'; };
  try {
    assert.equal(api.schedule(() => {}, 5000), 'swapped', 'the global clock is resolved per call');
    assert.deepEqual(swapped, [5000]);
  } finally { globalThis.setTimeout = realSetTimeout; }
});

// Nothing on a module-less page may promise a retry — no recovery timer can be
// armed there, so every hint must read the no-retry copy (and never a page reload: that would drop the
// in-memory snapshot the panel is holding).
function assertNoRetryPromise(harness, where) {
  const hints = harness.indicatorHistory.map(entry => String(entry.recoveryHint || ''));
  const current = harness.indicators.get('queue-draft');
  if (current) hints.push(String(current.recoveryHint || ''));
  for (const hint of hints) {
    assert.ok(!/Retrying in|Reloading in/.test(hint),
      `${where}: a hint promised a retry that no timer will run (saw ${JSON.stringify(hint)})`);
  }
  assert.ok(hints.includes(NO_RETRY_HINT),
    `${where}: the hint names the missing script and the owner's next move (saw ${JSON.stringify(hints)})`);
  assert.ok(!/reload the page/i.test(hints.join(' ')), `${where}: never a page reload`);
}

// The js/queue-draft-recovery.js module is a separate classic script, so a page can boot
// without it (stale cache, half-applied deploy). The page reports the missing script and degrades
// recovery to "no auto-retry": qpScheduleDraftRecovery refuses to arm, and the destructured aliases the
// other paths call (the retirement stash, the failed-save rung) must not be `undefined(...)` throws.
// With nothing armed, no hint may print the "N s" promise.
test('a page whose js/queue-draft-recovery.js never loaded reports it, arms no retry and never throws', async t => {
  const harness = await createHarness(t, {
    storedItems: STORED_ITEMS, moduleMissing: true, initialGetStatus: () => 503,
  });
  const { context, timers } = harness;
  assert.equal(context.window.CTMQueueDraftRecovery, undefined, 'this page never loaded the module');
  assert.equal(vm.runInContext('typeof qpDraftRecoveryApi', context), 'object',
    'the tolerant destructure falls back to an empty API object');
  assert.equal(vm.runInContext('typeof qpDraftRecoverySchedule', context), 'undefined',
    'no scheduler was destructured, so nothing can arm a retry');
  assert.equal(harness.clientErrorReports.filter(args => args[0] === 'queue-draft-recovery-module').length, 1,
    'the missing script is reported to ClientErrors exactly once');

  // A load that fails: the recovery the copy would promise cannot be armed.
  await runToCompletion(harness, vm.runInContext(`loadQpDraftForSession(${JSON.stringify(SESSION)})`, context));
  assert.equal(await vm.runInContext(`qpScheduleDraftRecovery(${JSON.stringify(SESSION)}, 'recovery')`, context), false,
    'qpScheduleDraftRecovery reports that no retry was armed');
  assert.equal(context.qpDraftRecovery.size, 0, 'no recovery row is left behind either');
  assert.equal(timers.armed().length, 0, 'nothing is armed to re-run the load');
  const failed = harness.indicators.get('queue-draft');
  assert.match(String(failed?.label || ''), /Queue draft unavailable/, 'the failure is still surfaced');
  t.diagnostic(`missing-module load copy: ${JSON.stringify(failed)}`);
  assertNoRetryPromise(harness, 'missing-module load failure');

  // The retirement stash reads the module's localChangesSince; with no module it must be skipped,
  // not called as undefined. The same slot then refuses the save and keeps its snapshot.
  vm.runInContext(`qpItems.push(${JSON.stringify(NEW_ITEM)})`, context);
  harness.owners.runtime.invalidate();
  assert.ok(await harness.owners.runtime.prepare(), 'a replacement lease mints');
  await runToCompletion(harness, vm.runInContext('saveQpDraft()', context));
  assert.equal(harness.savePuts.length, 0, 'a save on a never-loaded draft is refused, not PUT');
  assert.match(String(harness.indicators.get('queue-draft')?.label || ''), /Draft not saved yet|Queue draft unavailable/,
    'the refused save keeps a truthful failure copy');
  assert.equal(context.qpUnloadedSaveSnapshots.size(), 0,
    'an unverifiable owner (no module, so no scope signature) stashes nothing — it fails closed');
  assertNoRetryPromise(harness, 'missing-module refused save');

  // ...and a module-less page that boots with such a kept snapshot must reload through the merge helper
  // without throwing, and must NOT consume work it cannot merge.
  const rebooting = await createHarness(t, { storedItems: STORED_ITEMS, moduleMissing: true });
  const rebootingScope = rebooting.owners.window.CTMRootPrivateAccess.continuityKey(rebooting.lease);
  vm.runInContext(`qpUnloadedSaveSnapshots.set(${JSON.stringify(rebootingScope)}, ${JSON.stringify(SESSION)}, ${JSON.stringify({ items: [NEW_ITEM], mode: 'manual', savedAt: 1 })})`,
    rebooting.context);
  await runToCompletion(rebooting, vm.runInContext(`loadQpDraftForSession(${JSON.stringify(SESSION)})`, rebooting.context));
  assert.equal(rebooting.context.qpDraftLoadState.get(SESSION)?.generation || 0, 1,
    'the module-less page still loads the draft');
  assert.equal(rebooting.context.qpUnloadedSaveSnapshots.size(), 1,
    'with no merge helper the kept snapshot stays stashed instead of being dropped unmerged');
});

// The failed-PUT path reads the ladder's first rung through the module
// (qpDraftRecoveryDelayMs) before it arms the write retry, which the queue-builder lifetime owns and
// which therefore still works on a module-less page.
test('a failed save on a module-less page still reports the failure and keeps its retry copy', async t => {
  const harness = await createHarness(t, { storedItems: STORED_ITEMS, moduleMissing: true, putStatus: 500 });
  const { context } = harness;
  await runToCompletion(harness, vm.runInContext(`loadQpDraftForSession(${JSON.stringify(SESSION)})`, context));
  assert.equal(context.qpDraftLoadState.get(SESSION)?.generation || 0, 1, 'the draft loaded');
  vm.runInContext(`qpItems.push(${JSON.stringify(NEW_ITEM)})`, context);
  await runToCompletion(harness, vm.runInContext('saveQpDraft()', context));

  assert.ok(harness.savePuts.length >= 1, 'the PUT reached the server and failed');
  assert.ok(harness.clientErrorReports.some(args => String(args[0]).startsWith('queue-draft-save')),
    'the failed save was reported to ClientErrors');
  const copy = harness.indicators.get('queue-draft');
  assert.match(String(copy?.label || ''), /Draft not saved/, 'the panel says the draft is not saved');
  assert.match(String(copy?.recoveryHint || ''), /^Your items stay in this panel\. Retrying in \d+ s;/,
    'the write retry rides the queue-builder lifetime, so the promise is real even with no module');
  // The promise above is only allowed when a timer really was scheduled. The write retry
  // rides the queue-builder lifetime, which a module-less page still has. This harness fires armed timers
  // eagerly, so the proof is the 1 s timer it created (its inner sequence guard made that run a no-op,
  // which is why the copy above is still the first failure's).
  assert.ok(harness.timers.timers.some(timer => !timer.cleared && timer.delay === 1000),
    'a 1 s write retry was scheduled, so the "Retrying in N s" copy is not a lie');
  t.diagnostic(`missing-module save copy: ${JSON.stringify(copy)}`);
});

// The helper is the page's own code, sliced out of index.html and read across its
// three states, so the rule "an armed rung is promised, nothing else is" is asserted on the real source
// rather than only through a harness that mirrors it.
test('qpDraftRecoveryHint promises the "N s" rung only while the session has a live recovery handle', async t => {
  const context = vm.createContext({ qpDraftRecovery: new Map() });
  vm.runInContext(sliceFunctionIfPresent('qpDraftRecoveryHint'), context);
  assert.equal(vm.runInContext('typeof qpDraftRecoveryHint', context), 'function',
    'the page declares the helper');
  const hint = () => vm.runInContext(`qpDraftRecoveryHint(${JSON.stringify(SESSION)}, n => 'Retrying in ' + n + ' s.')`, context);

  assert.equal(hint(), NO_RETRY_HINT, 'no row at all → no promise, and never a page reload');

  context.qpDraftRecovery.set(SESSION, { attempt: 0, delayMs: 2000, handle: null, seq: 0 });
  assert.equal(hint(), NO_RETRY_HINT, 'a row with no live handle armed nothing → still no promise');

  context.qpDraftRecovery.get(SESSION).handle = { id: 'timer-1' };
  assert.equal(hint(), 'Retrying in 2 s.', 'a live handle → the armed hint, with the row delay');
  t.diagnostic(`armed hint: ${hint()}`);

  context.qpDraftRecovery.get(SESSION).delayMs = 30000;
  assert.equal(hint(), 'Retrying in 30 s.', 'the ladder' + "'" + 's cap reaches the copy');
  context.qpDraftRecovery.get(SESSION).delayMs = 0;
  assert.equal(hint(), 'Retrying in 2 s.', 'a zero/unset delay falls back to the 2 s rung, never "0 s"');
  context.qpDraftRecovery.get(SESSION).delayMs = NaN;
  assert.equal(hint(), 'Retrying in 2 s.', 'a NaN delay also falls back rather than printing NaN');
});

// ---------------------------------------------------------------------------------------------
// Queue-state failure cases. Both install the REAL
// syncQpDraftWithServerQueue (realQueueSync) so the queue-state failure path is the page's own code.
// ---------------------------------------------------------------------------------------------
// A load whose /api/queues read fails must keep the recovery ladder it was
// already on. Before this fix the row was deleted at load success, so the sync failure re-armed it at
// attempt 0: the panel did a full draft reload about every 3 s forever, while the ladder is meant
// to settle at 30 s.
test('a persistently failing /api/queues read grows the reload ladder to 30 s instead of looping at 1 s', async t => {
  const harness = await createHarness(t, {
    storedItems: STORED_ITEMS,
    realQueueSync: true,
    initialQueueStatus: () => 500,
  });
  const { context, timers } = harness;
  const log = recordRecoveryDelays(context);

  await runToCompletion(harness, vm.runInContext(`loadQpDraftForSession(${JSON.stringify(SESSION)})`, context));
  assert.equal(context.qpDraftLoadState.get(SESSION)?.generation || 0, 1, 'the draft GET itself succeeded');
  assert.equal(context.qpDraftRecovery.has(SESSION), true, 'the failed queue sync scheduled a recovery');
  assert.equal(harness.queueGets.length, 1, 'the load ran the real /api/queues read');
  assert.match(String(harness.indicators.get('queue-draft')?.label || ''), /Queue state unavailable/,
    'the failure names the queue-state read, not the draft load');

  // Every rung re-runs the load (2 s revalidate) which re-runs the sync: the ladder must grow.
  const grew = await driveUntil(harness, () => log.entries().length >= 8, 200);
  const delays = log.entries().map(entry => entry.delayMs);
  t.diagnostic(`queue-state ladder: ${delays.join(', ')} ms over ${harness.queueGets.length} queue reads`);
  assert.ok(grew, 'the ladder kept re-arming through the recovery');
  assert.deepEqual(delays.slice(0, 8), [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000],
    'the ladder keeps doubling to its 30 s cap instead of restarting at 1 s');
  assert.ok(log.entries().every(entry => entry.reason === 'queue-state-failed'),
    'every rung comes from the queue-state failure');
  assert.ok(timers.armed().length <= 1, 'the panel holds at most one pending reload');
  assert.match(String(harness.indicators.get('queue-draft')?.recoveryHint || ''), /^Retrying in \d+ s\. The draft itself is saved\.$/,
    'with no save failure and no snapshot pending, the copy may still say the draft is saved');
});

// The merge save of a load fails. (a) the unloaded snapshot is put back,
// (b) the unpersisted items are not cached as lastGoodItems, (c) the failed save's indicator is not
// cleared by the load, (d) nothing claims "The draft itself is saved." while a save failed or a
// snapshot is pending.
test('a failed merge save keeps its snapshot and never claims the draft is saved', async t => {
  const harness = await createHarness(t, {
    storedItems: STORED_ITEMS,
    putStatus: 503,          // the merge save's PUT and putDraft's own 503 retry both fail
    realQueueSync: true,
    initialQueueStatus: () => 500,
  });
  const { context } = harness;
  const clears = [];
  const clearIndicator = context.clearDegradedIndicator;
  context.clearDegradedIndicator = key => { clears.push(key); clearIndicator(key); };
  // A save refused while this draft was unloaded left its snapshot behind, stamped with THIS
  // owner's scope signature (the shape saveQpDraft's refusal writes) so the reload may re-apply it.
  const ownerSignature = harness.owners.window.CTMRootPrivateAccess.continuityKey(harness.lease);
  assert.equal(typeof ownerSignature, 'string', 'the current owner has a continuity signature');
  vm.runInContext(`qpUnloadedSaveSnapshots.set(${JSON.stringify(ownerSignature)}, ${JSON.stringify(SESSION)}, ${JSON.stringify({ items: [NEW_ITEM], mode: 'manual', savedAt: 1 })})`, context);

  const loading = vm.runInContext(`loadQpDraftForSession(${JSON.stringify(SESSION)})`, context);
  await runToCompletion(harness, loading);
  // The failed save re-arms one write retry; let it run and fail too, as the retry-copy case does.
  await driveUntil(harness, () => harness.indicatorHistory
    .filter(entry => entry.label === 'Draft not saved').length >= 2, 60);

  const loadState = context.qpDraftLoadState.get(SESSION) || {};
  t.diagnostic(`first load: PUTs=${harness.savePuts.length} generation=${loadState.generation} `
    + `snapshots=${JSON.stringify([...context.qpUnloadedSaveSnapshots.keys()])} clears=${JSON.stringify(clears)}`);
  assert.equal(loadState.generation, 1, 'the draft GET itself succeeded');
  assert.ok(harness.savePuts.length >= 2, 'the merge save reached the server (503) and its retry failed too');
  assert.equal(context.qpDraftSaveFailed.has(SESSION), true, 'the failed PUT is recorded for this session');
  assert.equal(context.qpUnloadedSaveSnapshots.has(ownerSignature, SESSION), true, '(a) the unloaded snapshot is kept, not erased');
  assert.deepEqual(plain(context.qpUnloadedSaveSnapshots.get(ownerSignature, SESSION)).items.map(item => item.text), [NEW_ITEM.text],
    '(a) the kept snapshot is the one the refusal stashed');
  assert.ok(!(loadState.lastGoodItems || []).some(item => item.id === NEW_ITEM.id),
    '(b) the unpersisted item is not cached as the last good copy');
  assert.ok((context.qpItems || []).some(item => item.id === NEW_ITEM.id),
    'the panel still shows the merged view after the failed write');
  assert.equal(clears.length, 0, '(c) the load must not clear the degraded indicator its failed save set');
  const hints = harness.indicatorHistory.map(entry => String(entry.recoveryHint || ''));
  t.diagnostic(`hints: ${JSON.stringify(hints)}`);
  assert.ok(hints.every(hint => !hint.includes('The draft itself is saved')),
    '(d) no copy may claim the draft is saved while a write failed');
  // Both failures are real here, so the last one to land owns the visible copy (the save retry runs
  // after the queue-state sync). What (d) forbids is the *claim*: the queue-state failure must not
  // append "The draft itself is saved." while this session's write failed and its snapshot is pending.
  const queueStateCopies = harness.indicatorHistory.filter(entry => entry.label === 'Queue state unavailable');
  assert.ok(queueStateCopies.length >= 1, 'the load reported the failed /api/queues read');
  for (const entry of queueStateCopies) {
    assert.match(String(entry.recoveryHint || ''), /^Retrying in \d+ s\.$/,
      '(d) the queue-state hint names the retry and nothing else — no save claim');
  }
  const finalLabel = harness.indicators.get('queue-draft')?.label;
  assert.ok(finalLabel === 'Draft not saved' || finalLabel === 'Queue state unavailable',
    `the panel keeps a truthful failure copy (saw ${JSON.stringify(finalLabel)})`);

  // A later load whose write lands persists the stored + merged items and consumes the snapshot.
  harness.setPutStatus(204);
  harness.setQueueStatus(() => 204);
  await runToCompletion(harness, vm.runInContext(`loadQpDraftForSession(${JSON.stringify(SESSION)})`, context));
  const lastPut = harness.savePuts.at(-1) || null;
  t.diagnostic(`second load: PUTs=${harness.savePuts.length} lastPut=${JSON.stringify(lastPut)}`);
  assert.ok(lastPut, 'the later load must write the merged draft');
  const texts = (lastPut.items || []).map(item => item.text);
  for (const stored of STORED_ITEMS) assert.ok(texts.includes(stored.text), `the PUT must keep ${stored.id}`);
  assert.ok(texts.includes(NEW_ITEM.text), 'the PUT must include the item the earlier write failed to persist');
  assert.equal(context.qpUnloadedSaveSnapshots.has(ownerSignature, SESSION), false, 'a successful save consumes the snapshot');
  assert.equal(context.qpDraftSaveFailed.has(SESSION), false, 'a successful save clears the failed-write flag');
  assert.equal(harness.indicators.has('queue-draft'), false, 'the successful load + sync clears the indicator');
});

// ---------------------------------------------------------------------------------------------
// Two copy defects on the failed-save path. Both cases drive
// a real failed PUT first and then read what the panel says.
// ---------------------------------------------------------------------------------------------
// The load-failure branch tested only qpUnloadedSaveSnapshots, so a session whose
// last PUT failed got "Retrying in N s. Nothing here is unsaved." — replacing the truthful save-failure
// copy and losing its cause and next step. A user who trusted that sentence and reloaded the page would
// lose the edit it denied holding.
test('a load failure after a failed save never claims nothing is unsaved', async t => {
  const harness = await createHarness(t, { storedItems: STORED_ITEMS, putStatus: 500 });
  const { context } = harness;

  await runToCompletion(harness, vm.runInContext(`loadQpDraftForSession(${JSON.stringify(SESSION)})`, context));
  assert.equal(context.qpDraftLoadState.get(SESSION)?.generation || 0, 1, 'the draft loads');
  vm.runInContext(`qpItems.push(${JSON.stringify(NEW_ITEM)})`, context);
  await runToCompletion(harness, vm.runInContext('saveQpDraft()', context));
  assert.equal(context.qpDraftSaveFailed.has(SESSION), true, 'the PUT failed and is recorded for the session');
  assert.equal(context.qpUnloadedSaveSnapshots.size(), 0,
    'no retirement happened, so nothing stashed a snapshot — the interleave this case covers');

  // The reload the failed save itself schedules (or a ws echo) runs 2 s later and its GET fails too.
  harness.setGetStatus(() => 500);
  await runToCompletion(harness, vm.runInContext(`loadQpDraftForSession(${JSON.stringify(SESSION)})`, context));
  const reported = await driveUntil(harness, () => harness.indicatorHistory.length >= 2, 60);
  assert.ok(reported, 'the failed load reported a copy of its own');

  const hints = harness.indicatorHistory.map(entry => String(entry.recoveryHint || ''));
  t.diagnostic(`hints: ${JSON.stringify(hints)}`);
  for (const hint of hints) {
    assert.ok(!hint.includes('Nothing here is unsaved'),
      `a write is still failing for this session, so no copy may claim nothing is unsaved (saw ${JSON.stringify(hint)})`);
  }
  const loadFailure = harness.indicatorHistory
    .filter(entry => String(entry.detail || '').includes('The last save also failed'));
  assert.equal(loadFailure.length, 1, 'the load failure names the failed save exactly once');
  assert.equal(loadFailure[0].label, 'Draft not saved', 'the failure keeps the save failure visible');
  assert.match(String(loadFailure[0].detail), /Request failed \(500\)/, 'the load error itself is still named');
  assert.match(String(loadFailure[0].recoveryHint), /your items stay in this panel/i,
    'the hint says where the items are, and comes from qpDraftRecoveryHint');
  assert.ok(!/Nothing here is unsaved/.test(String(loadFailure[0].recoveryHint)));
});

// The PUT-failure copy promised "Retrying in 1 s" one line before an un-awaited call
// that can still refuse, so a lease rotation inside that microtask produced a promise nothing held.
test('a failed PUT promises no retry when the scheduler refused to arm one', async t => {
  const harness = await createHarness(t, { storedItems: STORED_ITEMS, putStatus: 500 });
  const { context } = harness;

  await runToCompletion(harness, vm.runInContext(`loadQpDraftForSession(${JSON.stringify(SESSION)})`, context));
  // The real qpScheduleDraftSaveRetry, refused the way described above: it has no owner to fork (a lease
  // rotation inside the same microtask), so it reports that nothing was armed.
  vm.runInContext([
    'globalThis._qpRealDraftSaveRetry = qpScheduleDraftSaveRetry;',
    'qpScheduleDraftSaveRetry = (id, owner, snapshot, delayMs) => _qpRealDraftSaveRetry(id, null, snapshot, delayMs);',
  ].join('\n'), context);
  vm.runInContext(`qpItems.push(${JSON.stringify(NEW_ITEM)})`, context);
  await runToCompletion(harness, vm.runInContext('saveQpDraft()', context));
  const copied = await driveUntil(harness, () => harness.indicators.get('queue-draft')?.label === 'Draft not saved', 20);
  assert.ok(copied, 'the failed save still reported itself');

  const copy = harness.indicators.get('queue-draft');
  t.diagnostic(`refused copy: ${JSON.stringify(copy)}`);
  assert.equal(harness.savePuts.length >= 1, true, 'the PUT reached the server and failed');
  assert.ok(!/Retrying in/.test(String(copy?.recoveryHint || '')),
    `nothing was armed, so nothing may be promised (saw ${JSON.stringify(copy?.recoveryHint)})`);
  assert.match(String(copy?.recoveryHint || ''), /your next edit/,
    'with no retry, the copy points at the next edit');
  assert.ok(!harness.timers.timers.some(timer => !timer.cleared && !timer.fired && timer.delay === 1000),
    'no write-retry timer exists to back a promise');
});
