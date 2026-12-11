'use strict';

// Follow-up:
// the desktop-browser pairing doors and the box-side owner gate must not touch the MAIN database from
// inside a request.
//
// WHY THIS FILE EXISTS. `lib/main-db-census.js#_guardRequestDbOp` refuses (`CTM_MAIN_DB_REQUEST_FORBIDDEN`)
// any main-thread op issued inside an AsyncLocalStorage request zone. `REQUEST_MODE` is read ONCE at
// module load and defaults to `'throw'` in EVERY process (`DEV_CTM_PORT` no longer relaxes
// it), so `'throw'` is what production runs. The desktop-pairing module (`lib/desktop-pairing.js`) and
// the store methods it calls used to read and write `ctm_desktop_pairings` / `ctm_device_tokens` with
// plain `db.prepare(...)` on whatever handle it is given — so every door answered
// `500 Main DB ... forbidden in request zone` on a primary, and only a `CTM_MAIN_DB_REQUEST_MODE=budget`
// dev instance hid it.
//
// The phone-half doors on the SAME tables never trip it because they go through the two production
// mechanisms: READS over the declared read-pool op `readMobileAuthStore`
// (`lib/mobile-auth-store.js#readPairingRequestsForRequestPath`, declared in
// `lib/read-pool-op-registry.js`) and WRITES through the db-owner worker bridge
// (`server/init/05.js#STORE_OWNER_MUTATION_METHODS` -> `server/parts/06-run-ctm.js#_installStoreMutationBridges`
// -> `lib/db-owner-store-mutations.js#runStoreMutation`, declared in `lib/db-owner-op-registry.js`).
//
// This test pins the invariant for the DESKTOP half: with the guard in its DEFAULT `throw` mode and a
// REAL instrumented handle, every door answers and the gate admits — and `tuples()` stays empty, i.e.
// nothing on these paths reached the main db at all. It was written to be RED before the fix (the doors
// 500, and `tuples()` names `ctm_desktop_pairings` / `ctm_device_tokens`).
//
// THE TWO SEAMS (unchanged in spirit from tests/phone-access-peek-request-zone.test.js). Production
// reaches the pool/bridge from a request path; this test must therefore stand both mechanisms in, or it
// would be asserting that a *main-thread* call is safe, which nothing claims:
//   * `offthreadRead` — the read-pool op, run against the SAME handle but OUTSIDE the zone
//     (`census.runOutsideRequestZone`), exactly as the read-pool worker's own connection is a separate
//     handle outside the request process's zone.
//   * the WRITE patch — every store method the doors call is wrapped to run OUTSIDE the zone, exactly as
//     `_installStoreMutationBridges` replaces it with an off-process dispatch at boot.
// The zone, the guard, the mode and the tuple census are all REAL; only the process boundary is faked.

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const { createGuardedTestDb } = require('./helpers/guarded-db');

const authStore = require('../lib/mobile-auth-store');
const desktopPairing = require('../lib/desktop-pairing');
const { handleMobileAuthApi } = require('../lib/mobile-auth-api');
const ownerAuth = require('../lib/program/owner-auth');
const peerSign = require('../lib/peer-sign');
const priming = require('../lib/desktop-owner-priming');

const BOX = 'box-a';
const HUB = 'hub';
const BOX_ORIGIN = 'http://127.0.0.1:3456';
const DEVICE_HEADER = peerSign.OWNER_DEVICE_HEADER; // 'x-ctm-owner-device'
const PENDING_PATH = '/api/programs/grants/pending';

// --- synthetic req/res (the shapes lib/mobile-auth-api.js and lib/desktop-pairing-api.js read) ------

function fakeReq(method, { body = null, headers = {} } = {}) {
  const payload = body === null ? '' : JSON.stringify(body);
  const stream = Readable.from(payload ? [payload] : []);
  stream.method = method;
  stream.headers = headers;
  stream.socket = { encrypted: false, remoteAddress: '127.0.0.1' };
  return stream;
}

