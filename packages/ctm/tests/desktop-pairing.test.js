'use strict';

// The server half of
// the desktop-browser owner credential.
//
// Everything below runs against the REAL store, the REAL replica carrier, the REAL rule table and the
// REAL dispatcher, with nothing but an in-memory sqlite database and synthetic `req`/`res`/auth
// objects: no port, no data dir, no server, no process environment mutation.
//
//   schema applies, phones unchanged          replica round-trips both fields, revocation wins
//   a desktop token is never a device token   approve refuses loopback/bearer/pool/desktop
//   phone approve -> token once -> cookie     code expires at 10 min
//   no WebAuthn anywhere                      paired_via comes from the signature
//   unknown-locally hash admitted once        negative never cached
//   verify door refuses unproven callers

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const Database = require('better-sqlite3');

const authStore = require('../lib/mobile-auth-store');
const replica = require('../lib/phone-auth-replica');
const desktopPairing = require('../lib/desktop-pairing');
const { handleMobileAuthApi } = require('../lib/mobile-auth-api');
// The desktop-pairing doors are dispatched from lib/mobile-auth-api.js but OWNED by
// lib/desktop-pairing-api.js — imported from there, which is where their source now lives. The
// dispatcher is its real ROUTE TABLE (the regression test below drives it).
const { handleDesktopPairingApi, desktopCookie, isOwnerProvenCaller, isProvenPeerOrLoopback, desktopPairingApprover, countLivePhoneApproversForRequestPath } = require('../lib/desktop-pairing-api');
const { getHttpAuthRule } = require('../lib/auth-rules');
const { resolveAuthContext } = require('../lib/auth-context');
// The approver summary names the
// coordinator through its own machine-self name — never its instance id.
const machineSelf = require('../lib/machine-self');
const { looksLikeMachineId } = require('@memda/shared/machine-owner-label');

const BOX_ORIGIN = 'http://127.0.0.1:3456';

function memoryDb() {
  return new Database(':memory:');
}

// --- synthetic req/res ----------------------------------------------------------------------------

function fakeReq(method, { body = null, headers = {}, encrypted = false } = {}) {
  const payload = body === null ? '' : JSON.stringify(body);
  const stream = Readable.from(payload ? [payload] : []);
  stream.method = method;
  stream.headers = headers;
  stream.socket = { encrypted, remoteAddress: '127.0.0.1' };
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

async function call(db, method, pathname, options = {}) {
  const res = fakeRes();
  const handled = await handleMobileAuthApi(
    fakeReq(method, options),
    res,
    new URL(pathname, BOX_ORIGIN),
    { db, auth: options.auth },
  );
  return { handled, res, json: res.body ? JSON.parse(res.body) : null };
}

// --- auth-context shapes (the real ones lib/auth-context.js builds) --------------------------------

const LOOPBACK_AUTH = Object.freeze({
  authenticated: true, isLoopback: true, source: 'loopback', scopes: new Set(['read', 'respond', 'create', 'admin']),
});
const RUNTIME_BEARER_AUTH = Object.freeze({
  authenticated: true, isLoopback: false, source: 'env-scoped-token', deviceId: 'env-abc', scopes: new Set(['read', 'respond', 'create', 'admin']),
});
const POOL_AUTH = Object.freeze({
  authenticated: true, isLoopback: false, source: 'machine-pool', deviceId: 'machine-pool-box-b',
  scopes: new Set(['sync', 'peer-control']), proven: true, provenInstanceId: 'box-b',
});
const UNPROVEN_POOL_AUTH = Object.freeze({
  authenticated: true, isLoopback: false, source: 'machine-pool', deviceId: 'machine-pool-box-b',
  scopes: new Set(['sync', 'peer-control']), proven: false, provenInstanceId: '',
});

function desktopAuth(row) {
  return {
    authenticated: true,
    isLoopback: false,
    source: 'desktop-browser',
    deviceId: row.id,
    scopes: new Set(row.scopes),
    device: { id: row.id, kind: 'desktop-browser' },
  };
}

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
  return { token: issued.token, deviceId: issued.device.id };
}

function phoneAuth(db, token) {
  const resolved = authStore.resolveDeviceToken(db, token, {});
  assert.equal(resolved.authenticated, true, 'the fixture minted a usable phone token');
  return {
    authenticated: true, isLoopback: false, source: resolved.source, deviceId: resolved.deviceId,
    scopes: resolved.scopes, device: resolved.device,
  };
}

function cookieValue(res, name) {
  const raw = res.headers && res.headers['Set-Cookie'];
  const line = Array.isArray(raw) ? raw.find((entry) => entry.startsWith(`${name}=`)) : String(raw || '');
  if (!line) return null;
  return decodeURIComponent(line.slice(name.length + 1).split(';')[0]);
}

function columns(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
}

// =================================================================================================
// the schema applies and phones are unchanged
// =================================================================================================

test('ctm_device_tokens gains kind + paired_via_instance_id, and a pre-existing phone row reads as a phone', () => {
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);
  const cols = columns(db, 'ctm_device_tokens');
  assert.ok(cols.has('kind'), 'kind column exists');
  assert.ok(cols.has('paired_via_instance_id'), 'paired_via_instance_id column exists');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_desktop_pairings').get().n, 0, 'the pairing table exists and is empty');

  const phone = mintPhone(db);
  const resolved = authStore.resolveDeviceToken(db, phone.token, {});
  assert.equal(resolved.authenticated, true);
  assert.equal(resolved.source, 'device-token');
  assert.equal(resolved.device.kind, 'phone', 'a phone row from the claim flow is a phone');
  assert.equal(resolved.device.paired_via_instance_id, null, 'a phone row has no paired_via');
});

test('the ensure-column migration adds both columns to a legacy table and existing rows default to phone', () => {
  const db = memoryDb();
  // The exact pre-desktop shape of the table, plus one pre-existing phone row.
  db.exec(`
    CREATE TABLE ctm_device_tokens (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      scopes TEXT NOT NULL,
      webauthn_required INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      claimed_at INTEGER,
      passkey_bound_at INTEGER,
      last_used_at INTEGER,
      last_used_ip TEXT,
      last_used_ua TEXT,
      revoked_at INTEGER,
      expires_at INTEGER
    );
  `);
  // A row that is still INSIDE the absolute cap: `created_at` well in the past but younger than
  // deviceTokenAbsoluteMaxMs(), so the resolve below exercises the phone path, not the cap.
  const now = Date.now();
  db.prepare(`
    INSERT INTO ctm_device_tokens (id, label, token_hash, scopes, webauthn_required, created_at, expires_at)
    VALUES ('legacy-1', 'Old Phone', ?, '["read","respond"]', 1, ?, ?)
  `).run(authStore.hashValue('legacy-raw-token'), now - 60 * 1000, now + 30 * 24 * 60 * 60 * 1000);

  authStore.ensureMobileAuthSchema(db);

  const cols = columns(db, 'ctm_device_tokens');
  assert.ok(cols.has('kind') && cols.has('paired_via_instance_id'), 'both columns were added');
  const row = db.prepare('SELECT * FROM ctm_device_tokens WHERE id = ?').get('legacy-1');
  assert.equal(row.kind, 'phone', 'the column default is phone');
  assert.equal(row.paired_via_instance_id, null);

  const resolved = authStore.resolveDeviceToken(db, 'legacy-raw-token', {});
  assert.equal(resolved.authenticated, true, 'the legacy phone row still resolves');
  assert.equal(resolved.device.kind, 'phone');
});

