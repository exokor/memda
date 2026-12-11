'use strict';

// The coordinator RECEIVER, integration tier.
//
// Everything here runs the REAL receiver core (`lib/box-replica-receiver.js`) over a REAL, freshly
// migrated CTM database set (`tests/helpers/temp-db.js` → `withClonedDb`), driven by the REAL box-side
// pass (`lib/box-replica-source.js#runReplicaPass`) through an IN-PROCESS transport (a plain object
// wrapping the four replica calls — no HTTP, no port, no worker thread). The transport is the same shape
// `lib/box-replica-transport.js` speaks on the wire, so a pass that works here works there.
//
// Why the box half is exercised too: the coordinator's replica must equal the box's source —
// only a real pass with a real page reader proves the two halves agree on the page-hash rule, the
// group-hash exchange, and the manifest hash. The refusal criteria drive the
// receiver core directly, so a refusal is pinned without depending on the box retrying.
//
// The acceptance criteria and their tests:
//   → 'the coordinator replica mirrors core.db and task-manager.db, and a delta pass sends fewer pages'
//   → 'a begin whose db_uuid differs from the slot is refused db_uuid_mismatch and the replica is untouched'
//   → 'a generation change keeps <db>.gen<N> until the new replica verifies, then removes it'
//   → 'a failed re-seed leaves the old generation current'
//   → 'a committed replica passes PRAGMA quick_check, and a corrupted staging page is refused quick_check_failed'
//   interrupt → 'an interrupted pass leaves the current replica byte-identical and deletes its staging file'
//   ledger → 'box_db_replica_state gets one row per (box_uuid, db_name) with integer-ms times'
//
// Temp dirs only: the cloned set under a helper-owned scratch dir, the coordinator's slot tree under a
// second `os.tmpdir()` dir. No port is opened; no network; no live home is touched.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');
const { scanPages } = require('@memda/shared/page-map');

const { withClonedDb } = require('../tests/helpers/temp-db');
const dbModule = require('../db'); // the aggregated CTM db module: getDomainDb('core') / closeDb()
const { createReplicaReceiver, SLOT_DIR } = require('../lib/box-replica-receiver');
const { createReplicaReceiverClient, DEFAULT_CALL_TIMEOUT_MS, DEFAULT_COMMIT_TIMEOUT_MS } = require('../lib/box-replica-receiver-client');
const { runReplicaPass } = require('../lib/box-replica-source');

const PROBE_TABLE = 'replica_probe_rows';
const PROBE_ROWS = 2400;

function tmpDir(prefix = 'box-replica-rec-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function slotRoot(coordDir, boxUuid) {
  return path.join(coordDir, SLOT_DIR, boxUuid);
}

/**
 * Read a replica read-only and return { master, counts } for the equality check; leaves no sidecars.
 *
 * `counts[t]` is the table's `count(*)`, or the string `error:<code>` when the count itself fails. A
 * fresh CTM set carries a retired FTS remnant (`_retired_split__prompts_fts`) whose virtual-table module
 * points at a table the split removed, so `count(*)` throws SQLITE_ERROR on BOTH the source and its
 * byte-for-byte replica — recording the code keeps the equality assertion honest instead of skipping the
 * table (a replica that reproduced a broken table must match one that did not).
 */
function readReplicaForEquality(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const master = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
    const tables = master.filter((r) => r.type === 'table').map((r) => r.name);
    const counts = {};
    for (const t of tables) {
      try { counts[t] = db.prepare(`SELECT count(*) AS n FROM "${t}"`).get().n; }
      catch (error) { counts[t] = `error:${(error && error.code) || 'err'}`; }
    }
    return { master, counts };
  } finally {
    db.close();
    // The read-only open CREATED empty -wal/-shm; they are not the replica, and a later pass neither
    // needs nor expects them (its own commit drops any it finds).
    for (const suffix of ['-wal', '-shm']) fs.rmSync(`${file}${suffix}`, { force: true });
  }
}

/** One `PRAGMA quick_check` on a file, read-only; returns the lowercased first column or 'throw:<code>'. */
function quickCheckOf(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const row = db.prepare('PRAGMA quick_check').get();
    return String(Object.values(row)[0] || '').toLowerCase();
  } finally {
    db.close();
    for (const suffix of ['-wal', '-shm']) fs.rmSync(`${file}${suffix}`, { force: true });
  }
}

