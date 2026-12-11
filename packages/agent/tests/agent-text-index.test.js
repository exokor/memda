'use strict';

// The agent-text index.
//
// The corpus is "CTM assistant finals PLUS agent tool-call payloads that wrote Docs". The
// finals half is `buildAiShingleIndex`; the payload half is CTM's own
// agent_doc_write_payloads rows, and `getAgentTextIndex` is the one object that answers both.
//
// BOTH readers
// are now synchronous and NEVER build on the calling thread. The first call returns null and starts
// an off-thread worker build (stale-while-revalidate); a later call returns the index whatever its
// age and starts a delta (or, past FULL_REBUILD_MS, a full) refresh. These are the
// cases: the sorted-hash index scores overlap identically to the Set-based builder;
// the sync contract and the one-build-at-a-time rule; a stale index is served while exactly
// one delta reads from the high-water mark; the 24 h full rebuild and worker-error
// resilience; the same for the composed agent-text reader; a REAL worker against a
// temp CTM DB matches the sync builder; and the main-thread merge is bounded and measured,
// never wall-clock asserted.
//
// The worker is injected through the `configureAiShingleIndex({spawnWorker})` seam, so a unit case
// never spawns a real thread unless it means to. Every path is a temp dir; the CTM
// shape is a two-table slice, and the opener is this test's own (lib/ may not require memda — the
// dependency ladder — so mcp-server.js is the production composition root and this file is the
// test's).

const { test, describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const BetterSqlite3 = require('better-sqlite3');

const index = require('../lib/ai-shingle-index');

const { DEFAULT_N, CACHE_TTL_MS, FULL_REBUILD_MS, DEFAULT_WINDOW_MS } = index;

const PAYLOAD_TEXT = 'Example notes, part two: the middle chapters were the calm part. What I '
  + 'actually want on the record is that the second volume landed without a single revision, that the '
  + 'reading list was cleared twice, and that the evening shift never once ran short.';
const ASSISTANT_FINAL_TEXT = 'Draft for the example notes: keep the summary specific and short, name '
  + 'the middle chapters, and leave the counts to the appendix so the note stays warm instead of boastful.';
const UNRELATED_TEXT = 'A short aside on the picture frame: I moved it to the other shelf so the '
  + 'varnish can dry first, and I will say once the last panel sits flush.';
// A delta payload long enough that a sampled shingle is a certainty (each 8-gram is
// kept 1-in-4; ~40 tokens leave no realistic chance of an empty sample).
const DELTA_TEXT = 'the appendix must name the second revision, the evening handoff, the two quiet '
  + 'weeks of steady editing, and the single clean rewrite that closed the volume without a cut';

let tmpDir = null;
let dbPath = null;
let ctmDb = null;

function createCtmDb(withPayloadTable) {
  const db = new BetterSqlite3(path.join(tmpDir, withPayloadTable ? 'with-payloads.db' : 'finals-only.db'));
  db.exec(`CREATE TABLE conversation_text_items_v2 (
    item_id INTEGER PRIMARY KEY,
    stable_key TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
  )`);
  if (withPayloadTable) {
    // The slice of lib/migrations/v69-agent-doc-writes.js#agent_doc_write_payloads the index reads.
    db.exec(`CREATE TABLE agent_doc_write_payloads (
      source_path TEXT NOT NULL, call_key TEXT NOT NULL, session_id TEXT NOT NULL,
      provider TEXT NOT NULL, tool_kind TEXT NOT NULL, doc_id TEXT, text TEXT NOT NULL,
      source_size INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (source_path, call_key)
    )`);
    db.prepare(`INSERT INTO agent_doc_write_payloads
      (source_path, call_key, session_id, provider, tool_kind, doc_id, text, source_size, created_at_ms, updated_at_ms)
      VALUES ('/p/example.jsonl', 'toolu_1', 'ctm-1', 'claude', 'mcp', '1AbCdEfGhIjKlMnOpQrStUvWxY', ?, 100, 5000, 5000)`)
      .run(PAYLOAD_TEXT);
  }
  db.prepare('INSERT INTO conversation_text_items_v2 (stable_key, session_id, turn_id, kind, text, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)')
    .run('k1', 's1', 't1', 'assistant_final', ASSISTANT_FINAL_TEXT, Date.now());
  return db;
}

function useDb(db) {
  index._resetAiShingleIndexCacheForTests();
  index._resetAgentTextIndexCacheForTests();
  const ctmSessionContext = require('../memory/ctm-session-context');
  index.configureAiShingleIndex({
    openCtmDb: ({ dbPath: p, env }) => ctmSessionContext.openCtmDb({ dbPath: p, readonly: true, env }),
    resolveCtmDbPath: () => dbPath,
  });
}

// ── Test seam helpers ───────────────────────────────────────────────────────────────────────

/** A fake worker factory: records every spawn and lets the test drive message/error/exit by hand. */
function workerFarm() {
  const created = [];
  const spawnWorker = (workerData) => {
    const handlers = {};
    const worker = {
      workerData,
      on(event, fn) { handlers[event] = fn; return worker; },
      terminate() { worker.terminated = true; },
      message(payload) { if (handlers.message) handlers.message(payload); },
      fail(error) { if (handlers.error) handlers.error(error); },
    };
    created.push(worker);
    return worker;
  };
  return { created, spawnWorker };
}

/**
 * Wire the module to a fake opener + the farm, and expose the count of synchronous `db.prepare`
 * calls the caller thread would have made if it had run the (removed) inline builder — the spy that
 * proves the index is never built on this thread.
 */
function wireFake(farm, { syncReads } = {}) {
  index._resetAiShingleIndexWiringForTests();
  index.configureAiShingleIndex({
    openCtmDb: () => ({
      db: { prepare() { if (syncReads) syncReads.count += 1; throw new Error('the synchronous builder must not run'); } },
      close() {},
    }),
    resolveCtmDbPath: () => path.join(tmpDir, 'never-opened-by-the-main-thread.db'),
    spawnWorker: farm.spawnWorker,
  });
}

/** The sorted, duplicate-free sampled shingles a worker would post for these texts. */
function hashesOf(texts, n = DEFAULT_N) {
  const set = new Set();
  for (const text of texts) for (const hash of index.sampledShingles(text, n)) set.add(hash);
  return Float64Array.from(set).sort();
}

/** One deterministic CTM row text (>= 8 tokens, so it shingles). */
function rowText(i) {
  return `example note ${i} the index stayed green all week and the queue cleared on time`;
}

/** A probe text: even indices share a row's wording, odd indices are unrelated prose. */
function probeText(i) {
  return i % 2 === 0
    ? `example note ${i % 2000} the index stayed green all week`
    : `an unrelated sentence number ${i} about nothing in particular here`;
}

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-agent-text-index-'));
  dbPath = path.join(tmpDir, 'with-payloads.db');
  ctmDb = createCtmDb(true);
});