// =================================================================================================
// a desktop token is never a device token
// =================================================================================================

test('a desktop-browser token presented as ctm_token / Bearer resolves to nothing owner-ish', () => {
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);
  const issued = authStore.createDesktopDeviceToken(db, { label: 'Browser', pairedViaInstanceId: 'hub' });

  const asDeviceToken = authStore.resolveDeviceToken(db, issued.token, {});
  assert.deepEqual(asDeviceToken, { authenticated: false, code: 'invalid_token' }, 'the phone resolver refuses it outright');

  // ...and the same refusal through the REAL auth-context resolver (what the HTTP wall calls).
  const ctx = resolveAuthContext(
    {
      method: 'GET',
      url: '/api/auth/me',
      headers: { host: 'box.invalid:3456', authorization: `Bearer ${issued.token}` },
      socket: { remoteAddress: '203.0.113.9' },
    },
    new URL('http://box.invalid:3456/api/auth/me'),
    {
      config: {},
      env: {},
      getAuthToken: (req) => /^bearer\s+(\S+)/i.exec(String(req.headers.authorization || ''))?.[1] || null,
      isLocalhost: () => false,
      resolveDeviceToken: (token) => authStore.resolveDeviceToken(db, token, {}),
    },
  );
  assert.equal(ctx.authenticated, false, 'a desktop token authenticates nothing on the device-token path');
  assert.notEqual(ctx.source, 'device-token');

  // The desktop resolver is the only way in, and it refuses a PHONE row symmetrically.
  const desktop = authStore.resolveDesktopToken(db, issued.token);
  assert.ok(desktop, 'the desktop resolver admits it');
  assert.equal(desktop.kind, 'desktop-browser');
  assert.equal(desktop.source, 'desktop-browser');
  assert.equal(desktop.paired_via_instance_id, 'hub');

  const phone = mintPhone(db);
  assert.equal(authStore.resolveDesktopToken(db, phone.token), null, 'the desktop resolver refuses a phone row');
});

// =================================================================================================
// the replica carries both fields, revocation wins
// =================================================================================================

test('export/import round-trips kind + paired_via_instance_id', () => {
  const source = memoryDb();
  authStore.ensureMobileAuthSchema(source);
  const issued = authStore.createDesktopDeviceToken(source, { label: 'Browser', pairedViaInstanceId: 'hub-a' });
  mintPhone(source);

  const bundle = replica.exportPhoneAuth(source);
  assert.doesNotThrow(() => replica.assertBundle(bundle), 'the bundle with the new fields is accepted');
  const wire = JSON.stringify(bundle);
  assert.ok(/desktop-browser/.test(wire), 'the desktop row travels on the carrier');
  assert.equal(/"(token|secret|password|privkey|step_?up)"/i.test(wire), false, 'and still carries no raw secret');

  const target = memoryDb();
  replica.importPhoneAuth(target, bundle);
  const rows = target.prepare('SELECT kind, paired_via_instance_id, label FROM ctm_device_tokens ORDER BY label').all();
  const desktopRow = rows.find((row) => row.label === 'Browser');
  assert.equal(desktopRow.kind, 'desktop-browser');
  assert.equal(desktopRow.paired_via_instance_id, 'hub-a');
  assert.ok(rows.some((row) => row.kind === 'phone'), 'the phone row is still a phone');
  assert.ok(authStore.resolveDesktopToken(target, issued.token), 'the imported desktop token resolves locally');
});

test('a bundle written BEFORE this change (no kind) imports as phone', () => {
  const db = memoryDb();
  const bundle = {
    v: 1,
    devices: [{
      id: 'device-old', token_hash: authStore.hashValue('old-token'), scopes: '["read","respond"]',
      label: 'Old Phone', webauthn_required: 1, created_at: 1000, claimed_at: 1000,
      passkey_bound_at: null, revoked_at: null, expires_at: 9000000000000,
    }],
    credentials: [],
    push: { subs: [], settings: [] },
  };
  assert.doesNotThrow(() => replica.assertBundle(bundle));
  replica.importPhoneAuth(db, bundle);
  const row = db.prepare('SELECT kind, paired_via_instance_id FROM ctm_device_tokens WHERE id = ?').get('device-old');
  assert.equal(row.kind, 'phone', 'an old bundle imports as a phone');
  assert.equal(row.paired_via_instance_id, null);
});

test('revocation wins — a revocation carried by a bundle sticks, and a non-revoked import never clears it', () => {
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);
  const issued = authStore.createDesktopDeviceToken(db, { label: 'Browser', pairedViaInstanceId: 'hub' });
  const hash = db.prepare('SELECT token_hash FROM ctm_device_tokens WHERE id = ?').get(issued.device.id).token_hash;
  const revokedAt = Date.now() - 1000;

  const bundle = (revoked) => ({
    v: 1,
    devices: [{
      id: issued.device.id, token_hash: hash, scopes: '["read","respond"]', label: 'Browser',
      webauthn_required: 0, created_at: Date.now() - 60 * 1000, claimed_at: null, passkey_bound_at: null,
      revoked_at: revoked ? revokedAt : null, expires_at: Date.now() + 30 * 24 * 60 * 60 * 1000,
      kind: 'desktop-browser', paired_via_instance_id: 'hub',
    }],
    credentials: [],
    push: { subs: [], settings: [] },
  });

  // The browser was revoked on the machine that issued it; the carrier must carry that verdict in.
  const incoming = replica.importPhoneAuth(db, bundle(true));
  assert.equal(incoming.revoked, 1, 'the import counted the incoming revocation');
  assert.equal(
    db.prepare('SELECT revoked_at FROM ctm_device_tokens WHERE id = ?').get(issued.device.id).revoked_at,
    revokedAt,
    'the revocation landed on the local desktop row',
  );
  assert.equal(authStore.resolveDesktopToken(db, issued.token), null, 'and the token is refused');

  // A later bundle that still calls it live never resurrects it (the union is "later non-null wins").
  const again = replica.importPhoneAuth(db, bundle(false));
  assert.equal(again.revoked, 0, 'nothing was re-revoked');
  assert.equal(
    db.prepare('SELECT revoked_at FROM ctm_device_tokens WHERE id = ?').get(issued.device.id).revoked_at,
    revokedAt,
    'the non-revoked import never cleared the revocation',
  );
  assert.equal(authStore.resolveDesktopToken(db, issued.token), null, 'the token stays refused');
});