/** Create the probe table and fill it, so a later small UPDATE is a genuine page delta. */
function seedProbeRows(file, { rows = PROBE_ROWS } = {}) {
  const db = new Database(file);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS ${PROBE_TABLE} (id INTEGER PRIMARY KEY, v TEXT)`);
    const ins = db.prepare(`INSERT OR REPLACE INTO ${PROBE_TABLE} (id, v) VALUES (?, ?)`);
    const fill = 'x'.repeat(180);
    db.transaction((n) => { for (let i = 0; i < n; i += 1) ins.run(i, fill); })(rows);
    db.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
}

/** Change exactly one probe row (a small, known delta). */
function touchProbeRow(file) {
  const db = new Database(file);
  try {
    db.prepare(`UPDATE ${PROBE_TABLE} SET v = ? WHERE id = 1`).run('y'.repeat(180));
    db.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
}

/** Append `extra` probe rows and checkpoint: the file GROWS, so the header's page-count field moves. */
function growProbeRows(file, { extra = 3000 } = {}) {
  const db = new Database(file);
  try {
    const ins = db.prepare(`INSERT OR REPLACE INTO ${PROBE_TABLE} (id, v) VALUES (?, ?)`);
    const fill = 'x'.repeat(180);
    db.transaction((n) => { for (let i = 0; i < n; i += 1) ins.run(PROBE_ROWS + i, fill); })(extra);
    db.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
}

/** Drop rows past `keep` and checkpoint, WITHOUT vacuum: the freed pages join the freelist, so the
 * header's freelist trunk/count move while the page count stays the same. */
function freeProbeRows(file, { keep = 100 } = {}) {
  const db = new Database(file);
  try {
    db.prepare(`DELETE FROM ${PROBE_TABLE} WHERE id >= ?`).run(keep);
    db.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
}

/** Drop rows past `keep` and VACUUM: the file SHRINKS, so the header's page-count field drops. */
function shrinkProbeRows(file, { keep = 100 } = {}) {
  const db = new Database(file);
  try {
    db.prepare(`DELETE FROM ${PROBE_TABLE} WHERE id >= ?`).run(keep);
    db.exec('VACUUM');
    db.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
}

/**
 * A ONE-table synthetic DB at `file`, filled with `rows` text rows and checkpointed.
 *
 * The shrink case needs this rather than the cloned CTM set: VACUUM renumbers every `sqlite_schema`
 * rootpage of a many-table database, so page 1's hashed bytes (offset 100+) move and the delta carries
 * page 1 for a reason unrelated to its file header. With a single table (`rootpage` stays 2) only the
 * header's page-count field moves, which is the header-only change under test.
 */
function seedBareTable(file, { rows = 2400 } = {}) {
  const db = new Database(file);
  try {
    db.exec(`CREATE TABLE ${PROBE_TABLE} (id INTEGER PRIMARY KEY, v TEXT)`);
    const ins = db.prepare(`INSERT INTO ${PROBE_TABLE} (id, v) VALUES (?, ?)`);
    const fill = 'x'.repeat(180);
    db.transaction((n) => { for (let i = 0; i < n; i += 1) ins.run(i, fill); })(rows);
    db.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
}

/** The replica transport, in process: every call is the receiver core itself. `ref` records the bodies. */
function inProcessTransport(receiver, ref = {}) {
  return {
    async begin(body) { ref.beginBody = body; ref.beginCalls = (ref.beginCalls || 0) + 1; return receiver.begin(body); },
    async groups(body) { ref.groupsCalls = (ref.groupsCalls || 0) + 1; return receiver.groups(body); },
    async pages(body) {
      ref.pagesCalls = (ref.pagesCalls || 0) + 1;
      ref.pagesTotal = (ref.pagesTotal || 0) + (body.pages || []).length;
      return receiver.pages(body);
    },
    async commit(body) { ref.commitCalls = (ref.commitCalls || 0) + 1; return receiver.commit(body); },
  };
}

/** Upload every page of `file` through `receiver.pages`, batched under the 2 MiB body cap. */
async function uploadAllPages(receiver, passId, file, pageSize, pageCount) {
  const fd = await fs.promises.open(file, 'r');
  try {
    let batch = [];
    let bytes = 0;
    for (let no = 1; no <= pageCount; no += 1) {
      const buf = Buffer.allocUnsafe(pageSize);
      await fd.read(buf, 0, pageSize, (no - 1) * pageSize);
      const entry = { no, b64: buf.toString('base64') };
      const entryBytes = Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (batch.length && bytes + entryBytes > 1.8 * 1024 * 1024) {
        const sent = await receiver.pages({ pass_id: passId, pages: batch });
        assert.equal(sent.ok, true, 'a pages batch is accepted');
        batch = [];
        bytes = 0;
      }
      batch.push(entry);
      bytes += entryBytes;
    }
    if (batch.length) {
      const sent = await receiver.pages({ pass_id: passId, pages: batch });
      assert.equal(sent.ok, true, 'the final pages batch is accepted');
    }
  } finally {
    await fd.close();
  }
}

/** begin + full upload + commit for one file, hand-driven (used by the refusal / generation tests). */
async function pushFullSnapshot(receiver, file, { boxUuid, dbUuid, dbName, generation = 1, instanceId = 'box-instance-test' }) {
  const scan = await scanPages(file, { threads: 1 });
  const snapshotSha = crypto.hash('sha256', scan.hashes, 'hex');
  const begin = await receiver.begin({
    box_uuid: boxUuid, instance_id: instanceId, db_uuid: dbUuid, db_name: dbName,
    generation, page_size: scan.pageSize, page_count: scan.pageCount,
  });
  if (begin.slot === 'refused') return { scan, snapshotSha, begin, commit: null };
  await uploadAllPages(receiver, begin.pass_id, file, scan.pageSize, scan.pageCount);
  const commit = await receiver.commit({
    pass_id: begin.pass_id, snapshot_sha: snapshotSha, page_count: scan.pageCount, snapshot_at_ms: 1700000000000,
  });
  return { scan, snapshotSha, begin, commit };
}

/** The box uuid + per-DB identity the cloned set carries (boot ensured one `memda_db_identity` row each). */
function identityOf(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const row = db.prepare('SELECT db_uuid, box_uuid, db_name, generation FROM memda_db_identity ORDER BY created_at_ms ASC LIMIT 1').get();
    return row || null;
  } finally {
    db.close();
    for (const suffix of ['-wal', '-shm']) fs.rmSync(`${file}${suffix}`, { force: true });
  }
}

test('the coordinator replica mirrors core.db and task-manager.db, and a delta pass sends fewer pages', async () => {
  const coordDir = tmpDir();
  await withClonedDb(async (_db, srcDir) => {
    for (const dbName of ['core.db', 'task-manager.db']) {
      const sourceFile = path.join(srcDir, dbName);
      assert.ok(fs.existsSync(sourceFile), `${dbName} is part of the cloned migrated set`);
    }
    // Seed rows, then release every CTM handle so the files are quiescent before the passes (closing
    // the last WAL connection checkpoints the -wal away, so the source is clean for a raw page read).
    seedProbeRows(path.join(srcDir, 'core.db'));
    seedProbeRows(path.join(srcDir, 'task-manager.db'));
    dbModule.closeDb();

    const identity = identityOf(path.join(srcDir, 'core.db'));
    assert.ok(identity && identity.db_uuid, 'the source core.db carries an identity row');
    assert.ok(identity.box_uuid, 'the identity row carries the box uuid');

    const receiver = createReplicaReceiver({ dataDir: coordDir });

    for (const dbName of ['core.db', 'task-manager.db']) {
      const sourceFile = path.join(srcDir, dbName);
      const ref = {};
      const first = await runReplicaPass({ dbName, dataDir: srcDir, transport: inProcessTransport(receiver, ref) });
      assert.equal(first.outcome, 'applied', `${dbName}: the first pass applies`);
      assert.ok(first.pagesSent > 0, `${dbName}: the first pass sends the whole replica`);

      const boxUuid = ref.beginBody.box_uuid;
      const slotFile = path.join(slotRoot(coordDir, boxUuid), dbName);
      assert.ok(fs.existsSync(slotFile), `${dbName}: the replica file exists in the box's slot`);

      // 1. sqlite_master and every table's count(*) equal the source snapshot's.
      const src = readReplicaForEquality(sourceFile);
      const rep = readReplicaForEquality(slotFile);
      assert.deepEqual(rep.master, src.master, `${dbName}: sqlite_master matches the source`);
      assert.deepEqual(rep.counts, src.counts, `${dbName}: every table's count(*) matches the source`);
      assert.ok(Object.keys(rep.counts).includes(PROBE_TABLE), `${dbName}: the probe table came across`);

      // 2. Write a row, pass again: equal again, and the delta is smaller than a full page count.
      touchProbeRow(sourceFile);
      const ref2 = {};
      const second = await runReplicaPass({ dbName, dataDir: srcDir, transport: inProcessTransport(receiver, ref2) });
      assert.equal(second.outcome, 'applied', `${dbName}: the delta pass applies`);
      assert.ok(second.pagesSent > 0, `${dbName}: the delta is not empty`);
      assert.ok(
        second.pagesSent < ref.beginBody.page_count,
        `${dbName}: a one-row delta sends fewer pages (${second.pagesSent}) than the file holds (${ref.beginBody.page_count})`,
      );

      const src2 = readReplicaForEquality(sourceFile);
      const rep2 = readReplicaForEquality(slotFile);
      assert.deepEqual(rep2.master, src2.master, `${dbName}: sqlite_master still matches after the delta`);
      assert.deepEqual(rep2.counts, src2.counts, `${dbName}: counts still match after the delta`);
    }
  });
});