after(() => {
  index._resetAiShingleIndexCacheForTests();
  index._resetAgentTextIndexCacheForTests();
  index.configureAiShingleIndex({ openCtmDb: null, resolveCtmDbPath: null });
  try { ctmDb?.close(); } catch { /* expected: a failed open leaves no handle */ }
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('agent-text index', () => {
  // FIRST: the process's own initial state is "no opener wired", which is the state the caller
  // must read as "the register is unknown" — never as "this text is the owner's own".
  it('an unwired opener is null, never a throw', () => {
    index._resetAiShingleIndexWiringForTests();
    assert.equal(index.getAgentTextIndex(), null);
    // ...and a wired opener that yields no handle is null too (an unreadable db is not an error).
    index._resetAgentTextIndexCacheForTests();
    index.configureAiShingleIndex({
      openCtmDb: () => ({ db: null }),
      resolveCtmDbPath: () => path.join(tmpDir, 'missing.db'),
    });
    assert.equal(index.getAgentTextIndex(), null);
  });

  it('buildAgentDocPayloadIndex: the payload corpus, with an absent table as an empty index', () => {
    const idx = index.buildAgentDocPayloadIndex({ db: ctmDb, nowMs: 1234 });
    assert.equal(idx.size, 1);
    assert.equal(idx.built_at_ms, 1234);
    assert.ok(idx.shingles > 0);
    assert.ok(idx.overlap(PAYLOAD_TEXT) >= 0.9, `a payload row is caught (${idx.overlap(PAYLOAD_TEXT)})`);
    assert.equal(idx.overlap(UNRELATED_TEXT), 0);
    assert.equal(idx.overlap('four words only'), 0, 'fewer than n tokens has no shingle and scores 0');

    const empty = new BetterSqlite3(':memory:');
    try {
      assert.equal(index.buildAgentDocPayloadIndex({ db: empty }).size, 0);
      assert.equal(index.buildAgentDocPayloadIndex({ db: empty }).overlap(PAYLOAD_TEXT), 0);
    } finally {
      empty.close();
    }
  });

  it('overlap() is the maximum over finals AND payloads, and reports both sizes', () => {
    index._resetAiShingleIndexWiringForTests();
    const farm = workerFarm();
    wireFake(farm);
    assert.equal(index.getAgentTextIndex(), null, 'nothing is built on the caller thread');
    assert.equal(farm.created.length, 2, 'one worker per corpus (finals + payloads)');
    const finals = farm.created.find((w) => w.workerData.source === 'finals');
    const payloads = farm.created.find((w) => w.workerData.source === 'payloads');
    finals.message({ ok: true, hashes: hashesOf([ASSISTANT_FINAL_TEXT]), highWaterMs: 1, rows: 1, truncated: false });
    payloads.message({ ok: true, hashes: hashesOf([PAYLOAD_TEXT]), highWaterMs: 1, rows: 1, truncated: false });

    const idx = index.getAgentTextIndex();
    assert.ok(idx, 'the two builds compose one index');
    assert.deepEqual(idx.sources, { finals: { size: 1, truncated: false }, payloads: { size: 1, truncated: false } });
    assert.ok(idx.overlap(PAYLOAD_TEXT) >= 0.9, `the Doc an agent wrote is caught (${idx.overlap(PAYLOAD_TEXT)})`);
    assert.ok(idx.overlap(ASSISTANT_FINAL_TEXT) >= 0.9, 'a chat assistant final is still caught');
    assert.equal(idx.overlap(UNRELATED_TEXT), 0, 'unrelated prose is not agent text');
    assert.strictEqual(index.getAgentTextIndex(), idx, 'the built index is cached');
    index._resetAiShingleIndexWiringForTests();
  });

  it('a corpus that yields no rows still answers from the other one', () => {
    index._resetAiShingleIndexWiringForTests();
    const farm = workerFarm();
    wireFake(farm);
    index._resetAgentTextIndexCacheForTests();
    index.getAgentTextIndex();
    farm.created.find((w) => w.workerData.source === 'finals')
      .message({ ok: true, hashes: hashesOf([ASSISTANT_FINAL_TEXT]), highWaterMs: 1, rows: 1, truncated: false });
    farm.created.find((w) => w.workerData.source === 'payloads')
      .message({ ok: true, hashes: new Float64Array(0), highWaterMs: 0, rows: 0, truncated: false });

    const idx = index.getAgentTextIndex();
    assert.ok(idx, 'the finals half alone is a usable index');
    assert.deepEqual(idx.sources, { finals: { size: 1, truncated: false }, payloads: { size: 0, truncated: false } });
    assert.ok(idx.overlap(ASSISTANT_FINAL_TEXT) >= 0.9);
    assert.equal(idx.overlap(PAYLOAD_TEXT), 0, 'the payload corpus is simply empty');
    index._resetAiShingleIndexWiringForTests();
  });

  it('a combining mark stays inside its token, and NFKC folds the two spellings', () => {
    // A trailing mark keeps the whole word one token.
    assert.deepEqual(index.tokenize('café'), ['café'], 'NFKC folds the decomposed spelling onto the composed');
    assert.deepEqual(index.tokenize('café'), ['café'], 'a composed word is already a single token');
    assert.equal(index.tokenize('café').length, 1);

    // A mark BETWEEN two letters (Devanagari नमस्ते) used to cut one word into two tokens.
    assert.deepEqual(index.tokenize('नमस्ते'), ['नमस्ते']);
    assert.equal(index.tokenize('नमस्ते').length, 1);

    // Composed and decomposed spellings shingle identically, so both sides of overlap() agree.
    const composed = 'the café reopens on Monday for the whole team after the long quiet break';
    const decomposed = 'the café reopens on Monday for the whole team after the long quiet break';
    assert.deepEqual(index.shingleHashes(decomposed, 8), index.shingleHashes(composed, 8));
  });

  it('getAiShingleIndex reads the finals corpus only (its worker is asked for `finals`)', () => {
    index._resetAiShingleIndexWiringForTests();
    const farm = workerFarm();
    wireFake(farm);
    assert.equal(index.getAiShingleIndex(), null, 'nothing is built on the caller thread');
    assert.equal(farm.created.length, 1);
    assert.equal(farm.created[0].workerData.source, 'finals', 'the finals index never sees payload rows');
    farm.created[0].message({ ok: true, hashes: hashesOf([ASSISTANT_FINAL_TEXT]), highWaterMs: 1, rows: 1, truncated: false });
    const finals = index.getAiShingleIndex();
    assert.equal(finals.size, 1);
    assert.equal(finals.overlap(PAYLOAD_TEXT), 0);
    index._resetAiShingleIndexWiringForTests();
  });
});

describe('off-thread AI-paste index', () => {
  it('the sorted-hash index scores overlap identically to the Set-based builder (2000 rows, 200 texts)', () => {
    const db = new BetterSqlite3(path.join(tmpDir, 'r6-2000.db'));
    try {
      db.exec(`CREATE TABLE conversation_text_items_v2 (
        item_id INTEGER PRIMARY KEY, stable_key TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, created_at_ms INTEGER NOT NULL)`);
      const insert = db.prepare('INSERT INTO conversation_text_items_v2 (stable_key, session_id, turn_id, kind, text, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)');
      const now = Date.now();
      // One transaction: 2000 autocommitted INSERTs each fsync, which on a loaded host is minutes.
      const seed = db.transaction((count) => {
        for (let i = 0; i < count; i += 1) insert.run(`r6-${i}`, 's', `t${i}`, 'assistant_final', rowText(i), now);
      });
      seed(2000);

      // The sorted, duplicate-free Float64Array the worker would post: the SAME sampledShingles.
      const posts = hashesOf(Array.from({ length: 2000 }, (_unused, i) => rowText(i)));
      const sync = index.buildAiShingleIndex({ db, sinceMs: 0 });
      const sorted = index.indexFromSortedHashes(posts, { n: DEFAULT_N, size: 2000 });
      assert.equal(sorted.shingles, sync.shingles, 'the two indexes hold the same distinct shingle count');

      for (let i = 0; i < 200; i += 1) {
        const probe = probeText(i);
        assert.equal(sorted.overlap(probe), sync.overlap(probe), `text ${i} scores identically (${probe})`);
      }
      assert.equal(sorted.overlap(rowText(7)), 1, 'an exact row copy is a full overlap');
      assert.equal(sorted.overlap(UNRELATED_TEXT), 0, 'unrelated prose is 0 in both');
    } finally {
      db.close();
    }
  });

  it('the first call is null and starts one build; 50 more start none; the caller thread never builds', () => {
    const farm = workerFarm();
    const syncReads = { count: 0 };
    wireFake(farm, { syncReads });

    assert.equal(index.getAiShingleIndex(), null, 'the first call returns null (the worker build is off-thread)');
    assert.equal(farm.created.length, 1, 'exactly one build started');
    assert.equal(farm.created[0].workerData.source, 'finals');
    assert.equal(index.indexState(), 'pending', 'an in-flight build reads as pending');

    for (let i = 0; i < 50; i += 1) index.getAiShingleIndex();
    assert.equal(farm.created.length, 1, '50 concurrent calls start no second build');
    assert.equal(syncReads.count, 0, 'the caller thread never ran the synchronous builder (spy)');

    farm.created[0].message({ ok: true, hashes: hashesOf([ASSISTANT_FINAL_TEXT]), highWaterMs: 5000, rows: 1, truncated: false });
    assert.ok(index.getAiShingleIndex(), 'after the build resolves the index is returned');
    assert.equal(index.indexState(), 'ready');
    index._resetAiShingleIndexWiringForTests();
  });

  it('a stale index is served synchronously while exactly one delta reads from the high-water mark', () => {
    const farm = workerFarm();
    wireFake(farm);
    index.getAiShingleIndex();
    farm.created[0].message({ ok: true, hashes: hashesOf([ASSISTANT_FINAL_TEXT]), highWaterMs: 1000, rows: 1, truncated: false });
    const base = index.getAiShingleIndex();
    assert.ok(base);
    assert.equal(farm.created.length, 1);

    const stale = index.getAiShingleIndex({ nowMs: Date.now() + CACHE_TTL_MS + 1 });
    assert.strictEqual(stale, base, 'the stale index is returned, synchronously, not rebuilt on the caller');
    assert.equal(farm.created.length, 2, 'one delta build started');
    assert.equal(farm.created[1].workerData.source, 'finals');
    assert.equal(farm.created[1].workerData.sinceMs, 1000, 'the delta reads from the high-water mark');
    assert.equal(
      index.getAiShingleIndex({ nowMs: Date.now() + CACHE_TTL_MS + 1 }).overlap(DELTA_TEXT), 0,
      'the delta rows are not visible until the build resolves',
    );
    assert.equal(farm.created.length, 2, 'a second stale read starts no further build while one is in flight');

    farm.created[1].message({ ok: true, hashes: hashesOf([DELTA_TEXT]), highWaterMs: 2000, rows: 1, truncated: false });
    assert.ok(index.getAiShingleIndex().overlap(DELTA_TEXT) >= 0.9, 'once the delta resolves, overlap finds the delta rows');
    assert.ok(index.getAiShingleIndex().overlap(ASSISTANT_FINAL_TEXT) >= 0.9, 'and the base rows survive the merge');
    index._resetAiShingleIndexWiringForTests();
  });

  it('a base older than FULL_REBUILD_MS triggers a full rebuild, and a worker error keeps the old index', () => {
    // A far-future high-water mark: a delta would read from here, a full read cannot (it reads the
    // 30-day window floor), so the comparison below is the structural full-vs-delta distinction.
    const HIGH_WATER = 5000000000000;
    const farm = workerFarm();
    wireFake(farm);
    index.getAiShingleIndex();
    farm.created[0].message({ ok: true, hashes: hashesOf([ASSISTANT_FINAL_TEXT]), highWaterMs: HIGH_WATER, rows: 1, truncated: false });
    const base = index.getAiShingleIndex();

    index.getAiShingleIndex({ nowMs: Date.now() + FULL_REBUILD_MS + 1 });
    assert.equal(farm.created.length, 2, 'a base past its rebuild age starts a build');
    const fullSince = farm.created[1].workerData.sinceMs;
    assert.notEqual(fullSince, HIGH_WATER, 'not the high-water mark: this is a full read, not a delta');
    assert.ok(fullSince < HIGH_WATER, 'a full read starts from a floor older than the high-water mark');
    assert.ok(fullSince < base.built_at_ms, 'the full read reaches back before the index it replaces');

    farm.created[1].fail(new Error('worker exploded'));
    assert.strictEqual(index.getAiShingleIndex(), base, 'a worker error keeps the index it had');
    index._resetAiShingleIndexWiringForTests();
  });

  it('getAgentTextIndex is sync, one build per corpus, serves the stale index, merges deltas', () => {
    const farm = workerFarm();
    wireFake(farm);
    index._resetAgentTextIndexCacheForTests();

    assert.equal(index.getAgentTextIndex(), null, 'nothing built yet');
    assert.deepEqual(farm.created.map((w) => w.workerData.source).sort(), ['finals', 'payloads'], 'one build per corpus');
    for (let i = 0; i < 50; i += 1) index.getAgentTextIndex();
    assert.equal(farm.created.length, 2, 'no extra builds on repeated calls');

    farm.created.find((w) => w.workerData.source === 'finals')
      .message({ ok: true, hashes: hashesOf([ASSISTANT_FINAL_TEXT]), highWaterMs: 10, rows: 1, truncated: false });
    farm.created.find((w) => w.workerData.source === 'payloads')
      .message({ ok: true, hashes: hashesOf([PAYLOAD_TEXT]), highWaterMs: 20, rows: 1, truncated: false });
    const idx = index.getAgentTextIndex();
    assert.ok(idx);
    assert.ok(idx.overlap(PAYLOAD_TEXT) >= 0.9);
    assert.ok(idx.overlap(ASSISTANT_FINAL_TEXT) >= 0.9);

    // Stale: one delta per corpus, each reading from its own high-water mark.
    index.getAgentTextIndex({ nowMs: Date.now() + CACHE_TTL_MS + 1 });
    assert.equal(farm.created.length, 4, 'one delta per corpus');
    const deltas = farm.created.slice(2);
    assert.equal(deltas.find((w) => w.workerData.source === 'finals').workerData.sinceMs, 10);
    assert.equal(deltas.find((w) => w.workerData.source === 'payloads').workerData.sinceMs, 20);

    // A payload worker error keeps the previous composed index.
    deltas.find((w) => w.workerData.source === 'payloads').fail(new Error('payload worker failed'));
    assert.strictEqual(index.getAgentTextIndex(), idx, 'a worker error keeps the index it had');
    index._resetAiShingleIndexWiringForTests();
  });

  it('a REAL worker build against a temp CTM DB matches the synchronous builder', async (t) => {
    if (process.env.CTM_PROCESS_ROLE && process.env.CTM_ALLOW_DIRECT_SESSION_CONTEXT_DB !== '1') {
      return t.skip('direct CTM db read is disabled in this role');
    }
    const realPath = path.join(tmpDir, 'real-worker.db');
    const db = new BetterSqlite3(realPath);
    try {
      db.exec(`CREATE TABLE conversation_text_items_v2 (
        item_id INTEGER PRIMARY KEY, stable_key TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, created_at_ms INTEGER NOT NULL)`);
      const insert = db.prepare('INSERT INTO conversation_text_items_v2 (stable_key, session_id, turn_id, kind, text, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)');
      const now = Date.now();
      const seed = db.transaction((count) => {
        for (let i = 0; i < count; i += 1) insert.run(`rw-${i}`, 's', `t${i}`, 'assistant_final', rowText(i), now);
      });
      seed(50);
      const sync = index.buildAiShingleIndex({ db, sinceMs: Date.now() - DEFAULT_WINDOW_MS });

      const ctmSessionContext = require('../memory/ctm-session-context');
      index._resetAiShingleIndexWiringForTests();
      index.configureAiShingleIndex({
        openCtmDb: ({ dbPath: p, env }) => ctmSessionContext.openCtmDb({ dbPath: p, readonly: true, env }),
        resolveCtmDbPath: () => realPath,
        indexWaitMs: 30000,
      });
      await index.ensureAiShingleIndex({ waitMs: 30000 });
      const idx = index.getAiShingleIndex();
      assert.ok(idx, 'the real worker produced an index');
      assert.equal(idx.size, 50, 'every row was read off-thread');
      assert.equal(idx.shingles, sync.shingles, 'the same distinct shingle count as the sync builder');
      for (let i = 0; i < 20; i += 1) {
        assert.equal(idx.overlap(probeText(i)), sync.overlap(probeText(i)), `text ${i} matches the sync builder`);
      }
    } finally {
      db.close();
      index._resetAiShingleIndexWiringForTests();
    }
  });

  it('a main-thread merge of a 3,000,000-entry index with a 10,000-entry delta is bounded and correct', () => {
    const big = new Float64Array(3000000);
    for (let i = 0; i < big.length; i += 1) big[i] = i * 2; // even values
    const delta = new Float64Array(10000);
    for (let i = 0; i < delta.length; i += 1) delta[i] = i * 2 + 1; // odd values, disjoint

    const startedAt = process.hrtime.bigint();
    const merged = index.mergeSortedHashes(big, delta);
    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    // Measured and printed, never asserted: a wall-clock bound on a loaded host is a verdict about
    // the host, not about the merge.
    console.log(`merged 3,000,000 base + 10,000 delta shingles in ${elapsedMs.toFixed(1)} ms -> ${merged.length} entries`);

    assert.equal(merged.length, 3010000, 'the merge keeps every distinct value exactly once');
    for (let i = 1; i < merged.length; i += 1) {
      assert.ok(merged[i] > merged[i - 1], `ascending and duplicate-free at ${i}`);
    }
  });
});
