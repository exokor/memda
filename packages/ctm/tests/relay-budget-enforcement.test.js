'use strict';

// @test-inputs: ../lib/relay-budget.js ../lib/relay-budget-registry.js ../lib/peer-relay-count.js ../lib/plugin-ingress.js ../lib/peer-transport.js ../lib/peer-transport/parts/01-note-socket.js ../lib/env-flags.js ../lib/box-replica-transport.js
//
// The relay byte budget ENFORCED at both
// ends — the SENDER (lib/peer-transport.js fallback dial, through lib/peer-relay-count.js) refuses a
// relay dial before `fetch` is called, and the RECEIVER (lib/plugin-ingress.js) answers 403 from the
// headers alone.
//
// Everything is injected: a PRIVATE ledger and a PRIVATE budget (no file, no timer, no real data dir),
// a fetch implementation that counts its own calls, and a plain EventEmitter standing in for the ingress
// http server (no socket is bound, no port is touched). Every host, peer id, path and plugin id below is
// SYNTHETIC.

const { describe, test, afterEach, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const accounting = require('../lib/peer-traffic-accounting');
const flags = require('../lib/env-flags');
const peerTransport = require('../lib/peer-transport');
const noteSocket = require('../lib/peer-transport/parts/01-note-socket');
const { createRelayCounter } = require('../lib/peer-relay-count');
const { createRelayBudget, _setRelayBudgetForTests } = require('../lib/relay-budget');
const { attachIngressListener, resetIngressAdmissionForTests } = require('../lib/plugin-ingress');

const MiB = 1024 * 1024;
const RELAY_HOST = 'relay.example.test';
const RELAY_URL = `https://${RELAY_HOST}/api/pool/replica/v1/pages`;
const OWN_RELAY_HOST = 'own-relay.example.test';
const DIRECT_URL = 'https://box-d.other.test/api/sync/manifest';
const SYNTHETIC_ROW = Object.freeze({ instanceId: 'ctm-peer-a', peer: { relayOrigins: [`https://${RELAY_HOST}`] } });
const silent = { info() {}, warn() {}, error() {}, log() {} };

/** A private ledger with no file and no timer; the module-level `noteBytes`/`rollup` use it. */
function privateLedger() {
  const ledger = accounting.createPeerTrafficLedger({ filePath: null, setIntervalFn: () => null, clearIntervalFn: () => {} });
  accounting._setPeerTrafficLedgerForTests(ledger);
  return ledger;
}

/** Install a private budget for the process singleton; the caller's overrides win over the defaults. */
function installBudget(overrides = {}) {
  const budget = createRelayBudget({ log: () => {}, nowMs: Date.now, ...overrides });
  _setRelayBudgetForTests(budget);
  return budget;
}

/** A fetch implementation that counts its calls and answers `status` with a small body. */
function countingFetch(status = 200) {
  const observed = { calls: 0, urls: [] };
  observed.impl = async (url) => {
    observed.calls += 1;
    observed.urls.push(String(url));
    return new Response('synthetic-body', { status, headers: { 'content-type': 'text/plain' } });
  };
  return observed;
}

/** Assert a rejection is the relay refusal, with the expected feature and reason, and return it. */
async function assertRefused(run, { feature, reason }) {
  await assert.rejects(run, (error) => {
    assert.equal(error.code, 'relay_policy_refused', 'the transport code is the named refusal');
    assert.equal(error.feature, feature);
    assert.equal(error.reason, reason);
    assert.ok(!(error instanceof TypeError), 'not a TypeError');
    return true;
  });
}

beforeEach(() => {
  privateLedger();
});

afterEach(() => {
  _setRelayBudgetForTests(null);
  accounting._resetPeerTrafficLedgerForTests();
  resetIngressAdmissionForTests();
});

describe('an undeclared purpose is budgeted as `unspecified` (256 MiB/day)', () => {
  test('300 MiB relayed today refuses the dial without calling fetch; at zero it is admitted', async () => {
    installBudget();
    accounting.noteBytes({ peerId: 'ctm-peer-a', stream: 'unspecified', direction: 'out', bytes: 300 * MiB, via: 'relay' });
    const refused = countingFetch();
    await assertRefused(
      () => peerTransport.peerFetch(RELAY_URL, { method: 'POST', purpose: undefined, body: Buffer.alloc(1024, 1) },
        { row: SYNTHETIC_ROW, fetchImpl: refused.impl }),
      { feature: 'unspecified', reason: 'relay_budget_exhausted' },
    );
    assert.equal(refused.calls, 0, 'a refused relay dial never reaches fetch');
  });

  test('with nothing relayed today the same dial is admitted and its bytes are counted', async () => {
    const ledger = privateLedger();
    installBudget();
    const served = countingFetch(201);
    const response = await peerTransport.peerFetch(RELAY_URL, { method: 'POST', purpose: undefined, body: Buffer.alloc(2048, 1) },
      { row: SYNTHETIC_ROW, fetchImpl: served.impl });
    assert.equal(response.status, 201);
    assert.equal(served.calls, 1);
    assert.deepEqual(
      ledger.rollup({ by: ['stream', 'via'] }).map((row) => ({ stream: row.stream, via: row.via, bytes: row.bytes })),
      [{ stream: 'unspecified', via: 'relay', bytes: 2048 }],
      'the admitted outbound body is still counted',
    );
  });

  test('the bytes an admitted dial moved count against the next dial', async () => {
    installBudget();
    // 200 MiB is admitted at zero usage; the next 100 MiB pushes the day past the 256 MiB cap.
    const first = countingFetch();
    await peerTransport.peerFetch(RELAY_URL, { method: 'POST', purpose: undefined, body: Buffer.alloc(200 * MiB, 0) },
      { row: SYNTHETIC_ROW, fetchImpl: first.impl });
    assert.equal(first.calls, 1);
    const second = countingFetch();
    await assertRefused(
      () => peerTransport.peerFetch(RELAY_URL, { method: 'POST', purpose: undefined, body: Buffer.alloc(100 * MiB, 0) },
        { row: SYNTHETIC_ROW, fetchImpl: second.impl }),
      { feature: 'unspecified', reason: 'relay_budget_exhausted' },
    );
    assert.equal(second.calls, 0, 'the over-cap dial is never made');
  });

  test('a single dial larger than the whole daily cap is refused before it is dialled', async () => {
    installBudget();
    const refused = countingFetch();
    await assertRefused(
      () => peerTransport.peerFetch(RELAY_URL, { method: 'POST', purpose: undefined, body: Buffer.alloc(300 * MiB, 0) },
        { row: SYNTHETIC_ROW, fetchImpl: refused.impl }),
      { feature: 'unspecified', reason: 'relay_budget_exhausted' },
    );
    assert.equal(refused.calls, 0);
  });
});

describe('a `never` feature is refused on the relay and never budgeted off it', () => {
  test('purpose box-replica on a relay host is relay_policy_never and fetch is never called', async () => {
    installBudget();
    const refused = countingFetch();
    await assertRefused(
      () => peerTransport.peerFetch(RELAY_URL, { method: 'POST', purpose: 'box-replica', body: Buffer.alloc(MiB, 3) },
        { row: SYNTHETIC_ROW, fetchImpl: refused.impl }),
      { feature: 'box-replica', reason: 'relay_policy_never' },
    );
    assert.equal(refused.calls, 0);
  });

  test('a LAN leg (via lan) is admitted and never consults the budget', async () => {
    const budget = installBudget();
    let admitCalls = 0;
    _setRelayBudgetForTests({ ...budget, admit: (input) => { admitCalls += 1; return budget.admit(input); } });
    const served = countingFetch();
    // An `http:` dial to a host the transport is told is on the LAN: the private-LAN https branch does
    // not apply, so this is the fallback dial and its `via` is `lan`.
    const response = await peerTransport.peerFetch('http://box-c.example.test/api/sync/manifest', { method: 'GET', purpose: 'box-replica' },
      { row: SYNTHETIC_ROW, isLanHost: () => true, fetchImpl: served.impl });
    assert.equal(response.status, 200);
    assert.equal(served.calls, 1, 'a LAN dial is served');
    assert.equal(admitCalls, 0, 'a LAN dial never asks the relay budget');
  });

  test('a direct (non-relay) leg is admitted and never consults the budget', async () => {
    const budget = installBudget();
    let admitCalls = 0;
    _setRelayBudgetForTests({ ...budget, admit: (input) => { admitCalls += 1; return budget.admit(input); } });
    const served = countingFetch();
    const response = await peerTransport.peerFetch(DIRECT_URL, { method: 'POST', purpose: 'box-replica', body: Buffer.alloc(16, 0) },
      { row: SYNTHETIC_ROW, fetchImpl: served.impl });
    assert.equal(response.status, 200);
    assert.equal(served.calls, 1);
    assert.equal(admitCalls, 0);
  });

  test('admitRelayDial answers null for a non-relay leg and the verdict for a relay leg', () => {
    installBudget();
    const counter = createRelayCounter({
      parseUrl: (url) => { try { return new URL(url); } catch { return null; } },
      isLanDial: (hostname, isLanHost) => typeof isLanHost === 'function' && !!isLanHost(hostname),
      purposeOf: (init) => String((init && init.purpose) || 'unspecified'),
      bodyByteLength: (body) => (typeof body === 'string' ? body.length : (Buffer.isBuffer(body) ? body.length : 0)),
      isWebStreamBody: () => false,
    });
    assert.equal(counter.admitRelayDial({ rowId: 'ctm-peer-a', purpose: 'box-replica', via: 'lan' }, { host: RELAY_HOST }), null);
    assert.equal(counter.admitRelayDial({ rowId: 'ctm-peer-a', purpose: 'box-replica', via: 'direct' }, { host: RELAY_HOST }), null);
    assert.deepEqual(counter.admitRelayDial({ rowId: 'ctm-peer-a', purpose: 'box-replica', via: 'relay' }, { host: RELAY_HOST }),
      { ok: false, feature: 'box-replica', reason: 'relay_policy_never' });
  });

  test('a fault in the budget never refuses a dial the guard cannot judge, and a body it cannot measure is 0', async () => {
    // The failure path of the two helpers the sender guard added: a budget that THROWS must read as
    // "no verdict" (the dial proceeds and is counted), never as a refusal — the guard is a policy gate,
    // not a new way for every relay dial to fail. And an unmeasurable body must be admitted as 0 bytes.
    const counter = createRelayCounter({
      parseUrl: (url) => { try { return new URL(url); } catch { return null; } },
      isLanDial: () => false,
      purposeOf: (init) => String((init && init.purpose) || 'unspecified'),
      bodyByteLength: () => { throw new Error('synthetic_unmeasurable_body'); },
      isWebStreamBody: () => false,
    });
    _setRelayBudgetForTests({ admit: () => { throw new Error('synthetic_budget_fault'); } });
    assert.equal(counter.admitRelayDial({ rowId: 'ctm-peer-a', purpose: 'memory-sync', via: 'relay' }, { host: RELAY_HOST }),
      null, 'a faulting budget is not a refusal');
    assert.equal(counter.requestBodyBytes({ body: 'anything' }), 0, 'an unmeasurable body is 0 bytes');
    assert.equal(counter.requestBodyBytes(undefined), 0, 'no init at all is 0 bytes');
    // ... and the dial itself is still served and counted with the budget left faulting: this is a RELAY
    // leg, so the guard did ask the faulting budget and its throw was swallowed into "no verdict".
    const served = countingFetch();
    const response = await peerTransport.peerFetch(RELAY_URL, { method: 'POST', purpose: 'memory-sync', body: 'x' },
      { row: SYNTHETIC_ROW, fetchImpl: served.impl });
    assert.equal(response.status, 200);
    assert.equal(served.calls, 1, 'a faulting budget never blocks a dial it cannot judge');
  });
});

describe('the receiver answers 403 from the headers alone', () => {
  /** A fake ingress http server whose PRIOR request listener is the "ledgered handler" — it reads. */
  function fakeIngressServer() {
    const server = new EventEmitter();
    server.path = '/synthetic-data/ingress.sock';
    server.served = 0;
    server.on('request', (req, res) => { server.served += 1; res.end('served'); });
    return server;
  }

  function fakeReq(method, url, headers = {}) {
    const req = { method, url, headers, bodyReads: 0 };
    req.on = () => { req.bodyReads += 1; return req; };
    req.read = () => { req.bodyReads += 1; return null; };
    return req;
  }

  function fakeRes() {
    const res = { statusCode: null, headers: null, body: '', ended: false };
    res.writeHead = (status, headers) => { res.statusCode = status; res.headers = headers; return res; };
    res.end = (chunk) => { res.ended = true; if (chunk !== undefined) res.body += chunk; return res; };
    return res;
  }

  test('POST /api/pool/replica/v1/begin is refused before the body is read and never served', () => {
    installBudget();
    const server = fakeIngressServer();
    attachIngressListener({ server, path: server.path },
      { pluginId: 'fixture-edge', listenerId: 'edge', dataDir: '/synthetic-data', logger: silent });

    const req = fakeReq('POST', '/api/pool/replica/v1/begin', { 'content-length': '1048576' });
    const res = fakeRes();
    server.emit('request', req, res);

    assert.equal(res.statusCode, 403);
    assert.equal(res.headers['content-type'], 'application/json');
    assert.equal(Number(res.headers['content-length']), Buffer.byteLength(res.body));
    assert.deepEqual(JSON.parse(res.body), { error: 'relay_policy_refused', feature: 'box-replica', reason: 'relay_policy_never' });
    assert.equal(res.ended, true, 'the refusal ends the response cleanly');
    assert.equal(req.bodyReads, 0, 'the request body is never read');
    assert.equal(server.served, 0, 'the server\'s own handler never sees the request');
  });

  test('a refused ingress request never reaches the prior request listeners', () => {
    installBudget();
    const server = fakeIngressServer();
    attachIngressListener({ server, path: server.path },
      { pluginId: 'fixture-edge', listenerId: 'edge', dataDir: '/synthetic-data', logger: silent });
    const req = fakeReq('POST', '/api/memda/sync/v2/join/snapshot');
    const res = fakeRes();
    server.emit('request', req, res);
    assert.equal(res.statusCode, 403);
    assert.deepEqual(JSON.parse(res.body), { error: 'relay_policy_refused', feature: 'memory-join', reason: 'relay_policy_never' });
    assert.equal(server.served, 0);
  });

  test('an allowed route is handed on to the prior listeners exactly as before', () => {
    installBudget();
    const server = fakeIngressServer();
    attachIngressListener({ server, path: server.path },
      { pluginId: 'fixture-edge', listenerId: 'edge', dataDir: '/synthetic-data', logger: silent });
    for (const [method, url] of [['POST', '/api/hub-bridge/landing-forward'], ['GET', '/api/machine/manifest'], ['POST', '/api/sync/brain/v2/apply']]) {
      const res = fakeRes();
      server.emit('request', fakeReq(method, url), res);
      assert.equal(res.statusCode, null, `${url} was not refused`);
      assert.equal(res.body, 'served', `${url} reached the server's own handler`);
    }
    assert.equal(server.served, 3);
  });

  test('an exhausted memory-sync route is refused too, and an upgrade is never refused here', () => {
    installBudget({ ledger: { rollup: () => [{ stream: 'ingress:memory-sync', direction: 'in', via: 'relay', bytes: 600 * MiB, count: 1 }] } });
    const server = fakeIngressServer();
    attachIngressListener({ server, path: server.path },
      { pluginId: 'fixture-edge', listenerId: 'edge', dataDir: '/synthetic-data', logger: silent });
    const res = fakeRes();
    server.emit('request', fakeReq('POST', '/api/sync/brain/v2/apply'), res);
    assert.equal(res.statusCode, 403);
    assert.deepEqual(JSON.parse(res.body), { error: 'relay_policy_refused', feature: 'memory-sync', reason: 'relay_budget_exhausted' });

    // The WebSocket upgrade stays a passive labelling pass — the upgrade path is `allow`.
    const socket = new EventEmitter();
    socket.destroy = () => {};
    server.emit('connection', socket);
    assert.doesNotThrow(() => server.emit('upgrade', { headers: {} }, socket));
  });
});

describe('a dev instance, and a dial to this box\'s own relay host', () => {
  test('a dev instance refuses hub-bridge:landing.forward on the relay with relay_policy_dev_instance', async () => {
    installBudget({ isDevRole: () => true });
    const refused = countingFetch();
    await assertRefused(
      () => peerTransport.peerFetch(RELAY_URL, { method: 'POST', purpose: 'hub-bridge:landing.forward', body: Buffer.alloc(32, 7) },
        { row: SYNTHETIC_ROW, fetchImpl: refused.impl }),
      { feature: 'hub-bridge:landing.forward', reason: 'relay_policy_dev_instance' },
    );
    assert.equal(refused.calls, 0);
  });

  test('a dial to this box\'s own relay host is relay_self_dial, before any policy row', async () => {
    installBudget({ ownRelayHosts: () => [OWN_RELAY_HOST] });
    const ownRow = Object.freeze({ instanceId: 'ctm-peer-a', peer: { relayOrigins: [`https://${OWN_RELAY_HOST}`] } });
    const refused = countingFetch();
    await assertRefused(
      () => peerTransport.peerFetch(`https://${OWN_RELAY_HOST}/api/sync/manifest`, { method: 'POST', purpose: 'sync-manifest' },
        { row: ownRow, fetchImpl: refused.impl }),
      { feature: 'sync-manifest', reason: 'relay_self_dial' },
    );
    assert.equal(refused.calls, 0);
  });

  test('the production predicates are wired: the switch is env-flags and the identity comes from boot', () => {
    // The budget's production `enabled` reads CTM_RELAY_BUDGET through lib/env-flags.js (default ON).
    assert.equal(flags.relayBudgetEnabled({}), true);
    assert.equal(flags.relayBudgetEnabled({ CTM_RELAY_BUDGET: '0' }), false);
    assert.equal(flags.relayBudgetEnabled({ CTM_RELAY_BUDGET: 'off' }), false);
    // The module keeps CONSERVATIVE defaults (its own dev mark through env-flags; no own relay host) and
    // grows no identity require — lib/instance-role.js and lib/peer-identity.js would add ten files to
    // packages/ctm/db.js's forward closure (tools/test-reach-lint.js).
    const source = require('node:fs').readFileSync(require.resolve('../lib/relay-budget.js'), 'utf8');
    assert.ok(!/require\('\.\/(instance-role|peer-identity|member-dial-candidates)'\)/.test(source),
      'the budget module requires no identity module of its own');
    assert.ok(!/process\.env/.test(source), 'no raw process.env read in lib/relay-budget.js');
    assert.match(source, /flags\.ctmDevInstance\(\)/, 'the default dev mark is the env-flags reader');
    // ... and the BOOT installs the real predicates on that seam, the `configureIngressClaimedPeerReader`
    // idiom already used for the ledger label: the own-host rule from member-dial-candidates and the role
    // from the existing role helper.
    const init03 = require('node:fs').readFileSync(require.resolve('../server/init/03.js'), 'utf8');
    assert.match(init03, /configureRelayBudget\(\{/, 'boot installs the budget');
    assert.match(init03, /relayHostnamesOf\(\{ peer: \{ relayOrigins: require\('\.\.\/\.\.\/lib\/peer-identity'\)\.ownRelayOrigins\(\) \} \}\)/,
      'the own-host list is labelled by the ONE relay rule, from this box\'s own origins');
    assert.match(init03, /resolveInstanceRole\(\)\.role === 'dev'/, 'the role comes from the existing role helper');
  });

  test('configureRelayBudget installs the process singleton the call sites ask for', () => {
    const { configureRelayBudget, getRelayBudget } = require('../lib/relay-budget');
    const ledger = privateLedger();
    const installed = configureRelayBudget({
      ledger,
      ownRelayHosts: () => [OWN_RELAY_HOST],
      isDevRole: () => true,
      log: () => {},
    });
    assert.equal(getRelayBudget(), installed, 'the call sites now ask the installed budget');
    assert.deepEqual(getRelayBudget().admit({ purpose: 'memory-sync', host: RELAY_HOST }),
      { ok: false, feature: 'memory-sync', reason: 'relay_policy_dev_instance' }, 'a dev instance refuses a budget feature');
    assert.deepEqual(getRelayBudget().admit({ purpose: 'sync-manifest', host: OWN_RELAY_HOST }),
      { ok: false, feature: 'sync-manifest', reason: 'relay_self_dial' }, 'a dial to the installed own host is a self dial');
    assert.deepEqual(getRelayBudget().admit({ purpose: 'box-replica', host: 'lan.example.test' }),
      { ok: false, feature: 'box-replica', reason: 'relay_policy_never' }, 'and a never feature is still refused');
  });
});

describe('CTM_RELAY_BUDGET=0 admits every relay leg and changes no counting', () => {
  test('every feature is admitted and the bytes are still recorded under their stream and via', async () => {
    const ledger = privateLedger();
    installBudget({ enabled: () => flags.relayBudgetEnabled({ CTM_RELAY_BUDGET: '0' }) });
    const body = Buffer.alloc(4096, 5);
    for (const purpose of ['box-replica', undefined, 'memory-sync']) {
      const served = countingFetch();
      const response = await peerTransport.peerFetch(RELAY_URL, { method: 'POST', purpose, body }, { row: SYNTHETIC_ROW, fetchImpl: served.impl });
      assert.equal(response.status, 200, `${String(purpose)} was admitted`);
      assert.equal(served.calls, 1);
    }
    const rows = ledger.rollup({ by: ['stream', 'via'] }).map((row) => ({ stream: row.stream, via: row.via, bytes: row.bytes }));
    assert.deepEqual(rows.sort((a, b) => a.stream.localeCompare(b.stream)), [
      { stream: 'box-replica', via: 'relay', bytes: 4096 },
      { stream: 'memory-sync', via: 'relay', bytes: 4096 },
      { stream: 'unspecified', via: 'relay', bytes: 4096 },
    ]);
  });

  test('the ingress side admits a `never` route too when the switch is off', () => {
    installBudget({ enabled: () => flags.relayBudgetEnabled({ CTM_RELAY_BUDGET: '0' }) });
    const server = new EventEmitter();
    server.path = '/synthetic-data/ingress.sock';
    server.served = 0;
    server.on('request', (req, res) => { server.served += 1; res.end('served'); });
    attachIngressListener({ server, path: server.path },
      { pluginId: 'fixture-edge', listenerId: 'edge', dataDir: '/synthetic-data', logger: silent });
    const res = { statusCode: null, body: '', end(chunk) { this.body += chunk || ''; } };
    server.emit('request', { method: 'POST', url: '/api/pool/replica/v1/begin', headers: {} }, res);
    assert.equal(server.served, 1);
    assert.equal(res.statusCode, null);
  });
});

describe('a policy refusal carries its own, non-transient code', () => {
  // The replica transport's retry classifier (lib/box-replica-transport.js) belongs to another lane;
  // its end-to-end "dialled exactly once" test lands with that lane's change, not here.
  test('a refusal is never classified transient by the sender\'s own classifier', () => {
    // The transport's own code vocabulary: `dial_failed`/`timeout` are transient. The refusal is its own
    // code, so a caller that retries on transience must not retry it.
    const error = Object.assign(new Error('relay_policy_refused'), { code: 'relay_policy_refused' });
    assert.notEqual(error.code, 'dial_failed');
    assert.notEqual(error.code, 'timeout');
    assert.equal(typeof noteSocket.transportError, 'function');
    assert.equal(noteSocket.transportError('relay_policy_refused', { feature: 'box-replica' }).code, 'relay_policy_refused');
  });
});

// Shapes the acceptance list does not name, driven end to end through the sender guard and the receiver
// so a reader can see the table's OTHER rows decide (not just box-replica / unspecified).
describe('shapes beyond the acceptance list', () => {
  const GiB = 1024 * MiB;

  test('a purpose no row names is the `unspecified` safety net, budgets and all', async () => {
    const ledger = privateLedger();
    installBudget({ ledger });
    assert.equal(ledger.rollup({}).length, 0);
    // 'some-op' starts with no registered prefix, so it is budgeted exactly as an undeclared dial.
    accounting.noteBytes({ peerId: 'ctm-peer-a', stream: 'some-op', direction: 'out', bytes: 256 * MiB, via: 'relay' });
    const refused = countingFetch();
    await assertRefused(
      () => peerTransport.peerFetch(RELAY_URL, { method: 'POST', purpose: 'some-op', body: Buffer.alloc(4096, 1) },
        { row: SYNTHETIC_ROW, fetchImpl: refused.impl }),
      { feature: 'unspecified', reason: 'relay_budget_exhausted' },
    );
    assert.equal(refused.calls, 0);
  });

  test('the hub-bridge landing op has its OWN 2 GiB cap, enforced on the sender under its folded name', async () => {
    // The op reaches the sender as `hub-bridge:landing-forward` (lib/peer-transport `_purposeOf` folds
    // dots), so the ledger row and the 2 GiB cap must agree on that spelling — this is the shape that
    // would burn 5.3 GiB unnoticed if the row were only reachable under the dotted name.
    const ledger = privateLedger();
    installBudget({ ledger });
    accounting.noteBytes({ peerId: 'ctm-peer-a', stream: 'hub-bridge:landing-forward', direction: 'out', bytes: 2 * GiB, via: 'relay' });
    const refused = countingFetch();
    await assertRefused(
      () => peerTransport.peerFetch(RELAY_URL, { method: 'POST', purpose: 'hub-bridge:landing.forward', body: Buffer.alloc(64, 1) },
        { row: SYNTHETIC_ROW, fetchImpl: refused.impl }),
      { feature: 'hub-bridge:landing.forward', reason: 'relay_budget_exhausted' },
    );
    assert.equal(refused.calls, 0);
    // One byte under the cap is still admitted (the generic interactive row would have allowed it forever).
    const under = privateLedger();
    installBudget({ ledger: under });
    accounting.noteBytes({ peerId: 'ctm-peer-a', stream: 'hub-bridge:fs-put', direction: 'out', bytes: GiB - 64, via: 'relay' });
    const served = countingFetch();
    const response = await peerTransport.peerFetch(RELAY_URL, { method: 'POST', purpose: 'hub-bridge:fs.put', body: Buffer.alloc(64, 1) },
      { row: SYNTHETIC_ROW, fetchImpl: served.impl });
    assert.equal(response.status, 200);
    assert.equal(served.calls, 1, 'the 1 GiB fs.put cap admits the final bytes of the day');
  });

  test('a rate-limited control row (probe-) refuses on its own 128 MiB cap', async () => {
    const ledger = privateLedger();
    installBudget({ ledger });
    accounting.noteBytes({ peerId: 'ctm-peer-a', stream: 'probe-latency', direction: 'out', bytes: 128 * MiB, via: 'relay' });
    const refused = countingFetch();
    await assertRefused(
      () => peerTransport.peerFetch(RELAY_URL, { method: 'POST', purpose: 'probe-latency', body: Buffer.alloc(8, 1) },
        { row: SYNTHETIC_ROW, fetchImpl: refused.impl }),
      { feature: 'probe-', reason: 'relay_budget_exhausted' },
    );
    assert.equal(refused.calls, 0);
  });

  test('the receiver refuses the memory-join family (bulk/never) and admits an unnamed interactive route', () => {
    installBudget();
    const server = new EventEmitter();
    server.path = '/synthetic-data/ingress.sock';
    server.served = 0;
    server.on('request', (req, res) => { server.served += 1; res.end('served'); });
    attachIngressListener({ server, path: server.path },
      { pluginId: 'fixture-edge', listenerId: 'edge', dataDir: '/synthetic-data', logger: silent });

    const refused = { statusCode: null, headers: null, body: '' };
    refused.writeHead = (status, headers) => { refused.statusCode = status; refused.headers = headers; return refused; };
    refused.end = (chunk) => { if (chunk !== undefined) refused.body += chunk; return refused; };
    server.emit('request', { method: 'POST', url: '/api/sync/brain/v2/join/chunk', headers: {} }, refused);
    assert.equal(refused.statusCode, 403);
    assert.equal(refused.headers['content-type'], 'application/json');
    assert.equal(JSON.parse(refused.body).feature, 'memory-join');
    assert.equal(server.served, 0, 'the join route is never handed on');

    const served = { statusCode: null, body: '', end(chunk) { this.body += chunk || ''; } };
    server.emit('request', { method: 'POST', url: '/api/hub-bridge/landing-forward', headers: {} }, served);
    assert.equal(server.served, 1, 'the hub-bridge route is interactive/allow at ingress (the op lives in the body)');
    assert.equal(served.statusCode, null);
  });
});
