'use strict';

// The SERVER half of the Secure
// Enclave presence path: the presence-key store, the enrolment that rides the owner-proven approve, the
// one presence-approve URL with its two roles, the revoke door, and the verification grid.
//
// Everything runs against the REAL store, the REAL rule table and the REAL dispatcher, with an
// in-memory sqlite database and synthetic `req`/`res`/auth objects: no port, no data dir, no server.
// The helper itself is injected (`presence-helper.configure({ helperPath, execFile })`, the module's
// only seam — there is deliberately no environment variable that could point CTM at another binary).
//
//   Schema: ctm_presence_keys + the two pairing columns   create stores/ignores the key
//   Phone approve enrols the row's key                    one active key per instance
//   Coordinator role verification                         the owner revoke door
//   The two new rule rows                                 start answers presence
//   Page role signs locally and relays                    off/busy/cancelled
//   The helper reason text                                 the 3x3x3 grid + 200 mutations

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const Database = require('better-sqlite3');

const authStore = require('../lib/mobile-auth-store');
const desktopPairing = require('../lib/desktop-pairing');
const presenceHelper = require('../lib/presence-helper');
const { handleDesktopPairingApi } = require('../lib/desktop-pairing-api');
const { getHttpAuthRule } = require('../lib/auth-rules');

const BOX_ORIGIN = 'http://127.0.0.1:3456';
const SELF = 'hub-0001';

function memoryDb() {
  return new Database(':memory:');
}

// --- synthetic req/res (the same shapes tests/desktop-pairing.test.js drives) -----------------------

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

async function call(db, method, pathname, options = {}) {
  const res = fakeRes();
  // The desktop doors are reached through their OWN dispatcher, which is where the ctx seams
  // (`env`, `notifyDesktopPairing`) live. lib/mobile-auth-api.js calls this same function with
  // `{db, auth, dbModule, offthreadRead}` — the tests below only need the door-level ctx.
  const handled = await handleDesktopPairingApi(
    fakeReq(method, options),
    res,
    new URL(pathname, BOX_ORIGIN),
    { db, auth: options.auth, notifyDesktopPairing: options.notifyDesktopPairing, env: options.env },
  );
  return { handled, res, json: res.body ? JSON.parse(res.body) : null };
}

// --- the injected presence helper ------------------------------------------------------------------

/** A Node-generated P-256 "enclave" key: the fake helper signs with it. */
function nodeP256() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  return { privateKey, publicKey, spki, keyId: presenceHelper.presenceKeyIdFromSpki(spki) };
}

function signWith(key, payload) {
  return crypto.createSign('SHA256').update(payload).sign({ key: key.privateKey, dsaEncoding: 'der' }).toString('base64');
}

/**
 * Install a fake helper. `key` is the Node P-256 key the fake enclave holds; `overrides` lets one test
 * change the answer (cancelled/timeout) or the probe. Returns the recorded calls.
 */
function installHelper(key, overrides = {}) {
  const calls = [];
  presenceHelper._resetForTests();
  presenceHelper.configure({
    helperPath: '/fake/MemdaPresence.app/Contents/MacOS/memda-presence',
    execFile: async (file, args, options = {}) => {
      calls.push({ file, args, options });
      const verb = args[0];
      if (verb === 'probe') {
        const answer = overrides.probe || { ok: true, secure_enclave: true, owner_auth: true, biometry: 'touchid' };
        return { code: 0, stdout: JSON.stringify(answer), stderr: '', error: null, timedOut: false };
      }
      if (verb === 'pubkey') {
        return { code: 0, stdout: JSON.stringify({ ok: true, public_key: key.spki, key_id: key.keyId }), stderr: '', error: null, timedOut: false };
      }
      if (verb === 'sign') {
        if (overrides.sign) return overrides.sign(key, args, options);
        const payload = String(options.input || '');
        return { code: 0, stdout: JSON.stringify({ ok: true, signature: signWith(key, payload), key_id: key.keyId }), stderr: '', error: null, timedOut: false };
      }
      return { code: 1, stdout: '', stderr: 'unknown verb', error: null, timedOut: false };
    },
  });
  return calls;
}

/** The presence path is darwin-gated; every door test runs on the darwin branch only. */
const onDarwin = process.platform === 'darwin';

function selfCoordinator({ now } = {}) {
  desktopPairing._resetForTests();
  desktopPairing.configure({ selfInstanceId: () => SELF, coordinatorId: () => SELF, ...(now ? { now } : {}) });
}

// --- auth-context shapes ---------------------------------------------------------------------------

const LOOPBACK_AUTH = Object.freeze({
  authenticated: true, isLoopback: true, source: 'loopback', scopes: new Set(['read', 'respond', 'create', 'admin']),
});

function poolAuth(instanceId) {
  return {
    authenticated: true, isLoopback: false, source: 'machine-pool', deviceId: `machine-pool-${instanceId}`,
    scopes: new Set(['sync', 'peer-control']), proven: true, provenInstanceId: instanceId,
  };
}

function phoneAuth(db, token) {
  const resolved = authStore.resolveDeviceToken(db, token, {});
  assert.equal(resolved.authenticated, true, 'the fixture minted a usable phone token');
  return {
    authenticated: true, isLoopback: false, source: resolved.source, deviceId: resolved.deviceId,
    scopes: resolved.scopes, device: resolved.device,
  };
}

