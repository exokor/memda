'use strict';

// The box-side TRANSPORT, unit tier. The regression this file pins: `lib/box-replica-transport.js`
// dialled the coordinator with a PLAIN fetch, so the coordinator's pinned self-signed LAN origin answered
// `fetch failed`/`DEPTH_ZERO_SELF_SIGNED_CERT` and the pass reported `dial_failed` against a perfectly
// reachable coordinator. The transport now dials through the SAME pinned peer transport every other
// member lane uses (`lib/peer-transport.js` `peerFetch`), so the row's pin is enforced and the origin
// answers.
//
// The real TLS listener is the production LIB (lib/lan-listener.js + lib/lan-tls.js), so no in-file
// `listen(` exists for tools/classify-test-tier.js to read as a binds-real-port site; the listener
// binds loopback and no listener is left running. `isLanHost` is threaded through the transport as the
// production `_isLanDial` seam: the fixture answers on loopback, so the transport is told loopback IS
// the private LAN address under test (production passes no predicate at all).
//
// Synthetic fixtures only: the machine row carries made-up ids/addresses (RFC1918 TEST-NET values, no
// real host/IP), the leaf is minted under a temp dir, and the listener is stopped in `after`.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lanListener = require('../lib/lan-listener');
const lanTls = require('../lib/lan-tls');
const {
  createReplicaTransport, replicaDialCandidates, COMMIT_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, RETRY_ATTEMPTS,
} = require('../lib/box-replica-transport');
const { runReplicaPass } = require('../lib/box-replica-source');

const ip = (...octets) => octets.join('.');
const LOOPBACK = ip(127, 0, 0, 1);
const LAN_TEN = ip(10, 4, 0, 5);

// The production `_isLanDial` seam: this fixture's TLS listener answers on LOOPBACK, so loopback is the
// "private LAN" address under test.
const LAN_SEAM = (hostname) => hostname === LOOPBACK;

let dataDir = '';
let listener = null;

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'box-replica-transport-'));
  fs.chmodSync(dataDir, 0o700);
});

after(async () => {
  if (listener) { try { await listener.stop(); } catch { /* expected: a fixture already stopped */ } }
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

/** sha256 of the served leaf's DER (the `fingerprint256` spelling, `:` stripped, lowercase). */
function fingerprintOf(certPem) {
  const x509 = new crypto.X509Certificate(certPem);
  return crypto.createHash('sha256').update(x509.raw).digest('hex');
}

/** The fixture's real TLS listener serving one JSON body per replica call, plus the leaf it really serves. */
async function startFixture() {
  if (!listener) {
    const calls = [];
    listener = await lanListener.startLanListeners({
      dataDir,
      primaryPort: 0,
      port: 0,
      bindHost: LOOPBACK,
      networkInterfaces: { en0: [{ address: LAN_TEN, netmask: ip(255, 255, 255, 0), family: 'IPv4', internal: false }] },
      handler: (req, res) => {
        calls.push(req.url);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path: req.url }));
      },
      hasPool: () => true,
      logger: { info() {}, warn() {} },
    });
    const bound = listener.listeners[0];
    assert.ok(bound && bound.port > 0, 'fixture: the LAN listener bound an OS-assigned port');
    listener.origin = `https://${LOOPBACK}:${bound.port}`;
    listener.calls = () => calls.slice();
    listener.fingerprint = fingerprintOf(fs.readFileSync(lanTls.lanTlsPaths(dataDir).certPath, 'utf8'));
  }
  return listener;
}

/** A synthetic coordinator machine row pinned to the served leaf for `origins`. */
function coordinatorRow(origins, overrides = {}) {
  return {
    instanceId: 'coord-1',
    displayName: 'coordinator',
    url: origins[0],
    lanTls: { fingerprint: listener.fingerprint, urls: origins },
    ...overrides,
  };
}

// REGRESSION (relay data quota): the replica used to walk the coordinator's relay/alias candidates
// after the pinned LAN one, so an off-LAN (or one-way-route) box uploaded multi-GB page batches through
// the metered relay. `replicaDialCandidates` is the ONE pure filter every replica op now dials through:
// a pinned LAN/loopback path stays, every relay ingress goes — classified by what the URL IS, so a
// `row`-kind candidate that is really a relay origin is dropped too.
test('replicaDialCandidates keeps the LAN/loopback path and drops every relay ingress', () => {
  // A synthetic coordinator row: a pinned LAN address (the certificate pin), a loopback ssh forward,
  // one advertised relay origin, and its own plain address.
  const row = {
    instanceId: 'coord-1',
    url: 'http://192.0.2.10:3556',
    urls: ['http://192.0.2.10:3556'],
    lanTls: { fingerprint: 'a'.repeat(64), urls: ['https://192.0.2.10:3556'] },
    peer: { relayOrigins: ['https://coord.r.example.test'] },
  };
  const kept = replicaDialCandidates([
    { kind: 'lan', url: 'https://192.0.2.10:3556' },
    { kind: 'loopback', url: 'http://box-c.localhost:3566' },
    // A `row`-kind candidate that IS the row's pinned LAN origin is a LAN path (the kind is not trusted).
    { kind: 'row', url: 'https://192.0.2.10:3556' },
    // …but a `row`-kind candidate that IS a relay origin is not.
    { kind: 'row', url: 'https://coord.r.example.test' },
    // …and a candidate ANNOUNCED as `lan` whose URL is really the row's relay origin is a relay dial too.
    { kind: 'lan', url: 'https://coord.r.example.test' },
    { kind: 'relay', url: 'https://relay.example.test' },
    { kind: 'alias', url: 'https://mac.r.example.test' },
    // A plain (unpinned, non-relay) row address is not a LAN dial the replica may take.
    { kind: 'other', url: 'https://box-c.tailnet.example' },
  ], { row });
  assert.deepEqual(kept.map((candidate) => candidate.url), [
    'https://192.0.2.10:3556',
    'http://box-c.localhost:3566',
    'https://192.0.2.10:3556',
  ]);
  // A bare string / bare url entry is normalized first, exactly as the transport's own list is.
  assert.deepEqual(replicaDialCandidates([], { row }), []);
  assert.deepEqual(replicaDialCandidates(null, { row }), []);
});