/**
 * A delta round whose only page-1 change is a HEADER field (the first 100 bytes the page hash skips).
 * The three shapes below move a different header field — page count up (INSERT), the freelist
 * trunk/count at a constant page count (DELETE, no VACUUM) and page count down (DELETE + VACUUM) — so
 * each fails unless the box re-sends page 1 with its delta. Each drives the real source pass through
 * the real receiver.
 */
async function runHeaderDeltaCase({ coordDir, srcDir, dbName, mutate, seed = seedProbeRows, boxUuid = '' }) {
  const sourceFile = path.join(srcDir, dbName);
  seed(sourceFile);
  dbModule.closeDb();

  const receiver = createReplicaReceiver({ dataDir: coordDir });
  const ref = {};
  const first = await runReplicaPass({ dbName, dataDir: srcDir, transport: inProcessTransport(receiver, ref), boxUuid });
  assert.equal(first.outcome, 'applied', 'the seed pass applies');
  const slotBoxUuid = ref.beginBody.box_uuid;
  if (boxUuid) assert.equal(slotBoxUuid, boxUuid, 'the pass carries the injected box uuid');
  const slotFile = path.join(slotRoot(coordDir, slotBoxUuid), dbName);
  assert.equal(quickCheckOf(slotFile), 'ok', 'the seeded replica is sound');

  mutate(sourceFile);
  const delta = await runReplicaPass({ dbName, dataDir: srcDir, transport: inProcessTransport(receiver, {}), boxUuid });
  assert.equal(delta.outcome, 'applied', `the header-only delta applies (code=${delta.errorCode})`);
  assert.equal(quickCheckOf(slotFile), 'ok', 'the delta replica is a sound database');

  const src = readReplicaForEquality(sourceFile);
  const rep = readReplicaForEquality(slotFile);
  assert.deepEqual(rep.master, src.master, 'sqlite_master matches the source after the delta');
  assert.deepEqual(rep.counts, src.counts, 'every table count matches the source after the delta');
}

