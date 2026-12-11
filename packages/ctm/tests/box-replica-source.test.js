'use strict';

// The box-side replica pass, unit tier.
//
// Everything here drives `lib/box-replica-source.js#runReplicaPass` against an in-memory FAKE
// coordinator that implements the four replica calls over a real replica file (one file per
// (box_uuid, db_name), opened only 'mode=ro'). The fake stages uploaded pages and writes the file with
// one atomic rename ONLY on commit (the box side never leaves a partial replica).
//
// The pass behaviours pinned here, each by its own test:
//   unchanged → 'a pass with no writes since the previous one sends 0 pages and returns unchanged'
//   delta → 'a pass after N changed pages sends at most N pages plus the group-hash exchange'
//   interrupted → 'a pass interrupted mid-upload returns failed and leaves the replica byte-identical'
//   equality → 'after a successful pass the fake replica matches the source snapshot (pages, sqlite_master, count(*))'
//   gate → 'the MEMDA_BOX_DB_REPLICA gate turns the pass off'
//   undeployed route → 'a 404 from the (undeployed) coordinator route surfaces as failed/route_missing'
//
// The off-main-thread scheduler (lib/box-replica-client.js + workers/box-replica-worker.js) is driven
// here with injected seams, never a real thread:
//   scheduler gate → 'the scheduler gate: flag off / no population / self is the coordinator starts no worker'
//   scheduler start → 'the scheduler spawns the worker off-thread with plain data and records its pass outcomes'
//   worker round → 'the worker module runs one round against a fake transport when required on the main thread'
//
// Nothing touches a live home, a network or a port. Temp dirs only; the source DB is a real
// better-sqlite3 file under os.tmpdir(), written and closed before each pass.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');
const { scanPages } = require('@memda/shared/page-map');
const { ensureDbIdentity } = require('@memda/shared/db-identity');

const boxReplica = require('../lib/box-replica-source');
const { createReplicaTransport } = require('../lib/box-replica-transport');
const pause = require('../lib/box-replica-pause');
const boxReplicaApi = require('../lib/api/box-replica');

const { runReplicaPass, replicaPassEnabled, probeDbpage, GROUP_PAGES, STAGING_DIR, MAX_BODY_BYTES } = boxReplica;

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'box-replica-'));
}

/**
 * A real source DB at `<dir>/<dbName>` with one row of `IDENTITY`, `rows` text rows, and the
 * identity row. Sized so a full page upload spans more than one 2 MiB `pages` batch (so the
 * interrupted-upload test can interrupt the SECOND call). Returns the closed file path.
 */
function buildSourceDb(dir, { dbName = 'core.db', rows = 9000, valueLen = 200 } = {}) {
  const file = path.join(dir, dbName);
  const db = new Database(file);
  try {
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
    const ins = db.prepare('INSERT INTO t (id, v) VALUES (?, ?)');
    const fill = 'x'.repeat(valueLen);
    const tx = db.transaction((n) => { for (let i = 0; i < n; i += 1) ins.run(i, fill); });
    tx(rows);
    ensureDbIdentity(db, { dbName, boxUuid: 'box-uuid-test', nowMs: 1700000000000 });
  } finally {
    db.close();
  }
  return file;
}

/** The page hash rule the coordinator receiver uses: page 1 from byte 100, every other page whole. */
function hashPage(no, buf) {
  return crypto.hash('sha1', no === 1 ? buf.subarray(100) : buf, 'buffer');
}

/** Independent group hashes of a `Map<pageNo, Buffer>` (page order 1..pageCount). */
function groupsOf(pages, pageCount) {
  const pageHashes = Buffer.alloc(pageCount * 20);
  for (let p = 1; p <= pageCount; p += 1) hashPage(p, pages.get(p)).copy(pageHashes, (p - 1) * 20);
  const out = [];
  for (let start = 0; start < pageCount; start += GROUP_PAGES) {
    const h = crypto.createHash('sha1');
    for (let p = start; p < Math.min(start + GROUP_PAGES, pageCount); p += 1) h.update(pageHashes.subarray(p * 20, p * 20 + 20));
    out.push(h.digest('hex'));
  }
  return out;
}

/**
 * An in-memory fake coordinator over a real replica file under `<dir>/box-replicas/`.
 *   state: dbName -> { pageSize, pageCount, pages: Map<no, Buffer> }
 *   staged: passId -> Map<no, Buffer>
 * A pass stages its `pages` calls; ONLY `commit` folds them into state and rewrites the file
 * (tmp + rename), so an interrupted pass leaves the current replica byte-identical.
 */
function makeFakeCoordinator({ dir, throwOnPagesCall = 0 }) {
  const replicasDir = path.join(dir, 'box-replicas');
  fs.mkdirSync(replicasDir, { recursive: true });
  const state = new Map();
  const passes = new Map();
  const counters = { pagesCalls: 0, pagesTotal: 0 };
  const replicaPath = (dbName) => path.join(replicasDir, dbName);

  function writeReplicaFile(dbName, st) {
    const buf = Buffer.alloc(st.pageCount * st.pageSize);
    for (let p = 1; p <= st.pageCount; p += 1) {
      const page = st.pages.get(p);
      if (page) page.copy(buf, (p - 1) * st.pageSize);
    }
    const tmp = `${replicaPath(dbName)}.tmp`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, replicaPath(dbName));
  }

  return {
    counters,
    replicaFile: replicaPath,
    state,
    begin(body) {
      const st = state.get(body.db_name);
      const passId = crypto.randomUUID();
      passes.set(passId, { dbName: body.db_name, pageSize: body.page_size, dbUuid: body.db_uuid, staged: new Map() });
      if (!st) return { slot: 'new', pass_id: passId, group_hashes: [], page_count: 0 };
      if (st.dbUuid && body.db_uuid && st.dbUuid !== body.db_uuid) return { slot: 'refused', error_code: 'db_uuid_mismatch' };
      return { slot: 'match', pass_id: passId, group_hashes: groupsOf(st.pages, st.pageCount), page_count: st.pageCount };
    },
    groups({ pass_id: passId, groups }) {
      const pass = passes.get(passId);
      const st = state.get(pass.dbName);
      const all = st ? groupsOf(st.pages, st.pageCount) : [];
      const pageHashesByGroup = {};
      for (const g of groups) {
        // Per-page hashes for that group; a group beyond the coordinator's own length is empty.
        const row = [];
        const from = g * GROUP_PAGES;
        const to = Math.min(from + GROUP_PAGES, st ? st.pageCount : 0);
        for (let p = from; p < to; p += 1) row.push(hashPage(p + 1, st.pages.get(p + 1)).toString('hex'));
        void all;
        pageHashesByGroup[g] = row;
      }
      return { page_hashes: pageHashesByGroup };
    },
    pages({ pass_id: passId, pages }) {
      counters.pagesCalls += 1;
      if (throwOnPagesCall && counters.pagesCalls === throwOnPagesCall) throw new Error('fake: transient upload failure');
      const pass = passes.get(passId);
      for (const { no, b64 } of pages) pass.staged.set(no, Buffer.from(b64, 'base64'));
      counters.pagesTotal += pages.length;
      return { ok: true };
    },
    commit({ pass_id: passId, page_count: pageCount }) {
      const pass = passes.get(passId);
      let st = state.get(pass.dbName);
      if (!st) {
        st = { pageSize: pass.pageSize, pageCount: 0, pages: new Map(), dbUuid: pass.dbUuid };
        state.set(pass.dbName, st);
      }
      for (const [no, buf] of pass.staged) st.pages.set(no, buf);
      for (const no of [...st.pages.keys()]) if (no > pageCount) st.pages.delete(no);
      st.pageCount = pageCount;
      st.dbUuid = st.dbUuid || pass.dbUuid;
      writeReplicaFile(pass.dbName, st);
      pass.staged.clear();
      return { outcome: 'applied', error_code: '' };
    },
  };
}

