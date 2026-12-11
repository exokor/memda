'use strict';
const S = require('../state');
const createFake = require('../parts/01-create-fake');
const test = require('node:test');
const assert = require('node:assert/strict');
const T0 = 1_700_000_000_000;



// The hub-side machine registry — identity pinning, the health grace walk, self-suspicion, env
// seeding.
//
// Timing: every health transition is driven by an INJECTED clock (deps.now) and an injected
// fetch, so this file has no wall-clock sleeps, no timers, and no network. The one real-DB test
// goes through tests/helpers/temp-db.js (the sanctioned initDb seam) and closes its handle.




S.registry = require('../../../lib/machine-registry');
{ const __split_t = require('../../../tests/helpers/temp-db'); S.withClonedDb = __split_t.withClonedDb; }



test.beforeEach(() => S.registry._resetMachineRegistryStateForTests());

// --- register = pin -----------------------------------------------------------------

test('registerMachine pins the manifest instance id from one successful probe', async () => {
  const db = createFake.createFakeDb();
  const fetchImpl = createFake.manifestFetch({ '127.0.0.1:3556': 'box-a' });

  const result = await S.registry.registerMachine(
    { url: 'http://127.0.0.1:3556/', displayName: 'box-a' },
    { db, fetchImpl, now: () => T0 },
  );

  assert.equal(result.ok, true);
  assert.equal(result.machine.instanceId, 'box-a');
  assert.equal(result.machine.url, 'http://127.0.0.1:3556'); // trailing slash is trimmed
  assert.equal(result.machine.displayName, 'box-a');
  assert.equal(result.machine.enabled, true);
  assert.equal(result.machine.health, 'reachable');
  assert.equal(result.machine.lastSeenAt, T0); // hub clock, not the box's
  assert.deepEqual(fetchImpl.calls, ['http://127.0.0.1:3556/api/sync/manifest']);
  assert.deepEqual(S.registry.listMachines({ db }).machines.map((m) => m.instanceId), ['box-a']);
});

test('the identity probe and the sweep carry the injected peer credential, so a box behind a relay answers', async () => {
  const db = createFake.createFakeDb();
  const seen = [];
  const inner = createFake.manifestFetch({ '127.0.0.1:3556': 'box-a' });
  // Only the MANIFEST leg is recorded here: the agent-auth probe rides the same sweep and sends
  // the same credential (it is asserted on its own below).
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/api/sync/manifest')) seen.push({ url, headers: init.headers });
    return inner(url, init);
  };
  const peerHeaders = { Authorization: 'Bearer test-peer-token', 'X-CTM-Sync-Peer': 'hub-test' };

  const result = await S.registry.registerMachine({ url: 'http://127.0.0.1:3556' }, { db, fetchImpl, peerHeaders, now: () => T0 });
  assert.equal(result.ok, true);
  await S.registry.probeMachinesOnce({ fetchImpl }, { db, peerHeaders, now: () => T0 + 1000 });
  // No credential injected: the probe still goes out, without one.
  await S.registry.probeMachinesOnce({ fetchImpl }, { db, now: () => T0 + 2000 });

  assert.equal(seen.length, 3, 'one manifest dial per registered box per probe');
  assert.deepEqual(seen.map((row) => row.url), [
    'http://127.0.0.1:3556/api/sync/manifest',
    'http://127.0.0.1:3556/api/sync/manifest',
    'http://127.0.0.1:3556/api/sync/manifest',
  ]);
  // A credentialed leg is a SIGNED peer dial — lib/peer-transport.js `peerFetch` signs it,
  // so the credential arrives WITH its Ed25519 proof (the receiver proves the caller from it).
  createFake.assertSignedPeerDial(seen[0].url, seen[0].headers, peerHeaders);
  createFake.assertSignedPeerDial(seen[1].url, seen[1].headers, peerHeaders);
  // No credential injected: the probe still goes out, without one (and so unsigned). The gzip ask
  // is part of the DIAL, not of the credential (lib/machine-registry/parts/01-probe-agent.js adds it
  // next to `Accept` behind CTM_PEER_GZIP, default on), so the uncredentialed leg carries it too —
  // only the credential + its Ed25519 proof are absent.
  const { 'Accept-Encoding': acceptEncoding, ...unsignedRest } = seen[2].headers;
  assert.equal(acceptEncoding, 'gzip');
  assert.deepEqual(unsignedRest, { Accept: 'application/json' });
});

test('every registry write bumps registryRevision (snapshot readers re-read at once); a blip sweep that writes nothing does not', async () => {
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box-1:3556', health: 'reachable', lastSeenAt: T0 })]);
  const r0 = S.registry.registryRevision();
  await S.registry.registerMachine({ url: 'http://127.0.0.1:3556' }, { db, fetchImpl: createFake.manifestFetch({ '127.0.0.1:3556': 'box-a' }), now: () => T0 });
  const r1 = S.registry.registryRevision();
  assert.ok(r1 > r0, 'a registration is a write');
  await S.registry.probeMachinesOnce({ fetchImpl: createFake.manifestFetch({}) }, { db, now: () => T0 + 1000 });
  assert.equal(S.registry.registryRevision(), r1, 'a first miss inside the grace window writes nothing, so nothing to invalidate');
  await S.registry.probeMachinesOnce({ fetchImpl: createFake.manifestFetch({}) }, { db, now: () => T0 + 2000 });
  assert.ok(S.registry.registryRevision() > r1, 'the second miss rewrites health -> a new revision');
});

test('registerMachine falls back to the manifest host label when no display name is given', async () => {
  const db = createFake.createFakeDb();
  const fetchImpl = createFake.manifestFetch({ '192.0.2.4:3556': 'box-4' });
  const result = await S.registry.registerMachine({ url: 'http://192.0.2.4:3556' }, { db, fetchImpl, now: () => T0 });
  assert.equal(result.ok, true);
  assert.equal(result.machine.displayName, '192.0.2.4:3556');
});

test('registerMachine without a url is refused before any probe', async () => {
  const fetchImpl = createFake.manifestFetch({});
  const result = await S.registry.registerMachine({ url: '   ' }, { db: createFake.createFakeDb(), fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'machine_url_required');
  assert.deepEqual(fetchImpl.calls, []);
});

// --- unreachable / mismatch refusals ------------------------------------------------

test('registerMachine refuses machine_unreachable when the box never answers', async () => {
  const db = createFake.createFakeDb();
  const fetchImpl = createFake.manifestFetch({}); // nothing answers
  const result = await S.registry.registerMachine({ url: 'http://dead:3556' }, { db, fetchImpl, now: () => T0 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'machine_unreachable');
  assert.deepEqual(db.writeCalls(), []);
  assert.deepEqual(S.registry.listMachines({ db }).machines, []);
});

test('registerMachine refuses machine_identity_mismatch when a url now serves another box', async () => {
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://127.0.0.1:3556', lastSeenAt: T0 - 1000 })]);
  const fetchImpl = createFake.manifestFetch({ '127.0.0.1:3556': 'box-2' }); // the forward was re-pointed
  const result = await S.registry.registerMachine({ url: 'http://127.0.0.1:3556' }, { db, fetchImpl, now: () => T0 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'machine_identity_mismatch');
  assert.deepEqual(db.writeCalls(), []);
  assert.equal(db.rows.get('box-1').url, 'http://127.0.0.1:3556'); // pinned row untouched
  assert.equal(db.rows.size, 1);
});

test('registerMachine refuses machine_identity_mismatch when the instance id is pinned at another url', async () => {
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://a:3556', lastSeenAt: T0 - 1000 })]);
  const fetchImpl = createFake.manifestFetch({ 'b:3556': 'box-1' });
  const result = await S.registry.registerMachine({ url: 'http://b:3556' }, { db, fetchImpl, now: () => T0 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'machine_identity_mismatch');
  assert.deepEqual(db.writeCalls(), []);
});

test('registerMachine replaces a seeded (never-probed) placeholder instead of keying on the guess', async () => {
  // Seeded rows hold a url but no identity evidence: the URL choice may be re-pinned.
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'unpinned:http://127.0.0.1:3556', url: 'http://127.0.0.1:3556', enabled: 0 })]);
  const fetchImpl = createFake.manifestFetch({ '127.0.0.1:3556': 'box-real' });
  const result = await S.registry.registerMachine({ url: 'http://127.0.0.1:3556' }, { db, fetchImpl, now: () => T0 });
  assert.equal(result.ok, true);
  assert.equal(result.machine.instanceId, 'box-real');
  assert.equal(db.rows.has('unpinned:http://127.0.0.1:3556'), false);
  assert.equal(db.rows.size, 1);
});