test('(grow): a delta after rows are inserted applies and the replica stays sound', async () => {
  const coordDir = tmpDir();
  await withClonedDb(async (_db, srcDir) => {
    await runHeaderDeltaCase({ coordDir, srcDir, dbName: 'core.db', mutate: (file) => growProbeRows(file, { extra: 3000 }) });
  });
});

test('(freelist): a delta after rows are deleted without VACUUM applies and the replica stays sound', async () => {
  const coordDir = tmpDir();
  await withClonedDb(async (_db, srcDir) => {
    await runHeaderDeltaCase({ coordDir, srcDir, dbName: 'core.db', mutate: (file) => freeProbeRows(file, { keep: 100 }) });
  });
});

test('(shrink): a delta after rows are deleted and VACUUMed applies and the replica stays sound', async () => {
  const coordDir = tmpDir();
  const srcDir = tmpDir();
  await runHeaderDeltaCase({
    coordDir, srcDir, dbName: 'core.db',
    // This DB is synthetic and one-table: it carries no identity row, so the box uuid the receiver
    // requires on `begin` is handed in rather than read from the file.
    boxUuid: 'box-synthetic-shrink-test',
    seed: (file) => seedBareTable(file, { rows: 2400 }),
    mutate: (file) => shrinkProbeRows(file, { keep: 100 }),
  });
});

test('a begin whose db_uuid differs from the slot is refused db_uuid_mismatch and the replica is untouched', async () => {
  const coordDir = tmpDir();
  await withClonedDb(async (_db, srcDir) => {
    const dbName = 'core.db';
    const sourceFile = path.join(srcDir, dbName);
    seedProbeRows(sourceFile);
    dbModule.closeDb();
    const identity = identityOf(sourceFile);

    const receiver = createReplicaReceiver({ dataDir: coordDir });
    const ref = {};
    const first = await runReplicaPass({ dbName, dataDir: srcDir, transport: inProcessTransport(receiver, ref) });
    assert.equal(first.outcome, 'applied');

    const boxUuid = ref.beginBody.box_uuid;
    const slotFile = path.join(slotRoot(coordDir, boxUuid), dbName);
    const beforeBytes = fs.readFileSync(slotFile);

    // A DIFFERENT database that happens to share the name: the slot must refuse, never mix.
    const refused = await receiver.begin({
      box_uuid: boxUuid, instance_id: 'peer-instance', db_uuid: 'a-different-db-uuid', db_name: dbName,
      generation: 1, page_size: ref.beginBody.page_size, page_count: ref.beginBody.page_count,
    });
    assert.equal(refused.slot, 'refused', 'a mismatched db_uuid is refused');
    assert.equal(refused.error_code, 'db_uuid_mismatch');
    assert.ok(refused.state && refused.state.outcome === 'refused' && refused.state.error_code === 'db_uuid_mismatch',
      'the refusal carries a state row for the ledger');
    assert.equal(refused.state.db_uuid, identity.db_uuid, 'the state row keeps the slot’s recorded db_uuid');

    assert.deepEqual(fs.readFileSync(slotFile), beforeBytes, 'the replica is byte-identical after the refusal');
    assert.equal(receiver.passCount(), 0, 'a refused begin leaves no live pass');
  });
});

