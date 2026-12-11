'use strict';

// The hub's own truth for "a saved box tab may still be on its way".
//
// After a hub restart the browser restores `ui_tab_order`, but a tab whose session lives on a BOX is
// not in the hub's list until the machine sweep + catalog fetch lands. `catalogPendingCount()` is the
// one field the sessions frame carries for that window (`machinesPending`), and `hasEnabledMachines()`
// is its gate: with ZERO registered machines the frame must stay byte-identical (field absent).
//
// Hermetic by construction: the real lib module is driven with an injected registry/link/identity,
// exactly the seam tests-integration/standup-remote-machine-rows.test.js and tests/remote-machine-
// link.test.js use. No server boots, no port is opened, no db is read.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const catalog = require('../lib/remote-machine-catalog');
const { Readable } = require('node:stream');

const LOCAL_ID = 'hub-instance';
const M1 = 'mach-box-one';
const M2 = 'mach-box-two';

function machineRow(instanceId, overrides = {}) {
  return {
    instanceId,
    displayName: instanceId,
    url: `http://127.0.0.1:9/${instanceId}`,
    enabled: true,
    health: 'reachable',
    ...overrides,
  };
}

/**
 * The ingest fence is ON by default; a fully wired identity/ledger peer keeps every row in the
 * "no verdict" path (a missing peer counts as a FAULT, never a rejection — fail-open).
 */
function depsFor({ machines = [], rowsByMachine = {}, onChange = () => {} } = {}) {
  return {
    registry: { listMachines: () => ({ machines, hubNetworkSuspect: false }) },
    link: {
      openLink: (row) => ({ machineInstanceId: row.instanceId }),
      requestSessionList: async (opened) => ({
        ok: true,
        rows: rowsByMachine[opened.machineInstanceId] || [],
        frame: {},
      }),
    },
    localSession: () => false,
    localInstanceId: () => LOCAL_ID,
    ownerLineage: () => false,
    ledgerOwner: () => ({ exists: false, currentOwner: '' }),
    onChange,
    now: () => 1000,
    log: { warn() {}, error() {}, log() {} },
  };
}

function configure(machines, rowsByMachine) {
  catalog._resetForTests();
  const deps = depsFor({ machines, rowsByMachine });
  catalog.configure(deps);
  return deps;
}

test('two enabled machines with no catalog are both pending; a delivered list settles one', async () => {
  const deps = configure(
    [machineRow(M1), machineRow(M2)],
    { [M1]: [{ id: 'box-sess-1', label: 'Box one', type: 'pty', status: 'running' }], [M2]: [] },
  );

  assert.equal(catalog.catalogPendingCount(), 2, 'no catalog has been delivered for either machine');
  assert.equal(catalog.hasEnabledMachines(), true);

  const first = await catalog.fetchCatalog(M1, deps);
  assert.equal(first.ok, true, 'the stubbed link answered a list');
  assert.equal(catalog.catalogPendingCount(), 1, 'M1 delivered: only M2 is still pending');
  assert.equal(catalog.catalogSessionIds(M1).has('box-sess-1'), true);

  // A machine that delivered ONCE is settled even though its own catalog is now empty.
  const second = await catalog.fetchCatalog(M2, deps);
  assert.equal(second.ok, true);
  assert.equal(catalog.catalogPendingCount(), 0, 'both machines have delivered');
});

test('a DISABLED machine never counts as pending', () => {
  configure([machineRow(M1), machineRow(M2, { enabled: false })]);

  assert.equal(catalog.catalogPendingCount(), 1, 'the disabled row is not a machine that can deliver');
  assert.equal(catalog.hasEnabledMachines(), true);
});

test('zero enabled machines reports 0 and hasEnabledMachines() false', () => {
  configure([]);
  assert.equal(catalog.catalogPendingCount(), 0);
  assert.equal(catalog.hasEnabledMachines(), false);

  // A registered-but-disabled machine is the same answer: the frame must stay byte-identical.
  configure([machineRow(M2, { enabled: false })]);
  assert.equal(catalog.catalogPendingCount(), 0);
  assert.equal(catalog.hasEnabledMachines(), false);
});

test('the merge signature moves when only the pending count moves', async () => {
  const rowsByMachine = { [M1]: [{ id: 'box-sess-1', label: 'Box one', type: 'pty', status: 'running' }], [M2]: [] };
  const deps = configure([machineRow(M1), machineRow(M2)], rowsByMachine);
  const localRows = [{ id: 'local-1', label: 'Local' }];

  // M1 has delivered, M2 has not: the remote rows are exactly M1's.
  assert.equal((await catalog.fetchCatalog(M1, deps)).ok, true);
  catalog.mergeSessionRows(localRows, deps);
  const withPending = catalog.lastMergeSignature();
  assert.equal(catalog.catalogPendingCount(), 1);

  // M2 delivers an EMPTY list: identical machines, identical remote rows — only the count moved.
  assert.equal((await catalog.fetchCatalog(M2, deps)).ok, true);
  catalog.mergeSessionRows(localRows, deps);
  const settled = catalog.lastMergeSignature();
  assert.equal(catalog.catalogPendingCount(), 0);

  assert.notEqual(withPending, settled, 'a pending -> settled flip must never be elided as a no-op broadcast');
  assert.equal(withPending.includes('"1"') || withPending.includes(',1,'), true,
    `the pending count is part of the signature: ${withPending}`);
});

const LIFECYCLE_VERBS = ['park', 'revive', 'pin', 'wake'];
const MIRROR_SESSION_ID = 'pin-session';

function lifecycleRes() {
  return {
    status: 0,
    headers: null,
    text: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(text) { this.text = text; },
  };
}

function trackedRequest(req) {
  req.dataListeners = 0;
  const originalOn = req.on.bind(req);
  req.on = (event, handler) => {
    if (event === 'data') req.dataListeners += 1;
    return originalOn(event, handler);
  };
  return req;
}