function mintPhone(db) {
  const claim = authStore.createDeviceClaim(db, { origin: BOX_ORIGIN, label: 'Phone', scopes: ['read', 'respond'], createdBy: 'test' });
  const issued = authStore.finishDeviceClaim(db, {
    claimId: claim.id, secret: claim.secret, rpId: '127.0.0.1', origin: BOX_ORIGIN,
    credential: { id: `cred-${crypto.randomBytes(6).toString('hex')}`, publicKey: Buffer.from('phone-public-key'), counter: 0 },
  });
  return { token: issued.token, deviceId: issued.device.id };
}

function columns(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
}

/** A row shaped exactly like the store returns one (so the verify path rebuilds real bytes). */
function pairingRow(db, id) {
  return db.prepare('SELECT * FROM ctm_desktop_pairings WHERE id = ?').get(id);
}

function presenceKeys(db) {
  return db.prepare('SELECT * FROM ctm_presence_keys ORDER BY enrolled_at').all();
}

// =================================================================================================
// The schema
// =================================================================================================

test('ctm_presence_keys exists with its columns, index and primary key', () => {
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);
  const cols = columns(db, 'ctm_presence_keys');
  for (const name of ['key_id', 'instance_id', 'public_key', 'enrolled_at', 'enrolled_via_pairing_id', 'enrolled_by', 'revoked_at']) {
    assert.ok(cols.has(name), `ctm_presence_keys.${name} exists`);
  }
  const pk = db.prepare('PRAGMA table_info(ctm_presence_keys)').all().filter((row) => row.pk === 1).map((row) => row.name);
  assert.deepEqual(pk, ['key_id'], 'key_id is the primary key');
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'ctm_presence_keys'").all().map((row) => row.name);
  assert.ok(indexes.includes('idx_ctm_presence_keys_instance'), 'the instance lookup index exists');

  const pairingCols = columns(db, 'ctm_desktop_pairings');
  assert.ok(pairingCols.has('presence_public_key'), 'ctm_desktop_pairings.presence_public_key exists');
  assert.ok(pairingCols.has('approved_via'), 'ctm_desktop_pairings.approved_via exists');
});

test('the ensure-only migration adds both pairing columns to a legacy table', () => {
  const db = memoryDb();
  // The pre-change shape of the pairing table, plus one live row.
  db.exec(`
    CREATE TABLE ctm_desktop_pairings (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL,
      poll_secret_hash TEXT NOT NULL,
      machine_label TEXT,
      user_agent TEXT,
      paired_via_instance_id TEXT,
      scopes TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      approved_at INTEGER,
      denied_at INTEGER,
      token_id TEXT,
      token_secret TEXT,
      first_polled_at INTEGER
    );
  `);
  db.prepare(`INSERT INTO ctm_desktop_pairings (id, code, poll_secret_hash, scopes, created_at, expires_at)
    VALUES ('old-1', '000-000', 'h', '["read"]', 1, 2)`).run();

  authStore.ensureMobileAuthSchema(db);

  const cols = columns(db, 'ctm_desktop_pairings');
  assert.ok(cols.has('presence_public_key') && cols.has('approved_via'), 'both columns were added');
  const row = pairingRow(db, 'old-1');
  assert.equal(row.presence_public_key, null, 'a legacy row has no presence key');
  assert.equal(row.approved_via, null, 'and no recorded proof');
});

// =================================================================================================
// Create stores a valid key and ignores an invalid one
// =================================================================================================

test('create stores a valid P-256 key and answers presence_enrolled:false before enrolment', async () => {
  selfCoordinator();
  installHelper(nodeP256());
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);
  const key = nodeP256();

  const created = await call(db, 'POST', '/api/auth/desktop-pairing', {
    auth: LOOPBACK_AUTH, body: { machine_label: 'Desk', presence_public_key: key.spki },
  });
  assert.equal(created.res.statusCode, 200);
  assert.equal(created.json.request.presence_enrolled, false, 'no key is enrolled yet');
  const row = pairingRow(db, created.json.request.id);
  assert.equal(row.presence_public_key, key.spki, 'the offered key is stored verbatim');
  assert.equal(row.paired_via_instance_id, SELF, 'the row belongs to the loopback page machine');
});

test('a garbage, non-P-256 or oversized presence_public_key is ignored, never a failure', async () => {
  selfCoordinator();
  installHelper(nodeP256());
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);
  const p384 = crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64');

  for (const bad of ['not-base64!!', p384, 'x'.repeat(500)]) {
    const created = await call(db, 'POST', '/api/auth/desktop-pairing', {
      auth: LOOPBACK_AUTH, body: { machine_label: 'Desk', presence_public_key: bad },
    });
    assert.equal(created.res.statusCode, 200, `create still succeeds for ${bad.slice(0, 12)}`);
    assert.equal(pairingRow(db, created.json.request.id).presence_public_key, null, 'and stores no key');
  }

  // normalizePresencePublicKey is the same gate in isolation.
  assert.equal(presenceHelper.normalizePresencePublicKey(''), '');
  assert.equal(presenceHelper.normalizePresencePublicKey(p384), '');
  assert.equal(presenceHelper.normalizePresencePublicKey('x'.repeat(500)), '');
});