/** Read a replica file read-only and return { master, counts } for the equality check. */
function readReplicaForEquality(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const master = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
    const tables = master.filter((r) => r.type === 'table').map((r) => r.name);
    const counts = {};
    for (const t of tables) counts[t] = db.prepare(`SELECT count(*) AS n FROM "${t}"`).get().n;
    return { master, counts };
  } finally {
    db.close();
  }
}

test('a pass with no writes since the previous one sends 0 pages and returns unchanged', async () => {
  const dir = tmpDir();
  buildSourceDb(dir);
  const fake = makeFakeCoordinator({ dir });

  const first = await runReplicaPass({ dbName: 'core.db', dataDir: dir, transport: fake });
  assert.equal(first.outcome, 'applied');
  assert.ok(first.pagesSent > 0, 'the first pass sends the whole replica');

  const pagesCallsAfterFirst = fake.counters.pagesCalls;
  const second = await runReplicaPass({ dbName: 'core.db', dataDir: dir, transport: fake });
  assert.equal(second.outcome, 'unchanged');
  assert.equal(second.pagesSent, 0, 'no writes ⇒ 0 pages');
  assert.equal(second.bytesSent, 0);
  assert.equal(fake.counters.pagesCalls, pagesCallsAfterFirst, 'no pages call at all');
  assert.equal(second.snapshotSha, first.snapshotSha);
});

test('a pass after N changed pages sends at most N pages plus the group-hash exchange', async () => {
  const dir = tmpDir();
  const file = buildSourceDb(dir);
  const fake = makeFakeCoordinator({ dir });
  await runReplicaPass({ dbName: 'core.db', dataDir: dir, transport: fake });
  const pageCount = fake.state.get('core.db').pageCount;

  // Snapshot the pre-change page hashes so the expected delta is computed independently.
  const before = await scanPages(file, { threads: 2 });
  const beforeHashes = new Map();
  for (let p = 1; p <= before.pageCount; p += 1) beforeHashes.set(p, before.hashes.subarray((p - 1) * 20, p * 20).toString('hex'));

  // One row's value changes: a small, known mutation.
  const w = new Database(file);
  try { w.prepare('UPDATE t SET v = ? WHERE id = 1').run('y'.repeat(200)); } finally { w.close(); }

  const after = await scanPages(file, { threads: 2 });
  const diffPages = new Set();
  for (let p = 1; p <= Math.max(pageCount, after.pageCount); p += 1) {
    const a = beforeHashes.get(p);
    const b = p <= after.pageCount ? after.hashes.subarray((p - 1) * 20, p * 20).toString('hex') : undefined;
    if (a !== b) diffPages.add(p);
  }
  assert.ok(diffPages.size >= 1 && diffPages.size < pageCount, `a one-row change touches a few pages, not all (${diffPages.size}/${pageCount})`);

  // Page 1 rides along with EVERY delta. Its first 100 bytes are the SQLite file header (page count,
  // freelist trunk/count, change counter) and the page hash starts at byte 100, so a header-only change
  // is invisible here yet must still reach the coordinator or its quick_check refuses the file.
  const expectedSent = new Set(diffPages);
  expectedSent.add(1);

  const pagesCallsBefore = fake.counters.pagesCalls;
  const delta = await runReplicaPass({ dbName: 'core.db', dataDir: dir, transport: fake });
  assert.equal(delta.outcome, 'applied');
  assert.equal(delta.pagesSent, expectedSent.size, 'the hash-differing pages plus page 1');
  assert.ok(delta.pagesSent <= diffPages.size + 1);
  assert.ok(fake.counters.pagesCalls > pagesCallsBefore, 'the differing pages went through a pages call');
});

test('a pass interrupted mid-upload returns failed and leaves the replica byte-identical', async () => {
  const dir = tmpDir();
  const file = buildSourceDb(dir);

  // A clean first pass leaves one committed replica.
  const clean = makeFakeCoordinator({ dir });
  const applied = await runReplicaPass({ dbName: 'core.db', dataDir: dir, transport: clean });
  assert.equal(applied.outcome, 'applied');
  const committed = fs.readFileSync(clean.replicaFile('core.db'));

  // Change EVERY page so the next pass needs more than one pages batch.
  const w = new Database(file);
  try { w.exec('UPDATE t SET v = lower(hex(randomblob(100)))'); } finally { w.close(); }

  // Now the coordinator throws on the 2nd pages call.
  const flaky = makeFakeCoordinator({ dir, throwOnPagesCall: 2 });
  // Seed the flaky fake with the SAME committed replica, so "before" is a real file.
  flaky.state.set('core.db', clean.state.get('core.db'));
  const beforeBytes = fs.readFileSync(flaky.replicaFile('core.db'));
  assert.deepEqual(beforeBytes, committed);

  const interrupted = await runReplicaPass({ dbName: 'core.db', dataDir: dir, transport: flaky });
  assert.equal(interrupted.outcome, 'failed', 'an interrupted upload is a failed pass, never a throw');
  assert.equal(interrupted.errorCode, 'replica_error');
  assert.ok(flaky.counters.pagesCalls >= 2, 'the interruption happened on the 2nd pages call');
  assert.deepEqual(fs.readFileSync(flaky.replicaFile('core.db')), beforeBytes, 'the replica is byte-identical (rename only on commit)');
});