function requestWithChunks(chunks) {
  return trackedRequest(Readable.from(chunks.map((chunk) => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')))));
}

function failingRequest(message) {
  return trackedRequest(new Readable({ read() { this.destroy(new Error(message)); } }));
}

async function prepareLifecycle(options = {}) {
  const {
    machines = [machineRow(M1)],
    rowsByMachine = { [M1]: [{ id: MIRROR_SESSION_ID, label: 'Pin', type: 'pty', status: 'running' }] },
    localSession = () => false,
  } = options;
  catalog._resetForTests();
  const deps = depsFor({ machines, rowsByMachine });
  deps.localSession = localSession;
  catalog.configure(deps);
  await catalog.fetchCatalog(M1, deps);
  const calls = [];
  deps.proxy = { forwardMachineHttp: async (call) => { calls.push(call); return { ok: true, status: 200, text: '{"ok":true}' }; } };
  return { deps, calls };
}

function assertUnread(req, res, calls) {
  assert.equal(res.status, 0);
  assert.equal(req.dataListeners, 0);
  assert.equal(req.readableFlowing, null);
  assert.equal(calls.length, 0);
}

function assertInvalidRequest(res, status) {
  assert.equal(res.status, status);
  const body = JSON.parse(res.text);
  assert.equal(body.ok, false);
  assert.equal(body.code, 'invalid_request');
}

test('forwardLifecycleRequest forwards every lifecycle verb with the exact request body', async () => {
  for (const verb of LIFECYCLE_VERBS) {
    const { deps, calls } = await prepareLifecycle();
    const payload = JSON.stringify({ pinned: verb !== 'pin', reason: verb });
    const req = requestWithChunks([Buffer.from(payload, 'utf8')]);
    const res = lifecycleRes();
    const handled = await catalog.forwardLifecycleRequest(req, res, MIRROR_SESSION_ID, verb, deps);
    assert.equal(handled, true, `${verb}: expected the catalog to own the request`);
    assert.equal(calls.length, 1, `${verb}: expected exactly one dial`);
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].pathname, `/api/sessions/${MIRROR_SESSION_ID}/${verb}`);
    assert.equal(calls[0].body, payload, `${verb}: body must survive the read`);
    assert.ok(req.dataListeners >= 1, `${verb}: body must be read`);
    assert.equal(res.status, 200);
  }
});

test('forwardLifecycleRequest forwards an empty body', async () => {
  const { deps, calls } = await prepareLifecycle();
  const req = requestWithChunks([]);
  const res = lifecycleRes();
  const handled = await catalog.forwardLifecycleRequest(req, res, MIRROR_SESSION_ID, 'park', deps);
  assert.equal(handled, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body, '');
  assert.equal(res.status, 200);
});

test('forwardLifecycleRequest preserves a unicode body split across chunks', async () => {
  const { deps, calls } = await prepareLifecycle();
  const payload = 'a\u00e9\u{1f600}z';
  const bytes = Buffer.from(payload, 'utf8');
  const chunks = [bytes.subarray(0, 2), bytes.subarray(2, 5), bytes.subarray(5)];
  assert.equal(Buffer.concat(chunks).toString('utf8'), payload);
  assert.ok(chunks.every((chunk) => chunk.length > 0));
  const req = requestWithChunks(chunks);
  const res = lifecycleRes();
  const handled = await catalog.forwardLifecycleRequest(req, res, MIRROR_SESSION_ID, 'pin', deps);
  assert.equal(handled, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body, payload);
  assert.equal(calls[0].body.includes('\ufffd'), false);
});

test('forwardLifecycleRequest accepts a body larger than the 4 KiB lead-model limit', async () => {
  const { deps, calls } = await prepareLifecycle();
  const req = requestWithChunks([Buffer.alloc(3 * 1024, 0x61), Buffer.alloc(2 * 1024, 0x62)]);
  const res = lifecycleRes();
  const handled = await catalog.forwardLifecycleRequest(req, res, MIRROR_SESSION_ID, 'wake', deps);
  assert.equal(handled, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.length, 5 * 1024);
  assert.equal(calls[0].body, `${'a'.repeat(3 * 1024)}${'b'.repeat(2 * 1024)}`);
  assert.equal(res.status, 200);
});

test('forwardLifecycleRequest rejects a body over 64 KiB with 413 and no dial', async () => {
  const { deps, calls } = await prepareLifecycle();
  const req = requestWithChunks([Buffer.alloc(40 * 1024, 0x61), Buffer.alloc(40 * 1024, 0x62)]);
  const res = lifecycleRes();
  const handled = await catalog.forwardLifecycleRequest(req, res, MIRROR_SESSION_ID, 'park', deps);
  assert.equal(handled, true);
  assertInvalidRequest(res, 413);
  assert.equal(calls.length, 0);
});

test('forwardLifecycleRequest maps a stream error to 400 and never dials', async () => {
  const { deps, calls } = await prepareLifecycle();
  const req = failingRequest('stream_boom');
  const res = lifecycleRes();
  const handled = await catalog.forwardLifecycleRequest(req, res, MIRROR_SESSION_ID, 'revive', deps);
  assert.equal(handled, true);
  assertInvalidRequest(res, 400);
  assert.equal(calls.length, 0);
});

test('forwardLifecycleRequest leaves a local session unread', async () => {
  const { deps, calls } = await prepareLifecycle({ localSession: (id) => id === MIRROR_SESSION_ID });
  const req = requestWithChunks([Buffer.from('{"x":1}', 'utf8')]);
  const res = lifecycleRes();
  const handled = await catalog.forwardLifecycleRequest(req, res, MIRROR_SESSION_ID, 'park', deps);
  assert.equal(handled, false);
  assertUnread(req, res, calls);
});

test('forwardLifecycleRequest leaves an unknown verb unread', async () => {
  const { deps, calls } = await prepareLifecycle();
  const req = requestWithChunks([Buffer.from('{"x":1}', 'utf8')]);
  const res = lifecycleRes();
  const handled = await catalog.forwardLifecycleRequest(req, res, MIRROR_SESSION_ID, 'not-a-verb', deps);
  assert.equal(handled, false);
  assertUnread(req, res, calls);
});

test('forwardLifecycleRequest answers 503 for an unavailable owner without reading the body', async () => {
  const { deps, calls } = await prepareLifecycle();
  deps.registry.listMachines().machines[0].health = 'unreachable';
  const req = requestWithChunks([Buffer.from('{"x":1}', 'utf8')]);
  const res = lifecycleRes();
  const handled = await catalog.forwardLifecycleRequest(req, res, MIRROR_SESSION_ID, 'park', deps);
  assert.equal(handled, true);
  assert.equal(res.status, 503);
  assert.equal(req.dataListeners, 0);
  assert.equal(req.readableFlowing, null);
  assert.equal(calls.length, 0);
});

test('forwardLeadModelRequest keeps the 4 KiB body limit', async () => {
  const { deps, calls } = await prepareLifecycle();
  const post = (chunks) => { const req = requestWithChunks(chunks); req.method = 'POST'; return req; };

  const atLimitRes = lifecycleRes();
  assert.equal(await catalog.forwardLeadModelRequest(post([Buffer.alloc(2048, 0x61), Buffer.alloc(2048, 0x62)]), atLimitRes, MIRROR_SESSION_ID, 'switch', deps), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].pathname, `/api/sessions/${MIRROR_SESSION_ID}/lead-model`);
  assert.equal(calls[0].body.length, 4096);
  assert.equal(calls[0].body, `${'a'.repeat(2048)}${'b'.repeat(2048)}`);
  assert.equal(atLimitRes.status, 200);

  const overLimitRes = lifecycleRes();
  assert.equal(await catalog.forwardLeadModelRequest(post([Buffer.alloc(4096, 0x61), Buffer.alloc(1, 0x62)]), overLimitRes, MIRROR_SESSION_ID, 'switch', deps), true);
  assert.equal(overLimitRes.status, 413);
  assert.equal(calls.length, 1);

  const split = Buffer.from('a\u00e9\u{1f600}z', 'utf8');
  const splitRes = lifecycleRes();
  assert.equal(await catalog.forwardLeadModelRequest(post([split.subarray(0, 2), split.subarray(2, 5), split.subarray(5)]), splitRes, MIRROR_SESSION_ID, 'switch', deps), true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body, 'a\u00e9\u{1f600}z');
});