// =================================================================================================
// Enrolment rides the owner-proven approve and keeps ONE active key
// =================================================================================================

test('a phone approve enrols the row key for its instance, with enrolled_by/approved_via recorded', async () => {
  selfCoordinator();
  installHelper(nodeP256());
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);
  const phone = mintPhone(db);
  const key = nodeP256();

  const created = await call(db, 'POST', '/api/auth/desktop-pairing', {
    auth: LOOPBACK_AUTH, body: { machine_label: 'Desk', presence_public_key: key.spki },
  });
  const id = created.json.request.id;

  const approved = await call(db, 'POST', `/api/auth/desktop-pairing/${id}/approve`, { auth: phoneAuth(db, phone.token) });
  assert.equal(approved.res.statusCode, 200);
  assert.equal(pairingRow(db, id).approved_via, 'phone', 'the row records which proof settled it');

  const keys = presenceKeys(db);
  assert.equal(keys.length, 1, 'exactly one key was enrolled');
  assert.equal(keys[0].key_id, key.keyId);
  assert.equal(keys[0].instance_id, SELF, 'enrolled for the row\'s paired_via');
  assert.equal(keys[0].public_key, key.spki, 'only the public half');
  assert.equal(keys[0].enrolled_via_pairing_id, id, 'the enrolling pairing is recorded');
  assert.equal(keys[0].enrolled_by, `phone:${phone.deviceId}`, 'the phone device is named');
  assert.equal(keys[0].revoked_at, null, 'live');

  assert.equal(authStore.activePresenceKey(db, SELF).key_id, key.keyId, 'and it reads as the active key');
});

test('an owner-session approve records approved_via owner-session and enrols too', async () => {
  selfCoordinator();
  installHelper(nodeP256());
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);
  const key = nodeP256();
  const created = await call(db, 'POST', '/api/auth/desktop-pairing', {
    auth: LOOPBACK_AUTH, body: { machine_label: 'Desk', presence_public_key: key.spki },
  });
  const id = created.json.request.id;

  // A verified Microsoft owner session (the other owner-proven class) — the exact shape
  // lib/owner-policy.js#isVerifiedOwner accepts.
  const ownerAuth = {
    authenticated: true, isLoopback: false, source: 'microsoft-owner-session', deviceId: 'owner-1',
    scopes: new Set(['read', 'respond', 'create', 'admin']),
    principal: { kind: 'owner' }, ownerSessionId: 'sess-1', ownerGeneration: 0,
  };
  const approved = await call(db, 'POST', `/api/auth/desktop-pairing/${id}/approve`, { auth: ownerAuth });
  assert.equal(approved.res.statusCode, 200, JSON.stringify(approved.json));
  assert.equal(pairingRow(db, id).approved_via, 'owner-session');
  assert.equal(presenceKeys(db)[0].enrolled_by, 'owner-session');
});

test('a second enrolment for the same instance revokes the first; only one key is active', async () => {
  selfCoordinator();
  installHelper(nodeP256());
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);
  const phone = mintPhone(db);

  const first = nodeP256();
  const second = nodeP256();
  const idA = (await call(db, 'POST', '/api/auth/desktop-pairing', {
    auth: LOOPBACK_AUTH, body: { machine_label: 'Desk', presence_public_key: first.spki },
  })).json.request.id;
  await call(db, 'POST', `/api/auth/desktop-pairing/${idA}/approve`, { auth: phoneAuth(db, phone.token) });

  const idB = (await call(db, 'POST', '/api/auth/desktop-pairing', {
    auth: LOOPBACK_AUTH, body: { machine_label: 'Desk', presence_public_key: second.spki },
  })).json.request.id;
  await call(db, 'POST', `/api/auth/desktop-pairing/${idB}/approve`, { auth: phoneAuth(db, phone.token) });

  const keys = presenceKeys(db);
  assert.equal(keys.length, 2, 'both enrolments are kept as history');
  const byId = new Map(keys.map((row) => [row.key_id, row]));
  assert.ok(byId.get(first.keyId).revoked_at, 'the first key is revoked');
  assert.equal(byId.get(second.keyId).revoked_at, null, 'the second is live');
  assert.equal(authStore.activePresenceKey(db, SELF).key_id, second.keyId, 'exactly one active key');
  assert.equal(authStore.revokePresenceKeys(db, SELF), 1, 'revoke counts the one live key');
  assert.equal(authStore.activePresenceKey(db, SELF), null, 'and then there is none');
});

