'use strict';

// @test-inputs: ../lib/phone-auth-replica.js ../lib/coordinator-switch.js ../lib/coordinator-switch-reconciler.js ../lib/mobile-auth-store.js ../lib/mobile-push-store.js ../lib/auth-rules.js

// the phone-auth REPLICA contract.
//
// Everything runs through the REAL store code paths — the same `finishDeviceClaim` that mints a paired
// phone's token, the same `resolveDeviceToken` the WS/HTTP auth wall calls, and the same
// `@simplewebauthn/server` `verifyAuthenticationResponse` lib/mobile-auth-api.js calls — never a
// re-implementation. Only the two db handles are fixtures (`tests/helpers/temp-db.js`): one cloned db
// per "machine".

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { withClonedDb } = require('../tests/helpers/temp-db');
const authStore = require('../lib/mobile-auth-store');
const pushStore = require('../lib/mobile-push-store');
const replica = require('../lib/phone-auth-replica');
const cs = require('../lib/coordinator-switch');
const reconcilerModule = require('../lib/coordinator-switch-reconciler');

const RP_ID = 'box-b.relay.example.test';
const ORIGIN = `https://${RP_ID}`;

/* ------------------------------------------------------------------------------------------------
 * Fixtures
 * ---------------------------------------------------------------------------------------------- */

/** Pair one phone on a machine through the store's OWN claim path, exactly as `/m/claim` does. */
function pairDevice(db, options = {}) {
  const label = options.label || 'Phone';
  const claim = authStore.createDeviceClaim(db, {
    label, scopes: options.scopes || ['read', 'respond'], origin: options.origin || ORIGIN,
  });
  const credential = options.credential || { id: `cred-${label}`, publicKey: Buffer.from(`pk-${label}`) };
  const issued = authStore.finishDeviceClaim(db, {
    claimId: claim.id,
    secret: claim.secret,
    credential,
    rpId: options.rpId || RP_ID,
    origin: options.origin || ORIGIN,
  });
  return { token: issued.token, device: issued.device };
}

function addPushSub(db, deviceId, endpoint) {
  return pushStore.upsertPushSubscription(db, deviceId, {
    endpoint,
    keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
  });
}

/* ------------------------------------------------------------------------------------------------
 * an imported bundle signs machine A's phone in on machine B
 * ---------------------------------------------------------------------------------------------- */

test('import of a bundle from machine A makes A\'s device token authenticate on B', async () => {
  await withClonedDb(async (dbA) => {
    const { token } = pairDevice(dbA);
    const bundle = replica.exportPhoneAuth(dbA);
    assert.equal(bundle.v, 1);
    assert.equal(bundle.devices.length, 1);
    await withClonedDb(async (dbB) => {
      // B has never seen this phone: the real resolver refuses the token.
      assert.equal(authStore.resolveDeviceToken(dbB, token).authenticated, false);

      const result = replica.importPhoneAuth(dbB, bundle);
      assert.equal(result.inserted, 2, 'the device row and its credential row are both inserted');
      assert.equal(result.updated, 0);

      const resolved = authStore.resolveDeviceToken(dbB, token);
      assert.equal(resolved.authenticated, true, 'the same token now authenticates on B');
      assert.equal(resolved.device.scopes.includes('respond'), true, 'the scopes travelled');
    });
  });
});

test('the import is idempotent — a second import of the same bundle writes nothing', async () => {
  await withClonedDb(async (dbA) => {
    pairDevice(dbA);
    const bundle = replica.exportPhoneAuth(dbA);
    await withClonedDb(async (dbB) => {
      replica.importPhoneAuth(dbB, bundle);
      const again = replica.importPhoneAuth(dbB, bundle);
      assert.deepEqual(again, { inserted: 0, updated: 0, revoked: 0 });
    });
  });
});

/* ------------------------------------------------------------------------------------------------
 * a passkey registered on A still verifies on B (RP ID unchanged)
 *
 * The assertion is produced by a MINIMAL authenticator built here out of Node's own crypto: a P-256
 * key pair, a COSE_Key (the 5-entry ES256/P-256 map simplewebauthn parses), authenticator data
 * (`rpIdHash | flags | counter`) and a DER ECDSA signature over `authenticatorData | sha256(clientDataJSON)`.
 * Verification is NOT simulated: it runs `@simplewebauthn/server`'s own `verifyAuthenticationResponse`
 * — the exact call lib/mobile-auth-api.js:543 makes — against the row B holds after the import.
 * ---------------------------------------------------------------------------------------------- */

