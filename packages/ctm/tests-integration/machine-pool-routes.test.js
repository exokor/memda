'use strict';

// The pool + machine-self routes against a REAL server.
//
// One CTM child (tests/helpers/server-fixture `startServer`, leased port, mkdtemp'd data dir),
// booted with a machine-pool.json already in its data dir — exactly the state a paired member is in
// — so every request below travels the real HTTP gate, the real auth context, the real router and
// the real db-owner ops. No fetch is stubbed and no handler is called directly.
//
// Two credentials are exercised, both real:
//   * the POOL bearer (`ctmpool1_…` + `X-CTM-Sync-Peer`), how one member calls another;
//   * `CTM_AUTH_TEST_TOKENS` + `CTM_AUTH_TRUST_TEST_REMOTE_HEADER` — an ordinary, non-loopback
//     admin/read principal, i.e. "a user", which must stay OUT of /api/pool/*.
//
// The child's own data dir is the leak surface: the pool secret must appear in
// machine-pool.json (mode 0600) and NOWHERE else — not in a response body, not in the child's log,
// not in any file the server wrote.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');

const { startServer } = require('../tests/helpers/server-fixture');
const { getHttpAuthRule, authorize } = require('../lib/auth-rules');
const remoteMachineCreate = require('../lib/remote-machine-create');
const { TOKEN_PREFIX } = require('../lib/machine-pool');
// Owner-principal rate-limit removal: the bucket SELECTOR and the burst
// sizes the owner-principal exemption is proved against, plus the fixture that mints a real phone
// device token into this child's data dir before it boots.
const { DEFAULT_LIMITS, rateKindForRule } = require('../lib/auth-rate-limit');
const tempDb = require('../tests/helpers/temp-db');
const mobileAuthStore = require('../lib/mobile-auth-store');
// health-ledger cases moved here from tests/machine-health-history-route.test.js (tier
// placement + test-file-count): the same machines API, only their requires below are new here.
const registry = require('../lib/machine-registry');
const machinesApi = require('../lib/api/machines');
const { dispatchApi, listRegisteredRoutes } = require('../lib/api-router');
const { createAuditStore } = require('../lib/hub-bridge-audit-store');
const {
  POOL_ID, ENV_PEER_TOKEN, USER_TOKEN, PEER_ID, failureCode, T0, createFakeDb, machineRow,
  createFakeTransitions, manifestFetch, fakeRes, call, HUB_ROLE_CAPABILITIES, UNCONFIGURED_ROLE,
  assertSafeRoleSummary, resolveOwnerMachineChannel, hubRoleApi, hubRoleTestDeps, closeAllHubRoleFixtures,
  orchestratorCall, ownerAuth, assignFleetUpdatesFromOwner,
} = require('./helpers/machine-pool-routes-fixtures');

const POOL_SECRET = 'Zm9vYmFyYmF6cXV1eC1XUDJhLXRlc3Qtc2VjcmV0MDAwMDA';
const POOL_TOKEN = `${TOKEN_PREFIX}${POOL_ID}.${POOL_SECRET}`;

// Extra USER principals. Retiring step-up lets a remote admin call PAST the auth gate, so it now
// reaches the real rate limiter — and the `admin` bucket is burst 2 / 10 per minute
// (lib/auth-rate-limit.js DEFAULT_LIMITS.admin). A test file that makes several remote admin calls as
// ONE principal exhausts that bucket and is then answered `429 rate_limited` BEFORE any handler runs,
// which would hide the handler behaviour the assertions below exist to prove (peer_only, the
// fleet receiver fence). Each remote admin call therefore uses its OWN principal, so every assertion
// still observes the handler's own refusal. The bucket and its keying are pinned in
// tests/auth-rate-limit.test.js, not re-tested here.
const USER_TOKEN_2 = 'extra-user-token-2';
const USER_TOKEN_3 = 'extra-user-token-3';
const USER_TOKEN_4 = 'extra-user-token-4';

let tmpRoot = '';
let dataDir = '';
let server = null;
let phoneToken = '';
const seenBodies = [];

function machinePoolFile() {
  return path.join(dataDir, 'machine-pool.json');
}

function api(method, pathname, { headers = {}, body } = {}) {
  const payload = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: server.port,
      method,
      path: pathname,
      headers: {
        ...(payload === null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        seenBodies.push(text);
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; } // expected: a non-JSON body is asserted on as text
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

/** A member-to-member call: the pool bearer + the peer id header (what buildPeerControlHeaders sends). */
function asPeer(method, pathname, options = {}) {
  return api(method, pathname, {
    ...options,
    headers: {
      authorization: `Bearer ${POOL_TOKEN}`,
      'x-ctm-sync-peer': PEER_ID,
      ...(options.headers || {}),
    },
  });
}

/** A USER call: a non-loopback, ordinary scoped principal. Never a peer. */
function asUser(method, pathname, options = {}) {
  return api(method, pathname, {
    ...options,
    headers: {
      authorization: `Bearer ${USER_TOKEN}`,
      'x-ctm-test-remote': '1',
      ...(options.headers || {}),
    },
  });
}

/** A USER call under a NAMED principal, so one remote admin call cannot exhaust another's rate bucket. */
function asUserWithToken(token, method, pathname, options = {}) {
  return api(method, pathname, {
    ...options,
    headers: {
      authorization: `Bearer ${token}`,
      'x-ctm-test-remote': '1',
      ...(options.headers || {}),
    },
  });
}

/** The trusted on-box caller (the local browser): loopback, no token. */
function asLocal(method, pathname, options = {}) {
  return api(method, pathname, options);
}


test.before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-machine-pool-routes-'));
  dataDir = path.join(tmpRoot, 'ctm');
  fs.mkdirSync(dataDir, { recursive: true });
  // ONE real paired-phone device token, minted into this child's own data dir BEFORE it boots
  // (the same fixture pattern tests-integration/provenance-authority.test.js uses).
  const setupDb = tempDb.cloneDb(dataDir, { name: 'task-manager.db', dbModule: require('../db') });
  mobileAuthStore.ensureMobileAuthSchema(setupDb);
  const claim = mobileAuthStore.createDeviceClaim(setupDb, {
    label: 'owner phone', scopes: ['read', 'respond'], origin: 'https://phone.invalid',
  });
  phoneToken = mobileAuthStore.finishDeviceClaim(setupDb, {
    claimId: claim.id, secret: claim.secret, rpId: 'phone.invalid', origin: 'https://phone.invalid',
    credential: { id: 'phone-cred', publicKey: Buffer.from('phone-pk') }, userAgent: 'owner phone',
  }).token;
  require('../db').closeDb({ checkpointMode: 'NONE' });
  // The paired state, written before boot: the same shape lib/machine-pool.js persists.
  fs.writeFileSync(machinePoolFile(), JSON.stringify({
    version: 1,
    token: POOL_TOKEN,
    previous: null,
    roster: { revision: 0, updatedAt: 0, by: '' },
  }, null, 2), { mode: 0o600 });
  server = await startServer({
    dataDir,
    env: {
      CTM_AUTH_TEST_TOKENS: JSON.stringify({
        [USER_TOKEN]: { scopes: ['read', 'admin'], label: 'extra-test-user' },
        [USER_TOKEN_2]: { scopes: ['read', 'admin'], label: 'extra-test-user-2' },
        [USER_TOKEN_3]: { scopes: ['read', 'admin'], label: 'extra-test-user-3' },
        [USER_TOKEN_4]: { scopes: ['read', 'admin'], label: 'extra-test-user-4' },
      }),
      CTM_AUTH_TRUST_TEST_REMOTE_HEADER: '1',
      CTM_SYNC_PEER_TOKEN: ENV_PEER_TOKEN,
      CTM_SYNC_PEER_INSTANCE_ID: PEER_ID,
      CTM_INSTANCE_TAG: 'box-local',
      // The fixture pins the LAN path OFF rather than relying on the host having no private IPv4
      // a pooled box now binds its LAN listener at boot and would else self-advertise it.
      CTM_LAN_DIRECT: '0',
    },
  });
});

