'use strict';
// @test-inputs: ../lib/owner-presence.js ../lib/owner-presence-runtime.js ../lib/owner-presence-store.js ../lib/migrations/v82-owner-presence.js

// The
// DURABLE half of owner presence — the two core tables a restart reads back.
//
// What this file pins, on a REAL cloned CTM core db (tests/helpers/temp-db.js) through the REAL store
// (lib/owner-presence-store.js) driven by the REAL runtime (lib/owner-presence-runtime.js), with a
// fake clock and an injected persistence seam (runtime.configure({ store })):
//   * Throttle  — two owner changes inside PERSIST_MS are ONE write, the next one after the
//                       window is a second write, and the surface keeps exactly ONE row (upsert);
//   * Gone      — a transition to `gone` ALWAYS writes, even inside the window, and stops
//                       re-writing once written;
//   * Restart   — a NEW runtime over the same db lists the surface as away/gone with its true
//                       age and confidence `stale`, never active/idle, and a live reconnect on the
//                       same surface id supersedes the restored row;
//   * Retention — the hourly prune drops rows older than 30 days, keeps fresher ones, is
//                       idempotent, and clamps a bad bound to the 30-day default;
//   * Flag off  — CTM_OWNER_PRESENCE=0 writes nothing and restores nothing;
//   * Privacy   — the persisted column list is exactly the documented set (no text/url/title/ip/host),
//                       the live table agrees with it, and no payload the runtime hands the store
//                       carries a forbidden field;
//   * An unreachable/throwing store never reaches the tick, and a load that answers
//                       late is retried by the next sweep.
//
// No real machine or person name appears here (privacy terms): the machine is `laptop-a`.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const runtime = require('../lib/owner-presence-runtime');
const presenceStore = require('../lib/owner-presence-store');
const { PERSIST_MS, GRACE_MS } = require('../lib/owner-presence');
const { withClonedDb } = require('./helpers/temp-db');
// The heavy db.js specifier is built with path.join, exactly as tests/machine-labels.test.js and
// tests/machine-row-names.test.js do: this suite opens a CLONED db through the shared helper, binds
// no port and spawns nothing, so it belongs in the unit tier (tools/classify-test-tier.js).
const db = require(path.join(__dirname, '..', 'db.js'));

const T0 = 1_700_000_000_000; // a fixed fake epoch — no wall clock is consulted anywhere below
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
const SURFACE_ID = 'owner-client-1';
const SELF = Object.freeze({ instanceId: 'machine-self-1', displayName: 'laptop-a' });

// DOORS: the loopback owner door (the one a local web tab uses).
const OWNER_LOOPBACK = Object.freeze({
  authenticated: true, isLoopback: true, source: 'loopback',
  scopes: new Set(['read', 'respond', 'create', 'admin', 'sync']), stepUpFresh: true,
});

function coreHandle() { return db.getDomainDb('core'); }
function ownerSocket(clientId = SURFACE_ID) { return { clientId, auth: OWNER_LOOPBACK }; }

/** The runtime's persistence seam: records every call and runs the REAL store on the cloned core db. */
function makeStore(core, overrides = {}) {
  const calls = { persist: [], load: 0 };
  const store = {
    calls,
    persist(payload) {
      calls.persist.push(payload);
      return presenceStore.persistOwnerPresence(core, payload);
    },
    load() {
      calls.load += 1;
      return presenceStore.loadOwnerPresenceRows(core);
    },
    ...overrides,
  };
  return store;
}

function configureRuntime(clock, store) {
  runtime._resetForTest();
  runtime.configure({ now: () => clock.t, bootId: 'boot-test-1', selfIdentity: () => SELF, store });
}

function countSurfaces(core) { return core.prepare('SELECT COUNT(*) AS n FROM owner_presence_surfaces').get().n; }
function surfaceRows(core) { return core.prepare('SELECT * FROM owner_presence_surfaces ORDER BY surface_id').all(); }
function tableColumns(core, table) {
  return core.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}

test.afterEach(() => { runtime._resetForTest(); });

// ------------------------------------------------------------------------------------------------
// The PERSIST_MS throttle and "always on gone"
// ------------------------------------------------------------------------------------------------