test('regression: the pinned transport reaches the coordinator’s self-signed LAN origin, where a plain fetch fails dial_failed', async () => {
  const fixture = await startFixture();
  const url = fixture.origin;

  // BEFORE (today's bug): a plain fetch to the pinned self-signed origin is refused by the trust store.
  let plainError = null;
  try { await globalThis.fetch(`${url}/api/pool/replica/v1/begin`, { method: 'POST' }); }
  catch (error) { plainError = error; }
  assert.ok(plainError, 'a plain fetch cannot reach the self-signed origin — the exact pre-fix failure');
  assert.match(String(plainError.cause && plainError.cause.code), /SELF_SIGNED/, 'the cause is the untrusted self-signed leaf');

  // AFTER: the pinned transport (row pin + rejectUnauthorized:false) answers.
  const callsBefore = fixture.calls().length;
  const transport = createReplicaTransport({
    candidates: [{ kind: 'lan', url }],
    token: 'pool-token',
    peerId: 'box-1',
    row: coordinatorRow([url]),
    isLanHost: LAN_SEAM,
  });
  const begin = await transport.begin({ db_name: 'core.db' });
  assert.equal(begin.ok, true);
  assert.equal(begin.path, '/api/pool/replica/v1/begin', 'the pinned dial reached the replica route');
  assert.ok(fixture.calls().length > callsBefore, 'the fixture really served the call');
});

test('a wrong pin is refused (machine_tls_pin_mismatch), surfaced as dial_failed with the cause', async () => {
  const fixture = await startFixture();
  const url = fixture.origin;
  const transport = createReplicaTransport({
    candidates: [{ kind: 'lan', url }],
    token: 'pool-token',
    peerId: 'box-1',
    row: { instanceId: 'coord-1', lanTls: { fingerprint: '0'.repeat(64), urls: [url] } },
    isLanHost: LAN_SEAM,
  });
  await assert.rejects(
    () => transport.begin({}),
    (error) => {
      assert.equal(error.code, 'dial_failed', 'the closed transport vocabulary stays dial_failed');
      assert.equal(error.causeCode, 'machine_tls_pin_mismatch', 'the pin refusal is the cause');
      assert.equal(error.origin, 'lan', 'the candidate kind the walk was on');
      return true;
    },
  );
});

test('a LAN candidate that cannot be dialled falls through to the next LAN candidate, which then serves the whole round', async () => {
  const fixture = await startFixture();
  const dead = `https://${LOOPBACK}:1`;
  const good = fixture.origin;
  const row = coordinatorRow([dead, good]);
  const transport = createReplicaTransport({
    candidates: [{ kind: 'lan', url: dead }, { kind: 'lan', url: good }],
    token: 'pool-token',
    peerId: 'box-1',
    row,
    isLanHost: LAN_SEAM,
  });

  const before = fixture.calls().length;
  const begin = await transport.begin({});
  assert.equal(begin.ok, true, 'the second candidate answered after the first failed');
  // The transport LOCKS to the candidate that answered: the next call of the same round dials it too
  // (a pass mints its `pass_id` on one coordinator, so groups/pages/commit must reach that origin).
  const commit = await transport.commit({});
  assert.equal(commit.path, '/api/pool/replica/v1/commit');
  assert.equal(fixture.calls().length, before + 2, 'both calls of the round reached the answering origin');
});

test('a LAN dial failure never falls through to a relay candidate (the relay is never dialled)', async () => {
  const fixture = await startFixture();
  const deadLan = `https://${LOOPBACK}:1`;
  const relay = fixture.origin; // an address that WOULD answer — but it is offered as the relay leg
  const row = coordinatorRow([deadLan]);
  const dialed = [];
  const transport = createReplicaTransport({
    candidates: [{ kind: 'lan', url: deadLan }, { kind: 'relay', url: relay }],
    token: 'pool-token',
    peerId: 'box-1',
    row,
    isLanHost: LAN_SEAM,
    fetchImpl: (target, init) => {
      dialed.push(target);
      return require('../lib/peer-transport').peerFetch(target, init, { row, isLanHost: LAN_SEAM });
    },
    sleepFn: async () => {},
  });

  const before = fixture.calls().length;
  await assert.rejects(
    () => transport.pages({ pass_id: 'p1', pages: [] }),
    (error) => {
      assert.equal(error.code, 'dial_failed', 'the LAN dial fault is the pass failure');
      assert.equal(error.origin, 'lan', 'the failure names the LAN candidate, never the relay');
      return true;
    },
  );
  assert.equal(fixture.calls().length, before, 'the relay origin answered nothing — it was never dialled');
  assert.ok(dialed.length >= 1, 'the LAN candidate was tried');
  assert.ok(dialed.every((url) => url.startsWith(deadLan)), 'every dial was the LAN candidate');
});