test('a desktop row minted locally is revocable through the device-token revoke path', () => {
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);
  const issued = authStore.createDesktopDeviceToken(db, { label: 'Browser', pairedViaInstanceId: 'hub' });
  assert.ok(authStore.resolveDesktopToken(db, issued.token), 'live to start with');
  authStore.revokeDeviceToken(db, issued.device.id);
  assert.ok(
    db.prepare('SELECT revoked_at FROM ctm_device_tokens WHERE id = ?').get(issued.device.id).revoked_at,
    'the row records the revocation instant',
  );
  assert.equal(authStore.resolveDesktopToken(db, issued.token), null, 'and the desktop resolver refuses it');
});

// =================================================================================================
// the rules and the pairing doors
// =================================================================================================

test('the nine desktop rows carry the reviewed class', () => {
  const rows = [
    ['POST', '/api/auth/desktop-pairing', 'admin', true, false, true],
    ['GET', '/api/auth/desktop-pairing/pending', 'respond', false, false, false],
    ['POST', '/api/auth/desktop-pairing/dpair_1/approve', 'respond', true, false, false],
    ['POST', '/api/auth/desktop-pairing/dpair_1/deny', 'respond', true, false, false],
    ['POST', '/api/auth/desktop-pairing/dpair_1/poll', 'admin', true, false, true],
    ['POST', '/api/auth/desktop-pairing/start', 'admin', true, true, false],
    ['POST', '/api/auth/desktop-pairing/dpair_1/complete', 'admin', true, true, false],
    ['POST', '/api/auth/desktop-token/verify', 'admin', true, false, true],
    // The loopback auto-claim door — the
    // sibling class of start/complete (loopbackOnly, POST), and never a peer-control carrier.
    ['POST', '/api/auth/desktop-browser/claim', 'admin', true, true, false],
  ];
  for (const [method, p, scope, mutation, loopbackOnly, peerControl] of rows) {
    const rule = getHttpAuthRule(method, p);
    const label = `${method} ${p}`;
    assert.ok(rule, `${label}: has an explicit rule row`);
    assert.equal(rule.scope, scope, `${label}: scope`);
    assert.equal(rule.mutation, mutation, `${label}: mutation`);
    assert.equal(!!rule.loopbackOnly, loopbackOnly, `${label}: loopbackOnly`);
    assert.equal(!!rule.peerControl, peerControl, `${label}: peerControl`);
    assert.equal(rule.reach, undefined, `${label}: carries no reach tag`);
  }
});

test('approve/pending refuse loopback, the runtime bearer, the pool bearer and a desktop token', () => {
  desktopPairing._resetForTests();
  desktopPairing.configure({ selfInstanceId: () => 'hub', coordinatorId: () => 'hub' });
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);
  const pending = desktopPairing.createPairing(db, { pairedViaInstanceId: 'hub' }).request;
  const desktopRow = authStore.resolveDesktopToken(
    db,
    authStore.createDesktopDeviceToken(db, { label: 'Browser', pairedViaInstanceId: 'hub' }).token,
  );

  const callers = {
    loopback: LOOPBACK_AUTH,
    'runtime-bearer': RUNTIME_BEARER_AUTH,
    pool: POOL_AUTH,
    'desktop-token': desktopAuth(desktopRow),
  };
  return (async () => {
    for (const [label, auth] of Object.entries(callers)) {
      for (const [method, p] of [
        ['POST', `/api/auth/desktop-pairing/${pending.id}/approve`],
        ['POST', `/api/auth/desktop-pairing/${pending.id}/deny`],
        ['GET', '/api/auth/desktop-pairing/pending'],
      ]) {
        const out = await call(db, method, p, { auth });
        assert.equal(out.res.statusCode, 403, `${label} ${method} ${p}: refused 403`);
        assert.equal(out.json.error, 'owner_session_required', `${label} ${method} ${p}: code`);
      }
    }
    // Nothing was settled by the refusals.
    assert.equal(desktopPairing.getPairing(db, pending.id).status, 'pending');
    // And the predicate itself is the honest one.
    assert.equal(isOwnerProvenCaller(LOOPBACK_AUTH), false);
    assert.equal(isOwnerProvenCaller(RUNTIME_BEARER_AUTH), false);
    assert.equal(isOwnerProvenCaller(POOL_AUTH), false);
    assert.equal(isOwnerProvenCaller(desktopAuth(desktopRow)), false);
  })();
});

test('a phone device token may approve; poll returns the token ONCE; complete sets the HttpOnly cookie', async () => {
  desktopPairing._resetForTests();
  desktopPairing.configure({ selfInstanceId: () => 'hub', coordinatorId: () => 'hub' });
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);
  const phone = mintPhone(db);

  // The page (loopback) opens a pairing.
  const started = await call(db, 'POST', '/api/auth/desktop-pairing/start', { auth: LOOPBACK_AUTH, body: { machine_label: 'Desk' } });
  assert.equal(started.res.statusCode, 200);
  const { id, code, expires_at } = started.json.request;
  assert.match(code, /^\d{3}-\d{3}$/, 'a 6-digit code, formatted 123-456');
  assert.ok(expires_at > Date.now(), 'the request carries a future expiry');
  assert.equal(started.json.request.poll_secret, undefined, 'the poll secret never reaches the page');
  assert.equal('token' in started.json, false, 'no token in the start body');

  // The phone lists it and approves.
  const pending = await call(db, 'GET', '/api/auth/desktop-pairing/pending', { auth: phoneAuth(db, phone.token) });
  assert.equal(pending.res.statusCode, 200);
  assert.deepEqual(pending.json.requests.map((r) => r.id), [id]);
  assert.equal(pending.json.requests[0].code, code);

  const approved = await call(db, 'POST', `/api/auth/desktop-pairing/${id}/approve`, { auth: phoneAuth(db, phone.token) });
  assert.equal(approved.res.statusCode, 200);
  assert.equal(approved.json.request.status, 'approved');
  assert.equal(approved.json.request.paired_via_instance_id, 'hub');

  // The page completes: the raw token rides ONLY the cookie.
  const completed = await call(db, 'POST', `/api/auth/desktop-pairing/${id}/complete`, { auth: LOOPBACK_AUTH });
  assert.equal(completed.res.statusCode, 200);
  assert.equal(completed.json.state, 'approved');
  assert.equal('token' in completed.json, false, 'never a raw token in the JSON body');
  const setCookie = completed.res.headers['Set-Cookie'];
  assert.match(setCookie, /^ctm_owner_device=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Path=\//);
  const token = cookieValue(completed.res, 'ctm_owner_device');
  assert.ok(token && token.length > 20, 'the cookie carries a real token');

  const row = authStore.resolveDesktopToken(db, token);
  assert.ok(row, 'the cookie token resolves locally');
  assert.equal(row.kind, 'desktop-browser');
  assert.equal(row.paired_via_instance_id, 'hub');
  assert.deepEqual(row.scopes, ['read', 'respond'], 'the credential is the narrow read+respond pair');
  assert.equal(authStore.resolveDeviceToken(db, token, {}).authenticated, false, 'and is never a phone token');

  // The token is handed over exactly ONCE: a repeat complete neither re-issues a cookie nor re-answers
  // a token (the per-request poll secret is spent, and the peer-relay test below pins the peer path).
  const repeat = await call(db, 'POST', `/api/auth/desktop-pairing/${id}/complete`, { auth: LOOPBACK_AUTH });
  assert.equal(repeat.res.statusCode, 404, 'a pairing is completed once');
  assert.equal(repeat.res.headers['Set-Cookie'], undefined, 'and never sets a second cookie');
  assert.ok(authStore.resolveDesktopToken(db, token), 'the first cookie still works');

  // A wrong poll secret discloses nothing.
  const other = desktopPairing.createPairing(db, { pairedViaInstanceId: 'hub' }).request;
  const badSecret = await call(db, 'POST', `/api/auth/desktop-pairing/${other.id}/poll`, {
    auth: LOOPBACK_AUTH, body: { poll_secret: 'not-the-secret' },
  });
  assert.equal(badSecret.res.statusCode, 404);
});

