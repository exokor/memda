'use strict';

// @test-inputs: ../lib/peer-transport.js ../lib/hub-bridge-peer.js ../lib/lan-listener.js helpers/tcp-hold-server.js ../lib/link-quality-wiring.js ../lib/link-quality.js ../lib/pool-config.js ../lib/api/pool-config.js ../lib/machine-registry/ ../lib/fleet-session-lists.js ../lib/fleet-demand-probe.js ../lib/api/session-images.js ../lib/peer-transport/

// One black-holed LAN address must not eat the whole peer-lane budget.
//
//   A peer-lane call with a 2 000 ms budget whose FIRST candidate is a TCP black hole (an
//          accept-and-hold loopback listener that never answers TLS) and whose SECOND answers under its
//          pin SUCCEEDS on the second candidate. Before this change the walk failed `outcome_unknown`: the
//          black hole spent the total deadline, which mints `peer_deadline` (post-wire, final), so the
//          next candidate and the relay were never reached.
//   A deadline AFTER the request bytes were written stays `peer_deadline` (post-wire, final) —
//          the peer lane's `outcome_unknown` — never `machine_connect_deadline`.
//   `connectBudgetMs` unit vectors.
//
// Tier: unit. The dials are REAL (lib/lan-listener.js mints the LAN leaf; the black hole is
// tests/helpers/tcp-hold-server.js) but bind loopback with OS-assigned ports, reached through the
// transport's own `isLanHost` TEST SEAM. env is set in before()/restored in after(); the
// hold server is closed in the case's own finally, so no `listen(0)` handle is abandoned. The budgets
// under test are the CODE's own budgets, passed in — never a test sleep.

const { describe, test, before, after, beforeEach, afterEach } = require('node:test');
const { waitFor: sharedWaitFor } = require('../../../tools/wait-for');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const peerTransport = require('../lib/peer-transport');
const peer = require('../lib/hub-bridge-peer');
const lanListener = require('../lib/lan-listener');
const { signRequest } = require('../lib/peer-identity');
const { startHoldServer } = require('./helpers/tcp-hold-server');
const Database = require('better-sqlite3');
const lq = require('../lib/link-quality');
const lqWiring = require('../lib/link-quality-wiring');
// The manifest-aware reader (docs/contributing/split-files.md): the table below names a module by
// its entry path, and a split entry (lib/peer-transport.js, lib/api/machine-pool.js) is now a loader
// whose body — and so its `const …_TIMEOUT_MS` — moved to its parts/init. readLogicalSource reassembles
// the entry's logical text (moved declarations included) and returns the plain file text for an unsplit
// file, so each row keeps naming the module.
const { readLogicalSource } = require('./helpers/source-slice');

const ip = (...octets) => octets.join('.');
const LOOPBACK = ip(127, 0, 0, 1);
const LAN_TEN = ip(10, 4, 0, 5);
const WILDCARD_MASK = ip(255, 255, 255, 0);
const SELF_ID = 'machine-A';
const PEER_PATH = '/api/hub-bridge/peer';
const CONNECT_DEADLINE = 'machine_connect_deadline';

// The TEST SEAM: the fixture listeners answer on loopback, so the transport is told that loopback IS
// the private LAN address under test. Production passes no predicate at all.
const LAN_SEAM = (hostname) => hostname === LOOPBACK;

let tmpDir = '';
let savedEnv = null;
const running = [];

before(() => {
  savedEnv = {
    CTM_DATA_DIR: process.env.CTM_DATA_DIR,
  };
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-peer-dial-budget-'));
  process.env.CTM_DATA_DIR = tmpDir;
});

after(async () => {
  for (const entry of running) {
    try { await entry.handle.stop(); } catch { /* expected: a listener that was already stopped */ }
  }
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* expected: already gone */ }
});

test.beforeEach(() => {
  peer._resetForTests();
});

/** One non-internal private address for the LAN listener to mint its leaf for (`bindHost` is loopback). */
function interfacesWith(address) {
  return { en0: [{ address, netmask: WILDCARD_MASK, family: 'IPv4', internal: false }] };
}

/** A REAL pinned TLS listener (lib/lan-listener.js); `handler` owns the HTTP answer, `state` the count. */
async function startFixture(handler) {
  const state = { requests: 0 };
  const entry = { handle: null };
  running.push(entry);
  entry.handle = await lanListener.startLanListeners({
    dataDir: tmpDir,
    primaryPort: 0,
    port: 0,
    bindHost: LOOPBACK,
    networkInterfaces: interfacesWith(LAN_TEN),
    handler: (req, res) => { state.requests += 1; handler(req, res, state); },
    hasPool: () => true,
    logger: { info() {}, warn() {} },
  });
  const row = entry.handle.listeners[0];
  assert.ok(row && row.port > 0, 'fixture: the LAN listener bound an OS-assigned port');
  return { state, port: row.port, fingerprint: row.fingerprint, origin: `https://${LOOPBACK}:${row.port}` };
}

/** The `{v:1, rid, ok:true, result}` frame the peer route answers with. */
function reply(res, result) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ v: 1, rid: 'fixture-rid', ok: true, result }));
}

function peerCallDeps(overrides = {}) {
  return {
    peerFetch: (url, init, options) => peerTransport.peerFetch(url, init, { ...options, isLanHost: LAN_SEAM }),
    signRequest: (input) => signRequest(input, { dataDir: tmpDir }),
    selfInstanceId: () => SELF_ID,
    poolBearer: () => 'ctmpool1_fixture.secret',
    upsertMachineRow: () => 1,
    randomUUID: () => 'peer-rid-1',
    // `now` is deliberately NOT stubbed: the walk's budget arithmetic (`budgetEndsAt`/`connectBudgetMs`)
    // is measured against the real clock, so the code's own 2 000 ms window is the only deadline here.
    ...overrides,
  };
}

/** The row shape: the LAN adverts the walk dials, in order, with the pin the row publishes. */
function lanRow(urls, fingerprint) {
  return {
    instanceId: 'machine-B',
    displayName: 'Box B',
    url: '',
    urls: [],
    lanTls: { fingerprint, urls },
    peer: { memberKey: 'fixture-member-key' },
  };
}

async function waitFor(predicate, label = 'fixture state') {
  await sharedWaitFor(predicate, { label });
  return true;
}

// =============================================================================================
// The connect budget (pure)
// =============================================================================================

test('connectBudgetMs is half the remaining budget, clamped to [250, PIN_HANDSHAKE_TIMEOUT_MS]', () => {
  assert.equal(peerTransport.connectBudgetMs(2000), 1000, '2000 → 1000');
  assert.equal(peerTransport.connectBudgetMs(300), 250, '300 → the 250 ms floor');
  assert.equal(peerTransport.connectBudgetMs(60000), 10000, '60000 → the 10 000 ms ceiling');

  assert.equal(peerTransport.connectBudgetMs(500), 250, 'exactly the floor is the floor');
  assert.equal(peerTransport.connectBudgetMs(20000), 10000, 'above the ceiling is the ceiling');
  assert.equal(peerTransport.connectBudgetMs(0), 250, 'a spent budget floors at 250');
  assert.equal(peerTransport.connectBudgetMs(undefined), 250, 'a non-finite budget floors at 250');
  assert.equal(peerTransport.connectBudgetMs('nonsense'), 250, 'so does a non-numeric one');
});

// =============================================================================================
// A black-holed first candidate cannot spend the walk
// =============================================================================================

