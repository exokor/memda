'use strict';

// The hub-side fleet fseventsd watch.
//
// The scenario this pins: a box can sit `degraded` while its fseventsd footprint grows without
// bound, and the hub never knows — the monitor's only alert is a desktop
// notification on the box itself, and nobody is looking at that screen.
//
// Everything is injected: fake `fetchImpl` (objects with `ok`/`status`/`json()`), fake
// `peerHeadersFor`, `notify`, `isLeader`, `now` and `readLogTail`, plus a temp `logPath` under
// `fs.mkdtempSync(os.tmpdir())` cleaned in `after`. No real network, no osascript.
//
// SCOPE: this watch is AMBIENT population work, so a round only ever dials a peer the CALLER
// explicitly admitted. `makeWatch` therefore admits its own fixtures by name — there is no unscoped
// default in the production module to fall back on, and a test that wants to prove "zero dials" says
// so with an explicitly absent/empty selector.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const watchLib = require('../lib/fleet-fsevents-watch.js');
const { planPopulation } = require('../lib/fleet-population-policy');

const MINUTE = 60_000;
const T0 = Date.parse('2026-11-06T08:00:00.000Z');

const tmpRoots = [];
function makeTmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

after(() => {
  for (const dir of tmpRoots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* expected: a temp fixture dir a test already removed must not fail teardown */
    }
  }
});

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

function remoteRows(file) {
  return readJsonl(file).filter((row) => row.kind === 'remote-health');
}

function jsonOk(body) {
  return { ok: true, status: 200, json: async () => body };
}

/**
 * A causal barrier with no timer in it: a test resolves it at a KNOWN point (when the box's GET has
 * been issued), so "the round is parked inside box-a" is an observed fact rather than a delay.
 */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// `respond(url, index)` returns a response-like object, or `{ reject }` to fail the transport.
function makeFetch(respond) {
  const calls = [];
  const impl = async (url, options) => {
    calls.push({ url, options });
    const answer = respond(url, calls.length - 1);
    if (answer && answer.reject) throw answer.reject;
    return answer;
  };
  impl.calls = calls;
  return impl;
}

const MACHINE_A = { instanceId: 'box-a', displayName: 'Box A', enabled: true, transport: 'http', url: 'http://box-a:3000' };
const MACHINE_B = { instanceId: 'box-b', displayName: 'Box B', enabled: true, transport: 'http', url: 'http://box-b:3000' };
const MACHINE_C = { instanceId: 'box-c', displayName: 'Box C', enabled: true, transport: 'http', url: 'http://box-c:3000' };

// The exact degraded row shape a box serves.
const DEGRADED_BODY = {
  kind: 'health',
  state: 'degraded',
  reason: 'overflow-line',
  footprintBytes: 56_908_316_672,
  fseventsdPid: 53546,
  at: 1_794_034_376_834,
};
const HEALTHY_BODY_B = { state: 'healthy', fseventsdPid: 5, footprintBytes: 20_000_000 };

/**
 * A fully-injected watch. `readLogTail` genuinely reads `logPath` so the rehydrate path replays the
 * rows the watch itself appended.
 *
 * `admits` is the LIVE admitted-target list this watch's scope resolves to (its own fixtures by
 * default), `leaderRef` lets a test demote the local role mid-round, and `isLeader` replaces the role
 * source entirely (a test that needs the ROLE CALL ITSELF to park mid-round). `sweepOnce` returns the
 * module's own round promise, so a test can assert the SINGLE-FLIGHT identity of two calls.
 */
function makeWatch({
  fetchImpl,
  nowRef = { value: T0 },
  logPath,
  leaderRef = { value: true },
  isLeader = null,
  notify = null,
  readLogTail = null,
  peerHeadersFor = null,
  admits = ['box-a', 'box-b'],
} = {}) {
  const notifies = [];
  const admitted = Array.isArray(admits) ? admits.slice() : [];
  const inner = watchLib.createFleetFsEventsWatch({
    fetchImpl,
    peerHeadersFor: peerHeadersFor || (() => ({ authorization: 'Bearer test-secret' })),
    notify: notify || ((title, body) => { notifies.push({ title, body }); }),
    logPath,
    readLogTail: readLogTail || (async (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '')),
    now: () => nowRef.value,
    isLeader: isLeader || (async () => leaderRef.value),
    env: {},
    dataDir: '/tmp/ctm-fleet-fsev-watch-does-not-exist',
  });
  const watch = {
    // The caller's own admission is the scope, passed on EVERY call (never captured at construction).
    sweepOnce: (args = {}) => inner.sweepOnce({
      selfInstanceId: undefined,
      ambientTargetIds: () => admitted.slice(),
      isAdmittedTarget: (id) => admitted.includes(String(id)),
      ...args,
    }),
    snapshot: () => inner.snapshot(),
  };
  return { watch, notifies, nowRef, admitted };
}

function tmpLogPath(prefix) {
  return path.join(makeTmpDir(prefix), 'host-fseventsd.jsonl');
}

test('a degraded box pages the hub once and appends exactly one row', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-a-');
  const fetchImpl = makeFetch((url) => (url.includes('box-a') ? jsonOk(DEGRADED_BODY) : jsonOk(HEALTHY_BODY_B)));
  const { watch, notifies } = makeWatch({ fetchImpl, logPath });

  const rows = await watch.sweepOnce({ machines: [MACHINE_A, MACHINE_B] });

  assert.equal(fetchImpl.calls.length, 2, 'both enabled machines are read');
  assert.match(fetchImpl.calls[0].url, /^http:\/\/box-a:3000\/api\/host\/fsevents-health$/);
  assert.equal(fetchImpl.calls[0].options.headers.Accept, 'application/json');
  assert.equal(fetchImpl.calls[0].options.headers.authorization, 'Bearer test-secret', 'the peer credential is merged');

  const health = remoteRows(logPath);
  assert.equal(health.length, 1, 'exactly one remote-health row (A)');
  assert.deepEqual(
    { kind: health[0].kind, machineId: health[0].machineId, machine: health[0].machine, state: health[0].state, reason: health[0].reason, footprintBytes: health[0].footprintBytes, fseventsdPid: health[0].fseventsdPid },
    { kind: 'remote-health', machineId: 'box-a', machine: 'Box A', state: 'degraded', reason: 'overflow-line', footprintBytes: 56_908_316_672, fseventsdPid: 53546 },
  );
  assert.deepEqual(rows, [health[0]], 'the sweep reports the row it appended');

  assert.equal(notifies.length, 1, 'one page');
  assert.match(notifies[0].title, /Box A/);
  assert.ok(notifies[0].body.includes('sudo kill -TERM $(pgrep -x fseventsd)'), 'the remedy is named verbatim');
  assert.ok(notifies[0].body.includes('54272 MB'), `rounded MB of the given footprint; body=${notifies[0].body}`);
});

test('a steady degraded state appends nothing, and a rehydrated watch does not re-page', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-b-');
  const nowRef = { value: T0 };
  const fetchImpl = makeFetch((url) => (url.includes('box-a') ? jsonOk(DEGRADED_BODY) : jsonOk(HEALTHY_BODY_B)));
  const { watch, notifies } = makeWatch({ fetchImpl, logPath, nowRef });

  await watch.sweepOnce({ machines: [MACHINE_A, MACHINE_B] });
  assert.equal(remoteRows(logPath).length, 1);
  assert.equal(notifies.length, 1);

  // A second round, 11 min later, same answers: steady state.
  nowRef.value = T0 + 11 * MINUTE;
  const rows2 = await watch.sweepOnce({ machines: [MACHINE_A, MACHINE_B] });
  assert.deepEqual(rows2, []);
  assert.equal(notifies.length, 1, 'a steady degraded state does not re-page');
  assert.equal(remoteRows(logPath).length, 1, 'a steady degraded state appends nothing');

  // A NEW watch over the same logPath: rehydrate must restore the degraded state and page memory.
  const nowRef2 = { value: T0 + 20 * MINUTE };
  const fetchImpl2 = makeFetch((url) => (url.includes('box-a') ? jsonOk(DEGRADED_BODY) : jsonOk(HEALTHY_BODY_B)));
  const { watch: watch2, notifies: notifies2 } = makeWatch({ fetchImpl: fetchImpl2, logPath, nowRef: nowRef2 });
  const rows3 = await watch2.sweepOnce({ machines: [MACHINE_A, MACHINE_B] });

  assert.deepEqual(rows3, []);
  assert.equal(notifies2.length, 0, 'rehydrate remembered the page for this box pid');
  assert.equal(remoteRows(logPath).length, 1, 'no new row after rehydrate');
  assert.equal(watch2.snapshot()['box-a'].state, 'degraded');
});