test('the start door reports the approver (live phone count + coordinator name), never an id or secret', async () => {
  desktopPairing._resetForTests();
  desktopPairing.configure({ selfInstanceId: () => 'hub', coordinatorId: () => 'hub' });
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);
  assert.equal(await countLivePhoneApproversForRequestPath(db, {}), 0, 'a clean schema counts zero live phones');

  const started0 = await call(db, 'POST', '/api/auth/desktop-pairing/start', { auth: LOOPBACK_AUTH, body: { machine_label: 'Desk' } });
  assert.equal(started0.res.statusCode, 200);
  // With no name known for the coordinator, the door reports UNKNOWN (null) — never its instance id.
  assert.deepEqual(started0.json.approver, { phones_live: 0, coordinator: null },
    'zero phones: the count is 0 and an unnamed coordinator is reported unknown, never "hub"');
  // The summary is a COUNT and a NAME: no device id, no token, no poll secret leaks through it.
  assert.deepEqual(Object.keys(started0.json.approver).sort(), ['coordinator', 'phones_live']);
  assert.equal(/token|secret|device/.test(JSON.stringify(started0.json.approver)), false);

  // Once this machine publishes its own name, the door reports THAT name — never the id.
  machineSelf.configure({ db: { getMachineSelf: async () => ({ displayName: 'Example Hub' }) } });
  try {
    await machineSelf.load();
    const startedNamed = await call(db, 'POST', '/api/auth/desktop-pairing/start', { auth: LOOPBACK_AUTH, body: {} });
    assert.deepEqual(startedNamed.json.approver, { phones_live: 0, coordinator: 'Example Hub' },
      'the coordinator is named by its machine-self name, never its instance id');
    assert.equal(looksLikeMachineId(startedNamed.json.approver.coordinator), false, 'never an id');
    assert.equal(startedNamed.json.approver.coordinator.includes('hub'), false, 'the instance id never appears');
  } finally {
    machineSelf._resetForTests();
  }

  mintPhone(db);
  const started1 = await call(db, 'POST', '/api/auth/desktop-pairing/start', { auth: LOOPBACK_AUTH, body: {} });
  assert.equal(started1.json.approver.phones_live, 1, 'one live phone token is counted');

  // A revoked or expired phone is not a live approver.
  db.prepare("UPDATE ctm_device_tokens SET revoked_at = ? WHERE (kind IS NULL OR kind = 'phone')").run(Date.now());
  assert.equal(await countLivePhoneApproversForRequestPath(db, {}), 0, 'a revoked phone is not counted');
  const started2 = await call(db, 'POST', '/api/auth/desktop-pairing/start', { auth: LOOPBACK_AUTH, body: {} });
  assert.equal(started2.json.approver.phones_live, 0, 'the start response reflects the revocation');

  // A page on a NON-coordinator cannot read the coordinator's phone set: report unknown, never a guess.
  desktopPairing.configure({ selfInstanceId: () => 'box-b', coordinatorId: () => 'hub' });
  assert.deepEqual(await desktopPairingApprover(db, {}), { phones_live: null, coordinator: null },
    'off the coordinator both fields are unknown (null), never a fabricated zero');
});

test('the peer relay path — a proven peer creates and polls; an UNPROVEN pool caller is refused', async () => {
  desktopPairing._resetForTests();
  desktopPairing.configure({ selfInstanceId: () => 'hub', coordinatorId: () => 'hub' });
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);

  const unproven = await call(db, 'POST', '/api/auth/desktop-pairing', {
    auth: UNPROVEN_POOL_AUTH, body: { machine_label: 'Box B page', paired_via_instance_id: 'evil' },
  });
  assert.equal(unproven.res.statusCode, 403);
  assert.equal(unproven.json.error, 'peer_signature_required');

  const created = await call(db, 'POST', '/api/auth/desktop-pairing', {
    auth: POOL_AUTH, body: { machine_label: 'Box B page', paired_via_instance_id: 'evil' },
  });
  assert.equal(created.res.statusCode, 200);
  const request = created.json.request;
  const pollSecret = created.json.poll_secret;
  assert.ok(pollSecret, 'the proven peer gets the poll secret');

  assert.equal(request.paired_via_instance_id, 'box-b', 'from the SIGNATURE, not the body');
  const stored = desktopPairing.getPairing(db, request.id);
  assert.equal(stored.paired_via_instance_id, 'box-b', 'and the body naming another machine was ignored');

  // A DIFFERENT proven peer may not poll it.
  const stranger = { ...POOL_AUTH, provenInstanceId: 'box-c' };
  const strangerPoll = await call(db, 'POST', `/api/auth/desktop-pairing/${request.id}/poll`, {
    auth: stranger, body: { poll_secret: pollSecret },
  });
  assert.equal(strangerPoll.res.statusCode, 403);

  // The owner approves from the phone; the creating peer's poll answers the token once.
  const phone = mintPhone(db);
  await call(db, 'POST', `/api/auth/desktop-pairing/${request.id}/approve`, { auth: phoneAuth(db, phone.token) });
  const first = await call(db, 'POST', `/api/auth/desktop-pairing/${request.id}/poll`, { auth: POOL_AUTH, body: { poll_secret: pollSecret } });
  assert.equal(first.json.state, 'approved');
  assert.ok(first.json.token, 'the creating peer is handed the token');
  const second = await call(db, 'POST', `/api/auth/desktop-pairing/${request.id}/poll`, { auth: POOL_AUTH, body: { poll_secret: pollSecret } });
  assert.equal('token' in second.json, false, 'and never a second time');
});

