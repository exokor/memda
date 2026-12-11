'use strict';

// tests/offlan-lkg-invariant.test.js
//
// THE INVARIANT META-TEST. An outbound-only pool member must ALWAYS keep a dialable off-LAN way home.
// This test drives the REAL writers of the coordinator row — `db.upsertMachineRow`, the probe sweep
// (`registry.probeMachinesOnce`), `db.replaceRosterMachines` (and the real `POST /api/pool/roster`
// receive leg), the successor re-key (`lib/machine-successor.js rekeyMachineReferences`) and the
// pool-uplink origin memory (`lib/pool-uplink-origin-memory.js`) — and after EVERY step asserts that
// the member's dial plan for the coordinator still names a `relay` candidate for `https://relay.example`.
//
// The plan is read through `lib/pool-uplink-boot.js`'s own plan builder: the `assignment` reader that
// `startPoolUplinkAtBoot` hands `lib/pool-uplink.js` (`lib/pool-uplink-boot.js:635-638`), which returns
// `_poolPlan()`'s own `urls`/`candidateKinds` (`lib/pool-uplink-boot.js:433-500`). That reader faithfully
// re-reads the row from the DB and merges the remembered origins, so a new eraser on any writer
// shows up here as a plan that lost its relay candidate.
//
// A future writer that erases the row's only off-LAN origin without a memory fallback makes this test
// red.
//
// Tier: UNIT. A real cloned temp DB (tests/helpers/temp-db.js, H-4) and a per-test temp data dir; the
// dialer/clock are injected fakes and the identity proof is stubbed to a pass — no port, no wall clock,
// nothing written inside the tree. H-3: generic names only.

// @test-inputs: ../lib/pool-uplink-boot.js ../lib/pool-uplink.js ../lib/pool-uplink-origin-memory.js
//   ../lib/machine-successor.js ../lib/machine-registry/parts/01-probe-agent.js
//   ../lib/api/machine-pool.js ../db/parts/14-record-sync.js ../db/parts/29-replace-roster.js
//   ../lib/machine-peer-key-fill.js ../db.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { withClonedDb } = require('./helpers/temp-db');

const db = require(path.join(__dirname, '..', 'db.js'));
const boot = require('../lib/pool-uplink-boot');
const poolUplinkModule = require('../lib/pool-uplink');
const memory = require('../lib/pool-uplink-origin-memory');
const machineSuccessor = require('../lib/machine-successor');
const registry = require('../lib/machine-registry');
const machinePoolApi = require('../lib/api/machine-pool');
const populationDirectory = require('../lib/population-directory');

// Generic fixtures only.
const COORD = 'coord-a';            // the coordinator id the member's assignment names
const COORD2 = 'coord-a2';          // the id a successor re-key re-mints
const MEMBER = 'member-b';          // this box
const OTHER = 'member-c';           // a third pool member
const ORIGIN = 'https://relay.example';                 // the one off-LAN origin
const LAN = 'https://coord.lan.example.test:3656';      // the coordinator's LAN address (dead off-LAN)
const OTHER_URL = 'https://member-c.lan.example.test:3656';
const TOKEN = 'ctmpool1_fixture.token';

/** base64 of an Ed25519 SPKI DER — the only shape `_normalizeMemberKey` accepts. */
function memberKeyOf() {
  return crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
}

/** Drain the off-tick proof chain (`Promise.resolve().then(async () => { await learn(…) })`). */
const flush = async (ticks = 12) => {
  for (let i = 0; i < ticks; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setImmediate(resolve));
  }
};

/** A fake pool dialer: the boot wiring drives it, but it never opens a socket. */
function makeDialer() {
  return {
    starts: [],
    start() { this.starts.push(1); },
    stop() {},
    isLive() { return false; },
    status() { return []; },
  };
}

/**
 * Boot the production wiring (`startPoolUplinkAtBoot`) with a real DB-backed registry, a fake dialer and
 * a stubbed-to-pass identity proof. Capture the `assignment` / `candidateKinds` readers the boot hands
 * `lib/pool-uplink.js` — that pair IS `_poolPlan()`'s observable output.
 */