function fakeRes() {
  return {
    statusCode: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.statusCode = status; this.headers = headers || {}; return this; },
    end(chunk) { this.body = chunk === undefined ? '' : String(chunk); },
  };
}

async function call(g, method, pathname, options = {}) {
  const res = fakeRes();
  const handled = await handleMobileAuthApi(
    fakeReq(method, options),
    res,
    new URL(pathname, BOX_ORIGIN),
    { db: g.db, auth: options.auth, dbModule: g.dbModule, offthreadRead: g.offthreadRead },
  );
  return { handled, res, json: res.body ? JSON.parse(res.body) : null };
}

// --- the real auth-context shapes (identical to tests/desktop-pairing.test.js) ----------------------

const LOOPBACK_AUTH = Object.freeze({
  authenticated: true, isLoopback: true, source: 'loopback', scopes: new Set(['read', 'respond', 'create', 'admin']),
});
const PROVEN_POOL_AUTH = Object.freeze({
  authenticated: true, isLoopback: false, source: 'machine-pool', deviceId: 'machine-pool-hub',
  scopes: new Set(['sync', 'peer-control']), proven: true, provenInstanceId: HUB,
});

/** A REAL phone device token, minted through the store's own claim flow (kind defaults to 'phone'). */
function mintPhone(db) {
  const claim = authStore.createDeviceClaim(db, { origin: BOX_ORIGIN, label: 'Phone', scopes: ['read', 'respond'], createdBy: 'test' });
  const issued = authStore.finishDeviceClaim(db, {
    claimId: claim.id,
    secret: claim.secret,
    rpId: '127.0.0.1',
    origin: BOX_ORIGIN,
    credential: { id: `cred-${Math.random().toString(36).slice(2)}`, publicKey: Buffer.from('phone-public-key'), counter: 0 },
  });
  return issued;
}

function phoneAuth(db, token) {
  const resolved = authStore.resolveDeviceToken(db, token, {});
  assert.equal(resolved.authenticated, true, 'the fixture minted a usable phone token');
  return {
    authenticated: true, isLoopback: false, source: resolved.source, deviceId: resolved.deviceId,
    scopes: resolved.scopes, device: resolved.device,
  };
}

// --- the guarded fixture ---------------------------------------------------------------------------

// The store methods the desktop doors WRITE through. At boot `server/parts/06-run-ctm.js` replaces
// exactly these (plus the phone methods the fixture's own `phoneAuth` calls) with an off-process
// dispatch; here they are wrapped to run outside the zone on the same handle, so the write really
// happens while the request zone is active.
const BRIDGED_METHODS = Object.freeze([
  'createDesktopPairing', 'decideDesktopPairing', 'pollDesktopPairing',
  'createDesktopDeviceToken', 'importDesktopDeviceRow', 'renewDesktopToken',
  'resolveDeviceToken',
]);

/** Fresh `lib/main-db-census` — `createGuardedTestDb` dropped and re-required the cache entry, so this
 *  is the SAME instance whose AsyncLocalStorage the instrumented handle's guard reads. */
function censusModule() {
  // eslint-disable-next-line global-require
  return require('../lib/main-db-census');
}

/**
 * Stand in the two production seams on `g`: the read pool (`offthreadRead`) and the store-mutation
 * bridge (the WRITE patch). Returns the handle used to restore the module afterwards — the patch is
 * global to the process, so every test MUST undo it in its own `finally`.
 */
function installSeams(g) {
  const census = censusModule();
  g.dbModule = { getDbPath: () => ':memory:guarded-test-db' };
  g.offthreadRead = async ({ payload }) => ({
    value: census.runOutsideRequestZone(() => authStore.readMobileAuthStore(g.db, payload.method, payload.args)),
  });
  const raw = {};
  for (const method of BRIDGED_METHODS) {
    raw[method] = authStore[method];
    // The REAL bridge STRUCTURE-CLONES the args as it hands them to the db-owner worker
    // (server/parts/06-run-ctm.js#_installStoreMutationBridges -> _runCtmDbWorkerOp). Cloning here makes
    // a NON-cloneable request-zone argument — a `dbModule` / `offthreadRead` function — throw
    // DataCloneError exactly as it does in production, instead of silently passing.
    authStore[method] = (db, ...args) => census.runOutsideRequestZone(() => raw[method](db, ...structuredClone(args)));
  }
  return () => { for (const method of BRIDGED_METHODS) authStore[method] = raw[method]; };
}

