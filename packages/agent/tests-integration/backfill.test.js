'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

const brain = require('../brain');
const embeddings = require('../embeddings');
const backfill = require('../loops/backfill');
// Open each describe's brain through the sanctioned temp-brain-db seam
// (byte copy of the pre-migrated template) instead of a literal brain.initDb().
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const runtimeExecutionContext = require('../lib/runtime-execution-context');
const { classifyMemory, runOnce, getProgress, reset } = backfill;

it('noise phase mirrors exactly the owner-confirmed mutations before advancing its cursor', async () => {
  const { noiseStripBatch } = require('../loops/backfill-phases');
  const events = [];
  const content = '<system-reminder>internal noise</system-reminder>Keep this useful memory';
  const rows = [{ id: 'memory-1', content }, { id: 'memory-2', content }];
  const result = await noiseStripBatch({
    brain: {
      getKv: () => null,
      getDb: () => ({ prepare: () => ({ all: () => rows }) }),
      mirrorMemoryToShadow: (id) => events.push(['mirror', id]),
    },
    stripNoise: () => 'Keep this useful memory',
    retryWrite: async (_name, write) => write(),
    brainWrite: async (name, mutations) => {
      assert.equal(name, 'backfillStripNoiseBatch');
      assert.deepEqual(mutations.map(({ id }) => id), ['memory-1', 'memory-2']);
      events.push(['owner-write']);
      // One row was concurrently changed: only the owner's committed IDs mirror.
      return { stripped: 1, strippedIds: ['memory-1'] };
    },
    setKv: async (_name, key, value) => events.push(['cursor', key, value]),
    cursorKey: 'noise-cursor', doneKey: 'noise-done', batchSize: 2,
  });
  assert.equal(result, 1);
  assert.deepEqual(events, [
    ['owner-write'], ['mirror', 'memory-1'], ['cursor', 'noise-cursor', 'memory-2'],
  ]);
});

describe('backfill - classifyMemory', () => {
  it('classifies deployment content as technical/deployment', () => {
    const result = classifyMemory({ content: 'The deploy to production failed with a timeout', source: 'slack', source_channel: 'eng-platform' });
    assert.equal(result.domain, 'technical');
    assert.equal(result.topic, 'deployment');
  });

  it('classifies hiring content as work/hiring', () => {
    const result = classifyMemory({ content: 'candidate', source: 'slack', source_channel: 'general' });
    assert.equal(result.domain, 'work');
    assert.equal(result.topic, 'hiring');
  });

  it('classifies database content as technical/database', () => {
    const result = classifyMemory({ content: 'The postgres migration is taking too long on the large table', source: 'slack' });
    assert.equal(result.domain, 'technical');
    assert.equal(result.topic, 'database');
  });

  it('classifies social content from random channel', () => {
    const result = classifyMemory({ content: 'Anyone want to grab lunch today?', source: 'slack', source_channel: 'random' });
    assert.equal(result.domain, 'social');
    assert.equal(result.topic, 'random');
  });

  it('classifies meeting content as admin/meetings', () => {
    const result = classifyMemory({ content: 'Reminder: standup at 10am', source: 'slack', source_channel: 'team' });
    assert.equal(result.domain, 'admin');
    assert.equal(result.topic, 'meetings');
  });

  it('falls back to channel name for topic when no keyword match', () => {
    const result = classifyMemory({ content: 'Hello everyone', source: 'slack', source_channel: 'eng-platform' });
    assert.equal(result.domain, 'technical'); // channel contains 'engineering' pattern
    assert.equal(result.topic, 'eng-platform');
  });

  it('defaults to work domain for unrecognized content', () => {
    const result = classifyMemory({ content: 'Some generic update about the project', source: 'slack' });
    assert.equal(result.domain, 'work');
  });

  it('handles null/empty content gracefully', () => {
    const result = classifyMemory({ content: null, source: 'test' });
    assert.equal(result.domain, 'work');
    assert.equal(result.topic, null);
  });
});