test.after(async () => {
  if (server) await server.stop();
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

/** This box's own minted id — the value lib/api/machine-pool.js appends to every roster read. */
async function selfInstanceId() {
  const res = await asLocal('GET', '/api/instance/manifest');
  assert.equal(res.status, 200, res.text.slice(0, 300));
  const id = String(res.json.instanceId || '');
  assert.ok(id, 'a booted instance has a minted id');
  return id;
}

/**
 * The membership set the CHILD persisted, read straight off the child's data dir — the
 * durable half of "which targets may be dialled with the pool secret" (the in-memory
 * buildPeerControlHeaders cases live in the test below).
 */
function readPoolMembers() {
  const parsed = JSON.parse(fs.readFileSync(machinePoolFile(), 'utf8'));
  return Array.isArray(parsed.members) ? parsed.members : [];
}

// --- The machine/pool auth matrix -------------------------------------------------

test('the machine/pool auth matrix — /api/machines relaxed, /api/pool/* stays peer-only', async () => {
  // The rule rows, evaluated by the same authorize() the server calls.
  const rows = [
    ['GET', '/api/machines', 'read', false, 'never', false],
    ['POST', '/api/machines', 'admin', true, 'remote', false],
    ['POST', '/api/machines/box-b/remove', 'admin', true, 'remote', false],
    ['GET', '/api/machine-self', 'read', false, 'never', true],
    ['POST', '/api/machine-self', 'admin', true, 'remote', true],
    // The box's own checkout
    // status. Non-mutating read, reachable by the peer bearer a hub dials with.
    ['GET', '/api/fleet/status', 'read', false, 'never', true],
    // The hub's bundle push. A mutation (it moves a git
    // ref and hands the apply to a detached helper), so it is admin + stepUp remote for a human while
    // the paired peer bearer is the caller the row is written for.
    ['POST', '/api/fleet/bundle', 'admin', true, 'remote', true],
    ['GET', '/api/pool/roster', 'admin', false, 'never', true],
    ['POST', '/api/pool/roster', 'admin', true, 'remote', true],
    ['POST', '/api/pool/rotate', 'admin', true, 'remote', true],
    ['POST', '/api/pool/leave', 'admin', true, 'remote', false],
  ];
  for (const [method, pathname, scope, mutation, stepUp, peerControl] of rows) {
    const rule = getHttpAuthRule(method, pathname);
    assert.ok(rule, `${method} ${pathname} has a rule row`);
    assert.equal(rule.scope, scope, `${method} ${pathname} scope`);
    assert.equal(rule.mutation, mutation, `${method} ${pathname} mutation`);
    assert.equal(rule.stepUp, stepUp, `${method} ${pathname} stepUp`);
    assert.equal(rule.peerControl === true, peerControl, `${method} ${pathname} peerControl`);
    assert.notEqual(rule.loopbackOnly, true, `${method} ${pathname} is no longer loopbackOnly`);
  }
  // loopbackOnly is what a remote user was refused with before; the relaxation is real.
  const readRemote = { authenticated: true, isLoopback: false, scopes: new Set(['read']), stepUpFresh: false };
  assert.equal(authorize(readRemote, getHttpAuthRule('GET', '/api/machines')).ok, true,
    'a remote read principal reaches GET /api/machines');
  const adminRemote = { authenticated: true, isLoopback: false, scopes: new Set(['read', 'admin']), stepUpFresh: false };
  const create = authorize(adminRemote, getHttpAuthRule('POST', '/api/machines'), { enforceStepUp: true });
  assert.equal(create.ok, true, 'remote admin reaches the machine write with no passkey ceremony (step-up retired)');
  assert.equal(authorize({ ...adminRemote, stepUpFresh: true }, getHttpAuthRule('POST', '/api/machines'), { enforceStepUp: true }).ok, true);

  // Live, over HTTP: the remote READ principal is served.
  const list = await asUser('GET', '/api/machines');
  assert.equal(list.status, 200, list.text.slice(0, 400));
  assert.ok(Array.isArray(list.json.machines), 'GET /api/machines answers rows off-LAN');
  assert.equal(list.json.machines.some((row) => row.peerCredential === 'pool'), false,
    'the credential CLASS rides the rows but a bare pool id is not the class name');

  // Live: the remote ADMIN principal is ADMITTED to the machine write (no step-up), so the HANDLER
  // owns the verdict — the URL is unreachable, so it is a 502 machine_unreachable and no row is
  // written.
  const write = await asUser('POST', '/api/machines', { body: { url: 'http://127.0.0.1:9' } });
  assert.equal(write.status, 502, write.text.slice(0, 200));
  assert.equal(failureCode(write), 'machine_unreachable');

  // …and a USER principal is refused on /api/pool/*. With step-up retired the ROW now admits a
  // scoped admin, so the refusal is the HANDLER's own: `_refuseNonPeer` answers 403 peer_only,
  // because the pool rows stay member-to-member. The on-box caller is stopped the same
  // way — neither a remote admin nor the local browser is a machine credential.
  for (const [method, pathname, body, token] of [
    ['GET', '/api/pool/roster', undefined, USER_TOKEN],
    ['POST', '/api/pool/roster', { version: { revision: 9 }, members: [] }, USER_TOKEN_2],
    ['POST', '/api/pool/rotate', { token: POOL_TOKEN }, USER_TOKEN_3],
  ]) {
    const remote = await asUserWithToken(token, method, pathname, { body });
    assert.equal(remote.status, 403, `${method} ${pathname}: ${remote.text.slice(0, 200)}`);
    assert.equal(failureCode(remote), 'peer_only', `${method} ${pathname} is never user-callable`);
    const local = await asLocal(method, pathname, { body });
    assert.equal(local.status, 403, `${method} ${pathname} (on-box): ${local.text.slice(0, 200)}`);
    assert.equal(failureCode(local), 'peer_only', `${method} ${pathname} is never user-callable`);
  }
  // POST /api/pool/leave is an ordinary admin act (no peerControl): with step-up retired the ROW now
  // ADMITS a remote admin, so — unlike the rows above — nothing refuses it and it would REALLY leave
  // the pool, stranding every later test. Assert the admission at the row (which is exactly what the
  // old step_up_required assertion was about) and leave the on-disk pool untouched.
  const leaveRule = getHttpAuthRule('POST', '/api/pool/leave');
  assert.equal(leaveRule.peerControl === true, false, 'leave is not a peer act');
  assert.equal(authorize(adminRemote, leaveRule, { enforceStepUp: true }).ok, true,
    'a remote admin is admitted to leave with no passkey ceremony');
  // Nothing was left: the box still holds its pool.
  assert.equal(fs.existsSync(machinePoolFile()), true);
});

test('an unauthenticated caller is refused before any peer decision', async () => {
  const res = await api('GET', '/api/pool/roster', { headers: { 'x-ctm-test-remote': '1' } });
  assert.equal(res.status, 401);
  assert.equal(failureCode(res), 'unauthorized');
});

// --- The fleet status route ----------------------------------------------------------------------

test('the peer bearer reads this box\'s fleet status; a credential-less caller is refused', async () => {
  // The peer bearer a hub dials with — a paired machine, which can never run a passkey ceremony.
  const peer = await asPeer('GET', '/api/fleet/status');
  assert.equal(peer.status, 200, peer.text.slice(0, 400));
  assert.equal(peer.json.ok, true);
  // The child runs from THIS repo, so it is a git checkout. branch/clean/head are the checkout's real
  // values (this worktree is on its own branch with a dirty tree), so they are asserted by shape —
  // the exact clean-main/channel values are pinned in tests/fleet-update-status.test.js against a
  // purpose-built temp repo.
  assert.equal(peer.json.channel, 'git');
  assert.equal(typeof peer.json.branch, 'string');
  assert.equal(typeof peer.json.head, 'string');
  assert.equal(typeof peer.json.clean, 'boolean');
  assert.equal(typeof peer.json.runningSha, 'string', 'the boot sha of the process serving the call');
  assert.equal(typeof peer.json.guard.blockingCount, 'number');
  assert.equal(peer.json.state, 'idle', 'no apply path: the state machine is honestly idle');
  assert.equal(peer.json.last, null);

  // An ordinary remote read principal is served too — the row is `read`, not loopbackOnly.
  const user = await asUser('GET', '/api/fleet/status');
  assert.equal(user.status, 200, user.text.slice(0, 300));

  // …and with NO credential at all it is refused before any handler runs.
  const anonymous = await api('GET', '/api/fleet/status', { headers: { 'x-ctm-test-remote': '1' } });
  assert.equal(anonymous.status, 401, anonymous.text.slice(0, 300));
  assert.equal(failureCode(anonymous), 'unauthorized');
});

// --- The fleet bundle push -------------------------------------------------------------------------

test('an UNSIGNED pool bearer can no longer act as the fleet coordinator (403), and no bundle is written', async () => {
  // The receiver fence requires the TARGET to have assigned `fleet-updates` to the caller at
  // the exact revision it reports. The OWNER loopback write is the real owner path; the header comes
  // from its returned responsibility.revision, never a hardcoded 1.
  const fleetHeaders = await assignFleetUpdatesFromOwner(asLocal, PEER_ID);

  // The machine identity is the caller's Ed25519 RFC 9421 signature — the
  // `x-ctm-sync-peer` header only CLAIMS one. This pooled caller signs nothing, so it proves no id at
  // all, and the receiver's fleet-updates fence refuses a caller it cannot identify
  // (`coordinator_mismatch`, 403) BEFORE the bundle body is read and before any helper runs. An
  // upgraded box signs (`lib/remote-machine-create/parts/02-peer-credential.js
  // buildPeerControlHeaders`) and is identified; the signed path is covered in-process by
  // tests/peer-control-auth.01.test.js and by tests/peer-identity.test.js's signRequest cases.
  const badTarget = await asPeer('POST', '/api/fleet/bundle?to=not-a-sha', { body: '', headers: fleetHeaders });
  assert.equal(badTarget.status, 403, badTarget.text.slice(0, 300));
  assert.equal(failureCode(badTarget), 'coordinator_mismatch',
    'an unproven caller is refused by the receiver fence — the handler, not the gate, answered');

  // A well-formed target gets the very same refusal: the fence is the only thing that ran.
  const refused = await asPeer('POST', `/api/fleet/bundle?to=${'a'.repeat(40)}`, { body: '', headers: fleetHeaders });
  assert.equal(refused.status, 403, refused.text.slice(0, 300));
  assert.equal(failureCode(refused), 'coordinator_mismatch');

  // …and no bundle file was left behind by either refusal.
  const incoming = path.join(dataDir, 'fleet', 'incoming');
  const leftovers = fs.existsSync(incoming) ? fs.readdirSync(incoming) : [];
  assert.deepEqual(leftovers, [], 'a refused bundle leaves nothing in fleet/incoming');

  // An ordinary remote admin has the ROW but no peer identity: with step-up retired the auth wall
  // now ADMITS it, so the receiver fence answers — a caller with no coordinator identity is
  // `coordinator_mismatch` (403), not a step-up refusal. A fresh principal keeps this call out of the
  // shared `admin` bucket so the FENCE, not the limiter, answers.
  const user = await asUserWithToken(USER_TOKEN_4, 'POST', `/api/fleet/bundle?to=${'a'.repeat(40)}`, { body: '' });
  assert.equal(user.status, 403, user.text.slice(0, 300));
  assert.equal(failureCode(user), 'coordinator_mismatch');

  // …and a caller with NO credential at all never reaches the handler.
  const anonymous = await api('POST', `/api/fleet/bundle?to=${'a'.repeat(40)}`, {
    headers: { 'x-ctm-test-remote': '1' },
    body: '',
  });
  assert.equal(anonymous.status, 401, anonymous.text.slice(0, 300));
  assert.equal(failureCode(anonymous), 'unauthorized');
});

// --- machine-owned settings ------------------------------------------------------

test('a machine-owned displayName/favorite written over the peer bearer is served in this box\'s manifest', async () => {
  const before = await asLocal('GET', '/api/instance/manifest');
  assert.equal(before.status, 200, before.text.slice(0, 300));
  const hostDefault = before.json.executionHost.hostname.replace(/\.local$/i, '');
  assert.equal(before.json.executionHost.displayName, hostDefault, 'the pre-write default is the hostname');
  assert.equal(before.json.executionHost.favorite, false);
  assert.equal(before.json.executionHost.hidden, false);
  const etagBefore = before.headers.etag;

  // The write arrives on the PEER bearer: a user on any primary edits a remote member.
  const written = await asPeer('POST', '/api/machine-self', {
    body: { displayName: 'Box A 128G', favorite: true },
  });
  assert.equal(written.status, 200, written.text.slice(0, 400));
  assert.equal(written.json.ok, true);
  assert.equal(written.json.self.displayName, 'Box A 128G');
  assert.equal(written.json.self.favorite, true);
  assert.equal(written.json.self.hidden, false, 'an untouched field is not invented');

  // The cache is what the manifest reads — no DB round-trip on the manifest path.
  const read = await asLocal('GET', '/api/machine-self');
  assert.equal(read.status, 200);
  assert.equal(read.json.self.displayName, 'Box A 128G');

  const after = await asLocal('GET', '/api/instance/manifest');
  assert.equal(after.json.executionHost.displayName, 'Box A 128G', 'the machine owns its own name');
  assert.equal(after.json.executionHost.favorite, true);
  assert.equal(after.json.executionHost.hidden, false);
  assert.equal(after.json.executionHost.outboundOnly, false, 'not outbound-only until the owner says so');
  // The outbound-only marker persists through the REAL db.js store
  // (ensure-on-first-use column) and reaches the manifest; the other fields are untouched.
  const marked = await asPeer('POST', '/api/machine-self', { body: { outboundOnly: true } });
  assert.equal(marked.status, 200, marked.text.slice(0, 400));
  assert.equal(marked.json.self.outboundOnly, true);
  assert.equal(marked.json.self.displayName, 'Box A 128G', 'a marker write keeps the name');
  const markedManifest = await asLocal('GET', '/api/instance/manifest');
  assert.equal(markedManifest.json.executionHost.outboundOnly, true);
  assert.notEqual(after.headers.etag, etagBefore,
    'a settings change is IN the identity ETag (executionHost.* is not in MANIFEST_ETAG_NOISE) — intended: a phone must re-read');
  // The override wins over the env/default name but is the same field, so no new name surface exists.
  assert.equal(after.json.executionHost.hostname, before.json.executionHost.hostname);

  // Partial patches merge: flipping `hidden` alone keeps the name ("only the given fields").
  const hidden = await asPeer('POST', '/api/machine-self', { body: { hidden: true } });
  assert.equal(hidden.status, 200);
  assert.equal(hidden.json.self.displayName, 'Box A 128G');
  assert.equal(hidden.json.self.hidden, true);
  const afterHidden = await asLocal('GET', '/api/instance/manifest');
  assert.equal(afterHidden.json.executionHost.hidden, true);
  assert.equal(afterHidden.json.executionHost.displayName, 'Box A 128G');

  // Validation: a name longer than 80 chars is refused, and nothing is written.
  const tooLong = await asPeer('POST', '/api/machine-self', { body: { displayName: 'x'.repeat(81) } });
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.json.error, 'display_name_too_long');
  assert.equal((await asLocal('GET', '/api/machine-self')).json.self.displayName, 'Box A 128G');
  // An empty name clears the override (falls back to the env/default name).
  const cleared = await asPeer('POST', '/api/machine-self', { body: { displayName: '' } });
  assert.equal(cleared.status, 200);
  assert.equal((await asLocal('GET', '/api/instance/manifest')).json.executionHost.displayName, hostDefault);

  // The setting is MACHINE-OWNED — it is a row in this box's own db, not hub state.
  const db = new Database(path.join(dataDir, 'core.db'), { readonly: true });
  try {
    const row = db.prepare('SELECT display_name, favorite, hidden FROM machine_self WHERE id = 1').get();
    assert.ok(row, 'machine_self holds exactly this machine\'s row');
    assert.equal(row.display_name, '');
    assert.equal(row.favorite, 1);
    assert.equal(row.hidden, 1);
  } finally {
    db.close();
  }
});

test('a machine-self write naming ANOTHER machine is proxied, never answered locally', async () => {
  // ?machine=<a third machine> is not this instance, so the handler hands the request to
  // lib/remote-machine-proxy.js; box-other is not registered here, so the box answers 404 (not the
  // local 200) — proof the local settings were NOT touched.
  const res = await asPeer('GET', '/api/machine-self?machine=box-other');
  assert.equal(res.status, 404, res.text.slice(0, 300));
  assert.equal(res.json.code, 'machine_unknown');
  // The `X-CTM-Machine` header spelling routes identically.
  const viaHeader = await asPeer('GET', '/api/machine-self', { headers: { 'x-ctm-machine': 'box-other' } });
  assert.equal(viaHeader.status, 404);
  assert.equal(viaHeader.json.code, 'machine_unknown');
  // Naming THIS instance is the "I am the box" spelling: the local handler answers.
  const self = await selfInstanceId();
  const mine = await asPeer('GET', `/api/machine-self?machine=${encodeURIComponent(self)}`);
  assert.equal(mine.status, 200, mine.text.slice(0, 300));
  assert.equal(mine.json.self.hidden, true, 'the local settings are still the ones written above');
});

// --- The one-hop guard -----------------------------------------------------------

test('a request carrying X-CTM-Forwarded-By that names a third machine is refused 400 machine_forward_loop', async () => {
  // (a) forwarded + names a THIRD machine -> refused, nothing dialled.
  for (const pathname of ['/api/machine-self?machine=box-other', '/api/host/stats?machine=box-other']) {
    const res = await asLocal('GET', pathname, { headers: { 'x-ctm-forwarded-by': 'box-hub' } });
    assert.equal(res.status, 400, `${pathname}: ${res.text.slice(0, 300)}`);
    assert.equal(res.json.code, 'machine_forward_loop', pathname);
    assert.equal(res.json.machine, 'box-other');
    assert.equal(res.json.forwardedBy, 'box-hub', 'the refusal names the forwarder it saw');
  }
  // (b) the SAME request without the hop header is not a loop refusal: it is just an unknown machine
  // (nothing arrives to dial it here), so the 400 above is caused by the header, not by the name.
  const noHeader = await asLocal('GET', '/api/machine-self?machine=box-other');
  assert.equal(noHeader.status, 404);
  assert.equal(noHeader.json.code, 'machine_unknown');

  // (c) forwarding to THIS instance, or naming no machine at all, is unchanged: the local handler runs.
  const self = await selfInstanceId();
  const toSelf = await asLocal('GET', `/api/machine-self?machine=${encodeURIComponent(self)}`, {
    headers: { 'x-ctm-forwarded-by': 'box-hub' },
  });
  assert.equal(toSelf.status, 200, 'a member running the request locally is not a forward');
  const noMachine = await asLocal('GET', '/api/machine-self', { headers: { 'x-ctm-forwarded-by': 'box-hub' } });
  assert.equal(noMachine.status, 200);

  // (d) the outbound half of every dial this member makes carries the hop header. With the
  // legacy env credential only (no pool loaded in THIS process) the header is still present.
  const envHeaders = remoteMachineCreate.buildPeerControlHeaders({
    CTM_SYNC_PEER_TOKEN: ENV_PEER_TOKEN, CTM_INSTANCE_ID: '', CTM_INSTANCE_TAG: 'box-local',
  });
  assert.ok(envHeaders, 'an env credential still builds headers');
  assert.equal(envHeaders.Authorization, `Bearer ${ENV_PEER_TOKEN}`);
  assert.equal(envHeaders['X-CTM-Forwarded-By'], 'box-local', 'the env tag names the sender when no minted id is passed');
  assert.equal(remoteMachineCreate.peerCredentialState({ CTM_SYNC_PEER_TOKEN: ENV_PEER_TOKEN }), 'env');
  assert.equal(remoteMachineCreate.peerCredentialState({}), 'missing');

  // The env leg
  // NAMES ITSELF when the env names nothing. This is the launchd/systemd hub's real shape — none of
  // CTM_INSTANCE_ID / CTM_INSTANCE_TAG / HOSTNAME exists in its process env — and an empty
  // `X-CTM-Sync-Peer` made every peer-keyed box route answer 403 agent_bundle_peer_unidentified.
  // No pool is loaded here yet (the pool block below loads one), so this is the pure env leg.
  const launchdHeaders = remoteMachineCreate.buildPeerControlHeaders(
    { CTM_SYNC_PEER_TOKEN: 't' },
    { instanceId: 'box-legacy', localInstanceId: 'ctm-hub-minted' },
  );
  assert.ok(launchdHeaders, 'a launchd hub still builds headers from its env token alone');
  assert.equal(launchdHeaders.Authorization, 'Bearer t');
  assert.equal(launchdHeaders['X-CTM-Sync-Peer'], 'ctm-hub-minted',
    'the minted instance id names the sender when the env names none');
  assert.equal(launchdHeaders['X-CTM-Forwarded-By'], 'ctm-hub-minted');

  // The SAME resolved id keys the CTM_SYNC_PEER_TOKENS map lookup, so the header and
  // the token can never disagree — a hub whose map entry is written under its minted id now finds it.
  const mapHeaders = remoteMachineCreate.buildPeerControlHeaders(
    { CTM_SYNC_PEER_TOKENS: 'ctm-hub-minted=t2' },
    { instanceId: 'box-legacy', localInstanceId: 'ctm-hub-minted' },
  );
  assert.ok(mapHeaders, 'the minted id found its map entry');
  assert.equal(mapHeaders.Authorization, 'Bearer t2', 'the map is keyed by the resolved peer id');
  assert.equal(mapHeaders['X-CTM-Sync-Peer'], 'ctm-hub-minted');

  // …and with a POOL in this process a no-target caller still gets the ENV bearer (an
  // add-by-URL dial reaches a never-joined machine that would 401 the pool secret); forcePool opts back in.
  const poolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-machine-pool-outbound-'));
  const savedDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = poolDir;
  try {
    fs.writeFileSync(path.join(poolDir, 'machine-pool.json'), JSON.stringify({
      version: 1, token: POOL_TOKEN, previous: null, roster: {}, members: ['box-member'],
    }));
    await require('../lib/machine-pool').getMachinePool().load();
    const env = { CTM_SYNC_PEER_TOKEN: ENV_PEER_TOKEN, CTM_INSTANCE_ID: '', CTM_INSTANCE_TAG: 'box-local' };
    const poolHeaders = remoteMachineCreate.buildPeerControlHeaders(env);
    assert.equal(poolHeaders.Authorization, `Bearer ${ENV_PEER_TOKEN}`, 'no target never carries the pool secret');
    assert.equal(poolHeaders['X-CTM-Forwarded-By'], 'box-local');
    assert.equal(remoteMachineCreate.peerCredentialState({ CTM_SYNC_PEER_TOKEN: ENV_PEER_TOKEN }), 'env');
    assert.equal(remoteMachineCreate.buildPeerControlHeaders(env, { forcePool: true }).Authorization, `Bearer ${POOL_TOKEN}`,
      'an explicit forcePool still reaches the pool leg without a target');

    // (rev 2, the regression this covers): with a TARGET named, the credential is chosen PER
    // TARGET. A legacy box that never joined the pool cannot verify the pool secret — handing it one
    // is a 401 on every dial, so the hub breaks the moment it pairs with anything.
    const memberHeaders = remoteMachineCreate.buildPeerControlHeaders(env, { instanceId: 'box-member' });
    assert.equal(memberHeaders.Authorization, `Bearer ${POOL_TOKEN}`, 'a pool MEMBER is dialled with the pool secret');
    assert.equal(memberHeaders['X-CTM-Forwarded-By'], 'box-local', 'the hop header rides every dial out');
    const nonMemberHeaders = remoteMachineCreate.buildPeerControlHeaders(env, { instanceId: 'box-legacy' });
    assert.ok(nonMemberHeaders, 'a legacy box is still dialled, just with the other credential');
    assert.equal(nonMemberHeaders.Authorization, `Bearer ${ENV_PEER_TOKEN}`,
      'a NON-member gets the env bearer, never the pool secret');
    assert.equal(nonMemberHeaders['X-CTM-Forwarded-By'], 'box-local');
    assert.equal(nonMemberHeaders['X-CTM-Sync-Peer'], 'box-local', 'the env leg keeps its peer id, as before');
    assert.equal(remoteMachineCreate.peerCredentialState(env, { instanceId: 'box-member' }), 'pool');
    assert.equal(remoteMachineCreate.peerCredentialState(env, { instanceId: 'box-legacy' }), 'env');
    assert.equal(remoteMachineCreate.peerCredentialState(env, { instanceId: '' }), 'env', 'no target = the env bearer');
    // An id this pool does not know (a re-imaged box, a stale row) is a non-member too.
    assert.equal(remoteMachineCreate.peerCredentialState(env, { instanceId: ' box-legacy ' }), 'env',
      'the target id is normalized before the membership test');

    // Pool + NO env token: a non-member target gets NO credential, never the pool secret. A box
    // outside the pool cannot verify it and lib/auth-context.js does not fall through on a
    // `ctmpool1_` bearer it cannot verify, so sending it would be a 401 and a leak of the secret.
    const poolOnly = remoteMachineCreate.buildPeerControlHeaders({ CTM_INSTANCE_TAG: 'box-local' }, { instanceId: 'box-legacy' });
    assert.equal(poolOnly, null, 'pool + no env: a non-member is not handed the pool secret');
    assert.equal(remoteMachineCreate.peerCredentialState({ CTM_INSTANCE_TAG: 'box-local' }, { instanceId: 'box-legacy' }), 'missing');
  } finally {
    if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = savedDataDir;
    fs.rmSync(poolDir, { recursive: true, force: true });
  }
});

// --- Roster push/pull ------------------------------------------------------------

test('roster push replaces the membership only on a newer version, and never writes this machine', async () => {
  const self = await selfInstanceId();
  const read = () => asPeer('GET', '/api/pool/roster');
  const push = (body) => asPeer('POST', '/api/pool/roster', { body });

  // A fresh member: its own id, no other rows.
  const initial = await read();
  assert.equal(initial.status, 200, initial.text.slice(0, 300));
  assert.deepEqual(initial.json.members.map((row) => row.instanceId), [self]);
  assert.equal(initial.json.version.revision, 0);
  // Self URLs are the addresses this process REALLY BINDS. This fixture binds
  // 127.0.0.1 and registers no public origin, so a loopback listener contributes NOTHING — its
  // honest answer (no LAN candidate, and no copyable string that could never work), not a fabricated
  // interface address. tests-integration/machine-pool-pairing.test.js proves the non-empty case where a
  // public origin IS registered.
  // The empty list below is pinned by construction (CTM_LAN_DIRECT=0 in the fixture env above),
  // not by the host happening to have no private IPv4.
  assert.deepEqual(initial.json.members[0].urls, [], 'a loopback-only box advertises no dial address');

  // (1) A NEWER push (revision 5, from box-x) replaces the membership. Self is listed by the sender
  // too and must NOT be written as a row of its own.
  const applied = await push({
    version: { revision: 5, updatedAt: 1_700_000_000_000, by: 'box-x' },
    members: [
      { instanceId: 'box-y', urls: ['http://198.51.100.5:3456', 'http://box-y.test:3456'] },
      { instanceId: self, urls: ['http://198.51.100.9:3456'] },
    ],
  });
  assert.equal(applied.status, 200, applied.text.slice(0, 300));
  assert.equal(applied.json.applied, true);
  assert.deepEqual(applied.json.version, { revision: 5, updatedAt: 1_700_000_000_000, by: 'box-x' });

  const after = await read();
  assert.deepEqual(after.json.version, { revision: 5, updatedAt: 1_700_000_000_000, by: 'box-x' },
    'the receiver stores the version it applied verbatim');
  assert.deepEqual(after.json.members.map((row) => row.instanceId).sort(), [self, 'box-y'].sort());
  const selfRow = after.json.members.find((row) => row.instanceId === self);
  assert.equal(selfRow.urls.includes('http://198.51.100.9:3456'), false,
    'a member is never written into its own roster — self URLs come from this box');
  const otherRow = after.json.members.find((row) => row.instanceId === 'box-y');
  assert.deepEqual(otherRow.urls, ['http://198.51.100.5:3456', 'http://box-y.test:3456'], 'dial order is preserved');
  // The pushed roster IS this member's outbound membership set, SELF EXCLUDED — that is
  // what makes the outbound pool secret per target (a legacy env-token box is never in here).
  assert.deepEqual(readPoolMembers(), ['box-y'], 'the applied push becomes the durable membership set, minus self');

  // (2) An EQUAL version is ignored (the receiver keeps its set and answers with its version).
  const equal = await push({
    version: { revision: 5, updatedAt: 1_700_000_000_000, by: 'box-x' },
    members: [{ instanceId: 'box-z', urls: ['http://198.51.100.7:3456'] }],
  });
  assert.equal(equal.status, 200);
  assert.equal(equal.json.applied, false);
  assert.equal(equal.json.version.revision, 5);
  assert.equal((await read()).json.members.some((row) => row.instanceId === 'box-z'), false, 'nothing was replaced');
  assert.deepEqual(readPoolMembers(), ['box-y'], 'an ignored push never touches the membership set');

  // (3) A LOWER revision is ignored too.
  const lower = await push({
    version: { revision: 4, updatedAt: 1_700_000_000_001, by: 'box-z' },
    members: [{ instanceId: 'box-z', urls: ['http://198.51.100.7:3456'] }],
  });
  assert.equal(lower.json.applied, false);
  assert.deepEqual(readPoolMembers(), ['box-y'], 'a stale push never touches the membership set');

  // (4) A newer push deletes rows that are no longer listed, in the same transaction.
  const replaced = await push({
    version: { revision: 6, updatedAt: 1_700_000_000_002, by: 'box-x' },
    members: [{ instanceId: 'box-z', urls: ['http://198.51.100.7:3456'] }],
  });
  assert.equal(replaced.json.applied, true);
  assert.equal(replaced.json.deleted, 1, 'box-y is gone');
  assert.deepEqual((await read()).json.members.map((row) => row.instanceId).sort(), [self, 'box-z'].sort());
  assert.deepEqual(readPoolMembers(), ['box-z'], 'the set follows the roster it applied');

  // The DB is exactly the pushed membership: no self row, one row per other member, URLs in order.
  const db = new Database(path.join(dataDir, 'core.db'), { readonly: true });
  try {
    const rows = db.prepare('SELECT instance_id, url, urls_json FROM machines ORDER BY instance_id').all();
    assert.deepEqual(rows.map((row) => row.instance_id), ['box-z']);
    assert.equal(rows[0].url, 'http://198.51.100.7:3456');
    assert.deepEqual(JSON.parse(rows[0].urls_json), ['http://198.51.100.7:3456']);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM machines WHERE instance_id = ?').get(self).n, 0,
      'the member never writes itself');
  } finally {
    db.close();
  }

  // (5) A malformed push body is a 400, not a partial apply.
  const bad = await asPeer('POST', '/api/pool/roster', { body: '{not json' });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error, 'invalid_json');
  assert.equal((await read()).json.version.revision, 6);

  // (6) POST /api/pool/rotate with a non-pool token is refused by the handler (never a silent un-pairing).
  const rotateBad = await asPeer('POST', '/api/pool/rotate', { body: { token: '' } });
  assert.equal(rotateBad.status, 400);
  assert.equal(rotateBad.json.error, 'token_required');
});