/**
 * A REAL in-memory handle wrapped by a fresh `lib/main-db-census` in its DEFAULT `throw` mode, with the
 * mobile-auth schema applied OUTSIDE the zone (DDL is not part of the request path) and the desktop
 * pairing module pointed at this machine. `inZone(fn, method, path)` runs `fn` inside a request zone.
 */
function guarded() {
  const g = createGuardedTestDb({ mode: 'throw' });
  authStore.ensureMobileAuthSchema(g.db);
  desktopPairing.configure({ selfInstanceId: () => BOX, coordinatorId: () => HUB });
  peerSign.setOwnerContextProviders({ selfInstanceId: () => BOX, coordinatorId: () => HUB });
  g.restoreSeams = installSeams(g);
  return g;
}

/** The same machine, but standing in the COORDINATOR role: `start`/`complete` are then local. */
function guardedCoordinator() {
  const g = guarded();
  desktopPairing.configure({ selfInstanceId: () => HUB, coordinatorId: () => HUB });
  peerSign.setOwnerContextProviders({ selfInstanceId: () => HUB, coordinatorId: () => HUB });
  return g;
}

function inZone(g, method, pathname, fn) {
  return g.inRequestZone(fn, { method, pathname });
}

/** Every main-thread op the guard recorded for the desktop tables, as readable strings. */
function desktopTuples(g) {
  return g.tuples()
    .filter((t) => /ctm_desktop_pairings|ctm_device_tokens/.test(t.sql || ''))
    .map((t) => `${t.op} ${t.sql.slice(0, 90)}`);
}

/** Fail with the door's own error body, so a red run names the guard refusal it hit. */
function expectOk(label, out) {
  assert.equal(
    out.res.statusCode, 200,
    `${label}: answered ${out.res.statusCode} — ${JSON.stringify(out.json)}`,
  );
}

/** The resolver deps every owner-path call passes: the guarded handle, its pool key and the read seam. */
function resolverDeps(g, extra = {}) {
  return { db: g.db, dbModule: g.dbModule, offthreadRead: g.offthreadRead, ...extra };
}

// =================================================================================================
// The eight doors
// =================================================================================================

