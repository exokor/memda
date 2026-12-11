'use strict';

// The `population_history_entries` / `_fanout` retention seam.
//
// This lane could NOT prove a safe prefix prune for the linear history journal, so the scheduled
// sweep evaluates the retention rule and REFUSES, naming why. The
// tests below pin (a) the rule itself, per row, (b) the refusal (nothing is deleted, fanout included),
// (c) the coverage invariant the refusal used to rest on: a retention-shaped prefix prune used to leave
// `MIN(fanout.source_seq) > 1`, which `fanoutCoversJournal` treated as a gap and `completeFanoutLog`
// "repaired" by RENUMBERING the pool-wide index under every live cursor. That retired the
// hazard — the reader tolerates holes, so coverage no longer looks at `MIN` and a symmetric prune never
// trips `completeFanoutLog`'s order-preserving rebuild — so the tests pin the NEW invariant and the
// refusal's remaining, unproven reason. They run against a temp clone, never the live database.

const { test, describe, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');
// This project's OWN script directory (layout-literal-lint: never spell 'bin' in a test).
const { projectBinDir } = require('@memda/shared/repo-root');

const {
  populationHistoryEntryDeletable,
  prunePopulationHistoryRetention,
  POPULATION_HISTORY_RETENTION_WINDOW_DAYS,
  POPULATION_HISTORY_RETENTION_KEEP_PER_SOURCE,
} = require('../lib/storage/population-history-store');
const {
  compactionCandidates,
  compactBatch,
  compactionGate,
  runCompactionSweep,
  SCAN_SQL,
  MIN_COMPACTION_LAG_MS,
  GAPS_CAPABILITY,
} = require('../lib/storage/population-history-compaction');
const { journalIsCovered } = require('../lib/storage/population-history-gaps');
const { ensurePopulationHistorySchema } = require('../lib/migrations/population-history');

const ENV_KEYS = ['CTM_DATA_DIR', 'CTM_INSTANCE_ID', 'CTM_TEST_TEMPLATE_ROOT'];
const POOL = 'pool-retention';
const SOURCE = 'src-retention';
const OLD_STAMP = Date.UTC(2000, 0, 1);
const ROW_COUNT = 30;
const KEEP_PER_SOURCE = 20;
const OPTIONS = { retentionDays: 1, keepPerSource: KEEP_PER_SOURCE };

let db;
let tmpDir;
let priorEnv;

function handle() {
  return db.dbFor('population_history_entries');
}

before(() => {
  priorEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-population-retention-'));
  process.env.CTM_DATA_DIR = tmpDir;
  process.env.CTM_INSTANCE_ID = 'ctm-population-retention-local';
  process.env.CTM_TEST_TEMPLATE_ROOT = path.join(tmpDir, 'template');
  delete require.cache[require.resolve('../db.js')];
  db = require('../db.js');
  const cloneDir = path.join(tmpDir, 'clone');
  fs.mkdirSync(cloneDir);
  process.env.CTM_DATA_DIR = cloneDir;
  require('../tests/helpers/temp-db').cloneDb(cloneDir, { dbModule: db });
  ensurePopulationHistorySchema({ getDb: handle });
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

/**
 * One dense-from-1 source journal plus its matching fanout index, exactly the shape `appendEntry`
 * produces: `source_seq` 1..ROW_COUNT, one fanout row each. `olderThan` lists the seqs stamped with a
 * date far below any window; everything else is stamped "now".
 */
function seedJournal(olderThan = []) {
  const d = handle();
  const older = new Set(olderThan);
  const now = Date.now();
  d.prepare('DELETE FROM population_history_fanout WHERE pool_id = ?').run(POOL);
  d.prepare('DELETE FROM population_history_entries WHERE pool_id = ?').run(POOL);
  d.prepare('DELETE FROM population_history_sources WHERE pool_id = ?').run(POOL);
  d.prepare('DELETE FROM population_history_replicas WHERE pool_id = ?').run(POOL);
  const entry = d.prepare(`
    INSERT INTO population_history_entries
      (pool_id, source_instance_id, source_seq, operation_id, entity_type, entry_sha256, entry_json, created_at)
    VALUES (?, ?, ?, ?, 'ctm_session', 'sha', '{}', ?)
  `);
  const fanout = d.prepare(`
    INSERT INTO population_history_fanout (pool_id, fanout_seq, source_instance_id, source_seq, created_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  d.transaction(() => {
    for (let seq = 1; seq <= ROW_COUNT; seq += 1) {
      const stamp = older.has(seq) ? OLD_STAMP : now;
      entry.run(POOL, SOURCE, seq, `op-${seq}`, stamp);
      fanout.run(POOL, seq, SOURCE, seq, stamp);
    }
    d.prepare(`
      INSERT INTO population_history_sources
        (pool_id, source_instance_id, last_seq, seed_phase, seed_cursor, seed_done, stored_bytes, updated_at)
      VALUES (?, ?, ?, 'done', '', 1, 0, ?)
    `).run(POOL, SOURCE, ROW_COUNT, now);
  })();
}

function journalSeqs() {
  return handle().prepare(
    'SELECT source_seq FROM population_history_entries WHERE pool_id = ? ORDER BY source_seq',
  ).all(POOL).map((row) => row.source_seq);
}

function fanoutSeqs() {
  return handle().prepare(
    'SELECT fanout_seq FROM population_history_fanout WHERE pool_id = ? ORDER BY fanout_seq',
  ).all(POOL).map((row) => row.fanout_seq);
}

/** Fanout rows (per-consumer cursors) that name an entry no longer in the journal. */
function danglingFanoutRows() {
  return handle().prepare(`
    SELECT COUNT(*) AS n FROM population_history_fanout f
    LEFT JOIN population_history_entries e
      ON e.pool_id = f.pool_id
     AND e.source_instance_id = f.source_instance_id
     AND e.source_seq = f.source_seq
    WHERE f.pool_id = ? AND e.pool_id IS NULL
  `).get(POOL).n;
}

/** The retention rule, per row: older than the window AND beyond the newest N of its own source. */
test('the retention rule keeps either half: only older-than-window AND beyond-count is deletable', () => {
  seedJournal([1, 2, 3, 4, 5, 25]);
  assert.equal(ROW_COUNT - KEEP_PER_SOURCE, 10); // the per-source seq floor under this fixture

  // both halves: older than the window AND beyond the newest 20
  assert.equal(populationHistoryEntryDeletable(handle(), { poolId: POOL, sourceInstanceId: SOURCE, sourceSeq: 5 }, OPTIONS), true);
  // OLDER than the window but INSIDE the retained count -> kept
  assert.equal(populationHistoryEntryDeletable(handle(), { poolId: POOL, sourceInstanceId: SOURCE, sourceSeq: 25 }, OPTIONS), false);
  // BEYOND the retained count but YOUNGER than the window -> kept
  assert.equal(populationHistoryEntryDeletable(handle(), { poolId: POOL, sourceInstanceId: SOURCE, sourceSeq: 10 }, OPTIONS), false);
  // a retained row (beyond neither) -> kept
  assert.equal(populationHistoryEntryDeletable(handle(), { poolId: POOL, sourceInstanceId: SOURCE, sourceSeq: 30 }, OPTIONS), false);
  // an unknown row / an unknown age is never a candidate
  assert.equal(populationHistoryEntryDeletable(handle(), { poolId: POOL, sourceInstanceId: SOURCE, sourceSeq: 999 }, OPTIONS), false);
  assert.equal(populationHistoryEntryDeletable(handle(), { poolId: POOL, sourceInstanceId: SOURCE, sourceSeq: 0 }, OPTIONS), false);
});

test('an entry with an unknown age (created_at = 0) is never a deletion candidate', () => {
  seedJournal([]);
  handle().prepare(
    'UPDATE population_history_entries SET created_at = 0 WHERE pool_id = ? AND source_seq = 1',
  ).run(POOL);
  assert.equal(populationHistoryEntryDeletable(handle(), { poolId: POOL, sourceInstanceId: SOURCE, sourceSeq: 1 }, OPTIONS), false);
});

test('the scheduled sweep refuses to prune the journal and reports why', () => {
  seedJournal([...Array(ROW_COUNT)].map((_, index) => index + 1));
  const before = { entries: journalSeqs().length, fanout: fanoutSeqs().length };

  const outcome = prunePopulationHistoryRetention(handle(), OPTIONS);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.pruned, 0);
  assert.equal(outcome.skipped, 'journal_prefix_prune_unsafe');
  assert.equal(outcome.keepPerSource, KEEP_PER_SOURCE);
  assert.equal(outcome.overCapSeqs, ROW_COUNT - KEEP_PER_SOURCE);
  assert.equal(outcome.proof.length, 3);

  // Nothing moved — neither the payload table nor the fanout index. The counts below assert that no
  // consumer cursor is left dangling: every fanout row still names a journal entry that exists
  // (the refusal deletes neither side, so the pairing can never be broken by this path).
  assert.equal(journalSeqs().length, before.entries);
  assert.equal(fanoutSeqs().length, before.fanout);
  assert.deepEqual(journalSeqs(), [...Array(ROW_COUNT)].map((_, index) => index + 1));
  assert.equal(danglingFanoutRows(), 0);
});

test('the sweep is idempotent: a second run reports the same refusal and deletes nothing', () => {
  seedJournal([...Array(ROW_COUNT)].map((_, index) => index + 1));
  const first = prunePopulationHistoryRetention(handle(), OPTIONS);
  const second = prunePopulationHistoryRetention(handle(), OPTIONS);
  assert.equal(first.skipped, second.skipped);
  assert.equal(second.pruned, 0);
  assert.equal(journalSeqs().length, ROW_COUNT);
  assert.equal(fanoutSeqs().length, ROW_COUNT);
});

test('a symmetric prefix prune leaves the fanout coverage invariant INTACT (the renumbering hazard is retired)', () => {
  seedJournal([...Array(ROW_COUNT)].map((_, index) => index + 1));
  // What a prefix prune would do: drop seq <= 5 from BOTH tables, symmetrically.
  handle().prepare('DELETE FROM population_history_fanout WHERE pool_id = ? AND source_seq <= 5').run(POOL);
  handle().prepare('DELETE FROM population_history_entries WHERE pool_id = ? AND source_seq <= 5').run(POOL);

  // The coverage rule `fanoutCoversJournal` now runs, verbatim in shape: per source the
  // COUNTS agree and no fanout row names a missing entry — and NO `MIN(source_seq) == 1`, which a
  // pruned prefix falsifies. `undefined` (no gap row) IS "covered".
  const gap = handle().prepare(`
    SELECT 1 AS gap
    FROM (
      SELECT src AS source, SUM(ent) AS entry_rows, SUM(fan) AS fanout_rows
      FROM (
        SELECT source_instance_id AS src, 1 AS ent, 0 AS fan
          FROM population_history_entries WHERE pool_id = ?
        UNION ALL
        SELECT source_instance_id, 0, 1
          FROM population_history_fanout WHERE pool_id = ?
      )
      GROUP BY src
      HAVING SUM(ent) != SUM(fan)
    )
    UNION ALL
    SELECT 1
      FROM population_history_fanout f
      WHERE f.pool_id = ?
        AND NOT EXISTS (
          SELECT 1 FROM population_history_entries e
          WHERE e.pool_id = f.pool_id
            AND e.source_instance_id = f.source_instance_id
            AND e.source_seq = f.source_seq
        )
    LIMIT 1
  `).get(POOL, POOL, POOL);
  assert.equal(gap, undefined, 'the retained rows and their mappings still agree — the log is COVERED');
  assert.equal(danglingFanoutRows(), 0, 'no fanout row names a pruned entry');

  // The pool-wide index kept its ORIGINAL allocation: only the pruned prefix is gone, nothing was
  // re-minted. Before that fix the `MIN == 1` clause would have tripped here and `completeFanoutLog`
  // would have DELETEd + ROW_NUMBER()ed the index under every live cursor.
  assert.deepEqual(journalSeqs(), [...Array(ROW_COUNT - 5)].map((_, index) => index + 6));
  assert.deepEqual(fanoutSeqs(), [...Array(ROW_COUNT - 5)].map((_, index) => index + 6));

  // The retained journal really does start above 1 for that source — which is now FINE: a reader
  // accepts rows strictly above its cursor, so a fresh consumer is not refused.
  const head = handle().prepare(
    'SELECT MIN(source_seq) AS lowest FROM population_history_entries WHERE pool_id = ? AND source_instance_id = ?',
  ).get(POOL, SOURCE);
  assert.equal(head.lowest, 6);
  const verdict = prunePopulationHistoryRetention(handle(), OPTIONS);
  assert.equal(verdict.pruned, 0);
  assert.equal(verdict.skipped, 'journal_prefix_prune_unsafe', 'the sweep still refuses');
  assert.ok(verdict.proof.some((line) => line.startsWith('pruned_prefix_is_asymmetric_in_time:')),
    'the evidence names the reason that REMAINS: the asymmetry a sweep creates in time');
  assert.ok(verdict.proof.every((line) => !/ROW_NUMBER/.test(line)),
    'no proof line still describes the retired DELETE + ROW_NUMBER() rebuild as a live hazard');
  assert.equal(
    prunePopulationHistoryRetention(handle(), OPTIONS).skipped,
    'journal_prefix_prune_unsafe',
    'the sweep still refuses after the journal and fanout were left symmetric by hand',
  );
});

test('the retention defaults are stated in code and match the module constants', () => {
  assert.equal(POPULATION_HISTORY_RETENTION_WINDOW_DAYS, 3);
  assert.equal(POPULATION_HISTORY_RETENTION_KEEP_PER_SOURCE, 20000);
  const outcome = prunePopulationHistoryRetention(handle(), {});
  assert.equal(outcome.retentionDays, POPULATION_HISTORY_RETENTION_WINDOW_DAYS);
  assert.equal(outcome.keepPerSource, POPULATION_HISTORY_RETENTION_KEEP_PER_SOURCE);
});

// ------------------------------------------------------------------------------------------------
// Bounded-growth compaction:
// latest-per-key compaction. `compactionCandidates`/`compactBatch` are pure over ONE open handle, so
// the tests drive them directly (the owner ops and the async driver are covered by the cases below).
// ------------------------------------------------------------------------------------------------

const NOW = Date.UTC(2026, 5, 1, 0, 0, 0);
const TEN_DAYS_MS = 10 * 24 * 60 * 60 * 1000;
const OLD_COMPACTION_STAMP = NOW - TEN_DAYS_MS; // comfortably older than the 24 h lag

/**
 * Write a compaction fixture: one source journal with explicit `entity_type` / `entity_id` /
 * `payload` / `created_at` per row, plus its matching fanout index. Replaces whatever the previous
 * test seeded.
 */
function seedCompactionRows(rows) {
  const d = handle();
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

function remainingSeqs(table = 'population_history_entries', column = 'source_seq') {
  return handle().prepare(
    `SELECT ${column} AS seq FROM ${table} WHERE pool_id = ? ORDER BY ${column}`,
  ).all(POOL).map((row) => row.seq);
}

/**
 * Drain EVERY window for one source with the driver's own cursor loop (`{beforeSourceSeq, seen}`),
 * returning the union of candidates plus the call/scan counts. This is the single-pass ORACLE the
 * windowed run is compared against; with the default `maxScanRows` it is one call.
 */
function candidatesFor(options = {}) {
  let beforeSourceSeq = Number.MAX_SAFE_INTEGER;
  let seen = {};
  const rows = [];
  let calls = 0;
  let scanned = 0;
  for (;;) {
    const found = compactionCandidates(handle(), {
      poolId: POOL, sourceInstanceId: SOURCE, now: NOW, ...options, beforeSourceSeq, seen,
    });
    calls += 1;
    scanned += found.scanned;
    rows.push(...found.rows);
    beforeSourceSeq = found.nextBeforeSeq;
    seen = found.seen;
    if (found.exhausted) break;
  }
  rows.sort((a, b) => a.sourceSeq - b.sourceSeq);
  return { rows, calls, scanned };
}

/** A `callOwner` over the local handle, mirroring the owner ops the store exposes. */
function localCallOwner(capabilities = [GAPS_CAPABILITY]) {
  const calls = [];
  const owner = async (op, args) => {
    calls.push({ op, args });
    if (op === 'compactionStatus') {
      return { ok: true, sources: [SOURCE], roster: ['self'], self: 'self', released: true, capabilities };
    }
    if (op === 'compactionCandidates') return compactionCandidates(handle(), args);
    if (op === 'compactBatch') return compactBatch(handle(), args);
    return { ok: false, code: 'unknown_op' };
  };
  owner.calls = calls;
  return owner;
}

test('superseded rows go and the latest row per key stays', () => {
  seedCompactionRows([
    { seq: 1, entityId: 'k1' },
    { seq: 2, entityId: 'k1' },
    { seq: 3, entityId: 'k1' },
    { seq: 4, entityId: 'k2' }, // a lone key is never superseded
  ]);
  const found = candidatesFor();
  assert.deepEqual(found.rows.map((row) => row.sourceSeq), [1, 2], 'only the superseded k1 rows');
  assert.equal(found.calls, 1, 'a 4-row source fits one bounded window');

  const outcome = compactBatch(handle(), { poolId: POOL, sourceInstanceId: SOURCE, rows: found.rows, released: true });
  assert.equal(outcome.deleted, 2);
  assert.equal(outcome.fanoutDeleted, 2, 'each entry takes its fanout row with it');
  assert.deepEqual(remainingSeqs(), [3, 4], 'the latest k1 row and the lone k2 row survive');
  assert.deepEqual(remainingSeqs('population_history_fanout', 'fanout_seq'), [3, 4]);
  assert.equal(journalIsCovered(handle(), POOL), true, 'the compacted log is still COVERED');
});

test('a superseded row younger than the 24 h lag is KEPT', () => {
  seedCompactionRows([
    { seq: 1, entityId: 'k1' }, // old + superseded -> candidate
    { seq: 2, entityId: 'k1', createdAt: NOW - 60 * 1000 }, // recent (latest) -> kept
    { seq: 3, entityId: 'k2', createdAt: NOW - 60 * 1000 }, // recent + superseded -> kept (lag)
    { seq: 4, entityId: 'k2', createdAt: NOW - 60 * 1000 },
  ]);
  const found = candidatesFor();
  assert.deepEqual(found.rows.map((row) => row.sourceSeq), [1], 'only the OLD superseded row');
  compactBatch(handle(), { poolId: POOL, sourceInstanceId: SOURCE, rows: found.rows, released: true });
  assert.deepEqual(remainingSeqs(), [2, 3, 4], 'the recent superseded k2 row survives the lag window');
});

test('transcript_file rows are superseded by a newer VERSION or by a manifest', () => {
  seedCompactionRows([
    { seq: 1, entityType: 'transcript_file', entityId: 'S1', payload: { agentSessionId: 'S1', sha256: 'aaa' } },
    { seq: 2, entityType: 'transcript_file', entityId: 'S1', payload: { agentSessionId: 'S1', sha256: 'aaa' } },
    { seq: 3, entityType: 'transcript_file', entityId: 'S1', payload: { agentSessionId: 'S1', sha256: 'bbb' } },
    { seq: 4, entityType: 'transcript_file', entityId: 'T1', payload: { agentSessionId: 'T1', sha256: 'ccc' } },
    { seq: 5, entityType: 'transcript_manifest', entityId: 'T1', payload: { agentSessionId: 'T1', sha256: 'ddd' } },
  ]);
  const found = candidatesFor();
  assert.deepEqual(found.rows.map((row) => row.sourceSeq), [1, 2, 4],
    'sha-aaa chunks are superseded by sha-bbb; the T1 chunk is superseded by its manifest');
  const outcome = compactBatch(handle(), { poolId: POOL, sourceInstanceId: SOURCE, rows: found.rows, released: true });
  assert.equal(outcome.deleted, 3);
  assert.deepEqual(remainingSeqs(), [3, 5], 'the latest transcript version and the manifest survive');
});

test('with the release hold unset nothing is deleted', () => {
  seedCompactionRows([
    { seq: 1, entityId: 'k1' },
    { seq: 2, entityId: 'k1' },
  ]);
  const held = compactBatch(handle(), { poolId: POOL, sourceInstanceId: SOURCE, rows: [{ sourceSeq: 1 }] });
  assert.equal(held.skipped, 'retention_not_released');
  assert.equal(held.deleted, 0);
  assert.deepEqual(remainingSeqs(), [1, 2], 'nothing moved');
});

test('the capability gate skips a pool that does not advertise history_gaps_v1', async () => {
  assert.deepEqual(compactionGate({ capabilities: [GAPS_CAPABILITY], roster: ['self'] }), { capable: true, member: null });
  const gate = compactionGate({ capabilities: [], roster: ['self', 'peer-1'], self: 'self' });
  assert.equal(gate.capable, false);
  assert.equal(gate.member, 'peer-1', 'names a roster member whose capability cannot be proven');

  seedCompactionRows([{ seq: 1, entityId: 'k1' }, { seq: 2, entityId: 'k1' }]);
  const skipped = await runCompactionSweep({
    callOwner: localCallOwner([]), poolId: POOL, released: true, capabilities: [], roster: ['self', 'peer-1'], self: 'self',
  });
  assert.equal(skipped.skipped, 'member_without_capability');
  assert.equal(skipped.member, 'peer-1');
  assert.equal(skipped.deleted, 0);
  assert.deepEqual(remainingSeqs(), [1, 2], 'a gated sweep deletes nothing');
});

test('a fresh consumer reading from 0 still sees the latest state of every live key', () => {
  seedCompactionRows([
    { seq: 1, entityId: 'k1', payload: { v: 1 } },
    { seq: 2, entityId: 'k1', payload: { v: 2 } },
    { seq: 3, entityId: 'k2', payload: { v: 3 } },
    { seq: 4, entityId: 'k1', payload: { v: 4 } },
  ]);
  const found = candidatesFor();
  compactBatch(handle(), { poolId: POOL, sourceInstanceId: SOURCE, rows: found.rows, released: true });
  // A fresh consumer reads every remaining row from seq 0 and takes the LAST per key — the live state.
  const rows = handle().prepare(
    'SELECT source_seq, entry_json FROM population_history_entries WHERE pool_id = ? ORDER BY source_seq',
  ).all(POOL);
  const latest = new Map();
  for (const row of rows) latest.set(JSON.parse(row.entry_json).entityId, JSON.parse(row.entry_json).payload.v);
  assert.deepEqual([...latest.entries()].sort(), [['k1', 4], ['k2', 3]], 'k1 resolves to its newest payload, k2 to its only one');
});

test('the driver deletes at most batchRows per owner call and yields between calls', async () => {
  const rows = [];
  for (let seq = 1; seq <= 12; seq += 1) rows.push({ seq, entityId: 'k1' });
  seedCompactionRows(rows);
  const owner = localCallOwner();
  let inFlight = 0;
  let maxConcurrent = 0;
  const wrapped = async (op, args) => {
    inFlight += 1;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    const result = await owner(op, args);
    inFlight -= 1;
    return result;
  };
  const sweep = await runCompactionSweep({ callOwner: wrapped, poolId: POOL, released: true, budgetMs: 60000, batchRows: 3 });
  assert.equal(sweep.ok, true);
  assert.equal(sweep.done, true);
  assert.equal(sweep.deleted, 11, '11 superseded rows (the latest survives)');
  assert.deepEqual(remainingSeqs(), [12]);
  const deletes = owner.calls.filter((call) => call.op === 'compactBatch');
  assert.ok(deletes.length >= 4, `more than one batch was needed, saw ${deletes.length}`);
  for (const call of deletes) assert.ok(call.args.rows.length <= 3, `batch ${call.args.rows.length} exceeded batchRows`);
  assert.equal(maxConcurrent, 1, 'the driver never overlaps owner calls');
});

test('the candidate scan is index-driven, never a full table SCAN', () => {
  const plan = handle().prepare(`EXPLAIN QUERY PLAN ${SCAN_SQL}`)
    .all(POOL, SOURCE, Number.MAX_SAFE_INTEGER, 2000);
  assert.ok(plan.length >= 1);
  assert.ok(plan.every((step) => !/SCAN population_history_entries/.test(step.detail)), JSON.stringify(plan));
  assert.ok(
    plan.some((step) => /SEARCH population_history_entries USING INDEX .*source_seq/.test(step.detail)),
    `the scan uses the entries primary-key index: ${JSON.stringify(plan)}`,
  );
});

test('each call scans at most maxScanRows rows and the windowed result equals the single-pass oracle', () => {
  const N = 24;
  const K = 5;
  seedCompactionRows(Array.from({ length: N }, (_v, index) => ({ seq: index + 1, entityId: 'k1' })));

  // The ORACLE: drain with maxScanRows far above N — one window sees the whole source.
  const oracle = candidatesFor({ maxScanRows: 10000 });

  // The WINDOWED run: maxScanRows = K. Every call must read ≤ K rows, and the union must match.
  let beforeSourceSeq = Number.MAX_SAFE_INTEGER;
  let seen = {};
  const windowedRows = [];
  const scannedPerCall = [];
  let calls = 0;
  for (;;) {
    const found = compactionCandidates(handle(), {
      poolId: POOL, sourceInstanceId: SOURCE, now: NOW,
      beforeSourceSeq, seen, maxScanRows: K, limit: K,
    });
    calls += 1;
    scannedPerCall.push(found.scanned);
    assert.ok(found.scanned <= K, `call ${calls} scanned ${found.scanned} rows, over maxScanRows ${K}`);
    windowedRows.push(...found.rows);
    beforeSourceSeq = found.nextBeforeSeq;
    seen = found.seen;
    assert.ok(calls <= N + 2, 'the window loop must terminate');
    if (found.exhausted) break;
    if (calls > N) break;
  }
  assert.equal(calls, Math.ceil(N / K), `a ${N}-row source with maxScanRows=${K} needs ceil(N/K) calls`);
  windowedRows.sort((a, b) => a.sourceSeq - b.sourceSeq);
  assert.deepEqual(windowedRows, oracle.rows, 'the windowed cursor finds exactly the single-pass candidates');

  // ...and the deletions match the oracle end-to-end (the newest row survives).
  const outcome = compactBatch(handle(), { poolId: POOL, sourceInstanceId: SOURCE, rows: windowedRows, released: true });
  assert.equal(outcome.deleted, N - 1);
  assert.deepEqual(remainingSeqs(), [N], 'only the newest row of the single key survives');
});

test('the compaction lag default is 24 h and an unknown-age row is never a candidate', () => {
  assert.equal(MIN_COMPACTION_LAG_MS, 24 * 60 * 60 * 1000);
  seedCompactionRows([
    { seq: 1, entityId: 'k1', createdAt: 0 }, // unknown age — never deletable
    { seq: 2, entityId: 'k1' },
  ]);
  assert.deepEqual(candidatesFor().rows, []);
});

// ------------------------------------------------------------------------------------------------
// The journal is genuinely UNBOUNDED today, and compaction is the fix.
// The growth case is written as the TARGET assertion (60 days hold no more than 30) and marked todo,
// because it is red at head: the journal keeps every row. The companion proof — un-todo'd — shows the
// growth the target must remove.
// ------------------------------------------------------------------------------------------------

const GROWTH_POOL = 'pool-growth';
const DAY_MS = 24 * 60 * 60 * 1000;

function pinGrowthPool() {
  require('../lib/migrations/hub-role').ensureHubRoleSchema({ getDb: () => db.getDomainDb('core') });
  const self = db.getCurrentHostedInstanceId();
  db.getDomainDb('core').prepare(`
    INSERT OR REPLACE INTO population_assignment
      (id, revision, pool_id, authority_id, authority_revision, coordinator_ids_json, updated_at)
    VALUES (1, 1, ?, 'growth-authority', 1, ?, ?)
  `).run(GROWTH_POOL, JSON.stringify([self]), Date.now());
}

function clearGrowthPool() {
  try { db.getDomainDb('core').prepare('DELETE FROM population_assignment WHERE id = 1').run(); }
  catch { /* expected: the hub-role DDL may not exist yet — nothing pinned */ }
  const d = handle();
  // fanout carries an FK to entries: delete the referencing side first.
  for (const table of ['population_history_fanout', 'population_history_entries', 'population_history_sources', 'population_history_replicas']) {
    d.prepare(`DELETE FROM ${table} WHERE pool_id = ?`).run(GROWTH_POOL);
  }
}

/**
 * Simulate 60 days of one capture per day of the SAME key on a configured box with a fake clock, and
 * return the row count after 30 and after 60 days. Real producer (`enqueueSyncOutbox`), real journal
 * rows. With `released: true` the compaction runs after every simulated day (the same rule the
 * scheduled sweep runs), so the journal must stay bounded at the lag window rather than grow with time;
 * with the default (held) nothing is compacted and the journal grows without bound.
 */
function simulateGrowth({ released = false } = {}) {
  pinGrowthPool();
  const self = db.getCurrentHostedInstanceId();
  mock.timers.enable({ apis: ['Date'] });
  mock.timers.setTime(Date.UTC(2026, 0, 1, 0, 0, 0));
  try {
    const count = () => handle().prepare(
      'SELECT COUNT(*) AS n FROM population_history_entries WHERE pool_id = ?',
    ).get(GROWTH_POOL).n;
    const sweep = () => {
      if (!released) return;
      // The driver's own cursor loop: drain every bounded window for the source.
      let beforeSourceSeq = Number.MAX_SAFE_INTEGER;
      let seen = {};
      for (;;) {
        const found = compactionCandidates(handle(), {
          poolId: GROWTH_POOL, sourceInstanceId: self, beforeSourceSeq, seen, limit: 10000,
        });
        beforeSourceSeq = found.nextBeforeSeq;
        seen = found.seen;
        if (found.rows.length) {
          compactBatch(handle(), { poolId: GROWTH_POOL, sourceInstanceId: self, rows: found.rows, released: true });
        }
        if (found.exhausted) break;
      }
    };
    const captureDay = (day) => db.enqueueSyncOutbox({
      operationId: `${GROWTH_POOL}-op-${day}`,
      entityType: 'setting',
      entityId: `${GROWTH_POOL}.key`,
      op: 'upsert',
      payload: { key: `${GROWTH_POOL}.key`, value: { day } },
    });
    for (let day = 0; day < 30; day += 1) { captureDay(day); mock.timers.tick(DAY_MS); sweep(); }
    const rows30 = count();
    for (let day = 30; day < 60; day += 1) { captureDay(day); mock.timers.tick(DAY_MS); sweep(); }
    return { rows30, rows60: count() };
  } finally {
    mock.timers.reset();
    clearGrowthPool();
  }
}

test('today: the journal grows with time — 60 days hold strictly more rows than 30', () => {
  const { rows30, rows60 } = simulateGrowth();
  assert.equal(rows30, 30, 'one captured entry per day for the first 30 days');
  assert.equal(rows60, 60, 'the next 30 days keep accumulating — nothing is compacted');
  assert.ok(rows60 > rows30, `the journal is unbounded today: 60d=${rows60} > 30d=${rows30}`);
});

test('target: a 60-day window holds no more rows than a 30-day window', () => {
  const { rows30, rows60 } = simulateGrowth({ released: true });
  assert.ok(rows30 <= 2, `compaction bounds a 30-day run to the lag window, saw ${rows30}`);
  assert.equal(rows60, rows30, 'compaction must bound the journal so a 60-day window adds no rows');
});

// ================================================================================================
// core-db-shrink: the one-time offline compact-by-copy + pool re-baseline (lib/core-db-shrink.js).
// Fixtures are temp copies of the real cloned core.db; the live box is never touched.
// ================================================================================================

describe('core-db-shrink — offline compact-by-copy and pool re-baseline', () => {
  const shrink = require('../lib/core-db-shrink');
  const { canonicalEntry, entrySha } = shrink;

  let workDir;

  /** A temp directory with a copy of the fixture's core.db (so a swap never disturbs the shared clone). */
  function copyCoreDb(label) {
    const dir = fs.mkdtempSync(path.join(workDir, label));
    const corePath = db.getDomainDb('core').name;
    db.getDomainDb('core').pragma('wal_checkpoint(TRUNCATE)');
    const dest = path.join(dir, 'core.db');
    fs.copyFileSync(corePath, dest);
    return dest;
  }

  function seedPool(poolId, sources) {
    const d = db.getDomainDb('core');
    // Start from an EMPTY journal: every test copies the whole fixture file, so a leftover pool would
    // contaminate the next test's row counts.
    for (const table of ['population_history_fanout', 'population_history_entries', 'population_history_sources', 'population_history_replicas', 'population_history_file_seed']) {
      d.prepare(`DELETE FROM ${table}`).run();
    }
    d.prepare('DELETE FROM population_history_fanout WHERE pool_id = ?').run(poolId);
    d.prepare('DELETE FROM population_history_entries WHERE pool_id = ?').run(poolId);
    d.prepare('DELETE FROM population_history_sources WHERE pool_id = ?').run(poolId);
    d.prepare('DELETE FROM population_history_replicas WHERE pool_id = ?').run(poolId);
    const entry = d.prepare(`INSERT INTO population_history_entries
      (pool_id, source_instance_id, source_seq, operation_id, entity_type, entry_sha256, entry_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const fanout = d.prepare(`INSERT INTO population_history_fanout
      (pool_id, fanout_seq, source_instance_id, source_seq, created_at) VALUES (?, ?, ?, ?, ?)`);
    let fanoutSeq = 0;
    d.transaction(() => {
      for (const [source, rows] of Object.entries(sources)) {
        rows.forEach((raw, index) => {
          const seq = index + 1;
          const stored = canonicalEntry(source, seq, raw);
          entry.run(poolId, source, seq, stored.operationId, stored.entityType, entrySha(stored), JSON.stringify(stored), 1000 + seq);
          fanoutSeq += 1;
          fanout.run(poolId, fanoutSeq, source, seq, 1000 + seq);
        });
        d.prepare(`INSERT INTO population_history_sources
          (pool_id, source_instance_id, last_seq, seed_phase, seed_cursor, seed_done, stored_bytes, updated_at)
          VALUES (?, ?, ?, 'done', '', 1, 0, ?)`).run(poolId, source, rows.length, 1);
      }
    })();
  }

  const session = (op, entityId, sha, index, count) => ({
    operationId: op, entityType: 'transcript_file', entityId,
    payload: { agentSessionId: entityId, sha256: sha, bytes: 1000, chunkIndex: index, chunkCount: count, chunk: { offset: 0, length: 300, b64: 'x'.repeat(400) } },
  });
  const chat = (op, entityId, title) => ({ operationId: op, entityType: 'ctm_session', entityId, payload: { title } });

  before(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-core-db-shrink-'));
  });
  after(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  test('dry run writes nothing and reports rows now/kept plus a kept-set hash per source', () => {
    seedPool('p-dry', { srcDry: [chat('o1', 'e1', 'old'), chat('o2', 'e2', 'keep'), chat('o3', 'e1', 'new')] });
    const dbPath = copyCoreDb('dry');
    const out = path.join(path.dirname(dbPath), 'out');
    const digest = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const before = digest(dbPath);

    const report = shrink.runShrink({ db: dbPath, role: 'primary', transcripts: 'drop', out, keepSessions: new Set() });

    assert.equal(report.ok, true);
    assert.equal(fs.existsSync(out), false, 'the dry run produces no output file');
    assert.equal(digest(dbPath), before, 'the dry run does not modify the source');
    assert.equal(report.totals.rowsNow, 3);
    assert.equal(report.totals.rowsKept, 2, 'the latest row per (entity_type, entityId)');
    const source = report.sources.find((s) => s.sourceInstanceId === 'srcDry');
    assert.match(source.keptSetHash, /^[0-9a-f]{64}$/);
    assert.ok(source.bytesNow > 0);
  });

  test('kept set: transcript drop / latest / keep-list', () => {
    const a = 'a'.repeat(64);
    const b = 'b'.repeat(64);
    const c = 'c'.repeat(64);
    seedPool('p-keep', { srcKeep: [
      chat('o1', 'e1', 'x'),
      session('t1', 'S1', a, 0, 2), session('t2', 'S1', a, 1, 2), session('t3', 'S1', b, 0, 1),
      session('t4', 'S2', c, 0, 1),
    ] });
    const dbPath = copyCoreDb('keep');
    const base = { db: dbPath, role: 'primary', out: path.join(path.dirname(dbPath), 'out') };

    assert.equal(shrink.runShrink({ ...base, transcripts: 'drop', keepSessions: new Set() }).totals.rowsKept, 1, 'drop keeps only non-transcript keys');
    assert.equal(shrink.runShrink({ ...base, transcripts: 'latest', keepSessions: new Set() }).totals.rowsKept, 3, 'latest keeps the newest sha per session + the key');
    assert.equal(shrink.runShrink({ ...base, transcripts: 'drop', keepSessions: new Set(['S2']) }).totals.rowsKept, 2, 'keep-list keeps only the listed session');
  });

  test('pre-flight refuses while a Memda pid is live', () => {
    const dbPath = copyCoreDb('live');
    fs.writeFileSync(path.join(path.dirname(dbPath), 'memda.pid'), `${process.pid}\n`);
    assert.throws(
      () => shrink.runShrink({ db: dbPath, role: 'primary', transcripts: 'drop', out: path.join(path.dirname(dbPath), 'out'), keepSessions: new Set() }),
      /live memda pid=\d+/,
    );
  });

  test('apply verifies integrity, renumbers densely, recomputes the sha and empties the rebaseline tables', () => {
    const b = 'b'.repeat(64);
    seedPool('p-apply', { srcA: [chat('o1', 'e1', 'old'), chat('o2', 'e2', 'keep'), chat('o3', 'e1', 'new'), session('t1', 'S1', b, 0, 1)] });
    const dbPath = copyCoreDb('apply');
    const out = path.join(path.dirname(dbPath), 'core.db.shrink');
    const report = shrink.runShrink({ db: dbPath, role: 'primary', transcripts: 'latest', out, keepSessions: new Set(), apply: true });

    assert.equal(report.ok, true);
    assert.equal(report.verify.integrityOk, true);
    assert.equal(report.verify.fkViolations, 0);
    assert.deepEqual(report.verify.problems, []);
    assert.ok(Object.values(report.verify.fts).every((v) => v === 'ok'), `fts: ${JSON.stringify(report.verify.fts)}`);
    assert.ok(Object.entries(report.verify.perTable).every(([, t]) => t.changed || t.match), 'every unchanged table is byte-identical');

    const o = new Database(out, { readonly: true });
    try {
      const seqs = o.prepare('SELECT source_seq FROM population_history_entries ORDER BY source_seq').all().map((r) => r.source_seq);
      assert.deepEqual(seqs, [1, 2, 3], 'dense from 1 after the shrink');
      const row = o.prepare('SELECT entry_json, entry_sha256 FROM population_history_entries WHERE source_seq = 3').get();
      const parsed = JSON.parse(row.entry_json);
      assert.equal(parsed.sourceSeq, 3, 'sourceSeq rewritten inside entry_json');
      assert.equal(parsed.seq, 3, 'seq rewritten inside entry_json');
      assert.equal(shrink.entrySha(parsed), row.entry_sha256, 'entry_sha256 recomputed from the canonical form');
      assert.equal(o.prepare("SELECT last_seq FROM population_history_sources WHERE source_instance_id = 'srcA'").get().last_seq, 3);
      assert.equal(o.prepare('SELECT COUNT(*) AS n FROM population_history_replicas').get().n, 0);
      assert.equal(o.prepare('SELECT COUNT(*) AS n FROM sync_outbox').get().n, 0);
      const fanout = o.prepare('SELECT fanout_seq FROM population_history_fanout ORDER BY fanout_seq').all().map((r) => r.fanout_seq);
      assert.deepEqual(fanout, [1, 2, 3], 'fanout rebuilt densely exactly as completeFanoutLog');
      assert.equal(o.pragma('page_size', { simple: true }), db.getDomainDb('core').pragma('page_size', { simple: true }));
      assert.equal(o.pragma('journal_mode', { simple: true }), 'wal');
    } finally { o.close(); }
  });

  test('verify catches a tampered row and refuses a mismatched own-hash', () => {
    seedPool('p-tamper', { srcA: [chat('o1', 'e1', 'x'), chat('o2', 'e2', 'y')] });
    const dbPath = copyCoreDb('tamper');
    const out = path.join(path.dirname(dbPath), 'core.db.shrink');
    shrink.runShrink({ db: dbPath, role: 'primary', transcripts: 'drop', out, keepSessions: new Set(), apply: true });

    const tampered = path.join(path.dirname(dbPath), 'tampered.db');
    fs.copyFileSync(out, tampered);
    const t = new Database(tampered);
    // Tamper an UNCHANGED table (the equality check runs per table, over row counts + row digests).
    t.prepare("INSERT INTO population_history_file_seed (pool_id, source_instance_id, session_id, state, error, attempts, updated_at) VALUES ('p-tamper', 'srcA', 'sess-x', 'pending', '', 0, 1)").run();
    t.close();
    const src = shrink.openSourceReadOnly(dbPath);
    try {
      const verdict = shrink.verifyOutput(src, tampered);
      assert.equal(verdict.ok, false);
      assert.ok(verdict.problems.some((p) => p.includes('population_history_file_seed')), verdict.problems.join('; '));
    } finally { src.close(); }

    assert.throws(
      () => shrink.runShrink({ db: dbPath, role: 'member', selfInstanceId: 'srcA', transcripts: 'drop', out: path.join(path.dirname(dbPath), 'o2'), keepSessions: new Set(), expectOwnHash: 'deadbeef' }),
      /did not renumber identically/,
    );
  });

  test('swap keeps the original (and its WAL) and rollback restores it', () => {
    seedPool('p-swap', { srcA: [chat('o1', 'e1', 'x')] });
    const dbPath = copyCoreDb('swap');
    const stale = `${dbPath}-wal`;
    fs.writeFileSync(stale, 'stale-wal-bytes'); // a non-empty WAL the swap must move aside, never feed forward
    const out = path.join(path.dirname(dbPath), 'core.db.shrink');
    const report = shrink.runShrink({ db: dbPath, role: 'primary', transcripts: 'drop', out, keepSessions: new Set(), apply: true, swap: true, ts: 'TS1' });

    assert.equal(report.ok, true);
    assert.equal(fs.existsSync(`${dbPath}.pre-shrink-TS1`), true, 'the original is kept, never deleted');
    assert.equal(fs.existsSync(`${dbPath}.pre-shrink-TS1-wal`), true, 'the WAL moved with the original');
    assert.equal(fs.existsSync(out), false, 'the output moved into place');
    assert.match(report.swap.rollbackCommand, /--rollback TS1/);

    const restored = shrink.rollbackShrink({ db: dbPath, rollback: 'TS1' });
    assert.equal(restored.ok, true);
    assert.equal(fs.existsSync(dbPath), true, 'core.db is back');
    assert.equal(fs.existsSync(restored.rolledBackTo), true, 'the shrunk file was moved aside, not deleted');
    assert.equal(fs.existsSync(`${dbPath}-wal`), true, 'the original WAL is restored');
  });

  // The KEY pool test: a primary and a member renumber identically, the member re-consumes the
  // primary's fanout from 0 with no refusal, and the two boxes end with identical live content.
  test('two-instance pool: primary and member shrink alike, then the member re-consumes from 0', async () => {
    const POOL = 'p-pool-shrink';
    const PRIMARY = 'ctm-shrink-primary';
    const MEMBER = 'ctm-shrink-member';
    const { createPopulationHistoryStore } = require('../lib/storage/population-history-store');
    const { assignmentDigest } = require('../lib/population-contract');

    // Pin the pool as a primary with the member as a coordinator; clone the fixture twice, once per box.
    const role = db.hubRoleStoreMutate('read', {}).role;
    db.hubRoleStoreMutate('commit', {
      requestId: `shrink-role-${(role ? role.revision : 0) + 1}`, actorPrincipalId: 'owner', preflightId: 'shrink-preflight',
      expectedRevision: role ? role.revision : 0, enabled: true, historyMode: 'existing', coordinatorIds: [],
    });
    const current = db.hubRoleStoreMutate('populationRead', {}).population;
    const assignment = { poolId: POOL, authorityId: 'shrink-authority', revision: 1, coordinatorIds: [PRIMARY, MEMBER] };
    db.hubRoleStoreMutate('populationSet', { assignment, expectedRevision: current ? current.revision : 0 });

    // The primary DB holds its own three entries AND the member's single replicated entry (both
    // sources are present on the primary, exactly as replication leaves them).
    seedPool(POOL, {
      [PRIMARY]: [chat('p1', 's1', 'a'), chat('p2', 's2', 'b'), chat('p3', 's3', 'c')],
      [MEMBER]: [chat('m1', 'own1', 'mine')],
    });
    const primaryPath = copyCoreDb('pool-primary');
    const memberPath = copyCoreDb('pool-member');

    const primaryShrunk = path.join(path.dirname(primaryPath), 'core.db.shrink');
    const primaryReport = shrink.runShrink({ db: primaryPath, role: 'primary', transcripts: 'drop', out: primaryShrunk, keepSessions: new Set(), apply: true });
    assert.equal(primaryReport.ok, true, JSON.stringify(primaryReport.verify && primaryReport.verify.problems));
    const memberHash = primaryReport.sources.find((s) => s.sourceInstanceId === MEMBER).keptSetHash;

    const memberShrunk = path.join(path.dirname(memberPath), 'core.db.shrink');
    const memberReport = shrink.runShrink({ db: memberPath, role: 'member', selfInstanceId: MEMBER, transcripts: 'drop', out: memberShrunk, keepSessions: new Set(), apply: true, expectOwnHash: memberHash });
    assert.equal(memberReport.ok, true, JSON.stringify(memberReport.verify && memberReport.verify.problems));
    assert.deepEqual(memberReport.sources.map((s) => s.sourceInstanceId), [MEMBER], 'the member keeps only its own source');

    // The member's shrunk file: its own row is dense 1..1 and every foreign source row is gone.
    const m = new Database(memberShrunk, { readonly: true });
    try {
      assert.deepEqual(m.prepare('SELECT source_instance_id AS s FROM population_history_entries').all().map((r) => r.s), [MEMBER]);
      assert.deepEqual(m.prepare('SELECT source_instance_id AS s FROM population_history_sources').all().map((r) => r.s), [MEMBER]);
      assert.equal(m.prepare('SELECT COUNT(*) AS n FROM population_history_replicas').get().n, 0, 'replica cursors cleared → re-consume from 0');
    } finally { m.close(); }

    // The primary's shrunk fanout must COVER its journal (equal counts and MIN(source_seq) == 1), which
    // is exactly what stops `completeFanoutLog` renumbering under a fresh consumer (store:432-452).
    const p = new Database(primaryShrunk, { readonly: true });
    const coverage = p.prepare(`
      SELECT src AS source, SUM(ent) AS entry_rows, SUM(fan) AS fanout_rows, MIN(fmin) AS fanout_min
      FROM (
        SELECT source_instance_id AS src, 1 AS ent, 0 AS fan, NULL AS fmin FROM population_history_entries WHERE pool_id = ?
        UNION ALL
        SELECT source_instance_id, 0, 1, source_seq FROM population_history_fanout WHERE pool_id = ?
      ) GROUP BY src
    `).all(POOL, POOL);
    assert.ok(coverage.every((r) => r.entry_rows === r.fanout_rows && r.fanout_min === 1), JSON.stringify(coverage));
    p.close();

    // The member re-consumes the primary's fanout from 0 through the REAL receiver: the page is built in
    // fanout order from the shrunk primary file, and `applyReplica` must accept it with no refusal.
    const memberHandle = new Database(memberShrunk);
    const store = createPopulationHistoryStore({
      getCoreDb: () => memberHandle,
      getDomainDb: () => memberHandle,
      getTableDb: () => memberHandle,
      selfInstanceId: MEMBER,
      applySyncEntries: (options) => ({ ok: true, applied: (options.entries || []).length }),
      projectStartupTask: (row) => row,
      sessionContentGeneration: () => 1,
      flushWal: () => {},
    });
    const page = (() => {
      const d = new Database(primaryShrunk, { readonly: true });
      try {
        return d.prepare(`
          SELECT f.fanout_seq AS fanoutSeq, f.source_instance_id AS sourceInstanceId, f.source_seq AS sourceSeq, e.entry_json AS entryJson
          FROM population_history_fanout f
          JOIN population_history_entries e
            ON e.pool_id = f.pool_id AND e.source_instance_id = f.source_instance_id AND e.source_seq = f.source_seq
          WHERE f.pool_id = ? ORDER BY f.fanout_seq
        `).all(POOL).map((r) => ({ fanoutSeq: r.fanoutSeq, sourceInstanceId: r.sourceInstanceId, sourceSeq: r.sourceSeq, entry: JSON.parse(r.entryJson) }));
      } finally { d.close(); }
    })();
    {
      const applied = store.mutate('applyReplica', { poolId: POOL, assignmentDigest: assignmentDigest(assignment), primaryInstanceId: PRIMARY, entries: page });
      assert.equal(applied.ok, true);
      const rows = memberHandle.prepare('SELECT source_instance_id AS s, source_seq AS seq FROM population_history_entries ORDER BY s, seq').all();
      assert.deepEqual(rows.filter((r) => r.s === PRIMARY).map((r) => r.seq), [1, 2, 3], 'the primary source is re-consumed dense from 1');
      const cursor = memberHandle.prepare('SELECT last_seq AS n FROM population_history_replicas WHERE pool_id = ? AND primary_instance_id = ?').get(POOL, PRIMARY);
      assert.equal(cursor.n, page.length, 'the replica cursor advanced over every re-baselined fanout row');
    }

    // ---- after BOTH shrinks, a NEW write on each side replicates through the SAME store functions ----
    // The re-baseline must not only let the member re-consume history; ordinary new writes have to keep
    // flowing. The member captures one more own row (the next seq after its re-baselined journal) and
    // uploads it to the primary; the primary captures its own new row and mints the pool-wide fanout;
    // the member then re-consumes both through the primary's real `fanoutPage` + `applyReplica`.
    const primaryHandle = new Database(primaryShrunk);
    const primaryStore = createPopulationHistoryStore({
      getCoreDb: () => primaryHandle,
      getDomainDb: () => primaryHandle,
      getTableDb: () => primaryHandle,
      selfInstanceId: PRIMARY,
      applySyncEntries: (options) => ({ ok: true, applied: (options.entries || []).length }),
      projectStartupTask: (row) => row,
      sessionContentGeneration: () => 1,
      flushWal: () => {},
    });
    try {
      const memberWrite = store.mutate('captureOwn', {
        entry: { ...chat('m2', 'own2', 'mine again'), sourceInstanceId: MEMBER, currentOwnerInstanceId: MEMBER },
      });
      assert.equal(memberWrite.captured, true);
      assert.equal(memberWrite.sourceSeq, 2, 'the member captures the next own seq after the re-baseline');
      assert.equal(memberWrite.fanoutSeq, null, 'a member mints no pool-wide fanout mapping');

      const own = store.mutate('ownPage', { poolId: POOL, afterSeq: 1 });
      assert.deepEqual(own.entries.map((e) => e.sourceSeq), [2]);
      const upload = primaryStore.mutate('applyUpload', {
        poolId: POOL, assignmentDigest: assignmentDigest(assignment), sourceInstanceId: MEMBER, entries: own.entries,
      });
      assert.equal(upload.ok, true, 'the primary accepts the member upload at seq N+1');
      assert.equal(upload.applied, 1);

      const primaryWrite = primaryStore.mutate('captureOwn', {
        entry: { ...chat('p4', 's4', 'd'), sourceInstanceId: PRIMARY, currentOwnerInstanceId: PRIMARY },
      });
      assert.equal(primaryWrite.sourceSeq, 4, 'the primary captures the next own seq after the re-baseline');
      assert.equal(primaryWrite.fanoutSeq, 6, 'the primary mints the pool-wide fanout after the accepted upload');

      const nextPage = primaryStore.mutate('fanoutPage', { poolId: POOL, afterSeq: 4 });
      assert.deepEqual(nextPage.entries.map((e) => e.fanoutSeq), [5, 6]);
      assert.deepEqual(nextPage.entries.map((e) => e.sourceInstanceId), [MEMBER, PRIMARY]);
      const applied2 = store.mutate('applyReplica', {
        poolId: POOL, assignmentDigest: assignmentDigest(assignment), primaryInstanceId: PRIMARY, entries: nextPage.entries,
      });
      assert.equal(applied2.ok, true);

      const rows2 = memberHandle.prepare('SELECT source_instance_id AS s, source_seq AS seq FROM population_history_entries ORDER BY s, seq').all();
      assert.deepEqual(rows2.filter((r) => r.s === PRIMARY).map((r) => r.seq), [1, 2, 3, 4], 'the primary\'s new row reached the member through applyReplica');
      assert.deepEqual(rows2.filter((r) => r.s === MEMBER).map((r) => r.seq), [1, 2], 'the member\'s own new row is journaled once, never duplicated by its own echo');
      assert.equal(
        memberHandle.prepare('SELECT last_seq AS n FROM population_history_replicas WHERE pool_id = ? AND primary_instance_id = ?').get(POOL, PRIMARY).n,
        6, 'the replica cursor advanced over the post-shrink writes',
      );
    } finally {
      primaryHandle.close();
      memberHandle.close();
    }
  });

  // The three member/primary shapes, exercised as representative fixtures:
  //   upload-only member — its own source plus a block of rows of a stale identity (`ctm-stale-id-0000`) that also has a
  //            sources row, and NO replicas row.
  //   standby member — only its own source, plus a replicas row (primary `ctm-hub-0000`, last_seq 50000)
  //            and a population_history_fanout table far larger than its journal.
  //   primary  — the PRIMARY: a stale replicas row still naming standby member as primary at 40000, and sources
  //            rows for its peers with seed_done=0 / seed_phase='folders'.
  // A member shrink must keep only its OWN renumbered rows, drop the foreign rows AND their sources
  // rows, empty the replicas table, and leave a fanout rebuilt from its own kept rows — which is what
  // the store's own builder (`completeFanoutLog`) produces and what `applyReplica` expects to see
  // drained from 0. The primary shrink keeps every source and still empties the replicas table.
  // The fixture seeds a fanout row per journal row (in insertion order, foreign sources last), so a
  // shrunk member must end with exactly its own kept rows, renumbered — never a copy of that log.
  test('member/primary role: the three live box shapes re-baseline to a self-consistent journal', () => {
    const coverageSql = `
      SELECT src AS source, SUM(ent) AS entry_rows, SUM(fan) AS fanout_rows, MIN(fmin) AS fanout_min
      FROM (
        SELECT source_instance_id AS src, 1 AS ent, 0 AS fan, NULL AS fmin FROM population_history_entries WHERE pool_id = ?
        UNION ALL
        SELECT source_instance_id, 0, 1, source_seq FROM population_history_fanout WHERE pool_id = ?
      ) GROUP BY src ORDER BY src
    `;
    const staleIdentity = 'ctm-stale-id-0000';
    const standbyId = 'ctm-standby-0000';
    const primary = 'ctm-hub-0000';
    const uploaderId = 'ctm-uploader-0000';

    const cases = [
      {
        label: 'upload-only member',
        pool: 'p-shape-up',
        self: uploaderId,
        role: 'member',
        own: [chat('j1', 'e1', 'a'), chat('j2', 'e2', 'b'), chat('j3', 'e1', 'c')],
        foreign: { [staleIdentity]: [chat('f1', 'x1', 'old'), chat('f2', 'x2', 'older')] },
        replicas: [],
        staleFanout: 0,
        // newest row per (entity_type, entityId): e2 once and e1 once
        expected: [{ source: uploaderId, rows: 2 }],
      },
      {
        label: 'standby member',
        pool: 'p-shape-sb',
        self: standbyId,
        role: 'member',
        own: [chat('d1', 'e1', 'a'), chat('d2', 'e2', 'b')],
        foreign: {},
        replicas: [{ primary: primary, lastSeq: 50000 }],
        staleFanout: 7,
        expected: [{ source: standbyId, rows: 2 }],
      },
      {
        label: 'hub (primary)',
        pool: 'p-shape-primary',
        self: primary,
        role: 'primary',
        own: [chat('s1', 'e1', 'a')],
        foreign: { [uploaderId]: [chat('l1', 'e1', 'up')], [standbyId]: [chat('d1', 'e1', 'sb')] },
        replicas: [{ primary: standbyId, lastSeq: 40000 }],
        staleFanout: 0,
        // the primary keeps every source, each re-baselined to its own dense 1..N
        // (ordered by source id -- the output queries sort by `source_instance_id`)
        expected: [{ source: primary, rows: 1 }, { source: standbyId, rows: 1 }, { source: uploaderId, rows: 1 }],
      },
    ];

    for (const shape of cases) {
      const sources = { [shape.self]: shape.own, ...shape.foreign };
      seedPool(shape.pool, sources);
      const d = db.getDomainDb('core');
      // The stale identities carry a sources row with seed_done=0 / seed_phase='folders' (primary's record
      // of its peers) — the member drop must take that row with the entries.
      for (const source of Object.keys(shape.foreign)) {
        d.prepare(`UPDATE population_history_sources SET seed_done = 0, seed_phase = 'folders' WHERE pool_id = ? AND source_instance_id = ?`)
          .run(shape.pool, source);
      }
      for (const replica of shape.replicas) {
        d.prepare(`INSERT INTO population_history_replicas (pool_id, primary_instance_id, last_seq, updated_at) VALUES (?, ?, ?, ?)`)
          .run(shape.pool, replica.primary, replica.lastSeq, 1);
      }
      // A stale fanout table: a member can carry one for a pool it no longer serves, and it is
      // FK-INCONSISTENT (`population_history_fanout` -> entries is a real FK,
      // lib/migrations/population-history.js:101). standby member's table holds many more mappings than
      // its journal — now its own source only — so the mappings for the sources it dropped dangle.
      // Build that state here with enforcement off on THIS connection, so the shrink has to repair it.
      if (shape.staleFanout > 0) {
        d.pragma('foreign_keys = OFF');
        const insertStale = d.prepare(`INSERT INTO population_history_fanout (pool_id, fanout_seq, source_instance_id, source_seq, created_at) VALUES (?, ?, ?, ?, ?)`);
        d.transaction(() => {
          for (let i = 0; i < shape.staleFanout; i += 1) insertStale.run(shape.pool, 1000 + i, staleIdentity, 1 + i, 1);
        })();
        d.pragma('foreign_keys = ON');
      }
      const inputFanout = d.prepare('SELECT COUNT(*) AS n FROM population_history_fanout WHERE pool_id = ?').get(shape.pool).n;

      const dbPath = copyCoreDb(`shape-${shape.label.replace(/\W+/g, '-')}`);
      const out = path.join(path.dirname(dbPath), 'core.db.shrink');
      const report = shrink.runShrink({
        db: dbPath, role: shape.role, selfInstanceId: shape.self, transcripts: 'drop',
        out, keepSessions: new Set(), apply: true,
      });
      assert.equal(report.ok, true, `${shape.label}: ${JSON.stringify(report.verify && report.verify.problems)}`);
      assert.equal(report.verify.fkViolations, 0, `${shape.label}: no dangling fanout FK`);

      const o = new Database(out, { readonly: true });
      try {
        const kept = o.prepare('SELECT DISTINCT source_instance_id AS s FROM population_history_entries ORDER BY s').all().map((r) => r.s);
        assert.deepEqual(kept, shape.expected.map((e) => e.source), `${shape.label}: exactly the expected sources survive`);
        // Each surviving source is dense from 1 (the member keeps only its own; the primary keeps all).
        const density = o.prepare(`
          SELECT source_instance_id AS s, COUNT(*) AS n, MIN(source_seq) AS lo, MAX(source_seq) AS hi
          FROM population_history_entries GROUP BY source_instance_id ORDER BY s
        `).all();
        assert.deepEqual(density.map((r) => ({ source: r.s, rows: r.n })), shape.expected, `${shape.label}: kept rows per source`);
        for (const row of density) assert.deepEqual([row.lo, row.hi], [1, row.n], `${shape.label}: ${row.s} is dense from 1`);
        const sourceRows = o.prepare('SELECT source_instance_id AS s, last_seq AS n FROM population_history_sources ORDER BY s').all();
        assert.deepEqual(sourceRows.map((r) => ({ source: r.s, rows: r.n })), shape.expected, `${shape.label}: foreign sources rows dropped, last_seq re-baselined`);
        assert.equal(o.prepare('SELECT COUNT(*) AS n FROM population_history_replicas').get().n, 0, `${shape.label}: replicas emptied`);
        // The fanout holds exactly the kept rows, pool-wide dense from 1 — the state
        // `fanoutCoversJournal` reports as covered and `fanoutPage`/`applyReplica` serve from 0.
        const total = shape.expected.reduce((n, e) => n + e.rows, 0);
        const coverage = o.prepare(coverageSql).all(shape.pool, shape.pool);
        assert.deepEqual(coverage.map((r) => ({ source: r.source, entry_rows: r.entry_rows, fanout_rows: r.fanout_rows, fanout_min: r.fanout_min })),
          shape.expected.map((e) => ({ source: e.source, entry_rows: e.rows, fanout_rows: e.rows, fanout_min: 1 })),
          `${shape.label}: fanout covers the kept journal`);
        const fan = o.prepare('SELECT fanout_seq AS f FROM population_history_fanout ORDER BY fanout_seq').all().map((r) => r.f);
        assert.deepEqual(fan, Array.from({ length: total }, (_, i) => i + 1), `${shape.label}: fanout dense from 1`);
        // The input log was NOT copied through: every mapping it held beyond the kept journal (the
        // dropped foreign sources, the stale dangling rows) is gone, and the output holds exactly
        // one dense mapping per kept row.
        if (shape.role === 'member') {
          assert.ok(inputFanout > total, `${shape.label}: fixture carried stale mappings (${inputFanout}) beyond the ${total} kept rows`);
        }
        // No stale mapping survives: every fanout row names a surviving (source, source_seq).
        const orphan = o.prepare(`
          SELECT COUNT(*) AS n FROM population_history_fanout f
          LEFT JOIN population_history_entries e
            ON e.pool_id = f.pool_id AND e.source_instance_id = f.source_instance_id AND e.source_seq = f.source_seq
          WHERE f.pool_id = ? AND e.source_seq IS NULL
        `).get(shape.pool).n;
        assert.equal(orphan, 0, `${shape.label}: no fanout row points at a dropped entry`);
      } finally { o.close(); }
    }
  });

  test('member with no --instance-id resolves it from instance_identity; a wrong id is refused, not emptied', async () => {
    // A member run without --instance-id kept NO source and verified an empty journal. The id now
    // comes from instance_identity for the plan, the kept set and the rebuild.
    const self = 'ctm-c-member-3456';
    seedPool('p-self', { [self]: [chat('m1', 'e1', 'a'), chat('m2', 'e2', 'b')], 'ctm-y-other-3456': [chat('o1', 'e1', 'x')] });
    const dbPath = copyCoreDb('member-self');
    const setIdentity = (id) => {
      const w = new Database(dbPath);
      try { w.prepare('DELETE FROM instance_identity').run(); w.prepare('INSERT INTO instance_identity (instance_id) VALUES (?)').run(id); } finally { w.close(); }
    };
    setIdentity(self);
    const out = path.join(path.dirname(dbPath), 'core.db.shrink');
    const report = shrink.runShrink({ db: dbPath, role: 'member', transcripts: 'drop', out, keepSessions: new Set(), apply: true });
    assert.equal(report.ok, true);
    assert.equal(report.selfInstanceId, self);
    assert.deepEqual(report.sources.map((s) => [s.sourceInstanceId, s.rowsKept]), [[self, 2]]);
    const o = new Database(out, { readonly: true });
    try {
      assert.equal(o.prepare('SELECT COUNT(*) AS n FROM population_history_entries WHERE source_instance_id = ?').get(self).n, 2);
      assert.equal(o.prepare('SELECT last_seq AS n FROM population_history_sources WHERE source_instance_id = ?').get(self).n, 2);
    } finally { o.close(); }

    const planOut = path.join(path.dirname(dbPath), 'plan.jsonl');
    const planned = await shrink.runPlan({ db: dbPath, role: 'member', transcripts: 'drop', planOut, keepSessions: new Set() });
    assert.deepEqual(planned.sources.map((s) => [s.sourceInstanceId, s.rowsKept]), [[self, 2]]);

    // A wrong id (explicit or from instance_identity) is refused rather than emptied, dry run included.
    assert.throws(
      () => shrink.runShrink({ db: dbPath, role: 'member', selfInstanceId: 'ctm-x-wrong-3456', transcripts: 'drop', out: `${out}2`, keepSessions: new Set() }),
      /refusing: member 'ctm-x-wrong-3456' keeps no own journal rows/,
    );
    setIdentity('ctm-x-wrong-3456');
    await assert.rejects(
      shrink.runPlan({ db: dbPath, role: 'member', transcripts: 'drop', planOut: `${planOut}2`, keepSessions: new Set() }),
      /keeps no own journal rows/,
    );
  });

  test('--own-through-seq: a member that wrote rows after the frozen head matches on its prefix and carries the tail', () => {
    const POOL = 'p-pool-tail';
    const PRIMARY = 'ctm-tail-primary';
    const MEMBER = 'ctm-tail-member';
    const frozen = [chat('m1', 'own1', 'v1'), chat('m2', 'own2', 'v1'), chat('m3', 'own1', 'v2')];
    const tail = [chat('m4', 'own2', 'v2'), chat('m5', 'own3', 'v1')];
    // The primary holds the member's rows through the frozen head (3); the member holds two more.
    seedPool(POOL, { [PRIMARY]: [chat('p1', 's1', 'a')], [MEMBER]: frozen });
    const primaryPath = copyCoreDb('tail-primary');
    seedPool(POOL, { [PRIMARY]: [chat('p1', 's1', 'a')], [MEMBER]: frozen.concat(tail) });
    const memberPath = copyCoreDb('tail-member');

    const primaryReport = shrink.runShrink({ db: primaryPath, role: 'primary', transcripts: 'drop', out: path.join(path.dirname(primaryPath), 'o'), keepSessions: new Set(), apply: true });
    assert.equal(primaryReport.ok, true);
    const expected = primaryReport.sources.find((s) => s.sourceInstanceId === MEMBER);
    assert.equal(expected.rowsKept, 2, 'own1 v2 and own2 v1 survive on the primary');

    const base = { db: memberPath, role: 'member', selfInstanceId: MEMBER, transcripts: 'drop', keepSessions: new Set(), apply: true, expectOwnHash: expected.keptSetHash };
    assert.throws(() => shrink.runShrink({ ...base, out: path.join(path.dirname(memberPath), 'plain') }), /did not renumber identically/,
      'without the option the tail makes the whole-journal hash differ');
    assert.throws(() => shrink.runShrink({ ...base, ownThroughSeq: 9, out: path.join(path.dirname(memberPath), 'high') }), /above this box's own head 5/);
    assert.throws(() => shrink.runShrink({ db: primaryPath, role: 'primary', transcripts: 'drop', ownThroughSeq: 3, out: path.join(path.dirname(primaryPath), 'p2'), keepSessions: new Set() }), /member-only/);

    const out = path.join(path.dirname(memberPath), 'carried');
    const report = shrink.runShrink({ ...base, ownThroughSeq: 3, out });
    assert.equal(report.ok, true, JSON.stringify(report.verify && report.verify.problems));
    const own = report.sources.find((s) => s.sourceInstanceId === MEMBER);
    assert.equal(own.keptSetHash, expected.keptSetHash, 'the compared hash is the prefix the primary kept');
    assert.equal(own.carriedTailRows, 2);
    assert.equal(own.rowsKept, 4);

    const m = new Database(out, { readonly: true });
    const p = new Database(path.join(path.dirname(primaryPath), 'o'), { readonly: true });
    try {
      const rows = m.prepare('SELECT source_seq AS seq, operation_id AS op, entry_sha256 AS sha FROM population_history_entries WHERE source_instance_id = ? ORDER BY source_seq').all(MEMBER);
      assert.deepEqual(rows.map((r) => [r.seq, r.op]), [[1, 'm2'], [2, 'm3'], [3, 'm4'], [4, 'm5']], 'prefix 1..2 then every tail row, in order');
      const primaryRows = p.prepare('SELECT source_seq AS seq, entry_sha256 AS sha FROM population_history_entries WHERE source_instance_id = ? ORDER BY source_seq').all(MEMBER);
      assert.deepEqual(rows.slice(0, 2).map((r) => [r.seq, r.sha]), primaryRows.map((r) => [r.seq, r.sha]), 'the prefix is byte-identical to the primary');
      assert.equal(m.prepare('SELECT last_seq AS n FROM population_history_sources WHERE source_instance_id = ?').get(MEMBER).n, 4);
      for (const r of rows) {
        const j = JSON.parse(m.prepare('SELECT entry_json FROM population_history_entries WHERE source_instance_id = ? AND source_seq = ?').get(MEMBER, r.seq).entry_json);
        assert.equal(entrySha(canonicalEntry(MEMBER, r.seq, j)), r.sha, 'each carried row is re-hashed at its new seq');
      }
    } finally { m.close(); p.close(); }
  });

  test('--db is mandatory for the destructive modes and the source check is opt-in', () => {
    const cli = path.join(projectBinDir(path.resolve(__dirname, '..')), 'core-db-shrink.js');
    const run = (args) => {
      const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
      return { code: result.status, out: `${result.stdout}${result.stderr}` };
    };
    // No --db + a destructive flag: refused before anything is opened.
    const refused = run(['--apply', '--out', path.join(workDir, 'x')]);
    assert.notEqual(refused.code, 0);
    assert.match(refused.out, /--db PATH is required with --apply\/--swap\/--rollback/);
    assert.match(run(['--rollback', 'TS1']).out, /--db PATH is required/);

    // A dry run with --db skips the source quick_check by default and prints 'source check: skipped'.
    seedPool('p-cli', { srcCli: [chat('c1', 'e1', 'x')] });
    const dbPath = copyCoreDb('cli');
    const dry = run(['--db', dbPath, '--out', path.join(path.dirname(dbPath), 'out')]);
    assert.equal(dry.code, 0, dry.out);
    assert.match(dry.out, /source check: skipped/);
    assert.equal(fs.existsSync(path.join(path.dirname(dbPath), 'out')), false);
  });

  // ===================================================================================================
  // The PLAN FILE (--plan-out / --plan, so the transcript scan stays off the downtime path) and
  // the COVERAGE-MANIFEST guard on `--transcripts drop`. See lib/core-db-shrink.js's header comment.
  // ===================================================================================================
  describe('core-db-shrink — plan file (--plan-out/--plan) and the coverage-manifest guard', () => {
    const cli = path.join(projectBinDir(path.resolve(__dirname, '..')), 'core-db-shrink.js');
    const runCli = (args, extraEnv) => {
      const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, ...extraEnv } });
      return { code: result.status, out: `${result.stdout}${result.stderr}` };
    };

    /** The kept journal of an output file: (source, dense seq, stored sha), ordered. */
    const readJournal = (file) => {
      const o = new Database(file, { readonly: true });
      try {
        return o.prepare(`
          SELECT source_instance_id AS source, source_seq AS seq, entry_sha256 AS sha
          FROM population_history_entries ORDER BY source, seq
        `).all();
      } finally { o.close(); }
    };

    const A = 'a'.repeat(64);
    const B = 'b'.repeat(64);
    const C = 'c'.repeat(64);

    test('plan-then-apply equals apply-without-plan (identical kept rows and digests)', async () => {
      seedPool('p-plan-eq', { srcPlanEq: [
        chat('o1', 'e1', 'x'), chat('o2', 'e2', 'y'), chat('o3', 'e1', 'z'),
        session('t1', 'S1', A, 0, 2), session('t2', 'S1', A, 1, 2), session('t3', 'S2', B, 0, 1),
      ] });
      const dbPath = copyCoreDb('plan-eq');
      const planFile = path.join(path.dirname(dbPath), 'plan.jsonl');

      const planReport = await shrink.runPlan({ db: dbPath, planOut: planFile, role: 'primary', transcripts: 'drop', keepSessions: new Set() });
      assert.equal(planReport.ok, true);
      assert.equal(planReport.mode, 'plan');
      assert.equal(planReport.plan.count, 6, 'one fact per journal row');
      assert.equal(fs.existsSync(planFile), true);
      assert.equal(planReport.timings.write >= 0, true);

      const outA = path.join(path.dirname(dbPath), 'with-plan.db');
      const outB = path.join(path.dirname(dbPath), 'without-plan.db');
      const withPlan = shrink.runShrink({ db: dbPath, role: 'primary', transcripts: 'drop', keepSessions: new Set(), out: outA, apply: true, planFile });
      const without = shrink.runShrink({ db: dbPath, role: 'primary', transcripts: 'drop', keepSessions: new Set(), out: outB, apply: true });
      assert.equal(withPlan.ok, true, JSON.stringify(withPlan.verify && withPlan.verify.problems));
      assert.equal(without.ok, true, JSON.stringify(without.verify && without.verify.problems));
      assert.deepEqual(withPlan.sources, without.sources, 'the plan-backed kept set and its hash equal the plain scan');
      assert.deepEqual(readJournal(outA), readJournal(outB), 'the two outputs hold the same kept rows, renumbered identically');
      assert.ok(withPlan.savedPlan.verify.spotChecked > 0, 'the plan was spot-checked against the source before use');
    });

    test('rows appended after the plan was written are included', async () => {
      seedPool('p-plan-tail', { srcTail: [chat('o1', 'e1', 'x')] });
      const dbPath = copyCoreDb('plan-tail');
      const planFile = path.join(path.dirname(dbPath), 'plan.jsonl');
      await shrink.runPlan({ db: dbPath, planOut: planFile, role: 'primary', transcripts: 'drop' });

      // Append one row AFTER the plan (a real next seq in canonical form), as the live journal would.
      const d = new Database(dbPath);
      try {
        const stored = canonicalEntry('srcTail', 2, chat('o2', 'e9', 'appended'));
        d.prepare(`INSERT INTO population_history_entries
          (pool_id, source_instance_id, source_seq, operation_id, entity_type, entry_sha256, entry_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run('p-plan-tail', 'srcTail', 2, stored.operationId, stored.entityType, entrySha(stored), JSON.stringify(stored), 2000);
        d.prepare('INSERT INTO population_history_fanout (pool_id, fanout_seq, source_instance_id, source_seq, created_at) VALUES (?, ?, ?, ?, ?)')
          .run('p-plan-tail', 2, 'srcTail', 2, 2000);
      } finally { d.close(); }

      const out = path.join(path.dirname(dbPath), 'tail.db');
      const report = shrink.runShrink({ db: dbPath, role: 'primary', transcripts: 'drop', out, apply: true, planFile });
      assert.equal(report.ok, true, JSON.stringify(report.verify && report.verify.problems));
      assert.equal(report.savedPlan.tailRows, 1, 'exactly the appended row was scanned past the plan');
      assert.equal(report.totals.rowsKept, 2, 'the appended key joined the kept set');
      assert.deepEqual(readJournal(out).map((r) => r.seq), [1, 2]);
    });

    test('a tampered plan file is refused (before the source is read)', async () => {
      seedPool('p-plan-tamper', { srcTamper: [chat('o1', 'e1', 'x'), chat('o2', 'e2', 'y')] });
      const dbPath = copyCoreDb('plan-tamper');
      const planFile = path.join(path.dirname(dbPath), 'plan.jsonl');
      await shrink.runPlan({ db: dbPath, planOut: planFile, role: 'primary', transcripts: 'drop' });

      const lines = fs.readFileSync(planFile, 'utf8').split('\n');
      const fact = JSON.parse(lines[1]);
      fact.entrySha256 = 'f'.repeat(64);
      lines[1] = JSON.stringify(fact);
      fs.writeFileSync(planFile, lines.join('\n'));

      assert.throws(
        () => shrink.runShrink({ db: dbPath, role: 'primary', transcripts: 'drop', out: path.join(path.dirname(dbPath), 't.db'), apply: true, planFile }),
        /plan file digest mismatch/,
      );
    });

    test('a plan whose source row changed is refused (spot-check by entry_sha256)', async () => {
      seedPool('p-plan-stale', { srcStale: [chat('o1', 'e1', 'x'), chat('o2', 'e2', 'y')] });
      const dbPath = copyCoreDb('plan-stale');
      const planFile = path.join(path.dirname(dbPath), 'plan.jsonl');
      await shrink.runPlan({ db: dbPath, planOut: planFile, role: 'primary', transcripts: 'drop' });

      const d = new Database(dbPath);
      try { d.prepare('UPDATE population_history_entries SET entry_sha256 = ? WHERE rowid = (SELECT min(rowid) FROM population_history_entries)').run('e'.repeat(64)); }
      finally { d.close(); }

      assert.throws(
        () => shrink.runShrink({ db: dbPath, role: 'primary', transcripts: 'drop', out: path.join(path.dirname(dbPath), 's.db'), apply: true, planFile }),
        /plan does not match .*\(stale or tampered\): sampled rowid \d+ entry_sha256 changed/,
      );
    });

    test('the manifest guard keeps a session whose sha changed after the manifest and a session missing from it', () => {
      seedPool('p-manifest', { srcMan: [
        chat('o1', 'e1', 'x'),
        session('t1', 'S1', A, 0, 2), session('t2', 'S1', A, 1, 2), // newest sha == the manifest record -> dropped
        session('t3', 'S2', B, 0, 1),                              // manifest sha differs from the newest -> kept inline
        session('t4', 'S3', C, 0, 1),                              // absent from the manifest -> kept inline
      ] });
      const dbPath = copyCoreDb('manifest');
      const manifestFile = path.join(path.dirname(dbPath), 'coverage-manifest.json');
      fs.writeFileSync(manifestFile, JSON.stringify({ records: [
        { source: 'srcMan', sessionId: 'S1', sha256: A },
        { source: 'srcMan', sessionId: 'S2', sha256: 'd'.repeat(64) },
        { source: 'other-source', sessionId: 'S9', sha256: A },
      ] }));

      const out = path.join(path.dirname(dbPath), 'man.db');
      const report = shrink.runShrink({ db: dbPath, role: 'primary', transcripts: 'drop', keepSessions: new Set(), coverageManifestFile: manifestFile, out, apply: true });
      assert.equal(report.ok, true, JSON.stringify(report.verify && report.verify.problems));

      const guard = report.manifestGuard;
      assert.equal(guard.reasons.shaChanged.sessions, 1, 'S2 kept: its newest sha no longer matches the manifest');
      assert.ok(guard.reasons.shaChanged.bytes > 0);
      assert.equal(guard.reasons.notInManifest.sessions, 1, 'S3 kept: it has no manifest record');
      assert.equal(guard.dropped.sessions, 1, 'S1 dropped: the manifest proves its content exists elsewhere');
      assert.equal(guard.reasons.keepList.sessions, 0);

      // Kept: the non-transcript key + S2's chunk + S3's chunk, dense 1..3; S1's two chunks are gone.
      assert.deepEqual(readJournal(out).map((r) => r.seq), [1, 2, 3]);
    });

    test('--transcripts drop on the production core.db is refused without a manifest (lib and CLI)', () => {
      seedPool('p-prod', { srcProd: [chat('o1', 'e1', 'x'), session('t1', 'S1', A, 0, 1)] });
      const dbPath = copyCoreDb('prod');
      const base = { db: dbPath, role: 'primary', transcripts: 'drop', keepSessions: new Set(), out: path.join(path.dirname(dbPath), 'prod-out') };

      const REFUSAL = /refusing --transcripts drop on the production core\.db without --coverage-manifest/;
      assert.throws(() => shrink.runShrink({ ...base, production: true }), REFUSAL);
      assert.equal(shrink.runShrink({ ...base, production: true, noCoverageGuard: true }).ok, true, '--no-coverage-guard overrides');

      // The CLI recognises the REAL data dir: CTM_DATA_DIR makes <dir>/core.db the production path.
      // CTM_TEST_CHILD_DATA_DIR is required as well: the grandchild re-runs tests/env-guard.js through
      // the inherited NODE_OPTIONS, and that guard STRIPS an inherited CTM_DATA_DIR and mints its own
      // private dir (so a child can never default to the live primary) unless the test opts in with
      // CTM_TEST_CHILD_DATA_DIR, which it honours verbatim (tests/env-guard.js:55-64). Without it the
      // CLI's getDataDir() is not our temp dir, production detection is false, and the shrink succeeds.
      const dataDir = fs.mkdtempSync(path.join(workDir, 'prod-data-'));
      fs.copyFileSync(dbPath, path.join(dataDir, 'core.db'));
      const refused = runCli(['--db', path.join(dataDir, 'core.db'), '--transcripts', 'drop'],
        { CTM_DATA_DIR: dataDir, CTM_TEST_CHILD_DATA_DIR: dataDir });
      assert.notEqual(refused.code, 0, `CLI should refuse on the production path; out=${refused.out}`);
      assert.match(refused.out, REFUSAL);
    });

    test('--plan-out --jobs shards the transcript scan; --plan needs --apply; the modes are exclusive', () => {
      seedPool('p-jobs', { srcJobs: [chat('o1', 'e1', 'x'), session('t1', 'S1', A, 0, 1)] });
      const dbPath = copyCoreDb('jobs');
      const planFile = path.join(path.dirname(dbPath), 'jobs-plan.jsonl');

      const ok = runCli(['--db', dbPath, '--plan-out', planFile, '--jobs', '2', '--json']);
      assert.equal(ok.code, 0, ok.out);
      const parsed = JSON.parse(ok.out);
      assert.equal(parsed.mode, 'plan');
      assert.equal(parsed.plan.shards, 2, 'two rowid-range children scanned the journal');
      assert.equal(parsed.plan.count, 2);
      assert.ok(fs.existsSync(planFile));

      // A plan produced by the sharded pass applies to the same kept set as a plain apply.
      const outPlan = path.join(path.dirname(dbPath), 'jobs-plan.db');
      const outPlain = path.join(path.dirname(dbPath), 'jobs-plain.db');
      const withPlan = shrink.runShrink({ db: dbPath, role: 'primary', transcripts: 'drop', keepSessions: new Set(), out: outPlan, apply: true, planFile });
      const plain = shrink.runShrink({ db: dbPath, role: 'primary', transcripts: 'drop', keepSessions: new Set(), out: outPlain, apply: true });
      assert.deepEqual(withPlan.sources, plain.sources);
      assert.deepEqual(readJournal(outPlan), readJournal(outPlain));

      assert.match(runCli(['--db', dbPath, '--plan', planFile]).out, /--plan requires --apply/);
      assert.match(runCli(['--db', dbPath, '--plan-out', planFile, '--plan', planFile, '--apply']).out, /mutually exclusive/);
      assert.match(runCli(['--db', dbPath, '--plan-out', planFile, '--jobs', '0']).out, /--jobs must be a positive integer/);

      // The shard child fails loudly when it cannot write its facts (the parent turns that into exit 1).
      const bad = runCli(['--plan-shard', '--db', dbPath, '--rowid-lo', '0', '--rowid-hi', '1', '--shard-out', path.join(workDir, 'no-such-dir', 'shard.jsonl')]);
      assert.notEqual(bad.code, 0);
      assert.match(bad.out, /ENOENT|no such file/);
    });

    test('a shard failure aborts the plan pass and writes no plan file', async () => {
      seedPool('p-shard-fail', { srcF: [chat('o1', 'e1', 'x'), chat('o2', 'e2', 'y')] });
      const dbPath = copyCoreDb('shard-fail');
      const planFile = path.join(path.dirname(dbPath), 'plan.jsonl');
      await assert.rejects(
        shrink.runPlan({ db: dbPath, planOut: planFile, role: 'primary', jobs: 2, runShards: async () => { throw new Error('shard exploded'); } }),
        /shard exploded/,
      );
      assert.equal(fs.existsSync(planFile), false, 'a shard failure leaves no plan file behind');
    });
  });
});