test('an unreachable answer writes no row, does not notify and leaves the state unchanged', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-c-');
  const nowRef = { value: T0 };
  let mode = 'degraded';
  const fetchImpl = makeFetch(() => {
    if (mode === 'degraded') return jsonOk(DEGRADED_BODY);
    if (mode === 'reject') return { reject: new Error('ECONNREFUSED') };
    if (mode === '404') return { ok: false, status: 404, json: async () => ({ error: 'fsevents_monitor_off' }) };
    if (mode === 'badjson') return { ok: true, status: 200, json: async () => { throw new Error('not json'); } };
    return jsonOk({}); // 'empty'
  });
  const { watch, notifies } = makeWatch({ fetchImpl, logPath, nowRef });

  await watch.sweepOnce({ machines: [MACHINE_A] });
  assert.equal(remoteRows(logPath).length, 1);
  assert.equal(notifies.length, 1);

  for (const next of ['reject', '404', 'badjson', 'empty']) {
    mode = next;
    nowRef.value += 11 * MINUTE;
    const rows = await watch.sweepOnce({ machines: [MACHINE_A] });
    assert.deepEqual(rows, [], `${next}: no row is reported`);
    assert.equal(remoteRows(logPath).length, 1, `${next}: no row is appended`);
    assert.equal(notifies.length, 1, `${next}: no notification`);
    const snapshot = watch.snapshot()['box-a'];
    assert.equal(snapshot.state, 'degraded', `${next}: the previous state is unchanged`);
    assert.equal(snapshot.reachable, false, `${next}: the box is recorded unreachable`);
  }
});

test('degraded -> healthy appends one healthy row and never notifies', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-d-');
  const nowRef = { value: T0 };
  let mode = 'degraded';
  const fetchImpl = makeFetch(() => (mode === 'degraded' ? jsonOk(DEGRADED_BODY) : jsonOk(HEALTHY_BODY_B)));
  const { watch, notifies } = makeWatch({ fetchImpl, logPath, nowRef });

  await watch.sweepOnce({ machines: [MACHINE_A] });
  assert.equal(notifies.length, 1);

  mode = 'healthy';
  nowRef.value += 11 * MINUTE;
  const rows = await watch.sweepOnce({ machines: [MACHINE_A] });

  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'healthy');
  assert.equal(rows[0].machineId, 'box-a');

  const health = remoteRows(logPath);
  assert.equal(health.length, 2);
  assert.equal(health[1].state, 'healthy');
  assert.equal(notifies.length, 1, 'recovery never pages');
  assert.equal(watch.snapshot()['box-a'].state, 'healthy');
});

test('a NEW degraded fseventsd pid on the same box pages again; the same pid does not', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-i-');
  const nowRef = { value: T0 };
  let body = DEGRADED_BODY;
  const fetchImpl = makeFetch(() => jsonOk(body));
  const { watch, notifies } = makeWatch({ fetchImpl, logPath, nowRef });

  await watch.sweepOnce({ machines: [MACHINE_A] });
  nowRef.value += 11 * MINUTE;
  await watch.sweepOnce({ machines: [MACHINE_A] });
  assert.equal(notifies.length, 1, 'the same degraded pid pages once');

  body = { ...DEGRADED_BODY, fseventsdPid: DEGRADED_BODY.fseventsdPid + 1, reason: 'runaway' };
  nowRef.value += 11 * MINUTE;
  const rows = await watch.sweepOnce({ machines: [MACHINE_A] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].fseventsdPid, DEGRADED_BODY.fseventsdPid + 1);
  assert.equal(notifies.length, 2, 'a new degraded pid is a new page');
});

test('a follower never fetches, and a round inside 10 min never fetches', async () => {
  // (1) isLeader -> false.
  const logPath1 = tmpLogPath('ctm-fleet-fsev-e1-');
  const followerFetch = makeFetch(() => jsonOk(DEGRADED_BODY));
  const { watch: follower } = makeWatch({ fetchImpl: followerFetch, logPath: logPath1, leaderRef: { value: false } });
  const rows = await follower.sweepOnce({ machines: [MACHINE_A, MACHINE_B] });
  assert.deepEqual(rows, []);
  assert.equal(followerFetch.calls.length, 0, 'a follower fetches nothing');

  // (2) two rounds inside FLEET_FSEVENTS_MIN_INTERVAL_MS.
  const logPath2 = tmpLogPath('ctm-fleet-fsev-e2-');
  const nowRef = { value: T0 };
  const leaderFetch = makeFetch(() => jsonOk(HEALTHY_BODY_B));
  const { watch: leader } = makeWatch({ fetchImpl: leaderFetch, logPath: logPath2, nowRef });
  await leader.sweepOnce({ machines: [MACHINE_A, MACHINE_B] });
  assert.equal(leaderFetch.calls.length, 2);

  nowRef.value = T0 + 5 * MINUTE; // < 10 min
  const rows2 = await leader.sweepOnce({ machines: [MACHINE_A, MACHINE_B] });
  assert.deepEqual(rows2, []);
  assert.equal(leaderFetch.calls.length, 2, 'the second round inside 10 min fetches nothing');
});

test('disabled, reach-transport and url-less machines are never fetched', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-f-');
  const fetchImpl = makeFetch((url) => (url.includes('box-a') ? jsonOk(DEGRADED_BODY) : jsonOk(HEALTHY_BODY_B)));
  // Every fixture here is ADMITTED, so what drops the three extra rows is the enabled/reach/url filter
  // itself — not the scope (which is proven separately below).
  const { watch } = makeWatch({ fetchImpl, logPath, admits: ['box-a', 'box-off', 'box-reach', 'box-nourl'] });

  const machines = [
    MACHINE_A,
    { instanceId: 'box-off', displayName: 'Off', enabled: false, transport: 'http', url: 'http://box-off:3000' },
    { instanceId: 'box-reach', displayName: 'Reach', enabled: true, transport: 'reach', url: 'http://box-reach:3000' },
    { instanceId: 'box-nourl', displayName: 'NoUrl', enabled: true, transport: 'http' },
    null,
  ];
  await watch.sweepOnce({ machines });

  assert.equal(fetchImpl.calls.length, 1, 'only the enabled http machine with a url is read');
  assert.match(fetchImpl.calls[0].url, /box-a:3000/);
  const snapshot = watch.snapshot();
  assert.equal(snapshot['box-a'].state, 'degraded');
  assert.equal(snapshot['box-off'], undefined);
  assert.equal(snapshot['box-reach'], undefined);
  assert.equal(snapshot['box-nourl'], undefined);
});

test('defaultReadLogTail: drops the partial first line of a mid-file tail and never throws on a missing file', async () => {
  const dir = makeTmpDir('ctm-fleet-fsev-tail-');
  const file = path.join(dir, 'host-fseventsd.jsonl');
  fs.writeFileSync(file, '{"n":1,"pad":"aaaaaaaaaa"}\n{"n":2}\n{"n":3}\n');

  const tail = await watchLib.defaultReadLogTail(file, 20);
  const rows = tail.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line));
  assert.ok(rows.length >= 1 && rows.every((row) => Number.isInteger(row.n)), `no partial line survives: ${tail}`);
  assert.equal(rows[rows.length - 1].n, 3, 'the newest row is kept');

  assert.equal(await watchLib.defaultReadLogTail(path.join(dir, 'missing.jsonl'), 100), '');
});

test('a notify that throws is reported host-side but never rejects the sweep', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-g-');
  const fetchImpl = makeFetch(() => jsonOk(DEGRADED_BODY));
  const { watch } = makeWatch({
    fetchImpl,
    logPath,
    notify: () => { throw new Error('osascript missing'); },
  });

  const rows = await watch.sweepOnce({ machines: [MACHINE_A] });
  assert.equal(rows.length, 1);
  assert.equal(remoteRows(logPath).length, 1, 'the row is still written');
  assert.equal(watch.snapshot()['box-a'].state, 'degraded');
});

test('a notify that rejects is reported host-side but never rejects the sweep', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-g2-');
  const fetchImpl = makeFetch(() => jsonOk(DEGRADED_BODY));
  const { watch } = makeWatch({
    fetchImpl,
    logPath,
    notify: async () => { throw new Error('osascript async failure'); },
  });

  const rows = await watch.sweepOnce({ machines: [MACHINE_A] });
  assert.equal(rows.length, 1);
  assert.equal(remoteRows(logPath).length, 1, 'the row is still written');
});

// ---------------------------------------------------------------------------------------------
// SCOPE: this watch is AMBIENT ship-out, so the failure this file guards against is a MONITORING FANOUT, not a state
// bug. The watch used to dial every enabled non-reach row of the local registry, on the strength of
// `isLeader()` — but "this box is the `fleet-updates` coordinator" is a LOCAL per-machine fact, so k
// hubs each naming themselves produced k*N periodic GETs. The bound is the CALLER's CURRENT admissible
// population: the round is scoped to the live admitted-target selector AND its live per-target
// predicate, both REPLACED on every call, re-read on both sides of every awaited window (before each
// dispatch, after each response, and across each local append). An absent selector — or a
// missing/unusable predicate — is NOBODY.
// ---------------------------------------------------------------------------------------------

/**
 * The RAW factory with NO default scope: for the cases that must prove what an OMITTED selector (or an
 * omitted/unusable predicate) does. `makeWatch` deliberately injects a scope, which would hide it.
 */
function rawWatch({ fetchImpl, nowRef = { value: T0 }, logPath, isLeader = async () => true }) {
  return watchLib.createFleetFsEventsWatch({
    fetchImpl,
    peerHeadersFor: () => ({ authorization: 'Bearer test-secret' }),
    notify: () => {},
    logPath,
    readLogTail: async (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''),
    now: () => nowRef.value,
    isLeader,
    env: {},
    dataDir: '/tmp/ctm-fleet-fsev-watch-does-not-exist',
  });
}