function bootRig(dbModule, { coordinatorId = COORD } = {}) {
  const state = { coordinatorId };
  const S = {
    populationConfiguration: {
      currentPopulationConfiguration: () => ({ configured: true, assignment: { poolId: 'pool-x', coordinatorIds: [state.coordinatorId] } }),
      activePoolId: () => 'pool-x',
    },
    machineRegistry: { listMachines: () => ({ machines: dbModule.listMachineRows() }) },
    dbModule,
    populationSelfInstanceId: () => MEMBER,
    _ctmStartTime: 0,
    _listenerServers: [],
    _reachAppServer: null,
  };
  const captured = {};
  const originalStart = poolUplinkModule.start;
  poolUplinkModule.start = (opts) => { captured.opts = opts; return originalStart.call(poolUplinkModule, opts); };
  let uplink = null;
  try {
    uplink = boot.startPoolUplinkAtBoot(S, {
      refreshSession: { _buildInstanceManifest: () => ({ executionHost: { displayName: 'Member' } }) },
      reachApi: { _defaultSelfIdentity: () => ({ displayName: 'Member' }) },
      outboundOnly: () => true,
      dialer: makeDialer(),
      aliasOrigin: '',
      logger: null,
      machineLink: {},
      mesh: null,
      setTimeout: () => 1,
      clearTimeout: () => {},
      // The proof seam: every relay/alias proof PASSES, so `_rememberProvenOrigin` writes the origin
      // to the memory file — exactly the production proof→memory wiring, minus the network.
      verifyOriginIdentity: async () => ({ ok: true, code: 'ok' }),
      upsertMachineRow: (row, opts) => dbModule.upsertMachineRow(row, opts),
    });
  } finally {
    poolUplinkModule.start = originalStart;
  }
  return {
    S,
    state,
    plan: () => { try { return captured.opts.assignment(); } catch { return null; } },
    kinds: () => { try { return captured.opts.candidateKinds(); } catch { return null; } },
    stop: () => { try { uplink.stop(); } catch { /* expected: a rig that never armed */ } },
  };
}

const rowOf = (id) => db.listMachineRows().find((row) => String(row.instanceId) === id) || null;

/** The invariant this whole file exists to pin: the plan still names ORIGIN as a relay candidate. */
function assertRelayCandidate(rig, label) {
  const plan = rig.plan();
  assert.ok(plan && Array.isArray(plan.urls), `${label}: the plan is readable (${JSON.stringify(plan)})`);
  assert.ok(plan.urls.includes(ORIGIN), `${label}: the plan names ${ORIGIN} (plan urls: ${plan.urls.join(', ')})`);
  const kinds = rig.kinds() || [];
  assert.ok(kinds.includes('relay'), `${label}: and it is offered as a relay candidate (kinds: ${kinds.join(', ')})`);
}

/** A 5xx on the manifest path (everything else 404s) — the probe sweep's failure class. */
function fetch5xx(status = 503) {
  return async (url) => {
    const { pathname } = new URL(url);
    await Promise.resolve();
    if (pathname !== '/api/sync/manifest') return { ok: false, status: 404, json: async () => ({}) };
    return { ok: false, status, json: async () => ({}) };
  };
}

/** The pool / directory surfaces `handleRosterPost` reads (the roster-replace test's own shapes). */
function fakePool({ revision = 1, members = [COORD] } = {}) {
  const state = { revision, members: [...members], setMembersCalls: 0, setVersionCalls: 0 };
  return {
    state,
    poolId: () => 'fixturepool',
    isMember: (id) => state.members.includes(id),
    members: () => [...state.members],
    removeMember: async (id) => { state.members = state.members.filter((m) => m !== id); },
    setMembers: async (ids) => { state.setMembersCalls += 1; state.members = [...ids]; return ids; },
    setRosterVersion: async (next) => { state.setVersionCalls += 1; state.revision = Number(next && next.revision) || state.revision; return { revision: state.revision }; },
    rosterVersion: () => ({ revision: state.revision }),
    isNewer: (a, b) => Number(a && a.revision) > Number(b && b.revision),
    isCurrent: (bearer) => bearer === TOKEN,
  };
}

/** One real `POST /api/pool/roster` push, over the real db. */
async function pushRoster(body, { pool = fakePool() } = {}) {
  const sent = [];
  machinePoolApi.configure({
    db,
    pool,
    registry: { noteRegistryChanged: () => {} },
    readJsonRequestBody: async () => body,
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
  });
  await machinePoolApi.handleRosterPost({ headers: { authorization: `Bearer ${TOKEN}` }, ctmAuth: { scopes: new Set(['peer-control']), authenticated: true, provenInstanceId: COORD, peerInstanceId: COORD } }, {});
  assert.equal(sent.length, 1, 'the handler answered exactly once');
  return sent[0];
}

/** Pin this receiver's population assignment to `ids` (the reader `_rosterCoordinatorIds` uses). */
function assignCoordinator(ids) {
  populationDirectory.configure({ configuration: () => ({ configured: true, revision: 1, assignment: { coordinatorIds: ids } }) });
}