test('after a successful pass the fake replica matches the source snapshot (pages, sqlite_master, count(*))', async () => {
  const dir = tmpDir();
  const file = buildSourceDb(dir);
  const fake = makeFakeCoordinator({ dir });
  const result = await runReplicaPass({ dbName: 'core.db', dataDir: dir, transport: fake });
  assert.equal(result.outcome, 'applied');

  // 1. Page hashes of the replica file equal the source's (the receiver compares with the same reader).
  const sourceScan = await scanPages(file, { threads: 2 });
  const replicaScan = await scanPages(fake.replicaFile('core.db'), { threads: 2 });
  assert.equal(replicaScan.pageCount, sourceScan.pageCount);
  assert.equal(replicaScan.pageSize, sourceScan.pageSize);
  assert.deepEqual([...replicaScan.hashes], [...sourceScan.hashes], 'byte-identical page hashes');
  assert.equal(result.snapshotSha, crypto.hash('sha256', sourceScan.hashes, 'hex'));

  // 2. Opening the replica read-only gives the same sqlite_master and per-table count(*).
  const src = readReplicaForEquality(file);
  const rep = readReplicaForEquality(fake.replicaFile('core.db'));
  assert.deepEqual(rep.master, src.master);
  assert.deepEqual(rep.counts, src.counts);
  assert.ok(Object.keys(rep.counts).length >= 1);
});

test('a full copy reads pages LAZILY: at the first pages call, only one batch has been read', async () => {
  const dir = tmpDir();
  // Many pages, so the upload spans several 2 MiB `pages` batches: "read every page up front" is then
  // observably different from "read one batch at a time". The old `_pageBatches` materialised EVERY
  // page (as base64) before the first `transport.pages` call, ~1.33x the DB size in JS strings -> the
  // worker-thread heap OOM this test guards against.
  buildSourceDb(dir, { rows: 40000, valueLen: 200 });
  const fake = makeFakeCoordinator({ dir });

  // Count the snapshot's page reads: the backup-API snapshot is the only `fsp.open` in a pass, and it
  // reads each page through the returned handle (`scanPages` reads with its own sync worker fds, so it
  // is not counted here — only `readPage`). Record the running count at each `pages` call.
  const reads = { count: 0 };
  const calls = [];
  const realOpen = fs.promises.open;
  fs.promises.open = async (openPath, ...rest) => {
    const handle = await realOpen.call(fs.promises, openPath, ...rest);
    if (typeof openPath === 'string' && openPath.includes(STAGING_DIR)) {
      const realRead = handle.read.bind(handle);
      handle.read = async (...args) => { reads.count += 1; return realRead(...args); };
    }
    return handle;
  };
  const transport = {
    async begin(body) { return fake.begin(body); },
    async groups(body) { return fake.groups(body); },
    async pages(body) {
      calls.push({
        read: reads.count,
        sent: (body.pages || []).length,
        bytes: Buffer.byteLength(JSON.stringify(body)),
        nos: (body.pages || []).map((entry) => entry.no),
      });
      return fake.pages(body);
    },
    async commit(body) { return fake.commit(body); },
  };
  let result;
  try {
    result = await runReplicaPass({ dbName: 'core.db', dataDir: dir, transport });
  } finally {
    fs.promises.open = realOpen;
  }

  assert.equal(result.outcome, 'applied');
  const pageCount = fake.state.get('core.db').pageCount;
  assert.ok(pageCount > 500, `the source spans many pages (${pageCount})`);
  assert.ok(calls.length > 1, `the upload spans several batches (${calls.length})`);
  // The regression: pre-fix, EVERY page was read before the first `pages` call, so calls[0].read ===
  // pageCount. Streaming reads one batch (plus at most the one boundary page the flush check looked
  // ahead to) before the first send.
  assert.ok(calls[0].read <= calls[0].sent + 1, `at the first pages call only one batch (${calls[0].sent}) plus its boundary page has been read (${calls[0].read})`);
  assert.ok(calls[0].read < pageCount, `the pass never materialises the whole file (${calls[0].read} < ${pageCount})`);
  // …and each page is read exactly once over the whole pass (accounting unchanged).
  assert.equal(reads.count, pageCount, 'every page is read exactly once');
  // The streamed batches keep the ≤ 2 MiB cap and the ascending page order, each page exactly once.
  assert.ok(calls.every((call) => call.bytes <= MAX_BODY_BYTES), 'every pages body stays under the 2 MiB cap');
  const sentNos = calls.flatMap((call) => call.nos);
  assert.deepEqual(sentNos, Array.from({ length: pageCount }, (_v, i) => i + 1), 'pages go out in order, each exactly once');
});

test('the snapshot path is probed: probeDbpage reports the fallback, and the staging file is written', async () => {
  const dir = tmpDir();
  const file = buildSourceDb(dir, { rows: 200 });
  const probe = new Database(file, { readonly: true, fileMustExist: true });
  let dbpage;
  try { dbpage = probeDbpage(probe); } finally { probe.close(); }
  // MEASURED in this tree: sqlite_dbpage is not compiled in, so runReplicaPass takes the backup-API
  // fallback and stages under <dataDir>/box-replica-staging (re-verified by the assertion below).
  assert.equal(dbpage, false, 'this SQLite build has no sqlite_dbpage virtual table');

  const fake = makeFakeCoordinator({ dir });
  const result = await runReplicaPass({ dbName: 'core.db', dataDir: dir, transport: fake });
  assert.equal(result.outcome, 'applied');
  assert.ok(fs.existsSync(path.join(dir, STAGING_DIR, 'core.db')), 'the backup-API staging file exists');
});

test('the MEMDA_BOX_DB_REPLICA gate turns the pass off (0) and on (unset/1)', async () => {
  const saved = process.env.MEMDA_BOX_DB_REPLICA;
  // Refresh the cache against a temp data dir with NO pause file, so this env-only test never reads the
  // real ~/.memda pause file.
  const dir = tmpDir();
  await pause.refreshReplicaPause({ dataDir: dir });
  try {
    process.env.MEMDA_BOX_DB_REPLICA = '0';
    assert.equal(replicaPassEnabled(), false);
    delete process.env.MEMDA_BOX_DB_REPLICA;
    assert.equal(replicaPassEnabled(), true, 'default ON in source');
    process.env.MEMDA_BOX_DB_REPLICA = '1';
    assert.equal(replicaPassEnabled(), true);
  } finally {
    if (saved === undefined) delete process.env.MEMDA_BOX_DB_REPLICA;
    else process.env.MEMDA_BOX_DB_REPLICA = saved;
  }
});

// --- The runtime pause switch (lib/box-replica-pause.js, the gate, and the owner API) ------
//
// The switch the env flag could not give: a persisted pause file the box-side gate consults, so the next
// pass is skipped WITHOUT an env change or a CTM restart. The gate is SYNCHRONOUS and filesystem-free, so
// the module keeps an in-memory cache refreshed ASYNC (module-load kick-off + an unref'd timer + right
// after a write); the tests drive it through `refreshReplicaPause()`.