const FSEVENTS_PATH = '/api/host/fsevents-health';
/** The fixed per-leg ENVELOPE this watch hands the transport (method + URL + the fixed header lines). */
function envelopeBytesOf(calls) {
  return calls.reduce((sum, call) => {
    const headers = Object.entries((call.options && call.options.headers) || {}).map(([key, value]) => `${key}: ${value}`).join('\r\n');
    return sum + Buffer.byteLength(`${call.options.method} ${call.url} HTTP/1.1\r\n${headers}\r\n\r\n`);
  }, 0);
}

test('scope: an absent/null/malformed/throwing selector — or a missing/unusable predicate — is ZERO fetches', async () => {
  const cases = [
    ['absent', { ambientTargetIds: undefined }],
    ['null', { ambientTargetIds: null }],
    ['malformed string', { ambientTargetIds: 'box-a' }],
    ['malformed Set', { ambientTargetIds: new Set(['box-a']) }],
    ['throwing getter', { ambientTargetIds: () => { throw new Error('boom'); } }],
    ['getter answering non-array', { ambientTargetIds: () => 'box-a' }],
    ['empty scope', { ambientTargetIds: () => [] }],
    ['predicate denying everyone', { ambientTargetIds: () => ['box-a', 'box-b'], isAdmittedTarget: () => false }],
    ['predicate throwing', { ambientTargetIds: () => ['box-a', 'box-b'], isAdmittedTarget: () => { throw new Error('boom'); } }],
    // An explicit id list is a SENDER's intent, never a current admission: without a usable live
    // predicate the round has no admitted population at all, so it must dial nobody.
    ['missing predicate', { ambientTargetIds: () => ['box-a', 'box-b'], isAdmittedTarget: undefined }],
    ['null predicate', { ambientTargetIds: () => ['box-a', 'box-b'], isAdmittedTarget: null }],
    ['non-function predicate', { ambientTargetIds: () => ['box-a', 'box-b'], isAdmittedTarget: 'box-a' }],
    ['object predicate', { ambientTargetIds: () => ['box-a', 'box-b'], isAdmittedTarget: {} }],
  ];
  const registry = [MACHINE_A, MACHINE_B];
  for (const [label, scope] of cases) {
    const logPath = tmpLogPath('ctm-fleet-fsev-scope-');
    const fetchImpl = makeFetch(() => jsonOk(DEGRADED_BODY));
    const { watch, notifies } = makeWatch({ fetchImpl, logPath });
    const rows = await watch.sweepOnce({ machines: registry, ...scope });
    assert.deepEqual(rows, [], `${label}: nothing is reported`);
    assert.equal(fetchImpl.calls.length, 0, `${label}: ZERO dials despite isLeader=true over a full registry`);
    assert.equal(notifies.length, 0, `${label}: no page`);
    assert.deepEqual(watch.snapshot(), {}, `${label}: no state is published for a target out of scope`);
  }
});

test('scope: only ADMITTED, enabled, non-reach, url-bearing peers other than SELF are dialled, once each, with their own credential', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-only-');
  const fetchImpl = makeFetch(() => jsonOk(HEALTHY_BODY_B));
  const headerIds = [];
  const admitted = ['box-a', 'box-b', 'box-self', 'box-off', 'box-reach', 'box-nourl'];
  const { watch } = makeWatch({
    fetchImpl,
    logPath,
    peerHeadersFor: (instanceId) => {
      headerIds.push(instanceId);
      return { authorization: `Bearer ${instanceId}-secret` };
    },
  });
  const machines = [
    MACHINE_A,
    MACHINE_B,
    { instanceId: 'box-self', displayName: 'Self', enabled: true, transport: 'http', url: 'http://box-self:3000' },
    { instanceId: 'box-off', displayName: 'Off', enabled: false, transport: 'http', url: 'http://box-off:3000' },
    { instanceId: 'box-reach', displayName: 'Reach', enabled: true, transport: 'reach', url: 'http://box-reach:3000' },
    { instanceId: 'box-nourl', displayName: 'NoUrl', enabled: true, transport: 'http' },
    { instanceId: 'box-unadmitted', displayName: 'Unadmitted', enabled: true, transport: 'http', url: 'http://box-unadmitted:3000' },
    null,
    MACHINE_A, // a duplicate row for an already-dialled id must not dial it twice
  ];

  const rows = await watch.sweepOnce({
    machines,
    selfInstanceId: 'box-self',
    ambientTargetIds: () => admitted.slice(),
    isAdmittedTarget: (id) => admitted.includes(String(id)),
  });

  assert.deepEqual(
    fetchImpl.calls.map((call) => call.url),
    ['http://box-a:3000/api/host/fsevents-health', 'http://box-b:3000/api/host/fsevents-health'],
    'exactly the admitted rows that are enabled, non-reach, url-bearing and not this box — deduped',
  );
  assert.deepEqual(headerIds, ['box-a', 'box-b'], 'the per-peer credential is built for the dialled box alone');
  assert.equal(fetchImpl.calls[0].options.headers.authorization, 'Bearer box-a-secret');
  assert.equal(fetchImpl.calls[1].options.headers.authorization, 'Bearer box-b-secret');
  assert.deepEqual(rows, [], 'unknown -> healthy is a steady state, so nothing is reported');
});

test('scope: a revocation that lands while the DISPATCH role check is resolving issues no GET', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-rolecheck-');
  const admitted = ['box-a', 'box-b'];
  const calls = [];
  const fetchImpl = async (url) => { calls.push(url); return jsonOk(DEGRADED_BODY); };
  const roleParked = deferred();
  const roleGate = deferred();
  let roleCalls = 0;
  // The ROUND's own gate answers at once; the DISPATCH fence's role check parks, then still answers
  // YES when released. Without a post-await scope re-read that YES would authorize a request.
  const isLeader = async () => {
    roleCalls += 1;
    if (roleCalls === 1) return true;
    roleParked.resolve();
    await roleGate.promise;
    return true;
  };
  const { watch, notifies } = makeWatch({ fetchImpl, logPath, isLeader });

  const round = watch.sweepOnce({
    machines: [MACHINE_A, MACHINE_B],
    ambientTargetIds: () => admitted.slice(),
    isAdmittedTarget: (id) => admitted.includes(String(id)),
  });
  try {
    await roleParked.promise; // causal barrier: box-a's dispatch fence is inside `await isLeader()`
    assert.deepEqual(calls, [], 'no GET is issued while the role check is still resolving');
    admitted.length = 0; // revoke while that await is outstanding
    roleGate.resolve();
    assert.deepEqual(await round, []);
  } finally {
    roleGate.resolve(); // never leave the fence parked
  }

  assert.deepEqual(calls, [], 'the role check answered YES, but the scope is re-read AFTER it: zero GETs');
  assert.equal(notifies.length, 0, 'and nothing is published for a target revoked mid-fence');
});

test('scope: caller code in peerHeadersFor that revokes/demotes/withdraws the peer is fenced before the GET', async () => {
  // `peerHeadersFor` is CALLER code, run SYNCHRONOUSLY while the per-peer credential is built — after
  // the round's own fence and BEFORE the request. Each variant mutates the world from inside that
  // callback, so only a FINAL SYNCHRONOUS check in the same continuation as the fetch can catch it: an
  // awaited pre-header fence alone would still leave the GET on the wire.
  const runCase = async ({ machines, admitted, leaderRef = { value: true }, mutate }) => {
    const fetchImpl = makeFetch(() => jsonOk(DEGRADED_BODY));
    const notifies = [];
    let first = true;
    const { watch } = makeWatch({
      fetchImpl,
      logPath: tmpLogPath('ctm-fleet-fsev-header-'),
      notify: (title, body) => notifies.push({ title, body }),
      isLeader: async () => leaderRef.value,
      peerHeadersFor: (instanceId) => {
        if (first) { first = false; mutate(); }
        return { authorization: `Bearer ${instanceId}-secret` };
      },
    });
    const rows = await watch.sweepOnce({
      machines,
      ambientTargetIds: () => admitted.slice(),
      isAdmittedTarget: (id) => admitted.includes(String(id)),
    });
    return { fetchImpl, notifies, rows, watch };
  };

  // (a) REVOKE both admissions from inside the credential build.
  {
    const machines = [MACHINE_A, MACHINE_B];
    const admitted = ['box-a', 'box-b'];
    const { fetchImpl, notifies, rows, watch } = await runCase({ machines, admitted, mutate: () => { admitted.length = 0; } });
    assert.deepEqual(rows, [], 'revoke: nothing is reported');
    assert.deepEqual(fetchImpl.calls, [], 'revoke: no GET for a peer revoked while its credential was being built');
    assert.equal(notifies.length, 0, 'revoke: no page');
    assert.deepEqual(watch.snapshot(), {}, 'revoke: no state');
  }

  // (b) DEMOTE the local role from inside the credential build (the role source answers YES until then).
  {
    const machines = [MACHINE_A, MACHINE_B];
    const admitted = ['box-a', 'box-b'];
    const leaderRef = { value: true };
    const { fetchImpl, notifies, rows } = await runCase({ machines, admitted, leaderRef, mutate: () => { leaderRef.value = false; } });
    assert.deepEqual(rows, [], 'demote: the round reports nothing');
    assert.deepEqual(fetchImpl.calls, [], 'demote: the role read AFTER the credential build ends the round — zero GETs');
    assert.equal(notifies.length, 0, 'demote: no page');
  }

  // (c) WITHDRAW the row from inside the credential build.
  {
    const machines = [{ ...MACHINE_A }];
    const admitted = ['box-a'];
    const { fetchImpl, rows, watch } = await runCase({ machines, admitted, mutate: () => { machines[0].enabled = false; } });
    assert.deepEqual(rows, [], 'withdraw: nothing is reported');
    assert.deepEqual(fetchImpl.calls, [], 'withdraw: a row disabled in the credential build is never dialled');
    assert.deepEqual(watch.snapshot(), {}, 'withdraw: no state');
  }

  // (d) RE-POINT the row's URL from inside the credential build: the row is re-resolved AFTER that
  //     window, so the GET goes to the CURRENT url — never to the row captured before the callback ran.
  {
    const machines = [{ ...MACHINE_A }];
    const admitted = ['box-a'];
    const { fetchImpl } = await runCase({ machines, admitted, mutate: () => { machines[0].url = 'http://box-a-moved:3000'; } });
    assert.deepEqual(
      fetchImpl.calls.map((call) => call.url),
      ['http://box-a-moved:3000/api/host/fsevents-health'],
      're-point: the row is resolved AFTER the credential window, so no stale-URL dial',
    );
  }
});

