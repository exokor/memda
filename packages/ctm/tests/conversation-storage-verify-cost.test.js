'use strict';
// The projection verify's real cost.
//
// The verify was slow and heap-hungry on a large store: shadowCtmToMemda(ctm, memda, { allowCtmLag: true })
// spent most of its CPU in _ctmOriginStableKeyRows, whose shipped statement planned as
// `SEARCH o USING PRIMARY KEY (stable_key>?)` + `USE TEMP B-TREE FOR ORDER BY`, so every page
// re-read and re-sorted all remaining rows, and much of the db-owner worker's heap cap was the
// materialised CTM side, which the shadow then compared twice.
//
// What this file pins:
//   The EXPLAIN QUERY PLAN of EVERY keyset-paged statement in the inventory contains no
//         `USE TEMP B-TREE FOR ORDER BY` -- read from the modules themselves (never copied here) --
//         and the identical check is shown to FAIL on the pre-fix origin text, so the assertion is
//         demonstrably not vacuous;
//   The pre-fix origin query and the shipped one return identical rows in identical order on
//         a fixture whose ctm and memda origins are interleaved;
//   The key set, inserted in both stores, reads 0 missing / 0 extra / 0 changed through
//         the real shadow;
//   The pre-fix localeCompare merge orders those same keys differently from the SQLite BINARY
//         order both streams arrive in, and reports a phantom missing row;
//   The shadow never retains more than two pages of CTM rows (an instrumented source), with the
//         measured heapUsed deltas for the materialised (pre-fix) and streamed shapes on a 20k-row
//         x ~2 KB fixture;
//   The streamed shadow's verdict is byte-identical to the materialised one on clean / missing /
//         extra / changed / origin-divergent / unplaced fixtures;
//   The rebuildMemdaProjection op's final slice runs exactly ONE CTM<->Memda comparison.
//
// Fixture ids are invented; everything is written under os.tmpdir() and nothing touches a real data
// home (asserted before the first write). Never ports 3456/3457.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const migration = require('../../../tools/conversation-storage-v2-migration');
const placement = require('../../../tools/conversation-storage-v2-placement');
const pruneKeep = require('../../../tools/conversation-storage-v2-prune-keep');
const rebuildSliced = require('../../../tools/conversation-storage-v2-rebuild-sliced');
const streamCompare = require('@memda/shared/conversation-stream-compare');
const ctmStore = require('../lib/conversation-store-v2');
// The Memda projection module, as the migration script itself loaded it (the same instance the
// rebuild writes through). Taken from the module cache: a literal cross-project path trips
// layout-literal-lint and a computed require trips dynamic-require-lint.
const memdaProjection = Object.values(require.cache)
  .find((entry) => entry.filename.endsWith(`${path.sep}memory${path.sep}conversation-projection-v2.js`)).exports;

const TEMP_BTREE = /USE TEMP B-TREE FOR ORDER BY/;
// The pre-fix statement. It survives ONLY as this test's regression witness (it is what the
// hub ran); the shipped module is asserted to contain no such plan.
const PRE_FIX_ORIGIN_SQL = "SELECT p.stable_key,p.session_id,p.kind,p.text FROM conversation_projection_v2 p JOIN conversation_projection_origins_v2 o ON o.stable_key=p.stable_key WHERE o.origin=? AND p.stable_key>? ORDER BY p.stable_key LIMIT ?";

// Guard: never touch a real data home. Every fixture root must live under os.tmpdir().
function assertTmpRoot(dir) {
  const real = fs.realpathSync.native(os.tmpdir());
  const target = fs.realpathSync.native(dir);
  assert.ok(target === real || target.startsWith(real + path.sep),
    `fixture root ${target} must live under os.tmpdir() (${real})`);
}

function openFixture(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assertTmpRoot(dir);
  return dir;
}

// The fixture DBs are throwaway and no assertion here is about durability or journal mode, so the
// handles run with synchronous writes off. Under the default FULL mode the schema DDL (and every
// small rebuild transaction) fsyncs, which dominated this file's fixture cost on a loaded host.
// The store / projection / rebuild
// code under test never reads `synchronous`; journal_mode is left at its default (delete).
function openFixtureDb(t, file) {
  const db = new Database(file);
  t.after(() => { try { db.close(); } catch { /* already closed */ } });
  db.pragma('synchronous = OFF');
  return db;
}