test('forwardDelegatePrefsRequest keeps the 4 KiB body limit on PUT', async () => {
  const { deps, calls } = await prepareLifecycle();
  const put = (chunks) => { const req = requestWithChunks(chunks); req.method = 'PUT'; req.url = `/api/sessions/${MIRROR_SESSION_ID}/delegate-prefs`; return req; };

  const atLimitRes = lifecycleRes();
  assert.equal(await catalog.forwardDelegatePrefsRequest(put([Buffer.alloc(2048, 0x61), Buffer.alloc(2048, 0x62)]), atLimitRes, MIRROR_SESSION_ID, deps), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'PUT');
  assert.equal(calls[0].pathname, `/api/sessions/${MIRROR_SESSION_ID}/delegate-prefs`);
  assert.equal(calls[0].body.length, 4096);
  assert.equal(calls[0].body, `${'a'.repeat(2048)}${'b'.repeat(2048)}`);
  assert.equal(atLimitRes.status, 200);

  const overLimitRes = lifecycleRes();
  assert.equal(await catalog.forwardDelegatePrefsRequest(put([Buffer.alloc(4096, 0x61), Buffer.alloc(1, 0x62)]), overLimitRes, MIRROR_SESSION_ID, deps), true);
  assert.equal(overLimitRes.status, 413);
  assert.equal(calls.length, 1);

  const split = Buffer.from('a\u00e9\u{1f600}z', 'utf8');
  const splitRes = lifecycleRes();
  assert.equal(await catalog.forwardDelegatePrefsRequest(put([split.subarray(0, 2), split.subarray(2, 5), split.subarray(5)]), splitRes, MIRROR_SESSION_ID, deps), true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body, 'a\u00e9\u{1f600}z');
});

// ---------------------------------------------------------------------------------------------
// The catalog REQUEST lifetime and the ambient sweep's reuse of a healthy subscription.
//
// The REAL catalog and the REAL link module run here over the shared FakeBoxSocket + injected timer
// harness, so every claim below is runtime behaviour with causal signals (a hello, a frame, a close,
// a fired reconnect timer) and a fake clock — never a sleep, a real timer or a source reading.
// ---------------------------------------------------------------------------------------------

const link = require('../lib/remote-machine-link');
const catalogWatch = require('../lib/remote-machine-catalog-watch');
const { FakeBoxSocket, makeDeps } = require('./helpers/remote-machine-link-fixtures');

const BOX_LIVE = 'box-live';

function machineFixture(overrides = {}) {
  return {
    instanceId: BOX_LIVE, displayName: 'Box Live', url: 'http://127.0.0.1:9',
    enabled: true, health: 'reachable', ...overrides,
  };
}

