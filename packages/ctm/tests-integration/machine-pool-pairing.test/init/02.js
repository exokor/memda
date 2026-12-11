'use strict';
const S = require('../state');
const papi = require('../parts/01-api');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const Database = require('better-sqlite3');
const { signRequest } = require('../../../lib/peer-identity');
const POP_RUNTIME_SELF = 'pop-box-self';
const POP_RUNTIME_POOL = 'poppoolintegration1';
// The REAL member-side rotation catch-up (lib/machine-registry-rotation.js) — the exact
// function a member's ambient sweep runs when it notices the rotator's generation moved past its own.
const createRotationAccess = require('../../../lib/machine-registry-rotation');



// ── the BOOT LOAD must republish the owner-pinned
// population assignment, because the future population runtime reads that cache instead of the store.
//
// The in-process cases above prove the four routes and the store; this one proves the BOOT path
// (server/parts/59 `_loadMachinePoolState` → lib/population-configuration.js `load()`) against real
// processes, with no assumption about owner-RPC readiness order: seed the pool file with the REAL
// lib/machine-pool.js store in an isolated temp dir, boot the real server, configure the assignment
// through the REAL owner HTTP route to THIS box's own minted identity, stop it, rotate the pool
// secret (public id preserved), boot a SECOND server on the SAME data dir AND the SAME port, and
// require the cache to be populated with the EXACT stored assignment again — with no write of ours in
// between.
//
// WHY THE PORT IS PART OF THE RESTART, not a detail: db.js's getOrCreateInstanceIdentity fingerprints
// the host identity as `_hostIdentityFingerprints({hostname, port})`, so serving on a DIFFERENT port is
// a clone / new identity with a freshly minted instance id — that is a different machine to the store,
// not a restart of this one. A same-lifetime restart therefore reuses the first child's leased port
// (`startServer({ port })` accepts a port this process already leased, after the old child stopped), so
// the identity is genuinely the same and the assertions below stay strict.
S.test('a restart on the same data dir republishes the owner-pinned population assignment from the boot load', async () => {
  const dir = path.join(S.tmpRoot, 'population');
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  // The pool file is written by the REAL store with its file deps pointed at THIS fixture's dir (the
  // store is built for exactly that injection; nothing here touches the live data dir or a bare db).
  const poolStore = S.createMachinePool({
    readFile: (file) => fs.promises.readFile(path.join(dir, path.basename(file)), 'utf8'),
    writeFileAtomic: (file, data) => fs.promises.writeFile(path.join(dir, path.basename(file)), data, { mode: 0o600 }),
  });
  const poolToken = await poolStore.ensurePool();
  const poolId = poolStore.poolId();
  assert.match(poolId, /^[a-z2-7]{12}$/, `the fixture pool has a real minted id: ${poolId}`);

  const childEnv = (port, url) => ({
    // No peer credential of any kind, an explicit dev tag, an isolated HOME, and
    // the same KIND_OPTOUT switches the boxes above use. No foreign peer is registered by this case.
    CTM_SYNC_PEER_TOKEN: '',
    CTM_SYNC_PEER_TOKENS: '',
    CTM_INSTANCE_ID: '',
    CTM_INSTANCE_TAG: 'population',
    CTM_CANONICAL_PUBLIC_ORIGIN: url,
    HOME: home,
    ...S.KIND_OPTOUT,
  });
  // `port` is optional: boot 2 passes the port boot 1 already leased, for a true same-identity restart.
  const boot = (port) => S.startServer({ dataDir: dir, readyTimeoutMs: S.HANG_GUARD_MS, env: childEnv, ...(port === undefined ? {} : { port }) });
  const manifestIdOf = async (server) => {
    const res = await papi.api(server, 'GET', '/api/instance/manifest');
    assert.equal(res.status, 200, `the box answers its own manifest: ${res.status} ${res.text.slice(0, 300)}`);
    return String((res.json && (res.json.instanceId || (res.json.manifest && res.json.manifest.instanceId))) || '');
  };

  let first = null;
  let second = null;
  try {
    first = await boot();
    const selfId = await manifestIdOf(first);
    assert.ok(selfId, 'the booted box published its minted instance id');
    assert.notEqual(selfId, S.hosts.A.id, 'the isolated box is its own instance, never a sibling fixture host');

    // (1) A freshly booted box with no stored assignment reads SETUP-REQUIRED — never a guess.
    const fresh = await papi.api(first, 'GET', '/api/population-assignment');
    assert.equal(fresh.status, 200, fresh.text.slice(0, 300));
    assert.deepEqual(fresh.json, { ok: true, configured: false, revision: 0, assignment: null, updatedAt: 0 });

    // (1b) with NO owner configuration, the OLD untyped bulk
    // sync endpoints are served exactly as before — the guard refuses a node the owner ACTUALLY
    // configured, and a genuine legacy node keeps its full-copy behaviour. These are the REAL
    //      handlers (server/parts/48-api-instance.js), reached through the real auth wall on loopback.
    //     The distinguishing condition (the boot read COMPLETED, so the cache can tell "the owner says
    //     none" from "we could not ask") is awaited rather than assumed: the boot read is deliberately
    //     asynchronous, and a not-yet-read cache answers 503 instead of serving the legacy path.
    const legacyOutbox = await S.waitFor(async () => {
      const res = await papi.api(first, 'GET', '/api/sync/outbox');
      return res.status === 200 ? res : null;
    }, { label: 'the legacy outbox is served on an unconfigured node' });
    assert.equal(legacyOutbox.json.ok, true, `a genuine legacy node is still served: ${legacyOutbox.text.slice(0, 300)}`);
    assert.equal(legacyOutbox.json.ok, true);
    const legacyLegs = [
      ['POST', '/api/sync/apply', { sourceInstanceId: selfId, entries: [] }],
      ['POST', '/api/sync/resync', { sourceInstanceId: selfId }],
      ['POST', '/api/sync/outbox/ack', { throughSeq: 0 }],
    ];
    for (const [method, pathname, body] of legacyLegs) {
      const res = await papi.api(first, method, pathname, body);
      assert.notEqual(res.json && res.json.error, 'population_protocol_required',
        `${method} ${pathname} must NOT be refused on an unconfigured node: ${res.status} ${res.text.slice(0, 300)}`);
    }

    // (2) The owner configures the constant assignment for the pool this box ACTUALLY holds, naming
    //     itself as the single root (self is always a legal root; no fleet row is required).
    const assignment = { poolId, authorityId: 'owner-pinned', revision: 1, coordinatorIds: [selfId] };
    const written = await papi.api(first, 'PUT', '/api/population-assignment', { expectedRevision: 0, assignment });
    assert.equal(written.status, 200, `the owner write: ${written.status} ${written.text.slice(0, 400)}`);
    assert.equal(written.json.ok, true);
    assert.equal(written.json.configured, true);
    assert.equal(written.json.revision, 1);
    assert.deepEqual(written.json.assignment, assignment);

    // (3) The cache serves it back exactly, with a real clock stamp.
    const cached = await papi.api(first, 'GET', '/api/population-assignment');
    assert.equal(cached.status, 200, cached.text.slice(0, 300));
    assert.equal(cached.json.configured, true);
    assert.equal(cached.json.revision, 1);
    assert.deepEqual(cached.json.assignment, assignment);
    assert.ok(Number.isFinite(cached.json.updatedAt) && cached.json.updatedAt > 0, 'the write stamped a real clock');

    // (3b) NOW the node is configured, so the four legacy bulk endpoints refuse FIRST — with the
    // honest code upgrade — and they do so BEFORE the body is parsed (the bodies below are not even
    // valid JSON) and before any legacy HWM read, owner op or session file is touched. The hook is
    //      the production handler, so this is not just the guard's own unit proof.
    for (const [method, pathname] of S.LEGACY_BULK_ROUTES) {
      const refused = method === 'GET'
        ? await papi.api(first, method, pathname)
        : await papi.rawApi(first, method, pathname, '{"this is" not json');
      assert.equal(refused.status, 409, `${method} ${pathname}: ${refused.status} ${refused.text.slice(0, 300)}`);
      assert.deepEqual(refused.json, { ok: false, error: 'population_protocol_required' });
    }

    // (3c) the DIRECTORY read row gained `peerControl`, so prove on the REAL booted server that a
    //      local read is NOT turned into a wall refusal: this request is the ordinary loopback local
    //      principal (loopback scopes carry NO peer-control chip), so the handler — not the auth wall —
    //      answers it (200, or its own named 409/503 setup refusal). A 403 here would mean the flag
    //      widened the row into a peer-only wall.
    const directory = await papi.api(first, 'GET', '/api/pool/directory');
    assert.notEqual(directory.status, 403,
      `GET /api/pool/directory must be answered by the handler, not refused by the wall: ${directory.status} ${directory.text.slice(0, 300)}`);

    // Remember the leased port BEFORE stopping: the restart must serve on it, because the instance
    // identity is fingerprinted from (hostname, port) and a new port would be a NEW identity.
    const firstPort = first.port;
    await first.stop();
    first = null;

    // (4) Between the two lifetimes the SECRET rotates. The public pool id is what the assignment is
    //     bound to, so it must survive — otherwise a member removal would silently orphan it.
    const rotated = await poolStore.rotate();
    assert.notEqual(rotated, poolToken, 'the rotation minted a fresh secret');
    assert.equal(poolStore.poolId(), poolId, 'the rotation preserved the public pool id');
    assert.equal(poolStore.token(), rotated, 'and made the new secret current');

    // (5) SAME data dir AND SAME port, no write of ours in between: the boot load itself must
    //     republish the stored assignment for the SAME identity.
    second = await boot(firstPort);
    assert.equal(await manifestIdOf(second), selfId, 'the restart kept the same minted identity');
    await S.waitFor(async () => {
      const res = await papi.api(second, 'GET', '/api/population-assignment');
      return res.status === 200 && !!res.json && res.json.configured === true;
    }, { label: 'the boot load republishes the stored population assignment' });
    const restored = await papi.api(second, 'GET', '/api/population-assignment');
    assert.equal(restored.status, 200, restored.text.slice(0, 300));
    assert.equal(restored.json.configured, true, 'a restart must never read as unconfigured');
    assert.equal(restored.json.revision, 1, 'the boot load publishes the stored local revision');
    assert.deepEqual(restored.json.assignment, assignment, 'the EXACT assignment survived the restart');
    assert.equal(restored.json.updatedAt, cached.json.updatedAt, 'the boot load republished the STORED row, not a new write');

    // (6) the refusal SURVIVES the restart, because the boot load is what republished the
    // configuration — the guard reads that cache, never a per-process flag.
    for (const [method, pathname] of S.LEGACY_BULK_ROUTES) {
      const refused = method === 'GET'
        ? await papi.api(second, method, pathname)
        : await papi.rawApi(second, method, pathname, '{"still" not json');
      assert.equal(refused.status, 409, `${method} ${pathname} after restart: ${refused.status} ${refused.text.slice(0, 300)}`);
      assert.deepEqual(refused.json, { ok: false, error: 'population_protocol_required' });
    }

    await second.stop();
    second = null;
  } finally {
    // Both fixture children are stopped on every path (the global after() hook owns tmpRoot).
    for (const server of [first, second]) {
      if (!server) continue;
      try { await server.stop(); } catch { /* expected: already stopped */ }
    }
  }
});