describe('backfill - runOnce', () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-backfill-test-'));
    cloneDb(tmpDir, { name: 'test.db' });
    brain.setOwner('name', 'TestOwner');

    // Insert memories in "done" state but without classification
    for (let i = 0; i < 5; i++) {
      brain.insertMemory({
        source: 'test', memory_type: 'message_received',
        content: `The deploy pipeline failed with error ${i}`,
        timestamp: `2026-03-22T10:0${i}:00Z`,
      });
    }
    // Mark all as extraction done
    const mems = brain.listMemories({ extractionStatus: 'pending' });
    for (const m of mems) {
      brain.updateMemoryExtraction(m.id, 'done');
    }
  });

  after(() => {
    brain.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reports unclassified memories in progress', () => {
    const progress = getProgress();
    assert.equal(progress.unclassified, 5);
    assert.equal(progress.done, false);
  });

  it('phaseBudget runs one durable daemon phase and leaves classification for the next invocation', async () => {
    const result = await runOnce({ phaseBudget: 1 });

    assert.equal(result.phase, 'noise');
    assert.equal(result.hasMore, true);
    assert.equal(result.classified, 0, 'the next phase must not run in this daemon slice');
    assert.deepEqual(JSON.parse(brain.getKv('backfill:phase')), {
      schemaVersion: 1, phase: 'classify', modelGeneration: null,
    });
    assert.equal(getProgress().unclassified, 5);
  });

  it('does not advance a durable phase when the runtime worker signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    await assert.rejects(
      () => runtimeExecutionContext.run({ signal: controller.signal }, () => runOnce({ phaseBudget: 1 })),
      (error) => error?.code === 'ABORT_ERR',
    );
    assert.equal(JSON.parse(brain.getKv('backfill:phase')).phase, 'classify');
    assert.equal(getProgress().unclassified, 5);
  });

  it('classifies memories without embeddings (no API key)', async () => {
    const result = await runOnce();
    assert.equal(result.classified, 5);
    assert.equal(result.embedded, 0); // no embedding model configured
  });

  it('memories now have domain and topic', () => {
    const mems = brain.listMemories({ extractionStatus: 'done' });
    for (const m of mems) {
      const full = brain.getMemory(m.id);
      assert.ok(full.domain, `Memory ${m.id} should have domain, got: ${full.domain}`);
      assert.equal(full.domain, 'technical');
      assert.equal(full.topic, 'deployment');
    }
  });

  it('reports done after all classified', async () => {
    const result = await runOnce();
    assert.equal(result.classified, 0);
    assert.equal(result.done, true);
  });

  it('skips an unavailable embedding provider without blocking later durable phases', async () => {
    await reset();
    brain.setKv('backfill:phase', JSON.stringify({ schemaVersion: 1, phase: 'embed', modelGeneration: null }));

    const result = await runOnce({ phaseBudget: 1 });

    assert.equal(result.phase, 'embed');
    assert.equal(result.done, false);
    assert.equal(JSON.parse(brain.getKv('backfill:phase')).phase, 'knowledge');
    assert.equal(brain.getKv('backfill:embed:cursor'), null);
  });

  it('reset clears backfill state', async () => {
    reset();
    const progress = getProgress();
    assert.equal(progress.done, false);
    // But memories are already classified, so re-run finds nothing
    const result = await runOnce();
    assert.equal(result.classified, 0);
    assert.equal(result.done, true);
  });

  it('resumes the persisted next phase after a module reload', async () => {
    await reset();
    brain.setKv('backfill:phase', JSON.stringify({ schemaVersion: 1, phase: 'classify', modelGeneration: null }));
    delete require.cache[require.resolve('../loops/backfill')];
    const reloaded = require('../loops/backfill');

    const result = await reloaded.runOnce({ phaseBudget: 1 });

    assert.equal(result.phase, 'classify');
    assert.equal(JSON.parse(brain.getKv('backfill:phase')).phase, 'embed');
  });

  it('commits a real classification batch but preserves its phase when abort lands before the RPC response', async () => {
    await reset();
    brain.insertMemory({
      source: 'test', memory_type: 'message_received',
      content: 'A real deploy pipeline classification batch for the abort checkpoint contract.',
      timestamp: '2026-03-22T13:00:00Z',
    });
    const memory = brain.listMemories({ extractionStatus: 'pending' })
      .find((entry) => entry.content.includes('real deploy pipeline classification batch'));
    brain.setKv('backfill:phase', JSON.stringify({ schemaVersion: 1, phase: 'classify', modelGeneration: null }));
    const controller = new AbortController();
    let releaseWrite;
    const release = new Promise((resolve) => { releaseWrite = resolve; });
    let committed;
    const committedWrite = new Promise((resolve) => { committed = resolve; });
    const brainWritePath = require.resolve('../loops/brain-write');
    const backfillPath = require.resolve('../loops/backfill');
    const writeModule = require('../loops/brain-write');
    const originalWrite = writeModule.brainWrite;
    writeModule.brainWrite = async (...args) => {
      const value = await originalWrite(...args);
      committed();
      await release;
      return value;
    };
    delete require.cache[backfillPath];
    const reloaded = require('../loops/backfill');
    const running = runtimeExecutionContext.run({ signal: controller.signal }, () => reloaded.runOnce({ phaseBudget: 1 }));
    await committedWrite;
    controller.abort();
    releaseWrite();
    await assert.rejects(
      () => running,
      (error) => error?.code === 'ABORT_ERR',
    );
    assert.equal(brain.getMemory(memory.id).topic, 'deployment', 'the real batch write committed before the held response released');
    assert.equal(JSON.parse(brain.getKv('backfill:phase')).phase, 'classify');
    writeModule.brainWrite = originalWrite;
    delete require.cache[backfillPath];
    const retry = require('../loops/backfill');
    const resumed = await retry.runOnce({ phaseBudget: 1 });
    assert.equal(resumed.phase, 'classify');
    assert.equal(JSON.parse(brain.getKv('backfill:phase')).phase, 'embed');
  });

  it('counts per-row index write failures in the tick result', async () => {
    reset();
    brain.insertMemory({
      source: 'test',
      memory_type: 'message_received',
      content: 'The deployment uses PostgreSQL and the API is implemented in Node.js.',
      timestamp: '2026-03-22T12:00:00Z',
    });
    const originalIndex = brain.insertMemoryIndex;
    brain.insertMemoryIndex = () => { throw new Error('index write failed'); };
    try {
      const result = await runOnce();
      assert.equal(result.heuristic, undefined);
      assert.ok(result.failures.index_writes > 0);
    } finally {
      brain.insertMemoryIndex = originalIndex;
    }
  });
});