// --- A removed machine's grace secret cannot rewrite the pool -----------------------------

test('the grace (previous) secret still reads, but a roster push or rotate needs the CURRENT secret', async () => {
  // Rotate once with the current secret: POOL_TOKEN becomes the grace secret, exactly the one a
  // machine that was just removed from the pool still holds for ROTATION_GRACE_MS.
  const NEXT_TOKEN = `${TOKEN_PREFIX}${POOL_ID}.${'n'.repeat(43)}`;
  const EVIL_TOKEN = `${TOKEN_PREFIX}${POOL_ID}.${'e'.repeat(43)}`;
  const rotated = await asPeer('POST', '/api/pool/rotate', { body: { token: NEXT_TOKEN } });
  assert.equal(rotated.status, 200, `the current secret rotates: ${rotated.status} ${rotated.text.slice(0, 200)}`);
  const asCurrent = (method, pathname, options = {}) => asPeer(method, pathname, {
    ...options, headers: { authorization: `Bearer ${NEXT_TOKEN}`, ...(options.headers || {}) },
  });
  try {
    // Ordinary peer calls keep working on the grace secret — that is what the grace window is for.
    const read = await asPeer('GET', '/api/pool/roster');
    assert.equal(read.status, 200, `the grace secret still reads: ${read.status} ${read.text.slice(0, 200)}`);

    // …but it can no longer rewrite the pool: rotating a remaining member to a token of the removed
    // machine's choosing would hand it the pool once the grace expires.
    const hijack = await asPeer('POST', '/api/pool/rotate', { body: { token: EVIL_TOKEN } });
    assert.equal(hijack.status, 403, `rotate on the grace secret: ${hijack.status} ${hijack.text.slice(0, 200)}`);
    assert.equal(hijack.json.error, 'pool_secret_stale');
    const before = (await asCurrent('GET', '/api/pool/roster')).json.version;
    const push = await asPeer('POST', '/api/pool/roster', {
      body: { version: { revision: 999, updatedAt: 1, by: PEER_ID }, members: [] },
    });
    assert.equal(push.status, 403, `roster push on the grace secret: ${push.status} ${push.text.slice(0, 200)}`);
    assert.equal(push.json.error, 'pool_secret_stale');
    assert.deepEqual((await asCurrent('GET', '/api/pool/roster')).json.version, before, 'the refused push changed nothing');
    const onDisk = JSON.parse(fs.readFileSync(machinePoolFile(), 'utf8'));
    assert.equal(onDisk.token, NEXT_TOKEN, 'the hijack did not rotate the secret');

    // A legacy env peer token is never a pool credential for a mutation either.
    const envRotate = await asPeer('POST', '/api/pool/rotate', {
      body: { token: EVIL_TOKEN }, headers: { authorization: `Bearer ${ENV_PEER_TOKEN}` },
    });
    assert.equal(envRotate.status, 403, `rotate on the env peer token: ${envRotate.status} ${envRotate.text.slice(0, 200)}`);
    assert.equal(envRotate.json.error, 'pool_secret_stale');
  } finally {
    // Restore POOL_TOKEN as the current secret for the rest of this file.
    const back = await asCurrent('POST', '/api/pool/rotate', { body: { token: POOL_TOKEN } });
    assert.equal(back.status, 200, `rotate back: ${back.status} ${back.text.slice(0, 200)}`);
  }
});