test('a transport whose only candidates are relay/alias makes ZERO dials and reports no_lan_path', async () => {
  let calls = 0;
  const transport = createReplicaTransport({
    candidates: [
      { kind: 'relay', url: 'https://relay.example.test' },
      { kind: 'alias', url: 'https://mac.r.example.test' },
    ],
    token: 'pool-token',
    peerId: 'box-1',
    row: null,
    fetchImpl: async () => { calls += 1; return { status: 200, ok: true, json: async () => ({}) }; },
  });
  for (const op of ['begin', 'groups', 'pages', 'commit']) {
    await assert.rejects(
      () => transport[op]({}),
      (error) => {
        assert.equal(error.code, 'no_lan_path', `${op} reports the named skip reason`);
        return true;
      },
    );
  }
  assert.equal(calls, 0, 'not one dial was made');
});

test('the dial detail (cause code + origin) rides the runReplicaPass outcome', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'box-replica-fail-'));
  try {
    // A minimal real source DB so the pass reaches the dial.
    const Database = require('better-sqlite3');
    const db = new Database(path.join(dir, 'core.db'));
    try { db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t (v) VALUES (\'x\')'); } finally { db.close(); }

    const transport = createReplicaTransport({
      candidates: [{ kind: 'loopback', url: `https://${LOOPBACK}:1` }],
      token: 'pool-token',
      peerId: 'box-1',
      row: null,
      isLanHost: LAN_SEAM,
      // A refused dial is a transient failure, so `begin` retries; collapse the backoff so the file does
      // not wait out the real 1 s + 4 s between attempts.
      sleepFn: async () => {},
    });
    const result = await runReplicaPass({ dbName: 'core.db', dataDir: dir, transport, instanceId: 'box-1', boxUuid: 'box-uuid-1' });
    assert.equal(result.outcome, 'failed');
    assert.equal(result.errorCode, 'dial_failed');
    assert.equal(result.errorOrigin, 'loopback', 'the failure line names the candidate kind');
    assert.ok(result.errorCause, 'the failure line names the underlying cause code');
    // An injected identity is carried through unchanged even though this process has no db.
    assert.ok(Object.prototype.hasOwnProperty.call(result, 'errorCause'));

    // A relay-only candidate list never sends a page: the pass reports the NAMED skip reason, and the
    // client renames that to the non-error `skipped` outcome (see lib/box-replica-client.js).
    let dials = 0;
    const relayOnly = createReplicaTransport({
      candidates: [{ kind: 'relay', url: 'https://relay.example.test' }],
      token: 'pool-token',
      peerId: 'box-1',
      row: null,
      fetchImpl: async () => { dials += 1; return { status: 200, ok: true, json: async () => ({}) }; },
    });
    const skipped = await runReplicaPass({ dbName: 'core.db', dataDir: dir, transport: relayOnly, instanceId: 'box-1', boxUuid: 'box-uuid-1' });
    assert.equal(skipped.outcome, 'failed', 'the transport refusal surfaces as the pass failure the box reports');
    assert.equal(skipped.errorCode, 'no_lan_path', 'the named reason rode the pass outcome');
    assert.equal(skipped.pagesSent, 0, 'no pages were sent');
    assert.equal(dials, 0, 'no dial was made');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the module still exposes the closed replica constants', () => {
  const mod = require('../lib/box-replica-transport');
  assert.equal(mod.ROUTE_PREFIX, '/api/pool/replica/v1');
  assert.equal(mod.DEFAULT_TIMEOUT_MS, 30_000);
  // commit carries its own, far longer budget than the light ops — long enough for a multi-GB
  // whole-file scan + quick_check on the coordinator.
  assert.ok(mod.COMMIT_TIMEOUT_MS > mod.DEFAULT_TIMEOUT_MS, 'commit’s budget is longer than the light op’s');
  assert.equal(mod.COMMIT_TIMEOUT_MS, 15 * 60 * 1000);
  assert.ok(RETRY_ATTEMPTS >= 2, 'a transient begin/pages failure is retried at least once');
});

/** A fake `fetch` response carrying a parsed JSON body. */
function okResponse(body) {
  return { status: 200, ok: true, json: async () => body };
}

/** A dial-level failure that is NOT a timeout — the transient relay reset (ECONNRESET). */
function resetError() {
  return Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
}