test('registerMachine re-registering the same box is idempotent (one row, health refreshed)', async () => {
  const db = createFake.createFakeDb();
  const fetchImpl = createFake.manifestFetch({ '127.0.0.1:3556': 'box-1' });
  await S.registry.registerMachine({ url: 'http://127.0.0.1:3556' }, { db, fetchImpl, now: () => T0 });
  await S.registry.registerMachine({ url: 'http://127.0.0.1:3556', displayName: 'renamed' }, { db, fetchImpl, now: () => T0 + 5000 });
  const machines = S.registry.listMachines({ db }).machines;
  assert.equal(machines.length, 1);
  assert.equal(machines[0].displayName, 'renamed');
  assert.equal(machines[0].lastSeenAt, T0 + 5000);
  assert.equal(machines[0].health, 'reachable');
});

// --- the grace walk (injected clock, no sleeps) --------------------------------------

test('health walk: reachable -> previous health (1 miss) -> unknown (2 misses) -> unreachable (>= 60 s)', async () => {
  // The walk needs a SECOND machine that keeps answering: a sweep in which every enabled machine
  // fails is the self-suspicion case below, and by design it writes nothing.
  let now = T0;
  const db = createFake.createFakeDb([
    createFake.machineRow({ instanceId: 'box-1', displayName: 'box-a', url: 'http://box-1:3556', health: 'reachable', lastSeenAt: T0 }),
    createFake.machineRow({ instanceId: 'box-2', displayName: 'box-b', url: 'http://box-2:3556', health: 'reachable', lastSeenAt: T0 }),
  ]);
  const oneBoxDown = async (url) => {
    const { host } = new URL(url);
    if (host !== 'box-2:3556') throw new Error('ECONNREFUSED');
    return { ok: true, status: 200, json: async () => ({ manifest: { instanceId: 'box-2' } }) };
  };
  const deps = { db, now: () => now };

  // 1st miss: one dropped probe is not news — previous health, no write at all.
  const first = await S.registry.probeMachinesOnce({ fetchImpl: oneBoxDown }, deps);
  assert.equal(first.hubNetworkSuspect, false);
  assert.equal(first.probed, 2);
  assert.equal(db.rows.get('box-1').health, 'reachable');
  assert.equal(db.rows.get('box-1').lastSeenAt, T0);

  // 2nd consecutive miss: `unknown` (2 misses, still inside the 60 s window).
  now = T0 + 15_000;
  const second = await S.registry.probeMachinesOnce({ fetchImpl: oneBoxDown }, deps);
  assert.equal(second.unknown, 1);
  assert.equal(db.rows.get('box-1').health, 'unknown');
  assert.equal(db.rows.get('box-1').lastSeenAt, T0); // a miss never moves last_seen_at
  assert.equal(db.rows.get('box-2').lastSeenAt, now); // the live box moves forward

  // 3rd miss, >= 60 s of silence on the hub clock: `unreachable`.
  now = T0 + 60_001;
  const third = await S.registry.probeMachinesOnce({ fetchImpl: oneBoxDown }, deps);
  assert.equal(third.unreachable, 1);
  assert.equal(db.rows.get('box-1').health, 'unreachable');

  // The box comes back: reachable again, streak cleared, hub clock stamped.
  const allAlive = createFake.manifestFetch({ 'box-1:3556': 'box-1', 'box-2:3556': 'box-2' });
  const recovered = await S.registry.probeMachinesOnce({ fetchImpl: allAlive }, deps);
  assert.equal(recovered.reachable, 2);
  assert.equal(db.rows.get('box-1').health, 'reachable');
  assert.equal(db.rows.get('box-1').lastSeenAt, now);
  assert.equal(S.registry.listMachines({ db }).machines.every((m) => m.pickerState === 'reachable'), true);
});

test('a never-seen machine reads unknown on its first miss and unreachable on the second; a row that HAS answered keeps Unknown != Dead', async () => {
  // Unknown != Dead is narrowed to rows with a recorded SUCCESS. A machine enabled
  // before its first successful probe (last_seen_at still 0) has no measurable silence at all, so the
  // miss count is the only evidence there is: one miss is not a verdict, two consecutive failed
  // attempts are, and the row must stop sitting at `unknown` for ever (invisible on the phone).
  const dead = createFake.manifestFetch({});
  const db = createFake.createFakeDb([createFake.machineRow({ health: 'unknown', lastSeenAt: 0, url: 'http://box-1:3556' })]);
  await S.registry.probeMachinesOnce({ fetchImpl: dead }, { db, now: () => T0 });
  assert.equal(db.rows.get('box-1').health, 'unknown', 'a first miss is not yet a verdict');
  await S.registry.probeMachinesOnce({ fetchImpl: dead }, { db, now: () => T0 });
  assert.equal(db.rows.get('box-1').health, 'unreachable', 'never seen + 2 missed attempts ⇒ unreachable');

  // The half that did NOT change: a row the hub HAS seen answer carries a measured silence, so two
  // misses read `unknown` — Unknown != Dead, and only 60 s of real silence is `unreachable`.
  const seen = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-seen', health: 'reachable', lastSeenAt: T0, url: 'http://box-seen:3556' })]);
  await S.registry.probeMachinesOnce({ fetchImpl: dead }, { db: seen, now: () => T0 });
  await S.registry.probeMachinesOnce({ fetchImpl: dead }, { db: seen, now: () => T0 });
  assert.equal(seen.rows.get('box-seen').health, 'unknown', 'a row that has answered reads unknown at 2 misses, never unreachable');
});

test('a reachable-but-degraded manifest reads unhealthy with a detail, and is not a liveness miss', async () => {
  const db = createFake.createFakeDb([createFake.machineRow({ health: 'reachable', lastSeenAt: T0 - 120_000, url: 'http://box:3556' })]);
  const degraded = createFake.manifestFetch({ 'box:3556': '' }); // answers 200, no instance id
  const result = await S.registry.probeMachinesOnce({ fetchImpl: degraded }, { db, now: () => T0 });
  assert.equal(result.unhealthy, 1);
  const row = db.rows.get('box-1');
  assert.equal(row.health, 'unhealthy');
  assert.equal(row.healthDetail, 'manifest_instance_id_missing');
  assert.equal(row.lastSeenAt, T0); // the box IS up: it answered, so the hub clock moves
  assert.equal(S.registry.listMachines({ db }).machines[0].pickerState, 'unhealthy');
});

// --- a rotated peer names its own reason -----------------------------------------