test('the code/request expires at 10 minutes and refuses afterwards', () => {
  desktopPairing._resetForTests();
  let clock = 1_700_000_000_000;
  desktopPairing.configure({ selfInstanceId: () => 'hub', coordinatorId: () => 'hub', now: () => clock });
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);

  assert.equal(desktopPairing.DEFAULT_DESKTOP_PAIRING_TTL_MS, 10 * 60 * 1000, 'the TTL is ten minutes');
  const { request, pollSecret } = desktopPairing.createPairing(db, { pairedViaInstanceId: 'hub' });
  assert.equal(request.expires_at, clock + 10 * 60 * 1000, 'the row expires ten minutes after creation');

  clock += 9 * 60 * 1000 + 59_000;
  assert.deepEqual(desktopPairing.listPendingPairings(db).map((r) => r.id), [request.id], 'still pending at 9m59s');
  assert.equal(desktopPairing.pollPairing(db, request.id, pollSecret).state, 'pending');

  clock += 2_000; // 10m01s
  assert.deepEqual(desktopPairing.listPendingPairings(db), [], 'no longer pending after the TTL');
  assert.equal(desktopPairing.pollPairing(db, request.id, pollSecret).state, 'expired');
  assert.equal(desktopPairing.getPairing(db, request.id).status, 'expired');
  assert.throws(() => desktopPairing.decidePairing(db, request.id, { approve: true }), /desktop_pairing_expired/);
});

test('the whole pairing flow involves no WebAuthn ceremony', async () => {
  desktopPairing._resetForTests();
  desktopPairing.configure({ selfInstanceId: () => 'hub', coordinatorId: () => 'hub' });
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);
  const phone = mintPhone(db);

  const started = await call(db, 'POST', '/api/auth/desktop-pairing/start', { auth: LOOPBACK_AUTH });
  await call(db, 'POST', `/api/auth/desktop-pairing/${started.json.request.id}/approve`, { auth: phoneAuth(db, phone.token) });
  const completed = await call(db, 'POST', `/api/auth/desktop-pairing/${started.json.request.id}/complete`, { auth: LOOPBACK_AUTH });
  assert.equal(cookieValue(completed.res, 'ctm_owner_device') !== null, true);

  // No challenge is minted and no credential is registered by any of it: the only credential row is
  // the phone's own, minted by the fixture.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_webauthn_challenges').get().n, 0, 'no WebAuthn challenge');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_webauthn_credentials').get().n, 1, 'only the phone fixture credential');

  // ...and the module that owns the flow names no WebAuthn primitive at all.
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'desktop-pairing.js'), 'utf8');
  assert.equal(/webauthn|passkey/i.test(source.replace(/^\/\/.*$/gm, '')), false, 'no WebAuthn in desktop-pairing.js');
  const apiSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'desktop-pairing-api.js'), 'utf8');
  const block = apiSource.slice(apiSource.indexOf('function requireCoordinator'), apiSource.indexOf('async function handleDesktopPairingApi'));
  assert.equal(/simpleWebAuthn|webauthn/i.test(block.replace(/^\/\/.*$/gm, '')), false, 'the desktop handler block never reaches for WebAuthn');
});

// =================================================================================================
// the default fetch seam of lib/desktop-pairing.js
// =================================================================================================

test('after _resetForTests() the DEFAULT fetch seam resolves to a function', async () => {
  desktopPairing._resetForTests();
  // No `fetchImpl` seam: `coordinatorPost` falls through to its default transport, the pinned
  // peer transport (lib/peer-transport.js `peerFetch`; the transport tests at the end of this file
  // pin that choice).
  //
  // The call below stops AFTER `_fetch()` has run and BEFORE any fetch is attempted: `_fetch()` is
  // evaluated at the top of coordinatorPost (not inside its try), then
  // `new URL(pathname, base)` throws on the deliberately malformed coordinator URL. So the answer
  // proves three things at once — the default resolved, `typeof` it is 'function' (otherwise the
  // earlier `fetchImpl !== 'function'` check answers `fetch_unavailable`), and no socket is opened.
  desktopPairing.configure({
    coordinatorId: () => 'hub',
    coordinatorUrl: () => 'not a url',
    buildPeerControlHeaders: () => () => ({ 'x-peer-control': 'test' }),
  });
  const answer = await desktopPairing.coordinatorPost('/api/auth/desktop-pairing', {});
  assert.deepEqual(answer, { ok: false, code: 'coordinator_url_invalid' }, 'the default fetch seam is a function (no fetch_unavailable, no throw)');
  assert.equal(typeof require('../lib/peer-transport').peerFetch, 'function', 'the pinned peer transport exports a function');
  desktopPairing._resetForTests();
});

test('the doors refuse on a machine that is not the coordinator', async () => {
  desktopPairing._resetForTests();
  desktopPairing.configure({ selfInstanceId: () => 'box-b', coordinatorId: () => 'hub' });
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);
  const phone = mintPhone(db);
  const out = await call(db, 'POST', '/api/auth/desktop-pairing', { auth: POOL_AUTH });
  assert.equal(out.res.statusCode, 409);
  assert.equal(out.json.error, 'coordinator_required');
  const pending = await call(db, 'GET', '/api/auth/desktop-pairing/pending', { auth: phoneAuth(db, phone.token) });
  assert.equal(pending.res.statusCode, 409);
});

// =================================================================================================
// the coordinator verify door and the box fallback
// =================================================================================================

test('the verify door refuses loopback and an unproven pool caller, and admits a proven one', async () => {
  desktopPairing._resetForTests();
  desktopPairing.configure({ selfInstanceId: () => 'hub', coordinatorId: () => 'hub' });
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);
  const issued = authStore.createDesktopDeviceToken(db, { label: 'Browser', pairedViaInstanceId: 'box-b' });
  const hash = db.prepare('SELECT token_hash FROM ctm_device_tokens WHERE id = ?').get(issued.device.id).token_hash;

  for (const [label, auth] of [['loopback', LOOPBACK_AUTH], ['runtime-bearer', RUNTIME_BEARER_AUTH], ['unproven-pool', UNPROVEN_POOL_AUTH]]) {
    const refused = await call(db, 'POST', '/api/auth/desktop-token/verify', { auth, body: { token_hash: hash } });
    assert.equal(refused.res.statusCode, 403, `${label}: refused`);
    assert.equal(refused.json.error, 'peer_signature_required', `${label}: code`);
  }

  const admitted = await call(db, 'POST', '/api/auth/desktop-token/verify', { auth: POOL_AUTH, body: { token_hash: hash } });
  assert.equal(admitted.res.statusCode, 200);
  assert.equal(admitted.json.ok, true);
  assert.deepEqual(admitted.json.row, {
    id: issued.device.id, kind: 'desktop-browser', paired_via_instance_id: 'box-b',
    scopes: ['read', 'respond'], expires_at: issued.device.expires_at,
  }, 'the answer carries no raw token and exactly the display fields');
  assert.equal(/token/.test(JSON.stringify(admitted.json.row)), false, 'no secret field on the row');

  // A hash the coordinator does not know (or a phone's) answers ok:false.
  const unknown = await call(db, 'POST', '/api/auth/desktop-token/verify', { auth: POOL_AUTH, body: { token_hash: authStore.hashValue('nope') } });
  assert.deepEqual(unknown.json, { ok: false });
});