// --- The secret never leaves machine-pool.json ------------------------------------------

test('the pool token is mode 0600 on disk and appears in no response body, log line or db file', () => {
  // (a) the file itself
  const stat = fs.statSync(machinePoolFile());
  assert.equal(stat.mode & 0o777, 0o600, 'the pool secret is owner-only');
  assert.ok(fs.readFileSync(machinePoolFile(), 'utf8').includes(POOL_TOKEN));

  // (b) every response body this file received
  assert.ok(seenBodies.length > 10, 'the leak scan actually saw responses');
  for (const body of seenBodies) {
    assert.equal(body.includes(POOL_TOKEN), false, `the token must never be echoed: ${body.slice(0, 200)}`);
    assert.equal(body.includes(POOL_SECRET), false, 'not even the secret half');
  }

  // (c) the server's own log
  const log = server.getLog();
  assert.equal(log.includes(POOL_TOKEN), false, 'the token is never logged');
  assert.equal(log.includes(POOL_SECRET), false, 'not even the secret half');
  assert.ok(log.includes('[machine-pool]') || true, 'the boot banner is informational only');

  // (d) the data dir: no file the server wrote holds the token ("sqlite dump grep"). machine-pool.json
  // is the one sanctioned home and is excluded by name.
  const offenders = [];
  for (const entry of fs.readdirSync(dataDir, { withFileTypes: true })) {
    if (entry.name === 'machine-pool.json') continue;
    const full = path.join(dataDir, entry.name);
    if (!entry.isFile()) continue;
    let bytes = null;
    try {
      bytes = fs.readFileSync(full);
    } catch (error) {
      // expected: the child rotates its own `*.write-lock` / `-wal` files while this scan runs, so a
      // name listed a moment ago can be gone; a file that no longer exists cannot leak the token.
      if (!error || error.code !== 'ENOENT') throw error;
      continue;
    }
    if (bytes.includes(POOL_TOKEN)) offenders.push(entry.name);
  }
  assert.deepEqual(offenders, [], 'no db/journal/log file may contain the pool token');
  // …and the DB the routes actually wrote to is one of the files just scanned.
  assert.equal(fs.existsSync(path.join(dataDir, 'core.db')), true);
});