test.afterEach(() => {
  populationDirectory._resetForTests();
  try { registry._resetMachineRegistryStateForTests(); } catch { /* expected: never armed */ }
  try { poolUplinkModule.stop(); } catch { /* expected: never armed */ }
  try { poolUplinkModule._resetForTests(); } catch { /* expected: never armed */ }
  boot._resetOriginVerdictsForTests();
});

test('the LKG relay candidate survives every real writer of the coordinator row', async () => {
  await withClonedDb(async (_base, dir) => {
    const savedDataDir = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = dir;
    const coordKey = memberKeyOf();
    let rig = null;
    try {
      fs.rmSync(memory.filePath(dir), { force: true });
      assignCoordinator([COORD]);

      // --- Step 1: a GOOD manifest. The row gets relayOrigins [ORIGIN]; the identity proof passes, so
      //             the origin is REMEMBERED outside the row. ------------------------------------
      db.upsertMachineRow(
        { instanceId: COORD, displayName: 'Coord', url: LAN, urls: [LAN], peer: { memberKey: coordKey, relayOrigins: [ORIGIN] } },
        { peerSource: 'manifest' },
      );
      assert.deepEqual(rowOf(COORD).peer.relayOrigins, [ORIGIN], 'step 1: the good manifest stores the origin');

      rig = bootRig(db, { coordinatorId: COORD });
      await flush(); // the boot proof PASSES and `_rememberProvenOrigin` writes the memory
      assert.deepEqual(memory.readRememberedOrigins(COORD), [ORIGIN], 'step 1: the passing proof remembered the origin');
      assertRelayCandidate(rig, 'step 1 (good manifest)');

      // --- Step 2: an EMPTY manifest (relayOrigins []). It is a no-op for the stored list. ------
      db.upsertMachineRow(
        { instanceId: COORD, displayName: 'Coord', url: LAN, urls: [LAN], peer: { memberKey: coordKey, relayOrigins: [] } },
        { peerSource: 'manifest' },
      );
      await flush();
      assert.deepEqual(rowOf(COORD).peer.relayOrigins, [ORIGIN], 'step 2: the row keeps the stored origin');
      assertRelayCandidate(rig, 'step 2 (empty manifest)');

      // --- Step 3: a KEY-CHANGED empty manifest. The key re-pins, the origins are KEPT. ----
      db.upsertMachineRow(
        { instanceId: COORD, displayName: 'Coord', url: LAN, urls: [LAN], peer: { memberKey: memberKeyOf(), relayOrigins: [] } },
        { peerSource: 'manifest' },
      );
      await flush();
      assert.deepEqual(rowOf(COORD).peer.relayOrigins, [ORIGIN], 'step 3: a re-pin keeps the stored origin');
      assertRelayCandidate(rig, 'step 3 (key-changed empty manifest)');

      // --- Step 4: a 5xx. The probe sweep writes NOTHING (probe.ok guard). -------------------------
      const before5xx = JSON.stringify(rowOf(COORD));
      await registry.probeMachinesOnce(
        { fetchImpl: fetch5xx(503) },
        { db, now: () => 1_700_000_000_000, awayPathProxyExists: false, machinePool: { hasPool: () => false }, healthTransitions: { append: () => {} } },
      );
      assert.equal(JSON.stringify(rowOf(COORD)), before5xx, 'step 4: a 5xx leaves the row byte-identical');
      assertRelayCandidate(rig, 'step 4 (5xx writes nothing)');

      // --- Step 5: a roster that OMITS the coordinator. Omission is not deletion. -------------
      const beforeRoster = JSON.stringify(rowOf(COORD));
      const applied = db.replaceRosterMachines({
        members: [{ instanceId: OTHER, urls: [OTHER_URL] }],
        selfInstanceId: MEMBER,
        removable: [COORD, OTHER],
        sourceInstanceId: OTHER,
        coordinatorId: COORD,
        protectIds: [COORD],
      });
      assert.ok(rowOf(COORD), 'step 5: the omitted coordinator row SURVIVES the full replace');
      assert.equal(JSON.stringify(rowOf(COORD)), beforeRoster, 'step 5: and it is byte-identical');
      assert.ok(applied.upserted >= 1, 'step 5: the named member was upserted');
      assertRelayCandidate(rig, 'step 5 (roster omits the coordinator)');

      // --- Step 6: an EMPTY roster. The POST is refused 400 roster_members_empty; the direct writer
      //             with members:[] and protectIds also deletes nothing. -----------------------------
      const pool = fakePool({ revision: 1, members: [COORD, OTHER] });
      const res = await pushRoster({ version: { revision: 2 }, members: [] }, { pool });
      assert.equal(res.status, 400, `step 6: the empty POST is refused (${JSON.stringify(res.payload)})`);
      assert.equal(res.payload.error, 'roster_members_empty');
      assert.ok(rowOf(COORD), 'step 6: the refused POST deleted no row');

      const beforeEmpty = JSON.stringify(rowOf(COORD));
      db.replaceRosterMachines({
        members: [],
        selfInstanceId: MEMBER,
        removable: [COORD, OTHER],
        sourceInstanceId: COORD,
        coordinatorId: COORD,
        protectIds: [COORD],
      });
      assert.equal(JSON.stringify(rowOf(COORD)), beforeEmpty, 'step 6: the coordinator row survives a direct empty replace, byte-identical');
      assertRelayCandidate(rig, 'step 6 (empty roster)');

      // --- Step 7: a successor re-key coord-a -> coord-a2. The remembered origins move. --------
      const rekeyed = await machineSuccessor.rekeyMachineReferences({ dataDir: dir, fromId: COORD, toId: COORD2 });
      assert.equal(rekeyed.origins, 'rekeyed', 'step 7: the re-key moved the remembered origins');
      assert.deepEqual(memory.readRememberedOrigins(COORD), [], 'step 7: the dead id holds nothing now');
      assert.deepEqual(memory.readRememberedOrigins(COORD2), [ORIGIN], 'step 7: the successor holds the origin');
      rig.state.coordinatorId = COORD2; // the member's assignment follows the re-key
      await flush();
      assertRelayCandidate(rig, 'step 7 (successor re-key)');

      // --- Step 8: a RESTART. Fresh modules against the same data dir; the plan is re-read from disk. -
      rig.stop();
      rig = null;
      delete require.cache[require.resolve('../lib/pool-uplink-boot')];
      delete require.cache[require.resolve('../lib/pool-uplink-origin-memory')];
      delete require.cache[require.resolve('../lib/peer-identity')];
      const bootAfter = require('../lib/pool-uplink-boot'); // a fresh verdict map, as after a restart
      const rig2 = bootRigAfterRestart(bootAfter, db, { coordinatorId: COORD2 });
      try {
        assert.deepEqual(memory.readRememberedOrigins(COORD2, { dataDir: dir }), [ORIGIN], 'step 8: the origin is on disk after the restart');
        assertRelayCandidate(rig2, 'step 8 (restart)');
      } finally {
        rig2.stop();
      }
    } finally {
      if (rig) rig.stop();
      if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
      else process.env.CTM_DATA_DIR = savedDataDir;
    }
  });
});