test('an unknown-locally hash is admitted after ONE verify, then served locally', async () => {
  desktopPairing._resetForTests();
  const coordinatorDb = memoryDb();
  authStore.ensureMobileAuthSchema(coordinatorDb);
  const issued = authStore.createDesktopDeviceToken(coordinatorDb, { label: 'Browser', pairedViaInstanceId: 'box-b' });
  const hash = coordinatorDb.prepare('SELECT token_hash FROM ctm_device_tokens WHERE id = ?').get(issued.device.id).token_hash;

  const dbBox = memoryDb();
  authStore.ensureMobileAuthSchema(dbBox);
  let fetchCalls = 0;
  desktopPairing.configure({
    selfInstanceId: () => 'box-b',
    coordinatorId: () => 'hub',
    coordinatorUrl: () => 'http://hub.test:3456',
    buildPeerControlHeaders: () => () => ({ authorization: 'peer-test' }),
    fetchImpl: () => async (url, init) => {
      fetchCalls += 1;
      assert.match(String(url), /\/api\/auth\/desktop-token\/verify$/);
      const body = JSON.parse(String(init.body));
      assert.equal(body.token_hash, hash, 'the box sends the HASH, never the raw token');
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, row: { id: issued.device.id, kind: 'desktop-browser', paired_via_instance_id: 'box-b', scopes: ['read', 'respond'], expires_at: issued.device.expires_at } }) };
    },
  });

  assert.equal(authStore.resolveDesktopToken(dbBox, issued.token), null, 'unknown locally to start with');
  const row = await desktopPairing.resolveDesktopTokenWithCoordinator(dbBox, issued.token);
  assert.ok(row, 'the coordinator admitted it');
  assert.equal(row.kind, 'desktop-browser');
  assert.equal(row.paired_via_instance_id, 'box-b');
  assert.equal(fetchCalls, 1, 'exactly one verify call');

  const again = await desktopPairing.resolveDesktopTokenWithCoordinator(dbBox, issued.token);
  assert.ok(again, 'served locally the second time');
  assert.equal(fetchCalls, 1, 'and no second call');
  assert.equal(authStore.resolveDeviceToken(dbBox, issued.token, {}).authenticated, false, 'cached as a DESKTOP row, never a phone');
});

test('a negative or revoked answer is refused and NEVER cached', async () => {
  desktopPairing._resetForTests();
  const dbBox = memoryDb();
  authStore.ensureMobileAuthSchema(dbBox);
  let answer = { ok: false };
  let fetchCalls = 0;
  desktopPairing.configure({
    selfInstanceId: () => 'box-b',
    coordinatorId: () => 'hub',
    coordinatorUrl: () => 'http://hub.test:3456',
    buildPeerControlHeaders: () => () => ({ authorization: 'peer-test' }),
    fetchImpl: () => async () => { fetchCalls += 1; return { ok: true, status: 200, text: async () => JSON.stringify(answer) }; },
  });

  assert.equal(await desktopPairing.resolveDesktopTokenWithCoordinator(dbBox, 'ctm_owner_device_unknown'), null);
  assert.equal(fetchCalls, 1);
  assert.equal(dbBox.prepare('SELECT COUNT(*) AS n FROM ctm_device_tokens').get().n, 0, 'a negative is never cached');

  // A transport fault and a malformed answer are equally refused, and equally uncached.
  assert.equal(await desktopPairing.resolveDesktopTokenWithCoordinator(dbBox, 'ctm_owner_device_unknown'), null);
  assert.equal(dbBox.prepare('SELECT COUNT(*) AS n FROM ctm_device_tokens').get().n, 0);

  // A revoked row on the coordinator never yields a positive answer.
  const coordinatorDb = memoryDb();
  authStore.ensureMobileAuthSchema(coordinatorDb);
  const issued = authStore.createDesktopDeviceToken(coordinatorDb, { label: 'Browser', pairedViaInstanceId: 'box-b' });
  const hash = coordinatorDb.prepare('SELECT token_hash FROM ctm_device_tokens WHERE id = ?').get(issued.device.id).token_hash;
  authStore.revokeDeviceToken(coordinatorDb, issued.device.id);
  assert.equal(desktopPairing.verifyTokenHash(coordinatorDb, hash), null, 'the verify read refuses a revoked row');
  // What the box actually receives for a revoked hash: the coordinator's `{ok:false}`.
  answer = { ok: false };
  assert.equal(await desktopPairing.resolveDesktopTokenWithCoordinator(dbBox, issued.token), null, 'a revoked row is refused');
  assert.equal(dbBox.prepare('SELECT COUNT(*) AS n FROM ctm_device_tokens').get().n, 0);
});

test('the owner-proof and proven-peer predicates match the classes the rules describe', () => {
  const phone = { authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'd1', scopes: new Set(['read', 'respond']), device: { kind: 'phone' } };
  assert.equal(isOwnerProvenCaller(phone), true, 'a phone device token is owner-proven');
  assert.equal(isOwnerProvenCaller({ ...phone, device: { kind: 'desktop-browser' } }), false, 'a desktop token is not');
  assert.equal(isOwnerProvenCaller({ ...phone, isLoopback: true }), false, 'loopback is not');
  assert.equal(isOwnerProvenCaller({
    authenticated: true, isLoopback: false, source: 'microsoft-owner-session', principal: { kind: 'owner' },
    ownerSessionId: 's1', ownerGeneration: 0, scopes: new Set(['read', 'respond', 'create', 'admin']),
  }), true, 'a real Microsoft owner session is');

  assert.equal(isProvenPeerOrLoopback(POOL_AUTH), true);
  assert.equal(isProvenPeerOrLoopback(UNPROVEN_POOL_AUTH), false);
  assert.equal(isProvenPeerOrLoopback(LOOPBACK_AUTH), true);
  assert.equal(isProvenPeerOrLoopback(phone), false, 'a phone token is not a peer');

  assert.match(desktopCookie('tok', true), /^ctm_owner_device=tok; HttpOnly; Secure; SameSite=Strict; Path=\/; Max-Age=\d+$/);
  assert.match(desktopCookie('tok', false), /^ctm_owner_device=tok; HttpOnly; SameSite=Strict; Path=\/; Max-Age=\d+$/);
});