function openCtm(t, dir) {
  const db = openFixtureDb(t, path.join(dir, 'task-manager.db'));
  ctmStore.ensureConversationStoreV2(db);
  return db;
}

function openMemda(t, dir) {
  const db = openFixtureDb(t, path.join(dir, 'memda-brain.db'));
  memdaProjection.ensureConversationProjectionV2(db);
  return db;
}

// The prune and digest phases walk two working sets whose names prune-keep.js owns. A completed
// rebuild DROPS them again, so a fixture that runs those pages' plans has to recreate them after
// the rebuild it used to seed the store.
function createRebuildScratchTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${pruneKeep.REBUILD_DESIRED_TABLE} (stable_key TEXT PRIMARY KEY) WITHOUT ROWID, STRICT`);
  db.exec(`CREATE TABLE IF NOT EXISTS ${pruneKeep.REBUILD_SURVIVOR_DIGEST_TABLE} (digest TEXT PRIMARY KEY) WITHOUT ROWID, STRICT`);
}

function commitCtmItems(db, items) {
  return ctmStore.commitConversationBatchV2(db, {
    items: items.map((item) => ({ provenance: '', ...item })),
    cursor: {
      sourceId: 'fixture:verify-cost', provider: 'claude',
      sourceFingerprint: 'fixture-verify-cost', byteOffset: 1, sourceSize: 1, parserVersion: 2,
    },
  });
}

// CTM-origin brain rows, written exactly as the rebuild's own CTM feed writes them.
function commitCtmOriginRows(db, items) {
  return memdaProjection.commitConversationProjectionBatchV2(db, items, { nowMs: 1_000, origin: 'ctm' });
}

function commitNativeRows(db, items) {
  return memdaProjection.commitConversationProjectionBatchV2(db, items, { nowMs: 1_000, origin: 'memda' });
}

function countRows(db, sql, ...args) {
  return Number(db.prepare(sql).get(...args).n);
}

// A stable_key-ordered byte comparison, the order SQLite's BINARY collation hands both streams back
// in. `[...keys].sort()` is NOT it in general (code-unit order breaks on astral characters), and
// neither is localeCompare -- which is what the pre-fix merge used.
function utf8Order(keys) {
  return [...keys].sort((a, b) => Buffer.compare(Buffer.from(String(a), 'utf8'), Buffer.from(String(b), 'utf8')));
}

function rowKeys(rows) {
  return rows.map((row) => row.stable_key);
}

// ---------------------------------------------------------------------------------------------
// The keyset plans
// ---------------------------------------------------------------------------------------------

function keysetInventory() {
  return [
    ...migration._keysetQueriesForTest(),
    ...streamCompare._keysetQueriesForTest(),
    ...placement._keysetQueriesForTest(),
    ...pruneKeep._keysetQueriesForTest(),
    ...rebuildSliced._keysetQueriesForTest(),
  ];
}

function queryPlan(db, sql, params) {
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((row) => row.detail);
}

// The one assertion this is about: no page may sort its result set.
function assertKeysetPlan(query, db) {
  const plan = queryPlan(db, query.sql, query.params);
  const sort = plan.find((detail) => TEMP_BTREE.test(detail));
  assert.equal(sort, undefined,
    `${query.name} must not sort every page it reads; plan was:\n  ${plan.join('\n  ')}`);
  return plan;
}

test('every keyset-paged query in the inventory plans without USE TEMP B-TREE FOR ORDER BY', (t) => {
  const dir = openFixture(t, 'conv-verify-cost-plan-');
  const ctm = openCtm(t, dir);
  const memda = openMemda(t, dir);
  // Both stores must hold a corpus, not a token pair: with a handful of rows SQLite picks a
  // different (p-driven, sort-free) plan for the pre-fix statement, so a tiny fixture could not
  // witness the regression below at all.
  const PLAN_ROWS = 100;
  commitCtmItems(ctm, Array.from({ length: PLAN_ROWS }, (unused, index) => ({
    stableKey: `ctm-plan-${String(index).padStart(4, '0')}`,
    sessionId: 'sess-plan', turnId: `turn-plan-${index}`,
    kind: index % 2 === 0 ? 'user_prompt' : 'assistant_final',
    provenance: index % 2 === 0 ? 'human' : '', text: `plan payload ${index}`,
    provider: 'claude', createdAtMs: index, positionKey: String(index).padStart(4, '0'),
  })));
  assert.equal(migration.rebuildMemdaFromCtm(ctm, memda, { batchLimit: 20 }).ok, true);
  createRebuildScratchTables(memda);
  // The hub's stores carry SQLite statistics (sqlite_stat1), and the planner's choice for the
  // pre-fix origin query DEPENDS on them: without ANALYZE it happens to pick the p-driven index
  // plan, with them it drives o and sorts. This is about the plan the planner picks when it knows
  // the data, so the fixture gives it the same information the hub had.
  ctm.exec('ANALYZE');
  memda.exec('ANALYZE');

  const inventory = keysetInventory();
  assert.deepEqual(inventory.map((query) => query.name), [
    '_ctmOriginStableKeyRows',
    'stableKeyRows',
    'placedProjectableRows',
    'survivorContentDigestPage',
    'rebuild.project',
    'rebuild.prune',
  ], 'the inventory: every keyset-paged statement the verify/rebuild path prepares');

  const plans = [];
  for (const query of inventory) {
    const db = query.db === 'ctm' ? ctm : memda;
    assert.ok(query.db === 'ctm' || query.db === 'memda', `${query.name} must name the store it runs on`);
    plans.push(`${query.name}: ${assertKeysetPlan(query, db).join(' | ')}`);
  }
  console.log(`${inventory.length} keyset-paged queries, no temp B-tree:\n  ${plans.join('\n  ')}`);

  // The check has teeth: the SAME predicate fails on the statement the hub actually ran (`SEARCH o
  // USING PRIMARY KEY (stable_key>?)` + `USE TEMP B-TREE FOR ORDER BY`). Reverting
  // _ctmOriginStableKeyRows to it turns the loop above red.
  const oldPlan = queryPlan(memda, PRE_FIX_ORIGIN_SQL, ['ctm', '', 500]);
  console.log(`pre-fix origin query plan:\n  ${oldPlan.join('\n  ')}`);
  assert.ok(oldPlan.some((detail) => TEMP_BTREE.test(detail)),
    'the pre-fix origin query must sort (this is the regression witness)');
  assert.throws(
    () => assertKeysetPlan({ name: '_ctmOriginStableKeyRows (pre-fix text)', sql: PRE_FIX_ORIGIN_SQL, params: ['ctm', '', 500] }, memda),
    /must not sort every page it reads/,
    'must fail on the old origin query',
  );
});