/**
 * A relay-policy refusal exactly as lib/peer-transport.js raises it: `transportError('relay_policy_refused',
 * {feature, reason})` (lib/peer-transport/parts/01-note-socket.js calls it after lib/peer-relay-count.js
 * `admitRelayDial` refuses BEFORE fetch). An Error with `.code`, `.feature` and `.reason`.
 */
function relayPolicyRefusal(feature = 'box-replica', reason = 'relay_policy_never') {
  return Object.assign(new Error('relay_policy_refused'), { code: 'relay_policy_refused', feature, reason });
}

const noSleep = async () => {};

test('commit runs on its own, longer dial budget than begin/pages', async () => {
  const fixture = await startFixture();
  const url = fixture.origin;
  const budgets = [];
  const transport = createReplicaTransport({
    candidates: [{ kind: 'lan', url }],
    token: 'pool-token',
    peerId: 'box-1',
    row: coordinatorRow([url]),
    isLanHost: LAN_SEAM,
    // The seam records the budget each dial was handed, so the per-op choice is observed, not guessed.
    timeoutSignal: (ms) => { budgets.push(ms); return undefined; },
  });

  await transport.begin({ db_name: 'core.db' });
  await transport.commit({});
  assert.equal(budgets.length, 2, 'one dial each');
  assert.equal(budgets[0], DEFAULT_TIMEOUT_MS, 'begin keeps the light 30 s budget');
  assert.ok(budgets[1] > DEFAULT_TIMEOUT_MS, 'commit’s dial budget exceeds 30 s');
  assert.equal(budgets[1], COMMIT_TIMEOUT_MS, 'commit uses COMMIT_TIMEOUT_MS exactly');
});

test('a timed-out commit is reported timeout and never dials the next candidate', async () => {
  const first = `https://${LOOPBACK}:1`;
  const second = `https://${LOOPBACK}:2`;
  const dialed = [];
  const transport = createReplicaTransport({
    candidates: [{ kind: 'lan', url: first }, { kind: 'relay', url: second }],
    token: 'pool-token',
    peerId: 'box-1',
    row: null,
    isLanHost: LAN_SEAM,
    fetchImpl: async (target) => {
      dialed.push(target);
      throw Object.assign(new Error('the operation was aborted'), { name: 'TimeoutError' });
    },
    sleepFn: noSleep,
  });

  await assert.rejects(() => transport.commit({}), (error) => {
    assert.equal(error.code, 'timeout', 'the closed vocabulary reports a box-side timeout');
    assert.equal(error.origin, 'lan', 'the candidate the request had been sent to');
    return true;
  });
  assert.equal(dialed.length, 1, 'a commit that timed out is SENT once — it never falls through');
  assert.ok(dialed[0].startsWith(first), 'the only dial was the first candidate');
  assert.ok(!dialed.some((u) => u.startsWith(second)), 'the second candidate was never dialled');
});

test('a begin whose first LAN dial times out walks the remaining LAN legs and never dials the relay', async () => {
  const first = `https://${LOOPBACK}:1`;
  const second = `https://${LOOPBACK}:2`;
  // A relay leg that WOULD answer: at HEAD the walk falls through to it and the begin resolves over the
  // relay. It must never be dialled, whatever happens to the two LAN legs before it.
  const relay = 'https://relay.example.test';
  const dialed = [];
  const transport = createReplicaTransport({
    candidates: [{ kind: 'lan', url: first }, { kind: 'lan', url: second }, { kind: 'relay', url: relay }],
    token: 'pool-token',
    peerId: 'box-1',
    row: null,
    isLanHost: LAN_SEAM,
    fetchImpl: async (target) => {
      dialed.push(target);
      if (target.startsWith(first)) throw Object.assign(new Error('the operation was aborted'), { name: 'TimeoutError' });
      if (target.startsWith(second)) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      return okResponse({ ok: true, path: new URL(target).pathname });
    },
    sleepFn: noSleep,
  });

  await assert.rejects(
    () => transport.begin({}),
    (error) => error.code === 'no_lan_path',
    'the walk ran out of LAN legs and refused — it did not fall through to the relay',
  );
  assert.ok(dialed.length > 0, 'the LAN legs were tried');
  assert.ok(
    dialed.every((target) => target.startsWith(first) || target.startsWith(second)),
    `not one dial reached the relay leg (dialed: ${dialed.join(', ')})`,
  );
  assert.equal(dialed.length, 2 * RETRY_ATTEMPTS, 'the transient LAN faults were retried over the LAN legs only');
});

test('a pages dial that resets once is retried on a fresh dial and resolves', async () => {
  const url = `https://${LOOPBACK}:1`;
  let calls = 0;
  const transport = createReplicaTransport({
    candidates: [{ kind: 'lan', url }],
    token: 'pool-token',
    peerId: 'box-1',
    row: null,
    isLanHost: LAN_SEAM,
    fetchImpl: async (target) => {
      calls += 1;
      if (calls === 1) throw resetError();
      return okResponse({ ok: true, path: new URL(target).pathname });
    },
    sleepFn: noSleep,
  });

  const pages = await transport.pages({ pass_id: 'p1', pages: [] });
  assert.equal(pages.ok, true);
  assert.equal(pages.path, '/api/pool/replica/v1/pages', 'the retry reached the same route');
  assert.equal(calls, 2, 'the first dial reset, the second succeeded');
});