test('request zone: the coordinator + page + phone doors all answer in the default throw mode', async () => {
  const g = guardedCoordinator();
  try {
    const phone = mintPhone(g.db);

    // The page (its own machine, loopback) opens a pairing.
    const started = await inZone(g, 'POST', '/api/auth/desktop-pairing/start',
      () => call(g, 'POST', '/api/auth/desktop-pairing/start', { auth: LOOPBACK_AUTH, body: { machine_label: 'Desk' } }));
    expectOk('POST /api/auth/desktop-pairing/start', started);
    const id = started.json.request.id;

    // The owner's phone lists it and approves.
    const pending = await inZone(g, 'GET', '/api/auth/desktop-pairing/pending',
      () => call(g, 'GET', '/api/auth/desktop-pairing/pending', { auth: phoneAuth(g.db, phone.token) }));
    expectOk('GET /api/auth/desktop-pairing/pending', pending);
    assert.deepEqual(pending.json.requests.map((r) => r.id), [id]);

    const approved = await inZone(g, 'POST', `/api/auth/desktop-pairing/${id}/approve`,
      () => call(g, 'POST', `/api/auth/desktop-pairing/${id}/approve`, { auth: phoneAuth(g.db, phone.token) }));
    expectOk(`POST /api/auth/desktop-pairing/${id}/approve`, approved);

    // The page finishes and gets the HttpOnly desktop cookie.
    const completed = await inZone(g, 'POST', `/api/auth/desktop-pairing/${id}/complete`,
      () => call(g, 'POST', `/api/auth/desktop-pairing/${id}/complete`, { auth: LOOPBACK_AUTH }));
    expectOk(`POST /api/auth/desktop-pairing/${id}/complete`, completed);

    // A second pairing is DENIED by the phone.
    const second = await inZone(g, 'POST', '/api/auth/desktop-pairing/start',
      () => call(g, 'POST', '/api/auth/desktop-pairing/start', { auth: LOOPBACK_AUTH, body: { machine_label: 'Desk 2' } }));
    expectOk('POST /api/auth/desktop-pairing/start (second)', second);
    const denied = await inZone(g, 'POST', `/api/auth/desktop-pairing/${second.json.request.id}/deny`,
      () => call(g, 'POST', `/api/auth/desktop-pairing/${second.json.request.id}/deny`, { auth: phoneAuth(g.db, phone.token) }));
    expectOk(`POST /api/auth/desktop-pairing/${second.json.request.id}/deny`, denied);

    // The COORDINATOR doors: a proven pool peer creates and polls.
    const created = await inZone(g, 'POST', '/api/auth/desktop-pairing',
      () => call(g, 'POST', '/api/auth/desktop-pairing', { auth: PROVEN_POOL_AUTH, body: { machine_label: 'Desk 3' } }));
    expectOk('POST /api/auth/desktop-pairing (create)', created);
    const polled = await inZone(g, 'POST', `/api/auth/desktop-pairing/${created.json.request.id}/poll`,
      () => call(g, 'POST', `/api/auth/desktop-pairing/${created.json.request.id}/poll`, { auth: PROVEN_POOL_AUTH, body: { poll_secret: created.json.poll_secret } }));
    expectOk(`POST /api/auth/desktop-pairing/${created.json.request.id}/poll`, polled);

    // The coordinator VERIFIES a token hash a peer presents.
    const desktop = authStore.createDesktopDeviceToken(g.db, { label: 'Browser', pairedViaInstanceId: HUB });
    const verified = await inZone(g, 'POST', '/api/auth/desktop-token/verify',
      () => call(g, 'POST', '/api/auth/desktop-token/verify', { auth: PROVEN_POOL_AUTH, body: { token_hash: authStore.hashValue(desktop.token) } }));
    expectOk('POST /api/auth/desktop-token/verify', verified);

    // Nothing on any of those paths reached the main db.
    assert.deepEqual(desktopTuples(g), [], 'no main-thread db op ran on the desktop tables inside the request zone');
  } finally {
    g.restoreSeams();
    await g.close();
  }
});

// =================================================================================================
// Every WRITE door must hand its bridged store method ONLY structured-cloneable args
// =================================================================================================
//
// On a real server `_installStoreMutationBridges` posts the store call to the db-owner worker, and the
// post STRUCTURE-CLONES the args: a `{ dbModule, offthreadRead }` spread into the store call throws
// `DataCloneError`, and the door answers 400/500. The WRITE patch reproduces that
// clone, so each case below answers with the same DataCloneError before the fix and 200 after.