test('a pinned row whose url now answers a different id reads identity_changed, records which id answered, and clears when it answers its pinned id again', async () => {
  // The row is ALREADY unreachable with the transport detail: the exact state a rotation leaves
  // behind — the box came back under a new identity, so the hub can no longer reach the process it
  // pinned. The new verdict must REPLACE that detail, not be swallowed as "still unreachable".
  const db = createFake.createFakeDb([createFake.machineRow({
    instanceId: 'box-old', displayName: 'old', url: 'http://box-old:3556',
    health: 'unreachable', healthDetail: 'machine_unreachable', lastSeenAt: T0 - 120_000, lastAttemptAt: T0 - 120_000,
  })]);
  // The shared fixture's recordMachineProbe stores only the health columns, so it drops `patch.peer`.
  // The real machines write (db/parts/14-record-sync.js) json_patches a `patch.peer` delta
  // into peer_json in the SAME UPDATE; merge it the same way here, inline, rather than edit the
  // fixture (the fixture is shared by every test file in this directory).
  const baseProbe = db.recordMachineProbe.bind(db);
  db.recordMachineProbe = (instanceId, patch) => {
    const changes = baseProbe(instanceId, patch);
    if (patch && patch.peer && typeof patch.peer === 'object') {
      const row = db.rows.get(instanceId);
      if (row) db.rows.set(instanceId, { ...row, peer: { ...(row.peer || {}), ...patch.peer } });
    }
    return changes;
  };

  // One sweep is enough: the url answers, but as a DIFFERENT instance id.
  const rotated = await S.registry.probeMachinesOnce(
    { fetchImpl: createFake.manifestFetch({ 'box-old:3556': 'box-new' }) },
    { db, now: () => T0 },
  );
  const row = db.rows.get('box-old');
  assert.equal(row.health, 'unreachable', 'identity_changed is a DETAIL, never a new health value');
  assert.equal(row.healthDetail, 'identity_changed');
  assert.equal(row.peer.observedInstanceId, 'box-new', 'the row names WHICH id answered');
  assert.equal(row.peer.observedAt, T0);
  assert.equal(row.lastSeenAt, T0 - 120_000, 'a mismatch is never a success: last_seen_at does not move');
  assert.equal(rotated.unreachable, 1);

  // The box answers its PINNED id again: no stale reason may survive a healthy probe.
  const back = await S.registry.probeMachinesOnce(
    { fetchImpl: createFake.manifestFetch({ 'box-old:3556': 'box-old' }) },
    { db, now: () => T0 + 30_000 },
  );
  const healed = db.rows.get('box-old');
  assert.equal(healed.health, 'reachable');
  assert.equal(healed.healthDetail, '', 'a healthy probe clears the identity detail');
  assert.equal(healed.lastSeenAt, T0 + 30_000);
  assert.equal(back.reachable, 1);
});

// --- self-suspicion ---------------------------------------------------------------

test('all-down sweep reports hubNetworkSuspect AND the grace walk still runs (suppression would freeze stale health forever when away from home)', async () => {
  const db = createFake.createFakeDb([
    createFake.machineRow({ instanceId: 'box-1', url: 'http://box-1:3556', health: 'reachable', lastSeenAt: T0 }),
    createFake.machineRow({ instanceId: 'box-2', url: 'http://box-2:3556', health: 'unknown', lastSeenAt: T0 }),
  ]);
  const dead = createFake.manifestFetch({});
  // 10 minutes of silence: well past UNREACHABLE_AFTER_MS, so both walk to `unreachable`.
  const result = await S.registry.probeMachinesOnce({ fetchImpl: dead }, { db, now: () => T0 + 10 * 60_000 });

  assert.equal(result.hubNetworkSuspect, true);
  assert.equal(result.probed, 2);
  assert.equal(result.unreachable, 2);
  assert.equal(db.rows.get('box-1').health, 'unreachable');
  assert.equal(db.rows.get('box-2').health, 'unreachable');
  assert.equal(S.registry.listMachines({ db }).hubNetworkSuspect, true);
});

test('a lone registered machine that is down walks to unreachable, with hubNetworkSuspect as advisory context', async () => {
  const db = createFake.createFakeDb([createFake.machineRow({ health: 'reachable', lastSeenAt: T0 })]);
  const dead = createFake.manifestFetch({});
  const result = await S.registry.probeMachinesOnce({ fetchImpl: dead }, { db, now: () => T0 + 10 * 60_000 });
  assert.equal(result.hubNetworkSuspect, true);
  assert.equal(result.probed, 1);
  assert.equal(result.unreachable, 1);
  assert.equal(db.rows.get('box-1').health, 'unreachable');
});

test('a hub-side blip is absorbed by the grace thresholds, not by suppression: one all-down sweep inside the window writes nothing', async () => {
  const db = createFake.createFakeDb([
    createFake.machineRow({ instanceId: 'box-1', url: 'http://box-1:3556', health: 'reachable', lastSeenAt: T0 }),
    createFake.machineRow({ instanceId: 'box-2', url: 'http://box-2:3556', health: 'reachable', lastSeenAt: T0 }),
  ]);
  const deps = { db, now: () => T0 + 1000 }; // 1 s of silence: inside every grace threshold

  // Sweep 1: the hub's network blips; both miss ONCE — first miss keeps the previous health,
  // so nothing is written, but the sweep still says hubNetworkSuspect.
  const blip = await S.registry.probeMachinesOnce({ fetchImpl: createFake.manifestFetch({}) }, deps);
  assert.equal(blip.hubNetworkSuspect, true);
  assert.equal(blip.reachable, 2); // histogram of RESULTING health: both kept `reachable`
  assert.deepEqual(db.writeCalls(), []);

  // Sweep 2: the hub is back; box-2 is genuinely gone. Its miss streak is now 2 (the blip
  // counted — one real miss is one miss), so box-2 honestly reads `unknown`.
  const partial = createFake.manifestFetch({ 'box-1:3556': 'box-1' });
  const result = await S.registry.probeMachinesOnce({ fetchImpl: partial }, deps);
  assert.equal(result.hubNetworkSuspect, false);
  assert.equal(result.reachable, 1);
  assert.equal(result.unknown, 1);
  assert.equal(db.rows.get('box-1').health, 'reachable');
  assert.equal(db.rows.get('box-2').health, 'unknown');
});

// --- zero machines ⇒ zero probe traffic ----------------------------------------------

test('probeMachinesOnce makes zero fetch calls when no machine is registered', async () => {
  const db = createFake.createFakeDb();
  const fetchImpl = createFake.manifestFetch({ 'box:3556': 'box-1' });
  const result = await S.registry.probeMachinesOnce({ fetchImpl }, { db, now: () => T0 });
  assert.equal(result.probed, 0);
  assert.equal(result.hubNetworkSuspect, false);
  assert.deepEqual(fetchImpl.calls, []);
  assert.deepEqual(db.writeCalls(), []);
});

test('probeMachinesOnce never probes a DISABLED row (seeded machines are inert until enabled)', async () => {
  const db = createFake.createFakeDb([createFake.machineRow({ enabled: 0, health: 'unknown', lastSeenAt: 0 })]);
  const fetchImpl = createFake.manifestFetch({ 'box:3556': 'box-1' });
  const result = await S.registry.probeMachinesOnce({ fetchImpl }, { db, now: () => T0 });
  assert.equal(result.probed, 0);
  assert.deepEqual(fetchImpl.calls, []);
  assert.equal(S.registry.listMachines({ db }).machines[0].pickerState, 'unknown');
});

test('a reachable box is asked its own sign-in truth with the peer bearer, and the verdict is stored per machine', async () => {
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  const inner = createFake.boxFetch({ 'box:3556': 'box-1' }, { 'box:3556': createFake.loginStateBody(false, true) });
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push({ url, headers: init.headers }); return inner(url, init); };
  const peerHeaders = { Authorization: 'Bearer test-peer-token', 'X-CTM-Sync-Peer': 'hub-test' };

  const result = await S.registry.probeMachinesOnce({ fetchImpl }, { db, peerHeaders, now: () => T0 });
  assert.equal(result.ok, true);
  assert.equal(result.reachable, 1);

  // The box's own host sample and its own skill inventory are read on the SAME
  // pass (each with its own 60 s stamp), so one sweep over one reachable box is exactly these legs.
  assert.deepEqual(inner.calls, [
    'http://box:3556/api/sync/manifest',
    // The identity-pinned box's own safe access summary, first of the post-probe legs.
    // This double has no route for it (it falls through to the manifest body), so the hub stores
    // nothing — the leg is still exercised, and it never fails the sweep.
    'http://box:3556/api/access/status',
    'http://box:3556/api/providers/login-state',
    // The box's own available-agents presence rides the same pass and the same stamp.
    'http://box:3556/api/models/available-agents',
    'http://box:3556/api/agent-skills/inventory',
    // The box's own model availability rides the same pass, before the host sample (the
    // stats leg owns the loop's `continue`, so a read placed after it would be skipped on a
    // warm tick).
    'http://box:3556/api/models/availability',
    'http://box:3556/api/host/stats?latest=1',
  ]);
  // Every leg is the SAME signed peer dial — the credential AND its Ed25519 proof, verified
  // against the signer's own key — so a mirrored box behind a relay answers. The credential headers
  // alone are no longer enough for the receiver; the proof has to ride every leg.
  assert.equal(seen.length, inner.calls.length, 'the recorded headers cover every dialled leg');
  for (const row of seen) createFake.assertSignedPeerDial(row.url, row.headers, peerHeaders);

  assert.deepEqual(S.registry.agentAuthFor('box-1'), { claude: 'signed_out', codex: 'signed_in', checkedAt: T0 });
  assert.equal(S.registry.agentAuthFor('box-never-probed'), null, 'a machine never fetched has no verdict at all');
});