/** The canonical COSE_Key for an ES256 P-256 key: {1:2, 3:-7, -1:1, -2:x, -3:y}. */
function coseP256PublicKey(x, y) {
  return Buffer.concat([
    Buffer.from([0xa5]),
    Buffer.from([0x01, 0x02]), // 1: 2   kty = EC2
    Buffer.from([0x03, 0x26]), // 3: -7  alg = ES256
    Buffer.from([0x20, 0x01]), // -1: 1  crv = P-256
    Buffer.concat([Buffer.from([0x21, 0x58, 0x20]), x]), // -2: bstr(32) x
    Buffer.concat([Buffer.from([0x22, 0x58, 0x20]), y]), // -3: bstr(32) y
  ]);
}

function evenKeyPair() {
  for (;;) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = publicKey.export({ format: 'jwk' });
    const x = Buffer.from(jwk.x, 'base64url');
    const y = Buffer.from(jwk.y, 'base64url');
    // ES256 rejects a signature whose DER-encoded r/s is short (leading zero byte dropped by the
    // encoder) in some verifier versions; Node's DER output with the low-s normalisation below is
    // always accepted, so no retry loop is needed beyond producing a well-formed pair.
    if (x.length === 32 && y.length === 32) return { privateKey, x, y };
  }
}

/** One assertion for `credentialId` over `challenge`, signed for `rpId`/`origin`. */
function signAssertion({ privateKey, credentialId, rpId, origin, challenge, counter = 1 }) {
  const rpIdHash = crypto.createHash('sha256').update(rpId).digest();
  const flags = Buffer.from([0x05]); // user present | user verified
  const counterBuf = Buffer.alloc(4);
  counterBuf.writeUInt32BE(counter >>> 0, 0);
  const authenticatorData = Buffer.concat([rpIdHash, flags, counterBuf]);
  const clientDataJSON = Buffer.from(JSON.stringify({
    type: 'webauthn.get', challenge, origin, crossOrigin: false,
  }), 'utf8');
  const clientHash = crypto.createHash('sha256').update(clientDataJSON).digest();
  const signature = crypto.sign('sha256', Buffer.concat([authenticatorData, clientHash]), {
    key: privateKey, dsaEncoding: 'der',
  });
  return {
    id: credentialId,
    // v13 requires the two to be the same base64url string (`id !== rawId` is its own refusal).
    rawId: credentialId,
    type: 'public-key',
    response: {
      authenticatorData: authenticatorData.toString('base64url'),
      clientDataJSON: clientDataJSON.toString('base64url'),
      signature: signature.toString('base64url'),
    },
    clientExtensionResults: {},
  };
}

test('a passkey assertion signed for box-b.relay.example.test verifies on B after the import', async () => {
  const { privateKey, x, y } = evenKeyPair();
  // simplewebauthn takes credential ids as base64url of the raw id bytes, so the fixture uses one.
  const credentialId = Buffer.from('passkey-account-2', 'utf8').toString('base64url');
  const challenge = Buffer.from(crypto.randomBytes(32)).toString('base64url');
  const { verifyAuthenticationResponse } = await import('@simplewebauthn/server');
  await withClonedDb(async (dbA) => {
    pairDevice(dbA, { credential: { id: credentialId, publicKey: coseP256PublicKey(x, y) } });
    const bundle = replica.exportPhoneAuth(dbA);
    await withClonedDb(async (dbB) => {
      replica.importPhoneAuth(dbB, bundle);
      const row = dbB.prepare('SELECT * FROM ctm_webauthn_credentials WHERE credential_id = ?').get(credentialId);
      assert.ok(row, 'the public key crossed and is stored on B');
      assert.equal(row.rp_id, RP_ID);
      assert.equal(row.origin, ORIGIN);

      const response = signAssertion({ privateKey, credentialId, rpId: RP_ID, origin: ORIGIN, challenge });
      const verified = await verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: ORIGIN,
        expectedRPID: RP_ID,
        credential: { id: row.credential_id, publicKey: row.public_key, counter: row.counter },
      });
      assert.equal(verified.verified, true, 'B verifies the assertion with the imported public key');
      assert.equal(verified.authenticationInfo.newCounter, 1);

      // …and the RP ID is what it is scoped to: the SAME assertion for another rpId is refused, which
      // is exactly why the hostname must not change.
      const otherChallenge = Buffer.from(crypto.randomBytes(32)).toString('base64url');
      const other = signAssertion({
        privateKey, credentialId, rpId: 'other.example', origin: 'https://other.example', challenge: otherChallenge,
      });
      await assert.rejects(
        verifyAuthenticationResponse({
          response: other,
          expectedChallenge: otherChallenge,
          expectedOrigin: ORIGIN,
          expectedRPID: RP_ID,
          credential: { id: row.credential_id, publicKey: row.public_key, counter: row.counter },
        }),
        'an assertion for a different RP ID must not verify',
      );
    });
  });
});