/**
 * The SAME rig, built from an already-re-required `boot` module (the restart case). Kept beside
 * `bootRig` so the two boot paths cannot drift; the only difference is which module object supplies
 * `startPoolUplinkAtBoot`.
 */
function bootRigAfterRestart(bootModule, dbModule, { coordinatorId }) {
  const state = { coordinatorId };
  const S = {
    populationConfiguration: {
      currentPopulationConfiguration: () => ({ configured: true, assignment: { poolId: 'pool-x', coordinatorIds: [state.coordinatorId] } }),
      activePoolId: () => 'pool-x',
    },
    machineRegistry: { listMachines: () => ({ machines: dbModule.listMachineRows() }) },
    dbModule,
    populationSelfInstanceId: () => MEMBER,
    _ctmStartTime: 0,
    _listenerServers: [],
    _reachAppServer: null,
  };
  const captured = {};
  const originalStart = poolUplinkModule.start;
  poolUplinkModule.start = (opts) => { captured.opts = opts; return originalStart.call(poolUplinkModule, opts); };
  let uplink = null;
  try {
    uplink = bootModule.startPoolUplinkAtBoot(S, {
      refreshSession: { _buildInstanceManifest: () => ({ executionHost: { displayName: 'Member' } }) },
      reachApi: { _defaultSelfIdentity: () => ({ displayName: 'Member' }) },
      outboundOnly: () => true,
      dialer: makeDialer(),
      aliasOrigin: '',
      logger: null,
      machineLink: {},
      mesh: null,
      setTimeout: () => 1,
      clearTimeout: () => {},
      verifyOriginIdentity: async () => ({ ok: true, code: 'ok' }),
      upsertMachineRow: (row, opts) => dbModule.upsertMachineRow(row, opts),
    });
  } finally {
    poolUplinkModule.start = originalStart;
  }
  return {
    state,
    plan: () => { try { return captured.opts.assignment(); } catch { return null; } },
    kinds: () => { try { return captured.opts.candidateKinds(); } catch { return null; } },
    stop: () => { try { uplink.stop(); } catch { /* expected: a rig that never armed */ } },
  };
}