test('a generation change keeps <db>.gen<N> until the new replica verifies, then removes it', async () => {
  const coordDir = tmpDir();
  await withClonedDb(async (_db, srcDir) => {
    const dbName = 'core.db';
    const sourceFile = path.join(srcDir, dbName);
    seedProbeRows(sourceFile);
    dbModule.closeDb();
    const identity = identityOf(sourceFile);
    const boxUuid = identity.box_uuid;
    const receiver = createReplicaReceiver({ dataDir: coordDir });

    const gen1 = await pushFullSnapshot(receiver, sourceFile, {
      boxUuid, dbUuid: identity.db_uuid, dbName, generation: 1,
    });
    assert.equal(gen1.commit.outcome, 'applied');
    const slotFile = path.join(slotRoot(coordDir, boxUuid), dbName);
    const gen1Bytes = fs.readFileSync(slotFile);

    // Same db_uuid, new generation ⇒ full re-seed; the old file is parked, not overwritten.
    const scan = await scanPages(sourceFile, { threads: 1 });
    const begin2 = await receiver.begin({
      box_uuid: boxUuid, instance_id: 'peer', db_uuid: identity.db_uuid, db_name: dbName,
      generation: 2, page_size: scan.pageSize, page_count: scan.pageCount,
    });
    assert.equal(begin2.slot, 'generation_changed', 'a new generation is a full re-seed');
    const gen1Path = `${slotFile}.gen1`;
    assert.ok(fs.existsSync(gen1Path), 'the old generation is kept as <db>.gen1');
    assert.equal(fs.existsSync(slotFile), false, 'the current path is free while the re-seed is in flight');
    assert.deepEqual(fs.readFileSync(gen1Path), gen1Bytes, 'the parked generation is byte-identical');

    await uploadAllPages(receiver, begin2.pass_id, sourceFile, scan.pageSize, scan.pageCount);
    const commit2 = await receiver.commit({
      pass_id: begin2.pass_id, snapshot_sha: crypto.hash('sha256', scan.hashes, 'hex'), page_count: scan.pageCount, snapshot_at_ms: 5,
    });
    assert.equal(commit2.outcome, 'applied');
    assert.ok(fs.existsSync(slotFile), 'the new replica is current');
    assert.equal(fs.existsSync(gen1Path), false, 'the old generation is removed once the new one verifies');
  });
});

test('a failed re-seed leaves the old generation current', async () => {
  const coordDir = tmpDir();
  await withClonedDb(async (_db, srcDir) => {
    const dbName = 'core.db';
    const sourceFile = path.join(srcDir, dbName);
    seedProbeRows(sourceFile);
    dbModule.closeDb();
    const identity = identityOf(sourceFile);
    const boxUuid = identity.box_uuid;
    const receiver = createReplicaReceiver({ dataDir: coordDir });

    const gen1 = await pushFullSnapshot(receiver, sourceFile, { boxUuid, dbUuid: identity.db_uuid, dbName, generation: 1 });
    assert.equal(gen1.commit.outcome, 'applied');
    const slotFile = path.join(slotRoot(coordDir, boxUuid), dbName);
    const committedBytes = fs.readFileSync(slotFile);

    // A generation bump parks the current file as .gen1 …
    const scan = await scanPages(sourceFile, { threads: 1 });
    const begin2 = await receiver.begin({
      box_uuid: boxUuid, instance_id: 'peer', db_uuid: identity.db_uuid, db_name: dbName,
      generation: 2, page_size: scan.pageSize, page_count: scan.pageCount,
    });
    assert.equal(begin2.slot, 'generation_changed');
    const gen1Path = `${slotFile}.gen1`;
    assert.ok(fs.existsSync(gen1Path));

    // … then the full re-seed lands but its manifest hash disagrees (the box's own hash of a page the
    // coordinator read differently). The parked generation is restored, current is intact.
    await uploadAllPages(receiver, begin2.pass_id, sourceFile, scan.pageSize, scan.pageCount);
    const failed = await receiver.commit({
      pass_id: begin2.pass_id, snapshot_sha: crypto.hash('sha256', Buffer.alloc(20), 'hex'),
      page_count: scan.pageCount, snapshot_at_ms: 5,
    });
    assert.equal(failed.outcome, 'refused');
    assert.equal(failed.error_code, 'hash_mismatch');
    assert.ok(fs.existsSync(slotFile), 'the old generation is current again');
    assert.deepEqual(fs.readFileSync(slotFile), committedBytes, 'and byte-identical to before the failed re-seed');
    assert.equal(fs.existsSync(gen1Path), false, 'the parked copy is gone after the restore');
    assert.equal(receiver.passCount(), 0, 'the failed pass is dropped');
  });
});