/** The real catalog + the real link module, over the shared fake socket and the injected timers. */
function sweepHarness({ machines = [machineFixture()] } = {}) {
  catalog._resetForTests();
  catalogWatch._resetForTests();
  link._resetForTests();
  FakeBoxSocket.reset();
  const h = makeDeps({ machineRow: (id) => machines.find((m) => m.instanceId === id) || null });
  catalog.configure({
    link,
    registry: { listMachines: () => ({ machines, hubNetworkSuspect: false }) },
    db: { listStartupTasks: () => [] },
    localSession: () => false,
    localInstanceId: () => LOCAL_ID,
    ownerLineage: () => false,
    ledgerOwner: () => ({ exists: false, currentOwner: '' }),
    onChange: () => {},
    now: () => 1000,
    log: { warn() {}, error() {}, log() {} },
  });
  return h;
}

function listsOn(socket) {
  return socket.sent.filter((frame) => frame.type === 'list');
}

/** Every `list` frame that crossed on ANY dial this harness made — the wire-level bound. */
function allLists() {
  return FakeBoxSocket.instances.reduce((sum, socket) => sum + listsOn(socket).length, 0);
}

function teardown() {
  catalog._resetForTests();
  catalogWatch._resetForTests();
  link._resetForTests();
  FakeBoxSocket.reset();
}

/**
 * One ambient tick that also completes the dial handshake, so the link ends up with a baseline.
 * `listSeq` is the composed freshness requirement: a box that sends NO delta cursor (an older
 * build) is never "current" and is polled every tick, so a test about reuse must send one.
 */
async function firstAmbientTick(deps, sessions, extra = { listSeq: 1 }) {
  const tick = catalog.refreshAll(deps);
  const socket = FakeBoxSocket.last();
  assert.ok(socket, 'the first ambient tick dials the machine');
  socket.hello();
  socket.frame({ type: 'sessions', sessions, ...extra });
  return { socket, result: await tick };
}

test('ten ambient ticks over a healthy unchanged baseline issue exactly ONE `list`', async () => {
  const h = sweepHarness();
  const deps = { ...h.deps };
  const { socket, result } = await firstAmbientTick(deps, [{ id: 'box-1', title: 'One' }]);
  assert.equal(result.refreshed, 1, 'the first tick pays for the list');
  assert.equal(result.skipped, 0);
  assert.equal(listsOn(socket).length, 1);

  for (let tick = 2; tick <= 10; tick += 1) {
    const next = await catalog.refreshAll(deps);
    assert.equal(next.skipped, 1, `tick ${tick} reuses the healthy subscription`);
    assert.equal(next.refreshed, 0, `tick ${tick} fetches nothing`);
    assert.equal(next.results[0].fetchedAt, undefined, `tick ${tick} invents no fetchedAt`);
    assert.equal(next.results[0].skipped, 'stream_current',
      `tick ${tick} names the skip reason exactly (the periodic caller's own contract)`);
  }
  assert.equal(FakeBoxSocket.instances.length, 1, 'ten ticks keep ONE control link');
  assert.equal(listsOn(socket).length, 1, 'and exactly ONE `list` crossed in total');
  teardown();
});

test('an EMPTY row set IS a complete baseline — the sweep still reuses it', async () => {
  const h = sweepHarness();
  const deps = { ...h.deps };
  const { socket, result } = await firstAmbientTick(deps, []);
  assert.equal(result.refreshed, 1);
  assert.equal(link.hasHealthyCatalog(link.linkFor(BOX_LIVE)), true, '[] is a complete answer, not a missing one');

  assert.equal((await catalog.refreshAll(deps)).skipped, 1);
  assert.equal(listsOn(socket).length, 1, 'still ONE `list`: an empty box is not re-asked every tick');
  teardown();
});

test('the admission predicate is checked FIRST — a revocation wins over a healthy subscription', async () => {
  const h = sweepHarness();
  await firstAmbientTick({ ...h.deps }, [{ id: 'box-1' }]); // unrestricted sweep: the baseline IS healthy
  assert.equal(link.hasHealthyCatalog(link.linkFor(BOX_LIVE)), true);
  // The scope resolves (call 1 admits); every later read refuses — call 2 is the reconciler's skip
  // (before the link read/dial/hold), call 3 the dispatch re-check. The fetch stops, the watch is
  // released, and the healthy subscription is never reported as "reused" for a non-admitted target.
  let calls = 0;
  const deps = { ...h.deps, ambientTargetIds: [BOX_LIVE], isAdmittedTarget: () => { calls += 1; return calls === 1; } };
  const revoked = await catalog.refreshAll(deps);
  assert.equal(calls, 3, 'resolved once, re-checked before the hold, re-checked before the fetch');
  assert.deepEqual(revoked.results, [{ ok: false, code: 'population_not_admitted' }]);
  assert.equal(revoked.refreshed, 0);
  assert.equal(revoked.skipped, 0, 'a revoked target is never reported as reused');
  assert.equal(listsOn(FakeBoxSocket.last()).length, 1, 'and no further `list` crossed');
  teardown();
});

test('a gap resync already in flight is COALESCED by the next tick — never a second `list`', async () => {
  const h = sweepHarness();
  const deps = { ...h.deps };
  const { socket } = await firstAmbientTick(deps, [{ id: 'box-1', title: 'One' }], { listSeq: 1 });

  // A delta naming a base this link never held: the adapter asks for the burst ONCE and marks the gap.
  socket.frame({ type: 'sessions-delta', restoring: false, listSeq: 9, baseSeq: 8, upsert: [], remove: [], order: [] });
  assert.equal(listsOn(socket).length, 2, 'the gap itself sent exactly one `list`');
  assert.equal(link.hasHealthyCatalog(link.linkFor(BOX_LIVE)), false, 'a known gap invalidates the baseline in hand');

  // The sweep tick that lands behind that gap joins the request already in flight.
  const tick = catalog.refreshAll(deps);
  assert.equal(listsOn(socket).length, 2, 'the tick coalesces: no third `list` for the same gap');
  socket.frame({ type: 'sessions', sessions: [{ id: 'box-1', title: 'One (resynced)' }], listSeq: 10 });
  const result = await tick;
  assert.equal(result.refreshed, 1, 'the coalesced request is settled by the resync reply');
  assert.equal(result.skipped, 0);
  assert.equal(listsOn(socket).length, 2, 'two `list` frames in total — no burst');
  assert.equal(link.hasHealthyCatalog(link.linkFor(BOX_LIVE)), true, 'the full reply re-baselines the subscription');
  teardown();
});