test('an unkeyed row, a denied row and a settled presence row enrol nothing', async () => {
  selfCoordinator();
  installHelper(nodeP256());
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);
  const phone = mintPhone(db);

  // 1. a row created with no presence key
  const unkeyed = (await call(db, 'POST', '/api/auth/desktop-pairing', { auth: LOOPBACK_AUTH, body: { machine_label: 'Desk' } })).json.request.id;
  await call(db, 'POST', `/api/auth/desktop-pairing/${unkeyed}/approve`, { auth: phoneAuth(db, phone.token) });
  assert.deepEqual(presenceKeys(db), [], 'an unkeyed row enrols nothing');

  // 2. a DENY of a keyed row
  const key = nodeP256();
  const denied = (await call(db, 'POST', '/api/auth/desktop-pairing', {
    auth: LOOPBACK_AUTH, body: { machine_label: 'Desk', presence_public_key: key.spki },
  })).json.request.id;
  await call(db, 'POST', `/api/auth/desktop-pairing/${denied}/deny`, { auth: phoneAuth(db, phone.token) });
  assert.deepEqual(presenceKeys(db), [], 'a deny enrols nothing');

  // 3. the presence door's OWN approval never re-enrols (the row is already approved there)
  const third = nodeP256();
  const presenceRow = (await call(db, 'POST', '/api/auth/desktop-pairing', {
    auth: LOOPBACK_AUTH, body: { machine_label: 'Desk', presence_public_key: third.spki },
  })).json.request.id;
  await call(db, 'POST', `/api/auth/desktop-pairing/${presenceRow}/approve`, { auth: phoneAuth(db, phone.token) });
  const before = presenceKeys(db).length;
  await call(db, 'POST', `/api/auth/desktop-pairing/${presenceRow}/presence-approve`, { auth: LOOPBACK_AUTH });
  assert.equal(presenceKeys(db).length, before, 'no second key from the presence approval');
});

// =================================================================================================
// The coordinator role: rebuild the payload from the ROW and verify the enrolled key
// =================================================================================================

/** Enrol `key` for `instanceId` the way production does (through the store, not a raw INSERT). */
function enrol(db, key, instanceId, pairingId = 'dpair-seed') {
  return authStore.enrolPresenceKey(db, {
    keyId: key.keyId, instanceId, publicKey: key.spki, pairingId, enrolledBy: 'phone:test', nowMs: Date.now(),
  });
}

test('a proven coordinator peer approves with a signature over the ROW bytes', async () => {
  selfCoordinator();
  installHelper(nodeP256());
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);
  const key = nodeP256();
  enrol(db, key, 'box-b');

  // The page machine box-b opened the pairing through the coordinator.
  const created = await call(db, 'POST', '/api/auth/desktop-pairing', {
    auth: poolAuth('box-b'), body: { machine_label: 'Box B page', presence_public_key: key.spki },
  });
  const id = created.json.request.id;
  const row = pairingRow(db, id);

  const payload = presenceHelper.buildPresencePayload({
    id: row.id, code: row.code, paired_via_instance_id: row.paired_via_instance_id,
    created_at: row.created_at, expires_at: row.expires_at,
  }, SELF);
  const signature = signWith(key, payload);

  const approved = await call(db, 'POST', `/api/auth/desktop-pairing/${id}/presence-approve`, {
    auth: poolAuth('box-b'), body: { key_id: key.keyId, signature },
  });
  assert.equal(approved.res.statusCode, 200, JSON.stringify(approved.json));
  assert.equal(approved.json.ok, true);
  assert.equal(pairingRow(db, id).approved_via, 'presence', 'the row records the presence proof');
  assert.equal(desktopPairing.getPairing(db, id).status, 'approved');
});

test('the coordinator role refuses a foreign key, a bad signature, a wrong instance and a settled row', async () => {
  selfCoordinator();
  installHelper(nodeP256());
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);
  const key = nodeP256();
  const foreign = nodeP256();
  enrol(db, key, 'box-b');

  const mk = async () => (await call(db, 'POST', '/api/auth/desktop-pairing', {
    auth: poolAuth('box-b'), body: { machine_label: 'Box B page', presence_public_key: key.spki },
  })).json.request.id;

  const payloadFor = (id) => {
    const row = pairingRow(db, id);
    return presenceHelper.buildPresencePayload({
      id: row.id, code: row.code, paired_via_instance_id: row.paired_via_instance_id,
      created_at: row.created_at, expires_at: row.expires_at,
    }, SELF);
  };

  // 1. a key_id no active key has
  const id1 = await mk();
  const unknownKey = await call(db, 'POST', `/api/auth/desktop-pairing/${id1}/presence-approve`, {
    auth: poolAuth('box-b'), body: { key_id: foreign.keyId, signature: signWith(foreign, payloadFor(id1)) },
  });
  assert.equal(unknownKey.res.statusCode, 409);
  assert.equal(unknownKey.json.error, 'presence_not_enrolled');

  // 2. the right key_id but a signature by another key
  const id2 = await mk();
  const badSig = await call(db, 'POST', `/api/auth/desktop-pairing/${id2}/presence-approve`, {
    auth: poolAuth('box-b'), body: { key_id: key.keyId, signature: signWith(foreign, payloadFor(id2)) },
  });
  assert.equal(badSig.res.statusCode, 403);
  assert.equal(badSig.json.error, 'presence_signature_invalid');

  // 3. a different proven peer may not approve box-b's row (the poll rule)
  const id3 = await mk();
  const stranger = await call(db, 'POST', `/api/auth/desktop-pairing/${id3}/presence-approve`, {
    auth: poolAuth('box-c'), body: { key_id: key.keyId, signature: signWith(key, payloadFor(id3)) },
  });
  assert.equal(stranger.res.statusCode, 403);
  assert.equal(stranger.json.error, 'peer_signature_required');

  // 4. an unproven pool caller is refused
  const id4 = await mk();
  const unproven = await call(db, 'POST', `/api/auth/desktop-pairing/${id4}/presence-approve`, {
    auth: { ...poolAuth('box-b'), proven: false }, body: { key_id: key.keyId, signature: signWith(key, payloadFor(id4)) },
  });
  assert.equal(unproven.res.statusCode, 403);

  // 5. an already-settled row is a 400
  const id5 = await mk();
  await call(db, 'POST', `/api/auth/desktop-pairing/${id5}/presence-approve`, {
    auth: poolAuth('box-b'), body: { key_id: key.keyId, signature: signWith(key, payloadFor(id5)) },
  });
  const settled = await call(db, 'POST', `/api/auth/desktop-pairing/${id5}/presence-approve`, {
    auth: poolAuth('box-b'), body: { key_id: key.keyId, signature: signWith(key, payloadFor(id5)) },
  });
  assert.equal(settled.res.statusCode, 400);
  assert.equal(settled.json.error, 'desktop_pairing_settled');

  // Nothing above approved a row it should not have.
  assert.equal(desktopPairing.getPairing(db, id1).status, 'pending');
  assert.equal(desktopPairing.getPairing(db, id2).status, 'pending');
  assert.equal(desktopPairing.getPairing(db, id3).status, 'pending');
  assert.equal(desktopPairing.getPairing(db, id4).status, 'pending');
});