/* ------------------------------------------------------------------------------------------------
 * a revocation wins, in both directions
 * ---------------------------------------------------------------------------------------------- */

test('a device revoked on either side stays revoked after a union in both directions', async () => {
  await withClonedDb(async (dbA) => {
    const { device } = pairDevice(dbA);
    const bundle = replica.exportPhoneAuth(dbA);
    await withClonedDb(async (dbB) => {
      replica.importPhoneAuth(dbB, bundle);
      assert.equal(authStore.getDeviceToken(dbB, device.id).revoked_at, null);

      // A revokes; the union reaches B and revokes there too.
      authStore.revokeDeviceToken(dbA, device.id);
      const revokedOnA = replica.importPhoneAuth(dbB, replica.exportPhoneAuth(dbA));
      assert.equal(revokedOnA.revoked, 1, 'the import reports the revocation it applied');
      assert.ok(authStore.getDeviceToken(dbB, device.id).revoked_at, 'B now holds the revocation');

      // …and it never comes back: a later union of an UNREVOKED reading cannot clear it.
      const stale = replica.exportPhoneAuth(dbA);
      for (const row of stale.devices) row.revoked_at = null;
      const cleared = replica.importPhoneAuth(dbB, stale);
      assert.equal(cleared.revoked, 0);
      assert.ok(authStore.getDeviceToken(dbB, device.id).revoked_at, 'revoked_at is a union, never a reset');

      // The reverse direction: a revocation made on B reaches A.
      await withClonedDb(async (dbC) => {
        const { device: deviceC } = pairDevice(dbC, { label: 'Phone C' });
        replica.importPhoneAuth(dbA, replica.exportPhoneAuth(dbC));
        assert.ok(authStore.getDeviceToken(dbA, deviceC.id), 'C\'s device is on A');
        authStore.revokeDeviceToken(dbC, deviceC.id);
        replica.importPhoneAuth(dbA, replica.exportPhoneAuth(dbC));
        assert.ok(authStore.getDeviceToken(dbA, deviceC.id).revoked_at, 'A holds C\'s revocation');
      });
    });
  });
});

test('a passkey counter is unioned to the max, never rewound', async () => {
  await withClonedDb(async (dbA) => {
    const { device } = pairDevice(dbA);
    authStore.updateCredentialCounter(dbA, (dbA.prepare('SELECT * FROM ctm_webauthn_credentials').get()).id, 9);
    const bundle = replica.exportPhoneAuth(dbA);
    await withClonedDb(async (dbB) => {
      replica.importPhoneAuth(dbB, bundle);
      assert.equal(dbB.prepare('SELECT counter FROM ctm_webauthn_credentials').get().counter, 9);
      // A stale, LOWER reading from another machine never lowers it.
      const stale = replica.exportPhoneAuth(dbA);
      for (const row of stale.credentials) row.counter = 2;
      replica.importPhoneAuth(dbB, stale);
      assert.equal(dbB.prepare('SELECT counter FROM ctm_webauthn_credentials').get().counter, 9);
      assert.equal(systemDeviceCount(dbB), 1);
    });
  });
});