test('scope: a revocation during a deferred response stops the remaining queued GET and publishes nothing stale', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-revoke-');
  const admitted = ['box-a', 'box-b'];
  const dialled = deferred();
  const gate = deferred();
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('box-a')) {
      dialled.resolve();
      await gate.promise;
    }
    return jsonOk(DEGRADED_BODY);
  };
  const { watch, notifies } = makeWatch({ fetchImpl, logPath });

  const round = watch.sweepOnce({
    machines: [MACHINE_A, MACHINE_B],
    ambientTargetIds: () => admitted.slice(),
    isAdmittedTarget: (id) => admitted.includes(String(id)),
  });
  try {
    // Causal barrier: box-a's GET is on the wire (it cannot be un-sent), and the round is parked on it.
    await dialled.promise;
    assert.deepEqual(calls, ['http://box-a:3000/api/host/fsevents-health'], 'only box-a was dialled before the barrier');

    admitted.length = 0; // revoke BOTH admissions mid-await
    gate.resolve();
    assert.deepEqual(await round, [], 'the round reports nothing');
  } finally {
    gate.resolve(); // never leave the round parked, whatever happened above
  }

  assert.equal(calls.length, 1, 'no remaining queued GET was issued after the revocation');
  assert.equal(remoteRows(logPath).length, 0, 'no stale remote-health row was appended');
  assert.equal(notifies.length, 0, 'no stale page was raised');
  assert.deepEqual(watch.snapshot(), {}, 'no stale state was published for the revoked box');
});

test('scope: a ROLE DEMOTION during a deferred response stops the round and publishes nothing stale', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-demote-');
  const leaderRef = { value: true };
  const dialled = deferred();
  const gate = deferred();
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('box-a')) {
      dialled.resolve();
      await gate.promise;
    }
    return jsonOk(DEGRADED_BODY);
  };
  const { watch, notifies } = makeWatch({ fetchImpl, logPath, leaderRef, admits: ['box-a', 'box-b'] });

  const round = watch.sweepOnce({ machines: [MACHINE_A, MACHINE_B] });
  try {
    await dialled.promise;
    assert.deepEqual(calls, ['http://box-a:3000/api/host/fsevents-health'], 'only box-a was dialled before the barrier');

    leaderRef.value = false; // the fleet-updates assignment moved away from this box, mid-await
    gate.resolve();
    assert.deepEqual(await round, [], 'the round reports nothing');
  } finally {
    gate.resolve();
  }

  assert.equal(calls.length, 1, 'a demoted box issues no further GET');
  assert.equal(remoteRows(logPath).length, 0, 'no stale remote-health row was appended');
  assert.equal(notifies.length, 0, 'no stale page was raised');
  assert.deepEqual(watch.snapshot(), {}, 'no stale state was published');
});

test('scope: an unreachable answer that arrives AFTER a revocation marks no state at all', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-revoke-unreach-');
  const admitted = ['box-a', 'box-b'];
  const dialled = deferred();
  const gate = deferred();
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('box-a')) {
      dialled.resolve();
      await gate.promise;
      throw new Error('ECONNREFUSED'); // the transport died while the revocation landed
    }
    return jsonOk(DEGRADED_BODY);
  };
  const { watch } = makeWatch({ fetchImpl, logPath });

  const round = watch.sweepOnce({
    machines: [MACHINE_A, MACHINE_B],
    ambientTargetIds: () => admitted.slice(),
    isAdmittedTarget: (id) => admitted.includes(String(id)),
  });
  try {
    await dialled.promise;
    admitted.length = 0;
    gate.resolve();
    assert.deepEqual(await round, []);
  } finally {
    gate.resolve();
  }

  assert.equal(calls.length, 1, 'box-b was never dialled');
  assert.deepEqual(watch.snapshot(), {}, 'the revocation suppressed even the in-memory `reachable:false` mark');
});

test('scope: a peer WITHDRAWN mid-round is skipped (not a round stop) and a re-pointed row URL is honoured', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-withdraw-');
  const admitted = ['box-a', 'box-b', 'box-c'];
  // Local COPIES: the shared fixtures above must not be mutated by this case.
  const machines = [MACHINE_A, { ...MACHINE_B }, { ...MACHINE_C }];
  const dialled = deferred();
  const gate = deferred();
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('box-a')) {
      dialled.resolve();
      await gate.promise;
    }
    return jsonOk(DEGRADED_BODY);
  };
  const { watch } = makeWatch({ fetchImpl, logPath });

  const round = watch.sweepOnce({
    machines,
    ambientTargetIds: () => admitted.slice(),
    isAdmittedTarget: (id) => admitted.includes(String(id)),
  });
  try {
    await dialled.promise;
    // box-b leaves the registry and box-c is re-pointed, both while box-a's response is in flight.
    machines[1].enabled = false;
    machines[2].url = 'http://box-c-moved:3000';
    gate.resolve();
    await round;
  } finally {
    gate.resolve();
  }

  assert.deepEqual(calls, [
    'http://box-a:3000/api/host/fsevents-health',
    'http://box-c-moved:3000/api/host/fsevents-health',
  ], 'the withdrawn peer is SKIPPED (box-c still gets its turn) and box-c is dialled at its CURRENT url');
});

test('scope: a response from a row RE-POINTED while it was outstanding is not published as the new endpoint health', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-repoint-');
  const admitted = ['box-a', 'box-b'];
  const machines = [{ ...MACHINE_A }, { ...MACHINE_B }];
  const dialled = deferred();
  const gate = deferred();
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('box-a:3000')) {
      dialled.resolve();
      await gate.promise;
      return jsonOk(DEGRADED_BODY); // box-a's OLD endpoint answers degraded
    }
    return jsonOk(HEALTHY_BODY_B);
  };
  const { watch, notifies } = makeWatch({ fetchImpl, logPath });

  const round = watch.sweepOnce({
    machines,
    ambientTargetIds: () => admitted.slice(),
    isAdmittedTarget: (id) => admitted.includes(String(id)),
  });
  try {
    await dialled.promise; // causal barrier: box-a's GET to its OLD url is on the wire, parked
    // The SAME target id keeps its admission AND its row; only its endpoint moves. Nothing but the
    // REQUESTED url identity can tell that the body about to arrive describes the OLD endpoint — and
    // publishing it would attribute a dead endpoint's degradation to the endpoint now registered.
    machines[0].url = 'http://box-a-moved:3000';
    gate.resolve();
    assert.deepEqual(await round, [], 'the stale-endpoint answer is reported by nobody');
  } finally {
    gate.resolve(); // never leave the round parked
  }

  assert.deepEqual(calls, [
    'http://box-a:3000/api/host/fsevents-health',
    'http://box-b:3000/api/host/fsevents-health',
  ], 'box-a was dialled at its then-current url, and the later still-admitted peer box-b was still dialled');
  assert.equal(remoteRows(logPath).length, 0, 'no row is appended for a re-pointed row');
  assert.equal(notifies.length, 0, 'no page is raised for a re-pointed row');
  assert.equal(watch.snapshot()['box-a'], undefined, 'no state is published for the endpoint that just moved away');
  assert.equal(watch.snapshot()['box-b'].state, 'healthy', 'the later peer is still processed: it recorded its own state');
});

test('scope: a revocation across the LOCAL APPEND window suppresses the page (the append itself cannot be undone)', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-append-');
  const admitted = ['box-a'];
  const appended = deferred();
  const gate = deferred();
  const realAppendFile = fs.promises.appendFile;
  const fetchImpl = async () => jsonOk(DEGRADED_BODY);
  const { watch, notifies } = makeWatch({ fetchImpl, logPath });
  // Park inside the local row append — `fs.promises` is the module's own write seam; restored below.
  fs.promises.appendFile = async (...args) => {
    appended.resolve();
    await gate.promise;
    return realAppendFile.apply(fs.promises, args);
  };
  try {
    const round = watch.sweepOnce({
      machines: [MACHINE_A],
      ambientTargetIds: () => admitted.slice(),
      isAdmittedTarget: (id) => admitted.includes(String(id)),
    });
    await appended.promise; // causal barrier: the row write is in progress
    admitted.length = 0; // revoke inside that window
    gate.resolve();
    const rows = await round;
    assert.deepEqual(rows.map((row) => row.state), ['degraded'], 'the row already written is still reported');
  } finally {
    gate.resolve();
    fs.promises.appendFile = realAppendFile;
  }

  assert.equal(remoteRows(logPath).length, 1, 'the local write happened before the revocation and cannot be undone');
  assert.equal(notifies.length, 0, 'but the PAGE that would follow it is suppressed');
});