test('a committed replica passes PRAGMA quick_check, and a corrupted staging page is refused quick_check_failed', async () => {
  const coordDir = tmpDir();
  await withClonedDb(async (_db, srcDir) => {
    const dbName = 'core.db';
    const sourceFile = path.join(srcDir, dbName);
    seedProbeRows(sourceFile);
    dbModule.closeDb();
    const identity = identityOf(sourceFile);
    const boxUuid = identity.box_uuid;
    const receiver = createReplicaReceiver({ dataDir: coordDir });

    // Positive half: a clean pass leaves a replica that passes quick_check.
    const clean = await pushFullSnapshot(receiver, sourceFile, { boxUuid, dbUuid: identity.db_uuid, dbName, generation: 1 });
    assert.equal(clean.commit.outcome, 'applied');
    const slotFile = path.join(slotRoot(coordDir, boxUuid), dbName);
    assert.equal(quickCheckOf(slotFile), 'ok', 'a committed replica is a sound database');
    const committedBytes = fs.readFileSync(slotFile);

    // Negative half: a corrupted staging page. The file-header format bytes (offsets 18/19) are set
    // to an impossible value: page 1's 16-byte magic and its page-size field stay valid, so the page
    // reader still scores the file and the manifest hash is untouched (page 1 hashes from byte 100),
    // but SQLite refuses the file — exactly the state the quick_check guard exists to catch.
    const scan = await scanPages(sourceFile, { threads: 1 });
    const snapshotSha = crypto.hash('sha256', scan.hashes, 'hex');
    const begin = await receiver.begin({
      box_uuid: boxUuid, instance_id: 'peer', db_uuid: identity.db_uuid, db_name: dbName,
      generation: 2, page_size: scan.pageSize, page_count: scan.pageCount,
    });
    assert.equal(begin.slot, 'generation_changed');
    await uploadAllPages(receiver, begin.pass_id, sourceFile, scan.pageSize, scan.pageCount);

    const stagingPath = `${slotFile}.staging-${begin.pass_id}`;
    const fd = fs.openSync(stagingPath, 'r+');
    try { fs.writeSync(fd, Buffer.from([0x03, 0x03]), 0, 2, 18); } finally { fs.closeSync(fd); }
    const corruptScan = await scanPages(stagingPath, { threads: 1 });
    assert.equal(corruptScan.pageCount, scan.pageCount, 'the corrupted file is still page-scannable');
    assert.deepEqual([...corruptScan.hashes], [...scan.hashes], 'the corruption is outside every hashed byte');

    const refused = await receiver.commit({
      pass_id: begin.pass_id, snapshot_sha: snapshotSha, page_count: scan.pageCount, snapshot_at_ms: 6,
    });
    assert.equal(refused.outcome, 'refused');
    assert.equal(refused.error_code, 'quick_check_failed');
    assert.equal(fs.existsSync(stagingPath), false, 'the corrupt staging file is deleted');
    assert.deepEqual(fs.readFileSync(slotFile), committedBytes, 'the current replica is byte-identical');
  });
});

test('an interrupted pass leaves the current replica byte-identical and deletes its staging file', async () => {
  const coordDir = tmpDir();
  await withClonedDb(async (_db, srcDir) => {
    const dbName = 'core.db';
    const sourceFile = path.join(srcDir, dbName);
    seedProbeRows(sourceFile);
    dbModule.closeDb();
    const identity = identityOf(sourceFile);
    const boxUuid = identity.box_uuid;
    const receiver = createReplicaReceiver({ dataDir: coordDir });

    const first = await pushFullSnapshot(receiver, sourceFile, { boxUuid, dbUuid: identity.db_uuid, dbName, generation: 1 });
    assert.equal(first.commit.outcome, 'applied');
    const slotFile = path.join(slotRoot(coordDir, boxUuid), dbName);
    const committedBytes = fs.readFileSync(slotFile);

    // Begin a delta pass and upload only its first batch, then abandon it (no commit).
    const scan = await scanPages(sourceFile, { threads: 1 });
    const begin = await receiver.begin({
      box_uuid: boxUuid, instance_id: 'peer', db_uuid: identity.db_uuid, db_name: dbName,
      generation: 1, page_size: scan.pageSize, page_count: scan.pageCount,
    });
    assert.equal(begin.slot, 'match', 'same line ⇒ the box may send a delta');
    await uploadAllPages(receiver, begin.pass_id, sourceFile, scan.pageSize, scan.pageCount);
    const stagingPath = `${slotFile}.staging-${begin.pass_id}`;
    assert.ok(fs.existsSync(stagingPath), 'the abandoned pass left its staging file');

    // The pass expires: its staging file is deleted, the current replica untouched.
    const removed = await receiver.sweepExpired(Date.now() + 60 * 60 * 1000);
    assert.deepEqual(removed, [begin.pass_id]);
    assert.equal(fs.existsSync(stagingPath), false, 'the expired staging file is removed');
    assert.deepEqual(fs.readFileSync(slotFile), committedBytes, 'the current replica is byte-identical');
  });
});