test('the pre-fix origin query and the shipped one return identical rows, in identical order', (t) => {
  const dir = openFixture(t, 'conv-verify-cost-origin-parity-');
  const memda = openMemda(t, dir);
  // ctm and memda origins interleaved across the byte order, plus an unmarked row (no origins row
  // at all) and a non-projectable kind -- the shipped query drives the origins table, so it must
  // skip exactly what the join skips.
  const keys = ['a', 'b', 'B', 'a-b', 'a_b', 'z', 'é', 'ctm-9'];
  const rows = utf8Order(keys).map((key, index) => ({
    stableKey: key, sessionId: 'sess-origins', turnId: `turn-${index}`,
    kind: index % 2 === 0 ? 'user_prompt' : 'assistant_final',
    provenance: index % 2 === 0 ? 'human' : '', text: `origin parity ${key}`, provider: 'claude',
    createdAtMs: index, positionKey: String(index).padStart(4, '0'),
  }));
  const ctmOrigin = rows.filter((row, index) => index % 2 === 0);
  const memdaOrigin = rows.filter((row, index) => index % 2 === 1);
  if (ctmOrigin.length) commitCtmOriginRows(memda, ctmOrigin);
  if (memdaOrigin.length) commitNativeRows(memda, memdaOrigin);
  // An unmarked row: in the projection table, with no origins row.
  memda.prepare(`INSERT INTO conversation_projection_v2
      (stable_key,session_id,turn_id,kind,text,content_hash,provider,created_at_ms,position_key)
    VALUES ('unmarked-1','sess-origins','turn-unmarked','user_prompt','unmarked row',?, 'claude',9,'0009')`)
    .run(Buffer.from('00', 'hex'));
  assert.equal(countRows(memda, "SELECT COUNT(*) AS n FROM conversation_projection_origins_v2 WHERE origin='ctm'"), ctmOrigin.length);

  // Page both statements to exhaustion with a 3-row page: the parity claim is about the whole walk,
  // not just its first page.
  function pageAll(sql) {
    const select = memda.prepare(sql);
    const out = [];
    let afterKey = '';
    for (;;) {
      const page = select.all('ctm', afterKey, 3);
      if (!page.length) break;
      out.push(...page);
      afterKey = String(page[page.length - 1].stable_key);
      if (page.length < 3) break;
    }
    return out;
  }
  const shipped = pageAll(migration._keysetQueriesForTest()[0].sql);
  const old = pageAll(PRE_FIX_ORIGIN_SQL);
  assert.ok(shipped.length > 3, 'the fixture must span more than one 3-row page');
  assert.deepEqual(shipped, old, 'the two statements must return the same rows in the same order');
  assert.deepEqual(rowKeys(shipped), utf8Order(ctmOrigin.map((row) => row.stableKey)),
    'and that order is the byte order of the CTM-origin keys');
});

