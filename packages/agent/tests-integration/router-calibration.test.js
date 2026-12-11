'use strict';

// Covers the kNN primitive (memory/route-knn.js), the replay calibration (memory/router-calibration.js)
// and
// the read-only eval CLI (bin/router-eval.js).
//
//   A temp brain with 40 owner_prose + 40 code + 10 noisy route_example rows, replayed
//          through a FAKE embeddings object, writes a threshold for BOTH labels with replay
//          precision ≥ 0.8, and router.health.v1 carries the knn / v1 / by_lang sections.
//   A label with < 30 examples gets no threshold, and leave-one-session-out is real: the
//          only neighbours of a query are in its own session ⇒ no vote at all.
//   voteLabels' shares sum to 1, and the score conversion matches the convention the real
//          vector store reports (cited below).
//   bin/router-eval.js prints the table from a fixture kv without writing anything.
//   The replay runs the neighbour search IN MEMORY (zero `searchSimilarMemories` calls) and
//          yields to the event loop mid-pass, so a big example set cannot hold the daemon's thread.
//
// Everything is a temp file under os.tmpdir(): no live ~/.memda database, no port, no server, no
// sleep. Fixtures are invented ids and invented text.
//
// The fake embeddings object is the whole test seam: it answers `searchSimilarMemories` from a
// literal vector map and `getEntityVector` from the same map, so no embedder, no sqlite-vec and no
// Ollama is involved. The distances it reports follow the real store's convention.

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');

const brain = require('../brain');
const routeKnn = require('../memory/route-knn');
const calibration = require('../memory/router-calibration');
const routerEval = require('../bin/router-eval');
const {
  K, MIN_EXAMPLES_PER_LABEL, THRESHOLD_GRID, PRECISION_FLOOR, MIN_PREDICTIONS,
} = calibration;

const CLI = require.resolve('../bin/router-eval.js');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'router-calibration-'));
const NOW_MS = Date.parse('2026-11-16T12:00:00.000Z');
const DIMS = 8;

// --- deterministic fixture vectors -------------------------------------------------------------

/** A tiny LCG: the fixture must be byte-identical on every run, so Math.random is never used. */
function lcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/** A unit-ish vector centred on `axis`, jittered by ±`jitter` per coordinate. */
function clusterVector(axis, jitter, next) {
  const vector = new Array(DIMS).fill(0);
  vector[axis] = 1;
  for (let index = 0; index < DIMS; index += 1) vector[index] += (next() - 0.5) * 2 * jitter;
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  return vector.map((value) => value / norm);
}

/** The L2 distance the real vec0 KNN reports for two L2-normalised vectors: ||a-b||, nothing else. */
function l2Distance(a, b) {
  let sum = 0;
  for (let index = 0; index < a.length; index += 1) sum += (a[index] - b[index]) ** 2;
  return Math.sqrt(sum);
}

/**
 * The fake embeddings seam: the contract is `searchSimilarMemories(query, limit, filters)`
 * and a per-entity vector read, so both are answered from ONE literal map.
 */
function makeFakeEmbeddings(vectors) {
  return {
    getModelConfig: () => ({ name: 'fixture-embed', key: 'fixture', quantize: null, dimensions: DIMS }),
    getEntityVector: (id) => vectors.get(String(id)) || null,
    searchSimilarMemories(query, limit = 10, filters = {}) {
      const rows = [];
      for (const [id, vector] of vectors) {
        if (filters.source && filters.source !== routeKnn.ROUTE_SOURCE) continue;
        rows.push({ id, distance: l2Distance(query, vector) });
      }
      rows.sort((a, b) => (a.distance - b.distance) || (a.id < b.id ? -1 : 1));
      return rows.slice(0, limit);
    },
  };
}

