'use strict';

// @test-inputs: ../lib/machine-id-reown.js ../lib/machine-successor.js ../lib/machine-identity-continuity.js ../lib/hub-bridge.js ../tests/helpers/server-fixture.js

// The BOOT half of the stored-reference
// re-own pass, proven against a REAL server.js child.
//
// THE GAP (live evidence). A machine that re-minted its CTM instance id (`box-old` -> `box-live`,
// alias proof `probe`) keeps appearing as a SECOND, unreachable machine: the alias is durable, but
// thousands of stored ownership/reference rows still name the dead id. No probe runs, no new alias is
// recorded, so the probe-time re-own never fires — only a boot pass closes it.
//
// WHAT THIS FILE PROVES. A scratch `core.db` is seeded (while the child is stopped) with:
//   * a live `machines` row `box-live` and a stale leftover `box-old`;
//   * the durable alias `box-old -> box-live`;
//   * ctm_sessions / resource_leases / startup_tasks / session_asks rows owned by `box-old`;
//   * a HISTORY row (`sync_applied`) naming `box-old`;
//   * a `remote-catalog-last-good.json` entry keyed `box-old`.
// After the SECOND boot (the first only creates the schema), the boot heal's re-own pass must have:
//   * rewritten every RE-OWN column to `box-live`;
//   * left the HISTORY row (`sync_applied`, `ctm_sessions.origin_instance_id`) untouched;
//   * left no session orphaned (every owner resolves to a machine or to self);
//   * folded the roster to one entry per machine (`memberRoster`);
//   * moved the last-good cache key to `box-live`;
//   * changed 0 rows on a second run (idempotent).
//
// TIER: integration — a REAL `server.js` child on a leased port, never 3456/3457. HERMETICITY: the
// child gets a sandboxed HOME and a scratch data dir; no real `claude`/`codex`/`gh` login is spawned.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');

const reown = require('../lib/machine-id-reown');
const continuity = require('../lib/machine-identity-continuity');
const { memberRoster } = require('../lib/hub-bridge');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
const OLD = 'ctm-box-3456-1a2c9c';
const LIVE = 'ctm-box-3456';
const CORE_DB = 'core.db';
const LAST_GOOD_FILE = 'remote-catalog-last-good.json';

const S = { tmpRoot: '', dir: '', home: '', server: null, port: 0, selfId: '' };

// This box is a hub whose identity is its own; the sync loops are off (this file is about identity,
// not fan-out) and the pool loop is quiet so nothing dials the seeded peers.
const KIND_OPTOUT = {
  CTM_SYNC_SETTINGS_ENABLED: '0',
  CTM_SYNC_SESSIONS_ENABLED: '0',
  CTM_SYNC_POLL_INTERVAL_MS: '600000',
  CTM_DEV_INSTANCE: '1',
};

function envFor(port, url) {
  return {
    HOME: S.home,
    CTM_INSTANCE_ID: '',
    CTM_INSTANCE_TAG: 'reown-boot',
    CTM_CANONICAL_PUBLIC_ORIGIN: url,
    ...KIND_OPTOUT,
  };
}

/** Open the booted box's scratch `core.db` (read/write — the test owns this file while the child is stopped). */
function coreDb({ write = false } = {}) {
  const file = path.join(S.dir, CORE_DB);
  assert.ok(fs.existsSync(file), `the child's core.db exists at ${file}`);
  const db = new Database(file, { readonly: !write });
  return db;
}

/**
 * Insert one row, filling every NOT NULL column that has no default with a type-appropriate value so a
 * schema this file does not enumerate can never make the seed throw. The columns this file cares about
 * are always supplied explicitly.
 */
function insertRow(db, table, values) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  for (const col of cols) {
    const numeric = /INT|REAL|NUM/i.test(String(col.type || ''));
    if (!(col.name in values) && col.notnull && col.dflt_value === null && !col.pk) {
      values[col.name] = numeric ? 0 : '';
    }
  }
  const keys = Object.keys(values);
  db.prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
    .run(...keys.map((k) => values[k]));
}