test('a pass still receiving pages is not expired by its age since begin; an idle one is', async () => {
  const coordDir = tmpDir();
  await withClonedDb(async (_db, srcDir) => {
    const dbName = 'core.db';
    const sourceFile = path.join(srcDir, dbName);
    seedProbeRows(sourceFile);
    dbModule.closeDb();
    const identity = identityOf(sourceFile);
    let clock = 1_000_000;
    const receiver = createReplicaReceiver({ dataDir: coordDir, now: () => clock });
    const scan = await scanPages(sourceFile, { threads: 1 });
    const begin = await receiver.begin({
      box_uuid: identity.box_uuid, instance_id: 'peer', db_uuid: identity.db_uuid, db_name: dbName,
      generation: 1, page_size: scan.pageSize, page_count: scan.pageCount,
    });
    const ttl = 30 * 60 * 1000;

    // Pages keep arriving 25 minutes in; at 40 minutes since begin the pass is 15 minutes idle.
    clock += 25 * 60 * 1000;
    await uploadAllPages(receiver, begin.pass_id, sourceFile, scan.pageSize, scan.pageCount);
    clock += 15 * 60 * 1000;
    assert.deepEqual(await receiver.sweepExpired(clock), [], 'a pass active within the TTL survives its age since begin');

    // Idle past the TTL since its last call: expired.
    clock += ttl;
    assert.deepEqual(await receiver.sweepExpired(clock), [begin.pass_id], 'an idle pass still expires');
  });
});

test('a first begin removes a crashed predecessor’s orphan staging file and keeps the live pass’s own', async () => {
  const coordDir = tmpDir();
  await withClonedDb(async (_db, srcDir) => {
    const dbName = 'core.db';
    const sourceFile = path.join(srcDir, dbName);
    seedProbeRows(sourceFile);
    dbModule.closeDb();
    const identity = identityOf(sourceFile);
    const boxUuid = identity.box_uuid;
    const scan = await scanPages(sourceFile, { threads: 1 });

    // A slot dir a crashed predecessor left behind: one orphan staging file (and its -wal sidecar) whose
    // pass this process never started, plus a decoy that is NOT a staging file.
    const slotDir = slotRoot(coordDir, boxUuid);
    fs.mkdirSync(slotDir, { recursive: true });
    const orphan = path.join(slotDir, `${dbName}.staging-00000000-0000-4000-8000-000000000000`);
    fs.writeFileSync(orphan, Buffer.alloc(64, 7));
    fs.writeFileSync(`${orphan}-wal`, Buffer.alloc(8, 1));
    const decoy = path.join(slotDir, 'keep-me.txt');
    fs.writeFileSync(decoy, 'not a staging file');

    const receiver = createReplicaReceiver({ dataDir: coordDir });
    const begin = await receiver.begin({
      box_uuid: boxUuid, instance_id: 'peer', db_uuid: identity.db_uuid, db_name: dbName,
      generation: 1, page_size: scan.pageSize, page_count: scan.pageCount,
    });
    assert.ok(begin.pass_id, 'the first begin starts a live pass');
    assert.equal(fs.existsSync(orphan), false, 'the orphan staging file is gone after the first begin');
    assert.equal(fs.existsSync(`${orphan}-wal`), false, 'its sidecar is gone too');

    const liveStaging = path.join(slotDir, `${dbName}.staging-${begin.pass_id}`);
    assert.ok(fs.existsSync(liveStaging), 'the live pass’s own staging file remains');
    assert.equal(fs.existsSync(decoy), true, 'a non-staging file in the slot is never touched');
    assert.equal(receiver.passCount(), 1, 'exactly the live pass is tracked');
  });
});

test('the receiver client gives commit a longer worker budget than the light ops', () => {
  // No worker thread: a fake WorkerClass plus the timer seam let the per-op budget be read directly.
  const budgets = [];
  const client = createReplicaReceiverClient({
    dataDir: tmpDir(),
    getDb: () => null,
    WorkerClass: class { postMessage() {} on() { return this; } unref() {} terminate() {} },
    setTimeoutFn: (fn, ms) => { budgets.push(ms); return { unref() {} }; },
    clearTimeoutFn: () => {},
  });
  // Both calls arm a timer synchronously inside `_call`; the promises are left pending (no worker ever
  // answers) and swallowed so no rejection escapes.
  client.begin({}).catch(() => {});
  client.commit({}).catch(() => {});

  assert.equal(budgets.length, 2, 'one armed budget per call');
  assert.equal(budgets[0], DEFAULT_CALL_TIMEOUT_MS, 'begin keeps the light worker budget');
  assert.equal(budgets[1], DEFAULT_COMMIT_TIMEOUT_MS, 'commit gets its own worker budget');
  assert.ok(DEFAULT_COMMIT_TIMEOUT_MS > DEFAULT_CALL_TIMEOUT_MS, 'commit’s budget is the longer one');
  client.stop();
});