test('throttle: two owner changes inside PERSIST_MS are one write; the next one is a second write', async () => {
  await withClonedDb(async () => {
    const core = coreHandle();
    const clock = { t: T0 };
    const store = makeStore(core);
    configureRuntime(clock, store);

    const owner = ownerSocket();
    runtime.noteSocketConnect(owner);
    runtime.noteSocketInput(owner);
    runtime.sweepLocal();
    assert.equal(store.calls.persist.length, 1, 'the first sweep writes the surface');
    assert.equal(countSurfaces(core), 1);

    // A second owner change 30 s later is inside the window: no second write.
    clock.t += 30_000;
    runtime.noteSocketInput(owner);
    runtime.sweepLocal();
    assert.equal(store.calls.persist.length, 1, 'a change inside PERSIST_MS is not persisted');
    assert.equal(countSurfaces(core), 1, 'a surface keeps exactly one row (upsert, never append)');

    // Past the window the next change writes again, and the row is updated in place.
    clock.t += PERSIST_MS - 30_000 + 1;
    runtime.noteSocketInput(owner);
    runtime.sweepLocal();
    assert.equal(store.calls.persist.length, 2, 'the change after the window is a second write');
    assert.equal(countSurfaces(core), 1, 'still one row for one surface');

    const [row] = surfaceRows(core);
    assert.equal(row.surface_id, SURFACE_ID);
    assert.equal(row.machine_instance_id, SELF.instanceId);
    assert.equal(row.machine_display_name, SELF.displayName);
    assert.equal(row.kind, 'web');
    assert.equal(row.door, 'loopback');
    assert.equal(row.state, 'active');
    assert.equal(row.last_input_at_ms, T0 + 30_000 + (PERSIST_MS - 30_000 + 1), 'the row carries the model\'s own receipt clock');
  });
});

test('gone: the transition to gone writes inside the window and stops rewriting once written', async () => {
  await withClonedDb(async () => {
    const core = coreHandle();
    const clock = { t: T0 };
    const store = makeStore(core);
    configureRuntime(clock, store);

    const owner = ownerSocket();
    runtime.noteSocketConnect(owner);
    runtime.noteSocketInput(owner);
    runtime.noteSocketDisconnect(owner);
    runtime.sweepLocal();
    assert.equal(store.calls.persist.length, 1, 'the pre-gone surface is written once');

    // Inside PERSIST_MS of that write (31 s later, past the 30 s grace) the surface is gone — this
    // write must happen anyway, because the model says a `gone` row is always due.
    clock.t += GRACE_MS + 1_000;
    runtime.sweepLocal();
    assert.equal(store.calls.persist.length, 2, 'a gone transition is always persisted');
    assert.equal(store.calls.persist[1].surfaces[0].state, 'gone');
    assert.equal(surfaceRows(core)[0].state, 'gone', 'the durable row says gone, not active');

    // A further sweep inside the window does not write the same gone row again.
    clock.t += 1_000;
    runtime.sweepLocal();
    assert.equal(store.calls.persist.length, 2, 'a gone row is written once');

    assert.equal(countSurfaces(core), 1);
  });
});

// ------------------------------------------------------------------------------------------------
// The restart round-trip
// ------------------------------------------------------------------------------------------------