/** Seed the whole world while the child is stopped. */
function seed() {
  const db = coreDb({ write: true });
  try {
    // The live machine and the stale leftover under the retired id.
    insertRow(db, 'machines', { instance_id: LIVE, display_name: 'Live Box', url: 'http://127.0.0.1:1', enabled: 1 });
    insertRow(db, 'machines', { instance_id: OLD, display_name: 'Old Box', url: 'http://127.0.0.1:2', enabled: 1 });
    // The durable proof: this box re-minted OLD -> LIVE.
    insertRow(db, 'machine_id_aliases', { prior_id: OLD, successor_id: LIVE, proof: 'probe', proven_at: 1 });

    // RE-OWN rows (all still name the dead id).
    insertRow(db, 'ctm_sessions', { id: 's1', current_owner_instance_id: OLD, execution_host_instance_id: OLD, origin_instance_id: OLD });
    insertRow(db, 'resource_leases', { resource_type: 'pty', resource_id: 'r1', holder_instance_id: OLD, renewed_at: new Date().toISOString() });
    insertRow(db, 'startup_tasks', { ctm_session_id: 's1', current_owner_instance_id: OLD, origin_instance_id: OLD });
    insertRow(db, 'session_asks', {
      id: 'ask1', from_ctm_session_id: 's0', to_ctm_session_id: 's1', question: 'q', state: 'queued',
      created_at_ms: 1, expires_at_ms: 2, to_machine_instance_id: OLD,
    });
    // A HISTORY row: `sync_applied` is an applied-sync receipt keyed by the WRITER id — never rewritten.
    insertRow(db, 'sync_applied', { source_instance_id: OLD, operation_id: 'op1', sync_seq: 1 });
  } finally {
    db.close();
  }
  // The last-good JSON cache, keyed by the dead id.
  fs.writeFileSync(path.join(S.dir, LAST_GOOD_FILE), JSON.stringify({
    v: 1, machines: { [OLD]: { rows: [], fetchedAt: 123 } },
  }));
}

async function boot() {
  S.server = await startServer({
    ...(S.port ? { port: S.port } : {}),
    dataDir: S.dir,
    readyTimeoutMs: HANG_GUARD_MS,
    env: envFor,
  });
  S.port = S.server.port;
}

async function stop() {
  if (!S.server) return;
  const server = S.server;
  S.server = null;
  await server.stop();
}

function readSessionOwner() {
  const db = coreDb();
  try {
    return db.prepare('SELECT current_owner_instance_id AS owner, execution_host_instance_id AS host, origin_instance_id AS origin FROM ctm_sessions WHERE id = ?').get('s1');
  } finally { db.close(); }
}

before(async () => {
  S.tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reown-boot-'));
  S.dir = path.join(S.tmpRoot, 'box');
  S.home = path.join(S.tmpRoot, 'home');
  fs.mkdirSync(S.home, { recursive: true });
  // Boot 1 creates the schema + migrations, then stops so the seed can run against the real tables.
  await boot();
  await stop();
  seed();
  // Boot 2 runs the boot heal (`_healIdentityContinuity` -> `healSelfFromLineage` -> re-own pass).
  await boot();
  S.selfId = String(readSelfInstanceId());
});

after(async () => {
  await stop();
  try { fs.rmSync(S.tmpRoot, { recursive: true, force: true }); } catch { /* expected: best-effort scratch cleanup */ }
});