test('the sign-in verdict is reused for under 60 s and re-read at 60 s or more (injected clock)', async () => {
  let now = T0;
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  const fetchImpl = createFake.boxFetch({ 'box:3556': 'box-1' }, { 'box:3556': createFake.loginStateBody(true, true) });
  const deps = { db, now: () => now };

  await S.registry.probeMachinesOnce({ fetchImpl }, deps);
  assert.equal(fetchImpl.loginCalls().length, 1);

  now = T0 + 59_999;
  await S.registry.probeMachinesOnce({ fetchImpl }, deps);
  assert.equal(fetchImpl.loginCalls().length, 1, 'a sweep under 60 s reuses the stored verdict');

  now = T0 + 60_000;
  await S.registry.probeMachinesOnce({ fetchImpl }, deps);
  assert.equal(fetchImpl.loginCalls().length, 2, 'at 60 s the verdict is re-read');
  assert.equal(S.registry.agentAuthFor('box-1').checkedAt, T0 + 60_000);
});

test('a box whose manifest probe fails is never asked about its CLIs, and its stored verdict is left alone', async () => {
  let now = T0;
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box-1:3556', health: 'reachable', lastSeenAt: T0 })]);
  await S.registry.probeMachinesOnce(
    { fetchImpl: createFake.boxFetch({ 'box-1:3556': 'box-1' }, { 'box-1:3556': createFake.loginStateBody(false, true) }) },
    { db, now: () => now },
  );
  assert.deepEqual(S.registry.agentAuthFor('box-1'), { claude: 'signed_out', codex: 'signed_in', checkedAt: T0 });

  // Nothing answers now: the sweep is a liveness walk, not a CLI walk — and the last verdict we
  // hold is still true as far as we know, so it is never blanked to 'unknown'.
  const dead = createFake.boxFetch({}, {});
  now = T0 + 5 * 60_000;
  await S.registry.probeMachinesOnce({ fetchImpl: dead }, { db, now: () => now });
  assert.deepEqual(dead.loginCalls(), []);
  assert.deepEqual(S.registry.agentAuthFor('box-1'), { claude: 'signed_out', codex: 'signed_in', checkedAt: T0 });
});

test('a 500, an unparseable body or a throwing probe reads unknown/unknown and never fails the sweep', async () => {
  const badJson = () => ({ ok: true, status: 200, json: async () => { throw new Error('not json'); } });
  const thrower = () => { throw new Error('socket hang up'); };
  const cases = [['http 500', 500], ['unparseable body', badJson], ['transport throw', thrower]];
  for (const [what, spec] of cases) {
    S.registry._resetMachineRegistryStateForTests();
    const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
    const fetchImpl = createFake.boxFetch({ 'box:3556': 'box-1' }, { 'box:3556': spec });
    const result = await S.registry.probeMachinesOnce({ fetchImpl }, { db, now: () => T0 });
    assert.equal(result.ok, true, what);
    assert.equal(result.reachable, 1, what);
    assert.deepEqual(S.registry.agentAuthFor('box-1'), { claude: 'unknown', codex: 'unknown', checkedAt: T0 }, what);
  }
});

test('zero enabled machines means zero login-state fetches', async () => {
  const fetchImpl = createFake.boxFetch({ 'box:3556': 'box-1' }, { 'box:3556': createFake.loginStateBody(true, true) });
  const empty = await S.registry.probeMachinesOnce({ fetchImpl }, { db: createFake.createFakeDb(), now: () => T0 });
  assert.equal(empty.probed, 0);
  assert.deepEqual(fetchImpl.calls, []);

  const disabledDb = createFake.createFakeDb([createFake.machineRow({ enabled: 0, health: 'unknown', lastSeenAt: 0 })]);
  const second = await S.registry.probeMachinesOnce({ fetchImpl }, { db: disabledDb, now: () => T0 });
  assert.equal(second.probed, 0);
  assert.deepEqual(fetchImpl.calls, []);
  assert.equal(S.registry.agentAuthFor('box-1'), null);
});

// --- the box's own agent presence --------------------------------------------

test('a box that says it HAS the dsh agent reads {dsh:{available:true}}', async () => {
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  const fetchImpl = createFake.boxFetch({ 'box:3556': 'box-1' }, { 'box:3556': createFake.loginStateBody(true, true) }, {}, {}, { 'box:3556': createFake.availableAgentsBody(true) });

  const result = await S.registry.probeMachinesOnce({ fetchImpl }, { db, now: () => T0 });
  assert.equal(result.ok, true);
  assert.deepEqual(S.registry.agentAvailabilityFor('box-1'), { dsh: { available: true } });
  // Only the compact presence is kept — never the paths the body carried.
  assert.equal(JSON.stringify(S.registry.agentAvailabilityFor('box-1')).includes('/box/node_modules'), false);
});

test('a box that says it does NOT have the DeepSeek Harness reads {dsh:{available:false}}', async () => {
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  const fetchImpl = createFake.boxFetch({ 'box:3556': 'box-1' }, { 'box:3556': createFake.loginStateBody(true, true) }, {}, {}, { 'box:3556': createFake.availableAgentsBody(false) });

  await S.registry.probeMachinesOnce({ fetchImpl }, { db, now: () => T0 });
  assert.deepEqual(S.registry.agentAvailabilityFor('box-1'), { dsh: { available: false } });
});

test('a never-read machine has no verdict at all (null), and a first failure stores nothing', async () => {
  assert.equal(S.registry.agentAvailabilityFor('box-never-probed'), null, 'never read is null, never a false');

  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  // 404 = a box older than this route; nothing was stored, so the machine still has NO verdict.
  const fetchImpl = createFake.boxFetch({ 'box:3556': 'box-1' }, { 'box:3556': createFake.loginStateBody(true, true) }, {}, {}, { 'box:3556': 404 });
  await S.registry.probeMachinesOnce({ fetchImpl }, { db, now: () => T0 });
  assert.equal(S.registry.agentAvailabilityFor('box-1'), null);
});

test('a later failed read KEEPS the last value (Unknown != Dead)', async () => {
  let now = T0;
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  // First pass: the box says it has dsh.
  await S.registry.probeMachinesOnce(
    { fetchImpl: createFake.boxFetch({ 'box:3556': 'box-1' }, { 'box:3556': createFake.loginStateBody(true, true) }, {}, {}, { 'box:3556': createFake.availableAgentsBody(true) }) },
    { db, now: () => now },
  );
  assert.deepEqual(S.registry.agentAvailabilityFor('box-1'), { dsh: { available: true } });

  // Second pass, one full stamp later: the same box is asked again and cannot answer.
  const dropLast = () => { throw new Error('socket hang up'); };
  now = T0 + 61_000;
  await S.registry.probeMachinesOnce(
    { fetchImpl: createFake.boxFetch({ 'box:3556': 'box-1' }, { 'box:3556': createFake.loginStateBody(true, true) }, {}, {}, { 'box:3556': dropLast }) },
    { db, now: () => now },
  );
  assert.deepEqual(S.registry.agentAvailabilityFor('box-1'), { dsh: { available: true } }, 'a failed read keeps the value we hold');

  // A non-JSON 200 is not an answer either — same KEEP.
  now = T0 + 122_000;
  await S.registry.probeMachinesOnce(
    { fetchImpl: createFake.boxFetch({ 'box:3556': 'box-1' }, { 'box:3556': createFake.loginStateBody(true, true) }, {}, {}, { 'box:3556': () => ({ ok: true, status: 200, json: async () => { throw new Error('not json'); } }) }) },
    { db, now: () => now },
  );
  assert.deepEqual(S.registry.agentAvailabilityFor('box-1'), { dsh: { available: true } });
});