// ── The bounded population runtime's WIRE surface — POST /api/population/interest and
// GET /api/population/status — through the REAL api-router and the REAL production handler module,
// with a DI runtime over a fake registry (no server, no socket, no db, nothing dialled). The
// spawned-server cases above are untouched by this section, and the restart case stays exactly as it
// was. The AUTH WALL half (scope `read` + peerControl, no step-up — the flag is what puts this route
// in the paired machine's reach) is lib/auth-rules.js's row, pinned by the small meta-test at the end
// of this section; in-process the handler's OWN independent check is what is exercised.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
S.populationApi = require('../../../lib/api/population');
S.populationRuntimeModule = require('../../../lib/population-runtime');
{ const __split_t = require('../../../lib/api-router'); S.dispatchApi = __split_t.dispatchApi; }
// The in-process request bodies below are real Readables (the same shape an HTTP request stream has),
// so the production bounded reader in lib/api/population.js is the code under test.
{ const __split_t = require('node:stream'); S.Readable = __split_t.Readable; }





S.test.before(() => { S.populationApi.register(); });
S.test.after(() => { S.populationApi._resetForTests(); });

S.test('POST /api/population/interest admits ONLY an authenticated registered peer whose interest matches, and answers the fixed ACK', async () => {
  S.populationApi._resetForTests();
  const { runtime, digest } = papi.popRuntimeDeps();
  S.populationApi.configure({ runtime, traffic: () => ({ scope: 'this-process', coverage: 'partial', peers: [], transportBytes: null }) });
  const interest = { v: 1, assignmentDigest: digest, targetInstanceId: POP_RUNTIME_SELF };

  const accepted = await papi.popCall('POST', '/api/population/interest', papi.peerAuth('pop-box-a'), interest);
  assert.equal(accepted.handled, true, 'the production module owns the route');
  assert.equal(accepted.res.status, 200, JSON.stringify(accepted.res.body));
  assert.deepEqual(accepted.res.body, { ok: true, v: 1, instanceId: POP_RUNTIME_SELF, assignmentDigest: digest, leaseMs: 90000 },
    'the FIXED ACK only: no snapshot, no roster, no configuration echo');
  assert.deepEqual(runtime.admittedPeerIds(), ['pop-box-a']);

  // A renewal over the wire replaces the same peer — one entry, never a growing history.
  const renewed = await papi.popCall('POST', '/api/population/interest', papi.peerAuth('pop-box-a'), interest);
  assert.equal(renewed.res.status, 200);
  assert.equal(runtime.snapshot().admittedCount, 1);

  // A local owner, an ordinary read principal, an unauthenticated caller and a peer with no resolved
  // id are ALL refused — loopback is not a population identity, and no body field can supply one.
  const refusedPrincipals = [
    { authenticated: true, isLoopback: true, stepUpFresh: true, scopes: new Set(['admin']), source: 'local', owner: true },
    { authenticated: true, isLoopback: true, scopes: new Set(['read']), source: 'local' },
    { authenticated: false, isLoopback: true, scopes: new Set(['admin']), source: 'local' },
    { authenticated: true, isLoopback: true, scopes: new Set(['sync']), source: 'machine-pool', peerInstanceId: '' },
  ];
  for (const auth of refusedPrincipals) {
    const refused = await papi.popCall('POST', '/api/population/interest', auth, { ...interest, peerInstanceId: 'pop-box-b' });
    assert.equal(refused.res.status, 401, JSON.stringify([auth.source, refused.res.body]));
    assert.equal(refused.res.body.code, 'population_peer_required');
  }
  assert.deepEqual(runtime.admittedPeerIds(), ['pop-box-a'], 'none of those principals changed the map');
  S.populationApi._resetForTests();
});