test('scope: a revocation queued in the FENCE hand-off suppresses the page and the unreachable mark', async () => {
  // `await fence()` resumes the caller in its own microtask, so caller code can still land between the
  // fence's answer and the effect it guards. The role source below exploits exactly that: it resolves
  // YES for the fence and queues the revocation as the NEXT microtask, which lands AFTER
  // `dispatchVerdict`'s own post-await re-read (so the fence really answered 'ok' — `fenceAdmitted`
  // proves its re-read still saw the admission) and INSIDE the final synchronous check that guards the
  // page / the unreachable mark. No timers: the ordering is the spec's own microtask order.
  const runCase = async ({ logPath, fetchImpl, signal, machines }) => {
    const admitted = ['box-a'];
    const seen = { queued: false, revoked: false };
    let fenceAdmitted = false;
    const isAdmittedTarget = (id) => {
      if (seen.queued && !seen.revoked) fenceAdmitted = true; // consulted by the fence's post-await re-read
      return admitted.includes(String(id));
    };
    const isLeader = () => {
      if (!signal()) return Promise.resolve(true); // the round gate, and every pre-response fence
      return {
        then(resolve) {
          resolve(true);
          seen.queued = true;
          queueMicrotask(() => { seen.revoked = true; admitted.length = 0; });
        },
      };
    };
    const made = makeWatch({ fetchImpl, logPath, isLeader });
    const rows = await made.watch.sweepOnce({
      machines,
      ambientTargetIds: () => admitted.slice(),
      isAdmittedTarget,
    });
    return { rows, notifies: made.notifies, watch: made.watch, admitted, seen, fenceAdmitted: () => fenceAdmitted };
  };

  // (a) DEGRADED: the revocation lands in the POST-APPEND fence hand-off. The append already happened
  //     and cannot be undone, but the page that would follow it must not go out.
  {
    const logPath = tmpLogPath('ctm-fleet-fsev-handoff-page-');
    const fetchImpl = makeFetch(() => jsonOk(DEGRADED_BODY));
    const result = await runCase({ logPath, fetchImpl, signal: () => readJsonl(logPath).length > 0, machines: [MACHINE_A] });

    assert.equal(fetchImpl.calls.length, 1, 'box-a was dialled once');
    assert.equal(remoteRows(logPath).length, 1, 'the post-append fence ran, so the row is on disk');
    assert.equal(result.fenceAdmitted(), true, "the fence's own post-await re-read still saw the admission, so it answered 'ok'");
    assert.equal(result.seen.revoked, true, 'the revocation really landed, in the hand-off after that fence');
    assert.equal(result.notifies.length, 0, 'and the page that would follow the fence is suppressed');
    assert.equal(result.watch.snapshot()['box-a'].state, 'degraded', 'the in-memory state written before the append stands');
  }

  // (b) UNREACHABLE: the revocation lands in the POST-RESPONSE fence hand-off, so the transport failure
  //     must not be recorded as this box's state at all.
  {
    const logPath = tmpLogPath('ctm-fleet-fsev-handoff-unreach-');
    let failed = false;
    const fetchImpl = makeFetch(() => { failed = true; return { reject: new Error('ECONNREFUSED') }; });
    const result = await runCase({ logPath, fetchImpl, signal: () => failed, machines: [MACHINE_A] });

    assert.equal(fetchImpl.calls.length, 1, 'box-a was dialled once');
    assert.equal(result.fenceAdmitted(), true, "the fence's own post-await re-read still saw the admission");
    assert.equal(result.seen.revoked, true, 'the revocation really landed, in the hand-off after that fence');
    assert.deepEqual(result.watch.snapshot(), {}, 'no stale `reachable:false` is published for the revoked box');
    assert.equal(remoteRows(logPath).length, 0, 'and nothing is appended');
  }
});

test('scope: a scope refresh while a round is in flight narrows the REMAINING queued targets', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-refresh-');
  const admitted = ['box-a', 'box-b'];
  const dialled = deferred();
  const gate = deferred();
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('box-a')) {
      dialled.resolve();
      await gate.promise;
    }
    return jsonOk(HEALTHY_BODY_B);
  };
  const { watch } = makeWatch({ fetchImpl, logPath });

  const round = watch.sweepOnce({
    machines: [MACHINE_A, MACHINE_B],
    ambientTargetIds: () => admitted.slice(),
    isAdmittedTarget: (id) => admitted.includes(String(id)),
  });
  try {
    await dialled.promise;
    // A concurrent call narrows the live scope to box-a and JOINS the round in flight — a stale
    // first-call closure would still dial box-b here.
    const joined = watch.sweepOnce({
      machines: [MACHINE_A, MACHINE_B],
      ambientTargetIds: () => ['box-a'],
      isAdmittedTarget: (id) => id === 'box-a',
    });
    assert.equal(joined, round, 'the concurrent call joins the active round rather than starting a second loop');
    gate.resolve();
    await round;
  } finally {
    gate.resolve();
  }

  assert.deepEqual(calls, ['http://box-a:3000/api/host/fsevents-health'], 'box-b was dropped by the refreshed scope');
});

test('scope: every invocation REPLACES the scope — an omitted selector contributes nothing, even after a configured call', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-raw-');
  const nowRef = { value: T0 };
  const configured = makeFetch(() => jsonOk(HEALTHY_BODY_B));
  const watch = rawWatch({ fetchImpl: configured, nowRef, logPath });
  const dials = () => configured.calls.map((call) => call.url);

  await watch.sweepOnce({
    machines: [MACHINE_A, MACHINE_B],
    ambientTargetIds: () => ['box-a', 'box-b'],
    isAdmittedTarget: (id) => id === 'box-a' || id === 'box-b',
  });
  assert.equal(dials().length, 2, 'the configured call dials its two admitted boxes');

  nowRef.value = T0 + 11 * MINUTE; // past the cadence, so a second round really runs
  assert.deepEqual(await watch.sweepOnce({ machines: [MACHINE_A, MACHINE_B] }), []);
  assert.equal(dials().length, 2, 'the scope-omitting call dials NOTHING — the previous grant is not retained');

  // ...and the same replacement happens while a round is IN FLIGHT: a concurrent call that omits the
  // scope strips the REMAINING targets of the round already running.
  const inflightLogPath = tmpLogPath('ctm-fleet-fsev-raw-inflight-');
  const inflightNow = { value: T0 };
  const dialled = deferred();
  const gate = deferred();
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('box-a')) {
      dialled.resolve();
      await gate.promise;
    }
    return jsonOk(HEALTHY_BODY_B);
  };
  const inflight = rawWatch({ fetchImpl, nowRef: inflightNow, logPath: inflightLogPath });
  const round = inflight.sweepOnce({
    machines: [MACHINE_A, MACHINE_B],
    ambientTargetIds: () => ['box-a', 'box-b'],
    isAdmittedTarget: () => true,
  });
  try {
    await dialled.promise;
    inflight.sweepOnce({ machines: [MACHINE_A, MACHINE_B] }); // omits the scope entirely
    gate.resolve();
    await round;
  } finally {
    gate.resolve();
  }
  assert.deepEqual(calls, ['http://box-a:3000/api/host/fsevents-health'], 'box-b was stripped by the in-flight scope replacement');
});

test('scope: ONE round in flight — hot calls while a deferred fetch is outstanding start no second loop, even past the cadence', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-singleflight-');
  const nowRef = { value: T0 };
  const dialled = deferred();
  const gate = deferred();
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('box-a') && calls.length === 1) {
      dialled.resolve();
      await gate.promise;
    }
    return jsonOk(HEALTHY_BODY_B);
  };
  const { watch } = makeWatch({ fetchImpl, logPath, nowRef });

  const first = watch.sweepOnce({ machines: [MACHINE_A, MACHINE_B] });
  try {
    await dialled.promise;
    // A round whose own per-box GETs each burn the 10 s timeout would need 100 targets to exceed the
    // 600 s cadence (100 x 10 s = 1000 s); the clock is injected, so the round is simply OLDER than the
    // cadence while it is still parked.
    nowRef.value = T0 + 11 * MINUTE;
    const second = watch.sweepOnce({ machines: [MACHINE_A, MACHINE_B] });
    const third = watch.sweepOnce({ machines: [MACHINE_A, MACHINE_B] });
    assert.equal(second, first, 'a hot call shares the active round');
    assert.equal(third, first, 'and so does the next one — no queued follow-up round');
    assert.deepEqual(calls, ['http://box-a:3000/api/host/fsevents-health'], 'no hot call added a request');
    gate.resolve();
    await first;
  } finally {
    gate.resolve(); // release the barrier in `finally`, so a failure above cannot strand the round
  }

  assert.deepEqual(calls, [
    'http://box-a:3000/api/host/fsevents-health',
    'http://box-b:3000/api/host/fsevents-health',
  ], 'the ONE round finished its own two legs and nothing else');

  // A later call past the cadence runs exactly ONE new round — never a backlog of the parked window.
  assert.deepEqual(await watch.sweepOnce({ machines: [MACHINE_A, MACHINE_B] }), []);
  assert.equal(calls.length, 4, 'exactly one new round of two legs');
});