/** The device rows of one db — a tiny reader so the assertions above stay about the rule, not SQL. */
function systemDeviceCount(db) {
  return Number(db.prepare('SELECT COUNT(*) AS n FROM ctm_device_tokens').get().n);
}

/* ------------------------------------------------------------------------------------------------
 * the bundle carries no raw token, no step-up session, no private key
 * ---------------------------------------------------------------------------------------------- */

test('the export carries no raw token, no step-up session and no private key', async () => {
  await withClonedDb(async (db) => {
    const { token, device } = pairDevice(db);
    addPushSub(db, device.id, 'https://push.example/endpoint-1');
    authStore.createStepUpSession(db, device.id);
    const bundle = replica.exportPhoneAuth(db);

    // (a) the SCHEMA is closed: every row's keys are exactly the whitelisted ones.
    for (const row of bundle.devices) {
      for (const key of Object.keys(row)) {
        assert.ok(replica.DEVICE_FIELDS.includes(key), `device field ${key} is not part of the exported schema`);
      }
    }
    for (const row of bundle.credentials) {
      for (const key of Object.keys(row)) {
        assert.ok(replica.CREDENTIAL_FIELDS.includes(key), `credential field ${key} is not part of the exported schema`);
      }
    }
    // (b) the RAW TOKEN is nowhere in the serialized bundle — only its hash.
    const wire = JSON.stringify(bundle);
    assert.equal(wire.includes(token), false, 'the raw device token must never leave the machine');
    assert.equal(bundle.devices[0].token_hash, authStore.hashValue(token), 'only the hash travels');
    // (c) no step-up session is copied (a 10-minute TTL scoped to the machine that minted it).
    assert.equal(/step_?up/i.test(wire), false, 'no step-up session field exists in the bundle');
    assert.equal(Array.isArray(bundle.stepUp), false);
    // (d) no private key: the credential carries a PUBLIC key and nothing else key-shaped.
    assert.equal(/private|privkey|secret/i.test(wire), false, 'no private-key field exists in the bundle');
    assert.equal(typeof bundle.credentials[0].public_key, 'string', 'the public key is base64 on the wire');

    // (e) the ratchet also REJECTS a bundle that tries to smuggle one in.
    const tampered = JSON.parse(JSON.stringify(bundle));
    tampered.devices[0].token = token;
    assert.throws(() => replica.importPhoneAuth(db, tampered), (error) => error.code === 'bundle_secret_field_refused');
    const smuggled = JSON.parse(JSON.stringify(bundle));
    smuggled.credentials[0].private_key = 'x';
    assert.throws(() => replica.importPhoneAuth(db, smuggled), (error) => error.code === 'bundle_secret_field_refused');
    const wrongVersion = JSON.parse(JSON.stringify(bundle));
    wrongVersion.v = 2;
    assert.throws(() => replica.importPhoneAuth(db, wrongVersion), (error) => error.code === 'bundle_version_unsupported');
  });
});

test('push subscriptions union by endpoint and a push revocation wins', async () => {
  await withClonedDb(async (dbA) => {
    const { device } = pairDevice(dbA);
    addPushSub(dbA, device.id, 'https://push.example/endpoint-1');
    const bundle = replica.exportPhoneAuth(dbA);
    assert.equal(bundle.push.subs.length, 1);
    assert.equal(bundle.push.settings.length, 1);
    await withClonedDb(async (dbB) => {
      replica.importPhoneAuth(dbB, bundle);
      assert.equal(pushStore.listDeviceSubscriptions(dbB, device.id).length, 1, 'the subscription crossed');
      // Disabled on B → the union carries the later disabled_at, never clears it.
      const sub = dbB.prepare('SELECT * FROM ctm_push_subs').get();
      dbB.prepare('UPDATE ctm_push_subs SET disabled_at = ? WHERE id = ?').run(5000, sub.id);
      const stale = replica.exportPhoneAuth(dbA);
      for (const row of stale.push.subs) row.disabled_at = null;
      replica.importPhoneAuth(dbB, stale);
      assert.equal(dbB.prepare('SELECT disabled_at FROM ctm_push_subs').get().disabled_at, 5000);
    });
  });
});