describe('backfill - countUnembedded cache does not let a stale zero declare done', () => {
  let tmpDir;
  let originalIsAvailable;
  let originalGetModel;
  const MODEL = 'test-model';

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-backfill-unembed-cache-'));
    cloneDb(tmpDir, { name: 'test.db' });
    brain.setOwner('name', 'TestOwner');

    // Bare embedding_map table (same shape embeddings.createEmbeddingTables() creates)
    // — avoids depending on the sqlite-vec extension, which this test doesn't need.
    brain.getDb().prepare(`
      CREATE TABLE IF NOT EXISTS embedding_map (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        entity_id TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        model TEXT NOT NULL,
        created_at TEXT,
        UNIQUE(entity_id, model)
      )
    `).run();

    // Stub the embeddings module (a require()-cache singleton also held by
    // loops/backfill.js) so the daemon believes embedding is configured and
    // active, without needing a real provider.
    originalIsAvailable = embeddings.isAvailable;
    originalGetModel = embeddings.getEmbeddingModel;
    embeddings.isAvailable = () => true;
    embeddings.getEmbeddingModel = () => MODEL;

    // One memory, already embedded and classified — countUnembedded()/Exact()
    // both agree it's 0 to start.
    brain.insertMemory({
      source: 'test', memory_type: 'message_received',
      content: 'The deploy pipeline failed with a long enough message to embed',
      timestamp: '2026-03-22T10:00:00Z',
    });
    const [mem] = brain.listMemories({ extractionStatus: 'pending' });
    brain.updateMemoryClassification(mem.id, 'technical', 'deployment');
    brain.getDb().prepare(
      "INSERT INTO embedding_map (entity_id, entity_type, model, created_at) VALUES (?, 'memory', ?, datetime('now'))"
    ).run(String(mem.id), MODEL);
  });

  after(() => {
    embeddings.isAvailable = originalIsAvailable;
    embeddings.getEmbeddingModel = originalGetModel;
    brain.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('a stale cached zero is caught by the uncached recheck before setting backfill:done', async () => {
    // Prime the cache to 0 — matches reality at this point (the one memory is embedded).
    assert.equal(backfill.countUnembedded(), 0);

    // Now a NEW unembedded memory appears, out-of-band from embedBatch (so the
    // cache's local "subtract stored" adjustment never runs) — reality is now 1,
    // but the cache (60s TTL) still says 0 because nothing has re-queried it yet.
    brain.insertMemory({
      source: 'test', memory_type: 'message_received',
      content: 'A second memory that was never embedded, long enough to qualify',
      timestamp: '2026-03-22T10:05:00Z',
    });
    const mems = brain.listMemories({ extractionStatus: 'pending' });
    for (const m of mems) brain.updateMemoryClassification(m.id, 'technical', 'deployment');

    // Sanity: the cache is indeed stale right now — this read must NOT hit the DB
    // (still within the 60s TTL primed above), so it reports the pre-insert count.
    assert.equal(backfill.countUnembedded(), 0, 'cache still reports the pre-insert count');

    const result = await runOnce();

    // The done decision must have re-verified with the uncached count (which sees
    // the real, nonzero remainder) and refused to mark done — a stale cached zero
    // must never flip backfill:done to '1'.
    assert.equal(result.done, false, 'must not declare done from a stale cached zero');
    assert.equal(getProgress().done, false);
    // Nothing actually got embedded (the gate itself used the stale cached
    // 0 and skipped embedding this tick) — the real remainder is still 1, proving
    // runOnce's done-check saw that same real nonzero value via the uncached recheck.
    assert.equal(backfill.countUnembeddedExact(), 1);

    brain.setKv('backfill:noise:done', '1');
    brain.setKv('backfill:entity:cursor', '999999');
    brain.setKv('backfill:index:cursor', '999999');
    brain.setKv('backfill:phase', JSON.stringify({ schemaVersion: 1, phase: 'completion', modelGeneration: MODEL }));
    const sliced = await backfill.runOnce({ phaseBudget: 1 });
    assert.equal(sliced.done, false, 'sliced completion rechecks a new dirty row instead of trusting cached zero');
  });

  it('invalidates an old-model embed cursor before beginning the new model phase cycle', async () => {
    brain.setKv('backfill:phase', JSON.stringify({ schemaVersion: 1, phase: 'embed', modelGeneration: 'older-model' }));
    brain.setKv('backfill:embed:cursor', '999999');
    brain.setKv('backfill:embed-knowledge:cursor', '999999');
    brain.setKv('backfill:done', '1');

    const result = await backfill.runOnce({ phaseBudget: 1 });

    assert.equal(result.phase, 'noise');
    assert.equal(brain.getKv('backfill:embed:cursor'), '0');
    assert.equal(brain.getKv('backfill:embed-knowledge:cursor'), '0', 'a model change re-embeds knowledge from the start');
    assert.deepEqual(JSON.parse(brain.getKv('backfill:phase')), {
      schemaVersion: 1, phase: 'classify', modelGeneration: MODEL,
    });
  });

  it('does not mark done when more than one downstream batch remains after embeddings are complete', async () => {
    const db = brain.getDb();
    const existing = brain.listMemories({ extractionStatus: 'pending' });
    for (const memory of existing) {
      brain.updateMemoryClassification(memory.id, 'technical', 'deployment');
      db.prepare("INSERT OR IGNORE INTO embedding_map (entity_id, entity_type, model, created_at) VALUES (?, 'memory', ?, datetime('now'))")
        .run(String(memory.id), MODEL);
    }
    for (let i = 0; i < 501; i++) {
      brain.insertMemory({ source: 'test', memory_type: 'message_received', content: `Already embedded downstream fixture ${i} with enough content`, timestamp: `2026-03-23T10:${String(i % 60).padStart(2, '0')}:00Z` });
    }
    for (const memory of brain.listMemories({ extractionStatus: 'pending' })) {
      brain.updateMemoryClassification(memory.id, 'technical', 'deployment');
      db.prepare("INSERT OR IGNORE INTO embedding_map (entity_id, entity_type, model, created_at) VALUES (?, 'memory', ?, datetime('now'))")
        .run(String(memory.id), MODEL);
    }
    brain.setKv('backfill:done', null);
    brain.setKv('backfill:noise:done', '1');
    brain.setKv('backfill:entity:cursor', '0');
    brain.setKv('backfill:index:cursor', '0');
    brain.setKv('backfill:phase', JSON.stringify({ schemaVersion: 1, phase: 'completion', modelGeneration: MODEL }));

    const result = await backfill.runOnce({ phaseBudget: 1 });

    assert.equal(result.done, false);
    assert.equal(brain.getKv('backfill:done'), null);
    assert.equal(JSON.parse(brain.getKv('backfill:phase')).phase, 'noise');
  });
});