/** A fresh temp data dir that holds no pause file. */
function emptyDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'box-replica-pause-'));
}

test('refreshReplicaPause reads tolerantly — absent/garbled are "not paused", an explicit pause is paused', async () => {
  pause._resetReplicaPauseForTests();
  const dir = emptyDataDir();
  const pauseFile = path.join(dir, pause.PAUSE_FILENAME);
  // 1. No file at all ⇒ not paused.
  assert.deepEqual(await pause.refreshReplicaPause({ dataDir: dir }), { paused: false, reason: '', at: 0 });
  // 2. An explicit paused file ⇒ paused, with its reason and timestamp; the sync cache agrees.
  fs.writeFileSync(pauseFile, JSON.stringify({ paused: true, reason: 'metered relay', at: 1700000000123 }));
  assert.deepEqual(await pause.refreshReplicaPause({ dataDir: dir }), { paused: true, reason: 'metered relay', at: 1700000000123 });
  assert.deepEqual(pause.replicaPauseState(), { paused: true, reason: 'metered relay', at: 1700000000123 }, 'the cache matches the refresh');
  // 3. A well-formed object whose `paused` is NOT exactly true is "not paused" (the default) and is
  //    NOT reported as garbled — only an unparsable/non-object file is.
  const warnings = [];
  fs.writeFileSync(pauseFile, JSON.stringify({ paused: 'yes', reason: 'x', at: 5 }));
  assert.deepEqual(await pause.refreshReplicaPause({ dataDir: dir, warn: (m) => warnings.push(m) }), { paused: false, reason: 'x', at: 5 });
  assert.equal(warnings.length, 0, 'a well-formed object with paused !== true is not garbled');
  // 4. Invalid JSON ⇒ not paused, reported ONCE across repeated reads of the SAME content.
  fs.writeFileSync(pauseFile, '{ not json');
  assert.equal((await pause.refreshReplicaPause({ dataDir: dir, warn: (m) => warnings.push(m) })).paused, false);
  assert.equal((await pause.refreshReplicaPause({ dataDir: dir, warn: (m) => warnings.push(m) })).paused, false);
  assert.equal(warnings.length, 1, 'a garbled pause file warns exactly once per distinct content');
  assert.match(warnings[0], /box-replica/, 'the warning names its module');
  // 5. Non-object JSON values are garbled too: an array, a string, a number, null, and the booleans.
  for (const bad of ['[1,2]', '"paused"', '7', 'null', 'true', '0']) {
    fs.writeFileSync(pauseFile, bad);
    assert.equal((await pause.refreshReplicaPause({ dataDir: dir })).paused, false, `${bad} is not a pause`);
  }
  // 6. An OBJECT with a non-true `paused` is a valid "not paused", not a warning: `{}` and `{"paused":1}`.
  for (const obj of ['{}', '{"paused":1}', '{"paused":null}']) {
    fs.writeFileSync(pauseFile, obj);
    assert.equal((await pause.refreshReplicaPause({ dataDir: dir })).paused, false, `${obj} is not a pause`);
  }
  // 7. FAILURE PATH of the read: a DIRECTORY where the file should be (EISDIR) ⇒ not paused, never a throw.
  const dirAsFile = emptyDataDir();
  fs.mkdirSync(path.join(dirAsFile, pause.PAUSE_FILENAME));
  assert.deepEqual(await pause.refreshReplicaPause({ dataDir: dirAsFile }), { paused: false, reason: '', at: 0 });
});

test('writeReplicaPause persists atomically (tmp+rename), publishes to the cache at once, and a write failure rejects', async () => {
  pause._resetReplicaPauseForTests();
  const dir = emptyDataDir();
  const written = await pause.writeReplicaPause({ dataDir: dir, paused: true, reason: 'metered relay', now: 1700000000456 });
  assert.deepEqual(written, { paused: true, reason: 'metered relay', at: 1700000000456 });
  // The write publishes to the synchronous cache IMMEDIATELY, without needing a refresh read.
  assert.deepEqual(pause.replicaPauseState(), written, 'the write is visible to the sync cache at once');
  // The on-disk shape is the documented one, and the tmp file was renamed away (never left behind).
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, pause.PAUSE_FILENAME), 'utf8')), written);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('.tmp')), [], 'no temp file survives the rename');
  // A fresh async read round-trips the same state.
  assert.deepEqual(await pause.refreshReplicaPause({ dataDir: dir }), written, 'the write round-trips through a fresh read');
  // An absent `now` stamps the wall clock; `paused: false` is an explicit unpause.
  const cleared = await pause.writeReplicaPause({ dataDir: dir, paused: false });
  assert.equal(cleared.paused, false);
  assert.equal(cleared.reason, '');
  assert.ok(cleared.at > 0, 'the absent clock falls back to the wall clock');
  assert.equal(pause.replicaPauseState().paused, false);
  // FAILURE PATH of the write seam: the "data dir" is a FILE, so mkdir/write cannot succeed and the
  // caller must see a rejection — never a silent success for a pause that did not persist.
  const fileAsDir = path.join(dir, 'not-a-dir');
  fs.writeFileSync(fileAsDir, 'x');
  await assert.rejects(() => pause.writeReplicaPause({ dataDir: fileAsDir, paused: true }), 'a write that cannot persist rejects');
});

test('the replica gate honours BOTH the env flag and the cached pause state', async () => {
  pause._resetReplicaPauseForTests();
  const saved = process.env.MEMDA_BOX_DB_REPLICA;
  const dir = emptyDataDir();
  const pauseFile = path.join(dir, pause.PAUSE_FILENAME);
  try {
    // No pause file, env on ⇒ enabled.
    delete process.env.MEMDA_BOX_DB_REPLICA;
    await pause.refreshReplicaPause({ dataDir: dir });
    assert.equal(replicaPassEnabled(), true);
    // Paused file, env still on (unset = the default ON) ⇒ DISABLED, without an env change or a restart.
    fs.writeFileSync(pauseFile, JSON.stringify({ paused: true, reason: 'relay', at: 1 }));
    await pause.refreshReplicaPause({ dataDir: dir });
    assert.equal(replicaPassEnabled(), false);
    // Garbled file ⇒ enabled — the pause never invents a "pause" out of an unreadable file.
    fs.writeFileSync(pauseFile, 'not json');
    await pause.refreshReplicaPause({ dataDir: dir });
    assert.equal(replicaPassEnabled(), true);
    // Env OFF ⇒ disabled regardless of the pause state, even an explicit unpause.
    fs.writeFileSync(pauseFile, JSON.stringify({ paused: false, reason: '', at: 2 }));
    await pause.refreshReplicaPause({ dataDir: dir });
    process.env.MEMDA_BOX_DB_REPLICA = '0';
    assert.equal(replicaPassEnabled(), false);
  } finally {
    if (saved === undefined) delete process.env.MEMDA_BOX_DB_REPLICA;
    else process.env.MEMDA_BOX_DB_REPLICA = saved;
  }
});