test('an expired row is refused with desktop_pairing_expired', async () => {
  selfCoordinator();
  installHelper(nodeP256());
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);
  const key = nodeP256();
  enrol(db, key, SELF);

  const id = (await call(db, 'POST', '/api/auth/desktop-pairing', {
    auth: LOOPBACK_AUTH, body: { machine_label: 'Desk', presence_public_key: key.spki },
  })).json.request.id;
  // Move the row into the past — the store derives `status` from expires_at.
  db.prepare('UPDATE ctm_desktop_pairings SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, id);
  const row = pairingRow(db, id);
  const payload = presenceHelper.buildPresencePayload({
    id: row.id, code: row.code, paired_via_instance_id: row.paired_via_instance_id,
    created_at: row.created_at, expires_at: row.expires_at,
  }, SELF);

  const result = await desktopPairing.presenceApproveVerifyForRequestPath(db, id, { key_id: key.keyId, signature: signWith(key, payload) }, {
    proofInstanceId: SELF, coordinatorInstanceId: SELF,
  });
  assert.equal(result.status, 400);
  assert.equal(result.code, 'desktop_pairing_expired');
});

// =================================================================================================
// The owner revoke door
// =================================================================================================

test('only an owner-proven coordinator caller may revoke; the cookie is untouched', async () => {
  selfCoordinator();
  installHelper(nodeP256());
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);
  const phone = mintPhone(db);
  const key = nodeP256();
  enrol(db, key, 'box-b');
  // A live desktop cookie row (the browser credential) must survive the revoke.
  const cookieToken = authStore.createDesktopDeviceToken(db, { label: 'Browser', pairedViaInstanceId: 'box-b' }).token;

  for (const [label, auth] of Object.entries({
    loopback: LOOPBACK_AUTH,
    pool: poolAuth('box-b'),
    'runtime-bearer': { authenticated: true, isLoopback: false, source: 'env-scoped-token', deviceId: 'e', scopes: new Set(['admin']) },
    desktop: { authenticated: true, isLoopback: false, source: 'desktop-browser', deviceId: 'd', scopes: new Set(['read', 'respond']), device: { id: 'd', kind: 'desktop-browser' } },
  })) {
    const out = await call(db, 'POST', `/api/auth/desktop-presence-keys/${encodeURIComponent('box-b')}/revoke`, { auth });
    assert.equal(out.res.statusCode, 403, `${label}: refused`);
    assert.equal(out.json.error, 'owner_session_required', `${label}: code`);
    assert.ok(authStore.activePresenceKey(db, 'box-b'), `${label}: the key is still live`);
  }

  const revoked = await call(db, 'POST', `/api/auth/desktop-presence-keys/${encodeURIComponent('box-b')}/revoke`, { auth: phoneAuth(db, phone.token) });
  assert.equal(revoked.res.statusCode, 200);
  assert.equal(revoked.json.revoked, 1);
  assert.equal(authStore.activePresenceKey(db, 'box-b'), null, 'the presence key is gone');
  assert.ok(authStore.resolveDesktopToken(db, cookieToken), 'the browser cookie is untouched');

  const again = await call(db, 'POST', `/api/auth/desktop-presence-keys/${encodeURIComponent('box-b')}/revoke`, { auth: phoneAuth(db, phone.token) });
  assert.equal(again.json.revoked, 0, 'revoking twice is idempotent');
});

// =================================================================================================
// The two new rule rows
// =================================================================================================

test('the presence-approve and revoke rows carry the reviewed class', () => {
  const presenceApprove = getHttpAuthRule('POST', `/api/auth/desktop-pairing/dpair_1/presence-approve`);
  assert.ok(presenceApprove, 'the presence-approve row exists');
  assert.equal(presenceApprove.scope, 'admin');
  assert.equal(presenceApprove.mutation, true);
  assert.equal(!!presenceApprove.loopbackOnly, false, 'the coordinator role is not loopback-only');
  assert.equal(!!presenceApprove.peerControl, true, 'and it admits a proven pool peer');
  assert.equal(presenceApprove.stepUp, 'remote');

  const revoke = getHttpAuthRule('POST', `/api/auth/desktop-presence-keys/box-b/revoke`);
  assert.ok(revoke, 'the revoke row exists');
  assert.equal(revoke.scope, 'respond');
  assert.equal(revoke.mutation, true);
  assert.equal(!!revoke.loopbackOnly, false);
  assert.equal(!!revoke.peerControl, false);
});