test('scope: planPopulation-derived admission bounds total monitoring GETs at EXACTLY 2*() — N boxes all claiming LOCAL leader multiply nothing', async () => {
  // WHAT THIS PROVES: with a REAL assignment plan (at most 2 explicit coordinators, owner-admitted
  // peers) as each node's admission, and the owner admitting every coordinator peer, the fleet's total
  // default monitoring GETs are EXACTLY 2 per coordinator — so a watch that dialled nobody (or too few) cannot
  // pass the upper bound either. Non-coordinators dial exactly zero, and the number of
  // locally-labelled access hubs does not multiply it.
  // WHAT IT DOES NOT PROVE: any wall-clock, latency or per-request cost property. The counters below
  // are deterministic: the request COUNT, and the byte length of the explicit request ENVELOPE this
  // watch hands the transport (method + URL + the fixed header lines) — NOT TLS/wire bytes.
  for (const n of [1, 2, 3, 10, 100]) {
    // Padded, CONSTANT-length ids, so the envelope measure below is a function of the leg count alone.
    const id = (index) => `n${String(n).padStart(3, '0')}-box-${String(index).padStart(3, '0')}`;
    const members = Array.from({ length: n }, (_, index) => ({ instanceId: id(index), enabled: true }));
    const coordinatorIds = members.slice(0, Math.min(2, n)).map((member) => member.instanceId);
    const admittedPeerIds = members.map((member) => member.instanceId); // the owner admits the whole roster
    const machineRows = members.map((member) => ({
      instanceId: member.instanceId,
      displayName: member.instanceId,
      enabled: true,
      transport: 'http',
      url: `http://${member.instanceId}.example`,
    }));
    const dir = makeTmpDir('ctm-fleet-fsev-pop-');
    let totalCalls = 0;
    let totalBytes = 0;
    const perNode = [];

    for (const member of members) {
      const plan = planPopulation({ selfInstanceId: member.instanceId, members, coordinatorIds, admittedPeerIds });
      assert.equal(plan.ok, true, `n=${n}: the real planner returns a plan for ${member.instanceId}`);
      const fetchImpl = makeFetch(() => jsonOk(HEALTHY_BODY_B));
      // EVERY box claims the LOCAL `fleet-updates` role — the exact assumption that produced k*N.
      const { watch } = makeWatch({ fetchImpl, logPath: path.join(dir, `${member.instanceId}.jsonl`) });
      await watch.sweepOnce({
        machines: machineRows,
        selfInstanceId: member.instanceId,
        ambientTargetIds: () => plan.controlTargets.slice(),
        isAdmittedTarget: (candidate) => plan.controlTargets.includes(String(candidate)),
      });
      perNode.push({ instanceId: member.instanceId, isCoordinator: plan.isCoordinator, hits: fetchImpl.calls.length });
      totalCalls += fetchImpl.calls.length;
      totalBytes += envelopeBytesOf(fetchImpl.calls);
    }

    const bound = 2 * (n - 1);
    assert.equal(totalCalls, bound, `n=${n}: EXACTLY 2*()=${bound} monitoring GETs fleet-wide`);
    for (const node of perNode) {
      assert.equal(
        node.hits,
        node.isCoordinator ? n - 1 : 0,
        `n=${n}: ${node.instanceId} dials ${node.isCoordinator ? 'its admitted peers' : 'nobody'}`,
      );
    }
    // Every leg carries the SAME fixed headers and a constant-length URL, so the fleet total is exactly
    // this many bytes per leg: a payload that grew with the roster would show up here.
    const oneLeg = envelopeBytesOf([{
      options: { method: 'GET', headers: { Accept: 'application/json', authorization: 'Bearer test-secret' } },
      url: `http://${id(0)}.example${FSEVENTS_PATH}`,
    }]);
    assert.equal(totalBytes, bound * oneLeg, `n=${n}: ${totalBytes} envelope bytes = ${bound} legs x ${oneLeg}`);
  }
});

// ---------------------------------------------------------------------------------------------
// WIRING (this case lives here rather than in tests/hosted-sync-worker.test.js, which is at its
// file-size cap): the PRODUCTION hosted call site must hand the watch the live POPULATION getters
// (`admittedPeerIds`/`isAdmittedPeer`) and this box's identity — never the SESSION scope
// (population ∪ live reach links) that the registry probe and the catalog refresh are given. A reach
// link is the session plane; a local `fleet-updates` role is per-machine and is not a population bound.
//
// The fixture is deliberately SMALL and self-contained: a fake DB, a fake population runtime, a fake
// lib/reach-links.js store, and stubbed neighbours (the fleet reconciler, the brain round, the watch's
// own `sweepAll`, and the sampler's default log path). Nothing is imported from another test file;
// every patched module method is restored in `finally`.
// ---------------------------------------------------------------------------------------------

const { startHostedSyncWorker, resolveSessionScope } = require('../lib/hosted-sync-worker');
const reachLinksModule = require('../lib/reach-links');
const fleetHubModule = require('../lib/fleet-hub');
const memorySyncModule = require('../lib/memory-sync');
const samplerModule = require('../lib/host-fseventsd-sampler');

/** A patched module method, restored by the case's own `finally`. */
function patchModuleMethod(target, name, replacement) {
  const original = target[name];
  target[name] = replacement;
  return () => { target[name] = original; };
}

/** The fail-closed population shape the worker consumes, read LIVE so a case can revoke mid-flight. */
function fakePopulationRuntime(admitted = []) {
  const admittedNow = () => admitted.slice();
  return {
    admittedPeerIds: admittedNow,
    isAdmittedPeer: (id) => admittedNow().includes(String(id)),
    bulkReplicaPeerIds: () => [],
    isBulkReplicaPeer: () => false,
  };
}

/** One registry row, in the shape `db.listMachineRows()` returns. */
function registryRow(instanceId) {
  return {
    instanceId, displayName: instanceId, url: `http://${instanceId}.example`, memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: 0,
  };
}

test('wiring: the hosted sweep hands the watch the live POPULATION getters, not the session/reach scope', async () => {
  const POPULATION_BOX = 'box-pop';
  const REACHED_BOX = 'box-reached';
  const SELF = 'hub-local';
  const reachEgress = 'http://127.0.0.1:3921';
  const population = fakePopulationRuntime([POPULATION_BOX, SELF]);
  const requests = [];
  const roundHanded = deferred();
  let handed = null;
  let roundPromise = null;
  const realSweepAll = watchLib.sweepAll;
  const restores = [
    // The reach-links store seam: `list()` feeds the SESSION scope, `live()` the dial map.
    patchModuleMethod(reachLinksModule, 'getLinkStore', () => ({
      list: () => [{ linkId: 'link-reached', grantorInstanceId: REACHED_BOX, grantorName: REACHED_BOX, egressUrl: reachEgress, live: true }],
      live: (id) => (String(id) === REACHED_BOX
        ? { egressUrl: reachEgress, grantToken: 'reach-grant-token', linkId: 'link-reached' }
        : null),
    })),
    // Neighbours on the SAME sweep that are not under test: the reconciler would read this checkout's
    // own refs/heads/main, the brain round would dial a real Memda, and the watch's DEFAULT role read
    // is a FOLLOWER in a bare process — which would make "zero dials" prove the wrong thing.
    patchModuleMethod(fleetHubModule, 'reconcileFleetOnce', () => Promise.resolve({ ok: true, send: null })),
    patchModuleMethod(fleetHubModule, 'isFleetLeader', () => true),
    patchModuleMethod(memorySyncModule, 'runBrainMemberRound', async () => ({ ok: true, members: [] })),
    // Never read or write the operator's real ~/.memda/logs/host-fseventsd.jsonl from a test.
    patchModuleMethod(samplerModule, 'DEFAULT_LOG_PATH', tmpLogPath('ctm-fleet-fsev-wiring-')),
    // Pass the real call through, CAPTURING its options AND its promise.
    patchModuleMethod(watchLib, 'sweepAll', (options) => {
      handed = options;
      roundPromise = realSweepAll(options);
      roundHanded.resolve();
      return roundPromise;
    }),
  ];
  watchLib._resetFleetFsEventsWatchForTests();

  const db = {
    getCurrentHostedInstanceId: () => SELF,
    getSyncOutboxDeliveredSeq: () => 0,
    listSyncOutbox: () => [],
    markSyncOutboxDeliveredThrough: () => 1,
    getSyncHighWaterMark: () => 0,
    listMachineRows: () => [registryRow(POPULATION_BOX), registryRow(REACHED_BOX), registryRow(SELF)],
    upsertMachineRow: () => 1,
    recordMachineProbe: () => 1,
  };
  const started = startHostedSyncWorker({
    env: { CTM_INSTANCE_ID: SELF },
    db,
    fetch: async (url, options = {}) => {
      requests.push({ method: String(options.method || 'GET'), url: String(url) });
      return { ok: true, status: 200, headers: {}, json: async () => ({ ok: true }) };
    },
    population,
    peerHeadersFor: (instanceId) => ({ authorization: `Bearer ${instanceId}-pool-secret` }),
    selfInstanceId: () => SELF,
    intervalMs: 60 * 60 * 1000,
  });
  try {
    await roundHanded.promise; // causal barrier: the sweep handed the watch its options
    await roundPromise;        // ...and that round then COMPLETED
    assert.equal(typeof handed, 'object', 'the hosted call actually reached the watch');

    // The SAME population through the worker's other exported resolver: the session plane is wider by
    // exactly the live reach link — the scope the watch must NOT have been handed.
    const session = resolveSessionScope(population);
    assert.deepEqual(session.targetIds().slice().sort(), [POPULATION_BOX, REACHED_BOX, SELF].sort());
    assert.equal(session.isTarget(REACHED_BOX), true);

    assert.deepEqual(
      handed.ambientTargetIds().slice().sort(),
      [POPULATION_BOX, SELF].sort(),
      'the watch is handed the POPULATION admitted set, never the session union',
    );
    assert.equal(handed.isAdmittedTarget(REACHED_BOX), false, 'a live reach link is not a population admission');
    assert.equal(handed.selfInstanceId(), SELF, "this box's own identity reaches the watch, so it never dials itself");

    // The ROUND IS COMPLETE, so a late extra GET cannot hide behind an early negative assertion.
    assert.deepEqual(
      requests.filter((request) => request.url.includes(FSEVENTS_PATH)).map((request) => `${request.method} ${request.url}`),
      [`GET http://${POPULATION_BOX}.example${FSEVENTS_PATH}`],
      'exactly one monitoring GET, to the POPULATION-admitted box',
    );
  } finally {
    started.stop();
    for (const restore of restores) restore();
    watchLib._resetFleetFsEventsWatchForTests();
  }
});