test('a replaced socket is not a healthy subscription — the next tick re-baselines on the new one', async () => {
  const h = sweepHarness();
  const deps = { ...h.deps };
  // Record every timeout the link arms (delay + live/cleared set), so this test fires the ONE it
  // means — the reconnect backoff — by its DELAY, and can still assert what else is armed.
  const armed = [];
  const live = new Map();
  const innerSetTimeout = deps.setTimeoutFn;
  const innerClearTimeout = deps.clearTimeoutFn;
  deps.setTimeoutFn = (fn, ms) => { const id = innerSetTimeout(fn, ms); armed.push({ ms, id, fire: fn }); live.set(id, ms); return id; };
  deps.clearTimeoutFn = (id) => { live.delete(id); return innerClearTimeout(id); };
  const liveDelays = () => [...live.values()];
  const fireByDelay = (ms) => {
    const timer = armed.filter((entry) => entry.ms === ms).pop();
    assert.ok(timer, `a ${ms} ms timeout was armed`);
    live.delete(timer.id);
    timer.fire();
  };
  const { socket } = await firstAmbientTick(deps, [{ id: 'box-1', title: 'One' }], { listSeq: 1 });
  const control = link.linkFor(BOX_LIVE);
  assert.equal(link.hasHealthyCatalog(control), true);

  socket.close(); // the transport drops: the close handler runs synchronously
  assert.equal(link.hasHealthyCatalog(control), false, 'a link with no live socket is not healthy');
  // The reply released the REQUEST's catalog user, but this link also holds the sweep's standing watch,
  // so the 60 s idle close is correctly NOT armed — the dead socket contributes only the
  // reconnect delay. What must NOT be armed is the request's own deadline: settling it CLEARS that
  // timer instead of leaking it into the next life.
  assert.equal(control.catalogWatched, true, 'the sweep took the standing watch on this reachable machine');
  assert.deepEqual(liveDelays(), [250], 'only the reconnect backoff is live — no idle close under a watch');
  assert.equal(armed.filter((entry) => entry.ms === 250).length, 1, 'exactly ONE reconnect backoff');
  assert.equal(liveDelays().includes(link.CATALOG_TIMEOUT_MS), false,
    'the settled request\'s own deadline was CLEARED, never left to fire');

  const windowTick = catalog.refreshAll(deps); // a sweep landing inside the backoff window
  fireByDelay(250); // the reconnect dial, never the 60 s idle close
  const reconnectSocket = FakeBoxSocket.last();
  assert.notEqual(reconnectSocket, socket, 'the reconnect dials a NEW socket');
  assert.equal(liveDelays().includes(link.CATALOG_TIMEOUT_MS), false,
    'the abandoned request\'s deadline is gone before the new generation starts');
  reconnectSocket.hello();
  assert.equal(link.hasHealthyCatalog(control), false,
    'ready again, but the baseline in hand is the PREVIOUS connection\'s — never called healthy');
  assert.equal(listsOn(reconnectSocket).length, 1, 'the connect-time hook asks on THIS connection');

  const resync = catalog.refreshAll(deps); // lands while that request is in flight
  assert.equal(listsOn(reconnectSocket).length, 1, 'and the tick coalesces onto it: still ONE `list`');
  reconnectSocket.frame({ type: 'sessions', sessions: [{ id: 'box-1', title: 'One (new link)' }], listSeq: 1 });
  const result = await resync;
  assert.equal(result.refreshed, 1, 'the coalesced request is settled by that one reply');
  assert.equal(result.skipped, 0);
  assert.equal(link.hasHealthyCatalog(control), true, 'the re-baselined generation is healthy');
  assert.deepEqual([...catalog.catalogSessionIds(BOX_LIVE)], ['box-1'], 'the new connection\'s rows are what it holds');

  // The request bound to the DEAD socket was failed, never left hanging for the new connection to answer.
  const windowResult = await windowTick;
  assert.deepEqual(windowResult.results, [{ ok: false, code: 'machine_unreachable', error: 'link_gone' }]);
  assert.equal(windowResult.refreshed, 0);
  teardown();
});

test('an explicit fetchCatalog is never served from a healthy subscription', async () => {
  const h = sweepHarness();
  const deps = { ...h.deps };
  const { socket } = await firstAmbientTick(deps, [{ id: 'box-1', title: 'One' }]);
  assert.equal(link.hasHealthyCatalog(link.linkFor(BOX_LIVE)), true);

  // A create / kill / ownership re-check needs the box's CURRENT list, so it always asks.
  const explicit = catalog.fetchCatalog(BOX_LIVE, deps);
  assert.equal(listsOn(socket).length, 2, 'the explicit request sends its OWN `list`');
  socket.frame({ type: 'sessions', sessions: [{ id: 'box-1', title: 'One' }, { id: 'box-2', title: 'Two' }] });
  const result = await explicit;
  assert.equal(result.ok, true, 'the reply is real rows, not a cached answer');
  assert.equal(result.rowCount, 2);
  assert.equal(result.fetchedAt, 1000, 'and it carries the reply\'s own clock');
  assert.deepEqual([...catalog.catalogSessionIds(BOX_LIVE)].sort(), ['box-1', 'box-2']);
  teardown();
});