test('a presence CHANGE is registry news; an identical re-read is not', async () => {
  // Two runs that differ in ONE thing only — whether the second read flips the presence — so the
  // revision delta between them is exactly the presence notice and nothing else (the health/login/
  // models legs write identically in both).
  async function revisionDeltaOnSecondSweep(flipTo) {
    S.registry._resetMachineRegistryStateForTests();
    const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
    let now = T0;
    let dsh = true;
    // A FRESH boxFetch per call, so the body is built at call time and the closure sees the flip.
    const fetchImpl = (url, init) => createFake.boxFetch(
      { 'box:3556': 'box-1' }, { 'box:3556': createFake.loginStateBody(true, true) }, {}, {},
      { 'box:3556': createFake.availableAgentsBody(dsh) },
    )(url, init);

    await S.registry.probeMachinesOnce({ fetchImpl }, { db, now: () => now });
    const before = S.registry.registryRevision();
    now = T0 + 61_000; // one full AGENT_AUTH_REFRESH_MS, so the read is re-issued
    dsh = flipTo;
    await S.registry.probeMachinesOnce({ fetchImpl }, { db, now: () => now });
    return S.registry.registryRevision() - before;
  }

  const identical = await revisionDeltaOnSecondSweep(true);
  const changed = await revisionDeltaOnSecondSweep(false);
  assert.equal(changed, identical + 1, 'the box losing the harness is exactly one extra registry write');
});

test('a box whose manifest probe fails is never asked about its agents, and its verdict is left alone', async () => {
  let now = T0;
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box-1:3556', health: 'reachable', lastSeenAt: T0 })]);
  await S.registry.probeMachinesOnce(
    { fetchImpl: createFake.boxFetch({ 'box-1:3556': 'box-1' }, {}, {}, {}, { 'box-1:3556': createFake.availableAgentsBody(false) }) },
    { db, now: () => now },
  );
  assert.deepEqual(S.registry.agentAvailabilityFor('box-1'), { dsh: { available: false } });

  const dead = createFake.boxFetch({}, {});
  now = T0 + 5 * 60_000;
  await S.registry.probeMachinesOnce({ fetchImpl: dead }, { db, now: () => now });
  assert.deepEqual(dead.agentsCalls(), []);
  assert.deepEqual(S.registry.agentAvailabilityFor('box-1'), { dsh: { available: false } });
});

// --- seeding (env seed) ----------------------------------------------------------------

test('seeding inserts one DISABLED row per configured peer and never duplicates', () => {
  const db = createFake.createFakeDb();
  const peers = [
    { instanceId: 'box-1', url: 'http://127.0.0.1:3556' },
    { instanceId: '', url: 'http://192.0.2.9:3556' },
  ];

  assert.deepEqual(S.registry.seedMachinesFromSyncPeers({ db, peers }), { seeded: 2, skipped: 0 });
  const rows = db.listMachineRows();
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.enabled === 0), 'env seeding never auto-enables');
  const pinned = rows.find((row) => row.instanceId === 'box-1');
  assert.equal(pinned.displayName, 'box-1');
  const unpinned = rows.find((row) => row.instanceId.startsWith('unpinned:'));
  assert.equal(unpinned.displayName, '192.0.2.9:3556'); // the url host, since there is no id
  assert.equal(S.registry.listMachines({ db }).machines.every((m) => m.visible === false), true);

  // Idempotent: a second boot re-seeds nothing.
  assert.deepEqual(S.registry.seedMachinesFromSyncPeers({ db, peers }), { seeded: 0, skipped: 2 });
  assert.equal(db.listMachineRows().length, 2);
});

test('seeding reads CTM_SYNC_PEERS through the caller-injected parser (the registry never requires hosted-sync-worker: that would be a dependency cycle)', () => {
  const { parseSyncPeers } = require('../../../lib/hosted-sync-worker');
  const db = createFake.createFakeDb();
  const env = { CTM_SYNC_PEERS: 'box-9=http://127.0.0.1:9999' };
  assert.deepEqual(S.registry.seedMachinesFromSyncPeers({ db, env, parseSyncPeers }), { seeded: 1, skipped: 0 });
  assert.equal(db.listMachineRows()[0].instanceId, 'box-9');
  // No peers and no parser injected: nothing to seed — the registry never falls back to a
  // require of the sync worker.
  const empty = createFake.createFakeDb();
  assert.deepEqual(S.registry.seedMachinesFromSyncPeers({ db: empty, env: { CTM_SYNC_PEERS: 'box-9=http://127.0.0.1:9999' } }), { seeded: 0, skipped: 0 });
  assert.deepEqual(empty.listMachineRows(), []);
});

test('seeding never overwrites an already-registered machine', () => {
  const db = createFake.createFakeDb();
  const peers = [{ instanceId: 'box-1', url: 'http://127.0.0.1:3556' }];
  S.registry.seedMachinesFromSyncPeers({ db, peers });
  db.upsertMachineRow({ instanceId: 'box-1', displayName: 'box-a', url: 'http://127.0.0.1:3556', memdaUrl: '', enabled: 1 });
  assert.deepEqual(S.registry.seedMachinesFromSyncPeers({ db, peers }), { seeded: 0, skipped: 1 });
  assert.equal(db.rows.get('box-1').enabled, 1);
  assert.equal(db.rows.get('box-1').displayName, 'box-a');
});

// --- rollup ----------------------------------------------------------------------------

test('summarizeMachines counts every health state and reports the sweep verdict', async () => {
  const db = createFake.createFakeDb([
    createFake.machineRow({ instanceId: 'box-1', url: 'http://box-1:3556', health: 'reachable', lastSeenAt: T0 }),
    createFake.machineRow({ instanceId: 'box-2', url: 'http://box-2:3556', health: 'unhealthy' }),
    createFake.machineRow({ instanceId: 'box-3', url: 'http://box-3:3556', health: 'unknown' }),
    createFake.machineRow({ instanceId: 'box-4', url: 'http://box-4:3556', health: 'unreachable' }),
  ]);
  const alive = createFake.manifestFetch({ 'box-1:3556': 'box-1', 'box-3:3556': '' });
  await S.registry.probeMachinesOnce({ fetchImpl: alive }, { db, now: () => T0 });
  const summary = S.registry.summarizeMachines({ db });
  // The key set IS HEALTH_STATES — a verdict added to the registry's list can never go uncounted.
  assert.deepEqual(Object.keys(summary).filter((key) => key !== 'count' && key !== 'hubNetworkSuspect'), S.registry.HEALTH_STATES.slice());
  assert.deepEqual(summary, { count: 4, reachable: 1, unknown: 0, unreachable: 1, unhealthy: 2, restarting: 0, hubNetworkSuspect: false });
});

test('summarizeMachines on an empty registry is all zeroes', () => {
  assert.deepEqual(S.registry.summarizeMachines({ db: createFake.createFakeDb() }), {
    count: 0, reachable: 0, unknown: 0, unreachable: 0, unhealthy: 0, restarting: 0, hubNetworkSuspect: false,
  });
});

// --- the real SQL path (db.js owner zone) ---------------------------------------------------