// ---------------------------------------------------------------------------------------------
// A box that STAYS degraded must keep paging. A transition-only design pages once and then stays
// silent while the box's fseventsd keeps growing.
// ---------------------------------------------------------------------------------------------

const HOUR = 60 * MINUTE;
const REMIND = watchLib.FLEET_REMIND_MS;
const MB_OF = (bytes) => `${Math.round(bytes / 1024 ** 2)} MB`;

function degradedBody(footprintBytes = DEGRADED_BODY.footprintBytes, fseventsdPid = DEGRADED_BODY.fseventsdPid) {
  return { ...DEGRADED_BODY, footprintBytes, fseventsdPid };
}

/** Every 10-minute round in `[from, before)`, driving the injected clock. */
async function rounds10({ watch, nowRef, machines, from, before }) {
  for (let at = from; at < before; at += 10 * MINUTE) {
    nowRef.value = at;
    await watch.sweepOnce({ machines });
  }
}

test('a box that stays degraded re-pages at +24 h and +48 h, one reminder row each, with the current footprint', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-r3a-');
  const nowRef = { value: T0 };
  let roundIndex = 0;
  const fetchImpl = makeFetch(() => jsonOk(degradedBody(DEGRADED_BODY.footprintBytes + roundIndex * 1_000_000_000)));
  const { watch, notifies } = makeWatch({ fetchImpl, logPath, nowRef, admits: ['box-a'] });

  for (let i = 0; i <= 48 * 6; i += 1) {
    roundIndex = i;
    nowRef.value = T0 + i * 10 * MINUTE;
    await watch.sweepOnce({ machines: [MACHINE_A] });
  }

  assert.equal(notifies.length, 3, 'the transition and the two 24 h reminders — no other round pages');
  const rows = remoteRows(logPath);
  assert.equal(rows.length, 3, 'exactly one row per page');
  assert.equal(rows[0].reminder, undefined, 'the first row is the transition, not a reminder');

  const footprintAt = (i) => DEGRADED_BODY.footprintBytes + i * 1_000_000_000;
  for (const [index, rounds] of [[1, 24 * 6], [2, 48 * 6]]) {
    assert.equal(rows[index].reminder, true, `row ${index} is a reminder`);
    assert.equal(rows[index].state, 'degraded');
    assert.equal(rows[index].degradedSince, T0, 'degradedSince is the transition at, never a reminder at');
    assert.equal(rows[index].at, T0 + rounds * 10 * MINUTE);
    assert.equal(rows[index].footprintBytes, footprintAt(rounds), 'the reminder carries the CURRENT footprint');
    assert.equal(rows[index].fseventsdPid, DEGRADED_BODY.fseventsdPid);
  }
  assert.ok(notifies[1].body.includes('24 h'), notifies[1].body);
  assert.ok(notifies[2].body.includes('48 h'), notifies[2].body);
  assert.ok(notifies[1].body.includes(MB_OF(footprintAt(24 * 6))), notifies[1].body);
  assert.equal(notifies[0].title, `fseventsd degraded on ${MACHINE_A.displayName}`, 'the transition page keeps the transition title');
  assert.equal(notifies[1].title, `fseventsd still degraded on ${MACHINE_A.displayName}`, 'the reminder title says "still"');
  for (const page of notifies) assert.ok(page.body.includes('sudo kill -TERM $(pgrep -x fseventsd)'), 'the remedy line stays');
});

test('a watch re-created after a reminder waits 24 h from THAT reminder, not from the transition', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-r3b-');
  const nowRef = { value: T0 };
  const { watch, notifies } = makeWatch({ fetchImpl: makeFetch(() => jsonOk(DEGRADED_BODY)), logPath, nowRef, admits: ['box-a'] });
  for (let i = 0; i <= 24 * 6; i += 1) {
    nowRef.value = T0 + i * 10 * MINUTE;
    await watch.sweepOnce({ machines: [MACHINE_A] });
  }
  assert.equal(notifies.length, 2, 'transition + the +24 h reminder land in the log');

  const reminderAt = T0 + 24 * HOUR;
  const nowRef2 = { value: reminderAt + HOUR };
  const { watch: watch2, notifies: notifies2 } = makeWatch({ fetchImpl: makeFetch(() => jsonOk(DEGRADED_BODY)), logPath, nowRef: nowRef2, admits: ['box-a'] });
  for (let m = 60; m <= 23 * 60 + 50; m += 10) {
    nowRef2.value = reminderAt + m * MINUTE;
    assert.deepEqual(await watch2.sweepOnce({ machines: [MACHINE_A] }), [], `${m} min after the reminder: silent`);
  }
  assert.equal(notifies2.length, 0, 'silent through +23 h 50 min after the reminder');
  assert.equal(remoteRows(logPath).length, 2, 'no extra row while silent');

  nowRef2.value = reminderAt + 24 * HOUR;
  const rows = await watch2.sweepOnce({ machines: [MACHINE_A] });
  assert.equal(rows.length, 1, 'pages exactly once at +24 h after the reminder');
  assert.equal(rows[0].reminder, true);
  assert.equal(rows[0].degradedSince, T0);
  assert.equal(notifies2.length, 1);
});

test('a healthy transition clears the count; a later degradation starts a fresh 24 h', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-r3c-');
  const nowRef = { value: T0 };
  let mode = 'degraded';
  const fetchImpl = makeFetch(() => (mode === 'degraded' ? jsonOk(DEGRADED_BODY) : jsonOk(HEALTHY_BODY_B)));
  const { watch, notifies } = makeWatch({ fetchImpl, logPath, nowRef, admits: ['box-a'] });

  // Degraded for 20 h (< 24 h) — the transition pages, nothing else.
  await rounds10({ watch, nowRef, machines: [MACHINE_A], from: T0, before: T0 + 20 * HOUR });
  assert.equal(notifies.length, 1, 'only the transition pages in the first 20 h');

  // Healthy for 30 h: no reminder, however long the box stays healthy.
  mode = 'healthy';
  await rounds10({ watch, nowRef, machines: [MACHINE_A], from: T0 + 20 * HOUR, before: T0 + 50 * HOUR });
  assert.equal(notifies.length, 1, 'recovery never reminds');

  // A fresh degradation at +50 h: pages, and its OWN 24 h count starts from the new transition.
  mode = 'degraded';
  const transition2 = T0 + 50 * HOUR;
  nowRef.value = transition2;
  await watch.sweepOnce({ machines: [MACHINE_A] });
  assert.equal(notifies.length, 2, 'the new degradation pages');
  await rounds10({ watch, nowRef, machines: [MACHINE_A], from: transition2 + 10 * MINUTE, before: transition2 + 24 * HOUR });
  assert.equal(notifies.length, 2, 'silent until the NEW +24 h (the count is not inherited)');

  nowRef.value = transition2 + 24 * HOUR;
  await watch.sweepOnce({ machines: [MACHINE_A] });
  assert.equal(notifies.length, 3, 'the fresh count pages at the new +24 h');
});

test('a watch over a 5.5-day-old degraded transition reminds on its FIRST round (132 h) and then not for 24 h', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-r3d-');
  fs.writeFileSync(logPath, `${JSON.stringify({ kind: 'remote-health', at: T0, machineId: 'box-a', machine: 'Box A', state: 'degraded', reason: 'overflow-line', footprintBytes: 40_000_000_000, fseventsdPid: 53546 })}\n`);
  const nowRef = { value: T0 + 132 * HOUR };
  const { watch, notifies } = makeWatch({ fetchImpl: makeFetch(() => jsonOk(degradedBody())), logPath, nowRef, admits: ['box-a'] });

  nowRef.value = T0 + 132 * HOUR;
  const first = await watch.sweepOnce({ machines: [MACHINE_A] });
  assert.equal(first.length, 1, 'the first round reminds');
  assert.equal(first[0].reminder, true);
  assert.equal(first[0].degradedSince, T0);
  assert.equal(notifies.length, 1);
  assert.equal(notifies[0].title, `fseventsd still degraded on ${MACHINE_A.displayName}`, 'the reminder title says "still"');
  assert.ok(notifies[0].body.includes('132 h'), notifies[0].body);

  await rounds10({ watch, nowRef, machines: [MACHINE_A], from: T0 + 132 * HOUR + 10 * MINUTE, before: T0 + 132 * HOUR + 24 * HOUR });
  assert.equal(notifies.length, 1, 'silent for the next 24 h');
  nowRef.value = T0 + 132 * HOUR + 24 * HOUR;
  await watch.sweepOnce({ machines: [MACHINE_A] });
  assert.equal(notifies.length, 2, 'pages again at +24 h');
});