test("the refresh timer is unref'd and stoppable, and the cache reader stays synchronous", async () => {
  pause._resetReplicaPauseForTests();
  const dir = emptyDataDir();
  const timer = pause.startReplicaPauseTimer();
  assert.equal(typeof timer.unref, 'function');
  assert.equal(timer.hasRef(), false, "the refresh timer must be unref'd so it never holds the process open");
  // An explicit refresh publishes to the synchronous cache reader (no filesystem call on the read path).
  fs.writeFileSync(path.join(dir, pause.PAUSE_FILENAME), JSON.stringify({ paused: true, reason: 'r', at: 9 }));
  await pause.refreshReplicaPause({ dataDir: dir });
  assert.deepEqual(pause.replicaPauseState(), { paused: true, reason: 'r', at: 9 });
  // Stopping is idempotent and a stopped timer can be started again (all unref'd).
  pause.stopReplicaPauseTimer();
  pause.stopReplicaPauseTimer();
  const timer2 = pause.startReplicaPauseTimer();
  assert.notEqual(timer2, timer, 'a stopped timer can be restarted');
  assert.equal(timer2.hasRef(), false);
  pause.stopReplicaPauseTimer();
});

/** A request bearing `auth` (default: this box's own loopback owner). */
function apiReq(auth = { authenticated: true, isLoopback: true, source: 'loopback' }) {
  return { ctmAuth: auth };
}

test('the owner pause route round-trips POST → GET and refuses a non-boolean body', async () => {
  pause._resetReplicaPauseForTests();
  const dir = emptyDataDir();
  const sent = [];
  let pendingBody = {};
  boxReplicaApi.configure({
    dataDir: dir,
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
    readJsonRequestBody: async () => pendingBody,
  });
  try {
    // GET before any pause.
    await boxReplicaApi.handlePauseGet(apiReq(), {});
    assert.deepEqual(sent.pop(), { status: 200, payload: { ok: true, paused: false, reason: '', at: 0 } });
    // POST pauses.
    pendingBody = { paused: true, reason: 'metered relay' };
    await boxReplicaApi.handlePausePost(apiReq(), {});
    const posted = sent.pop();
    assert.equal(posted.status, 200);
    assert.equal(posted.payload.paused, true);
    assert.equal(posted.payload.reason, 'metered relay');
    assert.ok(posted.payload.at > 0);
    // GET reads the same state back from the file.
    await boxReplicaApi.handlePauseGet(apiReq(), {});
    assert.deepEqual(sent.pop().payload, { ok: true, paused: true, reason: 'metered relay', at: posted.payload.at });
    // A NON-BOOLEAN `paused` is refused 400 and changes nothing (no silent coercion).
    pendingBody = { paused: 'true' };
    await boxReplicaApi.handlePausePost(apiReq(), {});
    assert.deepEqual(sent.pop(), { status: 400, payload: { ok: false, error: 'invalid_body' } });
    assert.equal(pause.replicaPauseState().paused, true, 'the refused body changed nothing');
    // An owner PRINCIPAL (a paired owner device, not loopback) is admitted too; POST unpauses to ''.
    pendingBody = { paused: false };
    await boxReplicaApi.handlePausePost(apiReq({ authenticated: true, isLoopback: false, source: 'device-token' }), {});
    assert.equal(sent.pop().payload.paused, false);
  } finally {
    boxReplicaApi._resetBoxReplicaApiForTests();
  }
});

test('the pause route is owner-only — a non-owner caller is refused 403 on GET and POST', async () => {
  pause._resetReplicaPauseForTests();
  const dir = emptyDataDir();
  const sent = [];
  let bodies = 0;
  boxReplicaApi.configure({
    dataDir: dir,
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
    readJsonRequestBody: async () => { bodies += 1; return { paused: true }; },
  });
  const stranger = { authenticated: false, isLoopback: false, source: 'peer-via-phone-ingress' };
  try {
    await boxReplicaApi.handlePauseGet(apiReq(stranger), {});
    assert.deepEqual(sent.pop(), { status: 403, payload: { ok: false, error: 'owner_only' } });
    await boxReplicaApi.handlePausePost(apiReq(stranger), {});
    assert.deepEqual(sent.pop(), { status: 403, payload: { ok: false, error: 'owner_only' } });
    assert.equal(bodies, 0, 'a refused POST never even reads the body');
    assert.equal(fs.existsSync(path.join(dir, pause.PAUSE_FILENAME)), false, 'a refused POST writes nothing');
    // No auth object at all is refused the same way.
    await boxReplicaApi.handlePausePost({}, {});
    assert.deepEqual(sent.pop(), { status: 403, payload: { ok: false, error: 'owner_only' } });
  } finally {
    boxReplicaApi._resetBoxReplicaApiForTests();
  }
});

test('pauseFileFor resolves under the data dir and replicaPauseState returns a defensive copy', async () => {
  pause._resetReplicaPauseForTests();
  const dir = emptyDataDir();
  assert.equal(pause.pauseFileFor({ dataDir: dir }), path.join(dir, 'box-replica-pause.json'));
  await pause.refreshReplicaPause({ dataDir: dir });
  assert.deepEqual(pause.replicaPauseState(), { paused: false, reason: '', at: 0 });
  fs.writeFileSync(path.join(dir, pause.PAUSE_FILENAME), JSON.stringify({ paused: true, reason: 'r', at: 9 }));
  await pause.refreshReplicaPause({ dataDir: dir });
  const state = pause.replicaPauseState();
  assert.deepEqual(state, { paused: true, reason: 'r', at: 9 });
  // A caller mutating the returned object must not corrupt the cache.
  state.paused = false;
  assert.equal(pause.replicaPauseState().paused, true, 'replicaPauseState returns a copy, not the cache itself');
});

test('a 404 from the (undeployed) coordinator route surfaces as failed/route_missing, never a crash', async () => {
  const dir = tmpDir();
  buildSourceDb(dir, { rows: 100 });
  // The real production transport, dialing a fetch that answers 404 for every route (the coordinator
  // route is not deployed yet).
  const transport = createReplicaTransport({
    url: 'http://127.0.0.1:9',
    token: 'pool-token',
    peerId: 'peer-test',
    fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
  });
  const result = await runReplicaPass({ dbName: 'core.db', dataDir: dir, transport });
  assert.equal(result.outcome, 'failed');
  assert.equal(result.errorCode, 'route_missing');
});