it("A throwing phase still rotates to the next phase and the error propagates", async () => {
  const { runSlicedPhase } = require('../loops/backfill-phases');
  const saved = [];
  const boom = new Error('phase blew up');
  await assert.rejects(runSlicedPhase({
    budget: 1,
    getState: () => JSON.stringify({ schemaVersion: 1, phase: 'entity', modelGeneration: null }),
    setState: async (state) => { saved.push(state); },
    modelGeneration: () => null,
    abortIfRequested: () => {},
    result: {},
    operations: { entity: async () => { throw boom; } },
  }), (err) => err === boom);
  assert.deepEqual(saved, [{ schemaVersion: 1, phase: 'index', modelGeneration: null }]);
});

function seedEntities(db, count) {
  let seed = 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const syllables = ['ka', 'lo', 'mi', 'ra', 'ten', 'vo', 'sha', 'quin', 'dor', 'ple'];
  const word = () => {
    let w = '';
    for (let k = 0, n = 1 + Math.floor(rnd() * 4); k < n; k += 1) w += syllables[Math.floor(rnd() * syllables.length)];
    return w[0].toUpperCase() + w.slice(1);
  };
  const insert = db.prepare('INSERT INTO entities (id, canonical_name, entity_type, aliases) VALUES (?, ?, ?, ?)');
  const ids = [];
  // One transaction per SEED_CHUNK rows: a single 60k-row transaction held the brain
  // write lock past its 30 s hold budget on a loaded host (SQLITE_WRITE_LOCK_HOLD_BUDGET
  // in before(), which cancelled every test in the suite).
  const SEED_CHUNK = 2000;
  const insertChunk = db.transaction((start, end) => {
    for (let i = start; i < end; i += 1) {
      const name = `${Array.from({ length: 1 + Math.floor(rnd() * 3) }, word).join(' ')} ${i}`;
      const id = `seed-entity-${i}`;
      insert.run(id, name, 'concept', i % 10 === 0 ? JSON.stringify([`alias ${i}`]) : null);
      ids.push(id);
    }
  });
  for (let start = 0; start < count; start += SEED_CHUNK) insertChunk(start, Math.min(count, start + SEED_CHUNK));
  return ids;
}