test('a reminder row is not a transition — degradedSince survives rehydration (row field, else oldest at)', async () => {
  const transitionAt = T0;
  const reminderAt = T0 + 30 * HOUR;
  const reminderRow = (extra = {}) => ({ kind: 'remote-health', at: reminderAt, machineId: 'box-a', machine: 'Box A', state: 'degraded', reason: 'r', footprintBytes: 2, fseventsdPid: 7, reminder: true, ...extra });
  const transitionRow = { kind: 'remote-health', at: transitionAt, machineId: 'box-a', machine: 'Box A', state: 'degraded', reason: 'r', footprintBytes: 1, fseventsdPid: 7 };
  const cases = [
    ['transition then reminder', [transitionRow, reminderRow({ degradedSince: transitionAt })], transitionAt],
    ['only the reminder (transition outside the tail)', [reminderRow({ degradedSince: transitionAt })], transitionAt],
    ['only the reminder with no own field (oldest at, never 0)', [reminderRow()], reminderAt],
  ];
  for (const [label, rows, expectedSince] of cases) {
    const logPath = tmpLogPath('ctm-fleet-fsev-r3e-');
    fs.writeFileSync(logPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    const nowRef = { value: reminderAt + 24 * HOUR };
    const { watch, notifies } = makeWatch({ fetchImpl: makeFetch(() => jsonOk(degradedBody(2, 7))), logPath, nowRef, admits: ['box-a'] });
    const result = await watch.sweepOnce({ machines: [MACHINE_A] });
    assert.equal(watch.snapshot()['box-a'].state, 'degraded', `${label}: still degraded, not re-entered`);
    assert.equal(result.length, 1, `${label}: reminds at +24 h after the reminder`);
    assert.equal(result[0].reminder, true, `${label}: a reminder row, not a fresh transition`);
    assert.equal(result[0].degradedSince, expectedSince, `${label}: degradedSince is the transition at, never 0`);
    assert.equal(notifies.length, 1);
  }
});

test('an unreachable round mid-stretch neither reminds nor resets the count; a failed append still pages once', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-r3f-');
  const nowRef = { value: T0 };
  let mode = 'degraded';
  const fetchImpl = makeFetch(() => {
    if (mode === 'reject') return { reject: new Error('ECONNREFUSED') };
    if (mode === 'non2xx') return { ok: false, status: 503, json: async () => ({}) };
    if (mode === 'nostate') return jsonOk({ footprintBytes: 1 });
    return jsonOk(DEGRADED_BODY);
  });
  const { watch, notifies } = makeWatch({ fetchImpl, logPath, nowRef, admits: ['box-a'] });

  nowRef.value = T0;
  await watch.sweepOnce({ machines: [MACHINE_A] }); // transition
  assert.equal(notifies.length, 1);

  for (const [i, next] of [[6, 'reject'], [12, 'non2xx'], [18, 'nostate']]) {
    mode = next;
    nowRef.value = T0 + i * 10 * MINUTE;
    assert.deepEqual(await watch.sweepOnce({ machines: [MACHINE_A] }), [], `${next}: appends nothing`);
    assert.equal(notifies.length, 1, `${next}: never pages`);
    assert.equal(watch.snapshot()['box-a'].state, 'degraded', `${next}: state unchanged`);
  }

  mode = 'degraded';
  nowRef.value = T0 + 24 * HOUR;
  const reminder = await watch.sweepOnce({ machines: [MACHINE_A] });
  assert.equal(reminder.length, 1, 'the reminder still fires, counting from the ORIGINAL transition');
  assert.equal(reminder[0].degradedSince, T0);
  assert.equal(notifies.length, 2);

  // A FAILING append on the next due reminder still pages once, and the mark-first rule stops a re-page.
  const realAppend = fs.promises.appendFile;
  fs.promises.appendFile = async () => { throw new Error('EACCES'); };
  try {
    nowRef.value = T0 + 48 * HOUR;
    await watch.sweepOnce({ machines: [MACHINE_A] });
    assert.equal(notifies.length, 3, 'the page still goes out when the row write fails');
    assert.equal(remoteRows(logPath).length, 2, 'the failed write appended no row');
  } finally {
    fs.promises.appendFile = realAppend;
  }
  nowRef.value = T0 + 48 * HOUR + 10 * MINUTE;
  await watch.sweepOnce({ machines: [MACHINE_A] });
  assert.equal(notifies.length, 3, 'the mark landed first, so the next round does not page');
});

test('a reminder due on the round the machine is withdrawn from the admitted scope appends and pages nothing', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-r3g-');
  const nowRef = { value: T0 };
  const admitted = ['box-a'];
  const scope = () => ({ ambientTargetIds: () => admitted.slice(), isAdmittedTarget: (id) => admitted.includes(String(id)) });
  // The revocation lands in the POST-RESPONSE fence hand-off of the reminder round (the thenable queues
  // it after the fence's own post-await re-read): publishHealth's entry fence is the last thing between
  // it and the reminder, exactly as for a transition row.
  let fenceCalls = 0;
  const isLeader = () => {
    if (nowRef.value < T0 + 24 * HOUR) return Promise.resolve(true);
    fenceCalls += 1;
    if (fenceCalls !== 3) return Promise.resolve(true); // only this round's post-response fence revokes
    return { then(resolve) { resolve(true); queueMicrotask(() => { admitted.length = 0; }); } };
  };
  const { watch, notifies } = makeWatch({ fetchImpl: makeFetch(() => jsonOk(DEGRADED_BODY)), logPath, isLeader, nowRef });

  nowRef.value = T0;
  await watch.sweepOnce({ machines: [MACHINE_A], ...scope() });
  assert.equal(notifies.length, 1, 'the transition pages');
  assert.equal(remoteRows(logPath).length, 1);

  nowRef.value = T0 + 24 * HOUR;
  const rows = await watch.sweepOnce({ machines: [MACHINE_A], ...scope() });
  assert.equal(fenceCalls, 3, 'the reminder round ran its gate and both fences');
  assert.deepEqual(rows, [], 'nothing is reported for the withdrawn machine');
  assert.equal(remoteRows(logPath).length, 1, 'NO reminder row is appended');
  assert.equal(notifies.length, 1, 'NO reminder page goes out');

  // Control: the reminder really WAS due on that round — re-admitting the machine makes the very next
  // round page (the memory still counts from the T0 transition), so the silence above was the fence.
  admitted.push('box-a');
  nowRef.value = T0 + 24 * HOUR + 10 * MINUTE;
  const after = await watch.sweepOnce({ machines: [MACHINE_A], ...scope() });
  assert.equal(after.length, 1, 'the reminder fires once the machine is admitted again');
  assert.equal(after[0].reminder, true);
  assert.equal(after[0].degradedSince, T0, 'still counting from the original transition — nothing was reset');
  assert.equal(notifies.length, 2);
});

test('a degraded machine with NO usable degradedSince counts from the first round that saw it, once', async () => {
  const logPath = tmpLogPath('ctm-fleet-fsev-r3h-');
  // The transition row IS in the tail, but its `at` is missing: rehydration has no usable `degradedSince`
  // and no `notifiedAt` entry, the oldest-at case. The fallback must be PERSISTED on the first round —
  // dropping the map without persisting it made `previous.at` (refreshed by the round's own `states.set`)
  // restart the 24 h count every 10 minutes, so the reminder could never fire.
  fs.writeFileSync(logPath, `${JSON.stringify({ kind: 'remote-health', machineId: 'box-a', machine: 'Box A', state: 'degraded', reason: 'overflow-line', footprintBytes: 1, fseventsdPid: 53546 })}\n`);
  const nowRef = { value: T0 };
  const { watch, notifies } = makeWatch({ fetchImpl: makeFetch(() => jsonOk(DEGRADED_BODY)), logPath, nowRef, admits: ['box-a'] });

  await rounds10({ watch, nowRef, machines: [MACHINE_A], from: T0, before: T0 + 24 * HOUR });
  assert.equal(notifies.length, 0, 'silent for the first 24 h — the count is stable across rounds, not restarted');
  assert.equal(remoteRows(logPath).filter((row) => row.reminder === true).length, 0, 'no reminder row before the count is due');

  nowRef.value = T0 + 24 * HOUR;
  const rows = await watch.sweepOnce({ machines: [MACHINE_A] });
  assert.equal(rows.length, 1, 'the reminder fires exactly 24 h after the first round that saw the machine');
  assert.equal(rows[0].reminder, true);
  assert.equal(rows[0].degradedSince, T0, 'the persisted fallback is the first round that saw it');
  assert.equal(notifies.length, 1);
});