test('db.js machines table round-trips through the owner functions (real cloned DB)', async () => {
  const dbModule = require('../../../db');
  await S.withClonedDb(async () => {
    const core = dbModule.getDomainDb('core');
    const table = core.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='machines'").get();
    assert.equal(table && table.name, 'machines', 'machines DDL is created by the boot ladder');

    assert.deepEqual(dbModule.listMachineRows(), []);
    assert.equal(dbModule.upsertMachineRow({
      instanceId: 'box-a', displayName: 'box-a', url: 'http://127.0.0.1:3556', memdaUrl: '', enabled: 1,
    }), 1);
    assert.equal(dbModule.upsertMachineRow({
      instanceId: 'box-seed', displayName: '', url: 'http://127.0.0.1:9999', memdaUrl: '', enabled: 0,
    }), 1);

    const rows = dbModule.listMachineRows();
    assert.deepEqual(rows.map((row) => row.instanceId), ['box-a', 'box-seed']);
    assert.equal(rows[0].displayName, 'box-a');
    assert.equal(rows[1].enabled, 0);
    assert.equal(rows[0].health, 'unknown');
    assert.equal(rows[0].lastSeenAt, 0);

    assert.equal(dbModule.recordMachineProbe('box-a', { health: 'reachable', healthDetail: '', lastSeenAt: T0 }), 1);
    const probed = dbModule.listMachineRows().find((row) => row.instanceId === 'box-a');
    assert.equal(probed.health, 'reachable');
    assert.equal(probed.lastSeenAt, T0);

    // Re-registering keeps one row (instance_id is the primary key) and updates the label.
    assert.equal(dbModule.upsertMachineRow({
      instanceId: 'box-a', displayName: 'renamed', url: 'http://127.0.0.1:3556', memdaUrl: 'http://127.0.0.1:3557', enabled: 1,
    }), 1);
    assert.equal(dbModule.listMachineRows().length, 2);
    assert.equal(dbModule.listMachineRows()[0].memdaUrl, 'http://127.0.0.1:3557');

    assert.equal(dbModule.deleteMachineRow('box-seed'), 1);
    assert.deepEqual(dbModule.listMachineRows().map((row) => row.instanceId), ['box-a']);
    // Unknown ids are a no-op, never an error.
    assert.equal(dbModule.deleteMachineRow('nope'), 0);
    assert.equal(dbModule.recordMachineProbe('nope', { health: 'reachable' }), 0);
    assert.equal(dbModule.upsertMachineRow({ instanceId: '', url: '' }), 0);
  }, { dbModule });
});

test('the registry reads and writes the real table through the owner functions end to end', async () => {
  const dbModule = require('../../../db');
  await S.withClonedDb(async () => {
    const fetchImpl = createFake.manifestFetch({ '127.0.0.1:3556': 'box-a' });
    const registered = await S.registry.registerMachine(
      { url: 'http://127.0.0.1:3556', displayName: 'box-a' },
      { db: dbModule, fetchImpl, now: () => T0 },
    );
    assert.equal(registered.ok, true);
    assert.equal(registered.machine.instanceId, 'box-a');

    const sweep = await S.registry.probeMachinesOnce({ fetchImpl }, { db: dbModule, now: () => T0 + 1000 });
    assert.equal(sweep.probed, 1);
    assert.equal(sweep.reachable, 1);
    assert.equal(dbModule.listMachineRows()[0].lastSeenAt, T0 + 1000);
    assert.equal(S.registry.summarizeMachines({ db: dbModule }).reachable, 1);
  }, { dbModule });
});

test('on the real store, the peer reader carries the identity-change stamp — stamp-only AND beside a memberKey', async () => {
  // The identity_changed test above exercises the FAKE object store, whose `recordMachineProbe` merges `patch.peer`
  // inline and never serialises it. Production goes through `machines.peer_json`: `recordMachineProbe`
  // (db/parts/14-record-sync.js:813) json_patches the stamp into the column, and the READER
  // (db/parts/08-migrate-to-2.js `_machinePeer`, via `listMachineRows -> _machineRow`) is what every
  // consumer (`session-context-locator.js skipReasonOf`, `machine-labels.js`, `hub-bridge-box.js`) reads.
  // This is the test the fake store cannot write: a real `peer_json` column carrying the stamp.
  const dbModule = require('../../../db');
  const crypto = require('node:crypto');
  const memberKey = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  await S.withClonedDb(async () => {
    // (a) stamp-only: a rotated box whose key was never repinned has NO valid memberKey in peer_json.
    // The reader must still return a peer object carrying the stamp, or the skipped entry names no id.
    dbModule.upsertMachineRow({ instanceId: 'box-stamp', displayName: 'stamp', url: 'http://box-stamp:3556', enabled: 1 });
    assert.equal(dbModule.recordMachineProbe('box-stamp', {
      health: 'unreachable', healthDetail: 'identity_changed', lastSeenAt: 0, attemptAt: T0,
      peer: { observedInstanceId: 'box-stamp-new', observedAt: T0 },
    }), 1);
    const stampOnly = dbModule.listMachineRows().find((row) => row.instanceId === 'box-stamp');
    assert.equal(stampOnly.peer.observedInstanceId, 'box-stamp-new', 'the stamp-only row names the id that answered');
    assert.equal(stampOnly.peer.observedAt, T0);
    assert.equal(stampOnly.peer.memberKey, undefined, 'a stamp-only peer has no key, and carries none');

    // (b) a valid memberKey AND the stamp: additive, the key is never displaced by the stamp.
    dbModule.upsertMachineRow({ instanceId: 'box-key', displayName: 'key', url: 'http://box-key:3556', enabled: 1, peer: { memberKey } });
    assert.equal(dbModule.recordMachineProbe('box-key', {
      health: 'unreachable', healthDetail: 'identity_changed', lastSeenAt: 0, attemptAt: T0,
      peer: { observedInstanceId: 'box-key-new', observedAt: T0 + 5 },
    }), 1);
    const keyed = dbModule.listMachineRows().find((row) => row.instanceId === 'box-key');
    assert.equal(keyed.peer.memberKey, memberKey, 'the pinned key survives the stamp');
    assert.equal(keyed.peer.observedInstanceId, 'box-key-new');
    assert.equal(keyed.peer.observedAt, T0 + 5);

    // (c) the stamp is BOTH-or-nothing: an id with no positive clock is not a stamp, and the key-only
    // shape is what reads back (no half-stamp invented from junk).
    dbModule.upsertMachineRow({ instanceId: 'box-half', displayName: 'half', url: 'http://box-half:3556', enabled: 1, peer: { memberKey } });
    assert.equal(dbModule.recordMachineProbe('box-half', {
      health: 'unreachable', healthDetail: 'identity_changed', lastSeenAt: 0, attemptAt: T0,
      peer: { observedInstanceId: 'box-half-new', observedAt: 0 },
    }), 1);
    const half = dbModule.listMachineRows().find((row) => row.instanceId === 'box-half');
    assert.equal(half.peer.observedInstanceId, undefined, 'no positive clock ⇒ not a stamp');
    assert.equal(half.peer.memberKey, memberKey, 'the pinned key is untouched');

    // (d) the pre-fix shape is preserved: a row with no peer block at all still reads `peer: null`.
    dbModule.upsertMachineRow({ instanceId: 'box-none', displayName: 'none', url: 'http://box-none:3556', enabled: 1 });
    assert.equal(dbModule.listMachineRows().find((row) => row.instanceId === 'box-none').peer, null);
  }, { dbModule });
});

test('a box serving /api/host/stats lands in its row as stats.sample.load1 after ONE sweep', async () => {
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  const sample = { at: T0, load1: 1.25, cores: 20, lastUsedAt: T0 - 5000, tasks: { running: 2, needsYou: 0, idle: 1, workers: 0 } };
  const fetchImpl = createFake.machineFetch({
    manifests: { 'box:3556': createFake.manifestBody('box-1') },
    logins: { 'box:3556': createFake.loginStateBody(true, true) },
    stats: { 'box:3556': createFake.hostStatsBody(sample) },
  });

  await S.registry.probeMachinesOnce({ fetchImpl }, { db, machinePool: createFake.createNoPool(), now: () => T0 });

  const row = S.registry.listMachines({ db }).machines[0];
  // The row carries the `seeded` honesty bit, false for a sample this sweep really read.
  assert.deepEqual(row.stats, { sample, checkedAt: T0, seeded: false });
  assert.equal(row.stats.sample.load1, 1.25);
  // lastUsedAt is the machine's own newest session create, not a hub-side stamp.
  assert.equal(row.lastUsedAt, T0 - 5000);
  assert.deepEqual(S.registry.hostStatsFor('box-1'), { sample, checkedAt: T0 });
  assert.equal(S.registry.hostStatsFor('never-probed'), null, 'a box never read has no sample at all');
  assert.deepEqual(fetchImpl.callsFor('/api/host/stats'), ['http://box:3556/api/host/stats?latest=1']);
});