S.test('an unknown, disabled, malformed or oversize interest is refused by NAME and never moves the admission map', async () => {
  S.populationApi._resetForTests();
  const { runtime, digest } = papi.popRuntimeDeps();
  S.populationApi.configure({ runtime });
  const interest = { v: 1, assignmentDigest: digest, targetInstanceId: POP_RUNTIME_SELF };

  const cases = [
    [papi.peerAuth('pop-box-ghost'), interest, 403, 'population_source_unknown'],
    [papi.peerAuth('pop-box-off'), interest, 403, 'population_source_unknown'],
    [papi.peerAuth('pop-box-b'), { ...interest, targetInstanceId: 'pop-box-elsewhere' }, 400, 'population_interest_invalid'],
    [papi.peerAuth('pop-box-b'), { ...interest, v: '1' }, 400, 'population_interest_invalid'],
    [papi.peerAuth('pop-box-b'), { ...interest, actor: 'pop-box-b' }, 400, 'population_interest_invalid'],
    [papi.peerAuth('pop-box-b'), { ...interest, assignmentDigest: 'f'.repeat(64) }, 409, 'population_assignment_mismatch'],
    [papi.peerAuth('pop-box-b'), '{ not json', 400, 'population_request_invalid'],
    [papi.peerAuth('pop-box-b'), { ...interest, pad: 'x'.repeat(3000) }, 413, 'population_request_too_large'],
  ];
  for (const [auth, body, status, code] of cases) {
    const res = await papi.popCall('POST', '/api/population/interest', auth, body);
    assert.equal(res.res.status, status, JSON.stringify([code, res.res.body]));
    assert.equal(res.res.body.code, code);
  }
  assert.deepEqual(runtime.admittedPeerIds(), [], 'not one refusal enrolled a source');
  assert.equal(runtime.snapshot().admittedCount, 0);
  S.populationApi._resetForTests();
});