test('restart: a new runtime over the same db lists the surface away with its true age, never active', async () => {
  await withClonedDb(async () => {
    const core = coreHandle();
    const clock = { t: T0 };
    const firstStore = makeStore(core);
    configureRuntime(clock, firstStore);

    const owner = ownerSocket();
    runtime.noteSocketConnect(owner);
    runtime.noteSocketInput(owner);
    runtime.sweepLocal();
    assert.equal(firstStore.calls.persist.length, 1, 'the pre-restart process persisted the surface');
    assert.equal(surfaceRows(core)[0].state, 'active', 'it was ACTIVE when the process died');

    // The restart: a NEW runtime (fresh in-memory model) and a NEW seam over the SAME db file.
    clock.t += 2 * MINUTE;
    const secondStore = makeStore(core);
    configureRuntime(clock, secondStore);
    assert.equal(secondStore.calls.load, 1, 'boot reads the persisted rows once');

    const rows = runtime.view().surfaces;
    const restored = rows.find((r) => r.surface.surfaceId === SURFACE_ID);
    assert.ok(restored, 'the last known surface is listed after the restart');
    assert.equal(restored.state, 'away', 'a restored row renders away — a persisted `active` is never replayed');
    assert.notEqual(restored.state, 'active');
    assert.notEqual(restored.state, 'idle');
    assert.equal(restored.confidence, 'stale', 'a restored row can never claim freshness');
    assert.ok(restored.inputAgeMs >= 2 * MINUTE, `age is at least the elapsed time (got ${restored.inputAgeMs})`);
    assert.equal(restored.machine.instanceId, SELF.instanceId, 'the row names the machine that wrote it');

    // The summary an agent reads is the persisted answer, and it is honest about the age.
    assert.equal(runtime.view().summary, 'Owner away on laptop-a (web, loopback) 2 min ago.');

    // A live reconnect on the same surface supersedes the restored row.
    runtime.noteSocketConnect(ownerSocket());
    runtime.noteSocketInput(ownerSocket());
    const live = runtime.view().surfaces.find((r) => r.surface.surfaceId === SURFACE_ID);
    assert.equal(live.state, 'active');
    assert.equal(live.confidence, 'local', 'the live surface wins over its restored row');
    assert.equal(runtime.view({ nowMs: clock.t }).surfaces.filter((r) => r.surface.surfaceId === SURFACE_ID).length, 1,
      'no second row for the same surface id');
  });
});

test('restart: a machine that never persisted anything still starts from "No owner surface known."', async () => {
  await withClonedDb(async () => {
    const core = coreHandle();
    const clock = { t: T0 };
    const store = makeStore(core);
    configureRuntime(clock, store);
    assert.equal(store.calls.load, 1);
    assert.deepEqual(runtime.view().surfaces, []);
    assert.equal(runtime.view().summary, 'No owner surface known.');
  });
});

// ------------------------------------------------------------------------------------------------
// Retention
// ------------------------------------------------------------------------------------------------

test('retention: the hourly prune drops rows older than 30 days, keeps fresher ones, is idempotent', async () => {
  await withClonedDb(async () => {
    const core = coreHandle();
    const nowMs = T0;
    const row = (surfaceId, state) => ({ surfaceId, kind: 'web', door: 'loopback', state, lastInputAtMs: nowMs });
    presenceStore.persistOwnerPresence(core, { updatedAtMs: nowMs - 31 * DAY, surfaces: [row('old-surface', 'away')] });
    presenceStore.persistOwnerPresence(core, { updatedAtMs: nowMs - 29 * DAY, surfaces: [row('fresh-surface', 'away')] });
    presenceStore.persistOwnerPresence(core, { updatedAtMs: nowMs - 31 * DAY, origins: [
      { originInstanceId: 'machine-remote-1', surfaceId: 'remote-surface', kind: 'web', door: 'loopback', state: 'away', lastInputAtMs: nowMs, lastHeardAtMs: nowMs },
    ] });
    assert.equal(presenceStore.PRUNE_MAX_AGE_MS, 30 * DAY, 'the retention bound is 30 days');
    assert.equal(countSurfaces(core), 2);
    assert.equal(core.prepare('SELECT COUNT(*) AS n FROM owner_presence_origins').get().n, 1);

    const pruned = presenceStore.pruneOwnerPresence(core, { nowMs });
    assert.equal(pruned.expired, 2, 'the 31-day surface AND the 31-day origin summary are dropped');
    assert.deepEqual(surfaceRows(core).map((r) => r.surface_id), ['fresh-surface'], 'the 29-day row survives');
    assert.equal(core.prepare('SELECT COUNT(*) AS n FROM owner_presence_origins').get().n, 0);

    assert.equal(presenceStore.pruneOwnerPresence(core, { nowMs }).expired, 0, 'a second sweep deletes nothing more');
    // A bad bound clamps to the 30-day default rather than being read as "delete everything".
    assert.equal(presenceStore.pruneOwnerPresence(core, { nowMs, maxAgeMs: -1 }).expired, 0);
    assert.equal(countSurfaces(core), 1);
  });
});

// ------------------------------------------------------------------------------------------------
// The flag
// ------------------------------------------------------------------------------------------------