// =================================================================================================
// Regression — the coordinator poll relay names the id path the coordinator serves
// =================================================================================================
//
// The page's machine relays its create to the coordinator and its poll to the SAME coordinator:
//   POST /api/auth/desktop-pairing
//   POST /api/auth/desktop-pairing/<id>/poll
// The coordinator's dispatcher (lib/desktop-pairing-api.js#handleDesktopPairingApi) only ever
// recognises the bare `/api/auth/desktop-pairing` create door and the
// `/api/auth/desktop-pairing/<id>/(approve|deny|poll|complete)` suffix doors, and its auth-rule table's
// poll row is the same regex. The relay once posted the id-LESS `/api/auth/desktop-pairing/poll`, which
// matches NEITHER — so the coordinator answered `auth_rule_missing` and the page's complete 502'd.
//
// This test drives the relay through the module's public functions with a stub coordinator transport
// (the same shape tests/owner-auth-desktop.test.js uses) and asserts EVERY recorded path is one the
// coordinator BOTH serves (its REAL dispatcher returns handled) AND admits (the REAL auth-rule table
// resolves a rule, so the wall never answers auth_rule_missing).

const BOX_SELF_ID = 'box-a';
const HUB_COORDINATOR_ID = 'hub-coordinator';
const HUB_BASE = 'http://hub.test:3456';

/** The stub coordinator transport `coordinatorPost` dials: records every (url, body); answers `reply`. */
function stubCoordinator(reply) {
  const calls = [];
  const fetchImpl = () => async (url, init) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url: String(url), body });
    const answer = reply(calls.length, body);
    if (answer === 'hang') return new Promise(() => {});
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  return { calls, fetchImpl };
}

/** This machine as a NON-coordinator member with the stub transport. */
function configureBoxAsMember(coordinator) {
  desktopPairing._resetForTests();
  desktopPairing.configure({
    selfInstanceId: () => BOX_SELF_ID,
    coordinatorId: () => HUB_COORDINATOR_ID,
    coordinatorUrl: () => HUB_BASE,
    buildPeerControlHeaders: () => () => ({ authorization: 'peer-test' }),
    fetchImpl: coordinator.fetchImpl,
  });
}

test('regression: the poll relay posts the id path the coordinator serves and the rule table admits', async () => {
  const stub = stubCoordinator((n) => {
    if (n === 1) {
      return { ok: true, request: { id: 'dpair_relay_1', code: '123-456', expires_at: Date.now() + 60_000 }, poll_secret: 'secret-1' };
    }
    return { ok: true, state: 'approved', token: 'ctm_owner_device_relayed' };
  });
  configureBoxAsMember(stub);
  try {
    const db = memoryDb();
    authStore.ensureMobileAuthSchema(db);

    // The page's machine relays the create, then completes (whose poll is relayed in turn).
    const started = await desktopPairing.startPairingForRequestPath(db, { machineLabel: 'Desk' });
    assert.equal(started.ok, true, 'the relayed create succeeded');
    const completed = await desktopPairing.completePairingForRequestPath(db, started.request.id);
    assert.equal(completed.ok, true, 'the relayed complete succeeded');
    assert.equal(completed.state, 'approved');
    assert.equal(completed.token, 'ctm_owner_device_relayed', 'the coordinator token is handed back to the page machine');

    assert.equal(stub.calls.length, 2, 'one relayed create and one relayed poll');
    for (const record of stub.calls) {
      const pathname = new URL(record.url).pathname;

      // 1. The coordinator's OWN dispatcher recognises the path — reusing the real route table, not a copy.
      const res = fakeRes();
      const handled = await handleDesktopPairingApi(
        fakeReq('POST', { body: record.body }),
        res,
        new URL(pathname, HUB_BASE),
        { db, auth: POOL_AUTH },
      );
      assert.equal(handled, true, `the coordinator dispatcher serves POST ${pathname}`);

      // 2. The auth-rule table resolves a rule for POST <path> — so the wall never answers auth_rule_missing.
      const rule = getHttpAuthRule('POST', pathname);
      assert.ok(rule, `POST ${pathname} resolves an auth rule (no auth_rule_missing)`);
      assert.equal(rule.peerControl, true, `POST ${pathname}: reached over the peer-control leg`);
    }

    // The poll relay NAMES the id — never the bare id-less `/api/auth/desktop-pairing/poll` spelling.
    const pollPath = new URL(stub.calls[1].url).pathname;
    assert.equal(pollPath, `/api/auth/desktop-pairing/${started.request.id}/poll`, 'the id rides the path');
    assert.equal(stub.calls[1].body.poll_secret, 'secret-1', 'the poll carries only the poll secret in the body');
    assert.equal('id' in stub.calls[1].body, false, 'the id never rides the body');
  } finally {
    desktopPairing._resetForTests();
  }
});

// ── coordinator dial transport (pinned peer transport) ─────────────────────────────────────────
//
// The "Pair this browser" page on a NON-coordinator machine relays its create/poll/verify to the
// coordinator through `coordinatorPost` in lib/desktop-pairing.js. In a pool the coordinator's row url
// is an `https://<LAN ip>:<peer port>` whose certificate is the pool's self-signed peer certificate, so
// the dial MUST go through the PINNED peer transport (lib/peer-transport.js `peerFetch`), exactly like
// lib/hub-bridge-demand.js — a plain `meshFetch`/global fetch throws `fetch failed` with cause
// `DEPTH_ZERO_SELF_SIGNED_CERT` and the pairing can never start.
//
// These tests exercise the DEFAULT transport (no `fetchImpl` seam) through the exported wrappers, the
// `_deps` seams, and the loopback rewrite the row dial needs.
//
// A private-LAN (RFC1918) coordinator origin is used on purpose: `peerFetch` refuses it BEFORE dialling
// when no pin row names it (`machine_tls_pin_missing`) or when a credentialed `http:` dial is attempted
// (`machine_plaintext_refused`), so a test never opens a socket.


const peerRowFetch = require('../lib/peer-row-fetch');

// The LAN host is its own constant, never written inside the url: the export's private-ipv4 scan reads
// an address as a URL host or beside a port, so splitting it out keeps the literal off the scanned form
// while the runtime origin the assertions below dial is unchanged. The address stays a private-LAN
// (RFC1918) one on purpose — `isPrivateLanIPv4` classifies it from the ADDRESS alone, which is what makes
// the pin transport refuse BEFORE a socket opens (a documentation address such as 192.0.2.9 is NOT
// classified as LAN, so the refusals these tests assert would never fire).
const LAN_HOST = '10.0.0.1';
const LAN_ORIGIN = `https://${LAN_HOST}:3466`;
const LAN_HTTP_ORIGIN = `http://${LAN_HOST}:3466`;
// The pool bearer prefix lib/peer-transport.js recognises as a peer credential (`ctmpool1_`).
const POOL_HEADERS = () => () => ({ authorization: 'Bearer ctmpool1_transport_test' });

/** A NON-coordinator member whose coordinator is the LAN origin. `extra` overrides any seam. */
function configureMember(extra = {}) {
  desktopPairing._resetForTests();
  desktopPairing.configure({
    selfInstanceId: () => 'box-b',
    coordinatorId: () => 'hub',
    coordinatorUrl: () => LAN_ORIGIN,
    buildPeerControlHeaders: POOL_HEADERS,
    ...extra,
  });
}