test('request zone: the create / approve / deny / poll write doors hand the bridge only cloneable args', async () => {
  const g = guardedCoordinator();
  try {
    const phone = mintPhone(g.db);

    // CREATE — a proven pool peer opens a pairing for its page.
    const created = await inZone(g, 'POST', '/api/auth/desktop-pairing',
      () => call(g, 'POST', '/api/auth/desktop-pairing', { auth: PROVEN_POOL_AUTH, body: { machine_label: 'Desk create' } }));
    expectOk('create door', created);
    assert.ok(created.json.request && created.json.request.id, 'create returned a request id');
    assert.ok(created.json.poll_secret, 'create returned the poll secret to the relaying machine');

    // APPROVE — the owner's phone approves it (`decide` with approve === true).
    const approved = await inZone(g, 'POST', `/api/auth/desktop-pairing/${created.json.request.id}/approve`,
      () => call(g, 'POST', `/api/auth/desktop-pairing/${created.json.request.id}/approve`, { auth: phoneAuth(g.db, phone.token) }));
    expectOk('approve door', approved);
    assert.equal(approved.json.request.status, 'approved');

    // DENY — the owner's phone denies a second request (`decide` with approve === false).
    const second = await inZone(g, 'POST', '/api/auth/desktop-pairing',
      () => call(g, 'POST', '/api/auth/desktop-pairing', { auth: PROVEN_POOL_AUTH, body: { machine_label: 'Desk deny' } }));
    expectOk('create door (second)', second);
    const denied = await inZone(g, 'POST', `/api/auth/desktop-pairing/${second.json.request.id}/deny`,
      () => call(g, 'POST', `/api/auth/desktop-pairing/${second.json.request.id}/deny`, { auth: phoneAuth(g.db, phone.token) }));
    expectOk('deny door', denied);
    assert.equal(denied.json.request.status, 'denied');

    // POLL — the proven peer polls its approved request.
    const polled = await inZone(g, 'POST', `/api/auth/desktop-pairing/${created.json.request.id}/poll`,
      () => call(g, 'POST', `/api/auth/desktop-pairing/${created.json.request.id}/poll`, { auth: PROVEN_POOL_AUTH, body: { poll_secret: created.json.poll_secret } }));
    expectOk('poll door', polled);
    assert.equal(polled.json.state, 'approved');
    assert.ok(polled.json.token, 'the first poll carried the raw token once');

    assert.deepEqual(desktopTuples(g), [], 'no write door reached the main db inside the request zone');
  } finally {
    g.restoreSeams();
    await g.close();
  }
});

test('request zone: the priming path renews a desktop row through a cloneable bridged write', async () => {
  const g = guarded();
  try {
    const issued = authStore.createDesktopDeviceToken(g.db, { label: 'Browser', pairedViaInstanceId: BOX });
    const before = g.db.prepare('SELECT last_used_at FROM ctm_device_tokens WHERE id = ?').get(issued.device.id);
    assert.equal(before.last_used_at, null, 'a fresh row has not been renewed yet');

    const req = { method: 'GET', url: PENDING_PATH, headers: { [DEVICE_HEADER]: issued.token }, ctmAuth: PROVEN_POOL_AUTH };
    const attached = await inZone(g, 'GET', PENDING_PATH, () => priming.primeOwnerDeviceRow(
      req, resolverDeps(g, { isOwnerAssertedRoute: () => true }),
    ));
    assert.equal(attached, true, 'the primer resolved and attached the row');

    // `renewDesktopToken` rides the bridge; the renewal LANDED, so its args were structured-cloneable.
    const after = g.db.prepare('SELECT last_used_at FROM ctm_device_tokens WHERE id = ?').get(issued.device.id);
    assert.ok(after.last_used_at, 'the bridged renewDesktopToken write applied (cloneable args)');
    assert.deepEqual(desktopTuples(g), [], 'the renewal never touched the main db inside the request zone');
  } finally {
    g.restoreSeams();
    await g.close();
  }
});

// =================================================================================================
// The store reads the owner gate goes through
// =================================================================================================

test('request zone: the desktop-browser store reads resolve without a main-thread op', async () => {
  const g = guarded();
  try {
    const issued = authStore.createDesktopDeviceToken(g.db, { label: 'Browser', pairedViaInstanceId: BOX });

    // The REQUEST-PATH reader (what the doors and the resolver call): off-thread through the pool.
    const local = await inZone(g, 'GET', PENDING_PATH, () => desktopPairing.resolveDesktopTokenForRequestPath(
      g.db, issued.token, { dbModule: g.dbModule, offthreadRead: g.offthreadRead },
    ));
    assert.ok(local, 'resolveDesktopTokenForRequestPath returns the row inside the request zone');
    assert.equal(local.kind, 'desktop-browser');

    const viaStore = await inZone(g, 'GET', PENDING_PATH, () => authStore.readDesktopForRequestPath({
      method: 'resolveDesktopTokenReadonly',
      args: [{ hash: authStore.hashValue(issued.token) }],
      dbModule: g.dbModule,
      offthreadRead: g.offthreadRead,
    }));
    assert.ok(viaStore, 'the store request-path reader returns the row inside the request zone');
    assert.equal(viaStore.kind, 'desktop-browser');

    assert.deepEqual(desktopTuples(g), [], 'neither read touched the main db');
  } finally {
    // NOTE: `await`, never `return g.close()` — a `return` in a `finally` DISCARDS a pending throw and
    // would make this test pass vacuously.
    g.restoreSeams();
    await g.close();
  }
});