/** The booted box's own id, from its minted identity file (the fixture seeds CTM_INSTANCE_ID=''). */
function readSelfInstanceId() {
  try {
    const raw = fs.readFileSync(path.join(S.dir, 'instance-id.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return String(parsed.instance_id || parsed.instanceId || '');
  } catch { /* expected: identity is best-effort here — the orphan check falls back to the machines set */ return ''; }
}

test('boot: every re-own column says the live id and no history column moved', async () => {
  await waitFor(() => {
    const row = readSessionOwner();
    return row && row.owner === LIVE && row.host === LIVE;
  }, { timeoutMs: HANG_GUARD_MS, intervalMs: 100, label: 'boot re-own to rewrite ctm_sessions' });

  const db = coreDb();
  try {
    const session = db.prepare('SELECT current_owner_instance_id AS o, execution_host_instance_id AS h, origin_instance_id AS origin FROM ctm_sessions WHERE id = ?').get('s1');
    assert.equal(session.o, LIVE, 'current owner moved to the live id');
    assert.equal(session.h, LIVE, 'execution host moved to the live id');
    assert.equal(session.origin, OLD, 'origin_instance_id is HISTORY — never rewritten');

    const lease = db.prepare('SELECT holder_instance_id AS h FROM resource_leases WHERE resource_id = ?').get('r1');
    assert.equal(lease.h, LIVE, 'lease holder moved');

    const task = db.prepare('SELECT current_owner_instance_id AS o, origin_instance_id AS origin FROM startup_tasks WHERE ctm_session_id = ?').get('s1');
    assert.equal(task.o, LIVE, 'startup-task owner moved');
    assert.equal(task.origin, OLD, 'startup-task origin is HISTORY — never rewritten');

    const ask = db.prepare('SELECT to_machine_instance_id AS m FROM session_asks WHERE id = ?').get('ask1');
    assert.equal(ask.m, LIVE, 'ask target moved');

    const hist = db.prepare('SELECT source_instance_id AS s FROM sync_applied WHERE operation_id = ?').get('op1');
    assert.equal(hist.s, OLD, 'sync_applied is a history receipt — never rewritten');
  } finally { db.close(); }
});

test('boot: no session is orphaned — every owner resolves to a machine or to self', () => {
  const db = coreDb();
  try {
    const machineIds = new Set(db.prepare('SELECT instance_id AS id FROM machines').all().map((r) => r.id));
    if (S.selfId) machineIds.add(S.selfId);
    const owners = db.prepare('SELECT DISTINCT current_owner_instance_id AS o FROM ctm_sessions').all().map((r) => r.o);
    for (const owner of owners) {
      assert.ok(machineIds.has(owner), `session owner ${owner} resolves to a machine row or to self`);
    }
  } finally { db.close(); }
});

test('boot: the roster holds one entry per machine — the retired id is folded into its successor', async () => {
  const db = coreDb();
  const rows = db.prepare('SELECT instance_id AS instanceId, display_name AS displayName, enabled FROM machines').all()
    .map((r) => ({ instanceId: r.instanceId, displayName: r.displayName, enabled: r.enabled }));
  db.close();
  // `memberRoster` folds through the PROCESS-LOCAL canonical mirror, so load it from the booted box's
  // durable alias rows first (the same load the box itself runs at boot).
  const surface = {
    hubRoleStoreMutate: async (op) => {
      if (op !== 'aliasList') return {};
      const read = coreDb();
      try {
        return {
          aliases: read.prepare('SELECT prior_id AS priorId, successor_id AS successorId, proof, proven_at AS provenAt FROM machine_id_aliases').all(),
        };
      } finally { read.close(); }
    },
  };
  continuity._resetForTests();
  await continuity.refreshAliasMirror({ db: surface });
  const roster = memberRoster(rows, S.selfId || 'no-self');
  const ids = roster.map((r) => r.instanceId);
  assert.equal(ids.filter((id) => id === LIVE).length, 1, 'exactly one entry under the live id');
  assert.ok(!ids.includes(OLD), 'the folded prior id is not a second roster entry');
});

test('boot: the last-good cache key is moved to the live id through the catalog writer', async () => {
  const file = path.join(S.dir, LAST_GOOD_FILE);
  await waitFor(() => {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return parsed && parsed.machines && (LIVE in parsed.machines) && !(OLD in parsed.machines);
    } catch { /* expected: a coalesced write may still be in flight — poll again */ return false; }
  }, { timeoutMs: HANG_GUARD_MS, intervalMs: 200, label: 'last-good cache key rename' });
});

test('boot: a second run changes 0 rows (idempotent)', async () => {
  const db = coreDb({ write: true });
  let result;
  try {
    result = await reown.reownAliasedReferences({
      db, aliases: [{ priorId: OLD, successorId: LIVE }], log: () => {}, env: {},
    });
  } finally { db.close(); }
  assert.equal(result.ok, true);
  assert.equal(result.rows, 0, 'an already-re-owned store changes nothing on a second run');
});