/* ------------------------------------------------------------------------------------------------
 * the switch does not fence until the target's phoneAuth parity equals the old primary's
 * ---------------------------------------------------------------------------------------------- */

function copyOp(phase = 'copying') {
  return {
    switchId: 'sw-phone', kind: 'switch', phase, poolId: 'pool-1', orchestratorId: 'box-self',
    oldPrimaryId: 'box-old', targetId: 'box-new', priorIds: ['box-old', 'box-leaf'], baseRevision: 1,
  };
}

function copyFacts(phoneAuth, over = {}) {
  const member = (id) => ({
    instanceId: id, reachable: true, heldRevision: 2, appliedPrimary: 'box-old',
    responsibilities: { 'memory-home': 'box-old', 'fleet-updates': 'box-old' }, rehome: null,
  });
  return {
    members: [member('box-new'), member('box-old'), member('box-leaf')],
    targetClaim: { switchId: 'sw-phone' },
    targetRole: { enabled: true, state: 'ready' },
    admittedOnTarget: ['box-old', 'box-leaf'],
    admittedOnOld: ['box-new'],
    progress: { domains: { brain: { remaining: 0 }, conversation: { remaining: 0 }, history: { remaining: 0 } }, total: 0 },
    phoneAuth,
    ...over,
  };
}

test('a copying switch ISSUES the phone-auth copy while the target is short', () => {
  const step = cs.planNextStep(copyOp(), copyFacts({ remaining: 4, source: 4, target: 0, unavailable: false }));
  assert.deepEqual(step, {
    action: 'copyPhoneAuth',
    args: { instanceId: 'box-new', fromInstanceId: 'box-old' },
  });
});

test('with parity reached the same op advances — and a re-lag rolls `ready` back to copying', () => {
  assert.deepEqual(
    cs.planNextStep(copyOp(), copyFacts({ remaining: 0, source: 4, target: 4, unavailable: false })),
    { action: 'advance', toPhase: 'ready' },
  );
  // ready never waits: a parity that fell behind again re-derives the copy step via `copying`.
  assert.deepEqual(
    cs.planNextStep(copyOp('ready'), copyFacts({ remaining: 1, source: 4, target: 3, unavailable: false })),
    { action: 'advance', toPhase: 'copying' },
  );
  // An unreadable parity is UNKNOWN, never done — it gates exactly like a positive count.
  assert.equal(cs.phoneAuthBehind({ phoneAuth: { remaining: null, unavailable: true } }), true);
  // …while an answer that publishes no phone-auth reading at all is simply not a gate (additive).
  assert.equal(cs.phoneAuthBehind({}), false);
  assert.equal(cs.phoneAuthBehind({ phoneAuth: undefined }), false);
});