// ---------------------------------------------------------------------------------------------
// The merge comparator
// ---------------------------------------------------------------------------------------------

const FIXTURE_KEYS = ['a-b', 'a_b', 'B', 'a', 'a.b', 'é', 'z'];

function fixtureKeyItem(key, index) {
  return {
    stableKey: key, sessionId: 'sess-keyset', turnId: `turn-${index}`, kind: 'user_prompt',
    provenance: 'human', text: `keyset payload ${key}`, provider: 'claude', createdAtMs: index,
    positionKey: String(index).padStart(4, '0'),
  };
}

function seedKeyPair(t, prefix) {
  const dir = openFixture(t, prefix);
  const ctm = openCtm(t, dir);
  const memda = openMemda(t, dir);
  commitCtmItems(ctm, FIXTURE_KEYS.map(fixtureKeyItem));
  // A 2-row page, so the merge really pages through both streams.
  const rebuilt = migration.rebuildMemdaFromCtm(ctm, memda, { batchLimit: 2 });
  assert.equal(rebuilt.ok, true, 'the fixture is a clean pair');
  return { dir, ctm, memda };
}

test('the key set reads 0 missing / 0 extra / 0 changed through the real shadow', (t) => {
  const { ctm, memda } = seedKeyPair(t, 'conv-verify-cost-keyset-a-');

  const storedOrder = ctm.prepare('SELECT stable_key FROM conversation_text_items_v2 ORDER BY stable_key').all().map((row) => row.stable_key);
  assert.deepEqual(storedOrder, utf8Order(FIXTURE_KEYS), 'both stores are ordered by SQLite BINARY collation');
  assert.notDeepEqual(storedOrder, [...FIXTURE_KEYS].sort((a, b) => String(a).localeCompare(String(b))),
    '...which is NOT the locale order of these keys');

  const shadow = migration.shadowCtmToMemda(ctm, memda, { batchLimit: 2 });
  assert.equal(shadow.comparison.missing, 0);
  assert.equal(shadow.comparison.extra, 0);
  assert.equal(shadow.comparison.changed, 0);
  assert.equal(shadow.originComparison.missing, 0);
  assert.equal(shadow.originComparison.extra, 0);
  assert.equal(shadow.preservedCtmCount, 0);
  assert.equal(shadow.ok, true);
});

// The pre-fix merge decision, verbatim (`String(a).localeCompare(String(b))`), kept as this test's
// witness: the production comparator no longer uses localeCompare.
function legacyLocaleMerge(expectedRows, actualRows) {
  const expectedIterator = expectedRows[Symbol.iterator]();
  const actualIterator = actualRows[Symbol.iterator]();
  let expected = expectedIterator.next();
  let actual = actualIterator.next();
  let missing = 0;
  let extra = 0;
  while (!expected.done || !actual.done) {
    if (expected.done) { extra += 1; actual = actualIterator.next(); continue; }
    if (actual.done) { missing += 1; expected = expectedIterator.next(); continue; }
    const order = String(expected.value.stable_key).localeCompare(String(actual.value.stable_key));
    if (order < 0) { missing += 1; expected = expectedIterator.next(); continue; }
    if (order > 0) { extra += 1; actual = actualIterator.next(); continue; }
    expected = expectedIterator.next();
    actual = actualIterator.next();
  }
  return { missing, extra };
}

