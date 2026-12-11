'use strict';

// @test-inputs: ../lib/api/phone-auth.js ../lib/phone-auth-replica.js ../lib/mobile-auth-store.js ../lib/mobile-push-store.js

// The phone SIGN-IN MIRROR — the flagged pool STANDBY (`assignment.coordinatorIds[1]`) runs the same
// pull the coordinator runs, so the phone's device token is already in its local replica when the
// relay edge moves the phone name to it.
//
// Two behaviours:
//   - with `CTM_RELAY_STANDBY_TAKEOVER` OFF the gate is EXACTLY today's: a non-coordinator reports
//     `not_coordinator` and calls nothing at all.
//   - with the flag ON the standby pulls every member (including the coordinator) and imports the
//     unions, so a coordinator device token resolves on the standby.
//
// Everything runs through the REAL store/replica paths (pairDevice mints a real claim, resolveDeviceToken
// is the same resolver the wall calls). The two db handles are fixtures (`tests/helpers/temp-db.js`).

const test = require('node:test');
const assert = require('node:assert/strict');

const { withClonedDb } = require('./helpers/temp-db');
const authStore = require('../lib/mobile-auth-store');
const replica = require('../lib/phone-auth-replica');
const phoneAuth = require('../lib/api/phone-auth');

const RP_ID = 'box-b.relay.example.test';
const ORIGIN = `https://${RP_ID}`;
const COORD = 'ctm-coord';
const STANDBY = 'ctm-standby';
const FLAG = 'CTM_RELAY_STANDBY_TAKEOVER';

/** Pair one phone on a machine through the store's OWN claim path, exactly as `/m/claim` does. */
function pairDevice(db, label = 'Phone') {
  const claim = authStore.createDeviceClaim(db, { label, scopes: ['read', 'respond'], origin: ORIGIN });
  return authStore.finishDeviceClaim(db, {
    claimId: claim.id,
    secret: claim.secret,
    credential: { id: `cred-${label}`, publicKey: Buffer.from(`pk-${label}`) },
    rpId: RP_ID,
    origin: ORIGIN,
  });
}

/** Wire phone-auth against ONE db and a fixed assignment (`[coordinator, standby]`). */
function configurePhoneAuth(db, self, extra = {}) {
  return phoneAuth.configure({
    flagEnabled: () => true, // the FOLLOW flag stays on; only the TAKEOVER flag is exercised here
    population: {
      currentPopulationConfiguration: () => ({ assignment: { coordinatorIds: [COORD, STANDBY] } }),
    },
    selfInstanceId: () => self,
    memberIds: () => [COORD, STANDBY],
    dbModule: { getDb: () => db },
    log: () => {},
    ...extra,
  });
}

/** Set the takeover flag for the duration of `fn`, then restore it and reset the module deps. */
async function withTakeoverFlag(value, fn) {
  const prev = process.env[FLAG];
  if (value === undefined) delete process.env[FLAG];
  else process.env[FLAG] = String(value);
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env[FLAG];
    else process.env[FLAG] = prev;
    phoneAuth._resetForTests();
  }
}

/* ------------------------------------------------------------------------------------------------
 * flag OFF: the standby pulls nothing, exactly as before
 * ---------------------------------------------------------------------------------------------- */

test('with the takeover flag OFF, a non-coordinator reports not_coordinator and calls nothing', async () => {
  await withClonedDb(async (coordDb) => {
    const { token } = pairDevice(coordDb);
    const bundle = replica.exportPhoneAuth(coordDb);
    // `exportPhoneAuth` selects EVERY local row (no owner filter): the coordinator's own paired device
    // is in what it exports — this is the coverage citation.
    assert.equal(bundle.devices.length, 1, 'the coordinator exports its own paired device');

    await withClonedDb(async (standbyDb) => {
      let forwards = 0;
      configurePhoneAuth(standbyDb, STANDBY, {
        forwardOwnerRoute: async () => { forwards += 1; return { ok: true, payload: { bundle } }; },
      });

      const report = await withTakeoverFlag(undefined, () => phoneAuth.pullOnce());
      assert.deepEqual(report, { ran: false, reason: 'not_coordinator' },
        'the standby is not the coordinator, so with the flag off it does nothing');
      assert.equal(forwards, 0, 'no owner-channel call at all');
      assert.equal(authStore.resolveDeviceToken(standbyDb, token).authenticated, false,
        'and the phone is NOT signed in on the standby');
    });
  });
});