test('GATING_DOMAINS names phoneAuth, and the copy step is what the reconciler drives', async () => {
  assert.deepEqual([...cs.GATING_DOMAINS], ['brain', 'conversation', 'phoneAuth']);

  // A whole mini-fleet: the old primary HOLDS two phone-auth rows, the target holds none, and the
  // fake owner channel serves `phoneAuthExport`/`phoneAuthImport` out of an in-memory count.
  const counts = { 'box-old': 2, 'box-new': 0 };
  const calls = [];
  const row = {
    switchId: 'sw-phone', role: 'orchestrator', kind: 'switch', poolId: 'pool-1', orchestratorId: 'box-self',
    oldPrimaryId: 'box-old', targetId: 'box-new', priorIds: ['box-old', 'box-leaf'], baseRevision: 1,
    finalRevision: 3, phase: 'copying', reason: '',
    details: {
      progress: { domains: { brain: { remaining: 0 }, conversation: { remaining: 0 }, history: { remaining: 0 } }, total: 0, unavailable: [] },
    },
    createdAt: 1000, updatedAt: 1000,
  };
  const factsFor = (id) => ({
    ok: true, instanceId: id, heldRevision: 2, appliedPrimary: 'box-old', assignmentDigest: 'd1',
    responsibilities: { 'memory-home': 'box-old', 'fleet-updates': 'box-old' }, rehome: null,
    targetClaim: { switchId: 'sw-phone' }, sourceFence: null, knownMachineIds: [],
    // the old primary must ADMIT the target before the feed runs, and every other
    // member must be admitted on the target — the two preconditions the copy phase checks before it
    // ever reaches the phone-auth gate.
    admittedPeerIds: id === 'box-old' ? ['box-new'] : ['box-old', 'box-leaf'],
    nativeIds: { brain: `brain-${id}`, conversation: null },
    vectors: { brain: {}, conversation: {}, history: {} },
    phoneAuth: { count: counts[id] },
    at: 1000,
  });
  const store = async (operation, args) => {
    calls.push({ operation, args });
    if (operation === 'switchRead') return { rows: [{ ...row, details: { ...row.details } }] };
    if (operation === 'switchAdvance') {
      row.phase = String(args.toPhase || row.phase);
      row.details = { ...row.details, ...(args.details || {}) };
      return { row: { ...row, details: { ...row.details } } };
    }
    return {};
  };
  const forward = async (instanceId, routeName) => {
    calls.push({ instanceId, routeName });
    if (routeName === 'switchFacts') return { ok: true, status: 200, payload: factsFor(instanceId) };
    if (routeName === 'phoneAuthExport') return { ok: true, status: 200, payload: { ok: true, bundle: { from: instanceId } } };
    if (routeName === 'phoneAuthImport') {
      counts['box-new'] = counts['box-old'];
      return { ok: true, status: 200, payload: { ok: true, inserted: 2, updated: 0, revoked: 0 } };
    }
    if (routeName === 'populationRead') return { ok: true, status: 200, payload: { ok: true, revision: 2 } };
    return { ok: true, status: 200, payload: { ok: true } };
  };
  const reconciler = reconcilerModule.createReconciler({
    store, forward, members: () => ['box-old', 'box-new'], selfInstanceId: () => 'box-self',
    now: () => 200000, enabled: () => true, log: () => {},
  });

  const first = await reconciler.tickOnce();
  assert.equal(first.action, 'copyPhoneAuth', 'the tick copies the phone-auth domain');
  assert.deepEqual(
    calls.filter((call) => call.routeName === 'phoneAuthExport' || call.routeName === 'phoneAuthImport')
      .map((call) => `${call.instanceId}:${call.routeName}`),
    ['box-old:phoneAuthExport', 'box-new:phoneAuthImport'],
    'export on the OLD PRIMARY, import on the TARGET',
  );

  // The parity now holds, but the copy assignment still has to reach the members — `ready` is reached
  // only through `copying`, and the pivot never happened while the parity was behind.
  const second = await reconciler.tickOnce();
  assert.notEqual(second.action, 'copyPhoneAuth', 'a satisfied parity issues no further copy');
  assert.notEqual(row.phase, 'fenced', 'the pivot was held back by the parity gate');
});

/* ------------------------------------------------------------------------------------------------
 * ruling — the pair is the OWNER CHANNEL'S: never a phone, never a shared reach link
 * ---------------------------------------------------------------------------------------------- */

// a `peerOwner` row now passes only for a caller whose Ed25519
// signature PROVED an owner machine — `isOwnerMachine` in the leaf core lib/peer-sign.js. On the wire
// that proof is what lib/auth-context.js writes onto `req.ctmAuth` (`proven: true` + the
// `provenInstanceId` the signature proved); a box names itself the owner through the leaf's ONE test
// seam (the same seam tests/grant-card.02.test.js builds its hub proof with — H-4: no roster/db
// closure is added, and the override is restored in `after`).
const peerSign = require('../lib/peer-sign');
const OWNER_MACHINE = 'hub-coordinator';
peerSign._setProbeSelfInstanceIdForTests(() => OWNER_MACHINE);
test.after(() => peerSign._setProbeSelfInstanceIdForTests(null));