S.test('GET /api/population/status is an ordinary read of the copied snapshot — no secret, no URL, no payload', async () => {
  S.populationApi._resetForTests();
  const { runtime, digest } = papi.popRuntimeDeps();
  S.populationApi.configure({
    runtime,
    traffic: () => ({ scope: 'this-process', coverage: 'partial', peers: [{ peerId: 'pop-box-a', jsonBytes: 120 }], transportBytes: null }),
  });
  await papi.popCall('POST', '/api/population/interest', papi.peerAuth('pop-box-a'), { v: 1, assignmentDigest: digest, targetInstanceId: POP_RUNTIME_SELF });

  const read = await papi.popCall('GET', '/api/population/status', { authenticated: true, isLoopback: true, scopes: new Set(['read']), source: 'local' });
  assert.equal(read.handled, true);
  assert.equal(read.res.status, 200, JSON.stringify(read.res.body));
  assert.equal(read.res.body.ok, true);
  assert.deepEqual(read.res.body.runtime.admittedPeerIds, ['pop-box-a']);
  assert.equal(read.res.body.runtime.limits.leaseMs, 90000);
  assert.equal(read.res.body.runtime.limits.roundIntervalMs, 30000);
  assert.equal(read.res.body.traffic.coverage, 'partial');
  // The snapshot never claims a generic readiness: `configured` is the valid assignment, and
  // `admissionReady` is the narrower verified fact (every root - self has a CURRENT ACK). This
  // coordinator admitted a peer but never ran a round, so it holds no root ACK.
  assert.equal(read.res.body.runtime.configured, true, 'the assignment is valid for this pool');
  assert.equal(read.res.body.runtime.admissionReady, false, 'admissionReady is not a configuration flag');
  assert.equal(read.res.body.runtime.coordinator, true, 'this box is one of the pinned roots');
  assert.equal('ready' in read.res.body.runtime, false, 'no generic ready flag is published');

  // The snapshot is a COPY: mutating what the reader received cannot change the runtime.
  read.res.body.runtime.admittedPeerIds.push('junk');
  read.res.body.runtime.roots.push('junk');
  const second = await papi.popCall('GET', '/api/population/status', { authenticated: true, isLoopback: true, scopes: new Set(['read']), source: 'local' });
  assert.deepEqual(second.res.body.runtime.admittedPeerIds, ['pop-box-a']);
  assert.equal(second.res.body.runtime.roots.includes('junk'), false);

  const text = JSON.stringify(second.res.body);
  assert.equal(text.includes('http://'), false, 'no URL is published');
  assert.equal(text.includes(POP_RUNTIME_POOL), false, 'no pool identity is published');
  assert.equal(text.includes('authorityId'), false);
  S.populationApi._resetForTests();
});

S.test('the interest row is read + peerControl — the flag adds peer reach and never an owner role write', () => {
  const { getHttpAuthRule } = require('../../../lib/auth-rules');
  const interest = getHttpAuthRule('POST', '/api/population/interest');
  assert.ok(interest, 'the peer interest row exists');
  // `read`, not `sync`: the peer-control FLAG is what puts this route in the paired machine's reach
  // (a sync-scoped row would already be reachable by the peer's baseline scope, so the flag would add
  // nothing), and the handler performs no replication. It needs no step-up. It renews the
  // admission lease later fan-out reads, so it is `mutation: true` for the browser-origin gate only;
  // `rateKind: 'default'` keeps its rate bucket unchanged.
  assert.equal(interest.scope, 'read');
  assert.equal(interest.peerControl, true);
  assert.equal(interest.mutation, true);
  assert.equal(interest.rateKind, 'default');
  assert.equal(interest.stepUp, 'never');
  assert.notEqual(interest.loopbackOnly, true);

  // The status read is an ordinary authorized read and carries NO peer flag of its own.
  const status = getHttpAuthRule('GET', '/api/population/status');
  assert.ok(status, 'the status row exists');
  assert.equal(status.scope, 'read');
  assert.equal(status.stepUp, 'never');
  assert.notEqual(status.peerControl, true, 'status is not a peer-control row');

  // The flag never reaches an owner role write: hub-role mutations stay admin + loopbackOnly.
  for (const [method, path] of [['PUT', '/api/hub-role'], ['PUT', '/api/population-assignment'], ['POST', '/api/hub-role/preflight']]) {
    const row = getHttpAuthRule(method, path);
    assert.ok(row, `${method} ${path} has a row`);
    assert.notEqual(row.peerControl, true, `${method} ${path} is never reachable through the peer flag`);
    assert.equal(row.loopbackOnly, true, `${method} ${path} stays loopback-only`);
    assert.equal(row.scope, 'admin');
  }
});