describe("backfill - entity link: resolve in the job, commit decisions in the owner", () => {
  const ENTITIES = 60000;
  const { cloneDb } = require('../tests/helpers/temp-brain-db');
  let tmpDir;
  let dbPath;
  let entityIds;
  let lastUnlinkableId;
  const cpuMsSince = (start) => { const u = process.cpuUsage(start); return (u.user + u.system) / 1000; };

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-backfill-entity-plan-'));
    dbPath = path.join(tmpDir, 'test.db');
    cloneDb(tmpDir, { name: 'test.db' });
    brain.setOwner('name', 'TestOwner');
    entityIds = seedEntities(brain.getDb(), ENTITIES);
    const ids = [];
    for (let i = 0; i < 500; i += 1) {
      ids.push(brain.insertKnowledge({ category: 'work', subject: `unlinkable fact ${i}`, predicate: 'is', object: `loose end ${i}` }).id);
    }
    lastUnlinkableId = ids.sort()[ids.length - 1];
    brain.setKv('backfill:entity:cursor', '0');
  });

  after(() => {
    brain.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('building the resolver and planning 500 rows over 60k entities is fast, read-only and never calls the owner', (t) => {
    const Database = require('better-sqlite3');
    const parentOwner = require('../lib/parent-brain-owner-client');
    const calls = [];
    const originals = new Map();
    for (const [mod, name] of [[brain, 'insertEntity'], [brain, 'updateKnowledgeEntityLinks'], [brain, 'setKv'], [parentOwner, 'brainCall']]) {
      originals.set(name, [mod, mod[name]]);
      mod[name] = (...args) => { calls.push(name); return originals.get(name)[1].apply(mod, args); };
    }
    const readonlyDb = new Database(dbPath, { readonly: true });
    try {
      const batch = readonlyDb.prepare('SELECT id, subject, object FROM knowledge WHERE subject_entity_id IS NULL ORDER BY id LIMIT 500').all();
      assert.equal(batch.length, 500);
      const { createEntityResolver, planEntityLinks } = require('../extraction/entity-link-planner');
      // Work counter instead of a CPU budget: the property is that the
      // resolver snapshots the entities table ONCE rather than re-scanning it per
      // lookup, so the row count (60k) never multiplies the 500-row batch. The
      // printed cpu/wall numbers below are diagnostics only — no clock verdict.
      const entityReads = [];
      const realReadonlyPrepare = readonlyDb.prepare.bind(readonlyDb);
      readonlyDb.prepare = (sql, ...rest) => {
        if (/\bFROM\s+entities\b/i.test(String(sql))) entityReads.push(String(sql));
        return realReadonlyPrepare(sql, ...rest);
      };
      const cpuStart = process.cpuUsage();
      const wallStart = performance.now();
      const resolver = createEntityResolver({ db: readonlyDb, listPeople: brain.listPeople });
      const plans = planEntityLinks(batch, 'TestOwner', { resolver });
      const cpuMs = cpuMsSince(cpuStart);
      t.diagnostic(`Resolver build + plan of 500 rows over ${ENTITIES} entities: cpu ${cpuMs.toFixed(0)} ms, wall ${(performance.now() - wallStart).toFixed(0)} ms`);
      assert.equal(entityReads.length, 1, `the resolver must read the entities table once, not once per lookup (saw ${entityReads.length})`);
      assert.equal(plans.length, 500);
      assert.ok(plans.every((p) => p.subject === null && p.object === null), 'unlinkable rows plan no links');
      assert.deepEqual(calls, [], 'planning performs no brain/owner writes');
    } finally {
      readonlyDb.close();
      for (const [name, [mod, fn]] of originals) mod[name] = fn;
    }
  });

  it('repeated entityLinkBatch advances the cursor past unlinkable rows and then selects nothing', async () => {
    // (ENTITY_BATCH = 100): one call only reaches the 100th id, so sweep the
    // whole 500-row tail of unlinkable rows — the cursor must advance monotonically
    // and finally land on the last row, after which a further call selects nothing.
    let cursor = brain.getKv('backfill:entity:cursor');
    const advances = [];
    for (let call = 0; call < 6; call += 1) {
      assert.equal(await backfill.entityLinkBatch(), 0, 'unlinkable rows link nothing');
      const next = brain.getKv('backfill:entity:cursor');
      if (next === cursor) break;
      assert.ok(next > cursor, `cursor must advance monotonically (${cursor} -> ${next})`);
      cursor = next;
      advances.push(next);
    }
    assert.ok(advances.length > 0, 'the sweep advanced the cursor at least once');
    assert.equal(cursor, lastUnlinkableId, 'the sweep reaches the last unlinkable row');
    // A further call selects nothing and does not move the cursor.
    assert.equal(await backfill.entityLinkBatch(), 0);
    assert.equal(brain.getKv('backfill:entity:cursor'), lastUnlinkableId);
    const stillNull = brain.getDb().prepare('SELECT COUNT(*) AS n FROM knowledge WHERE subject_entity_id IS NULL AND object_entity_id IS NULL').get().n;
    assert.equal(stillNull, 500, 'unlinkable rows stay NULL');
  });

  it('commitEntityLinks commits 500 plans (50 creates) over 60k entities without scanning entities', (t) => {
    const { commitEntityLinks } = require('../loops/brain-custom-writes');
    const rows = [];
    for (let i = 0; i < 500; i += 1) {
      rows.push(brain.insertKnowledge({ category: 'work', subject: `commit row ${i}`, predicate: 'is', object: `commit object ${i}` }).id);
    }
    const plans = rows.map((id, i) => {
      if (i < 50) return { id, subject: { create: { canonical_name: `Created Entity ${i}`, entity_type: 'concept', aliases: '[]', properties: '{}' }, pendingKey: `create:${i}` }, object: null };
      if (i < 100) return { id, subject: null, object: { pendingKey: `create:${i - 50}` } };
      return { id, subject: { entityId: entityIds[i] }, object: null };
    });
    const entitiesBefore = brain.getDb().prepare('SELECT COUNT(*) AS n FROM entities').get().n;
    const db = brain.getDb();
    const scans = [];
    const realPrepare = db.prepare;
    db.prepare = function spyPrepare(sql, ...rest) { if (/\bFROM\s+entities\b/i.test(sql)) scans.push(sql); return realPrepare.call(this, sql, ...rest); };
    let result;
    const cpuStart = process.cpuUsage();
    try { result = commitEntityLinks(plans); } finally { db.prepare = realPrepare; }
    const cpuMs = cpuMsSince(cpuStart);
    t.diagnostic(`CommitEntityLinks (500 plans, 50 creates, ${ENTITIES} entities): cpu ${cpuMs.toFixed(1)} ms`);
    // The complexity property is asserted as work below (the prepare spy + EXPLAIN
    // QUERY PLAN): the owner op looks creates up by name through an index and never
    // scans entities, so it stays linear in the 500-plan batch. The printed cpu
    // number is a diagnostic; the CPU budget it used to be checked against was an
    // elapsed-time verdict and is gone.
    // An indexed SEARCH is allowed; a SCAN of entities is not.
    assert.ok(scans.length > 0, 'the owner op looks creates up by name before inserting');
    for (const sql of new Set(scans)) {
      const plan = brain.getDb().prepare(`EXPLAIN QUERY PLAN ${sql}`).all('x').map((r) => r.detail).join(' | ');
      assert.match(plan, /SEARCH entities USING (?:COVERING )?INDEX (?:idx_entities_name_nocase|sqlite_autoindex_entities_1 \(id=\?\))/, plan);
      assert.doesNotMatch(plan, /SCAN/, plan);
    }
    assert.deepEqual(result, { linked: 500, created: 50 });
    assert.equal(brain.getDb().prepare('SELECT COUNT(*) AS n FROM entities').get().n, entitiesBefore + 50);
    const created = brain.getDb().prepare('SELECT subject_entity_id AS s FROM knowledge WHERE id = ?').get(rows[0]).s;
    assert.equal(brain.getEntity(created).canonical_name, 'Created Entity 0');
    assert.equal(brain.getDb().prepare('SELECT object_entity_id AS o FROM knowledge WHERE id = ?').get(rows[50]).o, created, 'a later mention reuses the created id');
    assert.equal(brain.getDb().prepare('SELECT subject_entity_id AS s FROM knowledge WHERE id = ?').get(rows[200]).s, entityIds[200]);
  });

  it('a same-named entity inserted after the plan snapshot is reused, not duplicated', () => {
    const { createEntityResolver, planEntityLinks } = require('../extraction/entity-link-planner');
    const { commitEntityLinks } = require('../loops/brain-custom-writes');
    const k = brain.insertKnowledge({ category: 'work', subject: 'Racey Person', predicate: 'is', object: 'loose race end' }).id;
    const resolver = createEntityResolver({ db: brain.getDb(), listPeople: brain.listPeople });
    const plans = planEntityLinks([{ id: k, subject: 'Racey Person', object: 'loose race end' }], 'TestOwner', { resolver });
    assert.ok(plans[0].subject.create, 'the snapshot has no Racey Person, so the plan creates one');
    // Another writer (think.js / the chat tool) inserts it between planning and commit.
    const { id: winner } = brain.insertEntity({ canonical_name: 'Racey Person', entity_type: 'person', aliases: '[]' });
    const before = brain.getDb().prepare('SELECT COUNT(*) AS n FROM entities').get().n;
    const result = commitEntityLinks(plans);
    assert.deepEqual(result, { linked: 1, created: 0 });
    assert.equal(brain.getDb().prepare('SELECT COUNT(*) AS n FROM entities').get().n, before, 'no duplicate entity');
    assert.equal(brain.getDb().prepare('SELECT subject_entity_id AS s FROM knowledge WHERE id = ?').get(k).s, winner);
  });
});