// =================================================================================================
// The box-side owner gate (branches (d) and (e)) and the primer
// =================================================================================================

test('request zone: owner-auth branches (d) and (e) admit a desktop credential the box holds', async () => {
  const g = guarded();
  try {
    const issued = authStore.createDesktopDeviceToken(g.db, { label: 'Browser', pairedViaInstanceId: HUB });
    // The page's own machine paired through THIS box: branch (e) admits its cookie.
    const mine = authStore.createDesktopDeviceToken(g.db, { label: 'Browser (local)', pairedViaInstanceId: BOX });

    // (d) DESKTOP FORWARD — the resolver attaches the COVERED header's row off-thread, then the SYNC
    //     gate reads only the attachment.
    const forwardReq = {
      method: 'GET', url: PENDING_PATH, headers: { [DEVICE_HEADER]: issued.token }, ctmAuth: PROVEN_POOL_AUTH,
    };
    const attachedForward = await inZone(g, 'GET', PENDING_PATH, () => priming.primeOwnerDeviceRow(
      forwardReq, resolverDeps(g, { isOwnerAssertedRoute: () => true }),
    ));
    assert.equal(attachedForward, true, 'the resolver attached the forward credential');
    assert.equal(forwardReq.ctmOwnerDevice.row.id, issued.device.id, 'the attached row is the forwarded token');
    const forward = inZone(g, 'GET', PENDING_PATH, () => ownerAuth.ownerAuthOf(forwardReq));
    assert.equal(forward.ok, true, `branch (d) admitted the forward: ${JSON.stringify(forward)}`);

    // (e) DESKTOP LOCAL — a loopback click carrying the cookie this box issued.
    const localReq = {
      method: 'GET',
      url: PENDING_PATH,
      headers: { cookie: `ctm_owner_device=${encodeURIComponent(mine.token)}` },
      ctmAuth: LOOPBACK_AUTH,
    };
    const attachedLocal = await inZone(g, 'GET', PENDING_PATH, () => priming.primeOwnerDeviceRow(
      localReq, resolverDeps(g, { isOwnerAssertedRoute: () => true }),
    ));
    assert.equal(attachedLocal, true, 'the resolver attached the loopback cookie');
    const local = inZone(g, 'GET', PENDING_PATH, () => ownerAuth.ownerAuthOf(localReq));
    assert.equal(local.ok, true, `branch (e) admitted the local cookie: ${JSON.stringify(local)}`);

    assert.deepEqual(desktopTuples(g), [], 'the gate never read the main db');
  } finally {
    g.restoreSeams();
    await g.close();
  }
});

test('request zone: primeOwnerDeviceRow reads the local store without a main-thread op', async () => {
  const g = guarded();
  try {
    const issued = authStore.createDesktopDeviceToken(g.db, { label: 'Browser', pairedViaInstanceId: HUB });
    const req = {
      method: 'GET',
      url: PENDING_PATH,
      headers: { [DEVICE_HEADER]: issued.token },
      ctmAuth: PROVEN_POOL_AUTH,
    };
    const attached = await inZone(g, 'GET', PENDING_PATH, () => priming.primeOwnerDeviceRow(
      req, resolverDeps(g, { isOwnerAssertedRoute: () => true }),
    ));
    assert.equal(attached, true, 'the primer resolved and attached the local row');
    assert.equal(req.ctmOwnerDevice.row.id, issued.device.id);
    assert.deepEqual(desktopTuples(g), [], 'the primer read the store off the main thread');
  } finally {
    g.restoreSeams();
    await g.close();
  }
});