test('a box delta updates the cache exactly, and the next tick still reuses the subscription', async () => {
  const h = sweepHarness();
  const deps = { ...h.deps };
  const { socket } = await firstAmbientTick(deps, [{ id: 'box-1', title: 'One' }], { listSeq: 1 });

  socket.frame({
    type: 'sessions-delta', restoring: false, listSeq: 2, baseSeq: 1,
    upsert: [{ id: 'box-2', title: 'Two' }], remove: [], order: ['box-1', 'box-2'],
  });
  assert.deepEqual([...catalog.catalogSessionIds(BOX_LIVE)].sort(), ['box-1', 'box-2'],
    'the delta reached the cache as the full row set');
  assert.equal(listsOn(socket).length, 1, 'an applied delta asks for no `list`');

  const tick = await catalog.refreshAll(deps);
  assert.equal(tick.skipped, 1, 'a box delta never invalidates a healthy subscription');
  assert.equal(listsOn(socket).length, 1);
  teardown();
});

// ---------------------------------------------------------------------------------------------
// The scoped ambient SWEEP — the scope is resolved FIRST, and it is the whole bound on dialling, watching and
// fetching. `[]` is ZERO; only the admitted targets are touched; a revocation that lands after the
// scope was captured releases the watch it had taken and starts no new I/O.
// ---------------------------------------------------------------------------------------------

/** The 100-row shape the acceptance criterion names: every row ENABLED and `reachable`. */
function manyMachines(count) {
  const rows = [];
  for (let index = 0; index < count; index += 1) {
    rows.push(machineFixture({ instanceId: `sweep-box-${String(index).padStart(3, '0')}` }));
  }
  return rows;
}

test('100 enabled+reachable rows with an EMPTY admitted scope dial, watch and fetch NOTHING', async () => {
  const h = sweepHarness({ machines: manyMachines(100) });

  const result = await catalog.refreshAll({ ...h.deps, ambientTargetIds: [], isAdmittedTarget: () => true });

  assert.equal(FakeBoxSocket.instances.length, 0, 'ZERO dials: not one socket was opened');
  assert.equal(allLists(), 0, 'ZERO `list` frames crossed');
  assert.equal(catalogWatch.counters().fetches.sweep, 0, 'ZERO fetches were counted');
  assert.equal(catalogWatch.counters().watches.held, 0, 'and no standing watch was taken');
  assert.deepEqual(result, { ok: true, refreshed: 0, skipped: 0 },
    'an empty scope is a silent no-op, exactly like a single-machine install');
  teardown();
});

test('only the ADMITTED target is dialled, watched and fetched', async () => {
  const A = 'sweep-a';
  const machines = [machineFixture({ instanceId: A }), machineFixture({ instanceId: 'sweep-b' }), machineFixture({ instanceId: 'sweep-c' })];
  const h = sweepHarness({ machines });
  const deps = { ...h.deps, ambientTargetIds: [A], isAdmittedTarget: (id) => id === A };

  const { result } = await firstAmbientTick(deps, [{ id: 'box-1', title: 'One' }]);

  assert.equal(FakeBoxSocket.instances.length, 1, 'exactly ONE dial for three enabled+reachable rows');
  assert.equal(result.refreshed, 1, 'and exactly one fetch');
  assert.equal(catalog.catalogFor(A).ok, true, 'A delivered its list');
  assert.equal(catalog.catalogFor('sweep-b'), null, 'B was never asked');
  assert.equal(catalog.catalogFor('sweep-c'), null, 'C was never asked');
  assert.equal(link.linkFor(A).catalogWatched, true, 'A holds the standing watch');
  assert.equal(link.linkFor('sweep-b'), null, 'B has no link at all');
  teardown();
});

test('a revocation after the scope was captured releases the watch and starts no new I/O', async () => {
  const A = 'sweep-a';
  const machines = [machineFixture({ instanceId: A }), machineFixture({ instanceId: 'sweep-b' })];
  const h = sweepHarness({ machines });
  // Tick 1: A is admitted, so it is dialled, watched and fetched once.
  await firstAmbientTick({ ...h.deps, ambientTargetIds: [A], isAdmittedTarget: () => true }, [{ id: 'box-1', title: 'One' }]);
  const openA = link.linkFor(A);
  assert.equal(openA.catalogWatched, true, 'tick 1 took the watch on A');
  assert.equal(FakeBoxSocket.instances.length, 1, 'tick 1 dialled A');
  const listsBefore = allLists();

  // Tick 2: the scope still NAMES A, but the live admission is revoked (call 1 admits, as the scope
  // resolution saw it; every later re-read refuses).
  let calls = 0;
  const revoked = await catalog.refreshAll({
    ...h.deps, ambientTargetIds: [A], isAdmittedTarget: () => { calls += 1; return calls === 1; },
  });

  assert.equal(FakeBoxSocket.instances.length, 1, 'no new dial');
  assert.equal(allLists(), listsBefore, 'no new `list` frame');
  assert.equal(openA.catalogWatched, false, 'the watch taken on tick 1 was RELEASED');
  assert.equal(openA.catalogUsers, 0, 'and its catalog user with it — never negative');
  assert.deepEqual(revoked.results, [{ ok: false, code: 'population_not_admitted' }]);
  assert.equal(revoked.refreshed, 0, 'a revoked target is never reported as refreshed');
  assert.equal(revoked.skipped, 0, 'nor as reused');
  teardown();
});

