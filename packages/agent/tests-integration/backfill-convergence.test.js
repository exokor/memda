'use strict';

/**
 * Backfill convergence, plus the livelock amendment.
 *
 * A row whose embedding computes but fails to store, or whose compute
 * returns a falsy vector while the provider is healthy, gets
 * embed_failed_count += 1; once a row's embed_failed_count reaches
 * embedMaxAttempts() it leaves the unembedded set (quarantined, not retried
 * forever).
 *
 * Cursor-reset throttle (amended): a STRICT "remaining decreased since last
 * pass" test alone livelocks a quiet, fixed corpus. Permanently-failing rows
 * don't drop out of the unembedded set until they cross embedMaxAttempts(),
 * so `remaining` sits perfectly flat for many sweeps while attempts are
 * genuinely accumulating toward quarantine — under a strict-decrease rule,
 * only ONE "free" reset (from the null-stored-value case) is ever granted,
 * capping every permanently-failing row at embed_failed_count=2 forever
 * (never reaching the default embedMaxAttempts()=3), remaining never hits 0,
 * backfill:done never sets, and the Phase-2 gate (readiness-probe + embed
 * call) keeps firing every tick FOREVER — re-pinning the embedding provider
 * on every tick, the exact regression this whole design exists to prevent.
 *
 * The fix: reset is allowed when EITHER of two signals moved since the last
 * stored pair — remaining decreased, OR the sum of embed_failed_count over
 * still-unembedded rows increased (proof a sweep actually retried failing
 * rows even though none crossed the threshold yet). Suppression only fires
 * when NEITHER signal moved (true zero-progress). Quarantine still bounds
 * total sweeps per row to embedMaxAttempts(), so this cannot loop forever:
 * each sweep raises failedSum until every failing row crosses the threshold,
 * remaining drops to 0, and done is set. This file uses the DEFAULT
 * MEMDA_EMBED_MAX_ATTEMPTS=3 (no override) throughout to prove exactly that.
 */

process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

const brain = require('../brain');
const embeddings = require('../embeddings');
const backfillPredicate = require('../loops/backfill-predicate');
const backfill = require('../loops/backfill');
// Open each describe's brain through the sanctioned temp-brain-db seam
// (byte copy of the pre-migrated template) instead of a literal brain.initDb().
const { cloneDb } = require('../tests/helpers/temp-brain-db');

const MODEL = 'test-convergence-model';
const BAD_MARKER = 'BADROWMARKER';

function createBareEmbeddingMapTable(db) {
  db.prepare(`
    CREATE TABLE IF NOT EXISTS embedding_map (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_id TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      model TEXT NOT NULL,
      created_at TEXT,
      UNIQUE(entity_id, model)
    )
  `).run();
}

function stubEmbeddingsModule({ isBad }) {
  const originals = {
    isAvailable: embeddings.isAvailable,
    getEmbeddingModel: embeddings.getEmbeddingModel,
    getModelConfig: embeddings.getModelConfig,
    batchComputeEmbeddings: embeddings.batchComputeEmbeddings,
    storeEmbeddingsBatch: embeddings.storeEmbeddingsBatch,
  };

  const stats = { computeCallCount: 0 };

  embeddings.isAvailable = () => true;
  embeddings.getEmbeddingModel = () => MODEL;
  embeddings.getModelConfig = () => ({ name: MODEL, provider: 'test', key: 'testcas', dimensions: 3 }); // The v2 resolver reads the config (3-dim fake vectors)

  // Fake provider: healthy, but permanently falsy vectors for rows matching
  // isBad(text) (real fake vectors for everything else, including the
  // readiness probe text).
  embeddings.batchComputeEmbeddings = async (texts) => {
    stats.computeCallCount++;
    return texts.map((t) => (isBad(t) ? null : [0.1, 0.2, 0.3]));
  };

  // Stub storeEmbeddingsBatch against the bare embedding_map table (no vec0
  // dependency needed) — every item handed to it here already had a truthy
  // vector (loops/backfill.js filters falsy ones out before calling this),
  // so it always succeeds.
  embeddings.storeEmbeddingsBatch = (items) => {
    const db = brain.getDb();
    const insert = db.prepare(
      "INSERT OR IGNORE INTO embedding_map (entity_id, entity_type, model, created_at) VALUES (?, ?, ?, datetime('now'))"
    );
    for (const item of items) insert.run(String(item.entityId), item.entityType, MODEL);
    return { stored: items.length, skipped: 0, failedEntityIds: [] };
  };

  return {
    stats,
    restore() {
      embeddings.isAvailable = originals.isAvailable;
      embeddings.getEmbeddingModel = originals.getEmbeddingModel;
      embeddings.getModelConfig = originals.getModelConfig;
      embeddings.batchComputeEmbeddings = originals.batchComputeEmbeddings;
      embeddings.storeEmbeddingsBatch = originals.storeEmbeddingsBatch;
    },
  };
}