test('a begin whose every LAN dial fails is reported no_lan_path — the pass skips instead of failing per pass', async () => {
  // The incident state: the box is off the coordinator's LAN (or on a one-way route), so every LAN
  // candidate it is offered refuses the dial. The pass sends nothing, and it must be named `no_lan_path`
  // (the client records `skipped` and logs once) rather than a failure every ten minutes. The dials
  // still honour the retry, over the LAN legs only — no relay leg exists to fall back to.
  const url = `https://${LOOPBACK}:1`;
  let calls = 0;
  const transport = createReplicaTransport({
    candidates: [{ kind: 'lan', url }, { kind: 'relay', url: `https://${LOOPBACK}:3` }],
    token: 'pool-token',
    peerId: 'box-1',
    row: null,
    isLanHost: LAN_SEAM,
    fetchImpl: async () => { calls += 1; throw resetError(); },
    sleepFn: noSleep,
  });

  await assert.rejects(() => transport.begin({}), (error) => {
    assert.equal(error.code, 'no_lan_path', 'the LAN-only walk names the missing LAN path');
    return true;
  });
  assert.equal(calls, RETRY_ATTEMPTS, 'every attempt was tried — over the LAN legs only — before the pass skipped');
});

test('a dial failure AFTER the begin keeps dial_failed: a partly-sent pass is a failure, never a skip', async () => {
  const url = `https://${LOOPBACK}:1`;
  let calls = 0;
  const transport = createReplicaTransport({
    candidates: [{ kind: 'lan', url }],
    token: 'pool-token',
    peerId: 'box-1',
    row: null,
    isLanHost: LAN_SEAM,
    fetchImpl: async () => { calls += 1; throw resetError(); },
    sleepFn: noSleep,
  });

  await assert.rejects(() => transport.pages({ pass_id: 'p1', pages: [] }), (error) => {
    assert.equal(error.code, 'dial_failed', 'pages is not the pass’s first op — the code stays dial_failed');
    return true;
  });
  assert.equal(calls, RETRY_ATTEMPTS, 'pages still retries over the LAN legs');
});

test('commit is never retried — one dial even when every attempt would fail transiently', async () => {
  const url = `https://${LOOPBACK}:1`;
  let calls = 0;
  const transport = createReplicaTransport({
    candidates: [{ kind: 'lan', url }],
    token: 'pool-token',
    peerId: 'box-1',
    row: null,
    isLanHost: LAN_SEAM,
    fetchImpl: async () => { calls += 1; throw resetError(); },
    sleepFn: noSleep,
  });

  await assert.rejects(() => transport.commit({}), (error) => {
    assert.equal(error.code, 'dial_failed');
    return true;
  });
  assert.equal(calls, 1, 'commit has no retry — a single dial, its own long budget spent once');
});

test('a transient LAN failure on pages is retried on a fresh walk that never reaches the relay leg', async () => {
  const first = `https://${LOOPBACK}:1`;
  const second = `https://${LOOPBACK}:2`;
  const relay = `https://${LOOPBACK}:3`;
  const dialed = [];
  let firstCalls = 0;
  const transport = createReplicaTransport({
    candidates: [
      { kind: 'lan', url: first },
      { kind: 'lan', url: second },
      { kind: 'relay', url: relay },
    ],
    token: 'pool-token',
    peerId: 'box-1',
    row: null,
    isLanHost: LAN_SEAM,
    fetchImpl: async (target) => {
      dialed.push(target.startsWith(first) ? 'first' : target.startsWith(second) ? 'second' : 'relay');
      if (target.startsWith(relay)) return okResponse({ ok: true }); // the relay WOULD answer…
      firstCalls += target.startsWith(first) ? 1 : 0;
      if (target.startsWith(first) && firstCalls === 1) throw resetError();
      if (target.startsWith(second)) throw resetError();
      return okResponse({ ok: true });
    },
    sleepFn: noSleep,
  });

  const answered = await transport.pages({ pass_id: 'p1', pages: [] });
  assert.equal(answered.ok, true, 'the retry reached the coordinator over LAN');
  assert.deepEqual(dialed, ['first', 'second', 'first'], 'both LAN candidates reset, then the retry walked from the first LAN candidate again — never the relay');
});

test('an HTTP answer is never retried: a 502 and a 500 are each one dial, reported as their own code', async () => {
  const url = `https://${LOOPBACK}:1`;
  let calls = 0;
  const gateway = createReplicaTransport({
    candidates: [{ kind: 'lan', url }], token: 'pool-token', peerId: 'box-1', row: null, isLanHost: LAN_SEAM,
    fetchImpl: async () => { calls += 1; return { ok: false, status: 502, json: async () => ({}) }; },
    sleepFn: noSleep,
  });
  await assert.rejects(() => gateway.pages({}), (error) => error.code === 'http_502');
  assert.equal(calls, 1, 'a 502 is a RESPONSE — one dial, never a re-send');

  let serverCalls = 0;
  const server = createReplicaTransport({
    candidates: [{ kind: 'lan', url }], token: 'pool-token', peerId: 'box-1', row: null, isLanHost: LAN_SEAM,
    fetchImpl: async () => { serverCalls += 1; return { ok: false, status: 500, json: async () => ({}) }; },
    sleepFn: noSleep,
  });
  await assert.rejects(() => server.pages({}), (error) => error.code === 'http_500');
  assert.equal(serverCalls, 1, 'a coordinator 500 is answered, never retried');
});