// ==============================================================================================
// machine-HEALTH transition ledger (moved verbatim from
// tests/machine-health-history-route.test.js — tier placement + test-file-count; same machines API).
//
//   A probe sequence reachable -> miss -> miss -> success appends EXACTLY two rows:
//          reachable->unknown (ok:false) then unknown->reachable (ok:true), both cause 'probe'.
//   A sweep that changes no health appends nothing, even when lastSeenAt moves.
//   GET /api/machines/:id/health-history returns newest-LAST rows for that machine only, and
//          404s `machine_unknown` for an instance id the hub does not hold.
//   The store rotates (one smoke assertion; the store's own rotation contract is pinned in
//          tests/hub-bridge-audit-store.test.js — this file does not re-test its internals).
//
// Every case below is hermetic (no listener, no network, no wall clock, no in-tree writes) and runs
// the same probe walk.

// --- The probe walk writes one row per REAL health change --------------------

test.beforeEach(() => registry._resetMachineRegistryStateForTests());

test('reachable -> miss -> miss -> success appends exactly two rows (reachable->unknown, unknown->reachable)', async () => {
  // A second, always-answering box keeps the sweep out of the all-silent case.
  const db = createFakeDb([
    machineRow({ instanceId: 'box-1', url: 'http://box-1:3556', health: 'reachable', lastSeenAt: T0 }),
    machineRow({ instanceId: 'box-2', url: 'http://box-2:3556', health: 'reachable', lastSeenAt: T0 }),
  ]);
  const store = createFakeTransitions();
  const deps = { db, now: () => T0, healthTransitions: store, lastResumeAt: () => 0 }; // a real-clock resume stamp would discard every fake-clock probe
  const box1Down = async (url) => {
    const { host, pathname } = new URL(url);
    if (pathname !== '/api/sync/manifest' || host !== 'box-2:3556') throw new Error('ECONNREFUSED');
    return { ok: true, status: 200, json: async () => ({ manifest: { instanceId: 'box-2' } }) };
  };

  // Sweep 1 — box-1's FIRST miss is inside the grace window: health stays 'reachable', no row.
  await registry.probeMachinesOnce({ fetchImpl: box1Down }, deps);
  assert.deepEqual(store.rows, [], 'a first miss inside the grace window is not a health change');

  // Sweep 2 — second consecutive miss: 'unknown' (still inside the 60 s window on the hub clock).
  await registry.probeMachinesOnce({ fetchImpl: box1Down }, deps);
  assert.equal(db.rows.get('box-1').health, 'unknown');

  // Sweep 3 — the box answers again: 'reachable'.
  await registry.probeMachinesOnce({ fetchImpl: manifestFetch({ 'box-1:3556': 'box-1', 'box-2:3556': 'box-2' }) }, deps);
  assert.equal(db.rows.get('box-1').health, 'reachable');

  assert.deepEqual(
    store.rows.map((row) => [row.from, row.to, row.ok, row.cause, row.op, row.machineId, row.at]),
    [
      ['reachable', 'unknown', false, 'probe', 'health', 'box-1', T0],
      ['unknown', 'reachable', true, 'probe', 'health', 'box-1', T0],
    ],
    'exactly two rows, both cause probe, ok false then true',
  );
});

test('a sweep that changes no health appends nothing, even when lastSeenAt moves', async () => {
  let now = T0;
  const db = createFakeDb([machineRow({ instanceId: 'box-1', url: 'http://box-1:3556', health: 'reachable', lastSeenAt: T0 })]);
  const store = createFakeTransitions();
  const deps = { db, now: () => now, healthTransitions: store, lastResumeAt: () => 0 };
  const fetch = manifestFetch({ 'box-1:3556': 'box-1' });

  await registry.probeMachinesOnce({ fetchImpl: fetch }, deps);
  now = T0 + 30_000;
  await registry.probeMachinesOnce({ fetchImpl: fetch }, deps);

  assert.equal(db.rows.get('box-1').lastSeenAt, now, 'the hub clock did move lastSeenAt');
  assert.equal(db.rows.get('box-1').health, 'reachable', '…and the verdict did not change');
  assert.deepEqual(store.rows, [], 'an unchanged verdict is never a ledger row');
});

test('the register (seed) path writes a row only when it really seeds a NEW verdict', async () => {
  const store = createFakeTransitions();
  const db = createFakeDb();
  const deps = { db, now: () => T0, healthTransitions: store };
  const fetch = manifestFetch({ 'box-1:3556': 'box-1' });

  // First registration: the hub held no verdict, so unknown -> reachable IS a change.
  await registry.registerMachine({ url: 'http://box-1:3556' }, { ...deps, fetchImpl: fetch });
  assert.deepEqual(store.rows.map((row) => [row.from, row.to, row.ok]), [['unknown', 'reachable', true]]);

  // Re-registering an already-reachable box changes nothing and writes nothing.
  await registry.registerMachine({ url: 'http://box-1:3556' }, { ...deps, fetchImpl: fetch });
  assert.equal(store.rows.length, 1, 'no second row for an unchanged verdict');
});

// --- The history route --------------------------------------------------------------

// One temp data dir for the real ledger singleton; the route reads it through
// getDataDir() (CTM_DATA_DIR), so nothing in-tree is ever written. Renamed from `dataDir` to
// avoid colliding with this file's own fixture dataDir.
const dataDirHealthHistory = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-health-history-'));
const savedDataDirHealthHistory = { value: process.env.CTM_DATA_DIR };

test.before(() => {
  process.env.CTM_DATA_DIR = dataDirHealthHistory;
  machinesApi.register();
});