test('a revocation immediately before the HOLD releases the watch and never touches another user', async () => {
  const A = 'sweep-a';
  const h = sweepHarness({ machines: [machineFixture({ instanceId: A })] });
  await firstAmbientTick({ ...h.deps, ambientTargetIds: [A], isAdmittedTarget: () => true }, [{ id: 'box-1', title: 'One' }]);
  const openA = link.linkFor(A);
  assert.equal(openA.catalogWatched, true, 'tick 1 dialled A and took its watch');
  // An UNRELATED user of the same control link (the mesh's bridge op).
  const releaseBridge = link.holdPurpose(openA, 'bridge', h.deps);
  const listsBefore = allLists();

  // Tick 2: the scope names A and the resolution admits it, but the re-reads inside the reconciler
  // refuse before the HOLD (call 1 = scope resolution, 2 = the loop's skip, 3 = before the dial,
  // 4 = immediately before the hold).
  let calls = 0;
  const revoked = await catalog.refreshAll({
    ...h.deps, ambientTargetIds: [A], isAdmittedTarget: () => { calls += 1; return calls <= 3; },
  });

  assert.ok(calls >= 4, `the pre-hold re-read ran (predicate reads: ${calls})`);
  assert.equal(FakeBoxSocket.instances.length, 1, 'no new dial');
  assert.equal(allLists(), listsBefore, 'no refetch');
  assert.equal(openA.catalogWatched, false, 'the catalog watch it held is released on this tick');
  assert.equal(openA.catalogUsers, 0, 'without leaking its catalog user');
  assert.equal(openA.purposeUsers, 1, 'the unrelated bridge hold is untouched');
  assert.equal(openA.closed, false, 'and the link is NOT force-closed');
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [], 'a live purpose still keeps the 60 s idle close off');
  assert.deepEqual(revoked.results, [{ ok: false, code: 'population_not_admitted' }]);
  assert.equal(revoked.refreshed, 0);
  assert.equal(releaseBridge(), true, 'the bridge release is still the mesh\'s to make');
  teardown();
});

// ---------------------------------------------------------------------------------------------
// The SCOPE RESOLUTION fails closed. Only an OMITTED selector keeps the legacy unrestricted
// contract; a PRESENT selector that cannot be resolved (the injected helper missing, throwing, or
// answering a non-array) is ZERO targets — never "all". The catalog's wrapper re-injects its own
// helpers, so these are driven at the watch module's own seam (`refreshScoped`), which is where the
// helper is consumed.
// ---------------------------------------------------------------------------------------------

/** The watch module's own deps (the catalog's `_watchDeps(d)` shape), with room to fault ONE helper. */
function scopedDeps(machines, overrides = {}) {
  const h = sweepHarness({ machines });
  return {
    ...h.deps,
    link,
    enabledMachines: () => machines,
    machineRows: () => machines,
    catalogFor: (id) => catalog.catalogFor(id),
    fetchCatalog: (row, d, opts) => catalog.fetchCatalog(row, d, opts),
    notifyChanged: () => {},
    report: () => {},
    ...overrides,
  };
}

test('a PRESENT selector whose resolver is MISSING is zero I/O, never a fleet-wide sweep', async () => {
  const A = 'sweep-a';
  const deps = scopedDeps([machineFixture({ instanceId: A })], { ambientTargetIds: [A], resolveAmbientTargetIds: undefined });

  const result = await catalogWatch.refreshScoped(deps);

  assert.equal(FakeBoxSocket.instances.length, 0, 'ZERO dials');
  assert.equal(allLists(), 0, 'ZERO `list` frames');
  assert.equal(catalogWatch.counters().fetches.sweep, 0, 'ZERO fetches');
  assert.equal(catalogWatch.counters().watches.held, 0, 'ZERO watches');
  assert.deepEqual(result, { ok: true, refreshed: 0, skipped: 0 });
  teardown();
});

test('a PRESENT selector whose resolver THROWS is zero I/O (fail closed), not unrestricted', async () => {
  const A = 'sweep-a';
  const deps = scopedDeps([machineFixture({ instanceId: A })], {
    ambientTargetIds: [A], resolveAmbientTargetIds: () => { throw new Error('scope_fault'); },
  });

  const result = await catalogWatch.refreshScoped(deps);

  assert.equal(FakeBoxSocket.instances.length, 0, 'a throwing resolver never widens the sweep');
  assert.equal(allLists(), 0);
  assert.deepEqual(result, { ok: true, refreshed: 0, skipped: 0 });
  teardown();
});

test('a PRESENT selector whose resolver answers a non-array is zero I/O (fail closed)', async () => {
  const A = 'sweep-a';
  const deps = scopedDeps([machineFixture({ instanceId: A })], { ambientTargetIds: [A], resolveAmbientTargetIds: () => 'not-an-array' });

  const result = await catalogWatch.refreshScoped(deps);

  assert.equal(FakeBoxSocket.instances.length, 0);
  assert.equal(allLists(), 0);
  assert.deepEqual(result, { ok: true, refreshed: 0, skipped: 0 });
  teardown();
});

test('an OMITTED selector keeps the legacy unscoped sweep — the resolver is never consulted', async () => {
  const deps = scopedDeps([machineFixture({ instanceId: 'sweep-a' })], {
    resolveAmbientTargetIds: () => { throw new Error('must not be called without a selector'); },
  });

  const tick = catalogWatch.refreshScoped(deps);
  const socket = FakeBoxSocket.last();
  assert.ok(socket, 'an omitted selector still dials the reachable machine');
  socket.hello();
  socket.frame({ type: 'sessions', sessions: [{ id: 'box-1' }], listSeq: 1 });

  const result = await tick;
  assert.equal(result.refreshed, 1, 'the legacy contract is preserved');
  assert.equal(FakeBoxSocket.instances.length, 1);
  teardown();
});

// =============================================================================================
// Link quality: an 'unknown' box keeps its LIVE rows unless its link tier is down, and the
// replayed inbound-silence sequence parks nothing. The estimator is fed through lib/link-quality-wiring.js (the
// relay's own call sites) on an injected clock; no socket, no timer.
// =============================================================================================

const registryLq = require('../lib/machine-registry');
const lq = require('../lib/link-quality');
const lqWiring = require('../lib/link-quality-wiring');