test('a box that stops answering keeps its last stats, and checkedAt does NOT advance', async () => {
  let now = T0;
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  const sample = { at: T0, load1: 3.5, lastUsedAt: T0 - 1000 };
  await S.registry.probeMachinesOnce(
    { fetchImpl: createFake.machineFetch({ manifests: { 'box:3556': createFake.manifestBody('box-1') }, stats: { 'box:3556': createFake.hostStatsBody(sample) } }) },
    { db, machinePool: createFake.createNoPool(), now: () => now },
  );
  const first = S.registry.hostStatsFor('box-1');
  assert.equal(first.checkedAt, T0);

  // Five minutes later the box is silent: the sample we hold is still the truth we measured, and the
  // stamp does NOT move — a reader must be able to see it is 5 minutes old, not freshly confirmed.
  now = T0 + 5 * 60_000;
  await S.registry.probeMachinesOnce({ fetchImpl: createFake.machineFetch({}) }, { db, machinePool: createFake.createNoPool(), now: () => now });
  assert.deepEqual(S.registry.hostStatsFor('box-1'), first);
  assert.equal(S.registry.listMachines({ db }).machines[0].stats.checkedAt, T0);
});

test('a second sweep inside 60 s does not re-read the host sample (its own refresh stamp)', async () => {
  let now = T0;
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  const fetchImpl = createFake.machineFetch({ manifests: { 'box:3556': createFake.manifestBody('box-1') }, stats: { 'box:3556': createFake.hostStatsBody({ at: T0, load1: 1 }) } });
  const deps = { db, machinePool: createFake.createNoPool(), now: () => now };

  await S.registry.probeMachinesOnce({ fetchImpl }, deps);
  assert.equal(fetchImpl.callsFor('/api/host/stats').length, 1);

  now = T0 + 59_999;
  await S.registry.probeMachinesOnce({ fetchImpl }, deps);
  assert.equal(fetchImpl.callsFor('/api/host/stats').length, 1, 'inside the window the stored sample is reused');

  now = T0 + 60_000;
  await S.registry.probeMachinesOnce({ fetchImpl }, deps);
  assert.equal(fetchImpl.callsFor('/api/host/stats').length, 2, 'at 60 s the sample is re-read');
  assert.equal(S.registry.hostStatsFor('box-1').checkedAt, T0 + 60_000);
});

test('a failed stats read on a box whose manifest answers keeps the sample AND its checkedAt; the retry waits 60 s', async () => {
  let now = T0;
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  const sample = { at: T0, load1: 2 };
  const deps = { db, machinePool: createFake.createNoPool(), now: () => now };
  await S.registry.probeMachinesOnce(
    { fetchImpl: createFake.machineFetch({ manifests: { 'box:3556': createFake.manifestBody('box-1') }, stats: { 'box:3556': createFake.hostStatsBody(sample) } }) },
    deps,
  );
  assert.deepEqual(S.registry.hostStatsFor('box-1'), { sample, checkedAt: T0 });

  // The box is alive (manifest answers) but its stats route fails: "stats stale" must be driven by
  // the stats read itself, so checkedAt stays at the last SUCCESSFUL read.
  const statsDown = createFake.machineFetch({ manifests: { 'box:3556': createFake.manifestBody('box-1') } });
  now = T0 + 60_000;
  await S.registry.probeMachinesOnce({ fetchImpl: statsDown }, deps);
  assert.deepEqual(S.registry.hostStatsFor('box-1'), { sample, checkedAt: T0 });
  assert.equal(statsDown.callsFor('/api/host/stats').length, 1, 'the failed read was attempted');

  // The attempt itself still gates the refresh: inside 60 s of the failed attempt, no re-read.
  now = T0 + 60_000 + 59_999;
  await S.registry.probeMachinesOnce({ fetchImpl: statsDown }, deps);
  assert.equal(statsDown.callsFor('/api/host/stats').length, 1, 'a failed attempt is not retried inside 60 s');
});

test('displayName/favorite/hidden/os/arch/hostname come from the manifest the sweep read (row label is the fallback)', async () => {
  const db = createFake.createFakeDb([
    createFake.machineRow({ instanceId: 'box-1', displayName: 'row-label', url: 'http://box-1:3556', health: 'reachable', lastSeenAt: T0 }),
    createFake.machineRow({ instanceId: 'box-2', displayName: 'bare', url: 'http://box-2:3556', health: 'reachable', lastSeenAt: T0 }),
  ]);
  const fetchImpl = createFake.machineFetch({
    manifests: {
      'box-1:3556': createFake.manifestBody('box-1', {
        displayName: 'Box A 128G', favorite: true, hidden: true, os: 'linux', arch: 'aarch64', hostname: 'box-a',
      }),
      // A legacy box (an older manifest, no executionHost): the row's own label is the fallback.
      'box-2:3556': createFake.manifestBody('box-2'),
    },
  });

  await S.registry.probeMachinesOnce({ fetchImpl }, { db, machinePool: createFake.createNoPool(), now: () => T0 });

  const [box1, box2] = S.registry.listMachines({ db }).machines;
  assert.equal(box1.displayName, 'Box A 128G');
  assert.equal(box1.favorite, true);
  assert.equal(box1.hidden, true);
  assert.equal(box1.os, 'linux');
  assert.equal(box1.arch, 'aarch64');
  assert.equal(box1.hostname, 'box-a');
  assert.equal(box2.displayName, 'bare');
  assert.equal(box2.favorite, false);
  assert.equal(box2.hidden, false);
  assert.equal(box2.os, '');

  // The peer owns its name (this replaced an older rule that kept the row label), so an identity-proved manifest name is persisted to the row as the last-known name.
  assert.equal(db.rows.get('box-1').displayName, 'Box A 128G');
  // A manifest with no name invents nothing: the row keeps its own label.
  assert.equal(db.rows.get('box-2').displayName, 'bare');
});

test('the probe dials row.urls in order, uses the first URL that answers as OURS, and re-points the row', async () => {
  const db = createFake.createFakeDb([createFake.machineRow({
    instanceId: 'box-1', url: 'http://lan:3556', urls: ['http://lan:3556', 'http://relay:9443'],
    displayName: 'box', health: 'reachable', lastSeenAt: T0,
  })]);
  const fetchImpl = createFake.machineFetch({ manifests: { 'relay:9443': createFake.manifestBody('box-1') } });

  const result = await S.registry.probeMachinesOnce({ fetchImpl }, { db, machinePool: createFake.createNoPool(), now: () => T0 });

  assert.equal(result.reachable, 1);
  // The dead LAN URL was tried FIRST, then the relay origin answered (in dial order).
  assert.deepEqual(fetchImpl.callsFor('/api/sync/manifest'), [
    'http://lan:3556/api/sync/manifest',
    'http://relay:9443/api/sync/manifest',
  ]);
  // The answering URL became the row's dial address (the existing owner write path, not a new op).
  assert.equal(db.rows.get('box-1').url, 'http://relay:9443');
  assert.deepEqual(db.rows.get('box-1').urls, ['http://lan:3556', 'http://relay:9443'], 'urls_json is the roster list and is untouched');
  assert.equal(S.registry.listMachines({ db }).machines[0].url, 'http://relay:9443');
  // ...and the per-machine legs after the manifest used the URL that answered, not the dead one.
  assert.deepEqual(fetchImpl.callsFor('/api/host/stats'), ['http://relay:9443/api/host/stats?latest=1']);
});

test('a URL answering as ANOTHER box is refused and the next one is dialled', async () => {
  const db = createFake.createFakeDb([createFake.machineRow({
    instanceId: 'box-1', url: 'http://a:3556', urls: ['http://a:3556', 'http://b:3556'], health: 'reachable', lastSeenAt: T0,
  })]);
  const fetchImpl = createFake.machineFetch({ manifests: { 'a:3556': createFake.manifestBody('box-other'), 'b:3556': createFake.manifestBody('box-1') } });

  const result = await S.registry.probeMachinesOnce({ fetchImpl }, { db, machinePool: createFake.createNoPool(), now: () => T0 });
  assert.equal(result.reachable, 1);
  assert.equal(db.rows.get('box-1').url, 'http://b:3556');
});

