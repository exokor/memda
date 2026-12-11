'use strict';

// @test-inputs: ../lib/program/owner-auth.js ../lib/machine-identity-continuity.js ../lib/desktop-pairing.js ../lib/desktop-owner-priming.js ../lib/mobile-auth-store.js ../lib/mobile-auth-desktop-store.js

// A re-minted machine id
// must NOT silently un-pair a desktop browser.
//
// `_desktopRowAdmits` used to require `row.paired_via_instance_id === selfId`, string-exact. After a
// re-mint (a data-dir move changed the host fingerprint) the row still names the OLD id while the
// machine's own id is the NEW one, so a paired browser stopped admitting the owner with no visible
// reason. The sender compares
// ALIAS-AWARE: the row admits when the paired id is the current self id, or a PROVEN prior id of the
// SAME machine (`canonicalMachineId(a) === canonicalMachineId(b)` over this machine's own durable alias
// graph). The column is never rewritten (the ownership manifest forbids the restamp).
//
//   Prior id A, self B, alias A->B recorded -> admits (the local-click branch, end to end)
//          no alias -> refuses; an alias of ANOTHER machine -> refuses
//          revoked / expired / wrong-kind -> still refuse
//
// Tier: unit. The direct matrix drives the exported predicate; the end-to-end case drives the REAL
// resolver (`primeOwnerDeviceRow`) then the REAL sync gate (`ownerAuthOf`) over an in-memory store, so
// the call site's own `selfId` wiring is exercised too. No port, no server, no process env mutation.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const ownerAuth = require('../lib/program/owner-auth');
const desktopPairing = require('../lib/desktop-pairing');
const priming = require('../lib/desktop-owner-priming');
const authStore = require('../lib/mobile-auth-store');
const continuity = require('../lib/machine-identity-continuity');

const SELF_NEW = 'box-self-NEW';   // this machine's CURRENT id (what `_selfInstanceId()` answers)
const SELF_OLD = 'box-self-OLD';   // a PROVEN prior id of THIS machine
const OTHER_OLD = 'box-other-OLD'; // another machine's prior id
const OTHER_NEW = 'box-other-NEW'; // another machine's current id
const COOKIE = 'ctm_owner_device';
const PENDING = '/api/programs/grants/pending';

// The hermetic alias-graph fixture: a fake `{ hubRoleStoreMutate }` owner surface that replays the two
// ops `recordAlias`/`refreshAliasMirror` use, exactly as tests/hub-bridge-target-pin.test.js drives it.
function aliasStore() {
  const aliases = [];
  return {
    aliases,
    db: {
      hubRoleStoreMutate: async (op) => {
        if (op === 'aliasRecord') return { alias: {}, replayed: false };
        if (op === 'aliasList') return { aliases };
        if (op === 'successorRekey') return { changed: { responsibilities: [] } };
        return {};
      },
    },
  };
}

async function seedAlias(store, priorId, successorId, proof = 'self', at = store.aliases.length + 1) {
  store.aliases.push({ priorId, successorId, provenAt: at });
  await continuity.recordAlias({ priorId, successorId, proof, at, db: store.db });
}