test('both phone-auth rows are owner-channel only — a phone device token and a reach link are refused', () => {
  const { getHttpAuthRule, authorize, REACH_NEVER } = require('../lib/auth-rules');
  // The pool principal a real hub dial carries: authenticated by the machine credential, then PROVEN
  // by the dial's signature (lib/auth-context.js resolveSyncPeerToken -> _provePeerCaller). Only a
  // proven owner machine (this box) is admitted to a `peerOwner` row.
  const poolPeer = {
    authenticated: true, isLoopback: false, source: 'machine-pool', proven: true,
    provenInstanceId: OWNER_MACHINE, keyid: OWNER_MACHINE,
    scopes: new Set(['sync', 'peer-control']), stepUpFresh: false,
  };
  const phoneDevice = { authenticated: true, isLoopback: false, source: 'device-token', scopes: new Set(['read', 'respond', 'create', 'admin']), stepUpFresh: true };
  const reachLink = { authenticated: true, isLoopback: false, source: 'reach-grant', scopes: new Set(['reach:read', 'reach:drive']), stepUpFresh: false };
  for (const [method, path] of [['GET', '/api/phone-auth/export'], ['POST', '/api/phone-auth/import']]) {
    const rule = getHttpAuthRule(method, path);
    assert.ok(rule, `${method} ${path} has an explicit rule row`);
    assert.equal(rule.scope, 'admin');
    assert.equal(rule.loopbackOnly, true);
    assert.equal(rule.peerOwner, true, 'the owner channel (the pool peer bearer) reaches it');
    assert.notEqual(rule.peerControl, true, 'NOT a row (the flag this row does not carry)');
    assert.equal(rule.reach, undefined, 'untagged — a reach link is refused structurally');
    // …which is exactly what REACH_NEVER documents, so it stays out of that table (its
    // allow-list is the PROXIED routes, like the population-assignment pair it copies).
    assert.equal(REACH_NEVER[`${method} ${path}`], undefined);
    // The peer bearer (a machine credential) is admitted, with step-up enforced.
    assert.deepEqual(authorize(poolPeer, rule, { enforceStepUp: true }), { ok: true }, `${method} ${path} admits the owner channel`);
    // A phone DEVICE token is refused before any handler runs: the row is loopbackOnly and the
    // device token holds no peer-control scope, admin and a fresh step-up notwithstanding.
    assert.equal(authorize(phoneDevice, rule, { enforceStepUp: true }).code, 'loopback_only');
    // A shared reach link is refused too. (`loopbackOnly` is the gate that fires first for a reach
    // request — 01-rule.js says so — so the refusal is `loopback_only`; the untagged row would answer
    // `reach_not_allowed` if it ever got that far. Either way: refused, never served.)
    const refused = authorize(reachLink, rule, { enforceStepUp: true });
    assert.notEqual(refused.ok, true);
    assert.ok(['loopback_only', 'reach_not_allowed'].includes(refused.code), `refused with ${refused.code}`);
  }
});

/* ------------------------------------------------------------------------------------------------
 * The two SEAMS the boot wiring fills (lib/phone-auth-replica.js#phoneAuthFacts and
 * lib/coordinator-switch-reconciler.js#configure). Both are INJECTED so that neither
 * lib/api/coordinator-switch.js nor the reconciler ever requires db.js — the module cycle the
 * dependency lint holds at 0 — so both need their own coverage: the wired path AND the refusal.
 * ---------------------------------------------------------------------------------------------- */

test('phoneAuthFacts reports a count, and the CLOSED unreadable shape for anything else', () => {
  assert.deepEqual(replica.phoneAuthFacts(() => 7), { count: 7 });
  assert.deepEqual(replica.phoneAuthFacts(() => 0), { count: 0 }, 'zero is a READING, not "unknown"');
  // A missing reader, a non-finite/negative answer and a throwing reader are all UNKNOWN — never a
  // fabricated 0, which would read as "this machine holds no phone sign-in" and let the pivot through.
  for (const readCount of [undefined, () => NaN, () => 'many', () => -1, () => { throw new Error('db down'); }]) {
    assert.deepEqual(replica.phoneAuthFacts(readCount), { count: null, unavailable: true });
  }
  // …and `phoneAuthBehind` reads exactly that shape as "not done".
  assert.equal(cs.phoneAuthBehind({ phoneAuth: replica.phoneAuthFacts(() => { throw new Error('db down'); }) }), true);
});