describe("backfill - entity link parity with the old per-row path", () => {
  const { cloneDb } = require('../tests/helpers/temp-brain-db');
  let tmpDir;

  before(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-backfill-entity-parity-')); });
  after(() => { brain.closeDb(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  const dump = () => {
    const db = brain.getDb();
    const entity = (id) => {
      if (!id) return null;
      const e = brain.getEntity(id);
      return { name: e.canonical_name, type: e.entity_type, aliases: e.aliases, properties: e.properties };
    };
    const links = db.prepare('SELECT subject, object, subject_entity_id AS s, object_entity_id AS o FROM knowledge ORDER BY subject, object').all()
      .map((k) => ({ subject: k.subject, object: k.object, s: entity(k.s), o: entity(k.o) }));
    const entities = db.prepare('SELECT canonical_name, entity_type, aliases, properties FROM entities ORDER BY canonical_name, entity_type').all();
    return { links, entities };
  };

  it('linkable rows get the same links and the same created entities as backfillEntityLinkBatch', async () => {
    cloneDb(tmpDir, { name: 'parity.db' });
    brain.setOwner('name', 'TestOwner');
    const seeded = [
      brain.insertEntity({ canonical_name: 'Alice Example', entity_type: 'person', aliases: JSON.stringify(['AE']) }).id,
      brain.insertEntity({ canonical_name: 'Docker Compose', entity_type: 'tool', aliases: JSON.stringify([]) }).id,
      brain.insertEntity({ canonical_name: 'Mark Example', entity_type: 'person' }).id,
    ];
    brain.insertPerson({ name: 'Pat Person', relationship: 'colleague' });
    const pairs = [
      ['Alice Example', 'Memda project'], ['ae', 'Docker'], ['alise example', 'Kubernetes'], ['Mark Example', 'kubernetes'],
      ['TestOwner', 'Pat Person'], ['Pat Person', 'TestOwner'], ['Newperson Name', 'Redis'], ['newperson name', 'Redis'],
      ['Dr Jane Doe', 'Alice Example'], ['the', 'it'], ['some random phrase', 'another phrase'],
    ];
    for (const [subject, object] of pairs) brain.insertKnowledge({ category: 'work', subject, predicate: 'relates to', object });

    // Old path first, on the identical rows.
    const batch = brain.getDb().prepare('SELECT id, subject, object FROM knowledge WHERE subject_entity_id IS NULL ORDER BY id').all();
    const oldLinked = require('../loops/brain-custom-writes').backfillEntityLinkBatch(batch, brain.getOwnerName());
    const expected = dump();

    // Reset to the seeded state, then run the new path.
    brain.getDb().prepare('UPDATE knowledge SET subject_entity_id = NULL, object_entity_id = NULL').run();
    const marks = seeded.map(() => '?').join(',');
    brain.getDb().prepare(`DELETE FROM entities WHERE id NOT IN (${marks})`).run(...seeded);
    const newLinked = await backfill.entityLinkBatch();
    const actual = dump();

    assert.equal(newLinked, oldLinked);
    assert.deepEqual(actual.links, expected.links);
    assert.deepEqual(actual.entities, expected.entities);
    assert.ok(expected.links.filter((l) => l.s || l.o).length >= 8, 'the fixture links most rows');
    assert.ok(expected.entities.some((e) => e.canonical_name === 'TestOwner'), 'the owner entity is created once');
  });
});

describe('backfill - entity link batch size: ENTITY_BATCH = 100', () => {
  const { cloneDb } = require('../tests/helpers/temp-brain-db');
  const ROWS = 250;
  const BATCH = 100;
  const SEEDED = [
    { canonical_name: 'Alice Example', entity_type: 'person', aliases: JSON.stringify(['AE']) },
    { canonical_name: 'Docker Compose', entity_type: 'tool', aliases: JSON.stringify([]) },
    { canonical_name: 'Mark Example', entity_type: 'person', aliases: JSON.stringify([]) },
  ];
  let tmpDir;
  let rowIds;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-backfill-entity-batch-size-'));
    cloneDb(tmpDir, { name: 'batch-size.db' });
    brain.setOwner('name', 'TestOwner');
    for (const entity of SEEDED) brain.insertEntity(entity);
    // Subject rotates over existing entities (exact-name match -> a real link); the
    // per-row object keeps every row distinct so nothing collapses on insert.
    for (let i = 0; i < ROWS; i += 1) {
      brain.insertKnowledge({
        category: 'work',
        subject: SEEDED[i % SEEDED.length].canonical_name,
        predicate: 'relates to',
        object: `unique entity-batch tail ${i}`,
      });
    }
    brain.setKv('backfill:entity:cursor', '0');
    const count = brain.getDb().prepare('SELECT COUNT(*) AS n FROM knowledge').get().n;
    assert.equal(count, ROWS, `fixture must seed exactly ${ROWS} knowledge rows (no dedupe collapse), saw ${count}`);
    rowIds = brain.getDb().prepare('SELECT id FROM knowledge ORDER BY id ASC').all().map((r) => r.id);
    assert.equal(rowIds.length, ROWS);
  });

  after(() => {
    brain.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('250 seeded rows link fully in batches of 100 with the cursor advancing each call', async () => {
    const db = brain.getDb();
    const lastId = rowIds[rowIds.length - 1];
    const realPrepare = db.prepare;
    const limits = [];
    const counts = [];
    db.prepare = function spyPrepare(sql, ...rest) {
      const stmt = realPrepare.call(this, sql, ...rest);
      if (/FROM knowledge/.test(sql) && /subject_entity_id IS NULL/.test(sql) && /LIMIT/.test(sql)) {
        const realAll = stmt.all.bind(stmt);
        stmt.all = (...args) => {
          const rows = realAll(...args);
          if (rows.length > 0) { limits.push(args[args.length - 1]); counts.push(rows.length); }
          return rows;
        };
      }
      return stmt;
    };

    const cursors = [];
    let linkedTotal = 0;
    let fourth;
    try {
      for (let call = 0; call < 3; call += 1) {
        linkedTotal += await backfill.entityLinkBatch();
        cursors.push(brain.getKv('backfill:entity:cursor'));
      }
      fourth = await backfill.entityLinkBatch();
    } finally {
      db.prepare = realPrepare;
    }

    // The owner sees three transactions of ≤ 100 plans: [100, 100, 50] rows.
    assert.deepEqual(counts, [BATCH, BATCH, ROWS - 2 * BATCH], `per-call batch sizes, saw ${JSON.stringify(counts)}`);
    assert.ok(limits.every((l) => l === BATCH), `every LIMIT-bound call must use ${BATCH}, saw ${JSON.stringify(limits)}`);

    // Cursor advances on each call and ends on the 250th row's id.
    assert.equal(cursors[0], rowIds[BATCH - 1]);
    assert.equal(cursors[1], rowIds[2 * BATCH - 1]);
    assert.equal(cursors[2], lastId);
    assert.ok(cursors[0] < cursors[1] && cursors[1] < cursors[2], 'cursor advances monotonically');

    // Every row links, and no row is processed twice.
    assert.equal(linkedTotal, ROWS, 'the three calls link exactly the 250 rows');
    const linked = db.prepare('SELECT COUNT(*) AS n FROM knowledge WHERE subject_entity_id IS NOT NULL OR object_entity_id IS NOT NULL').get().n;
    assert.equal(linked, ROWS, 'every seeded row ends up linked');

    // A fourth call finds nothing and leaves the cursor where it was.
    assert.equal(fourth, 0, 'a fourth call selects nothing');
    assert.equal(brain.getKv('backfill:entity:cursor'), lastId, 'the fourth call leaves the cursor at the last row');
  });
});