// ---------------------------------------------------------------------------------------------
// The dial PURPOSE tag. Every replica dial (begin, groups, pages, commit) must
// carry `purpose: 'box-replica'` on the `peerFetch` init, because that value is what the SHARED peer
// transport folds into the `[peer-request]` line and hands to the relay-traffic ledger as its
// `stream` key (`lib/peer-transport/parts/01-note-socket.js` `_purposeOf` + `noteBytes`,
// `lib/peer-traffic-accounting.js`). Untagged, a multi-GB page pass would land in the ledger's
// `unspecified` bucket and could not be told apart from any other lane's traffic.
test('every replica op dials with purpose box-replica — the relay-traffic ledger’s stream key', async () => {
  const { REPLICA_PURPOSE: exportedPurpose } = require('../lib/box-replica-transport');
  const seen = [];
  const transport = createReplicaTransport({
    candidates: [{ kind: 'loopback', url: `http://${LOOPBACK}:3566` }],
    token: 'pool-token',
    peerId: 'box-1',
    row: null,
    fetchImpl: async (target, init) => {
      seen.push({ target, purpose: init && init.purpose, method: init && init.method });
      return okResponse({ ok: true });
    },
  });
  for (const op of ['begin', 'groups', 'pages', 'commit']) await transport[op]({ op });

  assert.equal(exportedPurpose, 'box-replica', 'the tag has one spelling, exported from the transport');
  assert.deepEqual(seen.map((call) => call.purpose), ['box-replica', 'box-replica', 'box-replica', 'box-replica'],
    'begin, groups, pages and commit each carry the tag');
  assert.deepEqual(seen.map((call) => call.method), ['POST', 'POST', 'POST', 'POST']);
  // …and the tag is what the transport ACTUALLY dials — the candidate the walk locked to is the
  // loopback one for every op, so no op slipped out through a second, untagged code path.
  for (const call of seen) assert.ok(call.target.startsWith(`http://${LOOPBACK}:3566/api/pool/replica/v1/`), call.target);
});

// …and the same tag as the LEDGER reads it: the real pinned peer transport's `[peer-request]` line
// against the real TLS fixture. This is the end-to-end pin — the pure assertion above could pass
// while a different transport layer dropped the field.
test('the [peer-request] line the relay-traffic ledger reads carries purpose=box-replica', async () => {
  const fixture = await startFixture();
  const url = fixture.origin;
  const peerTransport = require('../lib/peer-transport');
  const lines = [];
  try {
    peerTransport._setPeerRequestLogForTests((line) => lines.push(String(line)));
    const transport = createReplicaTransport({
      candidates: [{ kind: 'lan', url }],
      token: 'pool-token',
      peerId: 'box-1',
      row: coordinatorRow([url]),
      isLanHost: LAN_SEAM,
    });
    const begin = await transport.begin({ db_name: 'core.db' });
    assert.equal(begin.ok, true, 'the real pinned dial answered');
    assert.deepEqual(await transport.pages({ pass_id: 'p1', pages: [] }), { ok: true, path: '/api/pool/replica/v1/pages' },
      'the second op of the round dials the locked LAN candidate');
  } finally {
    peerTransport._setPeerRequestLogForTests(null); // restores console.log
  }
  const requestLines = lines.filter((line) => line.includes('[peer-request]'));
  assert.ok(requestLines.length >= 2, `the peer transport recorded both dials (got ${lines.length} line(s))`);
  for (const line of requestLines) {
    assert.match(line, /(?:^|\s)purpose=box-replica(?:\s|$)/, `the ledger stream key is the replica tag: ${line}`);
  }
});