test('flag: CTM_OWNER_PRESENCE=0 writes nothing and restores nothing', async () => {
  await withClonedDb(async () => {
    const core = coreHandle();
    const clock = { t: T0 };
    // A row persisted by an earlier (flag-on) process is sitting in the db.
    presenceStore.persistOwnerPresence(core, {
      updatedAtMs: T0 - MINUTE,
      surfaces: [{ surfaceId: SURFACE_ID, kind: 'web', door: 'loopback', state: 'active', lastInputAtMs: T0 - MINUTE }],
    });
    assert.equal(countSurfaces(core), 1);

    const previous = process.env.CTM_OWNER_PRESENCE;
    process.env.CTM_OWNER_PRESENCE = '0';
    try {
      const store = makeStore(core);
      configureRuntime(clock, store);
      assert.equal(runtime.enabled(), false);
      assert.deepEqual(runtime.restoreFromStore(), { restored: 0, reason: 'disabled' });
      assert.deepEqual(runtime.view().surfaces, [], 'the flag off means no read-back either');

      const owner = ownerSocket();
      assert.equal(runtime.noteSocketConnect(owner), false);
      assert.equal(runtime.noteSocketInput(owner), false);
      runtime.sweepLocal();
      assert.equal(store.calls.persist.length, 0, 'no write at all while the flag is off');
      assert.equal(store.calls.load, 0, 'and no read-back');
      assert.equal(runtime._persistDue({ nowMs: clock.t + 10 * MINUTE }), false);
      assert.equal(store.calls.persist.length, 0);
    } finally {
      if (previous === undefined) delete process.env.CTM_OWNER_PRESENCE;
      else process.env.CTM_OWNER_PRESENCE = previous;
    }
    assert.equal(runtime.enabled(), true, 'the switch is restored');
  });
});

// ------------------------------------------------------------------------------------------------
// Privacy: the persisted field set
// ------------------------------------------------------------------------------------------------

test('privacy: the persisted columns are exactly the documented set — no text, url, title or ip', async () => {
  await withClonedDb(async () => {
    const core = coreHandle();
    const clock = { t: T0 };
    const store = makeStore(core);
    configureRuntime(clock, store);
    const owner = ownerSocket();
    runtime.noteSocketConnect(owner);
    runtime.noteSocketInput(owner);
    runtime.sweepLocal();
    assert.equal(store.calls.persist.length, 1);

    // The reviewed list, spelled out here so a new column is a failing test rather than a silent write.
    assert.deepEqual([...presenceStore.SURFACE_COLUMNS], [
      'surface_id', 'machine_instance_id', 'machine_display_name', 'kind', 'door', 'state',
      'last_input_at_ms', 'updated_at_ms',
    ]);
    assert.deepEqual([...presenceStore.ORIGIN_COLUMNS], [
      'origin_instance_id', 'surface_id', 'machine_display_name', 'kind', 'door', 'state',
      'last_input_at_ms', 'last_heard_at_ms', 'updated_at_ms',
    ]);
    assert.deepEqual([...presenceStore.COLUMN_LISTS.owner_presence_surfaces], [...presenceStore.SURFACE_COLUMNS]);

    // The live tables agree with the reviewed list, column for column.
    assert.deepEqual(tableColumns(core, 'owner_presence_surfaces'), [...presenceStore.SURFACE_COLUMNS]);
    assert.deepEqual(tableColumns(core, 'owner_presence_origins'), [...presenceStore.ORIGIN_COLUMNS]);

    // ... and nothing in either list is a forbidden payload (checked token by token, so
    // `last_input_at_ms` is not mistaken for an `ip` column).
    const forbidden = new Set(['text', 'url', 'uri', 'title', 'ip', 'host', 'hostname', 'prompt', 'content', 'body', 'path', 'email', 'token', 'secret']);
    for (const column of [...presenceStore.SURFACE_COLUMNS, ...presenceStore.ORIGIN_COLUMNS]) {
      for (const token of column.split('_')) {
        assert.ok(!forbidden.has(token), `forbidden persisted column: ${column}`);
      }
    }

    // The payload the runtime hands the store carries no forbidden field either.
    for (const payload of store.calls.persist) {
      assert.deepEqual(Object.keys(payload).sort(), ['origins', 'surfaces', 'updatedAtMs']);
      for (const row of payload.surfaces) {
        assert.deepEqual(Object.keys(row).sort(), ['door', 'kind', 'lastInputAtMs', 'machineDisplayName', 'machineInstanceId', 'state', 'surfaceId']);
      }
      assert.deepEqual(payload.origins, [], 'a local-only run persists no origin summary');
    }

    // The stored values are ids/closed vocabularies/wall-clock ms only.
    const [stored] = surfaceRows(core);
    assert.ok(['web', 'phone', 'tablet'].includes(stored.kind));
    assert.ok(['loopback', 'owner-session', 'device-token'].includes(stored.door));
    assert.ok(['active', 'idle', 'away', 'gone'].includes(stored.state));
    assert.equal(typeof stored.updated_at_ms, 'number');
    assert.equal(typeof stored.last_input_at_ms, 'number');
  });
});