test('a proven peer and a loopback caller both resolve to the presence-approve row', () => {
  // The rule layer cannot split the one URL, so the row must admit both classes — the HANDLER splits.
  const rule = getHttpAuthRule('POST', `/api/auth/desktop-pairing/x/presence-approve`);
  assert.ok(rule.scope === 'admin' && rule.peerControl === true && !rule.loopbackOnly);
});

// =================================================================================================
// Start, the page role, the gates
// =================================================================================================

test('start answers presence {available, enrolled} and never leaks the key', async (t) => {
  if (!onDarwin) return t.skip('the presence path is darwin-gated');
  selfCoordinator();
  installHelper(nodeP256());
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);

  const first = await call(db, 'POST', '/api/auth/desktop-pairing/start', { auth: LOOPBACK_AUTH, body: { machine_label: 'Desk' } });
  assert.equal(first.res.statusCode, 200);
  assert.deepEqual(first.json.presence, { available: true, enrolled: false }, 'available, not yet enrolled');
  assert.equal(JSON.stringify(first.json).includes('BEGIN PUBLIC'), false, 'no PEM/SPKI in the answer');

  // Enrol a key for this machine, then start again: the page learns presence can approve.
  const key = nodeP256();
  enrol(db, key, SELF);
  const second = await call(db, 'POST', '/api/auth/desktop-pairing/start', { auth: LOOPBACK_AUTH, body: { machine_label: 'Desk' } });
  assert.deepEqual(second.json.presence, { available: true, enrolled: true });
});

test('a helper fault is never a start failure — presence just answers available:false', async (t) => {
  if (!onDarwin) return t.skip('the presence path is darwin-gated');
  selfCoordinator();
  installHelper(nodeP256(), { probe: { ok: false } });
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);

  const started = await call(db, 'POST', '/api/auth/desktop-pairing/start', { auth: LOOPBACK_AUTH, body: { machine_label: 'Desk' } });
  assert.equal(started.res.statusCode, 200, 'start still succeeds');
  assert.equal(started.json.presence.available, false);
  assert.ok(started.json.presence.reason, 'and carries a reason');
  assert.ok(started.json.request.id, 'the request exists');
});

test('the page role signs locally (loopback) and the loopback BODY is never used as a proof', async (t) => {
  if (!onDarwin) return t.skip('the presence path is darwin-gated');
  selfCoordinator();
  const key = nodeP256();
  const calls = installHelper(key);
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);
  const phone = mintPhone(db);

  const started = await call(db, 'POST', '/api/auth/desktop-pairing/start', { auth: LOOPBACK_AUTH, body: { machine_label: 'Desk', presence_public_key: key.spki } });
  const id = started.json.request.id;
  // The owner enrols the key on their phone (touch-approving the start page's key).
  const startedRow = pairingRow(db, id) ? null : null;
  assert.equal(startedRow, null);
  assert.equal(authStore.activePresenceKey(db, SELF), null, 'nothing is enrolled by start alone');

  // A phone approve of the same row is what enrols — done here so the local self-coordinator
  // verify has a key to check against.
  await call(db, 'POST', `/api/auth/desktop-pairing/${id}/approve`, { auth: phoneAuth(db, phone.token) });

  // Presence-approve on an already-approved row is settled — use a fresh row instead, and enrol first.
  const fresh = await call(db, 'POST', '/api/auth/desktop-pairing/start', { auth: LOOPBACK_AUTH, body: { machine_label: 'Desk' } });
  const freshId = fresh.json.request.id;
  const signsBefore = calls.filter((c) => c.args[0] === 'sign').length;

  // A loopback body that TRIES to supply someone else's signature must be ignored: the page signs.
  const bogus = signWith(nodeP256(), 'nonsense');
  const approved = await call(db, 'POST', `/api/auth/desktop-pairing/${freshId}/presence-approve`, {
    auth: LOOPBACK_AUTH, body: { key_id: 'deadbeef', signature: bogus },
  });
  assert.equal(approved.res.statusCode, 200, JSON.stringify(approved.json));
  assert.equal(pairingRow(db, freshId).approved_via, 'presence');
  const signsAfter = calls.filter((c) => c.args[0] === 'sign').length;
  assert.equal(signsAfter, signsBefore + 1, 'exactly one helper run for the page role');
});