test('a 2000 ms peer-lane call walks past a TCP black hole and succeeds on the pinned second candidate', async () => {
  const hold = await startHoldServer({ host: LOOPBACK });
  try {
    const answer = await startFixture((req, res) => reply(res, { via: 'second-candidate' }));
    const holdOrigin = `https://${LOOPBACK}:${hold.port}`;
    // The row advertises BOTH addresses as LAN adverts, black hole FIRST — the incident's shape. The
    // pin is the answering listener's leaf, so the second candidate is dialled under its pin.
    const row = lanRow([holdOrigin, answer.origin], answer.fingerprint);
    const deps = peerCallDeps();

    const out = await peer.peerCall({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, targetRow: row, deadlineMs: 2000 }, deps);

    assert.equal(out.ok, true, 'the call succeeded on the second candidate');
    assert.deepEqual(out.result, { via: 'second-candidate' }, 'and it is the answering candidate that carried it');
    assert.equal(answer.state.requests, 1, 'exactly one request reached the answering listener');

    // The black hole was abandoned at ITS connect bound (half the remaining budget), classified
    // pre-wire — NOT the total `peer_deadline`, which would have ended the walk final.
    const status = peer.peerStatus().find((entry) => entry.instanceId === 'machine-B');
    const holdEntry = status.candidates.find((candidate) => candidate.url === holdOrigin);
    assert.ok(holdEntry, 'the black-holed candidate is recorded');
    assert.equal(holdEntry.lastError, CONNECT_DEADLINE, 'it failed machine_connect_deadline, not peer_deadline');
    const answerEntry = status.candidates.find((candidate) => candidate.url === answer.origin);
    assert.ok(answerEntry.lastOkAt > 0, 'and the second candidate is recorded healthy');
  } finally {
    try { await hold.close(); } catch { /* expected: the hold server may already be closed */ }
  }
});

// =============================================================================================
// A deadline AFTER the request was written stays post-wire (`peer_deadline`)
// =============================================================================================

test('a deadline after the request bytes were written is peer_deadline (post-wire), never machine_connect_deadline', async () => {
  // The server accepts TLS and READS the request, then never answers — so the dial is past the wire.
  const fixture = await startFixture(() => { /* read and hold: never answer */ });
  const row = lanRow([fixture.origin], fixture.fingerprint);
  const controller = new AbortController();

  const pending = peerTransport.peerFetch(`${fixture.origin}${PEER_PATH}`, { method: 'POST', body: '{"v":1}', signal: controller.signal }, {
    row, isLanHost: LAN_SEAM, remainingMs: 2000,
  });
  pending.then(() => {}, () => {}); // asserted below; an unhandled rejection must not race the abort

  // The abort fires only once the request REALLY arrived — the causal barrier, never a sleep.
  await waitFor(() => fixture.state.requests === 1, 'the request reached the listener');
  const reason = Object.assign(new Error('peer_deadline'), { code: 'peer_deadline' });
  controller.abort(reason);

  const caught = await pending.then(() => null, (error) => error);
  assert.equal(caught, reason, 'the caller\'s own deadline reason is the rejection, not a connect-budget error');
  assert.equal(caught.code, 'peer_deadline', 'the code is peer_deadline — post-wire');
  assert.notEqual(caught.code, CONNECT_DEADLINE, 'a request that WAS written is never reclassified as pre-wire');
});

test('the peer lane reports such a post-wire deadline as outcome_unknown — final, never replayed', async () => {
  const fixture = await startFixture((req) => { req.resume(); /* read the request, answer nothing */ });
  const row = lanRow([fixture.origin], fixture.fingerprint);
  const deps = peerCallDeps();

  const out = await peer.peerCall({ callerSessionId: 'sess-1', op: 'exec', args: {}, targetRow: row, deadlineMs: 1200 }, deps);

  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'outcome_unknown', 'the box may have run the op: post-wire is final');
  assert.equal(out.error.preWire, false);
  assert.equal(fixture.state.requests, 1, 'the request reached the listener before the deadline fired');
});