function lqOn(t) {
  const prev = process.env.CTM_LINK_QUALITY_ADAPT;
  process.env.CTM_LINK_QUALITY_ADAPT = '1';
  lq._resetForTests();
  lqWiring._resetForTests();
  t.after(() => {
    if (prev === undefined) delete process.env.CTM_LINK_QUALITY_ADAPT; else process.env.CTM_LINK_QUALITY_ADAPT = prev;
    lq._resetForTests();
    lqWiring._resetForTests();
    catalog._resetForTests();
    registryLq._resetMachineRegistryStateForTests();
  });
}

const parked = (rows) => rows.filter((row) => row.parkReason === 'remote-mirror' || row.lifecycleState === 'parked');

test('a poor-tier box at health unknown returns LIVE rows; a down box returns the mirror rows as today', async (t) => {
  lqOn(t);
  const clock = { t: 1_000_000 };
  const link = { machineInstanceId: M1, kind: 'viewer', generation: 1, attempts: 0 };
  const linkDeps = { now: () => clock.t };
  const machines = [machineRow(M1)];
  const deps = depsFor({ machines, rowsByMachine: { [M1]: [{ id: 'box-a-sess', label: 'sa-remote', type: 'pty', status: 'running' }] } });
  catalog._resetForTests();
  catalog.configure(deps);
  assert.equal((await catalog.fetchCatalog(M1, deps)).ok, true);

  lqWiring.noteInbound(link, Buffer.from('hello'), linkDeps);
  lqWiring.noteHello(link, linkDeps);
  lq.forMachine(M1, linkDeps).observeRtt(2500, { generation: 1, currentGeneration: 1 }); // rto 7500 -> poor
  assert.equal(lq.peek(M1).tier(), 'poor');
  machines[0] = machineRow(M1, { health: 'unknown' });
  let rows = catalog.remoteRows(deps);
  assert.deepEqual(rows.map((row) => row.id), ['box-a-sess']);
  assert.deepEqual(parked(rows), [], 'poor is not down: no parkReason remote-mirror, no parked lifecycle');
  assert.equal(rows[0].status, 'running', 'the live status stands');
  assert.equal(rows[0].machineHealth, 'unknown');

  clock.t += 45_000; // 45 s with no inbound on the open link: dead -> down
  assert.equal(lq.peek(M1).tier(), 'down');
  rows = catalog.remoteRows(deps);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].parkReason, 'remote-mirror', 'down parks the rows exactly as today');
  assert.equal(rows[0].lifecycleState, 'parked');

  process.env.CTM_LINK_QUALITY_ADAPT = '0';
  lq._resetForTests();
  lqWiring._resetForTests();
  rows = catalog.remoteRows(deps);
  assert.equal(rows[0].parkReason, 'remote-mirror', 'flag OFF: unknown parks, as today');
});

test('replaying a long inbound-silence sequence parks ZERO box-a rows', async (t) => {
  lqOn(t);
  // A series of inbound SILENCES (s) on a link that is no longer torn down. While the box keeps
  // answering the 15 s heartbeat, a pong lands every 15 s even inside the longest one; every HTTP
  // manifest probe FAILS throughout.
  const SILENCES = [[0, 2.6], [7, 3.1], [20, 3.4], [224, 5.2], [236, 12.1], [253, 9.8], [279, 1.9], [327, 4.4], [342, 11.0],
    [392, 176.4], [636, 20.1], [784, 16.2], [805, 13.3], [823, 2.2]];
  const T = 1_794_000_000_000;
  const clock = { t: T };
  const fakeDb = {
    rows: new Map([[M1, { instanceId: M1, displayName: 'box-b', url: 'http://127.0.0.1:9/box-a', memdaUrl: '', enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T }]]),
    listMachineRows() { return [...this.rows.values()].map((row) => ({ ...row })); },
    recordMachineProbe(id, patch) { const row = this.rows.get(id); this.rows.set(id, { ...row, health: String(patch.health || row.health), healthDetail: String(patch.healthDetail || ''), lastSeenAt: Number(patch.lastSeenAt ?? row.lastSeenAt) || 0 }); return 1; },
  };
  const regDeps = { db: fakeDb, now: () => clock.t, lastResumeAt: () => 0, healthTransitions: { append: () => {} }, awayPathProxyExists: false };
  const failingFetch = async () => { throw new Error('probe timed out'); };
  const machines = [machineRow(M1)];
  const deps = depsFor({ machines, rowsByMachine: { [M1]: [{ id: 'sa-remote', label: 'sa-remote', type: 'pty', status: 'running' }] } });
  catalog._resetForTests();
  catalog.configure(deps);
  assert.equal((await catalog.fetchCatalog(M1, deps)).ok, true);
  const link = { machineInstanceId: M1, kind: 'viewer', generation: 1, attempts: 0 };
  const linkDeps = { now: () => clock.t };
  lqWiring.noteInbound(link, Buffer.from('hello'), linkDeps);
  lqWiring.noteHello(link, linkDeps);

  const silent = (s) => SILENCES.some(([at, dur]) => s >= at && s < at + dur);
  let parkedSeen = 0;
  const healths = new Set();
  for (let s = 1; s <= 13 * 60 + 30; s += 1) {
    clock.t = T + s * 1000;
    if (!silent(s)) lqWiring.noteInbound(link, Buffer.from('frame'), linkDeps);
    if (s % 15 === 0) lqWiring.notePongInbound(link, linkDeps); // the heartbeat's pong
    if (s % 10 === 0) await registryLq.probeMachinesOnce({ fetchImpl: failingFetch }, regDeps);
    const health = fakeDb.rows.get(M1).health;
    healths.add(health);
    machines[0] = machineRow(M1, { health });
    parkedSeen += parked(catalog.remoteRows(deps)).length;
  }
  assert.equal(parkedSeen, 0, 'zero box-a rows ever transitioned to parked');
  assert.deepEqual([...healths], ['reachable'], 'the registry never left reachable while the link delivered');
});