test('presence off / busy / cancelled answer the fixed codes', async (t) => {
  if (!onDarwin) return t.skip('the presence path is darwin-gated');
  selfCoordinator();
  installHelper(nodeP256());
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);

  // 1. CTM_DESKTOP_PRESENCE=0
  const off = await call(db, 'POST', '/api/auth/desktop-pairing/start', {
    auth: LOOPBACK_AUTH, body: { machine_label: 'Desk' }, env: { CTM_DESKTOP_PRESENCE: '0' },
  });
  assert.equal(off.json.presence.available, false, 'start reports presence unavailable');
  const offApprove = await call(db, 'POST', `/api/auth/desktop-pairing/${off.json.request.id}/presence-approve`, {
    auth: LOOPBACK_AUTH, env: { CTM_DESKTOP_PRESENCE: '0' },
  });
  assert.equal(offApprove.res.statusCode, 503);
  assert.equal(offApprove.json.error, 'presence_unavailable');

  // 2. an unknown pairing id is a 404 (never a helper run)
  const unknown = await call(db, 'POST', '/api/auth/desktop-pairing/dpair_nope/presence-approve', { auth: LOOPBACK_AUTH });
  assert.equal(unknown.res.statusCode, 404);
  assert.equal(unknown.json.error, 'desktop_pairing_not_found');
});

test('a busy helper answers presence_busy 429 and a cancelled sheet 409 with a cooldown', async (t) => {
  if (!onDarwin) return t.skip('the presence path is darwin-gated');
  selfCoordinator();
  installHelper(nodeP256());
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);

  // A helper that never resolves keeps the module busy while a second call arrives.
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  installHelper(nodeP256(), {
    sign: async (key, args, options) => {
      await gate;
      return { code: 0, stdout: JSON.stringify({ ok: true, signature: signWith(key, String(options.input || '')), key_id: key.keyId }), stderr: '', error: null, timedOut: false };
    },
  });

  const a = (await call(db, 'POST', '/api/auth/desktop-pairing/start', { auth: LOOPBACK_AUTH, body: { machine_label: 'A' } })).json.request.id;
  const b = (await call(db, 'POST', '/api/auth/desktop-pairing/start', { auth: LOOPBACK_AUTH, body: { machine_label: 'B' } })).json.request.id;

  const firstCall = call(db, 'POST', `/api/auth/desktop-pairing/${a}/presence-approve`, { auth: LOOPBACK_AUTH });
  await new Promise((resolve) => setImmediate(resolve));
  const second = await call(db, 'POST', `/api/auth/desktop-pairing/${b}/presence-approve`, { auth: LOOPBACK_AUTH });
  assert.equal(second.res.statusCode, 429, 'one helper run per process');
  assert.equal(second.json.error, 'presence_busy');
  release();
  await firstCall;

  // A cancelled sheet is 409 and refuses a new prompt for 5 s.
  installHelper(nodeP256(), {
    sign: async () => ({ code: 3, stdout: JSON.stringify({ ok: false, code: 'cancelled' }), stderr: '', error: null, timedOut: false }),
  });
  const c = (await call(db, 'POST', '/api/auth/desktop-pairing/start', { auth: LOOPBACK_AUTH, body: { machine_label: 'C' } })).json.request.id;
  const cancelled = await call(db, 'POST', `/api/auth/desktop-pairing/${c}/presence-approve`, { auth: LOOPBACK_AUTH });
  assert.equal(cancelled.res.statusCode, 409);
  assert.equal(cancelled.json.error, 'presence_cancelled');

  installHelper(nodeP256());
  const d = (await call(db, 'POST', '/api/auth/desktop-pairing/start', { auth: LOOPBACK_AUTH, body: { machine_label: 'D' } })).json.request.id;
  const during = await call(db, 'POST', `/api/auth/desktop-pairing/${d}/presence-approve`, { auth: LOOPBACK_AUTH });
  assert.equal(during.res.statusCode, 429, 'the 5 s cooldown refuses the next prompt');
  assert.equal(during.json.error, 'presence_busy');
});

test('the helper reason names the machine and the code and stays inside 200 chars', async (t) => {
  if (!onDarwin) return t.skip('the presence path is darwin-gated');
  selfCoordinator();
  const key = nodeP256();
  const calls = installHelper(key);
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);

  const label = 'A'.repeat(300);
  const started = await call(db, 'POST', '/api/auth/desktop-pairing/start', {
    auth: LOOPBACK_AUTH, body: { machine_label: label, presence_public_key: key.spki },
  });
  const id = started.json.request.id;
  const code = started.json.request.code;
  await call(db, 'POST', `/api/auth/desktop-pairing/${id}/presence-approve`, { auth: LOOPBACK_AUTH });

  const signCall = calls.find((c) => c.args[0] === 'sign');
  assert.ok(signCall, 'the helper was asked to sign');
  const reason = signCall.args[signCall.args.indexOf('--reason') + 1];
  assert.ok(reason.length <= 200, `reason is ${reason.length} chars`);
  assert.ok(reason.startsWith('approve owner access for '), `reason: ${reason.slice(0, 40)}`);
  assert.ok(reason.includes(`code ${code}`), 'the code is in the reason');
});

// =================================================================================================
// meta-test — the 3x3x3 grid (key, row, peer): only matching triples approve
// =================================================================================================