// =================================================================================================
// The former `link-budget` test file, folded in to stay under the test-file ceiling. Every case keeps its name;
// its fixtures and hooks are scoped to this describe.
// =================================================================================================
describe('link-budget', () => {
  // Low-connectivity operation:
  //
  // One budget function (`linkBudgetMs`) and one cadence function (`cadenceMs`) in
  // lib/link-quality-wiring.js; every budget site reads the first, the cadence pollers the second; the pool
  // config and sync manifest answer 304 to a caller that already holds the bytes.
  //
  // Every estimator is SEEDED through lib/link-quality.js's own API (`observeRtt`), every clock is
  // injected, and the pollers run against in-process fakes (an in-memory better-sqlite3 pool db, a fake
  // box fetch) — no server, no port, no wall-clock bound. Machine names are placeholders (box-a/box-b).
  //

  const T0 = 1_700_000_000_000;
  let savedAdapt;

  beforeEach(() => {
    savedAdapt = process.env.CTM_LINK_QUALITY_ADAPT;
    delete process.env.CTM_LINK_QUALITY_ADAPT;
    lq._resetForTests();
    lqWiring._resetForTests();
  });
  afterEach(() => {
    if (savedAdapt === undefined) delete process.env.CTM_LINK_QUALITY_ADAPT;
    else process.env.CTM_LINK_QUALITY_ADAPT = savedAdapt;
    lq._resetForTests();
    lqWiring._resetForTests();
  });

  /** Seed one box's estimator: a first sample `s` gives SRTT s, RTTVAR s/2, so RTO = s + max(100, 2s). */
  function seed(machineId, sampleMs, now = () => T0) {
    const est = lq.forMachine(machineId, { now });
    est.observeRtt(sampleMs);
    return est;
  }

  // ---------------------------------------------------------------------------------------------
  // linkBudgetMs
  // ---------------------------------------------------------------------------------------------

  test('linkBudgetMs is the floor when the flag is off or the box is unmeasured, else min(ceiling, max(floor, rtts·rto))', () => {
    assert.equal(lqWiring.linkBudgetMs('box-a', 2000), 2000, 'no estimator at all: the floor');
    lq.forMachine('box-a', { now: () => T0 }); // an estimator with NO samples
    assert.equal(lqWiring.linkBudgetMs('box-a', 2000), 2000, 'no samples: the floor');

    const est = seed('box-a', 1000); // RTO = 1000 + 2000 = 3000
    assert.equal(est.snapshot().rtoMs, 3000);
    assert.equal(lqWiring.linkBudgetMs('box-a', 2000), 12_000, 'default rtts 4');
    assert.equal(lqWiring.linkBudgetMs('box-a', 2000, { rtts: 3 }), 9000);
    assert.equal(lqWiring.linkBudgetMs('box-a', 2000, { rtts: 4, ceilingMs: 10_000 }), 10_000, 'capped at the ceiling');
    assert.equal(lqWiring.linkBudgetMs('box-a', 20_000, { rtts: 4, ceilingMs: 15_000 }), 20_000, 'a ceiling below the floor never shrinks it');
    assert.equal(lqWiring.linkBudgetMs('box-a', 50_000), 50_000, 'a fast link keeps the floor');
    assert.equal(lqWiring.linkBudgetMs('box-a', 2000, { rtts: 100 }), 60_000, 'default ceiling 60 s');

    process.env.CTM_LINK_QUALITY_ADAPT = '0';
    assert.equal(lqWiring.linkBudgetMs('box-a', 2000), 2000, 'flag off: the floor, samples or not');
  });

  // ---------------------------------------------------------------------------------------------
  // The fleet member deadline at RTO 2.2 s, and a member answering after 4 s is listed
  // ---------------------------------------------------------------------------------------------

  test('at RTO >= 2 200 ms the fleet member deadline is >= 8 800 ms, and a member answering after 4 s is listed', async () => {
    const fleet = require('../lib/fleet-session-lists');
    const est = seed('box-a', 734); // RTO 734 + 1468 = 2202
    assert.equal(est.snapshot().rtoMs, 2202);
    const deadline = fleet.memberDeadlineMs(fleet.FLEET_LIST_MEMBER_DEADLINE_MS, 'box-a');
    assert.ok(deadline >= 8800, `member deadline ${deadline} >= 8800 (4 RTO)`);
    assert.equal(fleet.fanoutDeadlineMs(fleet.FLEET_LIST_MEMBER_DEADLINE_MS, [{ instanceId: 'box-a' }, { instanceId: 'box-b' }]), deadline,
      'the fan-out waits for its slowest measured member');

    // The fan-out itself, on a manual clock: box-a answers at t = 4 000 ms.
    let now = 0;
    const timers = [];
    const setTimeoutFn = (fn, ms) => { const t = { fn, at: now + ms, live: true }; timers.push(t); return t; };
    const clearTimeoutFn = (t) => { if (t) t.live = false; };
    let answer;
    const answered = new Promise((resolve) => { answer = resolve; });
    const pending = fleet.fanOutMembers([{ instanceId: 'box-a', displayName: 'box-a' }], {
      route: 'GET /api/recent-sessions', pathname: '/api/recent-sessions', search: '',
      parse: (result) => ({ error: false, rows: result.rows, body: result }),
    }, {
      forward: () => answered,
      setTimeoutFn, clearTimeoutFn,
      deadlineMs: fleet.FLEET_LIST_MEMBER_DEADLINE_MS,
    });
    const advance = (ms) => { now += ms; for (const t of timers) if (t.live && t.at <= now) { t.live = false; t.fn(); } };
    advance(4000); // past the old 2 000 ms floor
    answer({ rows: [{ id: 'row-1' }] });
    const result = await pending;
    assert.equal(result.statuses.get('box-a'), 'ok', 'listed, not "timeout"');
    assert.equal(result.lists.length, 1);

    // Control: with the flag off the same 4 s answer is a timeout (today's 2 000 ms).
    process.env.CTM_LINK_QUALITY_ADAPT = '0';
    now = 0;
    timers.length = 0;
    const late = fleet.fanOutMembers([{ instanceId: 'box-a' }], {
      route: 'r', pathname: '/p', search: '', parse: (r) => ({ error: false, rows: r.rows, body: r }),
    }, { forward: () => new Promise(() => {}), setTimeoutFn, clearTimeoutFn, deadlineMs: fleet.FLEET_LIST_MEMBER_DEADLINE_MS });
    advance(2000);
    assert.equal((await late).statuses.get('box-a'), 'timeout');
  });

  // ---------------------------------------------------------------------------------------------
  // Flag off: every site uses its old constant
  // ---------------------------------------------------------------------------------------------

  const LIB = path.join(__dirname, '..', 'lib');
  // [file, floor constant, rtts, ceilingMs]. The constant stays the floor; with the flag off
  // linkBudgetMs returns exactly it.
  const S_B_SITES = [
    ['fleet-session-lists.js', 'FLEET_LIST_MEMBER_DEADLINE_MS', 2000, 4, 15_000],
    ['fleet-demand-probe.js', 'FLEET_DEMAND_PROBE_MS', 2500, 4, 15_000],
    ['fleet-demand-probe.js', 'FLEET_DEMAND_PROBE_DIAL_MS', 2000, 4, 15_000],
    ['machine-registry/parts/01-probe-agent.js', 'DEFAULT_TIMEOUT_MS', 3000, 3, 15_000],
    ['machine-lan-repin.js', 'DEFAULT_TIMEOUT_MS', 3000, 3, 15_000],
    ['peer-transport.js', 'LAN_KEY_PROOF_TIMEOUT_MS', 3000, 3, 15_000],
    ['reach-dialer.js', 'WAKE_PONG_DEADLINE_MS', 3000, 2, 10_000],
    ['peer-identity.js', 'PROBE_TIMEOUT_MS', 4000, 3, 20_000],
    ['peer-identity.js', 'VERIFY_TIMEOUT_MS', 5000, 3, 20_000],
    ['pool-config.js', 'FORWARD_TIMEOUT_MS', 5000, 4, 20_000],
    ['remote-catalog-request.js', 'DEFAULT_CATALOG_TIMEOUT_MS', 5000, 4, 20_000],
    ['machine-access-status.js', 'ACCESS_STATUS_DEADLINE_MS', 5000, 4, 20_000],
    ['hub-bridge-peer.js', 'PROBE_DEADLINE_MS', 5000, 4, 20_000],
    ['session-context-locator.js', 'SESSION_PROBE_DEADLINE_MS', 5000, 4, 20_000],
    ['session-context-locator.js', 'POOL_SEARCH_MEMBER_DEADLINE_MS', 5000, 4, 20_000],
    ['fleet-hub.js', 'FLEET_STATUS_TIMEOUT_MS', 5000, 4, 20_000],
    ['hub-bridge.js', 'REFRESH_DEFAULT_BUDGET_MS', 5000, 4, 20_000],
    ['population-member-read.js', 'MEMBER_READ_DEADLINE_MS', 8000, 4, 14_000],
    ['peer-transport.js', 'PIN_HANDSHAKE_TIMEOUT_MS', 10_000, 5, 30_000],
    ['peer-transport.js', 'PEER_DIAL_HANDSHAKE_MS', 10_000, 5, 30_000],
    ['remote-machine-proxy.js', 'DEFAULT_TIMEOUT_MS', 10_000, 5, 30_000],
    ['peer-path.js', 'TUNNEL_DEADLINE_MS', 10_000, 5, 30_000],
    ['peer-stream-forward.js', 'FORWARD_IDLE_FLOOR_MS', 30_000, 8, 120_000],
    // Low-connectivity: the cross-machine deadlines the census
    // missed. Same contract — the quoted constant stays the floor, so flag-off is exactly today.
    // (`pool-config.js`/`FORWARD_TIMEOUT_MS` is already row 10 above; it is not repeated.)
    ['api/reach.js', 'PEER_DIAL_TIMEOUT_MS', 10_000, 5, 30_000],
    ['reach-dialer.js', 'REACH_DIAL_HANDSHAKE_MS', 10_000, 5, 30_000],
    ['peer-tunnel.js', 'TARGET_CONNECT_DEADLINE_MS', 5_000, 4, 20_000],
    ['api/owner-asks.js', 'SEEN_FORWARD_TIMEOUT_MS', 5_000, 4, 20_000],
    ['fleet-fsevents-watch.js', 'FLEET_FSEVENTS_TIMEOUT_MS', 10_000, 5, 30_000],
    ['api/machine-pool.js', 'ADOPT_TIMEOUT_MS', 10_000, 5, 30_000],
    ['api/machine-pool.js', 'ROSTER_PUSH_TIMEOUT_MS', 10_000, 5, 30_000],
    ['api/machine-directory-pairing.js', 'PAIR_PROBE_TIMEOUT_MS', 5_000, 4, 20_000],
    ['api/machine-directory-pairing.js', 'PAIR_PUSH_TIMEOUT_MS', 10_000, 5, 30_000],
    ['api/machines/parts/01-self-hub.js', 'PAIR_PUSH_TIMEOUT_MS', 10_000, 5, 30_000],
    ['fleet-hub.js', 'FLEET_SEND_TIMEOUT_MS', 120_000, 8, 600_000],
    ['agent-bundle/push.js', 'DEFAULT_BUDGET_MS', 10_000, 5, 30_000],
  ];

  test('with CTM_LINK_QUALITY_ADAPT=0 every site\'s budget is its old constant (one parameterised table)', () => {
    for (const [, , , rtts] of S_B_SITES) assert.ok(rtts > 0);
    // A very SLOW measured box, so EVERY row's declared shape exceeds its floor — including
    // fleet-hub's 120 s bundle send (8 × 90 000 = 720 000 > 120 000). With the flag ON every budget grows.
    seed('box-a', 30_000); // RTO 90 000 ms
    for (const [file, name, floor, rtts, ceilingMs] of S_B_SITES) {
      // LOGICAL source: a split entry (lib/peer-transport.js, lib/api/machine-pool.js) is judged as
      // the module the row names, not as its loader (which holds none of the constants).
      const source = readLogicalSource(path.join(LIB, file));
      assert.match(source, new RegExp(`const ${name} = ${floor.toLocaleString('en-US').replace(/,/g, '_?')};|const ${name} = FORWARD_DEADLINE_MS;`),
        `${file}: ${name} is still today's ${floor} ms (the floor)`);
      assert.match(source, /linkBudgetMs\(/, `${file} reads linkBudgetMs`);
      assert.ok(lqWiring.linkBudgetMs('box-a', floor, { rtts, ceilingMs }) > floor, `${file}/${name}: flag ON stretches it`);
    }
    process.env.CTM_LINK_QUALITY_ADAPT = '0';
    for (const [file, name, floor, rtts, ceilingMs] of S_B_SITES) {
      assert.equal(lqWiring.linkBudgetMs('box-a', floor, { rtts, ceilingMs }), floor, `${file}/${name}: flag off is exactly ${floor}`);
    }
    // The exported per-site helpers, flag off, for the same slow box.
    const fleet = require('../lib/fleet-session-lists');
    const demand = require('../lib/fleet-demand-probe');
    const peerTransport = require('../lib/peer-transport');
    assert.equal(fleet.memberDeadlineMs(2000, 'box-a'), 2000);
    assert.deepEqual(demand.demandProbeBudgets(['box-a']), { dialMs: 2000, budgetMs: 2500 });
    assert.equal(peerTransport.pinHandshakeCeilingMs({ instanceId: 'box-a' }), 10_000);
    assert.equal(peerTransport.boundedPeerWsOptions('https://box-a.example', { instanceId: 'box-a' }).handshakeTimeout, 10_000);
    assert.equal(lqWiring.cadenceMs('box-a', 15_000, () => 0.9), 15_000, 'flag off: the cadence is the base, no jitter');
  });

  test('flag ON, the same helpers stretch for the slow box (and keep the dial under the demand budget)', () => {
    seed('box-a', 3000); // RTO 9 000 ms
    const fleet = require('../lib/fleet-session-lists');
    const demand = require('../lib/fleet-demand-probe');
    const peerTransport = require('../lib/peer-transport');
    assert.equal(fleet.memberDeadlineMs(2000, 'box-a'), 15_000, '4 RTO capped at 15 s');
    const budgets = demand.demandProbeBudgets(['box-a', 'box-b']);
    assert.equal(budgets.dialMs, 15_000);
    assert.equal(budgets.budgetMs, 15_500, 'the 500 ms margin over the dial is kept');
    assert.equal(peerTransport.pinHandshakeCeilingMs({ instanceId: 'box-a' }), 30_000);
    assert.equal(peerTransport.connectBudgetMs(80_000, peerTransport.pinHandshakeCeilingMs({ instanceId: 'box-a' })), 30_000);
    assert.equal(peerTransport.connectBudgetMs(80_000), 10_000, 'no ceiling argument: today\'s 10 s');
  });

  // ---------------------------------------------------------------------------------------------
  // Two of the newly converted sites: at RTO 2 200 ms, and their floor with no samples
  // ---------------------------------------------------------------------------------------------

  test('at RTO 2 200 ms the tunnel connect (4 RTO) and the fleet bundle send (8 RTO) budgets are >= 8 800 / 17 600 ms; unmeasured both are today\'s constant', () => {
    const tunnel = require('../lib/peer-tunnel');
    const fleetHub = require('../lib/fleet-hub');
    // Site 3's own constant is the floor (and is what the source passes); site 10's likewise.
    const TUNNEL = { rtts: 4, ceilingMs: 20_000 };
    const SEND = { rtts: 8, ceilingMs: 600_000 };
    assert.equal(tunnel.TARGET_CONNECT_DEADLINE_MS, 5_000);
    assert.equal(fleetHub.FLEET_SEND_TIMEOUT_MS, 120_000);

    // No samples for 'box-none': both are exactly today's constant (the floor), adapted or not.
    assert.equal(lqWiring.linkBudgetMs('box-none', tunnel.TARGET_CONNECT_DEADLINE_MS, TUNNEL), 5_000);
    assert.equal(lqWiring.linkBudgetMs('box-none', fleetHub.FLEET_SEND_TIMEOUT_MS, SEND), 120_000);

    const est = seed('box-a', 734); // RTO 734 + 1468 = 2202
    assert.equal(est.snapshot().rtoMs, 2202);
    const tunnelBudget = lqWiring.linkBudgetMs('box-a', tunnel.TARGET_CONNECT_DEADLINE_MS, TUNNEL);
    const sendBudget = lqWiring.linkBudgetMs('box-a', fleetHub.FLEET_SEND_TIMEOUT_MS, SEND);
    assert.ok(tunnelBudget >= 8_800, `tunnel connect budget ${tunnelBudget} >= 8 800 (4 RTO)`);
    assert.ok(sendBudget >= 17_600, `fleet bundle send budget ${sendBudget} >= 17 600 (8 RTO)`);
  });

  // ---------------------------------------------------------------------------------------------
  // cadenceMs
  // ---------------------------------------------------------------------------------------------

  test('cadenceMs is ×1/×2/×4/×1 for good/fair/poor/down within ±20 %, and the base when off or unmeasured', () => {
    const base = 15_000;
    assert.equal(lqWiring.cadenceMs('box-a', base), base, 'unmeasured: the base');
    const within = (value, factor) => value >= base * factor * 0.8 - 1e-9 && value <= base * factor * 1.2 + 1e-9;

    let clock = T0;
    const now = () => clock;
    const est = lq.forMachine('box-a', { now });
    est.observeRtt(200); // RTO 600 -> good after the 20 s upgrade hold
    est.observeInbound(10);
    clock += 21_000;
    est.observeInbound(10);
    assert.equal(est.tier(), 'good');
    for (const r of [0, 0.5, 1]) assert.ok(within(lqWiring.cadenceMs('box-a', base, () => r), 1), `good ×1 (r=${r})`);
    assert.equal(lqWiring.cadenceMs('box-a', base, () => 0), base * 0.8);
    assert.equal(lqWiring.cadenceMs('box-a', base, () => 1), base * 1.2);

    const fair = seed('box-b', 600, now); // RTO 1 800: fair
    assert.equal(fair.tier(), 'fair');
    for (const r of [0, 0.5, 1]) assert.ok(within(lqWiring.cadenceMs('box-b', base, () => r), 2), `fair ×2 (r=${r})`);

    const poor = seed('box-c', 4000, now); // RTO 12 000: poor
    assert.equal(poor.tier(), 'poor');
    for (const r of [0, 0.5, 1]) assert.ok(within(lqWiring.cadenceMs('box-c', base, () => r), 4), `poor ×4 (r=${r})`);

    const down = seed('box-d', 4000, now);
    down.noteDialFailed();
    assert.equal(down.tier(), 'down');
    for (const r of [0, 0.5, 1]) assert.ok(within(lqWiring.cadenceMs('box-d', base, () => r), 1), `down keeps the base ×1 (r=${r})`);

    process.env.CTM_LINK_QUALITY_ADAPT = '0';
    assert.equal(lqWiring.cadenceMs('box-c', base, () => 1), base, 'flag off: the base');
  });

  test('cadenceDue/refreshDue keep today\'s count on a good link and skip ticks on a poor one', () => {
    // Unmeasured (or good): every 15 s tick is due — today's count.
    assert.equal(lqWiring.cadenceDue('box-a', T0, T0 + 15_000, 15_000), true);
    assert.equal(lqWiring.refreshDue('box-a', T0, T0 + 60_000, 60_000), true);
    assert.equal(lqWiring.refreshDue('box-a', T0, T0 + 59_999, 60_000), false, 'the 60 s comparison is exactly today\'s');
    seed('box-c', 4000); // poor
    const half = () => 0.5; // interval exactly base × 4
    assert.equal(lqWiring.cadenceDue('box-c', T0, T0 + 45_000, 15_000, half), false);
    assert.equal(lqWiring.cadenceDue('box-c', T0, T0 + 60_000, 15_000, half), true);
    assert.equal(lqWiring.refreshDue('box-c', T0, T0 + 120_000, 60_000, half), false);
    assert.equal(lqWiring.refreshDue('box-c', T0, T0 + 240_000, 60_000, half), true);
  });

  // ---------------------------------------------------------------------------------------------
  // The pool config: the 304 revalidation and the request count at tier poor
  // ---------------------------------------------------------------------------------------------

  function poolNode({ instanceId, members = [], now, forward }) {
    const { createPoolConfig } = require('../lib/pool-config');
    const registry = require('../lib/pool-config-registry');
    const { POOL_CONFIG_REGISTERS_DDL } = require('../lib/migrations/v79-pool-config-registers');
    const db = new Database(':memory:');
    db.exec(POOL_CONFIG_REGISTERS_DDL);
    const store = new Map();
    const adapters = {
      read: async (entry) => (store.has(entry.key) ? store.get(entry.key) : null),
      apply: async (entry, value) => { store.set(entry.key, value); },
      clear: async (entry) => { store.set(entry.key, null); },
    };
    const pool = createPoolConfig({
      db, registry, adapters, selfInstanceId: instanceId, machineRows: () => members, forward, now,
      log: { warn() {}, info() {}, error() {} },
    });
    return { db, store, pool };
  }

  /** A forward that serves the member through the REAL GET /api/pool/config handler (lib/api/pool-config.js). */
  function routeForward(memberPool, calls) {
    const route = require('../lib/api/pool-config');
    return async ({ machine, pathname, method, ifNoneMatch, purpose }) => {
      calls.push({ instanceId: machine && machine.instanceId, pathname, method, ifNoneMatch: ifNoneMatch || '', purpose });
      route.configure({ pool: memberPool });
      const req = { method, headers: ifNoneMatch ? { 'if-none-match': ifNoneMatch } : {} };
      const out = { status: 0, headers: {}, body: '' };
      const res = {
        writeHead(status, headers) { out.status = status; out.headers = headers || {}; },
        end(body) { out.body = body ? String(body) : ''; },
      };
      await route.handleGet(req, res);
      return { ok: true, status: out.status, text: out.body, ...(out.headers.ETag ? { etag: out.headers.ETag } : {}) };
    };
  }

  test('an unchanged pool-config body -> the second GET gets 304 with an empty body, and reach is recorded as on a 200', async () => {
    const member = poolNode({ instanceId: 'box-s', now: () => T0 });
    member.store.set('ctm.program_lane_suggestion', { lane: 'member' });
    await member.pool.tickLocal();
    const calls = [];
    let clock = T0;
    const hub = poolNode({ instanceId: 'hub-h', members: [{ instanceId: 'box-s' }], now: () => clock, forward: routeForward(member.pool, calls) });

    await hub.pool.sweepMembers();
    const first = hub.pool.snapshot().members.find((m) => m.instanceId === 'box-s');
    assert.equal(first.reachable, true);
    assert.equal(calls[0].ifNoneMatch, '', 'the first GET holds no validator');
    assert.equal(calls[0].purpose, 'pool-config', 'the GET names its purpose');

    clock += 15_000;
    const answers = [];
    const spy = routeForward(member.pool, calls);
    const hub2Forward = async (request) => { const r = await spy(request); answers.push(r); return r; };
    // Same hub, same member: re-run the sweep through the spy so the 304 itself is observable.
    hub.pool.stop();
    const hubSpy = poolNode({ instanceId: 'hub-h', members: [{ instanceId: 'box-s' }], now: () => clock, forward: hub2Forward });
    await hubSpy.pool.sweepMembers(); // learns the validator (200)
    clock += 15_000;
    await hubSpy.pool.sweepMembers(); // asks with If-None-Match
    const second = answers[answers.length - 1];
    assert.match(calls[calls.length - 1].ifNoneMatch, /^"[0-9a-f]{16}"$/, 'the GET carried the strong ETag (sha256, 16 hex)');
    assert.equal(second.status, 304);
    assert.equal(second.text, '', '304: no body');
    const view = hubSpy.pool.snapshot().members.find((m) => m.instanceId === 'box-s');
    assert.equal(view.reachable, true, 'reach recorded exactly as a 200');
    assert.equal(view.readAt, clock, 'readAt moved on the 304');
    assert.deepEqual(view.registers.map((r) => r.key), first.registers.map((r) => r.key), 'the held registers were reused');
  });

  test('10 simulated minutes at tier poor with an unchanged body -> <= 25 % of today\'s pool-config requests', async () => {
    const realRandom = Math.random;
    Math.random = () => 0.5; // a deterministic jitter centre (×4 exactly)
    try {
      const count = async ({ adapt }) => {
        if (adapt) delete process.env.CTM_LINK_QUALITY_ADAPT;
        else process.env.CTM_LINK_QUALITY_ADAPT = '0';
        lq._resetForTests();
        seed('box-s', 4000); // poor
        const member = poolNode({ instanceId: 'box-s', now: () => T0 });
        member.store.set('ctm.program_lane_suggestion', { lane: 'member' });
        await member.pool.tickLocal();
        const calls = [];
        let clock = T0;
        const hub = poolNode({ instanceId: 'hub-h', members: [{ instanceId: 'box-s' }], now: () => clock, forward: routeForward(member.pool, calls) });
        for (let t = 0; t < 600_000; t += 15_000) {
          clock = T0 + t;
          await hub.pool.sweepMembers();
        }
        return { requests: calls.length, notModified: calls.filter((c) => c.ifNoneMatch).length };
      };
      const today = await count({ adapt: false });
      const now = await count({ adapt: true });
      assert.equal(today.requests, 40, 'today: one GET per 15 s tick');
      assert.ok(now.requests <= today.requests * 0.25, `pool-config: ${now.requests} <= 25 % of ${today.requests}`);
      assert.equal(now.notModified, now.requests - 1, 'every GET after the first revalidated (304)');
      // eslint-disable-next-line no-console
      console.log(`[pool-config] requests today=${today.requests} poor=${now.requests} (304s ${now.notModified})`);
    } finally {
      Math.random = realRandom;
    }
  });

  // ---------------------------------------------------------------------------------------------
  // The registry sweep: no HTTP manifest probe on link-inbound, and the purposes
  // ---------------------------------------------------------------------------------------------

  const ANSWERS = {
    '/api/sync/manifest': (box) => ({ manifest: { instanceId: box } }),
    '/api/access/status': (box) => ({ schema: 1, instanceId: box, checkedAt: T0, revision: 1, methods: [] }),
    '/api/providers/login-state': () => ({ providers: { claude: { account: { signedIn: true } }, codex: { account: { signedIn: true } } } }),
    '/api/models/available-agents': () => ({ ok: true, agents: { dsh: { available: true } } }),
    '/api/agent-skills/inventory': () => ({ platform: 'linux', checkedAt: T0, skills: [], base: { items: [] } }),
    '/api/models/availability': () => 404,
    '/api/host/stats': () => ({ latest: { at: T0, cpu: 0.5 } }),
    '/api/pool/roster': () => 404,
  };

  function fakeDb(rows) {
    const map = new Map(rows.map((row) => [row.instanceId, { ...row }]));
    return {
      rows: map,
      listMachineRows: () => [...map.values()].map((row) => ({ ...row })),
      upsertMachineRow(row) { map.set(row.instanceId, { ...(map.get(row.instanceId) || {}), ...row }); return 1; },
      recordMachineProbe(id, patch) {
        const row = map.get(id);
        if (!row) return 0;
        map.set(id, { ...row, health: String(patch.health || row.health), healthDetail: String(patch.healthDetail || ''), lastSeenAt: Number(patch.lastSeenAt ?? row.lastSeenAt) || 0 });
        return 1;
      },
      deleteMachineRow(id) { return map.delete(id) ? 1 : 0; },
      replaceRosterMachines() { return { upserted: 0, deleted: 0 }; },
    };
  }

  function boxFetch() {
    const calls = [];
    const impl = async (url, init) => {
      const { hostname, pathname } = new URL(url);
      calls.push({ box: hostname, pathname, purpose: init && init.purpose, revalidate: init && init.revalidate });
      await Promise.resolve();
      const answer = ANSWERS[pathname] ? ANSWERS[pathname](hostname) : 404;
      if (typeof answer === 'number') return { ok: false, status: answer, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => answer };
    };
    impl.calls = calls;
    return impl;
  }

  function machineRow(id) {
    return { instanceId: id, displayName: id, url: `http://${id}:3556`, memdaUrl: '', enabled: 1, health: 'unknown', healthDetail: '', lastSeenAt: 0 };
  }

  /** Make box `id`'s machine link open and freshly inbound at `at` (lib/link-quality-wiring.js's own entry points). */
  function linkInbound(link, at) {
    const deps = { now: () => at };
    if (!link.helloDone) { lqWiring.noteHello(link, deps); link.helloDone = true; }
    lqWiring.noteInbound(link, Buffer.alloc(16), deps);
  }

  test('every read of a fake registry sweep carries a named purpose (never unspecified)', async () => {
    const registry = require('../lib/machine-registry');
    registry._resetMachineRegistryStateForTests();
    const db = fakeDb([machineRow('box-a'), machineRow('box-b')]);
    const fetchImpl = boxFetch();
    await registry.probeMachinesOnce({ fetchImpl }, { db, now: () => T0, awayPathProxyExists: false });
    assert.ok(fetchImpl.calls.length >= 12, `the sweep read both boxes (${fetchImpl.calls.length} reads)`);
    for (const call of fetchImpl.calls) {
      assert.match(String(call.purpose || ''), /^(sync-manifest|probe-[a-z-]+)$/, `${call.pathname} carries purpose=${call.purpose}`);
    }
    const manifest = fetchImpl.calls.find((call) => call.pathname === '/api/sync/manifest');
    assert.equal(manifest.purpose, 'sync-manifest');
    assert.equal(manifest.revalidate, true, 'the manifest probe revalidates with If-None-Match');
    assert.deepEqual(lqWiring.probeRequestInit('/api/host/stats?latest=1'), { purpose: 'probe-host-stats' });
    // The other pollers: the session forward (tests/peer-stream-forward-dial-detail.test.js, describe `peer-stream-forward-idle`), the
    // pool config and the hub_* lane, whose peerFetch init names `hub-bridge:<op>`.
    assert.match(fs.readFileSync(path.join(LIB, 'hub-bridge-peer.js'), 'utf8'), /purpose: `hub-bridge:\$\{/);
    registry._resetMachineRegistryStateForTests();
  });

  test('a box whose link is link-inbound gets NO HTTP manifest probe on the tick sweep, and stays reachable', async () => {
    const registry = require('../lib/machine-registry');
    registry._resetMachineRegistryStateForTests();
    const db = fakeDb([machineRow('box-a')]);
    const link = { machineInstanceId: 'box-a' };
    const fetchImpl = boxFetch();

    linkInbound(link, T0);
    await registry.probeMachinesOnce({ fetchImpl, sweepTickMs: 15_000 }, { db, now: () => T0, awayPathProxyExists: false });
    assert.equal(fetchImpl.calls.filter((c) => c.pathname === '/api/sync/manifest').length, 1, 'the first sweep probes (nothing to replay yet)');
    assert.equal(db.rows.get('box-a').health, 'reachable');

    fetchImpl.calls.length = 0;
    linkInbound(link, T0 + 15_000);
    const result = await registry.probeMachinesOnce({ fetchImpl, sweepTickMs: 15_000 }, { db, now: () => T0 + 15_000, awayPathProxyExists: false });
    assert.equal(fetchImpl.calls.filter((c) => c.pathname === '/api/sync/manifest').length, 0, 'NO HTTP manifest probe for the link-inbound box');
    assert.deepEqual(fetchImpl.calls.map((c) => c.pathname), [], 'and nothing else inside the 60 s refresh stamps');
    assert.equal(result.reachable, 1);
    assert.equal(db.rows.get('box-a').health, 'reachable', 'its health stays reachable');

    // Control: a demand/diagnostic call (no tick period) always probes.
    await registry.probeMachinesOnce({ fetchImpl }, { db, now: () => T0 + 16_000, awayPathProxyExists: false });
    assert.equal(fetchImpl.calls.filter((c) => c.pathname === '/api/sync/manifest').length, 1, 'an explicit probe is never replayed');

    // And a box whose link went quiet (> 45 s with no inbound) is probed over HTTP again.
    fetchImpl.calls.length = 0;
    await registry.probeMachinesOnce({ fetchImpl, sweepTickMs: 15_000 }, { db, now: () => T0 + 75_000, awayPathProxyExists: false });
    assert.equal(fetchImpl.calls.filter((c) => c.pathname === '/api/sync/manifest').length, 1, 'no link-inbound proof, so the HTTP probe runs');

    process.env.CTM_LINK_QUALITY_ADAPT = '0';
    fetchImpl.calls.length = 0;
    linkInbound(link, T0 + 90_000);
    await registry.probeMachinesOnce({ fetchImpl, sweepTickMs: 15_000 }, { db, now: () => T0 + 90_000, awayPathProxyExists: false });
    assert.equal(fetchImpl.calls.filter((c) => c.pathname === '/api/sync/manifest').length, 1, 'flag off: today\'s probe every tick');
    registry._resetMachineRegistryStateForTests();
  });

  test('10 simulated minutes at tier poor -> the registry sweep (manifest + 60 s chain) makes <= 25 % of today\'s requests', async () => {
    const registry = require('../lib/machine-registry');
    const realRandom = Math.random;
    Math.random = () => 0.5;
    try {
      const count = async ({ adapt }) => {
        if (adapt) delete process.env.CTM_LINK_QUALITY_ADAPT;
        else process.env.CTM_LINK_QUALITY_ADAPT = '0';
        registry._resetMachineRegistryStateForTests();
        lq._resetForTests();
        lqWiring._resetForTests();
        const db = fakeDb([machineRow('box-a')]);
        const link = { machineInstanceId: 'box-a' };
        const fetchImpl = boxFetch();
        for (let t = 0; t < 600_000; t += 15_000) {
          linkInbound(link, T0 + t);
          if (t === 0) lq.forMachine('box-a').observeRtt(4000); // tier poor (RTO 12 s, the link still delivers frames)
          await registry.probeMachinesOnce({ fetchImpl, sweepTickMs: 15_000 }, { db, now: () => T0 + t, awayPathProxyExists: false });
          assert.equal(db.rows.get('box-a').health, 'reachable', `t=${t}: reachable throughout`);
        }
        return fetchImpl.calls.length;
      };
      const today = await count({ adapt: false });
      const poor = await count({ adapt: true });
      assert.ok(poor <= today * 0.25, `registry sweep: ${poor} <= 25 % of ${today}`);
      // eslint-disable-next-line no-console
      console.log(`[registry-sweep] requests today=${today} poor=${poor}`);
    } finally {
      Math.random = realRandom;
      registry._resetMachineRegistryStateForTests();
    }
  });

  // ---------------------------------------------------------------------------------------------
  // The unreachable-member dial park — the park rules, and the probe-sweep half:
  //
  // The park lives in ONE place (lib/link-quality-wiring.js) and stretches a long-silent `unreachable`
  // row's interval with its silence (cap 5 min). Every other row keeps today's cadence byte-for-byte.
  // The pool-config half, plus the replication cases, live in tests/pool-config-replication.test.js (that file
  // already drives the pool-config sweep with a fake clock); the probe sweep is driven here, reusing
  // this file's own fakeDb/boxFetch harness unchanged.
  // ---------------------------------------------------------------------------------------------

  test('parkedIntervalMs — only an `unreachable` row silent >= 10 min parks, at min(cap, max(base, silence/10))', () => {
    const BASE = 15_000;
    const DAY = 86_400_000;
    const silent = (ms) => ({ health: 'unreachable', lastSeenAt: T0 - ms });
    // {reachable, any silence} -> 0 (and every non-unreachable health)
    assert.equal(lqWiring.parkedIntervalMs({ health: 'reachable', lastSeenAt: T0 - 4 * DAY }, T0, BASE), 0);
    assert.equal(lqWiring.parkedIntervalMs({ health: 'restarting', lastSeenAt: T0 - 4 * DAY }, T0, BASE), 0, 'restarting is never parked');
    assert.equal(lqWiring.parkedIntervalMs({ health: 'unknown', lastSeenAt: 0 }, T0, BASE), 0, 'unknown is never parked');
    assert.equal(lqWiring.parkedIntervalMs({ health: 'unhealthy', lastSeenAt: T0 - 4 * DAY }, T0, BASE), 0, 'unhealthy is never parked');
    assert.equal(lqWiring.parkedIntervalMs(null, T0, BASE), 0, 'no row: never parked');
    // {unreachable, silent 9 min} -> 0 (the park boundary is exclusive)
    assert.equal(lqWiring.parkedIntervalMs(silent(9 * 60_000), T0, BASE), 0);
    assert.equal(lqWiring.parkedIntervalMs(silent(lqWiring.PARK_AFTER_MS - 1), T0, BASE), 0, 'one ms under the threshold is not parked');
    assert.equal(lqWiring.parkedIntervalMs(silent(lqWiring.PARK_AFTER_MS), T0, BASE), 60_000, 'exactly the threshold parks (10 min -> 60 s)');
    // {unreachable, 50 min} -> 300 000 (the cap); {unreachable, 4 days} -> 300 000
    assert.equal(lqWiring.parkedIntervalMs(silent(50 * 60_000), T0, BASE), 300_000);
    assert.equal(lqWiring.parkedIntervalMs(silent(4 * DAY), T0, BASE), 300_000);
    // the site's own interval is the FLOOR: a 200 s site never shrinks
    assert.equal(lqWiring.parkedIntervalMs(silent(10 * 60_000), T0, 200_000), 200_000, 'base is the floor');
    // the pinned constants
    assert.equal(lqWiring.PARK_AFTER_MS, 600_000);
    assert.equal(lqWiring.PARK_CAP_MS, 300_000);
    assert.equal(lqWiring.PARK_DIVISOR, 10);
    // {unreachable, lastSeenAt 0 or absent} -> 300 000 (a never-seen row is parked at the cap)
    assert.equal(lqWiring.parkedIntervalMs({ health: 'unreachable', lastSeenAt: 0 }, T0, BASE), 300_000);
    assert.equal(lqWiring.parkedIntervalMs({ health: 'unreachable' }, T0, BASE), 300_000, 'an absent lastSeenAt parks at the cap');
    // a WAKE never changes the parked interval: a wake makes a parked row due once, it does
    // NOT restart the silence clock (55 resets in a day would otherwise hold a dead row near 15 s).
    lqWiring.noteNetworkWake(T0 - 60_000);
    assert.equal(lqWiring._wakeAt, T0 - 60_000, 'the wake stamp is the newest wake');
    assert.equal(lqWiring.parkedIntervalMs(silent(4 * DAY), T0, BASE), 300_000, 'a recent wake does not shrink the park');
    assert.equal(lqWiring.parkedIntervalMs(silent(50 * 60_000), T0, BASE), 300_000, 'a recent wake does not shrink the park (cap)');
    // a wake is a MONOTONIC MAX — an older stamp never moves it backwards
    lqWiring.noteNetworkWake(T0 - 9 * DAY);
    assert.equal(lqWiring._wakeAt, T0 - 60_000, 'an older wake is ignored');
    lqWiring.noteNetworkWake(NaN);
    assert.equal(lqWiring._wakeAt, T0 - 60_000, 'a non-finite wake is ignored');
  });

  test('a reachable row and an unreachable row silent < 10 min get exactly today\'s cadenceDue answers (golden, 1 000 inputs)', () => {
    // A GOLDEN reimplementation of the pre-park cadenceDue cadence, independent of the module's body.
    const GOLDEN_JITTER = 0.2;
    const goldenInterval = (machineId, tick, r) => {
      const est = lq.peek(machineId);
      if (!est || est.snapshot().samples === 0) return tick;
      const factor = lqWiring.CADENCE_FACTOR[est.tier()] || 1;
      return Math.round(tick * factor * (1 - GOLDEN_JITTER + 2 * GOLDEN_JITTER * r));
    };
    const goldenDue = (machineId, lastAt, now, tick, r) => {
      const last = Number(lastAt) || 0;
      if (last <= 0) return true;
      const interval = goldenInterval(machineId, tick, r);
      if (interval <= tick) return true;
      return now - last + tick / 2 >= interval;
    };
    // Estimators across tiers so the golden exercises every CADENCE_FACTOR row (the flag is ON here).
    seed('box-good', 200);
    seed('box-poor', 4000);
    seed('box-down', 4000).noteDialFailed();
    const ids = ['box-good', 'box-poor', 'box-down', 'box-none']; // box-none is unmeasured
    const rows = [
      { health: 'reachable', lastSeenAt: 0 },
      { health: 'reachable', lastSeenAt: T0 - 4 * 86_400_000 },
      { health: 'restarting', lastSeenAt: T0 - 30_000 },
      { health: 'unknown', lastSeenAt: 0 },
      { health: 'unreachable', lastSeenAt: T0 - 400_000 }, // silent < 10 min (even at now = T0 + 120 s): NOT parked
      { health: 'unreachable', lastSeenAt: T0 - 300_000 },
    ];
    // A small LCG so both the input sequence and the injected `rand` are fixed.
    let state = 0x1234_5678;
    const next = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state; };
    const ticks = [5_000, 15_000, 30_000, 60_000];
    let parkedSeen = 0;
    for (let i = 0; i < 1000; i += 1) {
      const id = ids[next() % ids.length];
      const row = rows[next() % rows.length];
      const r = (next() % 1001) / 1000;
      const tick = ticks[next() % ticks.length];
      const now = T0 + (next() % 120_000);
      const last = next() % 7 === 0 ? 0 : T0 - (next() % 400_000); // < 400 s + 120 s < PARK_AFTER_MS
      const rand = () => r;
      const expected = goldenDue(id, last, now, tick, r);
      assert.equal(lqWiring.parkedIntervalMs(row, now, tick), 0, `non-parked fixture row ${row.health}/${row.lastSeenAt ?? 0}`);
      assert.equal(lqWiring.cadenceDue(id, last, now, tick, rand, { row, now }), expected, `with-opts id=${id} last=${last} now=${now} tick=${tick} r=${r} row=${row.health}`);
      assert.equal(lqWiring.cadenceDue(id, last, now, tick, rand), expected, `no-opts (today's call shape) id=${id}`);
      if (expected) parkedSeen += 1;
    }
    assert.ok(parkedSeen > 0 && parkedSeen < 1000, 'the golden produced a mix of due/not-due answers');
  });

  test('enabled() false -> no park; the parked call is today\'s answer byte-for-byte', () => {
    const parked = { health: 'unreachable', lastSeenAt: T0 - 4 * 86_400_000 };
    process.env.CTM_LINK_QUALITY_ADAPT = '0';
    assert.equal(lqWiring.cadenceMs('box-a', 15_000, () => 0.5, { row: parked, now: T0 }), 15_000, 'flag off: the base, parked row or not');
    assert.equal(lqWiring.cadenceDue('box-a', T0, T0 + 15_000, 15_000, () => 0.5, { row: parked, now: T0 + 15_000 }), true, 'flag off: every tick is due');
    assert.equal(lqWiring.cadenceDue('box-a', T0, T0 + 15_000, 15_000, () => 0.5), true, 'flag off: the no-opts answer is identical');
    assert.equal(lqWiring.manifestProbeDue('box-a', T0 + 15_000, 15_000, () => 0.5, { row: parked, now: T0 + 15_000 }), true);
    // control: with the flag ON the same row IS parked (the park is the only difference the flag gates)
    delete process.env.CTM_LINK_QUALITY_ADAPT;
    assert.equal(lqWiring.parkedIntervalMs(parked, T0, 15_000), 300_000);
    assert.equal(lqWiring.cadenceDue('box-a', T0, T0 + 15_000, 15_000, () => 0.5, { row: parked, now: T0 + 15_000 }), false, 'flag on: a parked row skips the tick');
    assert.equal(lqWiring.cadenceMs('box-a', 15_000, () => 0.5, { row: parked, now: T0 }), 300_000, 'flag on: the parked interval carries the centre jitter');
  });

  test('real noteLinkHello: a link hello clears the park — the row goes reachable and the next tick is due', async () => {
    const registry = require('../lib/machine-registry');
    registry._resetMachineRegistryStateForTests();
    lq._resetForTests();
    lqWiring._resetForTests();
    try {
      const DAY = 86_400_000;
      const dead = { ...machineRow('box-dead'), health: 'unreachable', lastSeenAt: T0 - 4 * DAY };
      const db = fakeDb([dead]);
      // The row the sweep reads is parked (silent 4 days -> the 5 min cap) ...
      assert.equal(lqWiring.parkedIntervalMs(db.rows.get('box-dead'), T0, 15_000), 300_000, 'parked before the hello');
      // ... and the REAL entry point (lib/machine-registry noteLinkHello -> recordMachineProbe) is
      // what a link hello runs — not a hand-written row mutation.
      const res = await registry.noteLinkHello('box-dead', {}, { db, now: () => T0 });
      assert.deepEqual({ changed: res.changed, from: res.from, to: res.to }, { changed: true, from: 'unreachable', to: 'reachable' });
      const row = db.rows.get('box-dead');
      assert.equal(row.health, 'reachable', 'the hello wrote health reachable on the row');
      // The row the NEXT tick reads is no longer parked, so the dial is due under today's rule.
      assert.equal(lqWiring.parkedIntervalMs(row, T0, 15_000), 0, 'a reachable row is never parked');
      assert.equal(lqWiring.cadenceDue('box-dead', T0 - 15_000, T0, 15_000, () => 0.5, { row, now: T0 }), true, 'the next tick dials the row');
    } finally {
      registry._resetMachineRegistryStateForTests();
    }
  });

  test('probe sweep: over 1 h of 15 s ticks a dead row makes <= 15 manifest probes while a live row is unchanged at 240', async () => {
    const registry = require('../lib/machine-registry');
    const realRandom = Math.random;
    Math.random = () => 0.5; // deterministic jitter centre -> the parked interval is exactly the cap
    registry._resetMachineRegistryStateForTests();
    lq._resetForTests();
    lqWiring._resetForTests();
    try {
      const DAY = 86_400_000;
      const dead = { ...machineRow('box-dead'), health: 'unreachable', lastSeenAt: T0 - 4 * DAY };
      const live = { ...machineRow('box-live'), health: 'reachable', lastSeenAt: T0 };
      const db = fakeDb([dead, live]);
      // The DEAD dial fails (its manifest read answers nothing); the LIVE box answers its manifest.
      const calls = [];
      const fetchImpl = async (url, init) => {
        const { hostname, pathname } = new URL(url);
        calls.push({ box: hostname, pathname, purpose: init && init.purpose });
        if (hostname === 'box-dead') return { ok: false, status: 404, json: async () => ({}) };
        const answer = ANSWERS[pathname] ? ANSWERS[pathname](hostname) : 404;
        if (typeof answer === 'number') return { ok: false, status: answer, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => answer };
      };
      for (let t = 0; t < 3_600_000; t += 15_000) {
        await registry.probeMachinesOnce({ fetchImpl, sweepTickMs: 15_000 }, { db, now: () => T0 + t, awayPathProxyExists: false });
        assert.equal(db.rows.get('box-dead').health, 'unreachable', `t=${t}: the dead row stays unreachable between parked probes`);
      }
      const deadProbes = calls.filter((c) => c.box === 'box-dead' && c.pathname === '/api/sync/manifest').length;
      const liveProbes = calls.filter((c) => c.box === 'box-live' && c.pathname === '/api/sync/manifest').length;
      assert.ok(deadProbes <= 15, `the dead row was probed ${deadProbes} times (today: every tick; <= 15 expected)`);
      assert.ok(deadProbes >= 1, 'the dead row is still probed, never skipped forever');
      assert.equal(liveProbes, 240, 'the live row keeps today\'s count (1 h / 15 s)');
      // eslint-disable-next-line no-console
      console.log(`[probe-sweep] dead=${deadProbes} live=${liveProbes} over 240 ticks`);
    } finally {
      Math.random = realRandom;
      registry._resetMachineRegistryStateForTests();
    }
  });

  // ---------------------------------------------------------------------------------------------
  // The box's [img-upload] session line
  // ---------------------------------------------------------------------------------------------

  test('a stored session image writes one [img-upload] session line; a dedupe hit writes dedup=1', async () => {
    const sessionImages = require('../lib/api/session-images');
    const { Readable } = require('node:stream');
    const lines = [];
    sessionImages._setImgUploadLogForTests((line) => lines.push(line));
    const stored = new Map();
    sessionImages.configure({
      sessionIdRe: /^[A-Za-z0-9-]{1,80}$/,
      hasLocalSession: () => true,
      readRawBody: async (req) => { const chunks = []; for await (const c of req) chunks.push(c); return Buffer.concat(chunks); },
      saveImage: async ({ buffer }) => {
        const key = buffer.toString('hex');
        const wrote = !stored.has(key);
        stored.set(key, true);
        return { filename: 'f.png', path: '/tmp/f.png', _timing: { wrote } };
      },
    });
    const send = async () => {
      const req = Readable.from([Buffer.from([1, 2, 3, 4])]);
      req.headers = { 'content-type': 'image/png' };
      const out = {};
      const res = { headersSent: false, writableEnded: false, writeHead(status) { out.status = status; }, end() { this.writableEnded = true; } };
      await sessionImages.handleSessionImageStore(req, res, new URL('http://localhost/api/sessions/abcdefgh-1234/images'), 'abcdefgh-1234');
      return out.status;
    };
    try {
      assert.equal(await send(), 201);
      assert.equal(await send(), 201);
    } finally {
      sessionImages._setImgUploadLogForTests(null);
      sessionImages.configure({});
    }
    assert.equal(lines.length, 2, 'one line per stored image');
    assert.match(lines[0], /^\[img-upload\] session id=abcdefgh bytes=4 readMs=\d+ hashMs=\d+ writeMs=\d+ dedup=0$/);
    assert.match(lines[1], / dedup=1$/, 'the second store of the same bytes is a dedupe hit');
    assert.ok(!lines[0].includes('1234') && !lines[0].includes('/tmp'), 'only an 8-char id prefix; no path');
  });
});