test('a machine counts as unreachable only after ALL its URLs failed (hubNetworkSuspect stays honest)', async () => {
  // One URL dead, one answering: the hub is fine, so this is NOT self-suspicion.
  const partialDb = createFake.createFakeDb([createFake.machineRow({
    instanceId: 'box-1', url: 'http://lan:3556', urls: ['http://lan:3556', 'http://relay:9443'], health: 'reachable', lastSeenAt: T0,
  })]);
  const partial = await S.registry.probeMachinesOnce(
    { fetchImpl: createFake.machineFetch({ manifests: { 'relay:9443': createFake.manifestBody('box-1') } }) },
    { db: partialDb, machinePool: createFake.createNoPool(), now: () => T0 },
  );
  assert.equal(partial.hubNetworkSuspect, false);
  assert.equal(partial.reachable, 1);

  // Every URL silent: `machine_unreachable`, so the sweep reports self-suspicion.
  S.registry._resetMachineRegistryStateForTests();
  const deadDb = createFake.createFakeDb([createFake.machineRow({
    instanceId: 'box-1', url: 'http://lan:3556', urls: ['http://lan:3556', 'http://relay:9443'], health: 'reachable', lastSeenAt: T0,
  })]);
  const dead = await S.registry.probeMachinesOnce(
    { fetchImpl: createFake.machineFetch({}) },
    { db: deadDb, machinePool: createFake.createNoPool(), now: () => T0 + 10 * 60_000 },
  );
  assert.equal(dead.hubNetworkSuspect, true);
  assert.equal(dead.unreachable, 1);
});

test('the sweep adopts a strictly NEWER pulled roster (rows replaced, self never written) and ignores an older one', async () => {
  const db = createFake.createFakeDb([
    createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 }),
    createFake.machineRow({ instanceId: 'stale-box', url: 'http://stale:3556', health: 'unknown', lastSeenAt: 0 }),
    // A legacy env-token box this hub registered by hand is never a pool member.
    // (disabled so the later sweeps do not probe it: the assertion is only about the roster delete.)
    createFake.machineRow({ instanceId: 'legacy-env', url: 'http://legacy:3556', enabled: 0, health: 'reachable', lastSeenAt: T0 }),
  ]);
  const pool = createFake.createFakePool({ version: { revision: 2, updatedAt: T0 - 1000, by: 'them' }, members: ['box-1', 'stale-box'] });
  const newer = {
    ok: true,
    poolId: 'testpool',
    version: { revision: 3, updatedAt: T0, by: 'them' },
    members: [
      { instanceId: 'self-1', urls: ['http://self:3556'] },
      { instanceId: 'box-9', urls: ['http://9:3556', 'http://relay9:9443'] },
    ],
  };
  const r0 = S.registry.registryRevision();
  await S.registry.probeMachinesOnce(
    { fetchImpl: createFake.machineFetch({ manifests: { 'box:3556': createFake.manifestBody('box-1') }, roster: newer }) },
    // A GETTER, not the id itself: identity is only ready after boot while a sweep repeats forever.
    { db, machinePool: pool, selfInstanceId: () => 'self-1', now: () => T0 },
  );

  assert.deepEqual(pool.rosterVersion(), { revision: 3, updatedAt: T0, by: 'them' }, 'the pulled version is stored verbatim');
  assert.deepEqual(pool.members(), ['box-9'], 'membership = the pulled ids minus self');
  assert.deepEqual(db.rosterCalls().map((call) => call.members.map((m) => m.instanceId)), [['box-9']]);
  assert.equal(db.rosterCalls()[0].selfInstanceId, 'self-1');
  assert.ok(db.rows.has('box-9'), 'the pushed member is upserted');
  assert.equal(db.rows.has('self-1'), false, 'a member never writes its own row');
  assert.equal(db.rows.has('stale-box'), false, 'a PRIOR member the roster no longer lists is deleted');
  assert.ok(db.rows.has('legacy-env'), 'a legacy env-token row is never deleted by a roster pull');
  assert.deepEqual(db.rosterCalls()[0].removable, ['box-1', 'stale-box'], 'only prior members are removable');
  assert.ok(S.registry.registryRevision() > r0, 'adopting a roster IS a registry write');

  // An EQUAL or OLDER version is ignored: no roster write, no version change, no ROSTER revision bump.
  // The two sweeps do run their normal probe walk, and exactly ONE write comes out of it — box-9, the
  // row the adoption above created and nothing had probed before, walks its 2nd consecutive miss to
  // `unreachable` (a never-seen row has no measurable silence, so the miss count is the
  // evidence). That is a real verdict move, not a roster write. box-1 answers again with an unchanged
  // verdict AND an unchanged attempt stamp, so it writes nothing (see 01-probe-agent.js).
  const before = S.registry.registryRevision();
  const writesBefore = db.writeCalls().length;
  const equal = { ...newer, version: { revision: 3, updatedAt: T0, by: 'them' } };
  const older = { ...newer, version: { revision: 1, updatedAt: 1, by: 'them' } };
  for (const roster of [equal, older]) {
    await S.registry.probeMachinesOnce(
      { fetchImpl: createFake.machineFetch({ manifests: { 'box:3556': createFake.manifestBody('box-1') }, roster }) },
      { db, machinePool: pool, selfInstanceId: 'self-1', now: () => T0 },
    );
  }
  assert.equal(db.rosterCalls().length, 1, 'only the newer roster was adopted');
  assert.deepEqual(pool.rosterVersion(), { revision: 3, updatedAt: T0, by: 'them' }, 'an ignored roster never moves the stored version');
  const ignoredWrites = db.writeCalls().slice(writesBefore);
  assert.deepEqual(ignoredWrites.map((call) => call.action), ['recordMachineProbe'], 'the ignored rosters wrote nothing: the only write is the probe walk');
  assert.equal(ignoredWrites[0].instanceId, 'box-9', 'and it is box-9 walking to unreachable, never a roster write');
  assert.equal(S.registry.registryRevision(), before + 1, 'exactly one bump, from that one probe write');
});

test('no pool means no roster call at all (roster pulling is a pool-only leg)', async () => {
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  const fetchImpl = createFake.machineFetch({
    manifests: { 'box:3556': createFake.manifestBody('box-1') },
    roster: { ok: true, version: { revision: 9, updatedAt: T0, by: 'them' }, members: [] },
  });
  await S.registry.probeMachinesOnce({ fetchImpl }, { db, machinePool: createFake.createNoPool(), now: () => T0 });
  assert.deepEqual(fetchImpl.callsFor('/api/pool/roster'), []);
  assert.deepEqual(db.rosterCalls(), []);
});

test('every registry write bumps registryRevision — a dial-order re-point does; a bookkeeping-only refresh does not', async () => {
  const db = createFake.createFakeDb([createFake.machineRow({
    instanceId: 'box-1', url: 'http://lan:3556', urls: ['http://lan:3556', 'http://relay:9443'], health: 'reachable', lastSeenAt: T0,
  })]);
  const r0 = S.registry.registryRevision();
  await S.registry.probeMachinesOnce(
    { fetchImpl: createFake.machineFetch({ manifests: { 'relay:9443': createFake.manifestBody('box-1') } }) },
    { db, machinePool: createFake.createNoPool(), now: () => T0 },
  );
  const r1 = S.registry.registryRevision();
  assert.ok(r1 > r0, 're-pointing the row at the URL that answered is a registry write');

  // Second sweep, same hub clock: nothing about the row changed, so nothing is invalidated (a
  // snapshot reader keeps its copy and the catalog does not rebuild for a probe that learned nothing).
  await S.registry.probeMachinesOnce(
    { fetchImpl: createFake.machineFetch({ manifests: { 'relay:9443': createFake.manifestBody('box-1') } }) },
    { db, machinePool: createFake.createNoPool(), now: () => T0 },
  );
  assert.equal(S.registry.registryRevision(), r1);
});