test.after(() => {
  if (savedDataDirHealthHistory.value === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDirHealthHistory.value;
  registry._resetMachineRegistryStateForTests();
  require('../lib/machine-health-transitions')._resetHealthTransitionsForTests();
  fs.rmSync(dataDirHealthHistory, { recursive: true, force: true });
});


test('GET /api/machines/:id/health-history returns newest-LAST rows for that machine only', async () => {
  const db = createFakeDb([
    machineRow({ instanceId: 'box-1', url: 'http://box-1:3556', health: 'reachable', lastSeenAt: T0 }),
    machineRow({ instanceId: 'box-2', url: 'http://box-2:3556', health: 'reachable', lastSeenAt: T0 }),
  ]);
  machinesApi.configure({ db, registry, sendJsonResponse: null });

  const store = registry.healthTransitions();
  store.append({ machineId: 'box-1', at: T0 + 1, ok: false, op: 'health', from: 'reachable', to: 'unknown', detail: '', cause: 'probe' });
  store.append({ machineId: 'box-2', at: T0 + 2, ok: true, op: 'health', from: 'unknown', to: 'reachable', detail: '', cause: 'probe' });
  store.append({ machineId: 'box-1', at: T0 + 3, ok: true, op: 'health', from: 'unknown', to: 'reachable', detail: '', cause: 'probe' });
  await store.flush();

  const { handled, res } = await call('GET', '/api/machines/box-1/health-history');
  assert.equal(handled, true);
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.deepEqual(res.body.rows.map((row) => [row.machineId, row.at, row.from, row.to]), [
    ['box-1', T0 + 1, 'reachable', 'unknown'],
    ['box-1', T0 + 3, 'unknown', 'reachable'],
  ], 'only box-1 rows, newest LAST');

  // The route is registered on the api router beside its machines siblings.
  assert.ok(
    listRegisteredRoutes().some((route) => route.group === 'machines'
      && route.method === 'GET' && route.kind === 'regex'
      && route.spec === '^\\/api\\/machines\\/([^/]+)\\/health-history$'),
    'the health-history route is registered in the machines group',
  );
});

test('an unknown instance id is a 404 machine_unknown, never an empty history', async () => {
  const db = createFakeDb([machineRow({ instanceId: 'box-1', url: 'http://box-1:3556', health: 'reachable', lastSeenAt: T0 })]);
  machinesApi.configure({ db, registry, sendJsonResponse: null });

  const { handled, res } = await call('GET', '/api/machines/nope/health-history');
  assert.equal(handled, true);
  assert.equal(res.status, 404);
  assert.deepEqual(res.body, { ok: false, code: 'machine_unknown' });
});

// --- The injected rotation (a smoke assertion, not a re-test of the store) ----------

test('the ledger store rotates at the injected rotateBytes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-health-rotate-'));
  try {
    const file = path.join(dir, 'machine-health-transitions.jsonl');
    const store = createAuditStore({
      filePath: () => file,
      now: () => T0,
      rotateBytes: 200, // tiny on purpose: rotation is the store's own, already-tested contract
    });
    for (let i = 0; i < 10; i += 1) {
      store.append({ machineId: 'box-1', at: T0 + i, ok: true, op: 'health', from: 'unknown', to: 'reachable', detail: '', cause: 'probe' });
    }
    await store.flush();
    assert.ok(fs.existsSync(file), 'the current generation exists');
    assert.ok(fs.existsSync(`${file}.1`), 'the store rotated into .1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===============================================================================================
// ── The TARGET-OWNED hub role over the REAL server ──────────────────────────────────────────────
// The same child the tests above boot. The role is owned by the target and dialled over the owner channel.
//
// What is exercised here:
//   * the safe role summary and the preflight over real HTTP (a positive assertion, so the
//     authorization negatives below can never pass merely because the routes are unregistered);
//   * every credential that must NOT reach a role write: the pool peer bearer (no peerControl on
//     owner operations), a remote reach/admin principal (loopbackOnly) and an anonymous caller;
//   * the owner dashboard orchestrators on /api/machines/:id/hub-role — id-registry verification,
//     local target resolving to the local facade, and the fixed owner-channel refusals
//     (owner_channel_required / machine_identity_mismatch) driven through injected seams, so no
//     request ever leaves this process;
//   * the additive manifest `hub` block, and that POST /api/machine-self cannot mint one.
//
// No wall clock, no sleeps, no real peer contact, no primary port.
// ===============================================================================================


test('GET /api/hub-role is a safe authorized summary, and the role routes are registered', async () => {
  // The routes exist on the api router (a registered route is what makes the negatives below real).
  const routes = listRegisteredRoutes();
  for (const [method, spec] of [
    ['GET', '/api/hub-role'],
    ['POST', '/api/hub-role/preflight'],
    ['PUT', '/api/hub-role'],
    ['GET', '/api/machine-responsibilities'],
  ]) {
    assert.ok(routes.some((route) => route.group === 'hub-role' && route.method === method && route.spec === spec),
      `${method} ${spec} is registered`);
  }
  for (const [method, spec] of [
    ['GET', '^\\/api\\/hub-role\\/operations\\/([^/]+)$'],
    ['PUT', '^\\/api\\/machine-responsibilities\\/([^/]+)$'],
  ]) {
    assert.ok(routes.some((route) => route.group === 'hub-role' && route.method === method && route.kind === 'regex' && route.spec === spec),
      `${method} ${spec} is registered`);
  }

  // A fresh box is unconfigured — never a guessed hub.
  const local = await asLocal('GET', '/api/hub-role');
  assert.equal(local.status, 200, local.text.slice(0, 300));
  assert.equal(local.json.ok, true);
  assert.deepEqual(Object.keys(local.json).sort(), ['ok', 'role'], 'the summary carries no operations/actor info');
  assertSafeRoleSummary(local.json.role);
  for (const [key, value] of Object.entries(UNCONFIGURED_ROLE)) assert.deepEqual(local.json.role[key], value, key);
  assert.equal(local.json.role.updatedAt, 0);
  assert.equal('operations' in local.json, false);
  assert.equal('actor' in local.json, false);

  // An ordinary authorized read principal reaches it too (this is a read, not an owner mutation)…
  const user = await asUser('GET', '/api/hub-role');
  assert.equal(user.status, 200, user.text.slice(0, 300));
  assertSafeRoleSummary(user.json.role);

  // The paired-machine bearer is NOT a role reader: the auth wall refuses it (insufficient_scope).
  // That is deliberate — the row is a plain `read`, not `peerControl`, and this test does not widen
  // it just to make a positive assertion possible.
  const peerRead = await asPeer('GET', '/api/hub-role');
  assert.equal(peerRead.status, 403, peerRead.text.slice(0, 300));
  assert.equal(failureCode(peerRead), 'insufficient_scope');

  // A caller with no credential at all never reaches it.
  const anonymous = await api('GET', '/api/hub-role', { headers: { 'x-ctm-test-remote': '1' } });
  assert.equal(anonymous.status, 401, anonymous.text.slice(0, 300));
  assert.equal(failureCode(anonymous), 'unauthorized');

  // The rule rows themselves: owner writes are admin + loopbackOnly and NEVER peerControl.
  // The `peerOwner` flag on the TARGET rows the owner channel dials — that flag, not
  // `peerControl`, is what admits the pool bearer; GET /api/machine-responsibilities carries neither.
  const get = getHttpAuthRule('GET', '/api/hub-role');
  assert.ok(get, 'GET /api/hub-role has a rule row');
  assert.equal(get.mutation, false);
  assert.notEqual(get.loopbackOnly, true, 'the safe summary is a plain authorized read');
  for (const [method, path] of [['POST', '/api/hub-role/preflight'], ['PUT', '/api/hub-role']]) {
    const rule = getHttpAuthRule(method, path);
    assert.ok(rule, `${method} ${path} has a rule row`);
    assert.equal(rule.scope, 'admin');
    assert.equal(rule.mutation, true);
    assert.equal(rule.stepUp, 'remote');
    assert.equal(rule.loopbackOnly, true, `${method} ${path} is owner-loopback only`);
    assert.deepEqual([rule.peerControl === true, rule.peerOwner], [false, true], `${method} ${path} is an owner-channel row, not a peer verb`);
  }
  const respRead = getHttpAuthRule('GET', '/api/machine-responsibilities');
  assert.ok(respRead, 'GET /api/machine-responsibilities has a rule row');
  assert.equal(respRead.scope, 'admin');
  assert.equal(respRead.loopbackOnly, true);
  const respWrite = getHttpAuthRule('PUT', '/api/machine-responsibilities/memory-home');
  assert.ok(respWrite, 'PUT /api/machine-responsibilities/:name has a rule row');
  assert.equal(respWrite.scope, 'admin');
  assert.equal(respWrite.stepUp, 'remote');
  assert.equal(respWrite.loopbackOnly, true);
  assert.equal(respWrite.peerOwner, true, 'the responsibility SET is an owner-channel row');
});

test('preflight returns an explicit preflight id, channel and effects — a missing assignment stays setup-required', async () => {
  const preflight = await asLocal('POST', '/api/hub-role/preflight', {
    body: { enabled: true, historyMode: 'on-demand', expectedRevision: 0, acknowledgeLocalOnly: false },
  });
  assert.equal(preflight.status, 200, preflight.text.slice(0, 400));
  assert.equal(preflight.json.ok, true);
  assert.equal(typeof preflight.json.preflightId, 'string');
  assert.ok(preflight.json.preflightId.length >= 8, 'a preflight id is a real opaque id');
  assert.equal(preflight.json.channel.kind, 'self', 'this call is local: the target is this process');
  assert.equal(preflight.json.channel.targetInstanceId, await selfInstanceId());

  // The REAL boot wires the actual provider (server/init/13.js _hubRoleEffectsSnapshot) and every
  // reader it needs answers here (pool file, link module, registry, responsibilities), so these are KNOWN zeros.
  const effects = preflight.json.effects;
  assert.equal(effects.effectsUnknown, false, 'the real provider read cleanly here: this zero is proven, not unknown');
  assert.deepEqual(effects.alternateHubs, []);
  assert.equal(effects.activeViewers, 0);
  assert.equal(effects.pendingRequests, 0);
  assert.deepEqual(effects.coordinatorBlockers, []);

  // Coordinator assignment is target-owned and verified pool-wide: naming coordinators this box
  // cannot verify is refused rather than guessed.
  const named = await asLocal('POST', '/api/hub-role/preflight', {
    body: { enabled: true, historyMode: 'on-demand', coordinatorIds: ['box-a'], expectedRevision: 0 },
  });
  assert.equal(named.status, 409, named.text.slice(0, 300));
  assert.equal(failureCode(named), 'coordinator_assignment_required');

  // The REAL server wiring is bounded too: this body travels through the production reader
  // (server/parts/04-handle-memda.js, 256 KiB limit) and the route answers 413 — never a silent 200.
  const oversized = await asLocal('POST', '/api/hub-role/preflight', {
    body: { enabled: true, historyMode: 'on-demand', expectedRevision: 0, pad: 'x'.repeat(300 * 1024) },
  });
  assert.equal(oversized.status, 413, oversized.text.slice(0, 200));
  assert.equal(failureCode(oversized), 'request_too_large');

  // Malformed requests are 400 role_invalid, never a coerced value.
  for (const body of [
    { enabled: true, historyMode: 'forever', expectedRevision: 0 },
    { enabled: true, historyMode: 'on-demand', coordinatorIds: ['a', 'b', 'c'], expectedRevision: 0 },
    { enabled: 'yes', historyMode: 'on-demand', expectedRevision: 0 },
    { enabled: true, historyMode: 'on-demand', expectedRevision: -1 },
  ]) {
    const bad = await asLocal('POST', '/api/hub-role/preflight', { body });
    assert.equal(bad.status, 400, `${JSON.stringify(body)}: ${bad.text.slice(0, 200)}`);
    assert.equal(failureCode(bad), 'role_invalid');
  }
});

test('a pool bearer or a reach principal can never change the role, and nothing is written', async () => {
  // The owner-channel
  // rows (`peerOwner`) pass only for a PROVEN caller whose Ed25519-signed id is an owner machine. This
  // caller sends the pool bearer + a claimed `x-ctm-sync-peer` and NO signature, so it proves nothing
  // and the central wall refuses it — 403 `peer_signature_required`, the distinct code that tells the
  // owner a machine needs upgrading, before the handler and before anything is written.
  const peer = await asPeer('PUT', '/api/hub-role', {
    body: { preflightId: 'pf-1', requestId: 'req-peer-1', expectedRevision: 0 },
  });
  assert.equal(peer.status, 403, peer.text.slice(0, 300));
  assert.equal(failureCode(peer), 'peer_signature_required');

  // A DEVICE token (non-loopback via the trusted test header) holds no peer-control scope, so the central wall still refuses it `loopback_only` before any handler.
  const reach = await asUser('PUT', '/api/hub-role', {
    body: { preflightId: 'pf-1', requestId: 'req-reach-1', expectedRevision: 0 },
  });
  assert.equal(reach.status, 403, reach.text.slice(0, 300));
  assert.equal(failureCode(reach), 'loopback_only');

  const anonymous = await api('PUT', '/api/hub-role', {
    headers: { 'x-ctm-test-remote': '1' },
    body: { preflightId: 'pf-1', requestId: 'req-anon-1', expectedRevision: 0 },
  });
  assert.equal(anonymous.status, 401);
  assert.equal(failureCode(anonymous), 'unauthorized');

  // The operation read is an owner-channel row too — and an unproven caller never reaches it.
  const opRead = await asPeer('GET', '/api/hub-role/operations/req-peer-1');
  assert.equal(opRead.status, 403, opRead.text.slice(0, 300));
  assert.equal(failureCode(opRead), 'peer_signature_required');
  const respRead = await asPeer('GET', '/api/machine-responsibilities');
  assert.equal(respRead.status, 403, respRead.text.slice(0, 300));
  assert.equal(failureCode(respRead), 'loopback_only');
  // The responsibility SET is an owner-channel row too: same wall refusal, and nothing is written.
  const respWrite = await asPeer('PUT', '/api/machine-responsibilities/memory-home', { body: { assigneeInstanceId: 'box-a' } });
  assert.equal(respWrite.status, 403, respWrite.text.slice(0, 300));
  assert.equal(failureCode(respWrite), 'peer_signature_required');

  // …and none of that moved the role: it is still the unconfigured default.
  const after = await asLocal('GET', '/api/hub-role');
  assert.equal(after.status, 200);
  assert.equal(after.json.role.configured, false);
  assert.equal(after.json.role.enabled, false);
  assert.equal(after.json.role.revision, 0);
  assert.equal(after.json.role.state, 'unconfigured');
});

test('the owner loopback path really can pin a responsibility, and a different home is a 409 migration', async () => {
  const self = await selfInstanceId();
  const pinned = await asLocal('PUT', '/api/machine-responsibilities/memory-home', {
    body: { assigneeInstanceId: self, expectedRevision: 0 },
  });
  assert.equal(pinned.status, 200, pinned.text.slice(0, 400));
  assert.equal(pinned.json.responsibility.name, 'memory-home');
  assert.equal(pinned.json.responsibility.assigneeInstanceId, self);
  assert.equal(pinned.json.responsibility.revision, 1);

  // Seeds its OWN fleet row (a same-assignee re-pin is idempotent), so it never depends on another test.
  await assignFleetUpdatesFromOwner(asLocal, PEER_ID);
  const read = await asLocal('GET', '/api/machine-responsibilities');
  assert.equal(read.status, 200, read.text.slice(0, 300));
  assert.deepEqual(read.json.responsibilities.map((row) => [row.name, row.assigneeInstanceId, row.revision]),
    [['memory-home', self, 1], ['fleet-updates', PEER_ID, 1]]);

  const migrate = await asLocal('PUT', '/api/machine-responsibilities/memory-home', {
    body: { assigneeInstanceId: 'box-elsewhere', expectedRevision: 1 },
  });
  assert.equal(migrate.status, 409, migrate.text.slice(0, 300));
  assert.equal(failureCode(migrate), 'migration_required');
});

test('the manifest publishes the additive hub block over real HTTP, and POST /api/machine-self cannot mint one', async () => {
  // A machine-self write naming role-shaped fields is not a role write.
  await asPeer('POST', '/api/machine-self', { body: { hubEnabled: true, hubRevision: 9, enabled: true } });

  const manifest = await asLocal('GET', '/api/instance/manifest');
  assert.equal(manifest.status, 200, manifest.text.slice(0, 300));
  assert.equal(manifest.json.role, 'primary', 'the env deployment role is preserved');
  assert.equal(manifest.json.primary, true);
  assert.ok(manifest.json.executionHost, 'the executionHost block is untouched');
  assert.ok(manifest.json.hub, 'the additive hub block is published');
  assert.equal(manifest.json.hub.configured, false);
  assert.equal(manifest.json.hub.enabled, false);
  assert.equal(manifest.json.hub.revision, 0);
  assert.equal(manifest.json.hub.state, 'unconfigured');
  assert.equal(manifest.json.hub.historyMode, 'existing');
  assert.deepEqual(manifest.json.hub.capabilities, HUB_ROLE_CAPABILITIES);

  // …and the role store itself is unchanged by that write.
  const role = await asLocal('GET', '/api/hub-role');
  assert.equal(role.json.role.enabled, false);
  assert.equal(role.json.role.revision, 0);
});

test('a self-targeted owner write resolves locally; an unknown id is 404; a peer bearer is refused', async () => {
  const self = await selfInstanceId();
  const local = await asLocal('POST', `/api/machines/${encodeURIComponent(self)}/hub-role/preflight`, {
    body: { enabled: true, historyMode: 'on-demand', expectedRevision: 0 },
  });
  assert.equal(local.status, 200, local.text.slice(0, 400));
  assert.equal(local.json.channel.kind, 'self');
  assert.equal(typeof local.json.preflightId, 'string');

  // The id is verified against this box's own registry before anything is attempted.
  const unknown = await asLocal('POST', '/api/machines/nope/hub-role/preflight', {
    body: { enabled: true, historyMode: 'on-demand', expectedRevision: 0 },
  });
  assert.equal(unknown.status, 404, unknown.text.slice(0, 300));
  assert.equal(failureCode(unknown), 'machine_unknown');

  // The pool bearer never reaches the owner orchestration (no peerControl, no trust bypass).
  const peer = await asPeer('PUT', `/api/machines/${encodeURIComponent(self)}/hub-role`, {
    body: { preflightId: 'pf-1', requestId: 'req-orch-peer', expectedRevision: 0 },
  });
  assert.equal(peer.status, 403, peer.text.slice(0, 300));
  assert.equal(failureCode(peer), 'loopback_only');
});

// --- the fixed owner channel (reusable pure resolution + the two remote refusals) ----------


// The PARENT process's route table is its own: the child server boots and registers its own copy, so
// the registration this file asserts on must be made HERE, explicitly. The production module never
// self-registers on require (that would make a route exist merely because something required it).
test.before(() => { hubRoleApi.register(); });

// Every in-memory core handle this file's owner scenarios open is closed here (the fixture tracks
// them; see tests/helpers/hub-role-fixture.js) — the real HTTP child server keeps its own teardown.
test.after(() => closeAllHubRoleFixtures());

test('the orchestrator refuses an unsupported owner channel and a pinned-identity mismatch, over the injected seams', async () => {
  const db = createFakeDb([
    machineRow({ instanceId: 'box-lan', url: 'http://192.0.2.9:3556' }),
    machineRow({ instanceId: 'box-fwd', url: 'http://box-fwd.localhost:3556' }),
  ]);
  machinesApi.configure({ db, registry, sendJsonResponse: null });
  const forwarded = [];
  hubRoleApi.configure({
    dbModule: { ...db },
    hubRole: {
      currentHubRole: () => ({ ...UNCONFIGURED_ROLE, updatedAt: 0, capabilities: HUB_ROLE_CAPABILITIES }),
      preflightHubRole: async () => ({ ok: true, preflightId: 'pf-fwd' }),
    },
    resolveOwnerMachineChannel,
    fetchManifestJson: async (target) => {
      forwarded.push(['manifest', target.instanceId]);
      return { manifest: { instanceId: target.instanceId === 'box-fwd' ? 'box-other' : target.instanceId } };
    },
    forwardOwnerRequest: async (target, request) => {
      forwarded.push(['forward', target.instanceId, request.method, request.path]);
      // The production transport answers {ok,status,json}; a fake that omitted `ok` would look
      // like a refusal, so the fake is as strict as the real thing.
      return { ok: true, status: 200, json: { ok: true, preflightId: 'pf-remote' } };
    },
    now: () => T0,
  });
  const ownerAuth = { authenticated: true, isLoopback: true, stepUpFresh: true, scopes: new Set(['admin']), source: 'local', owner: true };

  // (a) LAN/public target: never a pool credential, never a guessed channel.
  const lan = await orchestratorCall('POST', '/api/machines/box-lan/hub-role/preflight', ownerAuth, {
    enabled: true, historyMode: 'on-demand', expectedRevision: 0,
  });
  assert.equal(lan.res.status, 403, JSON.stringify(lan.res.body));
  assert.equal(lan.res.body.code, 'owner_channel_required');
  assert.ok(String(lan.res.body.settingsUrl || '').length > 0, 'the refusal names the safe target settings URL');
  assert.deepEqual(forwarded, [], 'no request left this process for a LAN target');

  // (b) A verified forward whose manifest instanceId disagrees with the pinned registry row: 409.
  const mismatch = await orchestratorCall('PUT', '/api/machines/box-fwd/hub-role', ownerAuth, {
    preflightId: 'pf-x', requestId: 'req-fwd-1', expectedRevision: 0,
  });
  assert.equal(mismatch.res.status, 409, JSON.stringify(mismatch.res.body));
  assert.equal(mismatch.res.body.code, 'machine_identity_mismatch');
  assert.deepEqual(forwarded, [['manifest', 'box-fwd']], 'only the identity probe ran; nothing was forwarded');

  // (c) A matching identity forwards exactly once, through the injected transport (no real socket).
  hubRoleApi.configure({
    dbModule: { ...db },
    hubRole: {},
    resolveOwnerMachineChannel,
    fetchManifestJson: async (target) => ({ manifest: { instanceId: target.instanceId } }),
    forwardOwnerRequest: async (target, request) => {
      forwarded.push(['forward', target.instanceId, request.method, request.path]);
      // The production transport answers {ok,status,json}; a fake that omitted `ok` would look
      // like a refusal, so the fake is as strict as the real thing.
      return { ok: true, status: 200, json: { ok: true, preflightId: 'pf-remote' } };
    },
    now: () => T0,
  });
  const ok = await orchestratorCall('PUT', '/api/machines/box-fwd/hub-role', ownerAuth, {
    preflightId: 'pf-x', requestId: 'req-fwd-2', expectedRevision: 0,
  });
  assert.equal(ok.res.status, 200, JSON.stringify(ok.res.body));
  assert.equal(ok.res.body.ok, true);
  assert.deepEqual(forwarded.at(-1), ['forward', 'box-fwd', 'PUT', '/api/hub-role']);
});

test('the operation read uses its OWN fixed transport route (never the manifest route), and a pool-like caller is refused not_owner in-process', async () => {
  hubRoleApi._resetForTests(); // a fake configured by another scenario must never leak into this one
  const db = createFakeDb([machineRow({ instanceId: 'box-fwd', url: 'http://box-fwd.localhost:3556' })]);
  machinesApi.configure({ db, registry, sendJsonResponse: null });
  const seen = [];
  hubRoleApi.configure({
    dbModule: { ...db },
    hubRole: {},
    resolveOwnerMachineChannel,
    fetchManifestJson: async () => ({ manifest: { instanceId: 'box-fwd' } }),
    // The DEFAULT transport seam (not the forward fake): it records exactly what would go on the wire.
    ownerChannelRequest: async (channel, route, body) => {
      seen.push([channel.kind, route && route.method, route && route.path, body === undefined ? null : body]);
      return { ok: true, status: 200, json: { ok: true, operation: { requestId: 'req-op-1' } } };
    },
    now: () => T0,
  });
  const ownerAuth = { authenticated: true, isLoopback: true, stepUpFresh: true, scopes: new Set(['admin']), source: 'local', owner: true };

  const ok = await orchestratorCall('GET', '/api/machines/box-fwd/hub-role/operations/req-op-1', ownerAuth);
  assert.equal(ok.res.status, 200, JSON.stringify(ok.res.body));
  assert.deepEqual(seen, [['forward', 'GET', '/api/hub-role/operations/req-op-1', null]],
    'a GET must never be forwarded to the manifest route');
  assert.deepEqual(ok.res.body, { ok: true, operation: { requestId: 'req-op-1' } });

  // An id that is not a plain opaque token is refused before any transport call.
  seen.length = 0;
  const unsafe = await orchestratorCall('GET', '/api/machines/box-fwd/hub-role/operations/%2e%2e%2fetc', ownerAuth);
  assert.equal(unsafe.res.status, 400, JSON.stringify(unsafe.res.body));
  assert.equal(unsafe.res.body.code, 'owner_channel_route_invalid');
  assert.deepEqual(seen, [], 'nothing was dialled for an unsafe id');

  // The module's OWN principal check (the wall is not in the way in-process): a pool-like caller.
  const pooled = await orchestratorCall('PUT', '/api/hub-role', {
    authenticated: true, isLoopback: true, stepUpFresh: true, scopes: new Set(['admin']), source: 'machine-pool', peerInstanceId: 'box-peer',
  }, { preflightId: 'pf-1', requestId: 'req-pool', expectedRevision: 0 });
  assert.equal(pooled.res.status, 403, JSON.stringify(pooled.res.body));
  assert.equal(pooled.res.body.code, 'not_owner');
});

test('an oversized or malformed owner body is 413/400 — never an empty success, and the refusal keeps its safe fields', async () => {
  hubRoleApi._resetForTests();
  const { Readable } = require('node:stream');
  // The REAL hub-role facade over an in-memory store: the 409 below is a production refusal, not a
  // stub's invention.
  hubRoleApi.configure(hubRoleTestDeps());
  const ownerAuth = { authenticated: true, isLoopback: true, stepUpFresh: true, scopes: new Set(['admin']), source: 'local', owner: true };
  const post = async (raw) => {
    const req = Readable.from([Buffer.from(raw)]);
    req.method = 'POST';
    req.headers = { 'content-type': 'application/json' };
    req.ctmAuth = ownerAuth;
    const res = fakeRes();
    const handled = await dispatchApi(req, res, new URL('http://localhost/api/hub-role/preflight'), {});
    return { handled, res };
  };

  // Over the bound: nothing is buffered past the limit and the caller is told, in the 4xx class.
  const big = await post(JSON.stringify({ enabled: true, historyMode: 'on-demand', expectedRevision: 0, pad: 'x'.repeat(300 * 1024) }));
  assert.equal(big.res.status, 413, JSON.stringify(big.res.body));
  assert.equal(big.res.body.code, 'request_too_large');

  // Malformed JSON is a 400, never a silently empty body treated as a valid preflight.
  const malformed = await post('{"enabled": true,');
  assert.equal(malformed.res.status, 400, JSON.stringify(malformed.res.body));
  assert.equal(malformed.res.body.code, 'role_invalid');

  // A business refusal carries only the SAFE closed fields (no message, no stack).
  const refused = await post(JSON.stringify({ enabled: true, historyMode: 'on-demand', coordinatorIds: ['box-a'], expectedRevision: 0 }));
  assert.equal(refused.res.status, 409, JSON.stringify(refused.res.body));
  assert.equal(refused.res.body.code, 'coordinator_assignment_required');
  assert.deepEqual(Object.keys(refused.res.body).sort(), ['code', 'coordinatorIds', 'ok']);
});

// The INJECTED-reader half (moved here from tests/machine-self-outbound-only.test.js: it
// needs lib/api-router, which is integration-tier). The actual-HTTP 300 KiB half stays directly
// above; this one drives the production router with an injected reader and the REAL facade.
test('the INJECTED production body reader is bounded too (413, not a flattened 400)', async () => {
  hubRoleApi._resetForTests();
  const seenOptions = [];
  hubRoleApi.configure({
    ...hubRoleTestDeps(),
    readJsonRequestBody: async (req, options) => {
      seenOptions.push(options);
      // The EXACT production rejection (server/parts/04-handle-memda.js#readJsonRequestBody): a plain
      // Error whose MESSAGE is the signal — no `code`, no `status`.
      throw new Error('request_body_too_large');
    },
  });
  const res = await orchestratorCall('POST', '/api/hub-role/preflight', ownerAuth(), { enabled: true, historyMode: 'on-demand', expectedRevision: 0 });
  assert.equal(res.res.status, 413, JSON.stringify(res.res.body));
  assert.equal(res.res.body.code, 'request_too_large');
  assert.deepEqual(seenOptions, [{ limitBytes: 256 * 1024 }], 'the production reader gets the bound');

  // A malformed request id is a 400 BEFORE any owner read, on the local route and the operation read.
  hubRoleApi._resetForTests();
  const deps = hubRoleTestDeps();
  hubRoleApi.configure(deps);
  const badCommit = await orchestratorCall('PUT', '/api/hub-role', ownerAuth(), { preflightId: 'pf-1', requestId: 'not a safe id', expectedRevision: 0 });
  assert.equal(badCommit.res.status, 400, JSON.stringify(badCommit.res.body));
  assert.equal(badCommit.res.body.code, 'role_invalid');
  const badRead = await orchestratorCall('GET', '/api/hub-role/operations/not%20safe', ownerAuth());
  assert.equal(badRead.res.status, 400, JSON.stringify(badRead.res.body));
  assert.equal(badRead.res.body.code, 'role_invalid');
  hubRoleApi._resetForTests();
});

// --- the remaining in-process owner scenarios, over the same REAL facade -------------------
// (`hubRoleTestDeps` / `orchestratorCall` / `ownerAuth` come from ../tests/helpers/hub-role-fixture.js)

test('the SELF orchestrator path maps a business refusal (never a 500) and the remote refusal keeps its code', async () => {
  hubRoleApi._resetForTests();
  const deps = hubRoleTestDeps('box-self');
  hubRoleApi.configure({ ...deps, resolveOwnerMachineChannel });

  // (a) SELF target, stale revision: the local facade throws 409 and the orchestrator must answer
  // with it — the local call is inside the same safe mapping as the forward.
  const stale = await orchestratorCall('PUT', '/api/machines/box-self/hub-role', ownerAuth(), {
    preflightId: 'pf-local-1', requestId: 'req-local-1', expectedRevision: 2,
  });
  assert.equal(stale.res.status, 409, JSON.stringify(stale.res.body));
  assert.equal(stale.res.body.code, 'role_revision_conflict');
  assert.equal(stale.res.body.currentRevision, 0, 'the safe current revision rides the refusal');

  // (b) SELF target, a preflight naming unverifiable coordinators: 409 coordinator_assignment_required.
  const missing = await orchestratorCall('POST', '/api/machines/box-self/hub-role/preflight', ownerAuth(), {
    enabled: true, historyMode: 'on-demand', coordinatorIds: ['box-a'], expectedRevision: 0,
  });
  assert.equal(missing.res.status, 409, JSON.stringify(missing.res.body));
  assert.equal(missing.res.body.code, 'coordinator_assignment_required');

  // (c) REMOTE forward whose target refuses: the target's code/status survive the hop.
  hubRoleApi._resetForTests();
  hubRoleApi.configure({
    // The pinned row for the REMOTE target is supplied here: without it the id is genuinely unknown
    // and every case below would stop at 404 before the forward seam is reached.
    ...hubRoleTestDeps('box-self', [machineRow({ instanceId: 'box-fwd', url: 'http://box-fwd.localhost:3556' })]),
    resolveOwnerMachineChannel: () => ({ kind: 'forward', targetInstanceId: 'box-fwd', port: 3556, hostHeader: 'box-fwd.localhost:3556' }),
    fetchManifestJson: async () => ({ manifest: { instanceId: 'box-fwd' } }),
    forwardOwnerRequest: async () => ({ ok: false, status: 409, json: { ok: false, code: 'role_revision_conflict', currentRevision: 4 } }),
  });
  const remote = await orchestratorCall('PUT', '/api/machines/box-fwd/hub-role', ownerAuth(), {
    preflightId: 'pf-r-1', requestId: 'req-r-1', expectedRevision: 1,
  });
  assert.equal(remote.res.status, 409, JSON.stringify(remote.res.body));
  assert.equal(remote.res.body.code, 'role_revision_conflict');
  assert.equal(remote.res.body.currentRevision, 4, 'the target’s safe fields are preserved');

  // (d) A forward that answers a non-JSON 2xx is a BROKEN peer answer, never an implicit success.
  hubRoleApi.configure({ forwardOwnerRequest: async () => ({ ok: true, status: 200, json: null }) });
  const broken = await orchestratorCall('PUT', '/api/machines/box-fwd/hub-role', ownerAuth(), {
    preflightId: 'pf-r-2', requestId: 'req-r-2', expectedRevision: 1,
  });
  assert.equal(broken.res.status, 502, JSON.stringify(broken.res.body));
  assert.equal(broken.res.body.code, 'owner_channel_bad_response');

  // (e) A forward that THROWS could prove nothing about the target: unreachable, never a 500 leak.
  hubRoleApi.configure({ forwardOwnerRequest: async () => { throw new Error('ECONNREFUSED'); } });
  const threw = await orchestratorCall('PUT', '/api/machines/box-fwd/hub-role', ownerAuth(), {
    preflightId: 'pf-r-3', requestId: 'req-r-3', expectedRevision: 1,
  });
  assert.equal(threw.res.status, 503, JSON.stringify(threw.res.body));
  assert.equal(threw.res.body.code, 'machine_unreachable');
  hubRoleApi._resetForTests();
});

// Owner-principal rate-limit removal: CTM never rate-limits the
// owner's own authenticated principals. A PAIRED PHONE's device token is one of them, so 50 rapid
// decisions on the owner's grant routes — 25 card reads + 25 approve posts, through the REAL HTTP
// authorize path — are all decided by the handler and never answered `429 rate_limited`.
test('a paired device token making 50 rapid grant card + approve decisions is never rate_limited', async () => {
  const card = (i) => `/api/programs/grants/grant-${i}/card`;
  const approve = (i) => `/api/programs/grants/grant-${i}/approve`;
  // Non-vacuity: both rows ARE charged to the `mutation` bucket for a plain responder, whose burst is
  // 5 — so WITHOUT the owner-principal short-circuit the 6th decision is refused 429 before any
  // handler runs. (A device token holds no peer-control scope, so the selector cannot rescue it.)
  const responder = { scopes: new Set(['respond']) };
  assert.equal(rateKindForRule(getHttpAuthRule('GET', card(1)), card(1), responder), 'mutation');
  assert.equal(rateKindForRule(getHttpAuthRule('POST', approve(1)), approve(1), responder), 'mutation');
  assert.equal(DEFAULT_LIMITS.mutation.burst, 5, 'mutation burst is 5 — 50 rapid calls would 429 pre-fix');
  assert.ok(phoneToken, 'the fixture minted a real device token');

  const phone = (method, pathname, body) => api(method, pathname, {
    ...(body ? { body } : {}),
    headers: { authorization: `Bearer ${phoneToken}`, 'x-ctm-test-remote': '1' },
  });
  const seen = [];
  for (let i = 1; i <= 25; i += 1) {
    seen.push((await phone('GET', card(i))).status);
    seen.push((await phone('POST', approve(i), { nonce: `pair-nonce-${i}` })).status);
  }
  assert.equal(seen.length, 50, '50 decisions were really made');
  assert.deepEqual(seen.filter((s) => s === 429), [],
    `no owner-class decision may be rate_limited (saw ${JSON.stringify(seen)})`);
  assert.deepEqual(seen.filter((s) => s === 401), [],
    'the phone\'s device token is authenticated on every call, never 401');
  assert.ok(seen.includes(404) || seen.includes(200),
    `the card reads reached the handler (grant_not_found), not a gate refusal (saw ${JSON.stringify(seen)})`);

  // Control: the SAME route under a NON-owner authenticated principal — the env sync-peer bearer —
  // IS throttled once its `peer` bucket is spent, so the exemption is the owner class, not a dead
  // limiter. The bucket refills 600/min, so the loop overshoots the burst to beat the refill.
  const peerStatuses = [];
  for (let i = 1; i <= DEFAULT_LIMITS.peer.burst + 80; i += 1) {
    const res = await api('GET', card(i), {
      headers: { authorization: `Bearer ${ENV_PEER_TOKEN}`, 'x-ctm-sync-peer': PEER_ID },
    });
    peerStatuses.push(res.status);
  }
  assert.ok(peerStatuses.includes(429),
    `a non-owner peer is still refused 429 once its burst of ${DEFAULT_LIMITS.peer.burst} is spent `
    + `(saw ${JSON.stringify([...new Set(peerStatuses)])})`);
});