// The SELF-TARGET guard. A box must never dial itself: not through its own relay
// origin (which would bill this box's own relay quota for its own pages) and not through a
// `lan`-labelled candidate that is really one of the box's own relay/alias origins.
test('replicaDialCandidates drops this box’s own relay origins, however the candidate is labelled', () => {
  // The coordinator row's relay origin sits under a DIFFERENT relay base domain than this box's own
  // (`poolco.example.test` vs `ourrelay.example.test`), which is exactly the case the LAN-only rule
  // cannot catch: `classifyDialUrl` names a url `relay` from the ROW's base domain, so our own origin
  // is classified `other` — an innocuous-looking address — and only the self-target guard knows it is us.
  const coordRelay = 'https://relay-a.poolco.example.test';
  const ownRelay = 'https://box-a.ourrelay.example.test';
  const row = {
    instanceId: 'coord-1',
    url: 'http://192.0.2.10:3556',
    lanTls: { fingerprint: 'a'.repeat(64), urls: ['https://192.0.2.10:3556'] },
    peer: { relayOrigins: [coordRelay] },
  };
  const candidates = [
    { kind: 'lan', url: 'https://192.0.2.10:3556' },            // the coordinator's pinned LAN — kept
    { kind: 'loopback', url: 'http://box-a.localhost:3566' },    // our own ssh forward — kept
    { kind: 'lan', url: ownRelay },                              // OUR relay origin, mislabelled `lan`
    { kind: 'row', url: `${ownRelay}/` },                        // same origin, trailing slash
    { kind: 'relay', url: ownRelay.toUpperCase() },              // upper-cased, still ours (and relay)
  ];
  // WITHOUT the guard the mislabelled `lan` entry survives (its kind is trusted) — the failure this
  // test pins. The trailing-slash and `relay` spellings are already gone under the LAN-only rule.
  assert.deepEqual(replicaDialCandidates(candidates, { row }).map((c) => c.url), [
    'https://192.0.2.10:3556',
    'http://box-a.localhost:3566',
    ownRelay,
  ]);
  // WITH the guard every spelling of our own origin is gone, and the coordinator's LAN survives.
  assert.deepEqual(replicaDialCandidates(candidates, { row, selfOrigins: [ownRelay] }).map((c) => c.url), [
    'https://192.0.2.10:3556',
    'http://box-a.localhost:3566',
  ]);
  // Our own origin under the COORDINATOR's own relay base domain is dropped either way (two rules
  // agree) — the guard is additive, never a weakening of the LAN-only rule.
  assert.deepEqual(replicaDialCandidates([{ kind: 'lan', url: coordRelay }],
    { row, selfOrigins: [coordRelay] }), []);
  // A junk / non-http entry in the own-origin list matches nothing (it names no origin) — never a throw.
  assert.equal(replicaDialCandidates([{ kind: 'lan', url: ownRelay }],
    { row, selfOrigins: ['', null, 'not a url', 'ftp://box-a.ourrelay.example.test'] }).length, 1);
  // A non-array own-origin list is "no known own origins": nothing is dropped, nothing throws.
  assert.equal(replicaDialCandidates([{ kind: 'lan', url: ownRelay }],
    { row, selfOrigins: ownRelay }).length, 1);
  // An own origin written in UPPER case normalizes to the same origin as the candidate.
  assert.deepEqual(replicaDialCandidates([{ kind: 'lan', url: ownRelay }],
    { row, selfOrigins: [ownRelay.toUpperCase()] }), []);
  // A different PORT is a different origin: another port on the same host is not this box.
  assert.equal(replicaDialCandidates([{ kind: 'lan', url: 'https://box-a.ourrelay.example.test:8443' }],
    { row, selfOrigins: [ownRelay] }).length, 1);
});

test('a target that is ONLY this box’s own relay origin dials nothing — no_lan_path, zero dials', async () => {
  // No coordinator row here on purpose: with no row, `classifyDialUrl` names our own origin `other`, so
  // the `lan`-kind candidate would sail through the LAN-only rule — the self-target guard is the ONLY
  // thing standing between this box and a multi-GB upload back to itself.
  const own = 'https://box-a.ourrelay.example.test';
  let calls = 0;
  const transport = createReplicaTransport({
    candidates: [
      { kind: 'lan', url: own },
      { kind: 'alias', url: own },
      { kind: 'relay', url: 'https://relay.example.test' },
    ],
    token: 'pool-token',
    peerId: 'box-1',
    row: null,
    selfOrigins: [own],
    fetchImpl: async () => { calls += 1; return okResponse({}); },
  });
  for (const op of ['begin', 'groups', 'pages', 'commit']) {
    await assert.rejects(
      () => transport[op]({}),
      (error) => {
        assert.equal(error.code, 'no_lan_path', `${op} refuses a self-only target with the named reason`);
        return true;
      },
    );
  }
  assert.equal(calls, 0, 'this box never dialled its own relay origin');
});

// A DEV instance must never send over the relay either. The pin: with the
// dev-instance flag on (`lib/env-flags.js` `ctmDevInstance`), a relay-only target still makes ZERO
// dials, and no replica module consults the dev flag at all (so there is no dev-only code path that
// could bypass `replicaDialCandidates`).
test('a dev instance with a relay-only target dials nothing, and no replica module has a dev bypass', async () => {
  const flags = require('../lib/env-flags');
  const previous = process.env.CTM_DEV_INSTANCE;
  process.env.CTM_DEV_INSTANCE = '1';
  try {
    assert.equal(flags.ctmDevInstance(), true, 'the dev-instance predicate is CTM_DEV_INSTANCE=1');
    let calls = 0;
    const transport = createReplicaTransport({
      candidates: [
        { kind: 'relay', url: 'https://relay.example.test' },
        { kind: 'alias', url: 'https://box-a.r.example.test' },
      ],
      token: 'pool-token',
      peerId: 'box-1',
      row: null,
      fetchImpl: async () => { calls += 1; return okResponse({}); },
    });
    for (const op of ['begin', 'groups', 'pages', 'commit']) {
      await assert.rejects(() => transport[op]({}), (error) => error.code === 'no_lan_path');
    }
    assert.equal(calls, 0, 'a dev instance dials no relay origin');
  } finally {
    if (previous === undefined) delete process.env.CTM_DEV_INSTANCE; else process.env.CTM_DEV_INSTANCE = previous;
  }
  // The static half: neither the transport, the client nor the worker reads the dev flag, so no
  // dev-only branch exists that could reach a dial without passing the one pure filter.
  for (const rel of ['../lib/box-replica-transport.js', '../lib/box-replica-client.js', '../workers/box-replica-worker.js', '../lib/box-replica-source.js']) {
    const source = fs.readFileSync(path.join(__dirname, rel), 'utf8');
    assert.doesNotMatch(source, /CTM_DEV_INSTANCE|ctmDevInstance/, `${rel} must not branch on the dev flag`);
  }
});