test('grid: 3 keys x 3 rows x 3 peers — only the matching triple approves', async () => {
  selfCoordinator();
  installHelper(nodeP256());
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);

  const keyA = nodeP256();
  const keyB = nodeP256();
  const keyForeign = nodeP256(); // never enrolled anywhere
  enrol(db, keyA, 'inst-a');
  enrol(db, keyB, 'inst-b');

  const open = async (instanceId) => (await call(db, 'POST', '/api/auth/desktop-pairing', {
    auth: poolAuth(instanceId), body: { machine_label: `Page ${instanceId}` },
  })).json.request.id;
  const rowA = await open('inst-a');
  const rowB = await open('inst-b');
  const rowExpired = await open('inst-a');
  // Expire the third row by moving it into the past (the store derives status from expires_at).
  db.prepare('UPDATE ctm_desktop_pairings SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, rowExpired);

  const keys = { A: keyA, B: keyB, foreign: keyForeign };
  const rows = { A: rowA, B: rowB, expired: rowExpired };
  const peers = { A: 'inst-a', B: 'inst-b', none: '' };

  let approvals = 0;
  for (const [keyName, key] of Object.entries(keys)) {
    for (const [rowName, rowId] of Object.entries(rows)) {
      for (const [peerName, proofInstanceId] of Object.entries(peers)) {
        const row = pairingRow(db, rowId);
        const payload = presenceHelper.buildPresencePayload({
          id: row.id, code: row.code, paired_via_instance_id: row.paired_via_instance_id,
          created_at: row.created_at, expires_at: row.expires_at,
        }, SELF);
        const result = await desktopPairing.presenceApproveVerifyForRequestPath(
          db, rowId, { key_id: key.keyId, signature: signWith(key, payload) },
          { proofInstanceId, coordinatorInstanceId: SELF },
        );
        const expectedOwner = rowName === 'expired' ? null : rowName;
        const expectApprove = expectedOwner !== null
          && keyName === expectedOwner
          && peerName === expectedOwner;
        const label = `key=${keyName} row=${rowName} peer=${peerName}`;
        if (expectApprove) {
          assert.equal(result.ok, true, `${label}: should approve`);
          approvals += 1;
        } else {
          assert.equal(result.ok, false, `${label}: must not approve`);
          assert.ok(result.status >= 400, `${label}: carries a refusal status`);
        }
      }
    }
  }
  assert.equal(approvals, 2, 'exactly the two matching triples approved (row A/key A/peer A and the B set)');
  // A row settled by a matching triple is approved; every other row is still pending or expired.
  assert.equal(desktopPairing.getPairing(db, rowA).status, 'approved');
  assert.equal(desktopPairing.getPairing(db, rowB).status, 'approved');
  assert.equal(desktopPairing.getPairing(db, rowExpired).status, 'expired');
});

test('200 random single-byte payload mutations all fail verification', () => {
  const key = nodeP256();
  const payload = presenceHelper.buildPresencePayload({
    id: 'dpair_1', code: '123-456', paired_via_instance_id: 'inst-a', created_at: 111, expires_at: 222,
  }, SELF);
  const signature = signWith(key, payload);
  const base = Buffer.from(payload, 'utf8');

  assert.equal(presenceHelper.verifyPresenceSignature({ publicKeySpkiB64: key.spki, payload, signatureB64: signature }), true);
  for (let i = 0; i < 200; i += 1) {
    const at = crypto.randomInt(0, base.length);
    const mutated = Buffer.from(base);
    mutated[at] = (mutated[at] + 1 + crypto.randomInt(0, 255)) % 256;
    const text = mutated.toString('utf8');
    assert.equal(
      presenceHelper.verifyPresenceSignature({ publicKeySpkiB64: key.spki, payload: text, signatureB64: signature }),
      false,
      `mutation at byte ${at} must not verify`,
    );
  }
});

// =================================================================================================
// Anti-goal — no environment variable may point CTM at another helper binary
// =================================================================================================

test('anti-goal: neither the wrapper nor the pairing module reads a helper-path override from env', () => {
  for (const rel of ['lib/presence-helper.js', 'lib/desktop-pairing.js', 'lib/desktop-pairing-api.js']) {
    const source = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    assert.equal(/process\.env\.[A-Z0-9_]*HELPER/.test(source), false, `${rel}: no helper-path env read`);
    assert.equal(/process\.env\.[A-Z0-9_]*BINARY/.test(source), false, `${rel}: no binary-path env read`);
    assert.equal(/CTM_PRESENCE_HELPER/.test(source), false, `${rel}: no CTM_PRESENCE_HELPER`);
  }
  // The only env knobs the wrapper knows are the two booleans — and it does not name them
  // itself: both are REGISTERED in lib/env-flags.js and read back through that module's one parser
  // (`flags.desktopPresenceEnabled` / `flags.desktopPairingPushEnabled`), so a second `!== '0'`
  // reading cannot drift from the registered spec.
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'presence-helper.js'), 'utf8');
  const named = [...source.matchAll(/CTM_[A-Z0-9_]+/g)].map((m) => m[0]);
  assert.deepEqual([...new Set(named)].sort(), [], `the wrapper names no env variable itself: ${named.join(', ')}`);
  assert.match(source, /flags\.desktopPresenceEnabled\(/, 'the presence knob is read through the registered flag');
  assert.match(source, /flags\.desktopPairingPushEnabled\(/, 'the push knob too');
  // ...and the registry does register exactly those two for this feature.
  const envFlags = require('../lib/env-flags.js');
  assert.equal(typeof envFlags.desktopPresenceEnabled, 'function');
  assert.equal(typeof envFlags.desktopPairingPushEnabled, 'function');
});