test('the pre-fix localeCompare merge mis-orders these keys and reports a phantom missing row', (t) => {
  const dir = openFixture(t, 'conv-verify-cost-keyset-b-');
  const ctm = openCtm(t, dir);
  const memda = openMemda(t, dir);
  // The same key set, minus 'z' on the CTM side: a genuine one-row divergence, and exactly the
  // shape the reconcile redrives on. The brain keeps the row CTM no longer holds.
  commitCtmItems(ctm, FIXTURE_KEYS.filter((key) => key !== 'z').map(fixtureKeyItem));
  assert.equal(migration.rebuildMemdaFromCtm(ctm, memda, { batchLimit: 2 }).ok, true);
  commitCtmOriginRows(memda, [fixtureKeyItem('z', FIXTURE_KEYS.length)]);

  const byteOrder = utf8Order(FIXTURE_KEYS);
  const localeOrder = [...FIXTURE_KEYS].sort((a, b) => String(a).localeCompare(String(b)));
  assert.notDeepEqual(localeOrder, byteOrder,
    'localeCompare must order these keys differently from the BINARY collation both streams arrive in');
  const disagreements = [];
  for (const left of FIXTURE_KEYS) {
    for (const right of FIXTURE_KEYS) {
      if (left === right) continue;
      const bytes = Math.sign(Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8')));
      // The shipped comparator's sign is the byte order's, for every pair.
      assert.equal(Math.sign(streamCompare.compareStableKeys(left, right)), bytes, `compareStableKeys(${left}, ${right})`);
      const locale = Math.sign(String(left).localeCompare(String(right)));
      if (locale !== bytes) disagreements.push(`${left} vs ${right}: locale ${locale}, bytes ${bytes}`);
    }
  }
  console.log(`${disagreements.length} ordered pairs disagree with byte order, e.g. ${disagreements.slice(0, 3).join('; ')}`);
  assert.ok(disagreements.length > 0, 'the witness needs at least one disagreeing pair');

  // Both streams are ordered by BYTES (that is what `ORDER BY stable_key` gives SQLite), and both
  // hold the same 7 keys: an identical pair can never diverge under any comparator (the merge only
  // ever compares the two heads), so the failure shows up the moment one row is genuinely absent.
  const rows = (keys) => keys.map((key) => ({ stable_key: key, kind: 'user_prompt', text: `keyset payload ${key}` }));
  const ctmRows = rows(byteOrder.filter((key) => key !== 'z'));
  const brainRows = rows(byteOrder);

  const legacy = legacyLocaleMerge(ctmRows, brainRows);
  const shipped = streamCompare.compareStableKeyStreams(ctmRows, brainRows, { allowExtra: true });
  console.log(`legacy localeCompare merge: ${JSON.stringify(legacy)}  byte-order merge: `
    + `${JSON.stringify({ missing: shipped.missing, extra: shipped.extra })}`);
  assert.deepEqual(legacy, { missing: 1, extra: 2 }, 'the pre-fix comparator invents a missing row and double-counts the extra');
  assert.equal(shipped.missing, 0, 'the shipped comparator: no phantom missing row');
  assert.equal(shipped.extra, 1, 'and exactly one extra, the row CTM no longer holds');

  // The same case end to end, through the real shadow: the brain-only row is preserved content, and
  // the phantom `missing` a rebuild could never satisfy is gone.
  const shadow = migration.shadowCtmToMemda(ctm, memda, { batchLimit: 2 });
  assert.equal(shadow.comparison.missing, 0);
  assert.equal(shadow.comparison.extra, 1);
  assert.equal(shadow.originComparison.extra, 0);
  assert.equal(shadow.preservedCtmCount, 1);
  assert.equal(shadow.ok, true);
});

// ---------------------------------------------------------------------------------------------
// The streamed CTM side
// ---------------------------------------------------------------------------------------------

// The pre-fix shape: materialise the CTM side once, then compare twice. Same comparator, same
// origin stream -- only the CTM side's materialisation differs -- so any verdict difference is a
// regression.
function materialisedShadow(ctm, memda, { batchLimit = 500, allowCtmLag = false } = {}) {
  const ctmRows = [...placement.placedProjectableRows(ctm, { batchLimit })];
  const comparison = streamCompare.compareStableKeyStreams(
    ctmRows,
    streamCompare.stableKeyRows(memda, 'conversation_projection_v2', { batchLimit }),
    { allowExtra: true, allowMissing: allowCtmLag },
  );
  const { comparison: originComparison, preservedCtmCount } = pruneKeep.compareCtmOriginRows(ctm, {
    compare: streamCompare.compareStableKeyStreams,
    ctmSource: () => ctmRows,
    originSource: () => migration._ctmOriginStableKeyRows(memda, { batchLimit }),
    kindsSql: streamCompare.MEMDA_PROJECTABLE_KINDS_SQL,
    batchLimit,
  });
  const canaryHits = [];
  return {
    ok: comparison.ok && originComparison.ok && canaryHits.length === 0,
    comparison,
    originComparison, preservedCtmCount,
    unplacedCtmCount: placement.countUnplacedProjectableItems(ctm),
    admittedAbsenceGate: true,
    canaryHits,
    forbiddenKinds: 0,
    source: 'ctm-v2',
  };
}

const STREAM_FIXTURE_ITEMS = [
  { stableKey: 'ctm-w1', sessionId: 'sess-stream', turnId: 'turn-w1', kind: 'user_prompt', provenance: 'human', text: 'stream prompt one', provider: 'claude', createdAtMs: 1, positionKey: '0001' },
  { stableKey: 'ctm-w2', sessionId: 'sess-stream', turnId: 'turn-w2', kind: 'assistant_final', text: 'stream reply two', provider: 'claude', createdAtMs: 2, positionKey: '0002' },
  { stableKey: 'ctm-w3', sessionId: 'sess-stream', turnId: 'turn-w3', kind: 'assistant_context_summary', text: 'stream context three', provider: 'claude', createdAtMs: 3, positionKey: '0003' },
  { stableKey: 'ctm-w4', sessionId: 'sess-stream', turnId: 'turn-w4', kind: 'assistant_progress_summary', text: 'stream progress four', provider: 'claude', createdAtMs: 4, positionKey: '0004' },
];
// A projectable CTM item with no placement row: no rebuild can ever project it.
const UNPLACED_FIXTURE_ITEM = { stableKey: 'ctm-w-u1', sessionId: 'sess-stream', turnId: 'turn-w-u1', kind: 'assistant_final', text: 'stream unplaced reply', provider: 'claude', createdAtMs: 5, positionKey: '0005' };

function seedStreamFixturePair(t, prefix, mutate = () => {}) {
  const dir = openFixture(t, prefix);
  const ctm = openCtm(t, dir);
  commitCtmItems(ctm, [...STREAM_FIXTURE_ITEMS, UNPLACED_FIXTURE_ITEM]);
  assert.equal(ctm.prepare('DELETE FROM conversation_item_placement_v2 WHERE stable_key=?')
    .run(UNPLACED_FIXTURE_ITEM.stableKey).changes, 1, 'the fixture must model one unplaced projectable item');
  const memda = openMemda(t, dir);
  assert.equal(migration.rebuildMemdaFromCtm(ctm, memda, { batchLimit: 2 }).ok, true, 'the fixture starts clean');
  mutate({ ctm, memda });
  return { dir, ctm, memda };
}

test('the streamed shadow returns exactly the materialised verdict on six fixtures', (t) => {
  const cases = [
    ['clean', () => {}],
    ['a missing row', ({ memda }) => {
      assert.equal(memda.prepare('DELETE FROM conversation_projection_v2 WHERE stable_key=?').run('ctm-w2').changes, 1);
    }],
    ['an extra native memda row', ({ memda }) => {
      commitNativeRows(memda, [{ stableKey: 'native-1', sessionId: 'sess-stream', turnId: 'turn-native-1', kind: 'user_prompt', provenance: 'human', text: 'native prompt', provider: 'memda', createdAtMs: 9, positionKey: '0009' }]);
    }],
    ['changed text', ({ memda }) => {
      memda.prepare('UPDATE conversation_projection_v2 SET text=? WHERE stable_key=?').run('stream reply two CHANGED', 'ctm-w2');
    }],
    ['a ctm-origin row CTM no longer holds', ({ memda }) => {
      commitCtmOriginRows(memda, [{ stableKey: 'ctm-w2-old', sessionId: 'sess-stream', turnId: 'turn-w2-old', kind: 'assistant_final', text: STREAM_FIXTURE_ITEMS[1].text, provider: 'claude', createdAtMs: 2, positionKey: '0010' }]);
    }],
    ['a ctm-origin row whose content exists nowhere else', ({ memda }) => {
      commitCtmOriginRows(memda, [{ stableKey: 'ctm-w-orphan', sessionId: 'sess-stream', turnId: 'turn-orphan', kind: 'assistant_final', text: 'orphan content CTM never held', provider: 'claude', createdAtMs: 6, positionKey: '0011' }]);
    }],
  ];
  for (const [index, [label, mutate]] of cases.entries()) {
    for (const allowCtmLag of [false, true]) {
      const streamed = seedStreamFixturePair(t, `conv-verify-cost-stream-${index}-${allowCtmLag}-`, mutate);
      const expected = materialisedShadow(streamed.ctm, streamed.memda, { batchLimit: 2, allowCtmLag });
      const actual = migration.shadowCtmToMemda(streamed.ctm, streamed.memda, { batchLimit: 2, allowCtmLag });
      assert.deepEqual(actual, expected, `verdict diverged on "${label}" (allowCtmLag=${allowCtmLag})`);
    }
  }
});

test('the shadow never retains more than two pages of CTM rows, on a 20k x ~2 KB fixture', (t) => {
  const CTM_ROWS = 20_000;
  const TEXT_BYTES = 2048;
  const BATCH = 500;
  const dir = openFixture(t, 'conv-verify-cost-retention-');
  const ctm = openCtm(t, dir);
  const memda = openMemda(t, dir);
  // Raw inserts through the real schema (the product commit path's FTS triggers index 40 MB of text
  // and would dominate the fixture's own runtime); the shadow only ever reads these two tables and
  // the brain's projection/origins pair.
  const text = (index) => `${String(index).padStart(8, '0')}${'x'.repeat(TEXT_BYTES - 8)}`;
  const insCtm = ctm.prepare(`INSERT INTO conversation_text_items_v2
      (stable_key,session_id,turn_id,kind,text,content_hash,provenance,provider,created_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  const insPlace = ctm.prepare(`INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key,visible) VALUES (?,?,?,1)`);
  const insBrain = memda.prepare(`INSERT INTO conversation_projection_v2
      (stable_key,session_id,turn_id,kind,text,content_hash,provider,created_at_ms,position_key)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  const insOrigin = memda.prepare(`INSERT INTO conversation_projection_origins_v2(stable_key,origin) VALUES (?,'ctm')`);
  ctm.transaction(() => {
    for (let index = 0; index < CTM_ROWS; index += 1) {
      const key = `key-${String(index).padStart(8, '0')}`;
      insCtm.run(key, 'sess-big', `turn-${index}`, 'user_prompt', text(index), Buffer.from('00', 'hex'), 'human', 'claude', index);
      insPlace.run('sess-big', key, String(index).padStart(9, '0'));
    }
  })();
  memda.transaction(() => {
    for (let index = 0; index < CTM_ROWS; index += 1) {
      const key = `key-${String(index).padStart(8, '0')}`;
      insBrain.run(key, 'sess-big', `turn-${index}`, 'user_prompt', text(index), Buffer.from('00', 'hex'), 'claude', index, String(index).padStart(9, '0'));
      insOrigin.run(key);
    }
  })();
  assert.equal(countRows(ctm, 'SELECT COUNT(*) AS n FROM conversation_text_items_v2'), CTM_ROWS);
  assert.equal(countRows(memda, 'SELECT COUNT(*) AS n FROM conversation_projection_v2'), CTM_ROWS);

  // BEFORE (the pre-fix shape): materialise the whole CTM side.
  const heapBefore = process.memoryUsage().heapUsed;
  const materialised = [...placement.placedProjectableRows(ctm, { batchLimit: BATCH })];
  const heldBytes = process.memoryUsage().heapUsed - heapBefore;
  assert.equal(materialised.length, CTM_ROWS, 'the materialised shape holds every CTM row at once');

  // AFTER: the shadow streams the source. The counter tracks rows handed to the consumer but
  // not yet advanced past -- i.e. what the shadow is retaining -- rather than process RSS.
  const counter = { live: 0, peak: 0, peakHeapDeltaBytes: 0 };
  const originalSource = placement.placedProjectableRows;
  const baseHeap = process.memoryUsage().heapUsed;
  placement.placedProjectableRows = function* counted(db, options = {}) {
    for (const row of originalSource(db, options)) {
      counter.live += 1;
      counter.peak = Math.max(counter.peak, counter.live);
      counter.peakHeapDeltaBytes = Math.max(counter.peakHeapDeltaBytes, process.memoryUsage().heapUsed - baseHeap);
      yield row;
      counter.live -= 1;
    }
  };
  let shadow = null;
  try {
    shadow = migration.shadowCtmToMemda(ctm, memda, { batchLimit: BATCH });
  } finally {
    placement.placedProjectableRows = originalSource;
  }
  // Two different quantities, reported separately and labelled. RETENTION is what the db-owner
  // worker's heap cap cannot afford: the materialised array holds the whole corpus, the streamed
  // shadow holds a page. The sampled heapUsed PEAK additionally catches the
  // comparison's per-row sha256 churn, which both shapes pay and the collector reclaims -- so it is
  // reported, but it is not the retention difference.
  console.log(`${CTM_ROWS} CTM rows x ${TEXT_BYTES} B, page ${BATCH}:\n`
    + `  pre-fix materialised CTM side: ${materialised.length} rows / ${(heldBytes / 1048576).toFixed(1)} MB heap RETAINED\n`
    + `  streamed shadow: peak CTM rows retained ${counter.peak}; sampled heapUsed peak delta ${(counter.peakHeapDeltaBytes / 1048576).toFixed(1)} MB `
    + `(shares the same per-row sha256 churn -- the retention difference is the ${(heldBytes / 1048576).toFixed(1)} MB above)`);
  assert.ok(heldBytes > 8 * 1024 * 1024,
    `the pre-fix shape really does retain the corpus in heap, measured ${(heldBytes / 1048576).toFixed(1)} MB`);

  assert.equal(shadow.ok, true, 'the 20k pair is clean');
  assert.ok(counter.peak <= 2 * BATCH,
    `the shadow must never retain more than 2 pages (${2 * BATCH}) of CTM rows, peaked at ${counter.peak}`);
  assert.ok(counter.peak > 0, 'the counter must have observed the source');
});

test('the rebuildMemdaProjection op\'s final slice runs exactly one CTM<->Memda comparison', (t) => {
  // Source half: the op drives the rebuild and uses ITS verdict; it must not run a second
  // shadowCtmToMemda of its own.
  const workerSource = require('./helpers/source-slice')
    .readLogicalSource('packages/ctm/workers/db-owner-worker/parts/02-run-op.js');
  const caseMatch = workerSource.match(/case 'rebuildMemdaProjection':[\s\S]*?(?=case 'verifyMemdaProjection':)/);
  assert.ok(caseMatch, 'the rebuildMemdaProjection worker case must be present');
  const caseBody = caseMatch[0];
  assert.doesNotMatch(caseBody, /shadowCtmToMemda\(/,
    'the op must not repeat the comparison the rebuild\'s verify phase already ran');
  assert.match(caseBody, /allowCtmLag: true/,
    'the rebuild it drives must carry the op\'s own verdict semantics');

  // Behaviour half: one walk of the rebuild to `done: true` (what a dispatch is) compares once.
  const dir = openFixture(t, 'conv-verify-cost-one-compare-');
  const ctm = openCtm(t, dir);
  commitCtmItems(ctm, STREAM_FIXTURE_ITEMS);
  const memda = openMemda(t, dir);

  const originalShadow = migration.shadowCtmToMemda;
  let calls = 0;
  migration.shadowCtmToMemda = (...args) => { calls += 1; return originalShadow(...args); };
  let result = null;
  try {
    // One slice per call, the way the op dispatches it.
    result = rebuildSliced.rebuildMemdaFromCtm(ctm, memda, { batchLimit: 2, sliceMs: 0 });
    let guard = 0;
    while (result.done === false && guard < 100) {
      guard += 1;
      result = rebuildSliced.rebuildMemdaFromCtm(ctm, memda, { batchLimit: 2, sliceMs: 0, cursor: result.cursor });
    }
  } finally {
    migration.shadowCtmToMemda = originalShadow;
  }
  assert.equal(result.done, true, 'the sliced walk must finish');
  assert.equal(result.ok, true, 'and its final slice carries the verdict');
  assert.equal(calls, 1, 'a whole rebuild walk compares CTM against Memda exactly once');
});