// =================================================================================================
// The resolve-before-gate contract: no attachment, no admission
// =================================================================================================

test('request zone: the gate refuses a desktop proof with NO attached row', async () => {
  const g = guarded();
  try {
    const issued = authStore.createDesktopDeviceToken(g.db, { label: 'Browser', pairedViaInstanceId: HUB });
    // (d) A proven forward that covered the header, but the resolver never ran for it.
    const unprimed = inZone(g, 'GET', PENDING_PATH, () => ownerAuth.ownerAuthOf({
      method: 'GET', url: PENDING_PATH, headers: { [DEVICE_HEADER]: issued.token }, ctmAuth: PROVEN_POOL_AUTH,
    }));
    assert.equal(unprimed.ok, false, 'an unattached desktop proof is refused');

    // (e) A loopback cookie with no attachment is refused too.
    const unprimedLocal = inZone(g, 'GET', PENDING_PATH, () => ownerAuth.ownerAuthOf({
      method: 'GET',
      url: PENDING_PATH,
      headers: { cookie: `ctm_owner_device=${encodeURIComponent(issued.token)}` },
      ctmAuth: LOOPBACK_AUTH,
    }));
    assert.equal(unprimedLocal.ok, false, 'an unattached loopback cookie is refused');
    assert.deepEqual(desktopTuples(g), [], 'the gate itself still never reads the main db');
  } finally {
    g.restoreSeams();
    await g.close();
  }
});

test('request zone: an attached row paired via ANOTHER machine is refused', async () => {
  const g = guarded();
  try {
    // Paired via BOX, but the proven signer is HUB: branch (d) must refuse it.
    const foreign = authStore.createDesktopDeviceToken(g.db, { label: 'Browser', pairedViaInstanceId: BOX });
    const req = {
      method: 'GET', url: PENDING_PATH, headers: { [DEVICE_HEADER]: foreign.token }, ctmAuth: PROVEN_POOL_AUTH,
    };
    const attached = await inZone(g, 'GET', PENDING_PATH, () => priming.primeOwnerDeviceRow(
      req, resolverDeps(g, { isOwnerAssertedRoute: () => true }),
    ));
    // The resolver resolves the row on its own (it never decides); the GATE re-checks `paired_via`.
    assert.equal(attached, true, 'the resolver attached the row it found');
    const decision = inZone(g, 'GET', PENDING_PATH, () => ownerAuth.ownerAuthOf(req));
    assert.equal(decision.ok, false, `a row paired via ${BOX} must not admit the ${HUB} signer`);
    assert.equal(decision.code, 'owner_session_required');
    assert.deepEqual(desktopTuples(g), [], 'no main-db op on this path');
  } finally {
    g.restoreSeams();
    await g.close();
  }
});

test('request zone: a raw device header on an UNPROVEN request attaches nothing', async () => {
  const g = guarded();
  try {
    const issued = authStore.createDesktopDeviceToken(g.db, { label: 'Browser', pairedViaInstanceId: HUB });
    const unproven = { authenticated: true, isLoopback: false, source: 'machine-pool', proven: false, provenInstanceId: HUB };
    const req = {
      method: 'GET', url: PENDING_PATH, headers: { [DEVICE_HEADER]: issued.token }, ctmAuth: unproven,
    };
    const attached = await inZone(g, 'GET', PENDING_PATH, () => priming.primeOwnerDeviceRow(
      req, resolverDeps(g, { isOwnerAssertedRoute: () => true }),
    ));
    assert.equal(attached, false, 'an unproven forward attaches nothing');
    assert.equal(req.ctmOwnerDevice, undefined, 'no attachment was made');
    const decision = inZone(g, 'GET', PENDING_PATH, () => ownerAuth.ownerAuthOf(req));
    assert.equal(decision.ok, false, 'and the gate refuses it');
    assert.deepEqual(desktopTuples(g), [], 'nothing read the main db either');
  } finally {
    g.restoreSeams();
    await g.close();
  }
});