// ── PAIRING ALONE pins the peer `memberKey` in BOTH
// DIRECTIONS, so a signed pool call is PROVEN with NO probe having run. ──────────────────────────────
//
// On main only the PROBE agent wrote a row's `peer` block, so a just-paired box's signed calls were
// refused (`proven:false` -> reach_link_peer_required). The pairing exchange now carries the key both
// ways: the JOINER stores the PAIRER's own `peer` block from the join request's `members` set
// (lib/api/machine-directory-pairing.js `_selfMember` -> lib/pool-adopt.js -> db.replaceRosterMachines),
// and — the REVERSE direction this round adds — the PAIRER stores the JOINER's `peer` block from the
// join reply (lib/api/machine-pairing.js `handleJoin` -> lib/api/machine-directory-pairing.js
// `handleMachinesPair`'s `upsertMachineRow`). Both rows then hold a key, and either side can PROVE the
// other over real HTTP (lib/peer-identity.js `_rosterKeyFor`) with no manifest probe.
//
// The two boxes are booted HERE (fresh data dirs, the 10-minute poll cadence of S.KIND_OPTOUT), so no
// registry sweep can write a key before the rows are read — the assertions observe the PAIRING's own
// write. The signed call is `POST /api/reach/links`, the pool-peer route whose handler refuses an
// unproven caller (`reach_link_peer_required`, lib/api/reach.js:638-646); the control presents a keyid
// no row names, which is exactly "a caller whose key the receiver cannot find".

/** One booted box's machine-registry row's stored `peer` block, read the way the fixture's
 *  `withPairingDb` does (read-only; the child has committed the write before its 201 landed). */
function _c1PeerRow(dataDir, instanceId) {
  const db = new Database(path.join(dataDir, 'core.db'), { readonly: true });
  try {
    const row = db.prepare('SELECT peer_json FROM machines WHERE instance_id = ?').get(instanceId);
    return row ? JSON.parse(row.peer_json || '{}') : null;
  } finally {
    db.close();
  }
}

/** A booted box's OWN advertised member key (`/api/instance/manifest` -> `peer.memberKey`). */
async function _c1ManifestKey(server) {
  const res = await papi.api(server, 'GET', '/api/instance/manifest');
  assert.equal(res.status, 200, `GET /api/instance/manifest: ${res.status} ${res.text.slice(0, 200)}`);
  const key = String((res.json && res.json.peer && res.json.peer.memberKey) || '');
  assert.ok(key, `the manifest advertises peer.memberKey: ${res.text.slice(0, 300)}`);
  return key;
}

/** ONE request with a VERBATIM body + explicit headers — the signer covers the exact bytes, so the
 *  body must not be re-serialized on the way out (`papi.api` JSON-stringifies, this does not). */
function _c1Request(target, pathname, rawBody, headers) {
  const payload = rawBody === undefined || rawBody === null ? null : Buffer.from(String(rawBody));
  const all = { ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}), ...headers };
  return new Promise((resolve, reject) => {
    const req = http.request(`${target.url}${pathname}`, { method: 'POST', agent: false, headers: all }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; } // expected: never assume a refusal body parses
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    req.end(payload === null ? undefined : payload);
  });
}

/**
 * A SIGNED `POST /api/reach/links`: the caller proves itself with its OWN key (`keyid` = its instance
 * id, exactly lib/hub-bridge-peer.js `_call(..., {method:'POST', path, body, keyid: selfId})` does),
 * presenting the shared pool bearer + `X-CTM-Sync-Peer`. An unpinned `keyid` proves nothing, so the
 * recipient's handler answers 403 `reach_link_peer_required`.
 */
function _c1SignedLinkCall(target, dataDir, token, { keyid }) {
  const body = JSON.stringify({ grantorInstanceId: keyid, grantorName: 'pairer box', grantToken: 'test-grant' });
  return _c1Request(target, '/api/reach/links', body, {
    Authorization: `Bearer ${token}`,
    'X-CTM-Sync-Peer': keyid,
    ...signRequest({ method: 'POST', path: '/api/reach/links', body, keyid }, { dataDir }),
  });
}