/** A coordinator fake whose one chosen call throws: the box's mid-pass fault path. */
function throwingTransport(op, code) {
  const ok = { begin: async () => ({ slot: 'new', pass_id: 'p-1', group_hashes: [], page_count: 0 }), groups: async () => ({ page_hashes: {} }), pages: async () => ({ ok: true }), commit: async () => ({ outcome: 'applied', error_code: '' }) };
  return {
    ...ok,
    [op]: async () => { throw Object.assign(new Error(`${op} failed`), code ? { code } : {}); },
  };
}

test('a transport fault between begin and commit is a failed pass naming the error', async () => {
  const dir = tmpDir();
  buildSourceDb(dir, { rows: 400 });

  // A throw on the FIRST pages call: the pass must report `failed` with the dial code, never a silent
  // success, and the carried `state` must name the same outcome/error in the coordinator ledger's
  // vocabulary (snake_case `error_code`).
  const faulted = await runReplicaPass({ dbName: 'core.db', dataDir: dir, transport: throwingTransport('pages', 'dial_failed') });
  assert.equal(faulted.outcome, 'failed');
  assert.equal(faulted.errorCode, 'dial_failed');
  assert.deepEqual(faulted.state, { outcome: 'failed', error_code: 'dial_failed' });

  // A throw with no `code` degrades to the module's own code, still carried.
  const generic = await runReplicaPass({ dbName: 'core.db', dataDir: dir, transport: throwingTransport('pages', '') });
  assert.equal(generic.outcome, 'failed');
  assert.equal(generic.errorCode, 'replica_error');
  assert.deepEqual(generic.state, { outcome: 'failed', error_code: 'replica_error' });

  // …and the worker round carries the state through its per-db outcome row (the `pass` message payload).
  const { runBoxReplicaRound } = require('../workers/box-replica-worker');
  const outcomes = await runBoxReplicaRound({ dataDir: dir, dbs: ['core.db'], transport: throwingTransport('pages', 'dial_failed'), nowMs: () => 7 });
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].outcome, 'failed');
  assert.equal(outcomes[0].errorCode, 'dial_failed');
  assert.deepEqual(outcomes[0].state, { outcome: 'failed', error_code: 'dial_failed' });
});

test('a coordinator refusal is a refused pass naming the error in the ledger vocabulary', async () => {
  const dir = tmpDir();
  buildSourceDb(dir, { rows: 400 });

  const commitRefused = { ...throwingTransport('pages', ''), pages: async () => ({ ok: true }), commit: async () => ({ outcome: 'refused', error_code: 'quick_check_failed' }) };
  const refused = await runReplicaPass({ dbName: 'core.db', dataDir: dir, transport: commitRefused });
  assert.equal(refused.outcome, 'refused');
  assert.deepEqual(refused.state, { outcome: 'refused', error_code: 'quick_check_failed' });

  const beginRefused = { begin: async () => ({ slot: 'refused', error_code: 'disk_low' }), groups: async () => ({}), pages: async () => ({}), commit: async () => ({}) };
  const refusedAtBegin = await runReplicaPass({ dbName: 'core.db', dataDir: dir, transport: beginRefused });
  assert.equal(refusedAtBegin.outcome, 'refused');
  assert.deepEqual(refusedAtBegin.state, { outcome: 'refused', error_code: 'disk_low' });
});

test('the module publishes the replica constants', () => {
  assert.deepEqual([...boxReplica.REPLICA_DBS], ['core.db', 'task-manager.db', 'memda-brain.db', 'usage.db', 'telemetry.db']);
  assert.equal(boxReplica.GROUP_PAGES, 256);
  assert.equal(boxReplica.PASS_INTERVAL_MS, 10 * 60 * 1000);
  assert.equal(boxReplica.MAX_BODY_BYTES, 2 * 1024 * 1024);
});

// A Worker stand-in (the scheduler's `WorkerClass` seam): it records construction and exposes the
// message/exit handlers it registers, so `lib/box-replica-client.js`'s gate, spawn and outcome-ring
// paths run with NO real thread. `ref.instance` is the single constructed worker; `ref.posted` collects
// every `postMessage` the client sends back (the per-round fresh-target reply).
function spyWorkerFactory(ref) {
  return class SpyWorker {
    constructor(file, options) {
      ref.count += 1; ref.file = file; ref.options = options; ref.handlers = {}; ref.posted = []; ref.instance = this;
    }
    on(event, fn) { (ref.handlers[event] = ref.handlers[event] || []).push(fn); return this; }
    unref() { ref.unrefd = true; }
    terminate() { ref.terminated = true; }
    postMessage(message) { ref.posted.push(message); return this; }
  };
}

test('the scheduler gate: flag off / no population / self is the coordinator starts no worker', () => {
  const { evaluateBoxReplicaGate, startBoxReplica } = require('../lib/box-replica-client');
  // PURE gate: every "do not run" verdict, then the one "run".
  assert.deepEqual(evaluateBoxReplicaGate({ enabled: () => false }), { run: false, reason: 'flag_off' });
  assert.equal(evaluateBoxReplicaGate({ enabled: () => true, configuration: () => null }).reason, 'no_population');
  assert.equal(evaluateBoxReplicaGate({ enabled: () => true, configuration: () => ({ configured: true, assignment: { coordinatorIds: [] } }) }).reason, 'no_coordinator');
  assert.equal(evaluateBoxReplicaGate({ enabled: () => true, configuration: () => ({ configured: true, assignment: { coordinatorIds: ['me'] } }), selfId: () => 'me' }).reason, 'self_is_coordinator');
  assert.equal(evaluateBoxReplicaGate({ enabled: () => true, configuration: () => ({ configured: true, assignment: { coordinatorIds: ['coord'] } }), selfId: () => 'me' }).run, true);

  // THROUGH startBoxReplica: a not-run gate, and a run-gate-with-no-target, both start no worker.
  const ref = { count: 0 };
  const SpyWorker = spyWorkerFactory(ref);
  const off = startBoxReplica({ dataDir: '/tmp/none', gate: () => ({ run: false, reason: 'flag_off' }), getTarget: () => ({ url: 'http://coord', token: 't', peerId: 'me' }), WorkerClass: SpyWorker, log: () => {} });
  assert.equal(off.started, false);
  assert.equal(off.reason, 'flag_off');
  const noTarget = startBoxReplica({ dataDir: '/tmp/none', gate: () => ({ run: true, reason: 'ok' }), getTarget: () => null, WorkerClass: SpyWorker, log: () => {} });
  assert.equal(noTarget.started, false);
  assert.equal(noTarget.reason, 'no_target');
  assert.equal(ref.count, 0, 'no worker is constructed for a not-started verdict');
});