test('the flag never changes the coordinator’s own pull', async () => {
  await withClonedDb(async (memberDb) => {
    const { token } = pairDevice(memberDb);
    const bundle = replica.exportPhoneAuth(memberDb);
    await withClonedDb(async (coordDb) => {
      configurePhoneAuth(coordDb, COORD, {
        forwardOwnerRoute: async () => ({ ok: true, payload: { bundle } }),
      });
      const report = await withTakeoverFlag(undefined, () => phoneAuth.pullOnce());
      assert.equal(report.ran, true, 'the coordinator still pulls with the flag off');
      assert.equal(report.role, 'coordinator');
      assert.equal(authStore.resolveDeviceToken(coordDb, token).authenticated, true, 'the member’s phone is imported');
    });
  });
});

/* ------------------------------------------------------------------------------------------------
 * flag ON: the standby pulls and the coordinator’s device works on it
 * ---------------------------------------------------------------------------------------------- */

test('with the flag ON the standby pulls every member and signs the coordinator’s phone in', async () => {
  await withClonedDb(async (coordDb) => {
    const { token } = pairDevice(coordDb, 'CoordPhone');
    const bundle = replica.exportPhoneAuth(coordDb);

    await withClonedDb(async (standbyDb) => {
      const asked = [];
      configurePhoneAuth(standbyDb, STANDBY, {
        forwardOwnerRoute: async (instanceId, route) => {
          asked.push([instanceId, route]);
          return instanceId === COORD ? { ok: true, payload: { bundle } } : { ok: true, payload: { bundle: { v: 1, devices: [], credentials: [], push: { subs: [], settings: [] } } } };
        },
      });

      // Before the pull the standby has never seen this phone.
      assert.equal(authStore.resolveDeviceToken(standbyDb, token).authenticated, false);

      const report = await withTakeoverFlag('1', () => phoneAuth.pullOnce());
      assert.equal(report.ran, true, 'the standby runs the pull with the flag on');
      assert.equal(report.role, 'standby', 'and reports itself as the standby');
      assert.equal(report.coordinator, COORD);
      // The members loop EXCLUDES self, so the coordinator is the one pulled — the coordinator’s own
      // paired devices are exactly what reaches the standby.
      assert.deepEqual(asked, [[COORD, phoneAuth.ROUTE_EXPORT]], 'the coordinator is pulled over the closed export route');
      assert.equal(report.pulled, 1);
      assert.equal(report.imported, 1);

      const resolved = authStore.resolveDeviceToken(standbyDb, token);
      assert.equal(resolved.authenticated, true, 'the coordinator’s device token now authenticates on the standby');
      assert.equal(resolved.source, 'device-token');
      assert.equal(resolved.device.scopes.includes('respond'), true, 'the scopes travelled with the union');
    });
  });
});

test('a machine that is neither the coordinator nor the standby still pulls nothing', async () => {
  await withClonedDb(async (standbyDb) => {
    let forwards = 0;
    phoneAuth.configure({
      flagEnabled: () => true,
      population: { currentPopulationConfiguration: () => ({ assignment: { coordinatorIds: [COORD, STANDBY] } }) },
      selfInstanceId: () => 'ctm-third',
      memberIds: () => [COORD, STANDBY],
      dbModule: { getDb: () => standbyDb },
      log: () => {},
      forwardOwnerRoute: async () => { forwards += 1; return { ok: true, payload: {} }; },
    });
    const report = await withTakeoverFlag('1', () => phoneAuth.pullOnce());
    assert.deepEqual(report, { ran: false, reason: 'not_coordinator' }, 'a third box is neither role');
    assert.equal(forwards, 0);
  });
});