/** A REAL desktop-browser row (hashed, kind='desktop-browser') on an in-memory store. */
function desktopStore({ pairedVia = SELF_NEW, revoked = false, expired = false } = {}) {
  const db = new Database(':memory:');
  const issued = authStore.createDesktopDeviceToken(db, {
    label: 'Owner page', scopes: ['read', 'respond'], pairedViaInstanceId: pairedVia,
  });
  const id = issued.device.id;
  if (revoked) db.prepare('UPDATE ctm_device_tokens SET revoked_at = ? WHERE id = ?').run(Date.now(), id);
  if (expired) db.prepare('UPDATE ctm_device_tokens SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, id);
  return { db, token: issued.token, id };
}

const LOOPBACK = Object.freeze({ authenticated: true, isLoopback: true, source: 'loopback' });
const cookieHeader = (token) => ({ cookie: `ctm_token=forged; ${COOKIE}=${encodeURIComponent(token)}; other=1` });

/** Drive the local-click branch as production does: resolver first, then the SYNC gate over the attachment. */
async function localGate(db, method, requestPath, headers) {
  const req = { method, url: requestPath, headers, ctmAuth: LOOPBACK };
  await priming.primeOwnerDeviceRow(req, { db, isOwnerAssertedRoute: () => true });
  return { req, auth: ownerAuth.ownerAuthOf(req) };
}

before(() => {
  desktopPairing.configure({ selfInstanceId: () => SELF_NEW });
});

after(() => {
  desktopPairing._resetForTests();
  continuity._resetForTests();
});

beforeEach(() => {
  continuity._resetForTests();
});

// =================================================================================================
// The direct predicate matrix
// =================================================================================================

test('a row paired via the PRIOR id admits when the alias A->B is proven and clears when it is not', async () => {
  const row = { kind: 'desktop-browser', paired_via_instance_id: SELF_OLD };
  continuity._resetForTests();
  assert.equal(ownerAuth._desktopRowAdmits(row, SELF_NEW), false, 'no proof: two different ids are two machines');

  const store = aliasStore();
  await seedAlias(store, SELF_OLD, SELF_NEW);
  assert.equal(ownerAuth._desktopRowAdmits(row, SELF_NEW), true, 'A -> B proven: same machine');
  assert.equal(ownerAuth._desktopRowAdmits({ ...row, paired_via_instance_id: SELF_NEW }, SELF_NEW), true, 'the current id still admits');
});

test('an alias of ANOTHER machine refuses — the graph is identity, never a guess', async () => {
  const store = aliasStore();
  await seedAlias(store, SELF_OLD, OTHER_NEW, 'probe'); // SELF_OLD canonicalizes to ANOTHER machine
  const row = { kind: 'desktop-browser', paired_via_instance_id: SELF_OLD };
  assert.equal(ownerAuth._desktopRowAdmits(row, SELF_NEW), false);
  // And a row paired via the OTHER machine's prior id (canonicalizes to OTHER_NEW) refuses too.
  assert.equal(ownerAuth._desktopRowAdmits({ ...row, paired_via_instance_id: OTHER_OLD }, SELF_NEW), false);
});

test('revoked, expired, wrong-kind and blank-self rows still refuse even with a proven alias', async () => {
  const store = aliasStore();
  await seedAlias(store, SELF_OLD, SELF_NEW);
  const base = { kind: 'desktop-browser', paired_via_instance_id: SELF_OLD };
  assert.equal(ownerAuth._desktopRowAdmits({ ...base, revoked_at: 1 }, SELF_NEW), false, 'revoked');
  assert.equal(ownerAuth._desktopRowAdmits({ ...base, expires_at: Date.now() - 1000 }, SELF_NEW), false, 'expired');
  assert.equal(ownerAuth._desktopRowAdmits({ ...base, kind: 'phone' }, SELF_NEW), false, 'wrong kind');
  assert.equal(ownerAuth._desktopRowAdmits(base, ''), false, 'no self id names nothing');
  assert.equal(ownerAuth._desktopRowAdmits(base, '   '), false, 'a blank self id names nothing');
  assert.equal(ownerAuth._desktopRowAdmits(null, SELF_NEW), false, 'no row');
});

// =================================================================================================
// End to end through the local-click branch: resolver, then the real sync gate
// =================================================================================================

test('a loopback click on a row paired via this machine\'s PRIOR id is admitted after the re-mint', async () => {
  const store = aliasStore();
  await seedAlias(store, SELF_OLD, SELF_NEW);
  const { db, token, id } = desktopStore({ pairedVia: SELF_OLD });

  const { auth } = await localGate(db, 'GET', PENDING, cookieHeader(token));
  // The local-click branch is a LOCAL click: the approver hub is THIS machine's own id.
  assert.deepEqual(auth, { ok: true, client: `desktop:${id}`, source: 'desktop-local', approverHub: SELF_NEW });
});

test('with NO alias the same row is refused (the pre-fix truth, unchanged)', async () => {
  const { db, token } = desktopStore({ pairedVia: SELF_OLD });
  const { auth } = await localGate(db, 'GET', PENDING, cookieHeader(token));
  assert.equal(auth.ok, false);
  assert.equal(auth.code, 'owner_session_required');
});

test('a row paired via ANOTHER machine\'s id (or its prior id) is refused', async () => {
  const store = aliasStore();
  await seedAlias(store, OTHER_OLD, OTHER_NEW, 'probe');
  const foreign = desktopStore({ pairedVia: OTHER_NEW });
  const { auth } = await localGate(foreign.db, 'GET', PENDING, cookieHeader(foreign.token));
  assert.equal(auth.ok, false, 'another machine is another machine');
  assert.equal(auth.code, 'owner_session_required');

  const foreignPrior = desktopStore({ pairedVia: OTHER_OLD });
  const { auth: prior } = await localGate(foreignPrior.db, 'GET', PENDING, cookieHeader(foreignPrior.token));
  assert.equal(prior.ok, false, 'another machine\'s prior id does not open this one either');
  assert.equal(prior.code, 'owner_session_required');
});

test('a REVOKED or EXPIRED row refuses before the alias compare is reached', async () => {
  for (const knobs of [{ revoked: true }, { expired: true }]) {
    const store = aliasStore();
    await seedAlias(store, SELF_OLD, SELF_NEW);
    const { db, token } = desktopStore({ pairedVia: SELF_OLD, ...knobs });
    const { auth } = await localGate(db, 'GET', PENDING, cookieHeader(token));
    assert.equal(auth.ok, false, `refused for ${JSON.stringify(knobs)}`);
    assert.equal(auth.code, 'owner_session_required');
  }
});