test('the scheduler spawns the worker off-thread with plain data and records its pass outcomes', () => {
  const { startBoxReplica, MAX_OUTCOMES } = require('../lib/box-replica-client');
  assert.equal(MAX_OUTCOMES, 50);
  const ref = { count: 0 };
  const SpyWorker = spyWorkerFactory(ref);
  const handle = startBoxReplica({
    dataDir: '/tmp/data',
    dbs: ['core.db'],
    intervalMs: 1234,
    gate: () => ({ run: true, reason: 'ok' }),
    getTarget: () => ({ url: 'http://coord', token: 'tok', peerId: 'me' }),
    WorkerClass: SpyWorker,
    log: () => {},
  });
  assert.equal(handle.started, true);
  assert.equal(ref.count, 1, 'exactly one worker');
  assert.match(ref.file, /workers[\\/]box-replica-worker\.js$/, 'the worker script path');
  // workerData is plain data (structured-cloneable): strings + the db-name list + the target object.
  assert.deepEqual(Object.keys(ref.options.workerData).sort(), ['dataDir', 'dbs', 'intervalMs', 'target']);
  assert.equal(ref.options.workerData.dataDir, '/tmp/data');
  assert.deepEqual(ref.options.workerData.dbs, ['core.db']);
  assert.equal(ref.options.workerData.intervalMs, 1234);
  // The target crosses as plain data: the ordered candidates + the pin row + this box's identity.
  assert.deepEqual(ref.options.workerData.target, {
    url: 'http://coord', candidates: [], row: null, token: 'tok', peerId: 'me', boxUuid: '', instanceId: 'me',
  });
  assert.equal(ref.unrefd, true, 'the long-lived worker never pins the event loop');

  const emit = (message) => { for (const fn of ref.handlers.message || []) fn(message); };
  emit({ type: 'pass', dbName: 'core.db', outcome: 'applied', pagesSent: 3, bytesSent: 30, snapshotSha: 'a'.repeat(64), errorCode: '', at: 1 });
  emit({ type: 'pass', dbName: 'core.db', outcome: 'unchanged', pagesSent: 0, bytesSent: 0, snapshotSha: 'a'.repeat(64), errorCode: '', at: 2 });
  // A failed pass message carries `state`; the ring keeps it, so a status read sees the same outcome the
  // coordinator ledger would (the box has no route that writes that row).
  emit({ type: 'pass', dbName: 'core.db', outcome: 'failed', pagesSent: 0, bytesSent: 0, snapshotSha: null, errorCode: 'dial_failed', at: 3, state: { outcome: 'failed', error_code: 'dial_failed' } });
  const ring = handle.lastOutcomes();
  assert.equal(ring.length, 3, 'one outcome per pass message');
  assert.deepEqual(ring.map((o) => o.outcome), ['applied', 'unchanged', 'failed']);
  assert.equal(ring[0].pagesSent, 3);
  assert.deepEqual(ring[2].state, { outcome: 'failed', error_code: 'dial_failed' }, 'the failed pass keeps its ledger-vocabulary state');
  assert.equal(ring[0].state, null, 'a clean pass carries no failure state');

  handle.stop();
  assert.equal(ref.terminated, true, 'stop() terminates the worker');
});

test('the scheduler re-resolves the target on a need_target message and logs a code-0 exit', () => {
  const { startBoxReplica } = require('../lib/box-replica-client');
  const ref = { count: 0 };
  const SpyWorker = spyWorkerFactory(ref);
  const logs = [];
  // A target reader that changes between calls: the SECOND resolution must reach the worker.
  let n = 0;
  const handle = startBoxReplica({
    dataDir: '/tmp/data',
    dbs: ['core.db'],
    intervalMs: 1234,
    gate: () => ({ run: true, reason: 'ok' }),
    getTarget: () => {
      n += 1;
      return { url: `http://coord-${n}`, candidates: [{ kind: 'lan', url: `https://lan-${n}.test:3556` }], token: 'tok', peerId: 'me' };
    },
    WorkerClass: SpyWorker,
    log: (line) => logs.push(line),
  });
  assert.equal(handle.started, true);
  assert.equal(ref.posted.length, 0, 'nothing is pushed before the worker asks');
  assert.equal(n, 1, 'the boot target is resolved once');

  const emit = (message) => { for (const fn of ref.handlers.message || []) fn(message); };
  emit({ type: 'need_target' });
  assert.equal(n, 2, 'the worker asked for a fresh target');
  assert.equal(ref.posted.length, 1, 'exactly one fresh-target reply');
  assert.equal(ref.posted[0].type, 'target');
  assert.equal(ref.posted[0].target.candidates[0].url, 'https://lan-2.test:3556', 'the refreshed LAN candidate is what the worker gets');

  // A code-0 worker exit must be logged, not swallowed.
  for (const fn of ref.handlers.exit || []) fn(0);
  assert.ok(logs.some((line) => /worker exited with code 0/.test(line)), 'a code-0 exit is logged');
  // …and NOT logged once stop() is already in flight.
  const before = logs.length;
  handle.stop();
  for (const fn of ref.handlers.exit || []) fn(0);
  assert.equal(logs.length, before, 'a stop()-driven exit is not logged');
});

