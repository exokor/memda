'use strict';

// The `sync_outbox` HARD FLOOR.
//
// The delivered_at-driven peer rule alone cannot keep the table bounded, because it only fires when a
// peer watermark is known. These tests pin the added floor: a row is deletable when it
// is OLDER than the retention window AND BEYOND the newest `keepRows` by `seq`, with the peer
// watermark still capping it whenever one is known. Every case runs against a temp clone — never the
// live database (see the lane's safety rules).

const { test, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The producer + retention halves of
// "no dead outbox". The module object is required so a test can force the INSERT path (the pre-change
// behaviour) while a real owner-pinned assignment is present, which is the only way to produce a
// "run with the INSERT" whose journal bytes can be compared against the shipped no-INSERT run.
const syncOutboxModule = require('../db/parts/01-sync-outbox');

let db;
let tmpDir;
let priorEnv;

// Every name that can turn a peer into a "consumer" of this box's outbox: `CTM_SYNC_PEERS` feeds the
// scheduler gate, and the two id lists feed `_syncConfiguredConsumerPeerIds`. All four are cleared so
// the tests exercise the no-consumer state deliberately.
const ENV_KEYS = ['CTM_DATA_DIR', 'CTM_INSTANCE_ID', 'CTM_TEST_TEMPLATE_ROOT', 'CTM_SYNC_PEERS', 'CTM_SYNC_CONSUMER_PEER_IDS', 'CTM_SYNC_OUTBOX_CONSUMER_IDS'];

const OLD_STAMP = '2000-01-01 00:00:00';

function sqlNow() {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

before(() => {
  priorEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-outbox-retention-'));
  process.env.CTM_DATA_DIR = tmpDir;
  process.env.CTM_INSTANCE_ID = 'ctm-outbox-retention-local';
  process.env.CTM_TEST_TEMPLATE_ROOT = path.join(tmpDir, 'template');
  for (const key of ENV_KEYS.slice(3)) delete process.env[key];
  delete require.cache[require.resolve('../db.js')];
  db = require('../db.js');
  const cloneDir = path.join(tmpDir, 'clone');
  fs.mkdirSync(cloneDir);
  process.env.CTM_DATA_DIR = cloneDir;
  require('../tests/helpers/temp-db').cloneDb(cloneDir, { dbModule: db });
});

after(() => {
  try { db.closeDb({ checkpointMode: 'TRUNCATE' }); }
  finally {
    delete require.cache[require.resolve('../db.js')];
    for (const [key, value] of Object.entries(priorEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function outboxHandle() {
  return db.dbFor('sync_outbox');
}

/** Start from an EMPTY outbox and an EMPTY peer watermark (no watermark known). */
function resetOutbox() {
  const d = outboxHandle();
  d.prepare('DELETE FROM sync_outbox').run();
  d.prepare('DELETE FROM sync_outbox_peer_hwm').run();
  d.prepare("DELETE FROM sqlite_sequence WHERE name = 'sync_outbox'").run();
}

/**
 * Seed explicit rows. `olderThan` lists the seqs that carry a stamp far below any window; every other
 * row is stamped "now", so the window cannot delete it. `delivered_at` stays '' for all of them, as in
 * the observed shape.
 */
function seedOutbox(seqs, olderThan = []) {
  const older = new Set(olderThan);
  const insert = outboxHandle().prepare(`
    INSERT INTO sync_outbox (seq, operation_id, entity_type, entity_id, op, payload, created_at, delivered_at)
    VALUES (?, ?, 'prompt', ?, 'upsert', '{}', ?, '')
  `);
  const now = sqlNow();
  outboxHandle().transaction(() => {
    for (const seq of seqs) insert.run(seq, `retention-op-${seq}`, `retention-entity-${seq}`, older.has(seq) ? OLD_STAMP : now);
  })();
}

function remainingSeqs() {
  return outboxHandle().prepare('SELECT seq FROM sync_outbox ORDER BY seq').all().map((row) => row.seq);
}

/**
 * Seed rows whose payload is exactly `bytes` ASCII characters, so a `keepBytes` budget has a
 * deterministic boundary (`length(payload) == bytes`). Same shape as `seedOutbox` otherwise.
 */
function seedOutboxWithPayloadBytes(seqs, bytes, olderThan = []) {
  const older = new Set(olderThan);
  const payload = 'x'.repeat(bytes);
  const insert = outboxHandle().prepare(`
    INSERT INTO sync_outbox (seq, operation_id, entity_type, entity_id, op, payload, created_at, delivered_at)
    VALUES (?, ?, 'prompt', ?, 'upsert', ?, ?, '')
  `);
  const now = sqlNow();
  outboxHandle().transaction(() => {
    for (const seq of seqs) insert.run(seq, `bytes-op-${seq}`, `bytes-entity-${seq}`, payload, older.has(seq) ? OLD_STAMP : now);
  })();
}


function countDeliveredRows() {
  return outboxHandle().prepare("SELECT COUNT(*) AS n FROM sync_outbox WHERE COALESCE(delivered_at, '') != ''").get().n;
}

// --- a population-configured box has NO legacy outbox reader

const POPULATION_POOL = 'pool-outbox-retention';

/** The empty outbox + empty journal, as a configured box sees them. */
function resetOutboxAndJournal() {
  resetOutbox();
  const d = db.getDomainDb('core');
  // fanout carries an FK to entries: delete the referencing side first.
  d.prepare('DELETE FROM population_history_fanout WHERE pool_id = ?').run(POPULATION_POOL);
  d.prepare('DELETE FROM population_history_entries WHERE pool_id = ?').run(POPULATION_POOL);
  d.prepare('DELETE FROM population_history_sources WHERE pool_id = ?').run(POPULATION_POOL);
  d.prepare('DELETE FROM population_history_replicas WHERE pool_id = ?').run(POPULATION_POOL);
}

/** `_populationHistoryConfigured` is module-internal (not on the db.js surface). */
function populationConfigured() {
  return syncOutboxModule._populationHistoryConfigured();
}

/**
 * Pin the owner-pinned local assignment this box IS the primary of — the state in which
 * `_populationHistoryConfigured()` is true and the legacy outbox has no reader. `coordinatorIds[0]`
 * is the primary, so this box mints the pool-wide fanout order for its own captures.
 */
function configurePopulation() {
  require('../lib/migrations/hub-role').ensureHubRoleSchema({ getDb: () => db.getDomainDb('core') });
  const self = db.getCurrentHostedInstanceId();
  db.getDomainDb('core').prepare(`
    INSERT OR REPLACE INTO population_assignment
      (id, revision, pool_id, authority_id, authority_revision, coordinator_ids_json, updated_at)
    VALUES (1, 1, ?, 'authority-1', 1, ?, ?)
  `).run(POPULATION_POOL, JSON.stringify([self]), Date.now());
  return self;
}

function clearPopulation() {
  try { db.getDomainDb('core').prepare('DELETE FROM population_assignment WHERE id = 1').run(); }
  catch { /* expected: the hub-role DDL may not exist yet — nothing pinned, nothing to clear */ }
}

/** operationId -> sha256(entry_json), the exact bytes the journal stored. */
function journalEntryHashes() {
  const rows = db.getDomainDb('core').prepare(
    'SELECT operation_id, entry_json FROM population_history_entries WHERE pool_id = ? ORDER BY source_seq',
  ).all(POPULATION_POOL);
  const out = new Map();
  for (const row of rows) {
    out.set(row.operation_id, crypto.createHash('sha256').update(String(row.entry_json), 'utf8').digest('hex'));
  }
  return out;
}

/** A fixed fixture: explicit operation ids so the journal bytes are a pure function of the entry. */
function runFixedFixture(prefix) {
  const entries = [
    { operationId: `${prefix}-setting-1`, entityType: 'setting', entityId: 'retention.fixed.key', op: 'upsert', payload: { key: 'retention.fixed.key', value: { mode: 'on' } } },
    { operationId: `${prefix}-folder-1`, entityType: 'folder', entityId: 'retention-fixed-folder', op: 'upsert', payload: { folder: { id: 7, name: 'fixed' } } },
    { operationId: `${prefix}-prompt-1`, entityType: 'prompt', entityId: 'retention-fixed-prompt', op: 'upsert', payload: { prompt: { id: 9, title: 'fixed' } } },
  ];
  for (const entry of entries) db.enqueueSyncOutbox(entry);
  return entries;
}

test('hard floor deletes only rows that are both beyond the retained count and older than the window', () => {
  resetOutbox();
  // 30 rows, keepRows 20 => the floor is seq 10. Backdate 1..9 and 25 only.
  seedOutbox([...Array(30)].map((_, index) => index + 1), [1, 2, 3, 4, 5, 6, 7, 8, 9, 25]);

  const result = db.pruneSyncOutbox({ retentionDays: 1, keepRows: 20 });
  assert.equal(result.ok, true);
  // No consumer is configured, so the peer rule cannot run — the floor is the whole bound.
  assert.equal(result.skipped, 'no_outbox_consumers');
  assert.equal(result.peerCount, 0);
  assert.equal(result.maxPrunableSeq, null);
  assert.equal(result.keepFloorSeq, 10);
  assert.equal(result.floorPruned, 9);
  assert.equal(result.pruned, 9);

  const left = remainingSeqs();
  // deleted: beyond the count cap AND older than the window
  for (const seq of [1, 2, 3, 4, 5, 6, 7, 8, 9]) assert.equal(left.includes(seq), false, `seq ${seq} should be pruned`);
  // KEPT: beyond the count cap (10 <= 10) but YOUNGER than the window
  assert.equal(left.includes(10), true, 'seq 10 is inside the window and must be kept');
  // KEPT: OLDER than the window but inside the retained count (25 > 10)
  assert.equal(left.includes(25), true, 'seq 25 is inside the retained count and must be kept');
  for (const seq of [11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 26, 27, 28, 29, 30]) {
    assert.equal(left.includes(seq), true, `seq ${seq} must be kept`);
  }
  // The pruned rows were never delivered, and the watermark stays empty.
  assert.equal(countDeliveredRows(), 0);
  assert.equal(outboxHandle().prepare('SELECT COUNT(*) AS n FROM sync_outbox_peer_hwm').get().n, 0);
});

test('the floor fires with an empty peer watermark and empty delivered_at', () => {
  resetOutbox();
  seedOutbox([...Array(40)].map((_, index) => index + 1), [...Array(30)].map((_, index) => index + 1));

  const result = db.pruneSyncOutbox({ retentionDays: 1, keepRows: 5 });
  assert.equal(result.skipped, 'no_outbox_consumers');
  assert.equal(result.keepFloorSeq, 35);
  assert.equal(result.floorPruned, 30);
  assert.equal(result.peerPruned, 0);
  assert.deepEqual(remainingSeqs(), [31, 32, 33, 34, 35, 36, 37, 38, 39, 40]);
});

test('a peer watermark caps the floor: nothing above min(last_delivered_seq) is deleted', () => {
  resetOutbox();
  seedOutbox([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  outboxHandle().prepare(
    "INSERT INTO sync_outbox_peer_hwm (peer_instance_id, last_delivered_seq) VALUES ('peer-a', 4)",
  ).run();

  const result = db.pruneSyncOutbox({ retentionDays: 1, keepRows: 2 });
  assert.equal(result.ok, true);
  assert.equal(result.skipped, undefined);
  assert.equal(result.peerCount, 1);
  assert.equal(result.maxPrunableSeq, 4);
  // The count floor alone would have reached seq 8; the watermark stops it at 4.
  assert.equal(result.floorPruned, 4);
  assert.deepEqual(remainingSeqs(), [5, 6, 7, 8, 9, 10]);
});

test('a delivered_at row inside the window is kept by the floor and removed by the peer rule', () => {
  resetOutbox();
  seedOutbox([1, 2, 3], []);
  outboxHandle().prepare(
    "UPDATE sync_outbox SET delivered_at = ? WHERE seq <= 2",
  ).run(OLD_STAMP);
  outboxHandle().prepare(
    "INSERT INTO sync_outbox_peer_hwm (peer_instance_id, last_delivered_seq) VALUES ('peer-a', 3)",
  ).run();

  const result = db.pruneSyncOutbox({ retentionDays: 1, keepRows: 1 });
  // created_at is "now", so the floor deletes nothing; the legacy delivered_at rule does the work —
  // unchanged from before this lane, which is the behaviour the existing suite pins.
  assert.equal(result.floorPruned, 0);
  assert.equal(result.peerPruned, 2);
  assert.deepEqual(remainingSeqs(), [3]);
});

test('the sweep is idempotent: a second run deletes nothing', () => {
  resetOutbox();
  seedOutbox([...Array(20)].map((_, index) => index + 1), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

  const first = db.pruneSyncOutbox({ retentionDays: 1, keepRows: 3 });
  assert.equal(first.pruned, 10);
  const second = db.pruneSyncOutbox({ retentionDays: 1, keepRows: 3 });
  assert.equal(second.pruned, 0);
  assert.equal(second.floorPruned, 0);
  assert.equal(second.peerPruned, 0);
  assert.deepEqual(remainingSeqs(), [11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
});

test('the retained-count cap alone never deletes: a table inside the cap is untouched', () => {
  resetOutbox();
  seedOutbox([1, 2, 3, 4, 5], [1, 2, 3, 4, 5]);

  const result = db.pruneSyncOutbox({ retentionDays: 1 });
  assert.equal(result.pruned, 0);
  assert.equal(result.keepFloorSeq, null);
  assert.deepEqual(remainingSeqs(), [1, 2, 3, 4, 5]);
});

// ------------------------------------------------------------------------------------------------
// a population-configured box writes NO dead sync_outbox rows, and the drain is held.
// ------------------------------------------------------------------------------------------------

function stampDaysAgo(days) {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

test('a box with only CTM_SYNC_PEERS (no population assignment) still writes the legacy row', () => {
  resetOutboxAndJournal();
  clearPopulation();
  const prior = process.env.CTM_SYNC_PEERS;
  process.env.CTM_SYNC_PEERS = 'http://127.0.0.1:9'; // a configured peer; nothing dials it
  try {
    assert.equal(populationConfigured(), false, 'no assignment: the box is NOT population-configured');
    const row = db.enqueueSyncOutbox({
      operationId: 'peer-only-op', entityType: 'folder', entityId: 'peer-only', op: 'upsert', payload: { folder: { id: 1 } },
    });
    assert.ok(row && row.seq > 0, 'the legacy INSERT ran and allocated a real seq');
    assert.equal(remainingSeqs().includes(row.seq), true, 'the row is really in sync_outbox');
    // The domain producer path is unchanged too.
    db.setSetting('retention.peer-only.setting', { mode: 'on' });
    assert.ok(outboxHandle().prepare("SELECT 1 AS ok FROM sync_outbox WHERE entity_type = 'setting' AND entity_id = ?").get('retention.peer-only.setting'),
      'a peer-only box produces ordinary settings rows exactly as before');
  } finally {
    if (prior === undefined) delete process.env.CTM_SYNC_PEERS; else process.env.CTM_SYNC_PEERS = prior;
  }
});

test('30 simulated days of captures on a population-configured box write zero sync_outbox rows', (t) => {
  resetOutboxAndJournal();
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(Date.UTC(2026, 0, 1, 0, 0, 0));
  try {
    configurePopulation();
    assert.equal(populationConfigured(), true, 'the owner-pinned assignment makes the box population-configured');
    for (let day = 0; day < 30; day += 1) {
      db.setSetting(`retention.day.${day}`, { day });                                   // settings write
      db.addStartupTask(`retention-session-${day}`, `day ${day}`, 'echo', [], tmpDir, null, 'pty', null); // session + heartbeat row
      t.mock.timers.tick(24 * 60 * 60 * 1000);
      assert.equal(outboxHandle().prepare('SELECT COUNT(*) AS n FROM sync_outbox').get().n, 0,
        `day ${day}: the dead outbox must stay empty on a configured box`);
    }
    const journaled = db.getDomainDb('core').prepare(
      'SELECT COUNT(*) AS n FROM population_history_entries WHERE pool_id = ?',
    ).get(POPULATION_POOL).n;
    assert.ok(journaled >= 30, `every producer still reached the journal (saw ${journaled})`);
    assert.equal(remainingSeqs().length, 0, 'no sync_outbox row survived the 30 days');
  } finally {
    clearPopulation();
  }
});

test('the journal entry bytes are identical whether or not the legacy INSERT ran', () => {
  resetOutboxAndJournal();
  try {
    configurePopulation();
    // Run 1: the shipped path — assignment present, so the INSERT is SKIPPED.
    runFixedFixture('fixed');
    const withoutInsert = journalEntryHashes();
    assert.equal(withoutInsert.size, 3, 'all three fixed entries were journaled');
    assert.equal(outboxHandle().prepare('SELECT COUNT(*) AS n FROM sync_outbox').get().n, 0, 'run 1 wrote no outbox row');

    // Run 2: force the pre-change behaviour by making the probe answer false, while the assignment (and
    // therefore the capture) stays in place. This is the "run with the INSERT".
    resetOutboxAndJournal();
    const original = syncOutboxModule._populationHistoryConfigured;
    syncOutboxModule._populationHistoryConfigured = () => false;
    let withInsert;
    try {
      runFixedFixture('fixed');
      withInsert = journalEntryHashes();
    } finally {
      syncOutboxModule._populationHistoryConfigured = original;
    }
    assert.equal(outboxHandle().prepare('SELECT COUNT(*) AS n FROM sync_outbox').get().n, 3, 'run 2 really ran the INSERT');
    assert.equal(withInsert.size, 3, 'run 2 still journaled every entry');
    assert.deepEqual([...withInsert.entries()].sort(), [...withoutInsert.entries()].sort(),
      'the INSERT never influences a single journal byte (sha256 of entry_json matches per operation id)');
  } finally {
    clearPopulation();
  }
});

test('a configured box REPORTS the drain cutoff with no released option; the caller drains in its own calls', () => {
  resetOutboxAndJournal();
  try {
    configurePopulation();
    seedOutbox([1, 2, 3, 4, 5, 6], []);
    outboxHandle().prepare('UPDATE sync_outbox SET created_at = ? WHERE seq <= 4').run(stampDaysAgo(4));

    // Released absent: the GLOBAL hold (released) is still closed — the byte floor and the journal stay
    // held — but the configured-box DRAIN has its own release (outboxDrainReleased === true).
    // prune NO LONGER drains (that was the old behaviour); it reports the cutoff and the caller
    // drains in its own short owner calls.
    const open = db.pruneSyncOutbox({ retentionDays: 3 });
    assert.equal(open.released, false, 'the global hold is still closed');
    assert.equal(open.drainReleased, true, 'the narrow configured-box drain release is live');
    assert.equal(open.populationConfigured, true, 'this is the configured box the drain exists for');
    assert.equal(open.drainPending, true, 'there is work for the drain caller');
    assert.equal(open.drainCutoffSeq, 4, 'the four rows older than 3 days bound the drain');
    assert.equal(open.pruned, 0, 'prune itself deletes nothing on a configured box');
    assert.equal(open.keepFloorSeq, null, 'the count floor is inside the table (nothing beyond it)');
    assert.deepEqual(remainingSeqs(), [1, 2, 3, 4, 5, 6], 'nothing is drained until the caller asks');

    // The caller drains in its own short owner call, bounded by the reported cutoff.
    const drained = db.drainSyncOutboxBatch({ fromSeq: 0, throughSeq: open.drainCutoffSeq });
    assert.equal(drained.deleted, 4, 'the four old rows went, in one bounded call');
    assert.equal(drained.done, true, 'a short batch exhausts the range');
    assert.deepEqual(remainingSeqs(), [5, 6], 'only the rows inside the window survive');

    // A second, independent cycle. created_at is NON-DECREASING in seq, so the old rows are always the
    // seq prefix: 1..2 old, 3..5 young — the cutoff lands at 2 and the drain caller takes exactly those.
    outboxHandle().prepare('DELETE FROM sync_outbox').run();
    outboxHandle().prepare("DELETE FROM sqlite_sequence WHERE name = 'sync_outbox'").run();
    seedOutbox([1, 2, 3, 4, 5], [1, 2]);
    const explicit = db.pruneSyncOutbox({ retentionDays: 3, released: true });
    assert.equal(explicit.released, true);
    assert.equal(explicit.drainReleased, true);
    assert.equal(explicit.drainCutoffSeq, 2, 'the two old rows bound the next drain');
    assert.equal(db.drainSyncOutboxBatch({ fromSeq: 0, throughSeq: explicit.drainCutoffSeq }).deleted, 2);
    assert.deepEqual(remainingSeqs(), [3, 4, 5]);
    assert.equal(db.pruneSyncOutbox({ retentionDays: 3 }).drainPending, false, 'a repeat sweep has nothing to drain');
  } finally {
    clearPopulation();
  }
});

// ------------------------------------------------------------------------------------------------
// the byte floor BOUNDS the table. With a large keepRows the row cap is inert, so the byte
// floor alone decides — and it must delete the OLDER rows (the LARGER seq floor), not keep the union.
// A CTM_SYNC_PEERS-only box is deliberately used: released:true opens the hold, but populationConfigured
// is false, so the configured drain must NOT run and only the byte floor may delete.
// ------------------------------------------------------------------------------------------------

const PEER_ONLY_BYTES = 1000; // one row's payload; keepBytes = 3 rows' worth

function withPeerOnlyBox(fn) {
  resetOutbox();
  clearPopulation();
  const prior = process.env.CTM_SYNC_PEERS;
  process.env.CTM_SYNC_PEERS = 'http://127.0.0.1:9'; // a configured peer; nothing dials it
  try {
    fn();
  } finally {
    if (prior === undefined) delete process.env.CTM_SYNC_PEERS; else process.env.CTM_SYNC_PEERS = prior;
  }
}

test('with keepRows large the byte floor bounds the table — only the newest rows that fit keepBytes survive', () => {
  withPeerOnlyBox(() => {
    assert.equal(populationConfigured(), false, 'a CTM_SYNC_PEERS-only box is NOT population-configured');
    // 6 rows x 1000 B, all older than the window; keepBytes holds exactly the newest 3 rows' payload.
    seedOutboxWithPayloadBytes([1, 2, 3, 4, 5, 6], PEER_ONLY_BYTES, [1, 2, 3, 4, 5, 6]);

    const result = db.pruneSyncOutbox({ retentionDays: 1, keepRows: 1000, keepBytes: 3 * PEER_ONLY_BYTES, released: true });
    assert.equal(result.released, true, 'the hold is open');
    assert.equal(result.populationConfigured, false, 'the configured drain must not run on a peer-only box');
    assert.equal(result.drainPending, false, 'a peer-only box has no configured drain to report');
    assert.equal(result.drainCutoffSeq, 0);
    // The row cap protects nothing (1000 > 6 rows) -> null; the byte floor is seq 3, i.e. rows 1..3 are
    // beyond the newest 3 rows' worth of payload. The LARGER floor decides, so 3 rows go.
    assert.equal(result.keepFloorSeq, null, 'the row cap alone is inert here');
    assert.equal(result.keepBytesFloorSeq, 3, 'seq <= 3 is beyond the newest 3 rows of payload');
    assert.equal(result.floorLimitSeq, 3, 'the bounding (larger) floor decides');
    assert.equal(result.floorPruned, 3, 'the byte floor, not the row cap, deleted the older rows');
    assert.equal(result.pruned, 3);
    assert.deepEqual(remainingSeqs(), [4, 5, 6], 'only the newest rows that fit keepBytes survive');
  });
});

test('with the release hold closed the same setup deletes exactly what today\'s rule deletes', () => {
  withPeerOnlyBox(() => {
    seedOutboxWithPayloadBytes([1, 2, 3, 4, 5, 6], PEER_ONLY_BYTES, [1, 2, 3, 4, 5, 6]);

    // released absent: the byte floor is never computed and the count floor is inert (1000 > 6), so the
    // sweep deletes nothing — byte-for-byte today's behaviour.
    const result = db.pruneSyncOutbox({ retentionDays: 1, keepRows: 1000, keepBytes: 3 * PEER_ONLY_BYTES });
    assert.equal(result.released, false, 'the hold is closed by default');
    assert.equal(result.keepBytesFloorSeq, null, 'no byte floor is computed while the hold is closed');
    assert.equal(result.floorLimitSeq, null, 'no floor bound is applied while the hold is closed');
    assert.equal(result.floorPruned, 0);
    assert.equal(result.pruned, 0, "today's rule deletes nothing here");
    assert.deepEqual(remainingSeqs(), [1, 2, 3, 4, 5, 6], 'every row survives under the closed hold');
  });
});

// ------------------------------------------------------------------------------------------------
// the configured-box DRAIN is its OWN db-owner mutation. pruneSyncOutbox only REPORTS a binary-
// search cutoff (drainPending / drainCutoffSeq); the caller drains with drainSyncOutboxBatch — one
// short bounded call per batch, yielding the writer between calls.
// ------------------------------------------------------------------------------------------------

const retentionModule = require('../lib/core-db-retention');

/** Drive the caller's batch loop synchronously: report-then-drain, never a whole-table DELETE. */
function drainAll(throughSeq, batchRows) {
  let fromSeq = 0;
  let done = throughSeq <= 0;
  let deleted = 0;
  let batches = 0;
  let maxBatch = 0;
  while (!done) {
    const r = db.drainSyncOutboxBatch({ fromSeq, throughSeq, batchRows });
    deleted += Number(r.deleted || 0);
    maxBatch = Math.max(maxBatch, Number(r.deleted || 0));
    batches += 1;
    fromSeq = Number(r.nextFromSeq);
    done = r.done === true || r.deleted === 0;
    if (batches > 100000) throw new Error('drain did not terminate');
  }
  return { deleted, batches, maxBatch };
}

test('the narrow release is live on a configured box while the byte floor stays inert on a peer-only box', () => {
  // (a) Configured box, NO released option: prune REPORTS the drain (a binary-search cutoff); the drain
  //     itself runs in the caller's own bounded calls, never inside pruneSyncOutbox.
  resetOutboxAndJournal();
  try {
    configurePopulation();
    assert.equal(populationConfigured(), true);
    seedOutbox([...Array(20)].map((_, index) => index + 1), [1, 2, 3, 4, 5]);

    const reported = db.pruneSyncOutbox({ retentionDays: 2 });
    assert.equal(reported.released, false, 'the global hold stays closed');
    assert.equal(reported.drainReleased, true, 'the narrow drain release is live');
    assert.equal(reported.drainPending, true, 'there are five rows past the window to drain');
    assert.equal(reported.drainCutoffSeq, 5, 'the five rows past the window bound the drain');
    assert.equal(reported.pruned, 0, 'prune deletes nothing here; the caller drains');
    assert.equal(reported.floorPruned, 0, 'the count floor is dropped on a configured box — the drain does it');
    assert.equal(reported.keepBytesFloorSeq, null, 'no byte floor is computed while the global hold is closed');
    assert.equal(remainingSeqs().length, 20, 'every row is still present after the report');

    const out = db.drainSyncOutboxBatch({ fromSeq: 0, throughSeq: reported.drainCutoffSeq, batchRows: 50 });
    assert.equal(out.deleted, 5, 'the caller drained the five old rows');
    assert.equal(out.done, true);
    for (const seq of [1, 2, 3, 4, 5]) assert.equal(remainingSeqs().includes(seq), false, `seq ${seq} drained`);
    for (const seq of [6, 7, 8, 9, 10]) assert.equal(remainingSeqs().includes(seq), true, `seq ${seq} kept (younger)`);
  } finally {
    clearPopulation();
  }

  // (b) Peer-only box, NO released option: no configured drain, and the byte floor is inert (global hold closed).
  withPeerOnlyBox(() => {
    assert.equal(populationConfigured(), false);
    seedOutboxWithPayloadBytes([1, 2, 3, 4, 5, 6], PEER_ONLY_BYTES, [1, 2, 3, 4, 5, 6]);
    const held = db.pruneSyncOutbox({ retentionDays: 1, keepRows: 1000, keepBytes: 3 * PEER_ONLY_BYTES });
    assert.equal(held.released, false);
    assert.equal(held.drainReleased, true, 'the constant is globally true, but the box is not configured');
    assert.equal(held.drainPending, false, 'not a configured box: there is no drain to report');
    assert.equal(held.drainCutoffSeq, 0);
    assert.equal(held.keepBytesFloorSeq, null, 'the byte floor is inert while the global hold is closed');
    assert.equal(held.floorPruned, 0);
    assert.deepEqual(remainingSeqs(), [1, 2, 3, 4, 5, 6], 'every row survives');
  });
});

test('1,250 old rows drain in bounded batches; newer rows survive', () => {
  resetOutboxAndJournal();
  try {
    configurePopulation();
    const old = [...Array(1250)].map((_, index) => index + 1);
    const fresh = [...Array(1250)].map((_, index) => 100000 + index + 1);
    seedOutbox([...old, ...fresh], old);

    const reported = db.pruneSyncOutbox({ retentionDays: 1 });
    assert.equal(reported.drainReleased, true);
    assert.equal(reported.drainPending, true);
    assert.equal(reported.drainCutoffSeq, 1250, 'the cutoff sits at the last old row');
    assert.equal(reported.pruned, 0, 'prune reports; it does not drain');

    const out = drainAll(reported.drainCutoffSeq, 500);
    assert.equal(out.deleted, 1250, 'every old row went');
    assert.equal(out.batches, 3, '500 + 500 + 250: three batches, never one huge DELETE');
    assert.equal(out.maxBatch, 500, 'no single call exceeded batchRows');
    assert.deepEqual(remainingSeqs(), fresh, 'only the newer rows survive');
  } finally {
    clearPopulation();
  }
});

test('an interrupted sweep resumes from nextFromSeq; later calls continue', () => {
  resetOutboxAndJournal();
  try {
    configurePopulation();
    const old = [...Array(1500)].map((_, index) => index + 1);
    seedOutbox(old, old);

    const reported = db.pruneSyncOutbox({ retentionDays: 1 });
    assert.equal(reported.drainCutoffSeq, 1500);

    // A "budget" stops the caller after two batches; the range is left partly drained.
    const first = db.drainSyncOutboxBatch({ fromSeq: 0, throughSeq: reported.drainCutoffSeq, batchRows: 500 });
    assert.equal(first.deleted, 500);
    assert.equal(first.done, false, 'the range is not exhausted, so a continuation is due');
    const second = db.drainSyncOutboxBatch({ fromSeq: first.nextFromSeq, throughSeq: reported.drainCutoffSeq, batchRows: 500 });
    assert.equal(second.deleted, 500);
    assert.equal(second.done, false);
    assert.equal(remainingSeqs().length, 500, '500 rows are left for a later sweep');

    // The follow-up sweep resumes from where the first stopped and finishes.
    const rest = db.drainSyncOutboxBatch({ fromSeq: second.nextFromSeq, throughSeq: reported.drainCutoffSeq, batchRows: 500 });
    assert.equal(rest.deleted, 500);
    assert.equal(rest.done, true, 'one short batch exhausts the rest');
    assert.deepEqual(remainingSeqs(), [], 'the table is empty after the resumed sweep');
  } finally {
    clearPopulation();
  }
});

// ------------------------------------------------------------------------------------------------
// the cutoff is found by BINARY SEARCH over the seq VALUE domain — ~log2(n) primary-key point
// reads, never a `created_at < ?` scan (the predicate has no index and created_at sits after the
// payload, so a scan walks every overflow chain).
// ------------------------------------------------------------------------------------------------

/** Wrap a handle so every point read is counted and any full scan throws (the search must never scan). */
function countingReader(realHandle, counter) {
  return {
    prepare(sql) {
      const stmt = realHandle.prepare(sql);
      return {
        get(...args) { counter.probes += 1; return stmt.get(...args); },
        all() { throw new Error(`syncOutboxDrainCutoffSeq scanned: ${sql}`); },
      };
    },
  };
}

test('the binary search returns the right boundary on a mixed table and touches ~log2(n) rows', () => {
  resetOutbox();
  const n = 4096;
  const oldCount = 1000;
  seedOutbox([...Array(n)].map((_, index) => index + 1), [...Array(oldCount)].map((_, index) => index + 1));

  const counter = { probes: 0 };
  const boundary = '2010-01-01 00:00:00'; // strictly between OLD_STAMP (2000) and "now"
  const cutoff = retentionModule.syncOutboxDrainCutoffSeq(countingReader(outboxHandle(), counter), boundary);
  assert.equal(cutoff, oldCount, 'the last old row is seq 1000');
  const bound = 2 * Math.ceil(Math.log2(n)) + 2;
  assert.ok(counter.probes <= bound, `probes ${counter.probes} must stay within ${bound} = 2·log2(${n})+2`);
  assert.ok(counter.probes >= 1, 'at least the max-seq read ran');

  // An explicit peer watermark still caps the cutoff (never past the slowest known consumer).
  assert.equal(retentionModule.syncOutboxDrainCutoffSeq(outboxHandle(), boundary, { maxSeq: 250 }), 250);
  // Nothing older than the boundary, and everything older than the boundary.
  assert.equal(retentionModule.syncOutboxDrainCutoffSeq(outboxHandle(), '1990-01-01 00:00:00'), 0);
  assert.equal(retentionModule.syncOutboxDrainCutoffSeq(outboxHandle(), '2099-01-01 00:00:00'), n);

  // A table with SEQ GAPS is handled too (AUTOINCREMENT leaves holes after deletes): the search still
  // lands on the last old PRESENT seq, not on a hole.
  outboxHandle().prepare('DELETE FROM sync_outbox').run();
  const gapped = [...Array(10)].map((_, index) => index + 1).concat([...Array(10)].map((_, index) => 1000 + index));
  seedOutbox(gapped, [...Array(10)].map((_, index) => index + 1));
  const gapCounter = { probes: 0 };
  assert.equal(retentionModule.syncOutboxDrainCutoffSeq(countingReader(outboxHandle(), gapCounter), boundary), 10,
    'the boundary lands on seq 10, the last old present row, across the gap');
  assert.ok(gapCounter.probes <= 2 * Math.ceil(Math.log2(1009)) + 2, 'still logarithmic');
});

// ------------------------------------------------------------------------------------------------
// ONE drainSyncOutboxBatch call deletes at most batchRows rows, only inside the seq range.
// ------------------------------------------------------------------------------------------------

test('each drainSyncOutboxBatch deletes at most batchRows, only inside the seq range; newer rows untouched', () => {
  resetOutboxAndJournal();
  try {
    configurePopulation();
    const old = [...Array(50)].map((_, index) => index + 1);
    const fresh = [...Array(50)].map((_, index) => 1000 + index + 1);
    seedOutbox([...old, ...fresh], old);

    const reported = db.pruneSyncOutbox({ retentionDays: 1 });
    assert.equal(reported.drainCutoffSeq, 50, 'the cutoff is the last old row, below the fresh rows');
    assert.equal(reported.drainPending, true);

    // An inverted/empty range is a clean no-op, not an error.
    const inverted = db.drainSyncOutboxBatch({ fromSeq: reported.drainCutoffSeq, throughSeq: reported.drainCutoffSeq - 1, batchRows: 10 });
    assert.equal(inverted.deleted, 0, 'an inverted range deletes nothing');
    assert.equal(inverted.done, true);

    let fromSeq = 0;
    const sizes = [];
    for (let i = 0; i < 5; i += 1) {
      const r = db.drainSyncOutboxBatch({ fromSeq, throughSeq: reported.drainCutoffSeq, batchRows: 10 });
      sizes.push(r.deleted);
      assert.ok(r.deleted <= 10, `call ${i}: deleted ${r.deleted} <= batchRows 10`);
      assert.ok(Number(r.nextFromSeq) <= reported.drainCutoffSeq, 'the range never advances past the cutoff');
      fromSeq = Number(r.nextFromSeq);
    }
    assert.deepEqual(sizes, [10, 10, 10, 10, 10], 'five full batches of exactly batchRows');
    assert.deepEqual(remainingSeqs(), fresh, 'nothing above the cutoff was touched');

    const empty = db.drainSyncOutboxBatch({ fromSeq, throughSeq: reported.drainCutoffSeq, batchRows: 10 });
    assert.equal(empty.deleted, 0);
    assert.equal(empty.done, true, 'an exhausted range reports done');
    assert.equal(retentionModule.DRAIN_BATCH_ROWS, 50, 'the default batch size is pinned');
  } finally {
    clearPopulation();
  }
});

test('drainSyncOutboxBatch is a no-op (failure path) off a population-configured box', () => {
  withPeerOnlyBox(() => {
    assert.equal(populationConfigured(), false);
    seedOutbox([1, 2, 3], [1, 2, 3]);
    const r = db.drainSyncOutboxBatch({ fromSeq: 0, throughSeq: 3, batchRows: 10 });
    assert.equal(r.deleted, 0, 'a non-configured box never drains');
    assert.equal(r.done, true);
    assert.equal(r.skipped, 'retention_not_released', 'the gate reports why nothing ran');
    assert.deepEqual(remainingSeqs(), [1, 2, 3], 'every row survives');
  });
});

// ------------------------------------------------------------------------------------------------
// The drain's structural property: no in-process db-owner worker harness is wired into THIS file
// (the owner client arms a worker only once the server boots — see db-owner-worker-client.test.js),
// so assert the structural property the fix rests on, then prove the runtime per-call bound.
// ------------------------------------------------------------------------------------------------

test('the drain loop is one short owner call per batch, yielding between batches (structural + runtime)', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '47-refresh-session.js'), 'utf8');
  const sweepStart = src.indexOf('async function _drainSyncOutboxSweep');
  const sweepEnd = src.indexOf('function _scheduleSyncOutboxDrainResume');
  assert.ok(sweepStart > 0 && sweepEnd > sweepStart, 'the drain sweep helper exists');
  const sweep = src.slice(sweepStart, sweepEnd);
  assert.equal((sweep.match(/await _drainSyncOutboxBatchLowLane\(/g) || []).length, 1,
    'exactly ONE owner call per loop iteration — never a whole-table drain inside one call');
  // The lane is chosen at DISPATCH time, so the low lane has to be asked for there.
  const lowLaneStart = src.indexOf('async function _drainSyncOutboxBatchLowLane');
  const lowLaneEnd = src.indexOf('async function _drainSyncOutboxSweep');
  assert.ok(lowLaneStart > 0 && lowLaneEnd > lowLaneStart, 'the low-lane drain dispatcher exists');
  const lowLane = src.slice(lowLaneStart, lowLaneEnd);
  assert.match(lowLane, /'runDbMutation'/, 'the batch rides the generic runDbMutation op');
  assert.match(lowLane, /action: 'drainSyncOutboxBatch'/, 'it dispatches the batch action, not a whole-table drain');
  assert.match(lowLane, /priority: 'low'/, 'the drain batch is dispatched on the LOW lane, so an interactive write always outranks it');
  assert.match(lowLane, /CTM_DB_OWNER_WORKER_DISABLED/,
    'with no owner worker armed the client Proxy local path still runs the batch');
  assert.match(sweep, /await new Promise\(\(resolve\) => setImmediate\(resolve\)\)/,
    'the sweep yields the event loop (and the writer) between batches');
  assert.match(sweep, /DRAIN_SWEEP_BUDGET_MS/, 'a wall-clock budget bounds one sweep');
  assert.match(src, /DRAIN_RESUME_DELAY_MS/, 'an unfinished sweep schedules a follow-up');
  assert.match(src, /_syncOutboxDrainResumeTimer\.unref/, 'the resume timer never holds the process open');
  assert.match(src, /retention\.drainPending/, 'the drain runs only when prune reports pending work');

  // Runtime: a large drain issues many bounded calls; no single call deletes more than batchRows.
  resetOutboxAndJournal();
  try {
    configurePopulation();
    const n = 5000;
    seedOutbox([...Array(n)].map((_, index) => index + 1), [...Array(n)].map((_, index) => index + 1));
    const reported = db.pruneSyncOutbox({ retentionDays: 1 });
    assert.equal(reported.drainCutoffSeq, n);

    const batchRows = 200;
    let fromSeq = 0;
    let done = false;
    let calls = 0;
    let maxDeleted = 0;
    while (!done) {
      const r = db.drainSyncOutboxBatch({ fromSeq, throughSeq: reported.drainCutoffSeq, batchRows });
      maxDeleted = Math.max(maxDeleted, Number(r.deleted || 0));
      assert.ok(Number(r.deleted || 0) <= batchRows, `call ${calls}: ${r.deleted} <= ${batchRows}`);
      fromSeq = Number(r.nextFromSeq);
      done = r.done === true || r.deleted === 0;
      calls += 1;
      assert.ok(calls <= Math.ceil(n / batchRows) + 1, 'the drain terminates in bounded calls');
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(maxDeleted, batchRows, 'each full batch is exactly batchRows — never the whole table');
    assert.ok(calls >= Math.ceil(n / batchRows), `at least ${Math.ceil(n / batchRows)} calls for ${n} rows`);
    assert.deepEqual(remainingSeqs(), [], 'the whole old prefix drained across bounded calls');
  } finally {
    clearPopulation();
  }
});

// ------------------------------------------------------------------------------------------------
// Re-homed here from population-history-retention.test.js, whose tests were dropped when main's
// copy of that file won the merge. The compaction sweep is driven from the SAME refresh timer the outbox drain
// rides (server/parts/47-refresh-session.js), behind the ONE release hold in lib/core-db-retention.js
// (`CORE_DB_RETENTION_RELEASED`, still false). The transport is ONE bounded db-owner call per batch
// (`compactPopulationHistoryBatch` -> `compactionBatchCall`); the driver is `runCompactionBatchSweep`.
// its rule (`compactionCandidates`/`compactBatch`) is reused verbatim — these tests pin the wiring
// shape the scheduler relies on, not a second copy of the rule.
//
// Copied VERBATIM (8) except for two local helper names, renamed because this file already
// defines them for the sync_outbox seam: `handle` -> `populationHandle` and `remainingSeqs` ->
// `remainingJournalSeqs`. Behaviour is unchanged.
// ------------------------------------------------------------------------------------------------

const {
  compactionBatchCall,
  runCompactionBatchSweep,
  GAPS_CAPABILITY,
} = require('../lib/storage/population-history-compaction');
const { journalIsCovered } = require('../lib/storage/population-history-gaps');
const { ensurePopulationHistorySchema } = require('../lib/migrations/population-history');

const POOL = 'pool-retention';
const SOURCE = 'src-retention';
const NOW = Date.UTC(2026, 5, 1, 0, 0, 0);
const TEN_DAYS_MS = 10 * 24 * 60 * 60 * 1000;
const OLD_COMPACTION_STAMP = NOW - TEN_DAYS_MS; // comfortably older than the 24 h lag

/** The population_history handle the compaction store reads: `dbFor` resolves its flip-aware domain. */
function populationHandle() {
  return db.dbFor('population_history_entries');
}

// The population-history schema is created by the boot migration; ensure it here too (idempotent, as
// the retention file's own `before()` did) so this block never depends on migration timing.
before(() => { ensurePopulationHistorySchema({ getDb: populationHandle }); });

/**
 * Write a compaction fixture: one source journal with explicit `entity_type` / `entity_id` /
 * `payload` / `created_at` per row, plus its matching fanout index. Replaces whatever the previous
 * test seeded.
 */
function seedCompactionRows(rows) {
  const d = populationHandle();
  d.prepare('DELETE FROM population_history_fanout WHERE pool_id = ?').run(POOL);
  d.prepare('DELETE FROM population_history_entries WHERE pool_id = ?').run(POOL);
  d.prepare('DELETE FROM population_history_sources WHERE pool_id = ?').run(POOL);
  const ins = d.prepare(`
    INSERT INTO population_history_entries
      (pool_id, source_instance_id, source_seq, operation_id, entity_type, entry_sha256, entry_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const fan = d.prepare(`
    INSERT INTO population_history_fanout (pool_id, fanout_seq, source_instance_id, source_seq, created_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  d.transaction(() => {
    for (const row of rows) {
      const entry = {
        sourceInstanceId: SOURCE,
        sourceSeq: row.seq,
        seq: row.seq,
        operationId: `op-${row.seq}`,
        entityType: row.entityType || 'ctm_session',
        entityId: row.entityId || '',
        op: 'upsert',
        payload: row.payload || {},
      };
      const at = row.createdAt === undefined ? OLD_COMPACTION_STAMP : row.createdAt;
      ins.run(POOL, SOURCE, row.seq, `op-${row.seq}`, entry.entityType, `sha-${row.seq}`, JSON.stringify(entry), at);
      fan.run(POOL, row.seq, SOURCE, row.seq, at);
    }
    d.prepare(`
      INSERT INTO population_history_sources
        (pool_id, source_instance_id, last_seq, seed_phase, seed_cursor, seed_done, stored_bytes, updated_at)
      VALUES (?, ?, ?, 'done', '', 1, 0, ?)
    `).run(POOL, SOURCE, rows.length ? rows[rows.length - 1].seq : 0, NOW);
  })();
}

function remainingJournalSeqs(table = 'population_history_entries', column = 'source_seq') {
  return populationHandle().prepare(
    `SELECT ${column} AS seq FROM ${table} WHERE pool_id = ? ORDER BY ${column}`,
  ).all(POOL).map((row) => row.seq);
}

/**
 * the three inputs a CAPABLE pool supplies — the effective capability set advertises
 * `history_gaps_v1`, plus the roster and this box's id. Spread into `runCompactionBatchSweep` options.
 */
const GATE_INPUTS = Object.freeze({ capabilities: Object.freeze([GAPS_CAPABILITY]), roster: Object.freeze([SOURCE]), self: SOURCE });

/** The `dispatch` the server scheduler passes: exactly the body the owner action runs over one handle. */
function localBatchDispatch(calls) {
  return async (args) => {
    calls.push(args);
    return compactionBatchCall(populationHandle(), args);
  };
}

test('with the release hold set the sweep dispatches no op and no row changes', async () => {
  seedCompactionRows([
    { seq: 1, entityId: 'k1' },
    { seq: 2, entityId: 'k1' },
    { seq: 3, entityId: 'k1' },
  ]);
  const calls = [];
  const outcome = await runCompactionBatchSweep({
    dispatch: localBatchDispatch(calls), poolId: POOL, sources: [SOURCE],
  });
  assert.equal(outcome.skipped, 'retention_not_released');
  assert.equal(outcome.deleted, 0);
  assert.equal(calls.length, 0, 'the hold stops the sweep BEFORE it dispatches any owner call');
  assert.deepEqual(remainingJournalSeqs(), [1, 2, 3], 'nothing moved while the hold is set');

  // ...and the op body is a no-op on its own gate (defence in depth), even called directly.
  const held = compactionBatchCall(populationHandle(), {
    poolId: POOL, sourceInstanceId: SOURCE, beforeSourceSeq: Number.MAX_SAFE_INTEGER, maxScanRows: 2000, limit: 2000,
  });
  assert.equal(held.skipped, 'retention_not_released');
  assert.equal(held.deleted, 0);
  assert.equal(held.exhausted, true);
  assert.equal(held.scanned, 0, 'a held call does not even scan');
  assert.deepEqual(remainingJournalSeqs(), [1, 2, 3], 'the op deletes nothing off its own gate either');
});

test('with the gate open the sweep advances its cursor across bounded calls and finishes', async () => {
  const rows = [];
  for (let seq = 1; seq <= 12; seq += 1) rows.push({ seq, entityId: 'k1' });
  seedCompactionRows(rows);

  const calls = [];
  const outcome = await runCompactionBatchSweep({
    dispatch: localBatchDispatch(calls), poolId: POOL, sources: [SOURCE], released: true, batchRows: 3,
    ...GATE_INPUTS,
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.done, true);
  assert.equal(outcome.resumeFrom, null, 'a finished sweep carries no cursor');
  assert.equal(outcome.deleted, 11, '11 superseded rows go; the latest row per key stays');
  assert.deepEqual(remainingJournalSeqs(), [12]);
  assert.ok(outcome.batches >= 4, `more than one bounded call is needed, saw ${outcome.batches}`);
  assert.equal(calls.length, outcome.batches, 'exactly one owner call per batch');
  for (const call of calls) {
    assert.equal(call.poolId, POOL);
    assert.equal(call.sourceInstanceId, SOURCE);
    assert.equal(call.limit, 3, 'each call is bounded by batchRows');
  }
  // The cursor only DESCENDS: call 1 opens above every row, each next call continues strictly below.
  assert.equal(calls[0].beforeSourceSeq, Number.MAX_SAFE_INTEGER);
  for (let i = 1; i < calls.length; i += 1) {
    assert.ok(calls[i].beforeSourceSeq <= calls[i - 1].beforeSourceSeq,
      `call ${i + 1} must continue below call ${i} (${calls[i].beforeSourceSeq} vs ${calls[i - 1].beforeSourceSeq})`);
  }
});

test('a budget-stopped sweep returns its cursor and a resumed sweep finishes the job', async () => {
  const rows = [];
  for (let seq = 1; seq <= 12; seq += 1) rows.push({ seq, entityId: 'k1' });
  seedCompactionRows(rows);

  mock.timers.enable({ apis: ['Date'] });
  mock.timers.setTime(NOW);
  try {
    const calls = [];
    // Each owner call costs 1 s of mocked wall time, so a 2.5 s budget stops mid-sweep.
    const dispatch = async (args) => { calls.push(args); mock.timers.tick(1000); return compactionBatchCall(populationHandle(), args); };
    const first = await runCompactionBatchSweep({
      dispatch, poolId: POOL, sources: [SOURCE], released: true, batchRows: 3, budgetMs: 2500,
      ...GATE_INPUTS,
    });
    assert.equal(first.done, false, 'the budget stops the first pass');
    assert.ok(first.resumeFrom && first.resumeFrom.sourceInstanceId === SOURCE,
      `an unfinished sweep names its resume cursor: ${JSON.stringify(first.resumeFrom)}`);
    const leftAfterFirst = remainingJournalSeqs().length;
    assert.ok(leftAfterFirst > 1 && leftAfterFirst < 12, `a partial sweep, not the whole job, saw ${leftAfterFirst} rows left`);

    const second = await runCompactionBatchSweep({
      dispatch, poolId: POOL, sources: [SOURCE], released: true, batchRows: 3, budgetMs: 60000,
      resumeFrom: first.resumeFrom,
      ...GATE_INPUTS,
    });
    assert.equal(second.done, true);
    assert.equal(second.resumeFrom, null);
    assert.deepEqual(remainingJournalSeqs(), [12], 'the resumed sweep compacts the rest — the latest row survives');
    assert.equal(first.deleted + second.deleted, 11, 'the two passes together delete every superseded row');
  } finally {
    mock.timers.reset();
  }
});

test('the op reuses the rule — one call scans one window and deletes what it found', () => {
  seedCompactionRows([
    { seq: 1, entityId: 'k1' },
    { seq: 2, entityId: 'k1' },
    { seq: 3, entityId: 'k1' },
    { seq: 4, entityId: 'k2' }, // a lone key is never superseded
  ]);
  const call = compactionBatchCall(populationHandle(), {
    poolId: POOL, sourceInstanceId: SOURCE, beforeSourceSeq: Number.MAX_SAFE_INTEGER,
    maxScanRows: 100, limit: 100, released: true,
  });
  assert.equal(call.ok, true);
  assert.equal(call.deleted, 2, 'the two superseded k1 rows');
  assert.equal(call.fanoutDeleted, 2, 'each entry takes its fanout row with it');
  assert.equal(call.exhausted, true);
  assert.deepEqual(remainingJournalSeqs(), [3, 4], 'the latest k1 row and the lone k2 row survive');
  assert.equal(journalIsCovered(populationHandle(), POOL), true, 'the compacted log is still COVERED');
});

// ------------------------------------------------------------------------------------------------
// The capability gate must run BEFORE any dispatch — a
// pool with a member that does not advertise `history_gaps_v1` can have a reader that cannot read a
// gapped journal, so compacting it would break that member. The carried `seen` map is capped.
// ------------------------------------------------------------------------------------------------

test('with the release override on but a roster member lacking the capability, the sweep dispatches nothing', async () => {
  seedCompactionRows([
    { seq: 1, entityId: 'k1' },
    { seq: 2, entityId: 'k1' },
    { seq: 3, entityId: 'k1' },
  ]);
  const calls = [];
  const outcome = await runCompactionBatchSweep({
    dispatch: localBatchDispatch(calls), poolId: POOL, sources: [SOURCE], released: true, batchRows: 3,
    // An OLD pool member: the effective set does not advertise `history_gaps_v1`, so its reader may
    // not be able to read a journal with gaps. The release flag alone must NOT open the sweep.
    capabilities: ['seed_v2'], roster: ['self', 'old-member'], self: 'self',
  });
  assert.equal(outcome.skipped, 'member_without_capability');
  assert.equal(outcome.deleted, 0);
  assert.equal(outcome.batches, 0);
  assert.equal(outcome.done, true);
  assert.equal(outcome.member, 'old-member', 'the gate names a member whose capability cannot be proven');
  assert.equal(calls.length, 0, 'the gate stops the sweep BEFORE it dispatches any owner call');
  assert.deepEqual(remainingJournalSeqs(), [1, 2, 3], 'nothing moved — no row was compacted');
});

test('a missing/unreadable gate input fails CLOSED — no dispatch, no row change', async () => {
  seedCompactionRows([
    { seq: 1, entityId: 'k1' },
    { seq: 2, entityId: 'k1' },
  ]);
  // Each shape is what the server reader yields when the capability source could not be read: it must
  // be treated EXACTLY like a pool that does not advertise the capability (fail closed), never as a
  // green light. `capabilities` missing covers the unreadable setting; `roster` missing covers an
  // absent population configuration; `self` missing covers a box with no identity yet.
  const shapes = [
    { label: 'capability source missing', options: { roster: [SOURCE], self: SOURCE } },
    { label: 'roster missing', options: { capabilities: [GAPS_CAPABILITY], self: SOURCE } },
    { label: 'self missing', options: { capabilities: [GAPS_CAPABILITY], roster: [SOURCE] } },
  ];
  for (const { label, options } of shapes) {
    const calls = [];
    const outcome = await runCompactionBatchSweep({
      dispatch: localBatchDispatch(calls), poolId: POOL, sources: [SOURCE], released: true, batchRows: 3,
      ...options,
    });
    assert.equal(outcome.skipped, 'member_without_capability', `${label}: fails closed`);
    assert.equal(outcome.deleted, 0, `${label}: deletes nothing`);
    assert.equal(outcome.done, true, `${label}: reports the sweep finished (refused, not retried)`);
    assert.equal(calls.length, 0, `${label}: dispatches nothing`);
    assert.deepEqual(remainingJournalSeqs(), [1, 2], `${label}: no row changed`);
  }
});

test('a capped `seen` map still finishes the sweep and never deletes a key\'s newest row', async () => {
  const rows = [];
  const newestPerKey = [];
  for (let k = 1; k <= 5; k += 1) {
    for (let n = 0; n < 3; n += 1) rows.push({ seq: (k - 1) * 3 + n + 1, entityId: `k${k}` });
    newestPerKey.push(k * 3); // seq 3, 6, 9, 12, 15 — one survivor per key
  }
  seedCompactionRows(rows);

  const calls = [];
  const outcome = await runCompactionBatchSweep({
    dispatch: localBatchDispatch(calls), poolId: POOL, sources: [SOURCE], released: true, batchRows: 2,
    maxSeenKeys: 2, // tiny: the carried map (5 distinct keys) must reset mid-sweep
    ...GATE_INPUTS,
  });
  assert.equal(outcome.done, true, 'the sweep finishes despite carrying a reset mid-run');
  assert.equal(outcome.deleted, 10, 'the two superseded rows of every one of the five keys go');
  assert.deepEqual(remainingJournalSeqs(), newestPerKey,
    'the newest row of every key survives — a reset can only delete less, never a row it should keep');
  assert.ok(outcome.seenResets > 0, `the cap fired at least once: seenResets=${outcome.seenResets}`);
});

test('the server gate reader yields fail-CLOSED shapes the driver refuses', async () => {
  // Exercises the exact call `_runPopulationHistoryCompactionSweep` uses to source the gate inputs,
  // with `S` stubbed, then feeds the reader's output through the real driver: every unreadable source
  // must produce a refusal with no dispatch — never a silent green light.
  seedCompactionRows([
    { seq: 1, entityId: 'k1' },
    { seq: 2, entityId: 'k1' },
  ]);
  const S = require('../server/state');
  const refreshSessionPart = require('../server/parts/47-refresh-session');
  const savedDbModule = S.dbModule;
  const savedConfig = S.populationConfiguration;

  // Drive exactly as the server does: a null capability set travels as `undefined`.
  async function driveWith(getSetting, populationConfiguration) {
    S.dbModule = { getSetting };
    S.populationConfiguration = populationConfiguration;
    const inputs = refreshSessionPart._populationHistoryCompactionGateInputs();
    const calls = [];
    const outcome = await runCompactionBatchSweep({
      dispatch: localBatchDispatch(calls), poolId: POOL, sources: [SOURCE], released: true, batchRows: 3,
      capabilities: inputs.capabilities === null ? undefined : inputs.capabilities,
      roster: inputs.roster, self: inputs.self,
    });
    return { inputs, calls, outcome };
  }
  const okConfig = {
    currentPopulationConfiguration: () => ({ assignment: { coordinatorIds: [SOURCE] } }),
    selfInstanceId: () => SOURCE,
  };

  try {
    // (a) the setting read throws → capabilities null → the driver refuses.
    const a = await driveWith(() => { throw new Error('no db'); }, okConfig);
    assert.equal(a.inputs.capabilities, null, 'an unreadable setting is "no capabilities"');
    assert.equal(a.outcome.skipped, 'member_without_capability');
    assert.equal(a.calls.length, 0, 'a) no dispatch');

    // (b) the setting holds a legacy non-JSON string → JSON.parse throws → capabilities null → refuses.
    const b = await driveWith(() => 'not json', okConfig);
    assert.equal(b.inputs.capabilities, null, 'a non-JSON legacy value is "no capabilities"');
    assert.equal(b.outcome.skipped, 'member_without_capability');
    assert.equal(b.calls.length, 0, 'b) no dispatch');

    // (c) the population configuration throws → null roster → the driver refuses (fail closed).
    const c = await driveWith(() => JSON.stringify([GAPS_CAPABILITY]), {
      currentPopulationConfiguration: () => { throw new Error('no pool file'); },
      selfInstanceId: () => SOURCE,
    });
    assert.equal(c.inputs.roster, null, 'an unreadable assignment yields a null roster');
    assert.equal(c.outcome.skipped, 'member_without_capability', 'a roster that could not be read fails closed');
    assert.equal(c.calls.length, 0, 'c) no dispatch');

    // (d) the identity read throws → empty self → the driver refuses.
    const d = await driveWith(() => JSON.stringify([GAPS_CAPABILITY]), {
      currentPopulationConfiguration: () => ({ assignment: { coordinatorIds: [SOURCE] } }),
      selfInstanceId: () => { throw new Error('no identity'); },
    });
    assert.equal(d.inputs.self, '', 'an unreadable identity is the empty self');
    assert.equal(d.outcome.skipped, 'member_without_capability');
    assert.equal(d.calls.length, 0, 'd) no dispatch');
    assert.deepEqual(remainingJournalSeqs(), [1, 2], 'no unreadable source moved a row');

    // (e) the well-formed persisted shape (a JSON string of the effective intersection) opens the gate.
    const e = await driveWith(() => JSON.stringify([GAPS_CAPABILITY]), {
      currentPopulationConfiguration: () => ({ assignment: { coordinatorIds: [SOURCE, 'peer'] } }),
      selfInstanceId: () => SOURCE,
    });
    assert.deepEqual(e.inputs.capabilities, [GAPS_CAPABILITY], 'the persisted JSON string is parsed to the array');
    assert.deepEqual(e.inputs.roster, [SOURCE, 'peer']);
    assert.equal(e.inputs.self, SOURCE);
    assert.equal(e.outcome.skipped, undefined, 'the well-formed shape opens the gate');
    assert.ok(e.calls.length > 0, 'a capable pool dispatches');
    assert.equal(e.outcome.deleted, 1, 'the superseded row is compacted');
    assert.deepEqual(remainingJournalSeqs(), [2], 'the newest row of the key survives');
  } finally {
    S.dbModule = savedDbModule;
    S.populationConfiguration = savedConfig;
  }
});