describe('backfill convergence: failed-row quarantine + two-signal cursor contract + gauges', () => {
  let tmpDir;
  let stub;
  let goodIds;
  let badIds;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-backfill-convergence-'));
    cloneDb(tmpDir, { name: 'test.db' });
    brain.setOwner('name', 'TestOwner');
    createBareEmbeddingMapTable(brain.getDb());

    stub = stubEmbeddingsModule({ isBad: (t) => t.includes(BAD_MARKER) });

    goodIds = [];
    badIds = [];
    for (let i = 0; i < 45; i++) {
      const { id } = brain.insertMemory({
        source: 'test', memory_type: 'message_received',
        content: `Good convergence fixture memory number ${i} with plenty of content`,
        timestamp: `2026-04-01T10:${String(i % 60).padStart(2, '0')}:00Z`,
      });
      goodIds.push(id);
    }
    for (let i = 0; i < 5; i++) {
      const { id } = brain.insertMemory({
        source: 'test', memory_type: 'message_received',
        content: `${BAD_MARKER} fixture memory number ${i} with plenty of content too`,
        timestamp: `2026-04-01T11:${String(i % 60).padStart(2, '0')}:00Z`,
      });
      badIds.push(id);
    }
  });

  after(() => {
    stub.restore();
    brain.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('converges at the DEFAULT embedMaxAttempts=3: good rows embed, bad rows quarantine at count=3, backfill:done sets, and — the anti-livelock property — every tick after convergence (including the readiness probe) makes ZERO embed-provider calls', async (t) => {
    const maxAttempts = backfillPredicate.embedMaxAttempts();
    assert.equal(maxAttempts, 3, 'sanity: this test relies on the live DEFAULT, no env override');

    t.mock.timers.enable({ apis: ['Date'] });

    // Tick 1: full sweep — 45 good rows embed, the 5 bad rows get their first
    // failed attempt (embed_failed_count=1, below maxAttempts=3). classified
    // is nonzero this tick (first-ever classification), so the reset branch
    // is not even reached yet.
    const r1 = await backfill.runOnce();
    assert.equal(r1.embedded, 45, 'tick1 should embed all 45 good rows');
    for (const id of goodIds) {
      const row = brain.getDb().prepare(
        "SELECT 1 FROM embedding_map WHERE entity_id = ? AND entity_type = 'memory' AND model = ?"
      ).get(String(id), MODEL);
      assert.ok(row, `good row ${id} should be embedded`);
    }
    for (const id of badIds) {
      assert.equal(brain.getMemory(id).embed_failed_count, 1, `bad row ${id} should be at attempt 1 after tick1`);
    }

    // Tick 2: cursor is past the end, nothing new to embed (embedded=0,
    // classified=0) — first entry into the reset branch, no stored
    // last-pass values yet, so it gets the unconditional free reset.
    const r2 = await backfill.runOnce();
    assert.equal(r2.embedded, 0);
    assert.equal(brain.getKv('backfill:last_pass_remaining'), '5');
    assert.equal(brain.getKv('backfill:last_pass_failed_sum'), '5', 'failedSum = 5 rows x attempt 1');

    // Tick 3: cursor reset to 0 by tick2 — bad rows get their SECOND failed
    // attempt (embed_failed_count=2, still < 3). `remaining` (still 5) has
    // NOT decreased vs tick2's stored value — under the OLD strict-decrease
    // rule this would be the point convergence permanently stalls. Under
    // the amended rule, failedSum (5 -> 10) increased, so the reset is
    // still granted.
    const r3 = await backfill.runOnce();
    for (const id of badIds) {
      assert.equal(brain.getMemory(id).embed_failed_count, 2, `bad row ${id} should be at attempt 2 after tick3`);
    }
    assert.equal(brain.getKv('backfill:last_pass_failed_sum'), '10', 'failedSum increase alone must have re-armed the cursor reset');

    // Tick 4: cursor reset to 0 by tick3 — bad rows get their THIRD failed
    // attempt, crossing embedMaxAttempts()=3 and quarantining (excluded
    // from unembeddedWhere from this point on, for real, synchronously).
    const r4 = await backfill.runOnce();
    for (const id of badIds) {
      assert.ok(
        brain.getMemory(id).embed_failed_count >= maxAttempts,
        `bad row ${id} should have reached embed_failed_count >= ${maxAttempts}`,
      );
    }
    assert.equal(backfillPredicate.countUnembedded(brain.getDb(), MODEL), 0, 'quarantined rows must no longer count as unembedded');
    assert.equal(backfillPredicate.countEmbedFailed(brain.getDb(), MODEL), 5, 'all 5 bad rows should be quarantined');
    assert.equal(r4.embedded, 0);

    const callsBeforeCacheRefresh = stub.stats.computeCallCount;

    // The 60s TTL cache (loops/backfill.js UNEMBEDDED_TTL_MS) still reports a
    // stale nonzero "unembedded" count at this point (real remaining is 0,
    // but nothing has forced a fresh query yet) — jump wall-clock time past
    // the TTL so the next tick's cached read is forced to re-query and see
    // the true, converged state. This is what actually flips backfill:done.
    t.mock.timers.tick(61_000);

    const r5 = await backfill.runOnce();
    assert.equal(r5.done, true, 'backfill:done should flip once the cache re-verifies zero remaining');
    assert.equal(brain.getKv('backfill:done'), '1');
    assert.equal(brain.getKv('backfill:failed'), '5', 'backfill:failed gauge should report the 5 quarantined rows');
    assert.equal(brain.getKv('backfill:unembedded'), '0');

    // META-TEST — the anti-livelock property, stated explicitly: run
    // many more ticks and prove NO further fake-embed calls happen AT ALL,
    // including the readiness probe (`_isEmbeddingProviderReady()` also
    // calls the stub) — the done-guard's early-exit means the daemon incurs
    // ZERO embed-provider cost (and never re-pins/re-loads the provider)
    // forever once genuinely converged.
    for (let i = 0; i < 195; i++) {
      await backfill.runOnce();
    }
    assert.equal(
      stub.stats.computeCallCount, callsBeforeCacheRefresh,
      'once converged (done-flag set + cache-verified), subsequent ticks — including their readiness probes — must make ZERO embed-provider calls',
    );

    // Sanity bound: total calls across the whole 200-tick run stayed tiny.
    assert.ok(
      stub.stats.computeCallCount <= 10,
      `expected a small bounded number of total embed calls (3 real sweeps + a handful of readiness probes), got ${stub.stats.computeCallCount}`,
    );
  });
});