// ------------------------------------------------------------------------------------------------
// Presence never blocks anything
// ------------------------------------------------------------------------------------------------

test('a throwing or late-answering store never reaches the tick, and a late load is retried', async () => {
  await withClonedDb(async () => {
    const core = coreHandle();
    const clock = { t: T0 };
    // The two tables, created the way the store creates them (ensure-on-first-touch) so the counts
    // below read 0 rather than "no such table".
    presenceStore.persistOwnerPresence(core, {});

    // (a) persist throws -> the sweep still returns, and nothing is recorded in the db.
    const throwing = makeStore(core, {
      persist() { throw new Error('owner worker down'); },
    });
    configureRuntime(clock, throwing);
    const owner = ownerSocket();
    runtime.noteSocketConnect(owner);
    runtime.noteSocketInput(owner);
    assert.doesNotThrow(() => runtime.sweepLocal());
    assert.equal(countSurfaces(core), 0);

    // (b) load throws -> the model stays empty and the runtime keeps working.
    const loadThrows = makeStore(core, { load() { throw new Error('owner worker down'); } });
    configureRuntime(clock, loadThrows);
    assert.deepEqual(runtime.restoreFromStore(), { restored: 0, reason: 'load-failed' });
    assert.deepEqual(runtime.view().surfaces, []);

    // (c) load answers LATE (the boot race): the first read is a promise, the sweep retries it.
    presenceStore.persistOwnerPresence(core, {
      updatedAtMs: T0 - MINUTE,
      surfaces: [{ surfaceId: 'late-surface', kind: 'web', door: 'loopback', state: 'gone', lastInputAtMs: T0 - MINUTE }],
    });
    let loads = 0;
    const late = makeStore(core, {
      load() {
        loads += 1;
        if (loads === 1) return Promise.reject(new Error('db owner not up yet'));
        return presenceStore.loadOwnerPresenceRows(core);
      },
    });
    configureRuntime(clock, late);
    assert.deepEqual(runtime.view().surfaces, [], 'a late read never blocks boot');
    await new Promise((resolve) => setImmediate(resolve)); // let the rejection land
    runtime.sweepLocal(); // the next tick retries the boot-race read
    await new Promise((resolve) => setImmediate(resolve)); // let the resolved read land
    const restored = runtime.view().surfaces.find((r) => r.surface.surfaceId === 'late-surface');
    assert.ok(restored, 'the retried read restores the persisted surface');
    assert.equal(restored.state, 'gone', 'a persisted gone renders gone, never active');
    assert.equal(restored.confidence, 'stale');
  });
});

test('an async boot load that succeeds is issued once — later sweeps never re-read the store', async () => {
  await withClonedDb(async () => {
    const core = coreHandle();
    const clock = { t: T0 };
    presenceStore.persistOwnerPresence(core, {});
    let loads = 0;
    const asyncStore = makeStore(core, {
      load() { loads += 1; return Promise.resolve(presenceStore.loadOwnerPresenceRows(core)); },
    });
    configureRuntime(clock, asyncStore);
    await new Promise((resolve) => setImmediate(resolve));
    for (let i = 0; i < 4; i += 1) {
      clock.t += 30 * 1000;
      runtime.sweepLocal();
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(loads, 1, 'the production (async) restore is a one-shot boot read, not a per-tick reload');
  });
});