function kvStoreShim(db) {
  return {
    getKv: (key) => {
      const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(key);
      return row ? row.value : null;
    },
    setKv: (key, value) => {
      db.prepare("INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(value));
    },
  };
}

// --- the seeded world --------------------------------------------------------------------------

const WORLD = { vectors: new Map(), rows: [], labels: {}, ids: {} };

/**
 * 40 owner_prose (their own cluster), 40 code (their own cluster), 10 noisy — the noisy ten form a
 * third tight cluster labelled `none`, which is what a label with too few examples looks like in
 * real data. One session per example, so leave-one-session-out removes exactly one row.
 */
function buildWorld() {
  const next = lcg(20261116);
  const add = (index, label, axis, jitter, v1) => {
    const id = `rx-${label}-${String(index).padStart(3, '0')}`;
    const session = `ctm:sess-${label}-${String(index).padStart(3, '0')}`;
    WORLD.vectors.set(id, clusterVector(axis, jitter, next));
    WORLD.labels[id] = label;
    WORLD.rows.push({
      id,
      label,
      session_ref: session,
      lang: index % 4 === 0 ? 'cjk' : 'other',
      v1,
      // timestamp inside the 120-day window, one minute apart
      timestamp: new Date(NOW_MS - (index + 1) * 60_000).toISOString(),
      content: `fixture prompt ${index} for ${label}`,
    });
  };
  for (let index = 0; index < 40; index += 1) {
    // 34 correct v1 prose+owner, 6 v1 code: v1 must be measured, not assumed perfect.
    add(index, 'owner_prose', 0, 0.02, index < 34 ? { family: 'prose', author: 'owner' } : { family: 'code', author: 'agent' });
  }
  for (let index = 0; index < 40; index += 1) {
    add(index, 'code', 1, 0.02, index < 30 ? { family: 'code', author: 'agent' } : { family: 'other', author: 'agent' });
  }
  for (let index = 0; index < 10; index += 1) add(index, 'none', 7, 0.02, { family: 'other', author: 'agent' });
  return WORLD;
}

function insertWorld(db) {
  const statement = db.prepare(`
    INSERT INTO memories (id, source, source_id, memory_type, direction, content, metadata, timestamp)
    VALUES (?, ?, ?, ?, 'outbound', ?, ?, ?)
  `);
  for (const row of WORLD.rows) {
    statement.run(
      row.id,
      routeKnn.ROUTE_SOURCE,
      `src-${row.id}`,
      routeKnn.ROUTE_EXAMPLE_TYPE,
      row.content,
      JSON.stringify({
        label: row.label,
        label_rules: 1,
        evidence: { sink_calls: 0, writing_tools: [], edit_paths: 0, families: [] },
        session_ref: row.session_ref,
        v1: row.v1,
        lang: row.lang,
      }),
      row.timestamp,
    );
  }
}

let dir = null;
let db = null;

// The brain is opened ONCE at module scope (brain.initDb() in before()); each test starts from
// the same seeded world by clearing the two tables it writes and re-inserting the fixtures.
before(() => {
  buildWorld();
  dir = fs.mkdtempSync(path.join(TMP_ROOT, 'brain-'));
  brain.initDb(path.join(dir, 'brain.db'));
  db = brain.getDb();
});
beforeEach(() => {
  db.prepare('DELETE FROM memories').run();
  db.prepare('DELETE FROM kv_store').run();
  insertWorld(db);
});
after(() => {
  try {
    brain.closeDb(true);
  } catch {
    // expected: the file's own handle is already closed — nothing left to close
  }
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  dir = null;
});

// --- The replay ------------------------------------------------------------------

describe('replay writes thresholds and health', () => {
  it('writes a threshold for both separable labels with replay precision >= 0.8', async () => {
    const embeddings = makeFakeEmbeddings(WORLD.vectors);
    const health = await calibration.runRouterCalibration({
      brainDb: db, embeddings, nowMs: NOW_MS, log: { log() {}, error() {} },
      kvStore: kvStoreShim(db),
      readVector: (id) => embeddings.getEntityVector(id),
    });

    const thresholds = JSON.parse(db.prepare('SELECT value FROM kv_store WHERE key = ?').get(calibration.THRESHOLDS_KV_KEY).value);
    assert.deepEqual(Object.keys(thresholds).sort(), ['code', 'owner_prose'], 'a threshold per separable label, and nothing else');
    for (const label of ['owner_prose', 'code']) {
      assert.ok(THRESHOLD_GRID.includes(thresholds[label]), `${label} threshold ${thresholds[label]} is on the allowed grid`);
      assert.ok(health.knn[label].precision >= PRECISION_FLOOR, `${label} replay precision ${health.knn[label].precision} >= 0.8`);
      assert.ok(health.knn[label].predictions >= MIN_PREDICTIONS, `${label} cleared the 10-prediction bar`);
      assert.equal(health.knn[label].n, 40, `${label} is measured over all 40 examples`);
    }
    assert.equal(health.examples_by_label.owner_prose, 40);
    assert.equal(health.examples_by_label.code, 40);
    assert.equal(health.examples_by_label.none, 10);

    const stored = JSON.parse(db.prepare('SELECT value FROM kv_store WHERE key = ?').get(calibration.HEALTH_KV_KEY).value);
    assert.deepEqual(stored, health, 'router.health.v1 holds exactly what was returned');
    assert.equal(stored.at, new Date(NOW_MS).toISOString());
    assert.ok(stored.knn && stored.v1 && stored.by_lang, 'health carries knn, v1 and by_lang');
    assert.ok(stored.by_lang.cjk.owner_prose.recall >= 0, 'recall is split per language');
    // v1 is scored on the same examples: 34/40 prose turns are v1-owner_prose.
    assert.ok(stored.v1.owner_prose.precision > 0 && stored.v1.owner_prose.precision <= 1);
  });

  it('a label with fewer than 30 examples gets no threshold', async () => {
    const embeddings = makeFakeEmbeddings(WORLD.vectors);
    const health = await calibration.runRouterCalibration({
      brainDb: db, embeddings, nowMs: NOW_MS, log: { log() {}, error() {} },
      kvStore: kvStoreShim(db),
      readVector: (id) => embeddings.getEntityVector(id),
    });
    assert.ok(!('none' in health.thresholds), '10 examples is below MIN_EXAMPLES_PER_LABEL');
    assert.equal(MIN_EXAMPLES_PER_LABEL, 30);
    // The label is still REPORTED (its precision is data), it just cannot be routed.
    assert.equal(health.knn.none.n, 10);
    assert.equal(health.knn.none.threshold, null);
  });

  it('leave-one-session-out is real — a session never votes for itself', () => {
    // Two examples in ONE session, in their own direction and label, and a search that can only
    // return those two (the pathological case the exclusion exists for): without the exclusion the
    // session routes itself with a perfect share; with it there is nothing left to vote.
    const session = 'ctm:only-session';
    const next = lcg(7);
    const vectors = new Map([['rx-only-1', clusterVector(5, 0, next)], ['rx-only-2', clusterVector(5, 0, next)]]);
    const insert = db.prepare(`
      INSERT INTO memories (id, source, source_id, memory_type, direction, content, metadata, timestamp)
      VALUES (?, ?, ?, ?, 'outbound', ?, ?, ?)
    `);
    for (const id of vectors.keys()) {
      insert.run(id, routeKnn.ROUTE_SOURCE, `src-${id}`, routeKnn.ROUTE_EXAMPLE_TYPE, `fixture ${id}`,
        JSON.stringify({ label: 'code', label_rules: 1, session_ref: session, v1: { family: 'code', author: 'agent' }, lang: 'other' }),
        new Date(NOW_MS - 3600_000).toISOString());
    }
    const embeddings = makeFakeEmbeddings(vectors);
    const readVector = (id) => embeddings.getEntityVector(id);
    const query = vectors.get('rx-only-1');

    const without = routeKnn.nearestRouteExamples({ embeddings, brainDb: db, vector: query, k: 5, nowMs: NOW_MS, readVector });
    assert.equal(without.length, 2, 'both same-session turns are neighbours when nothing is excluded');
    assert.deepEqual(routeKnn.voteLabels(without).top, { label: 'code', share: 1 });

    const withExclusion = routeKnn.nearestRouteExamples({
      embeddings, brainDb: db, vector: query, k: 5, nowMs: NOW_MS, excludeSessionRef: session, readVector,
    });
    assert.deepEqual(withExclusion, [], 'the only neighbours were this session\'s own turns');
    assert.deepEqual(routeKnn.voteLabels(withExclusion), { shares: {}, top: null, n: 0 }, 'no neighbours, no vote');
  });

  it('the neighbour set honours the window, the archive flag and the source', () => {
    const embeddings = makeFakeEmbeddings(WORLD.vectors);
    const readVector = (id) => embeddings.getEntityVector(id);
    const query = WORLD.vectors.get('rx-code-000');
    const find = () => routeKnn.nearestRouteExamples({
      embeddings, brainDb: db, vector: query, k: 60, nowMs: NOW_MS, readVector,
    }).map((neighbour) => neighbour.memory_id);
    const before = find();
    assert.ok(before.includes('rx-code-001'), 'a live example is a neighbour');

    db.prepare("UPDATE memories SET archived_at = datetime('now') WHERE id = 'rx-code-001'").run();
    assert.ok(!find().includes('rx-code-001'), 'an archived example is not');

    db.prepare("UPDATE memories SET timestamp = ? WHERE id = 'rx-code-002'").run(new Date(NOW_MS - 200 * 24 * 3600 * 1000).toISOString());
    assert.ok(!find().includes('rx-code-002'), 'an example older than the 120-day window is not');

    db.prepare("UPDATE memories SET source = 'memda-writing' WHERE id = 'rx-code-003'").run();
    assert.ok(!find().includes('rx-code-003'), 'a row of another source is not a route example');
  });
});

// --- The replay is in-memory and yields ---------------------------------------------------

describe('the replay never runs a vector-table KNN and never blocks the thread', () => {
  it('performs ZERO sqlite-vec searches across the whole 90-example replay', async () => {
    // The old replay called `nearestRouteExamples` — one synchronous whole-table KNN per example —
    // 90 times. The fix scores the in-memory example set instead, so the count must be exactly 0.
    const base = makeFakeEmbeddings(WORLD.vectors);
    let searches = 0;
    const embeddings = {
      ...base,
      searchSimilarMemories(...args) {
        searches += 1;
        return base.searchSimilarMemories(...args);
      },
    };
    const health = await calibration.runRouterCalibration({
      brainDb: db, embeddings, nowMs: NOW_MS, log: { log() {}, error() {} },
      kvStore: kvStoreShim(db),
      readVector: (id) => base.getEntityVector(id),
    });
    assert.equal(health.examples, 90, 'every example was still replayed');
    assert.equal(searches, 0, 'the replay touches no vector table');
  });

  it('yields to the event loop mid-replay, so a pending callback runs first', async () => {
    // A clock advancing 30 ms per read crosses the 25 ms budget on the very first between-example
    // check, so the replay must await a macrotask before it can resolve. The old synchronous code
    // cannot: its value resolves through the microtask queue, which runs BEFORE any setImmediate,
    // so `immediateFired` would still be false.
    const embeddings = makeFakeEmbeddings(WORLD.vectors);
    let clockMs = 0;
    const clock = () => (clockMs += 30);
    let immediateFired = false;
    setImmediate(() => { immediateFired = true; });
    const health = await calibration.runRouterCalibration({
      brainDb: db, embeddings, nowMs: NOW_MS, log: { log() {}, error() {} },
      kvStore: kvStoreShim(db),
      readVector: (id) => embeddings.getEntityVector(id),
      clock,
    });
    assert.equal(health.examples, 90);
    assert.equal(immediateFired, true, 'a scheduled setImmediate ran before the replay resolved');
  });

  it('reproduces the exact vector-search neighbour answer on the fixture world', async () => {
    // The "keep every existing assertion's meaning" evidence, made explicit: for EVERY fixture
    // example, the in-memory KNN returns byte-for-byte the neighbours the live `nearestRouteExamples`
    // (fake vector search) returns. The fixture vectors are unit-normalised, so the store's L2 order
    // and the cosine order coincide and the top-k cannot differ.
    const embeddings = makeFakeEmbeddings(WORLD.vectors);
    const readVector = (id) => embeddings.getEntityVector(id);
    const examples = routeKnn.loadRouteExamples(db, { nowMs: NOW_MS, windowDays: 120 });
    const pool = examples.map((example) => ({ ...example, vector: readVector(example.id) }));
    assert.equal(pool.length, 90);
    for (const example of pool) {
      const viaSearch = routeKnn.nearestRouteExamples({
        embeddings, brainDb: db, vector: example.vector, k: K, nowMs: NOW_MS,
        excludeSessionRef: example.session_ref, readVector,
      });
      const inMemory = await routeKnn.nearestAmongExamples({
        vector: example.vector, examples: pool, k: K,
        excludeSessionRef: example.session_ref, excludeMemoryId: example.id,
      });
      assert.deepEqual(inMemory, viaSearch, `in-memory neighbours equal the search's for ${example.id}`);
    }
  });

  it('nearestAmongExamples excludes the querying example even with no session_ref', async () => {
    // The in-memory twin's own contract: identical cosine, identical sort, and a self-vote is
    // impossible even when the example carries no session to exclude it by.
    const examples = [
      { id: 'a', label: 'code', session_ref: null, lang: 'other', vector: [1, 0, 0] },
      { id: 'b', label: 'owner_prose', session_ref: null, lang: 'other', vector: [0.6, 0.8, 0] },
      { id: 'c', label: 'code', session_ref: null, lang: 'cjk', vector: [0, 1, 0] },
    ];
    const neighbours = await routeKnn.nearestAmongExamples({
      vector: [1, 0, 0], examples, k: 5, excludeMemoryId: 'a',
    });
    assert.deepEqual(neighbours.map((neighbour) => neighbour.memory_id), ['b', 'c'], 'the query is not its own neighbour');
    assert.ok(Math.abs(neighbours[0].similarity - 0.6) < 1e-9, 'the cosine is the true one');
    assert.equal(neighbours[1].similarity, 0, 'an orthogonal example scores 0');

    const bySession = await routeKnn.nearestAmongExamples({
      vector: [1, 0, 0], examples: [
        { id: 'a', label: 'code', session_ref: 'ctm:s', lang: 'other', vector: [1, 0, 0] },
        { id: 'b', label: 'code', session_ref: 'ctm:s', lang: 'other', vector: [0.9, 0.1, 0] },
      ], k: 5, excludeSessionRef: 'ctm:s',
    });
    assert.deepEqual(bySession, [], 'leave-one-session-out removes the whole session');
  });
});

// --- the in-set path: nearestRouteExamples scores the corpus, never the whole vector table ---------
//
// Real-store half: away from the fixture's indexed fake, `nearestRouteExamples`
// must read the in-window examples' stored vectors and take the cosine — not run a whole-table
// `searchSimilarMemories` per routing decision (a brute force that is expensive on every
// turn). The search is kept only as a bounded fallback.

describe('nearestRouteExamples scores the route-example set in memory', () => {
  it('a small corpus runs ZERO sqlite-vec searches and matches the whole-table search', () => {
    const base = makeFakeEmbeddings(WORLD.vectors);
    let searches = 0;
    const embeddings = {
      ...base,
      searchSimilarMemories(...args) { searches += 1; return base.searchSimilarMemories(...args); },
    };
    const readVector = (id) => base.getEntityVector(id);
    const query = WORLD.vectors.get('rx-code-000');

    const inSet = routeKnn.nearestRouteExamples({ embeddings, brainDb: db, vector: query, k: routeKnn.K, nowMs: NOW_MS, readVector });
    assert.equal(searches, 0, 'the small-corpus path never touches the vector table');
    assert.equal(inSet.length, routeKnn.K, 'a full k of neighbours');

    const reference = routeKnn.nearestViaSearch({ embeddings, brainDb: db, vector: query, k: routeKnn.K, nowMs: NOW_MS, readVector });
    assert.equal(searches, 1, 'the reference path IS the whole-table search');
    assert.deepEqual(inSet, reference, 'same neighbours, order and similarities as the brute-force search');
  });

  it('drops an example whose stored vector cannot be read', () => {
    const embeddings = makeFakeEmbeddings(WORLD.vectors);
    const readVector = (id) => (String(id) === 'rx-code-001' ? null : embeddings.getEntityVector(id));
    const query = WORLD.vectors.get('rx-code-000');
    const neighbours = routeKnn.nearestRouteExamples({ embeddings, brainDb: db, vector: query, k: 60, nowMs: NOW_MS, readVector });
    assert.ok(neighbours.length > 0, 'the readable examples are still neighbours');
    assert.ok(!neighbours.some((neighbour) => neighbour.memory_id === 'rx-code-001'), 'a no-vector example is not a neighbour');
  });

  it('falls back to the whole-table search above the in-set cap', () => {
    const rows = Array.from({ length: routeKnn.IN_SET_MAX_EXAMPLES + 1 }, (_, index) => ({
      id: `big-${index}`, timestamp: new Date(NOW_MS).toISOString(), metadata: JSON.stringify({ label: 'code' }),
    }));
    const bigHandle = { prepare: () => ({ all: () => rows }) };
    let searches = 0;
    const embeddings = { searchSimilarMemories: () => { searches += 1; return [{ id: 'big-0', distance: 0.5 }]; } };
    const out = routeKnn.nearestRouteExamples({
      embeddings, brainDb: bigHandle, vector: [1, 0, 0], k: 5, nowMs: NOW_MS, readVector: () => [1, 0, 0],
    });
    assert.equal(searches, 1, 'above the cap the search runs');
    assert.deepEqual(out.map((neighbour) => neighbour.memory_id), ['big-0']);
  });

  it('falls back to the search when the corpus has no readable vector at all', () => {
    // The task-router fixture's shape: a brain with no vector table — the indexed search is then the
    // only source of similarity, exactly as before this change.
    const base = makeFakeEmbeddings(WORLD.vectors);
    let searches = 0;
    const embeddings = { ...base, searchSimilarMemories(...args) { searches += 1; return base.searchSimilarMemories(...args); } };
    const out = routeKnn.nearestRouteExamples({
      embeddings, brainDb: db, vector: WORLD.vectors.get('rx-code-000'), k: 5, nowMs: NOW_MS, readVector: () => null,
    });
    assert.equal(searches, 1, 'no readable vector ⇒ the search path');
    assert.equal(out.length, 5);
  });
});

// --- The score convention ---------------------------------------------------------------

describe('similarity convention and the vote', () => {
  it('voteLabels shares sum to 1 and are similarity-weighted', () => {
    const vote = routeKnn.voteLabels([
      { label: 'code', similarity: 0.9 },
      { label: 'code', similarity: 0.3 },
      { label: 'owner_prose', similarity: 0.8 },
    ]);
    const sum = Object.values(vote.shares).reduce((total, share) => total + share, 0);
    assert.ok(Math.abs(sum - 1) < 1e-12, `shares sum to 1 (got ${sum})`);
    assert.equal(vote.top.label, 'code', '2.2/2.0... the heavier label wins');
    assert.ok(Math.abs(vote.shares.code - 1.2 / 2.0) < 1e-12);
    assert.equal(vote.n, 3);
    assert.deepEqual(routeKnn.voteLabels([]), { shares: {}, top: null, n: 0 });
    assert.deepEqual(routeKnn.voteLabels([{ label: 'code', similarity: 0 }]), { shares: {}, top: null, n: 0 });
  });

  it('similarityFromDistance inverts the real store metric (L2, unit-normalised rows)', () => {
    // The convention, read from the code that produces the number:
    //   packages/agent/embeddings.js:1751-1771  `SELECT m.*, v.distance` — searchSimilarMemories returns a
    //                                   raw vec0 DISTANCE, never a similarity (callers only sort on it).
    //   packages/agent/embeddings.js:1275       the vec0 table is declared with no `distance_metric=`
    //                                   (`CREATE VIRTUAL TABLE ... USING vec0(embedding <type>)`),
    //                                   so sqlite-vec's default L2 metric applies.
    //   packages/agent/embeddings.js:1211-1233  the stored vectors are L2-normalised before the write, so
    //                                   ||a-b||² = 2 - 2·cos and cos = 1 - d²/2.
    // Measured against sqlite-vec 0.1.9 with two unit vectors at cos 0.6: distance 0.8944271802902222
    // (= sqrt(2 - 1.2)); at cos 0: 1.4142135381698608 (= sqrt(2)).
    assert.equal(routeKnn.similarityFromDistance(0), 1);
    assert.ok(Math.abs(routeKnn.similarityFromDistance(0.8944271802902222) - 0.6) < 1e-6);
    assert.equal(routeKnn.similarityFromDistance(Math.SQRT2), 0, 'orthogonal vectors clamp to 0');
    assert.equal(routeKnn.similarityFromDistance(9), 0, 'far vectors never go negative');
    assert.equal(routeKnn.similarityFromDistance(undefined), 0);

    // The exact path: a decoded int8 row keeps the direction, so its cosine is the true one.
    const int8Row = Buffer.from([126, 0, 0].map((value) => (value > 127 ? value - 256 : value)));
    assert.deepEqual(routeKnn.decodeVector(int8Row, 3), [126, 0, 0]);
    assert.equal(routeKnn.cosineSimilarity([1, 0, 0], [126, 0, 0]), 1);
    assert.equal(routeKnn.cosineSimilarity([1, 0, 0], [0, 5, 0]), 0);
    assert.equal(routeKnn.cosineSimilarity([1, 0], [1, 0, 0]), 0, 'a dimension mismatch is not a match');
    const floats = Buffer.alloc(8);
    floats.writeFloatLE(1, 0);
    floats.writeFloatLE(0, 4);
    assert.deepEqual(routeKnn.decodeVector(floats, 2), [1, 0]);
    assert.equal(routeKnn.decodeVector(Buffer.alloc(3), 5), null, 'an unexpected width is not decoded');
  });

  it('matches the REAL vector store, whose int8 distance the naive conversion cannot rescale', (t) => {
    // The second half: the conversion is checked against the store itself, not only against the
    // formula. The table below is the one the shipping local model gets — `int8[N]` declared by
    // `_vecColType` (embeddings.js:1211-1213), every bind through
    // `vec_quantize_int8(vec_f32(?),'unit')` (embeddings.js:1229-1233) — so `v.distance` comes from
    // sqlite-vec's int8 KNN, in that store's own units. Skipped where sqlite-vec is not installed,
    // exactly like tests-integration/embedding-vector-store.test.js.
    let sqliteVec = null;
    try {
      sqliteVec = require('sqlite-vec');
    } catch {
      sqliteVec = null; // expected: sqlite-vec is optional — the store cannot be exercised without it
    }
    if (!sqliteVec) return t.skip('sqlite-vec unavailable');

    const dimensions = 4;
    const store = new Database(':memory:');
    try {
      try {
        sqliteVec.load(store);
      } catch {
        return t.skip('sqlite-vec unavailable'); // expected: the extension binary does not load on this platform
      }
      const unit = (vector) => {
        const length = Math.hypot(...vector);
        return vector.map((value) => value / length);
      };
      const catalog = {
        a: unit([1, 0, 0, 0]),
        b: unit([0.6, 0.8, 0, 0]), // cos(a,b) = 0.6 exactly
        c: unit([0, 1, 0, 0]), // cos(a,c) = 0
      };
      store.exec(`
        CREATE TABLE memories (id TEXT PRIMARY KEY, source TEXT, memory_type TEXT, archived_at TEXT, timestamp TEXT, content TEXT, metadata TEXT);
        CREATE TABLE embedding_map (rowid INTEGER PRIMARY KEY AUTOINCREMENT, entity_id TEXT, entity_type TEXT, model TEXT, created_at TEXT, UNIQUE(entity_id, model));
        CREATE TABLE brain_row_clock (table_name TEXT, row_id TEXT, updated_at TEXT);
        CREATE VIRTUAL TABLE embedding_vec_ollama USING vec0(embedding int8[${dimensions}]);
      `);
      const insertMemory = store.prepare("INSERT INTO memories (id, source, memory_type, timestamp, content, metadata) VALUES (?, 'memda-router', 'route_example', ?, ?, ?)");
      const insertMap = store.prepare("INSERT INTO embedding_map (entity_id, entity_type, model) VALUES (?, 'memory', 'nomic-embed-text')");
      const insertVec = store.prepare(`INSERT INTO embedding_vec_ollama (rowid, embedding) VALUES (?, vec_quantize_int8(vec_f32(?),'unit'))`);
      for (const [key, vector] of Object.entries(catalog)) {
        insertMemory.run(`mem-${key}`, new Date(NOW_MS).toISOString(), `fixture ${key}`,
          JSON.stringify({ label: key === 'a' ? 'owner_prose' : 'code', session_ref: `ctm:${key}`, lang: 'other' }));
        insertVec.run(BigInt(insertMap.run(`mem-${key}`).lastInsertRowid), JSON.stringify(vector));
      }
      // embeddings.js:1751-1768, verbatim in shape: `SELECT m.*, v.distance` from the int8 table.
      const embeddings = {
        getModelConfig: () => ({ name: 'nomic-embed-text', key: 'ollama', quantize: 'int8', dimensions }),
        searchSimilarMemories(query, limit = 10) {
          return store.prepare(`
            SELECT m.*, v.distance
              FROM embedding_vec_ollama v
              JOIN embedding_map em ON em.rowid = v.rowid
              JOIN memories m ON m.id = em.entity_id
             WHERE v.embedding MATCH vec_quantize_int8(vec_f32(?),'unit') AND k = ?
               AND em.entity_type = 'memory' AND em.model = 'nomic-embed-text'
             ORDER BY v.distance LIMIT ?
          `).all(JSON.stringify(query), limit * 4, limit);
        },
      };

      const raw = embeddings.searchSimilarMemories(catalog.a, 3);
      assert.equal(raw[0].distance, 0, 'a row is at distance 0 from itself');
      assert.ok(raw[1].distance > 100, `the int8 store reports ${raw[1].distance}, an int8-domain distance`);
      assert.equal(routeKnn.similarityFromDistance(raw[1].distance), 0,
        'the naive 1 - d²/2 collapses on an int8 table — which is why similarity comes from the vectors');

      const neighbours = routeKnn.nearestRouteExamples({
        embeddings, brainDb: store, vector: catalog.a, k: 3,
        readVector: routeKnn.makeStoredVectorReader({ brainDb: store, embeddings }),
      });
      assert.deepEqual(neighbours.map((neighbour) => neighbour.memory_id), ['mem-a', 'mem-b', 'mem-c'], 'ordered by the store');
      assert.equal(neighbours[0].similarity, 1);
      assert.ok(Math.abs(neighbours[1].similarity - 0.6) < 0.02, `mem-b similarity ${neighbours[1].similarity} ≈ the true cosine 0.6`);
      assert.equal(neighbours[2].similarity, 0);
    } finally {
      store.close();
    }
  });

  it('reads stored vectors through the brain own reader when none is injected (memoised per brain)', (t) => {
    // No `readVector` ⇒ `nearestRouteExamples` builds `makeStoredVectorReader` itself and memoises it
    // per brain handle. The fake search THROWS, so reaching an answer at all proves the in-set path.
    let sqliteVec = null;
    try {
      sqliteVec = require('sqlite-vec');
    } catch {
      sqliteVec = null; // expected: sqlite-vec is optional — the store cannot be exercised without it
    }
    if (!sqliteVec) return t.skip('sqlite-vec unavailable');

    const dimensions = 4;
    const store = new Database(':memory:');
    try {
      try {
        sqliteVec.load(store);
      } catch {
        return t.skip('sqlite-vec unavailable'); // expected: the extension binary does not load here
      }
      store.exec(`
        CREATE TABLE memories (id TEXT PRIMARY KEY, source TEXT, memory_type TEXT, archived_at TEXT, timestamp TEXT, content TEXT, metadata TEXT);
        CREATE TABLE embedding_map (rowid INTEGER PRIMARY KEY AUTOINCREMENT, entity_id TEXT, entity_type TEXT, model TEXT, created_at TEXT, UNIQUE(entity_id, model));
        CREATE TABLE brain_row_clock (table_name TEXT, row_id TEXT, updated_at TEXT);
        CREATE VIRTUAL TABLE embedding_vec_ollama USING vec0(embedding int8[${dimensions}]);
      `);
      const unit = (vector) => {
        const length = Math.hypot(...vector);
        return vector.map((value) => value / length);
      };
      const catalog = {
        a: unit([1, 0, 0, 0]),
        b: unit([0.6, 0.8, 0, 0]), // cos(a,b) = 0.6
        c: unit([0, 1, 0, 0]), // cos(a,c) = 0
      };
      const insertMemory = store.prepare("INSERT INTO memories (id, source, memory_type, timestamp, content, metadata) VALUES (?, 'memda-router', 'route_example', ?, ?, ?)");
      const insertMap = store.prepare("INSERT INTO embedding_map (entity_id, entity_type, model) VALUES (?, 'memory', 'nomic-embed-text')");
      const insertVec = store.prepare("INSERT INTO embedding_vec_ollama (rowid, embedding) VALUES (?, vec_quantize_int8(vec_f32(?),'unit'))");
      for (const [key, vector] of Object.entries(catalog)) {
        insertMemory.run(`mem-${key}`, new Date(NOW_MS).toISOString(), `fixture ${key}`,
          JSON.stringify({ label: key === 'a' ? 'owner_prose' : 'code', session_ref: `ctm:${key}`, lang: 'other' }));
        insertVec.run(BigInt(insertMap.run(`mem-${key}`).lastInsertRowid), JSON.stringify(vector));
      }
      const embeddings = {
        getModelConfig: () => ({ name: 'nomic-embed-text', key: 'ollama', quantize: 'int8', dimensions }),
        searchSimilarMemories() { throw new Error('the in-set path must not search'); },
      };

      const first = routeKnn.nearestRouteExamples({ embeddings, brainDb: store, vector: catalog.a, k: 3 });
      const second = routeKnn.nearestRouteExamples({ embeddings, brainDb: store, vector: catalog.a, k: 3 });
      assert.deepEqual(first.map((neighbour) => neighbour.memory_id), ['mem-a', 'mem-b', 'mem-c'], 'ordered by the store');
      assert.equal(first[0].similarity, 1);
      assert.ok(Math.abs(first[1].similarity - 0.6) < 0.02, `mem-b similarity ${first[1].similarity} ≈ the true cosine 0.6`);
      assert.deepEqual(second, first, 'the memoised default reader serves the second call');
    } finally {
      store.close();
    }
  });
});

// --- the job descriptor -------------------------------------------------------------------------

describe('router-calibration job descriptor', () => {
  const envKey = 'MEMDA_ROUTER_CALIBRATION';
  let saved;
  beforeEach(() => { saved = process.env[envKey]; });
  afterEach(() => {
    if (saved === undefined) delete process.env[envKey];
    else process.env[envKey] = saved;
  });

  it('declares the shape and claims no home slot when the flag is off', async () => {
    process.env[envKey] = '0';
    const calls = [];
    const descriptor = calibration.routerCalibrationJobDescriptor({
      runIfHome: (name, fn) => { calls.push(name); return fn(); },
      log: { log() {}, error() {} },
      deps: { openBrain: () => db, runRouterCalibration: () => ({ ok: true }) },
    });
    assert.equal(descriptor.name, 'router-calibration');
    assert.equal(descriptor.placement, 'home');
    assert.equal(descriptor.networkClass, 'local');
    assert.equal(descriptor.intervalMs, 24 * 60 * 60 * 1000);
    assert.equal(descriptor.pool, 'io');
    assert.equal(descriptor.lane, 2);
    assert.equal(descriptor.priority, 8);
    assert.equal(descriptor.restartCatchupPolicy, 'defer');
    assert.equal(descriptor.startDelayMs, 40 * 60 * 1000);
    assert.deepEqual(await descriptor.run(), { skipped: 'flag_off' });
    assert.deepEqual(calls, [], 'an off flag never claims the home slot');

    process.env[envKey] = '1';
    assert.deepEqual(await descriptor.run(), { ok: true });
    assert.deepEqual(calls, ['router-calibration'], 'the work runs inside runIfHome');
  });

  // The job still skips with 'no_brain' when the open throws — an absent brain is
  // expected on a non-owner host — but a THROWING open is now reported once per process per reason
  // (class only), so a broken path resolver cannot look like an ordinary "no brain here".
  it('a throwing openBrain is logged once with its class, and the skip is unchanged', async () => {
    process.env[envKey] = '1';
    const lines = [];
    const real = console.error;
    console.error = (...args) => { lines.push(args.map(String).join(' ')); };
    try {
      const failing = () => { throw Object.assign(new Error('cannot open /home/someone/.memda/brain.db'), { code: 'SQLITE_CANTOPEN' }); };
      const descriptor = calibration.routerCalibrationJobDescriptor({
        runIfHome: (name, fn) => fn(),
        log: { log() {}, error() {} },
        deps: { openBrain: failing, runRouterCalibration: () => ({ ok: true }) },
      });
      assert.deepEqual(await descriptor.run(), { skipped: 'no_brain' });
      assert.deepEqual(await descriptor.run(), { skipped: 'no_brain' }, 'a second run skips the same way');
      const reported = lines.filter((line) => line.includes('reason=brain_open_failed'));
      assert.equal(reported.length, 1, `one line per process per reason (got ${JSON.stringify(lines)})`);
      assert.match(reported[0], /^\[router-calibration\] /);
      assert.match(reported[0], /class=SQLITE_CANTOPEN/);
      assert.ok(!reported[0].includes('/home/someone'), 'the error MESSAGE never rides the line');

      // The contrast that keeps the line meaningful: an open that returns nothing logs NOTHING.
      lines.length = 0;
      const quiet = calibration.routerCalibrationJobDescriptor({
        runIfHome: (name, fn) => fn(),
        log: { log() {}, error() {} },
        deps: { openBrain: () => null, runRouterCalibration: () => ({ ok: true }) },
      });
      assert.deepEqual(await quiet.run(), { skipped: 'no_brain' });
      assert.deepEqual(lines, [], 'an absent brain is not a failure');
    } finally {
      console.error = real;
    }
  });
});

// --- The CLI -----------------------------------------------------------------------------

describe('router-eval prints a fixture kv and writes nothing', () => {
  let fixtureSeq = 0;
  function fixtureDb(health, thresholds) {
    fixtureSeq += 1;
    const file = path.join(dir, `eval-fixture-${fixtureSeq}.db`);
    const handle = new Database(file);
    handle.exec('CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT)');
    handle.prepare('INSERT INTO kv_store (key, value) VALUES (?, ?)').run(calibration.HEALTH_KV_KEY, JSON.stringify(health));
    handle.prepare('INSERT INTO kv_store (key, value) VALUES (?, ?)').run(calibration.THRESHOLDS_KV_KEY, JSON.stringify(thresholds));
    handle.close();
    return file;
  }

  const HEALTH = {
    at: '2026-11-16T12:00:00.000Z',
    window_days: 120,
    examples: 90,
    examples_by_label: { owner_prose: 40, code: 40, none: 10 },
    thresholds: { owner_prose: 0.55, code: 0.6 },
    knn: {
      owner_prose: { precision: 0.91, recall: 0.85, n: 40, predictions: 37, threshold: 0.55 },
      code: { precision: 0.88, recall: 0.8, n: 40, predictions: 36, threshold: 0.6 },
      none: { precision: 0, recall: 0, n: 10, predictions: 0, threshold: null },
    },
    v1: {
      owner_prose: { precision: 0.85, recall: 0.85, n: 40 },
      code: { precision: 0.75, recall: 0.75, n: 40 },
      none: { precision: 0, recall: 0, n: 10 },
    },
    by_lang: { cjk: { owner_prose: { recall: 0.8, n: 10 } }, other: { code: { recall: 0.82, n: 30 } } },
  };

  it('prints the confusion table', () => {
    const file = fixtureDb(HEALTH, { owner_prose: 0.55, code: 0.6 });
    const result = spawnSync(process.execPath, [CLI, '--db', file], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /router\.health\.v1/);
    assert.match(result.stdout, /label\s+n\s+knn_prec/);
    assert.match(result.stdout, /owner_prose\s+40\s+0\.910\s+0\.850\s+0\.55\s+0\.850\s+0\.850/);
    assert.match(result.stdout, /code\s+40\s+0\.880\s+0\.800\s+0\.60\s+0\.750\s+0\.750/);
    assert.match(result.stdout, /thresholds: \{"owner_prose":0\.55,"code":0\.6\}/);
    assert.match(result.stdout, /recall\[cjk\]: owner_prose=0\.800 \(n=10\)/);
  });

  it('opens the fixture read-only and writes nothing', () => {
    const file = fixtureDb(HEALTH, { owner_prose: 0.55 });
    const before = fs.statSync(file);
    const bytesBefore = fs.readFileSync(file);
    const result = spawnSync(process.execPath, [CLI, '--db', file, '--json'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.health.examples, 90);
    assert.deepEqual(parsed.thresholds, { owner_prose: 0.55 });
    const after = fs.statSync(file);
    assert.equal(after.size, before.size, 'size unchanged');
    assert.equal(after.mtimeMs, before.mtimeMs, 'mtime unchanged');
    assert.deepEqual(fs.readFileSync(file), bytesBefore, 'bytes unchanged');

    const handle = new Database(file, { readonly: true, fileMustExist: true });
    try {
      assert.throws(() => handle.prepare('INSERT INTO kv_store (key, value) VALUES (?, ?)').run('x', 'y'), /readonly|read-only/i);
    } finally {
      handle.close();
    }
  });

  it('refuses --recompute without --db, and reports a missing health row without failing', () => {
    const noDb = spawnSync(process.execPath, [CLI, '--recompute'], { encoding: 'utf8' });
    assert.equal(noDb.status, 2);
    assert.match(noDb.stderr, /needs --db/);

    const empty = path.join(dir, 'empty.db');
    new Database(empty).close();
    const missing = spawnSync(process.execPath, [CLI, '--db', empty], { encoding: 'utf8' });
    assert.equal(missing.status, 0, missing.stderr);
    assert.match(missing.stdout, /no calibration row yet/);
  });

  it('--recompute writes the two kv rows onto the COPY, and refuses a live path', async () => {
    // The write half of the CLI, driven through its own seam (a fixture clean of any embedder). The
    // copy is a copy: the brain the fixtures live in is never the target.
    const copy = path.join(dir, 'recompute-copy.db');
    // The brain runs in WAL mode: checkpoint first, or the copy is missing the newest rows.
    db.pragma('wal_checkpoint(TRUNCATE)');
    fs.copyFileSync(brain.getDbPath(), copy);
    assert.doesNotThrow(() => routerEval.assertNotLiveBrain(copy), 'a copy outside every live dir is allowed');
    const embeddings = makeFakeEmbeddings(WORLD.vectors);
    const result = await routerEval.recompute({
      dbPath: copy,
      log: { log() {}, error() {} },
      embeddings,
      readVector: (id) => embeddings.getEntityVector(id),
    });
    assert.equal(result.examples, 90);
    const copyHandle = new Database(copy, { readonly: true });
    try {
      const thresholds = JSON.parse(copyHandle.prepare('SELECT value FROM kv_store WHERE key = ?').get(calibration.THRESHOLDS_KV_KEY).value);
      assert.deepEqual(Object.keys(thresholds).sort(), ['code', 'owner_prose']);
      const health = JSON.parse(copyHandle.prepare('SELECT value FROM kv_store WHERE key = ?').get(calibration.HEALTH_KV_KEY).value);
      assert.equal(health.examples, 90);
    } finally {
      copyHandle.close();
    }
    // The original brain this test's fixtures live in was not written by the CLI run.
    assert.equal(db.prepare('SELECT value FROM kv_store WHERE key = ?').get(calibration.HEALTH_KV_KEY), undefined);

    // A path inside a live data dir is refused outright (the replay writes kv rows).
    const liveDir = fs.mkdtempSync(path.join(TMP_ROOT, 'fake-live-'));
    const savedDir = process.env.MEMDA_LIVE_DATA_DIR;
    process.env.MEMDA_LIVE_DATA_DIR = liveDir;
    try {
      const liveFile = path.join(liveDir, 'brain.db');
      fs.copyFileSync(brain.getDbPath(), liveFile);
      assert.throws(() => routerEval.assertNotLiveBrain(liveFile), /refuses this host's live brain/);
      const code = await routerEval.main(['--recompute', '--db', liveFile], { log: { log() {}, error() {} } });
      assert.equal(code, 1, 'the CLI refuses with a failure code, not a write');
    } finally {
      if (savedDir === undefined) delete process.env.MEMDA_LIVE_DATA_DIR;
      else process.env.MEMDA_LIVE_DATA_DIR = savedDir;
    }
  });
});