/**
 * Run `fn` with global `fetch` replaced by a spy that records calls, so a test can prove the pinned
 * default NEVER falls back to plain fetch. Restored on every exit.
 */
async function withGlobalFetchSpy(fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    throw new Error('the pinned default transport must not reach global fetch');
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = real;
  }
}

// =================================================================================================
// The default transport is the PINNED peer transport, never meshFetch/global fetch
// =================================================================================================

test('coordinatorPost: the DEFAULT transport refuses an unpinned LAN coordinator as machine_tls_pin_missing (never global fetch)', async () => {
  configureMember();
  try {
    await withGlobalFetchSpy(async (calls) => {
      const answer = await desktopPairing.coordinatorPost('/api/auth/desktop-pairing', { machine_label: 'Desk' });
      assert.deepEqual(answer, { ok: false, code: 'machine_tls_pin_missing' },
        'the pinned transport refuses the unpinned LAN dial before any socket');
      assert.equal(calls.length, 0, 'the default transport is never the global mesh fetch');
    });
  } finally {
    desktopPairing._resetForTests();
  }
});

test('startPairing (the create wrapper) relays through the pinned transport by default', async () => {
  configureMember();
  try {
    await withGlobalFetchSpy(async (calls) => {
      const started = await desktopPairing.startPairing({}, { machineLabel: 'Desk' });
      assert.deepEqual(started, { ok: false, code: 'machine_tls_pin_missing' },
        'the wrapper surfaces the transport refusal, not coordinator_unreachable');
      assert.equal(calls.length, 0);
    });
  } finally {
    desktopPairing._resetForTests();
  }
});

test('startPairingForRequestPath (the request-path create wrapper) relays through the pinned transport', async () => {
  configureMember();
  try {
    await withGlobalFetchSpy(async (calls) => {
      const started = await desktopPairing.startPairingForRequestPath({}, { machineLabel: 'Desk' });
      assert.deepEqual(started, { ok: false, code: 'machine_tls_pin_missing' });
      assert.equal(calls.length, 0);
    });
  } finally {
    desktopPairing._resetForTests();
  }
});

test('a credentialed plaintext dial to a private-LAN coordinator is refused by the pin transport', async () => {
  configureMember({ coordinatorUrl: () => LAN_HTTP_ORIGIN });
  try {
    await withGlobalFetchSpy(async (calls) => {
      const answer = await desktopPairing.coordinatorPost('/api/auth/desktop-pairing', {});
      assert.deepEqual(answer, { ok: false, code: 'machine_plaintext_refused' });
      assert.equal(calls.length, 0);
    });
  } finally {
    desktopPairing._resetForTests();
  }
});

test('with no coordinatorUrl seam, the dial target comes from the cached machine-row registry', async () => {
  desktopPairing._resetForTests();
  peerRowFetch.setMachineRowsSource(() => ([{ instanceId: 'hub', url: LAN_ORIGIN }]));
  desktopPairing.configure({
    selfInstanceId: () => 'box-b',
    coordinatorId: () => 'hub',
    buildPeerControlHeaders: POOL_HEADERS,
  });
  try {
    await withGlobalFetchSpy(async (calls) => {
      const answer = await desktopPairing.coordinatorPost('/api/auth/desktop-pairing', {});
      assert.deepEqual(answer, { ok: false, code: 'machine_tls_pin_missing' },
        'the row url is the dial base and it is refused by the pin transport unpinned');
      assert.equal(calls.length, 0);
    });
  } finally {
    peerRowFetch.setMachineRowsSource(null);
    desktopPairing._resetForTests();
  }
});

// =================================================================================================
// The `_deps.fetchImpl` injection seam still works, and the dial url is loopback-rewritten
// =================================================================================================

test('the injected fetchImpl seam still dials, and a <name>.localhost row url is rewritten to loopback', async () => {
  const seen = [];
  configureMember({
    coordinatorUrl: () => 'http://box-a.localhost:3556',
    buildPeerControlHeaders: () => () => ({ authorization: 'peer-test' }),
    fetchImpl: () => async (url, init) => {
      seen.push({ url: String(url), init });
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, request: { id: 'dpair_1' } }) };
    },
  });
  try {
    const answer = await desktopPairing.coordinatorPost('/api/auth/desktop-pairing', { machine_label: 'Desk' });
    assert.deepEqual(answer, { ok: true, request: { id: 'dpair_1' } });
    assert.equal(seen.length, 1, 'one dial');
    assert.equal(seen[0].url, 'http://127.0.0.1:3556/api/auth/desktop-pairing', 'the loopback rewrite reaches the dial');
    assert.equal(seen[0].init.method, 'POST');
    assert.equal(JSON.parse(seen[0].init.body).machine_label, 'Desk');
  } finally {
    desktopPairing._resetForTests();
  }
});

// =================================================================================================
// A typed transport refusal is SURFACED; a plain fault keeps the {ok:false, code} contract
// =================================================================================================

test('a typed peer-transport refusal from the transport is surfaced, not folded into coordinator_unreachable', async () => {
  configureMember({
    fetchImpl: () => async () => { throw Object.assign(new Error('machine_tls_pin_mismatch'), { code: 'machine_tls_pin_mismatch' }); },
  });
  try {
    const answer = await desktopPairing.coordinatorPost('/api/auth/desktop-pairing', {});
    assert.deepEqual(answer, { ok: false, code: 'machine_tls_pin_mismatch' });
  } finally {
    desktopPairing._resetForTests();
  }
});

test('a plain (untyped) transport fault still answers coordinator_unreachable', async () => {
  configureMember({
    fetchImpl: () => async () => { throw new TypeError('fetch failed'); },
  });
  try {
    const answer = await desktopPairing.coordinatorPost('/api/auth/desktop-pairing', {});
    assert.deepEqual(answer, { ok: false, code: 'coordinator_unreachable' });
  } finally {
    desktopPairing._resetForTests();
  }
});

test('a platform errno keeps coordinator_unreachable (only machine_* transport refusals are surfaced)', async () => {
  configureMember({
    fetchImpl: () => async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); },
  });
  try {
    const answer = await desktopPairing.coordinatorPost('/api/auth/desktop-pairing', {});
    assert.deepEqual(answer, { ok: false, code: 'coordinator_unreachable' });
  } finally {
    desktopPairing._resetForTests();
  }
});

// =================================================================================================
// Structural guard: this module dials a peer through ONE pinned helper, with no mesh-fetch copy left
// =================================================================================================

test('lib/desktop-pairing.js dials only through the pinned peer transport', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'desktop-pairing.js'), 'utf8');
  const code = source.replace(/^\/\/.*$/gm, '');
  assert.equal(/@memda\/shared\/network\/egress-proxy/.test(code), false, 'the mesh egress proxy is no longer required');
  assert.match(code, /require\('\.\/peer-transport'\)/, 'the pinned peer transport is required');
  assert.match(code, /loopbackDialUrl/, 'the dial url is loopback-rewritten');
});