// A RELAY-POLICY REFUSAL is TERMINAL. lib/peer-transport.js asks the relay byte budget BEFORE it
// sends (lib/peer-relay-count.js `admitRelayDial`) and refuses a `relay_policy_never` / exhausted /
// dev-instance / self-dial leg with `code: 'relay_policy_refused'`, carrying `feature` and `reason`. The
// transport used to fold EVERY thrown dial error into `dial_failed`, and `_isTransient` retried
// `dial_failed` up to RETRY_ATTEMPTS (3) for begin/pages — so a policy refusal the budget would make
// identically every time was re-dialled three times. The fix: the walk stops AT ONCE and rethrows the
// named code with its feature/reason intact.
test('a relay-policy refusal is terminal — begin and pages each reject after EXACTLY one dial, never retried', async () => {
  const url = `https://${LOOPBACK}:1`;
  let calls = 0;
  let slept = 0;
  const transport = createReplicaTransport({
    candidates: [{ kind: 'lan', url }],
    token: 'pool-token',
    peerId: 'box-1',
    row: null,
    isLanHost: LAN_SEAM,
    fetchImpl: async () => { calls += 1; throw relayPolicyRefusal(); },
    sleepFn: async () => { slept += 1; },
  });

  await assert.rejects(() => transport.begin({}), (error) => {
    assert.equal(error.code, 'relay_policy_refused', 'the refusal keeps its own code, never dial_failed');
    assert.equal(error.feature, 'box-replica', 'the budget feature rides the transport error');
    assert.equal(error.reason, 'relay_policy_never', 'the budget reason rides the transport error');
    assert.equal(error.origin, 'lan', 'the candidate kind the walk was on');
    return true;
  });
  assert.equal(calls, 1, 'begin dialled EXACTLY once — a terminal refusal is never re-walked or retried');

  calls = 0;
  await assert.rejects(() => transport.pages({ pass_id: 'p1', pages: [] }), (error) => {
    assert.equal(error.code, 'relay_policy_refused', 'pages keeps the named code too');
    return true;
  });
  assert.equal(calls, 1, 'pages dialled exactly once despite RETRY_ATTEMPTS — the refusal is not transient');
  assert.equal(slept, 0, 'the retry backoff was never armed: no retry happened at all');
});

test('a relay-policy refusal stops the candidate walk at once — a second LAN candidate is never dialled', async () => {
  const first = `https://${LOOPBACK}:1`;
  const second = `https://${LOOPBACK}:2`;
  const dialed = [];
  const transport = createReplicaTransport({
    candidates: [{ kind: 'lan', url: first }, { kind: 'lan', url: second }],
    token: 'pool-token',
    peerId: 'box-1',
    row: null,
    isLanHost: LAN_SEAM,
    fetchImpl: async (target) => { dialed.push(target); throw relayPolicyRefusal('box-replica', 'relay_budget_exhausted'); },
    sleepFn: noSleep,
  });

  await assert.rejects(() => transport.begin({}), (error) => {
    assert.equal(error.code, 'relay_policy_refused');
    assert.equal(error.reason, 'relay_budget_exhausted', 'a different budget reason rides along unchanged');
    return true;
  });
  assert.equal(dialed.length, 1, 'the walk stopped at the first candidate — the second was never dialled');
  assert.ok(dialed[0].startsWith(first), 'the dialled candidate was the first one');
});

test('the refusal code reaches the runReplicaPass outcome the worker reports to the client', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'box-replica-policy-'));
  try {
    const Database = require('better-sqlite3');
    const db = new Database(path.join(dir, 'core.db'));
    try { db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t (v) VALUES (\'x\')'); } finally { db.close(); }

    let calls = 0;
    const transport = createReplicaTransport({
      candidates: [{ kind: 'lan', url: `https://${LOOPBACK}:1` }],
      token: 'pool-token',
      peerId: 'box-1',
      row: null,
      isLanHost: LAN_SEAM,
      fetchImpl: async () => { calls += 1; throw relayPolicyRefusal(); },
      sleepFn: noSleep,
    });
    const result = await runReplicaPass({ dbName: 'core.db', dataDir: dir, transport, instanceId: 'box-1', boxUuid: 'box-uuid-1' });
    assert.equal(result.outcome, 'failed', 'the transport refusal surfaces as the pass outcome');
    assert.equal(result.errorCode, 'relay_policy_refused', 'the named code rides the pass outcome to the worker/client');
    assert.equal(result.pagesSent, 0, 'no pages were sent');
    assert.equal(calls, 1, 'begin dialled once — the pass never retried the refusal');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