test('box_db_replica_state gets one row per (box_uuid, db_name) with integer-ms times', async () => {
  await withClonedDb(async (_db) => {
    const core = dbModule.getDomainDb('core');
    const client = createReplicaReceiverClient({ dataDir: tmpDir(), getDb: () => core });

    const baseRow = {
      box_uuid: 'box-uuid-ledger', db_uuid: 'db-uuid-ledger', generation: 1, snapshot_sha: 'sha',
      page_count: 10, page_size: 4096, snapshot_at_ms: 1700000000123, applied_at_ms: 1700000000456,
      pages_sent: 3, bytes_sent: 12288, outcome: 'applied', error_code: '',
    };
    assert.equal(client._writeStateRow({ ...baseRow, db_name: 'core.db' }), true);
    assert.equal(client._writeStateRow({ ...baseRow, db_name: 'task-manager.db', pages_sent: 0, outcome: 'unchanged' }), true);
    // A second pass for the same (box, db) UPDATES, never inserts a second row.
    assert.equal(client._writeStateRow({ ...baseRow, db_name: 'core.db', pages_sent: 7, applied_at_ms: 1700000000999 }), true);

    const rows = core.prepare('SELECT * FROM box_db_replica_state ORDER BY db_name').all();
    assert.equal(rows.length, 2, 'one row per (box_uuid, db_name)');

    const coreRow = rows.find((r) => r.db_name === 'core.db');
    assert.equal(coreRow.pages_sent, 7, 'the second pass updated the existing row');
    assert.equal(coreRow.applied_at_ms, 1700000000999);
    assert.equal(Number.isInteger(coreRow.snapshot_at_ms), true, 'snapshot_at_ms is an integer');
    assert.equal(Number.isInteger(coreRow.applied_at_ms), true, 'applied_at_ms is an integer');
    assert.equal(typeof coreRow.snapshot_at_ms, 'number');

    // The upsert is keyed by (box_uuid, db_name), as the DDL's PRIMARY KEY spells it.
    assert.match(client._upsertSql(), /ON CONFLICT\(box_uuid, db_name\) DO UPDATE/);
  });
});

test('a no-change pass reports outcome "unchanged" in the commit RESPONSE and the state ROW alike', async () => {
  const coordDir = tmpDir();
  await withClonedDb(async (_db, srcDir) => {
    const dbName = 'core.db';
    seedProbeRows(path.join(srcDir, dbName));
    dbModule.closeDb();

    const receiver = createReplicaReceiver({ dataDir: coordDir });
    const ref = {};
    const base = inProcessTransport(receiver, ref);
    // Record every raw commit RESPONSE the receiver core returns (the box driver keeps only its own
    // summarised outcome, so the response itself has to be captured here to be asserted on).
    const commits = [];
    const transport = {
      ...base,
      async commit(body) {
        const response = await base.commit(body);
        commits.push(response);
        return response;
      },
    };

    // Pass 1: a full seed, so the slot becomes current.
    const first = await runReplicaPass({ dbName, dataDir: srcDir, transport });
    assert.equal(first.outcome, 'applied', 'the first pass applies');
    assert.equal(commits.length, 1, 'the first pass committed exactly once');
    assert.ok(first.pagesSent > 0, 'the first pass sends pages');
    assert.equal(commits[0].outcome, 'applied', 'a seeded pass reports "applied"');
    assert.equal(commits[0].state.outcome, 'applied', 'and its state row says "applied"');

    // Pass 2: NO writes in between, so begin returns slot "match" and the box sends 0 pages. The pass
    // still commits — and both the response and the state row must call that "unchanged".
    const second = await runReplicaPass({ dbName, dataDir: srcDir, transport });
    assert.equal(second.outcome, 'unchanged', 'the box summarises the no-change pass as "unchanged"');
    assert.equal(second.pagesSent, 0, 'a matching slot sends no pages');
    assert.equal(ref.beginCalls, 2, 'the second pass still called begin');
    assert.equal(commits.length, 2, 'the no-change pass still commits');
    assert.equal(commits[1].outcome, 'unchanged',
      'the commit RESPONSE top-level outcome is "unchanged" (not the literal "applied")');
    assert.equal(commits[1].state.outcome, 'unchanged', 'the state ROW outcome agrees with the response');
    assert.equal(commits[1].error_code, '', 'an unchanged pass carries no error code');

    // Nothing about the replica changed shape: the current file is still the mirrored core.db.
    const boxUuid = ref.beginBody.box_uuid;
    const slotFile = path.join(slotRoot(coordDir, boxUuid), dbName);
    const src = readReplicaForEquality(path.join(srcDir, dbName));
    const rep = readReplicaForEquality(slotFile);
    assert.deepEqual(rep.master, src.master, 'sqlite_master still matches after the no-change pass');
    assert.deepEqual(rep.counts, src.counts, 'counts still match after the no-change pass');
  });
});