S.test('pairing pins each side\'s peer.memberKey — a signed pool call is PROVEN with NO probe (and an unpinned key is 403)', async () => {
  const root = path.join(S.tmpRoot, 'pairing-key-pin');
  const pairerDir = path.join(root, 'pairer');
  const boxDir = path.join(root, 'box');
  fs.mkdirSync(path.join(pairerDir, 'home'), { recursive: true });
  fs.mkdirSync(path.join(boxDir, 'home'), { recursive: true });
  // No env peer credential — the pool secret the pairing mints is the only one. The interface
  // stub is the fixture's own (hermeticity: no box enumerates this host's real private IPv4s), and
  // S.KIND_OPTOUT's 10-minute poll cadence keeps a registry sweep out of this case entirely.
  const envFor = (tag, home) => (port, url) => ({
    CTM_SYNC_PEER_TOKEN: '',
    CTM_SYNC_PEER_TOKENS: '',
    CTM_INSTANCE_ID: '',
    CTM_INSTANCE_TAG: tag,
    CTM_CANONICAL_PUBLIC_ORIGIN: url,
    HOME: home,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require ${S.loopbackOnlyPreloadPath}`.trim(),
    ...S.KIND_OPTOUT,
  });

  let pairer = null;
  let box = null;
  try {
    pairer = await S.startServer({ dataDir: pairerDir, readyTimeoutMs: S.HANG_GUARD_MS, env: envFor('pairer', path.join(pairerDir, 'home')) });
    box = await S.startServer({ dataDir: boxDir, readyTimeoutMs: S.HANG_GUARD_MS, env: envFor('box', path.join(boxDir, 'home')) });
    const pairerId = await papi.readInstanceId(pairer);
    const boxId = await papi.readInstanceId(box);
    assert.notEqual(pairerId, boxId, 'two distinct instances');

    // Premise: nothing has paired these boxes and no probe has run, so the pairer holds no pool yet.
    assert.equal(fs.existsSync(path.join(pairerDir, 'machine-pool.json')), false, 'the pairer holds no pool before pairing');

    // The box shows a code; the pairer redeems it.
    const offer = await papi.api(box, 'POST', '/api/machine-pairing/offers', {});
    assert.equal(offer.status, 201, `the box shows a code: ${offer.status} ${offer.text.slice(0, 300)}`);
    const paired = await papi.pairFrom(pairer, { code: offer.json.code, url: box.url });
    assert.equal(paired.status, 201, `the pairer redeems it: ${paired.status} ${paired.text.slice(0, 400)}`);
    assert.equal(paired.json.machine.instanceId, boxId, 'the pairer pinned the box by its probed identity');

    // FORWARD: the JOINER's row for the PAIRER holds the pairer's key.
    // REVERSE: the PAIRER's row for the JOINER holds the box's key.
    const boxRowForPairer = _c1PeerRow(boxDir, pairerId);
    const pairerRowForBox = _c1PeerRow(pairerDir, boxId);
    assert.ok(boxRowForPairer && boxRowForPairer.memberKey, `the box stored the pairer's memberKey: ${JSON.stringify(boxRowForPairer)}`);
    assert.ok(pairerRowForBox && pairerRowForBox.memberKey, `the pairer stored the box's memberKey: ${JSON.stringify(pairerRowForBox)}`);
    // …and each key is that box's OWN advertised key, not a placeholder or the other side's.
    const boxKey = await _c1ManifestKey(box);
    const pairerKey = await _c1ManifestKey(pairer);
    assert.equal(pairerRowForBox.memberKey, boxKey, "the pairer's row carries the box's own manifest key");
    assert.equal(boxRowForPairer.memberKey, pairerKey, "the box's row carries the pairer's own manifest key");

    // NO PROBE: the pool token the box adopted is the only credential left to present.
    const token = String(JSON.parse(fs.readFileSync(path.join(boxDir, 'machine-pool.json'), 'utf8')).token || '');
    assert.ok(token, 'the box adopted the shared pool secret');

    // A signed call from the BOX to the PAIRER — proven ONLY by the pairing-written key (the reverse
    // direction this case adds). 2xx and a filed link are the assertion.
    const proven = await _c1SignedLinkCall(pairer, boxDir, token, { keyid: boxId });
    assert.equal(proven.status, 200, `the box's signed call is proven: ${proven.status} ${proven.text.slice(0, 300)}`);
    assert.equal(proven.json.ok, true);
    assert.ok(proven.json.linkId, 'a proven caller files its link');

    // …and the REVERSE signed call (the pairer to the box) proves the round-1 direction over the wire.
    const reverse = await _c1SignedLinkCall(box, pairerDir, token, { keyid: pairerId });
    assert.equal(reverse.status, 200, `the pairer's signed call is proven: ${reverse.status} ${reverse.text.slice(0, 300)}`);
    assert.equal(reverse.json.ok, true);

    // CONTROL: a caller whose keyid names no registry row proves nothing — 403 by name, and no link.
    const stranger = await _c1SignedLinkCall(pairer, boxDir, token, { keyid: 'stranger-instance-1' });
    assert.equal(stranger.status, 403, `an unpinned key is refused: ${stranger.status} ${stranger.text.slice(0, 300)}`);
    assert.equal(stranger.json.error, 'reach_link_peer_required');
  } finally {
    for (const server of [box, pairer]) {
      if (!server) continue;
      try { await server.stop(); } catch { /* expected: already stopped */ }
    }
  }
});

// ── the ROTATE-PUSH vs SWEEP-PULL race, forced deterministically.
//
// `handleMachineRemove` (lib/api/machine-directory-pairing.js) builds `rotated`/`unreachable` by pushing
// each remaining member the NEW secret with the PRE-rotation credential it captured BEFORE
// `pool.rotate()` (`oldHeaders`). A member whose ambient registry sweep has ALREADY pulled that rotation
// (lib/machine-registry-rotation.js `pullRotationIfBehind` → `GET /api/pool/rotation`) holds the NEW
// secret as CURRENT and therefore refuses the push with `403 pool_secret_stale` (lib/api/machine-pool.js
// `_refuseStaleSecret`) — even though it is fully converged. The window is the gap between A's
// `pool.rotate()` and A's push being HANDLED, so it only opens under load (the export-layout red).
//
// The cases below force that interleaving through REAL seams and NO sleeps: A's outbound dials run
// through an injected `fetchImpl` (this module's own seam), and the instant A's rotate push arrives the
// double runs the REAL `pullRotationIfBehind` for B — exactly B's sweep — so B genuinely adopts A's new
// secret BEFORE the receiver answers. The receiver's decision is the pool's own `isCurrent` predicate,
// the very one `_refuseStaleSecret` reads.
S.test('a member that already pulled the rotation out-of-band is not reported unreachable — the push re-dials it with the current secret', async () => {
  const A_ID = 'rotate-A';
  const B_ID = 'rotate-B';
  const C_ID = 'rotate-C';
  const A_URL = 'http://rotate-a.invalid:1';
  const B_URL = 'http://rotate-b.invalid:1';
  const dir = path.join(S.tmpRoot, 'rotate-push-race');
  fs.mkdirSync(dir, { recursive: true });

  // Each pool is the REAL store, its file deps pointed at this case's own dir so A and B never share a
  // file. The `.invalid` TLD is DATA — the injected `fetchImpl` is the only
  // transport here, so no socket is ever opened to it.
  const mkStore = (name) => {
    const home = path.join(dir, name);
    fs.mkdirSync(home, { recursive: true });
    return S.createMachinePool({
      readFile: (file) => fs.promises.readFile(path.join(home, path.basename(file)), 'utf8'),
      writeFileAtomic: (file, data) => fs.promises.writeFile(path.join(home, path.basename(file)), data, { mode: 0o600 }),
    });
  };
  const rotation = createRotationAccess({
    // `pullRotationIfBehind` reads the answer through this ONE dial helper; the fixture supplies it.
    getJsonBox: async (url, pathname, { fetchImpl, peerHeaders } = {}) => {
      const res = await fetchImpl(`${url}${pathname}`, { method: 'GET', headers: peerHeaders || {} });
      return { ok: res.ok, status: res.status, body: await res.json() };
    },
  });

  // A's `handleMachineRemove`, over a fresh (A, B) pair per call, against one receiver posture.
  const runRemove = async (receiver) => {
    const poolA = mkStore(`a-${receiver}`);
    const poolB = mkStore(`b-${receiver}`);
    const token0 = await poolA.ensurePool();
    await poolA.setMembers([A_ID, B_ID, C_ID]);
    // B starts holding the SAME pre-rotation secret, exactly as a member of the pool does.
    await poolB.adopt({ token: token0, members: [A_ID, C_ID] });

    const dials = [];
    const configuration = { configured: true, revision: 1, updatedAt: 1, assignment: { poolId: poolA.poolId(), authorityId: 'fixture', revision: 1, coordinatorIds: [A_ID] } };
    const deps = {
      ready: async () => {},
      instanceId: () => A_ID,
      now: Date.now,
      // Never let the fixture host read as a private-LAN `http` dial (which is refused pre-socket).
      isLanHost: () => false,
      configuration: () => configuration,
      directory: {
        configure() {},
        currentConfiguration: () => configuration,
        roleFor: () => 'primary',
        pokeMembers: async () => {},
        pinnedRootBase: () => A_URL,
      },
      pool: poolA,
      rosterMembers: () => [{ instanceId: B_ID, url: B_URL, urls: [B_URL] }],
      reachLinked: () => false,
      // Read at capture time (BEFORE pool.rotate()), so this is the OLD credential A pushes with.
      peerHeadersFor: () => ({ authorization: `Bearer ${poolA.token()}` }),
      db: { listMachineRows: () => [{ instanceId: B_ID, url: B_URL, urls: [B_URL] }], deleteMachineRow: async () => 1 },
      registry: { noteRegistryChanged() {} },
      sendJsonResponse: (res, status, payload) => { res.status = status; res.body = payload; },
      fetchImpl: async (url, init) => {
        const pathname = `/api/${String(url).split('/api/')[1]}`;
        dials.push(`${init.method} ${pathname}`);
        if (pathname === '/api/pool/roster') return { ok: true, status: 200, json: async () => ({ ok: true, applied: true }) };
        if (pathname !== '/api/pool/rotate') return { ok: false, status: 404, json: async () => ({}) };
        if (receiver === 'converged') {
          // B's sweep pulls A's rotation FIRST, through the REAL catch-up path — B now holds the NEW secret.
          await rotation.pullRotationIfBehind(A_URL, {
            pool: poolB,
            fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ token: poolA.token(), generation: poolA.secretGeneration() }) }),
            generation: poolA.secretGeneration(),
          });
        }
        if (receiver === 'down') return { ok: false, status: 0, json: async () => ({}) };
        if (receiver === 'peer_only') return { ok: false, status: 403, json: async () => ({ ok: false, error: 'peer_only' }) };
        // The real receiver decision: admits only the CURRENT secret on a mutation route.
        const bearer = (/^Bearer\s+(\S+)$/i.exec(String(init.headers.authorization || '').trim()) || [])[1] || '';
        const current = !!bearer && poolB.isCurrent(bearer);
        return { ok: current, status: current ? 200 : 403, json: async () => (current ? { ok: true } : { ok: false, error: 'pool_secret_stale' }) };
      },
    };
    S.dirPairingApi._resetForTests();
    S.dirPairingApi.configure(deps);
    const res = {};
    await S.dirPairingApi.handleMachineRemove({}, res, null, { '1': C_ID });
    return { res, dials, poolA, poolB, token0 };
  };

  try {
    // (1) THE FORCED INTERLEAVING. B pulled A's rotation out-of-band; the push presents the old
    //     credential. The fix re-dials ONCE with the new secret, so B is `rotated`, not `unreachable`.
    const converged = await runRemove('converged');
    assert.equal(converged.res.status, 200, JSON.stringify(converged.res.body));
    // The `credentials_forget` field was added to this response (lib/api/machine-directory-pairing.js
    // `handleMachineRemove`). This fixture's `db.listMachineRows()` names only B, so the leaving member C has no
    // row to dial a forget to and the field stays its 'unreachable' default — the union must carry it.
    assert.deepEqual(converged.res.body, {
      ok: true, removed: 1, rotated: [B_ID], unreachable: [], rosterPending: [], credentials_forget: 'unreachable', state: 'ok',
    }, 'a member that already converged must be reported rotated, never unreachable');
    assert.equal(converged.poolA.token(), converged.poolB.token(), 'A and B really converged on the new secret');
    assert.notEqual(converged.poolA.token(), converged.token0, 'the secret really rotated');
    assert.deepEqual(converged.dials, ['POST /api/pool/roster', 'POST /api/pool/rotate', 'POST /api/pool/rotate'],
      'exactly one delta push and exactly one re-dial after the 403 — no fan-out');

    // (2) A genuinely DOWN member answers no status at all: no re-dial is fabricated, it stays unreachable.
    const down = await runRemove('down');
    assert.deepEqual(down.res.body.rotated, [], 'nothing answered, so nothing is claimed rotated');
    assert.deepEqual(down.res.body.unreachable, [B_ID], 'a transport fault is unreachable');
    assert.equal(down.res.body.state, 'partial');
    assert.deepEqual(down.dials, ['POST /api/pool/roster', 'POST /api/pool/rotate'],
      'a zero-status dial is not re-dialled — the re-dial is scoped to 403 pool_secret_stale');

    // (3) A 403 that is NOT `pool_secret_stale` (here a non-peer refusal) is not mistaken for convergence.
    const refused = await runRemove('peer_only');
    assert.deepEqual(refused.res.body.unreachable, [B_ID], 'a non-stale 403 stays unreachable');
    assert.deepEqual(refused.dials, ['POST /api/pool/roster', 'POST /api/pool/rotate'], 'and is not re-dialled');
  } finally {
    S.dirPairingApi._resetForTests();
  }

  // (4) RECEIVER UNCHANGED: a just-removed member C holding only the OLD (grace) secret is still
  //     refused `403 pool_secret_stale` on BOTH mutation routes — the fix only ever presents the NEW
  //     secret, so it accepts no previous secret on the wire.
  const poolR = mkStore('receiver');
  await poolR.ensurePool();
  const graceToken = poolR.token();
  await poolR.rotate(); // graceToken becomes the previous secret, inside its window
  S.machinePoolApi.configure({
    pool: poolR,
    sendJsonResponse: (res, status, payload) => { res.status = status; res.body = payload; },
  });
  const peerReq = (bearer) => ({
    headers: { authorization: `Bearer ${bearer}` },
    ctmAuth: { authenticated: true, isLoopback: true, scopes: new Set(['sync', 'peer-control']), source: 'machine-pool', peerInstanceId: C_ID },
  });
  try {
    const rotated = {};
    await S.machinePoolApi.handleRotate(peerReq(graceToken), rotated);
    assert.equal(rotated.status, 403, `rotate on the removed member's old secret: ${rotated.status}`);
    assert.equal(rotated.body.error, 'pool_secret_stale');
    const pushed = {};
    await S.machinePoolApi.handleRosterPost(peerReq(graceToken), pushed);
    assert.equal(pushed.status, 403, `roster push on the removed member's old secret: ${pushed.status}`);
    assert.equal(pushed.body.error, 'pool_secret_stale');
  } finally {
    // Restore the module to its unconfigured state for the rest of the run (no later case reads it).
    S.machinePoolApi.configure({ pool: null, sendJsonResponse: undefined });
  }
});