test('the SELF phone-auth copy runs the INJECTED port, and REFUSES when unwired', async () => {
  const withPort = (port) => reconcilerModule.configure({ phoneAuthPort: port });
  // Unwired: a refusal that names the cause, never a silent empty bundle.
  withPort({ exportPhoneAuth: null, importPhoneAuth: null });
  const unwired = await reconcilerModule.localOwnerRoute('phoneAuthExport');
  assert.equal(unwired.ok, false);
  assert.equal(unwired.payload.code, 'phone_auth_not_wired');

  // Wired: the port's own function is what runs, in the owner channel's answer shape.
  const calls = [];
  withPort({
    exportPhoneAuth: () => { calls.push('export'); return { v: 1, devices: [], credentials: [], push: { subs: [], settings: [] } }; },
    importPhoneAuth: (bundle) => { calls.push(bundle); return { inserted: 2, updated: 1, revoked: 0 }; },
  });
  const exported = await reconcilerModule.localOwnerRoute('phoneAuthExport');
  assert.equal(exported.ok, true);
  assert.equal(exported.payload.bundle.v, 1);
  const imported = await reconcilerModule.localOwnerRoute('phoneAuthImport', { bundle: { v: 1 } });
  assert.deepEqual(imported.payload, { ok: true, inserted: 2, updated: 1, revoked: 0 });
  assert.deepEqual(calls, ['export', { v: 1 }], 'the bundle travels through untouched');

  // A port that THROWS is reported as a refusal, never as an unhandled rejection out of the route.
  withPort({ exportPhoneAuth: () => { throw new Error('store busy'); }, importPhoneAuth: () => ({}) });
  const failed = await reconcilerModule.localOwnerRoute('phoneAuthExport');
  assert.equal(failed.ok, false);
  assert.equal(failed.payload.code, 'orchestrator_local_call_failed');
  withPort({ exportPhoneAuth: null, importPhoneAuth: null });
});

test('bootPhoneAuth(S, json) wires the routes, the count reader and the reconciler port', async () => {
  const phoneAuthApi = require('../lib/api/phone-auth');
  const csApi = require('../lib/api/coordinator-switch');
  const { listRegisteredRoutes } = require('../lib/api-router');
  // A store stand-in whose every COUNT answers 3 (two count queries → a parity count of 6).
  const fakeDb = { exec: () => {}, prepare: () => ({ all: () => [], get: () => ({ n: 3 }), run: () => ({}) }) };
  const S = {
    dbModule: { getDb: () => fakeDb, listMachineRows: () => [] },
    hubRoleApi: { ownerContextFor: () => null, forwardOwnerRoute: () => null },
    populationConfiguration: { currentPopulationConfiguration: () => ({ configured: false }) },
  };
  const loop = phoneAuthApi.bootPhoneAuth(S, {});
  try {
    assert.equal(typeof loop.tick, 'function');
    const specs = listRegisteredRoutes().map((route) => route.spec);
    assert.ok(specs.includes('/api/phone-auth/export'), 'the export route is registered');
    assert.ok(specs.includes('/api/phone-auth/import'), 'the import route is registered');

    // The switch's parity reader is installed on the surface that READS it, bound to this box's
    // handle — and the fact it produces is the one the planner gates on.
    const deps = csApi.configure({});
    assert.equal(typeof deps.phoneAuthCount, 'function', 'the facts route got its count reader');
    assert.equal(deps.phoneAuthCount(), 6);
    assert.deepEqual(replica.phoneAuthFacts(deps.phoneAuthCount), { count: 6 });
    // The count is the MACHINE's reading; the PARITY the planner gates on is the reconciler's
    // (`{remaining}` from `phoneAuthProgressFor`, covered by the tests above), so a raw count
    // is deliberately not itself a gate.
    assert.equal(cs.phoneAuthBehind({ phoneAuth: replica.phoneAuthFacts(deps.phoneAuthCount) }), false);

    // The reconciler's port is installed too, bound to the same handle (an empty store exports a
    // valid empty bundle rather than refusing `phone_auth_not_wired`).
    const exported = reconcilerModule.configure().exportPhoneAuth();
    assert.equal(exported.v, 1);
    assert.deepEqual(exported.devices, []);

    // …and a non-coordinator never pulls.
    assert.deepEqual(await phoneAuthApi.pullOnce(), { ran: false, reason: 'not_coordinator' });
  } finally {
    loop.stop();
    reconcilerModule.configure({ phoneAuthPort: { exportPhoneAuth: null, importPhoneAuth: null } });
  }
});