test('a worker that exits is respawned after a backoff, and stop() cancels a pending respawn', () => {
  const { startBoxReplica } = require('../lib/box-replica-client');
  const ref = { count: 0 };
  const SpyWorker = spyWorkerFactory(ref);
  const logs = [];
  // An injected timer: the test fires the backoff by hand and asserts it is never a tight loop.
  const timers = [];
  const setTimeoutFn = (fn, ms) => { const t = { fn, ms, unref() { return this; } }; timers.push(t); return t; };
  const clearTimeoutFn = (t) => { if (t) t.cleared = true; };

  const handle = startBoxReplica({
    dataDir: '/tmp/data',
    dbs: ['core.db'],
    intervalMs: 60000,
    gate: () => ({ run: true, reason: 'ok' }),
    getTarget: () => ({ url: 'http://coord', token: 'tok', peerId: 'me' }),
    WorkerClass: SpyWorker,
    setTimeoutFn,
    clearTimeoutFn,
    log: (line) => logs.push(line),
  });
  assert.equal(ref.count, 1);
  assert.equal(timers.length, 0, 'no respawn is scheduled while the worker is alive');

  // The worker dies (an OOM reports as exit code 1). The client logs the exit AND schedules a respawn
  // — never a tight loop — but constructs nothing until the backoff elapses.
  const first = ref.instance;
  for (const fn of ref.handlers.exit || []) fn(1);
  assert.ok(logs.some((line) => /worker exited with code 1/.test(line)), 'the exit is logged');
  assert.ok(logs.some((line) => /respawn/i.test(line)), 'the respawn is logged');
  assert.equal(timers.length, 1, 'exactly one respawn timer');
  assert.ok(timers[0].ms >= 30000, `the backoff is not a tight loop (${timers[0].ms} ms)`);
  assert.equal(ref.count, 1, 'nothing is constructed until the backoff elapses');

  // The backoff elapses: a fresh worker is constructed.
  timers[0].fn();
  assert.equal(ref.count, 2, 'a new worker is constructed after the backoff');
  assert.notEqual(ref.instance, first, 'and it is a different worker');

  // The replacement's handlers are wired: it can still ask for a fresh target and be answered.
  const emit = (message) => { for (const fn of ref.handlers.message || []) fn(message); };
  emit({ type: 'need_target' });
  assert.equal(ref.posted.length, 1, 'the respawned worker gets a fresh-target reply');
  assert.equal(ref.posted[0].type, 'target');
  assert.equal(ref.posted[0].target.url, 'http://coord');

  // A second death schedules a *bounded* respawn (never more than the pass interval).
  for (const fn of ref.handlers.exit || []) fn(1);
  assert.equal(timers.length, 2, 'a second exit schedules a second respawn');
  assert.ok(timers[1].ms >= timers[0].ms && timers[1].ms <= 10 * 60 * 1000, `the backoff grows but stays bounded (${timers[1].ms} ms)`);

  // stop() terminates the live worker and cancels the pending respawn: firing the stale timer is inert.
  const countAfterStop = ref.count;
  handle.stop();
  assert.equal(ref.terminated, true, 'stop() terminates the worker');
  timers[1].fn();
  assert.equal(ref.count, countAfterStop, 'stop() cancels the pending respawn');

  // An exit arriving after stop() is neither logged nor respawned.
  const logsBefore = logs.length;
  for (const fn of ref.handlers.exit || []) fn(1);
  assert.equal(logs.length, logsBefore, 'a stop()-driven exit is not logged');
  assert.equal(ref.count, countAfterStop, 'and never respawns');
});

test('a respawn whose construction throws is logged, and stop() before any exit starts nothing', () => {
  const { startBoxReplica } = require('../lib/box-replica-client');
  const ref = { count: 0 };
  const SpyWorker = spyWorkerFactory(ref);
  const logs = [];
  const timers = [];
  let constructions = 0;
  // A WorkerClass that constructs once, then throws on the respawn.
  class FlakyWorker extends SpyWorker {
    constructor(file, options) {
      constructions += 1;
      if (constructions === 2) throw new Error('boom');
      super(file, options);
    }
  }
  startBoxReplica({
    dataDir: '/tmp/data',
    dbs: ['core.db'],
    intervalMs: 60000,
    gate: () => ({ run: true, reason: 'ok' }),
    getTarget: () => ({ url: 'http://coord', token: 'tok', peerId: 'me' }),
    WorkerClass: FlakyWorker,
    setTimeoutFn: (fn, ms) => { const t = { fn, ms, unref() { return this; } }; timers.push(t); return t; },
    clearTimeoutFn: () => {},
    log: (line) => logs.push(line),
  });
  assert.equal(ref.count, 1);
  for (const fn of ref.handlers.exit || []) fn(1);
  assert.equal(timers.length, 1, 'the death scheduled one respawn');
  timers[0].fn();
  // The constructor threw: the failure is logged and nothing loops (a spawn is never retried from here).
  assert.ok(logs.some((line) => /worker respawn failed: boom/.test(line)), 'a failed respawn is logged');
  assert.equal(timers.length, 1, 'a failed respawn schedules no further timer');

  // stop() before any exit: terminate is called and no respawn timer is ever scheduled.
  const ref2 = { count: 0 };
  const SpyWorker2 = spyWorkerFactory(ref2);
  const timers2 = [];
  const handle2 = startBoxReplica({
    dataDir: '/tmp/data',
    dbs: ['core.db'],
    gate: () => ({ run: true, reason: 'ok' }),
    getTarget: () => ({ url: 'http://coord', token: 'tok', peerId: 'me' }),
    WorkerClass: SpyWorker2,
    setTimeoutFn: (fn, ms) => { const t = { fn, ms, unref() { return this; } }; timers2.push(t); return t; },
    clearTimeoutFn: () => {},
    log: () => {},
  });
  handle2.stop();
  assert.equal(ref2.terminated, true, 'stop() terminates the live worker');
  assert.equal(timers2.length, 0, 'stop() before any exit schedules no respawn');
});

test('a worker that cannot be constructed returns a not-started handle (spawn_failed)', () => {
  const { startBoxReplica } = require('../lib/box-replica-client');
  class ThrowingWorker { constructor() { throw new Error('nope'); } }
  const logs = [];
  const handle = startBoxReplica({
    dataDir: '/tmp/data',
    dbs: ['core.db'],
    gate: () => ({ run: true, reason: 'ok' }),
    getTarget: () => ({ url: 'http://coord', token: 'tok', peerId: 'me' }),
    WorkerClass: ThrowingWorker,
    log: (line) => logs.push(line),
  });
  assert.equal(handle.started, false);
  assert.equal(handle.reason, 'spawn_failed');
  assert.ok(logs.some((line) => /worker start failed: nope/.test(line)), 'the spawn fault is logged');
  assert.doesNotThrow(() => handle.stop(), 'a not-started handle still stops cleanly');
});

test('the worker module runs one round against a fake transport when required on the main thread', async () => {
  // With no `parentPort` (a require, not a Worker) the module auto-starts nothing; its exported round
  // is driven directly against the in-memory fake coordinator, no thread.
  const { runBoxReplicaRound } = require('../workers/box-replica-worker');
  const dir = tmpDir();
  buildSourceDb(dir, { dbName: 'core.db', rows: 200 });
  const fake = makeFakeCoordinator({ dir });
  const outcomes = await runBoxReplicaRound({ dataDir: dir, dbs: ['core.db', 'task-manager.db'], transport: fake, nowMs: () => 42 });
  assert.equal(outcomes.length, 1, 'only the db file that exists is passed');
  assert.equal(outcomes[0].dbName, 'core.db');
  assert.equal(outcomes[0].outcome, 'applied');
  assert.equal(outcomes[0].at, 42);
  assert.equal(fs.existsSync(path.join(dir, STAGING_DIR, 'core.db')), false, 'the transient staging copy is removed after the pass');
});