describe('backfill convergence — livelock regression (all rows permanently fail, default embedMaxAttempts=3)', () => {
  // This guards a corpus with NO good
  // rows at all — every row is permanently unembeddable. Under the OLD
  // strict-"remaining decreased"-only cursor-reset rule, `remaining` sits
  // at N forever (nothing ever leaves the unembedded set until quarantine,
  // and quarantine requires more sweeps than the one free reset permits),
  // so this test would time out at remaining=N>0 with resets permanently
  // suppressed, backfill:done NEVER set, and the Phase-2 gate (+ readiness
  // probe) firing every single tick forever. Under the amended two-signal
  // rule it must converge to backfill:done within a small, bounded number
  // of ticks (3 sweeps to cross embedMaxAttempts()=3, plus one tick after a
  // TTL-cache refresh).
  let tmpDir;
  let stub;
  let badIds;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-backfill-livelock-'));
    cloneDb(tmpDir, { name: 'test.db' });
    brain.setOwner('name', 'TestOwner');
    createBareEmbeddingMapTable(brain.getDb());

    stub = stubEmbeddingsModule({ isBad: () => true }); // EVERY row is permanently bad

    badIds = [];
    for (let i = 0; i < 10; i++) {
      const { id } = brain.insertMemory({
        source: 'test', memory_type: 'message_received',
        content: `Permanently unembeddable fixture memory number ${i} with plenty of content`,
        timestamp: `2026-04-02T09:${String(i % 60).padStart(2, '0')}:00Z`,
      });
      badIds.push(id);
    }
  });

  after(() => {
    stub.restore();
    brain.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reaches backfill:done — not a permanently-suppressed reset with remaining>0 — within a bounded number of ticks', async (t) => {
    const maxAttempts = backfillPredicate.embedMaxAttempts();
    assert.equal(maxAttempts, 3, 'sanity: default, no override');

    t.mock.timers.enable({ apis: ['Date'] });

    const MAX_TICKS = 20; // generous bound; the real convergence needs ~5
    let done = false;
    let ticksUsed = 0;
    for (let i = 0; i < MAX_TICKS && !done; i++) {
      const r = await backfill.runOnce();
      ticksUsed = i + 1;
      done = r.done;
      if (!done && r.classified === 0 && r.embedded === 0) {
        // Every failing row is still below embedMaxAttempts() but the cache
        // hasn't been forced to refresh yet — nudge the clock forward past
        // the TTL so the NEXT tick's cached "unembedded" read (used both by
        // the done-check and the Phase-2 gate) reflects reality once actual
        // quarantine has happened underneath.
        t.mock.timers.tick(61_000);
      }
    }

    assert.ok(done, `backfill:done should have been set within ${MAX_TICKS} ticks (used ${ticksUsed}) — a permanently-suppressed reset with remaining>0 forever is exactly the regression under test`);
    assert.equal(brain.getKv('backfill:done'), '1');

    for (const id of badIds) {
      assert.ok(
        brain.getMemory(id).embed_failed_count >= maxAttempts,
        `row ${id} should have been swept to quarantine (>= ${maxAttempts}), proving resets kept happening via the failedSum signal`,
      );
    }
    assert.equal(backfillPredicate.countEmbedFailed(brain.getDb(), MODEL), 10, 'all 10 rows should be quarantined');
    assert.equal(backfillPredicate.countUnembedded(brain.getDb(), MODEL), 0);

    // Anti-livelock: once done, further ticks make zero embed-provider calls.
    const callsAtDone = stub.stats.computeCallCount;
    for (let i = 0; i < 20; i++) await backfill.runOnce();
    assert.equal(stub.stats.computeCallCount, callsAtDone, 'post-done ticks must make zero embed-provider calls, including readiness probes');
  });
});
