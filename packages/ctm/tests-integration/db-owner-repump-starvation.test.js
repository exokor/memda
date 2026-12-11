'use strict';

// The db-owner worker is CTM's single serial writer. A LOW-lane op (such as
// `catchUpTranscriptFiles`) that occupies the pump can starve a high-lane request: the
// high-lane request expires WITHOUT STARTING.
//
// Suspected mechanism (INFERENCE from reading, before this test existed): when a task body
// is synchronous, runWithAsyncDeadline resolves with `Promise.resolve(result)`
// (lib/db-owner-op-deadline.js:32), so `_pump()`'s completion `.finally`
// (workers/db-owner-worker.js:1935-1945) re-enters `_pump()` in a MICROTASK. A train of
// already-queued low tasks therefore runs back-to-back without ever returning to the
// worker's event loop; a request the main thread posts meanwhile stays undelivered in the
// MessagePort, so it never reaches the queue whose high lane would have outranked the
// remaining lows.
//
// This test drives the REAL worker thread and the REAL message path (no copy of _pump), and
// uses `testSyncBusyWait` — a genuine synchronous event-loop block, gated by a test-owned
// SharedArrayBuffer — as the low-lane work, the same op/idiom tests-integration/
// db-owner-parent-watchdog.test.js uses for the wedge. The gate makes the blocking window
// one-sided: the low op cannot return until this test releases it, so "the high request was
// posted while a low task was blocking" is a fact of the sequence, not a timing race.
//
// MEASURED RESULT (real worker thread):
//   * HEAD:                          `low-1 -> low-2 -> low-3 -> high` (starved; the 5a rule is met).
//   * setImmediate only in .finally: the SAME order. Each port delivery ran `_pump()` inline on an
//     empty queue, so dispatch followed the MessagePort's FIFO and the lanes never chose anything.
//   * as landed (`_schedulePump`: delivery AND completion dispatch on the next turn, coalesced):
//     `low-1 -> high -> low-2 -> low-3` — every pending delivery enqueues first, then the lanes pick.
// The control test below is green on both code states and proves the lane priority itself is
// intact, so the gap is about DELIVERY order, not about lane ordering.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

const tempDb = require('../tests/helpers/temp-db');
const { waitFor } = require('../../../tools/wait-for');

const WORKER_PATH = path.join(__dirname, '..', 'workers', 'db-owner-worker.js');
// BULK op (lib/db-owner-op-registry.js BULK_OPS) -> must be dispatched with priority 'low';
// its body is a real synchronous Atomics.wait loop (workers/db-owner-worker.js case
// 'testSyncBusyWait'), gated by DEV_CTM_PORT + CTM_TEST_DB_OWNER_SYNC_WEDGE=1.
const LOW_OP = 'testSyncBusyWait';
// Interactive op -> the high lane. Cheap and synchronous.
const HIGH_OP = 'drain';

function makeGate() { return new Int32Array(new SharedArrayBuffer(4)); }
function releaseGate(gate) { Atomics.store(gate, 0, 1); Atomics.notify(gate, 0); }

// The smallest real slice of lib/db-owner-worker-client.js's transport: post `{type:'request'}`
// and record the worker's own `{type:'started'}` dispatch notifications, in arrival order.
function spawnWorker(dbPath) {
  const worker = new Worker(WORKER_PATH, {
    workerData: { dbPath, initDb: true },
    env: {
      ...process.env,
      DEV_CTM_PORT: '45996', // the test-op gate; never a live CTM port
      CTM_TEST_DB_OWNER_SYNC_WEDGE: '1',
      CTM_DB_OWNER_AUTO_RECYCLE: '0',
      CTM_DB_OWNER_WORKER: '1',
    },
  });
  const labels = new Map();
  const started = [];
  const responses = new Map();
  const harness = {
    worker,
    started,
    error: null,
    async ready() {
      let ready = false;
      worker.on('message', (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ready') { ready = true; return; }
        if (msg.type === 'started') {
          started.push({ label: labels.get(msg.requestId) || `#${msg.requestId}`, priority: msg.priority, at: Date.now() });
          return;
        }
        if (msg.type === 'response') {
          responses.set(msg.requestId, { at: Date.now(), error: msg.error || null, result: msg.result });
          return;
        }
        if (msg.type === 'fatal') harness.error = msg.error || msg;
        // 'recycle' / 'isolation-recycle' / 'status' / 'closed' need no handling: a recycle
        // would show up as a missing 'response', which the bounded waits below turn into a
        // named failure instead of a hang.
      });
      await waitFor(() => ready || harness.error, { intervalMs: 5, label: 'db-owner worker never reported ready' });
      if (harness.error) throw new Error(`db-owner worker failed to boot: ${JSON.stringify(harness.error)}`);
    },
    post({ label, op, payload, priority }) {
      const requestId = harness.nextRequestId;
      harness.nextRequestId += 1;
      labels.set(requestId, label);
      worker.postMessage({
        type: 'request',
        requestId,
        op,
        payload,
        priority,
        requestClass: priority === 'low' ? 'background' : 'interactive',
        deadline: 0,
        expiresAt: 0,
      });
      return requestId;
    },
    nextRequestId: 1,
    order() { return started.map((entry) => entry.label); },
    timeline() {
      return started.map((entry) => `${entry.label}@${entry.at}${entry.priority ? `/${entry.priority}` : ''}`);
    },
    startedAt(label) { return started.find((entry) => entry.label === label)?.at || 0; },
    responseCount() { return responses.size; },
    response(requestId) { return responses.get(requestId) || null; },
    async close() {
      try { await worker.terminate(); } catch { /* expected: the worker may already be gone */ }
    },
  };
  return harness;
}

// Release each listed gate the moment its low op is dispatched, so a blocked low op can never
// hold the file's hang guard. `gates` is the full map (the returned stopper releases everything
// left); `autoLabels` is what this timer may release — the test releases its held opener itself.
function startGateReleaser(harness, gates, autoLabels) {
  const released = new Set();
  const timer = setInterval(() => {
    for (const entry of harness.started) {
      if (!autoLabels.has(entry.label)) continue;
      const gate = gates.get(entry.label);
      if (!gate || released.has(entry.label)) continue;
      released.add(entry.label);
      releaseGate(gate);
    }
  }, 10);
  timer.unref?.();
  return () => { clearInterval(timer); for (const gate of gates.values()) releaseGate(gate); };
}

async function withWorker(fn, { seed } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-repump-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  let harness = null;
  try {
    const dbPath = path.join(dir, 'task-manager.db');
    // Clone the shared schema template so the worker's initDb() is a no-op migration walk
    // instead of the full createTables() DDL ladder; then drop the main-thread handle so
    // only the worker holds the file.
    const dbModule = require('../db');
    tempDb.cloneDb(dir, { dbModule });
    // Optional fixture hook: runs on the still-open clone, BEFORE the main-thread handle is
    // dropped, so a test can plant rows the worker will then read/write. Its return value is
    // handed to the test body as `ctx`.
    let ctx = {};
    if (typeof seed === 'function') ctx = seed(dbModule, dir) || {};
    dbModule.closeDb({ checkpointMode: 'NONE' });
    harness = spawnWorker(dbPath);
    await harness.ready();
    await fn(harness, ctx);
  } finally {
    try { if (harness) await harness.close(); } catch { /* expected: teardown must not mask the assertion */ }
    try { require('../db').closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: best-effort teardown */ }
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a high request posted while a queued low train runs is dispatched next', async () => {
  await withWorker(async (harness) => {
    const gates = new Map();
    // low-1 is held by this test until the high request is posted (below); the follower lows
    // are released as they arrive so the run cannot outlive the file's hang guard.
    const stopReleaser = startGateReleaser(harness, gates, new Set(['low-2', 'low-3']));
    const t0 = Date.now();
    try {
      // 1) Three low synchronous ops posted in one tick. low-1 starts (and blocks on its
      //    gate) while low-2/low-3 wait in the port/queue — the "queued train". (Precondition:
      //    with this Node's port delivery each posted request is its own
      //    task with a microtask checkpoint after it, so at most one task is in the low lane
      //    at a time; the followers are dispatched on delivery, in posting order.)
      for (const label of ['low-1', 'low-2', 'low-3']) {
        const gate = makeGate();
        gates.set(label, gate);
        harness.post({ label, op: LOW_OP, payload: { durationMs: 2500, gate }, priority: 'low' });
      }
      await waitFor(() => harness.order().includes('low-1'), {
        intervalMs: 5, label: 'low-1 was never dispatched',
      });
      // low-1's body is now blocked synchronously inside Atomics.wait (its `started`
      // notification is posted just before the block).
      console.log(`[wp5-timeline] started(low-1) seen at +${Date.now() - t0}ms; ${JSON.stringify(harness.timeline())}`);

      // 2) The high request is posted while low-1 blocks. It cannot be delivered: the
      //    worker's loop is the blocked thing.
      const highPostedAt = Date.now();
      // postMessage queues it synchronously, so it is in the port before low-1 is released below.
      harness.post({ label: 'high', op: HIGH_OP, payload: {}, priority: 'high' });

      // 3) Release low-1. Its synchronous body returns; where the NEXT dispatch comes from is
      //    the whole question: the microtask re-pump (HEAD) can only see the already-queued
      //    low-2/low-3, while a yielded loop lets the port deliver the high request, which
      //    then wins the high lane.
      releaseGate(gates.get('low-1'));

      await waitFor(() => harness.responseCount() >= 4, {
        intervalMs: 10, label: 'requests did not all complete',
      });
      const order = harness.order();
      const highQueueMs = harness.startedAt('high') - highPostedAt;
      console.log(`[wp5-repro] dispatch order: ${order.join(' -> ')}; high queueMs=${highQueueMs}`);
      assert.deepEqual(
        order,
        ['low-1', 'high', 'low-2', 'low-3'],
        'a high request posted while a queued low train runs must be dispatched second '
        + `(the low lanes must not starve it); observed order: ${order.join(' -> ')}`,
      );
    } finally {
      stopReleaser();
    }
  });
});

test('control: an already-queued high request outranks queued low work', async () => {
  await withWorker(async (harness) => {
    const gates = new Map();
    const stopReleaser = startGateReleaser(harness, gates, new Set(['low-1', 'low-2', 'low-3']));
    try {
      // Same batch, high first: this proves the lane ordering itself is intact, so the
      // first test's failure (if any) can only be about DELIVERY, not priority.
      harness.post({ label: 'high', op: HIGH_OP, payload: {}, priority: 'high' });
      for (const label of ['low-1', 'low-2', 'low-3']) {
        const gate = makeGate();
        gates.set(label, gate);
        harness.post({ label, op: LOW_OP, payload: { durationMs: 2500, gate }, priority: 'low' });
      }
      await waitFor(() => harness.responseCount() >= 4, {
        intervalMs: 10, label: 'requests did not all complete',
      });
      assert.deepEqual(harness.order(), ['high', 'low-1', 'low-2', 'low-3']);
    } finally {
      stopReleaser();
    }
  });
});

// ----------------------------------------------------------------------------------------------
// The runtime proof required here: "a concurrent write during the drain completes
// within its budget".
//
// A boot sweep once ran the WHOLE `sync_outbox` drain inside ONE db-owner mutation, so every
// ordinary core write queued behind it and blew the 30 s client timeout. The fix cuts the drain into
// one short `runDbMutation` per batch, dispatched on the LOW lane, yielding between batches.
//
// (tests-integration/sync-outbox-retention.test.js) asserts the loop's SHAPE (one call per
// batch, a yield, the low lane) and per-call row counts on a single local handle. That cannot show
// the property above: with one handle there is no second client competing for the one serial writer.
// This test drives the REAL worker thread and the REAL op dispatch
// (`runDbMutation` -> `S.db.runDbOwnerMutationAction` -> `drainSyncOutboxBatch`), so the competing
// write is a genuine entry in the same queue — and the row count is large enough (64 KiB payloads)
// that the overflow-chain cost is present.
// ----------------------------------------------------------------------------------------------
const DRAIN_ACTION = 'drainSyncOutboxBatch';
const WRITE_ACTION = 'setSetting';               // a real interactive core write (settings + outbox producer)
const WRITE_KEY = 'wp1c.concurrent.write';
const SEED_ROWS = 1024;                          // per phase; 2 phases => 2048 rows total
const SEED_PAYLOAD_BYTES = 64 * 1024;            // ~64 KiB per row: a real overflow chain
const DRAIN_BATCH_ROWS = 50;                     // the shipped DRAIN_BATCH_ROWS_START
const OLD_STAMP = '2000-01-01 00:00:00';
const WRITE_BUDGET_SLACK_MS = 1000;              // one batch + 1 s
const WRITE_BUDGET_CEILING_MS = 5000;            // absolute, well under the 30 s owner timeout

/** Rows 1..SEED_ROWS are OLD (the drain's prefix); the second phase's rows are stamped now. */
function seedOutboxForDrain(dbModule) {
  // The population assignment is exactly the switch db/init/02.js's registered `drainSyncOutboxBatch`
  // reads (`_populationHistoryConfigured`) — and the only configuration in which the legacy outbox
  // has no reader.
  require('../lib/migrations/hub-role').ensureHubRoleSchema({ getDb: () => dbModule.getDomainDb('core') });
  const self = dbModule.getCurrentHostedInstanceId();
  dbModule.getDomainDb('core').prepare(`
    INSERT OR REPLACE INTO population_assignment
      (id, revision, pool_id, authority_id, authority_revision, coordinator_ids_json, updated_at)
    VALUES (1, 1, 'pool-wp1c-runtime', 'authority-1', 1, ?, ?)
  `).run(JSON.stringify([self]), Date.now());

  const d = dbModule.dbFor('sync_outbox');
  const payload = 'x'.repeat(SEED_PAYLOAD_BYTES);
  const insert = d.prepare(`
    INSERT INTO sync_outbox (seq, operation_id, entity_type, entity_id, op, payload, created_at, delivered_at)
    VALUES (?, ?, 'prompt', ?, 'upsert', ?, ?, '')
  `);
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
  d.transaction(() => {
    for (let seq = 1; seq <= SEED_ROWS * 2; seq += 1) {
      const stamp = seq <= SEED_ROWS ? OLD_STAMP : now;
      insert.run(seq, `wp1c-runtime-op-${seq}`, `wp1c-runtime-entity-${seq}`, payload, stamp);
    }
  })();
  return { outboxFile: d.prepare('PRAGMA database_list').all().find((row) => row.name === 'main')?.file || '' };
}

/** Count the still-present rows at or below `throughSeq`, straight off the file the worker wrote. */
function countRowsThrough(outboxFile, throughSeq) {
  const Database = require('better-sqlite3');
  const d = new Database(outboxFile);
  try { return d.prepare('SELECT COUNT(*) AS n FROM sync_outbox WHERE seq <= ?').get(throughSeq).n; }
  finally { d.close(); }
}

test('a concurrent core write completes within its budget while the outbox drain runs', async () => {
  await withWorker(async (harness, ctx) => {
    // --- production sequence, step 1: pruneSyncOutbox REPORTS the cutoff; it no longer drains ------
    const pruneId = harness.post({
      label: 'prune', op: 'runDbMutation', payload: { action: 'pruneSyncOutbox', args: [{}] }, priority: 'high',
    });
    await waitFor(() => harness.response(pruneId), { intervalMs: 5, label: 'pruneSyncOutbox never answered' });
    const prune = harness.response(pruneId);
    assert.equal(prune.error, null, `pruneSyncOutbox failed: ${JSON.stringify(prune.error)}`);
    assert.equal(prune.result?.drainPending, true,
      `a configured box with ${SEED_ROWS} old rows must report pending drain work (got ${JSON.stringify(prune.result)})`);
    const throughSeq = Number(prune.result?.drainCutoffSeq || 0);
    assert.equal(throughSeq, SEED_ROWS, 'the reported cutoff is exactly the old prefix, not the whole table');

    // --- step 2: the sweep, exactly as server/parts/47-refresh-session.js drives it — one
    // `runDbMutation` per batch on the LOW lane, setImmediate between batches ---------------------
    const batchMs = [];
    let fromSeq = 0;
    let batches = 0;
    let drained = 0;
    let lastBatchId = 0;
    let done = false;
    const drain = (async () => {
      while (!done) {
        const label = `drain-${batches + 1}`;
        const postAt = Date.now();
        const id = harness.post({
          label,
          op: 'runDbMutation',
          payload: { action: DRAIN_ACTION, args: [{ fromSeq, throughSeq, batchRows: DRAIN_BATCH_ROWS }] },
          priority: 'low',
        });
        lastBatchId = id;
        await waitFor(() => harness.response(id), { intervalMs: 5, label: `${label} never answered` });
        const reply = harness.response(id);
        assert.equal(reply.error, null, `${label} failed: ${JSON.stringify(reply.error)}`);
        batchMs.push(reply.at - postAt);
        batches += 1;
        drained += Number(reply.result?.deleted || 0);
        fromSeq = Number(reply.result?.nextFromSeq ?? throughSeq);
        done = reply.result?.done === true || Number(reply.result?.deleted || 0) === 0;
        if (!done) await new Promise((resolve) => setImmediate(resolve));
      }
    })();

    // --- step 3: an ordinary core write, posted while the drain is still running ------------------
    await waitFor(() => harness.started.some((entry) => entry.label === 'drain-1'), {
      intervalMs: 5, label: 'drain-1 was never dispatched',
    });
    assert.ok(SEED_ROWS - drained > 0, 'the drain must still be incomplete when the write is posted');
    const writePostAt = Date.now();
    const writeId = harness.post({
      label: 'write',
      op: 'runDbMutation',
      payload: { action: WRITE_ACTION, args: [WRITE_KEY, { probe: Date.now() }] },
      priority: 'high',
    });
    await waitFor(() => harness.response(writeId), { intervalMs: 5, label: 'the concurrent write never completed' });
    const writeReply = harness.response(writeId);
    const writeLatencyMs = writeReply.at - writePostAt;
    assert.equal(writeReply.error, null, `the concurrent write failed: ${JSON.stringify(writeReply.error)}`);
    await drain;

    const maxBatchMs = Math.max(...batchMs);
    const budgetMs = Math.max(maxBatchMs + WRITE_BUDGET_SLACK_MS, WRITE_BUDGET_SLACK_MS);
    console.log(`[wp1c-drain] batches=${batches} maxBatch=${maxBatchMs}ms writeLatency=${writeLatencyMs}ms budget=${budgetMs}ms`);
    assert.ok(writeLatencyMs <= budgetMs,
      `the concurrent write waited ${writeLatencyMs}ms; the one-batch budget is ${budgetMs}ms `
      + `(max batch ${maxBatchMs}ms + ${WRITE_BUDGET_SLACK_MS}ms)`);
    assert.ok(writeLatencyMs <= WRITE_BUDGET_CEILING_MS,
      `the concurrent write waited ${writeLatencyMs}ms — over the absolute ${WRITE_BUDGET_CEILING_MS}ms ceiling`);
    assert.ok(writeReply.at < harness.response(lastBatchId).at,
      'the write reply must arrive BEFORE the final drain batch reply — proof it was interleaved with the drain, '
      + 'not queued behind the whole sweep');
    assert.equal(batches, Math.ceil(SEED_ROWS / DRAIN_BATCH_ROWS), 'the drain ran in bounded batches');
    assert.equal(drained, SEED_ROWS, 'every old row was deleted by the bounded batches');
    assert.equal(countRowsThrough(ctx.outboxFile, throughSeq), 0,
      'no row at or below the cutoff survived the drain (including any row the concurrent write produced)');

    // - step 4: the FAILING DIRECTION — the shape in ONE owner call ------------------------
    // Re-seeding costs a second 64 MiB prefix, so the second phase's rows were planted by `seed()`.
    // A single `drainSyncOutboxBatch` with `batchRows` = the whole range IS the old shape: one
    // mutation, one writer hold, 1024 rows in ONE owner call — against the 21 bounded calls the
    // batched shape needed for the same prefix. A write posted during that call cannot even be
    // DISPATCHED until it returns, so its wait is the call's own duration, however long that is.
    //
    // Measured, and deliberately NOT asserted: the single call's duration at this scale (a couple of
    // dozen ms) is not reliably larger than one bounded batch —
    // SQLite deletes a 1024-row PK range faster than 21 separate 50-row transactions pay in commit
    // overhead. A long hold came from the unindexed `created_at < ?` predicate walking
    // a large overflow chain per visited row, which replaced with a binary search over `seq`;
    // what the batching buys is the writer's EXPOSURE — one batch instead of the whole sweep — so the
    // order facts below are the honest, non-flaky form of the claim.
    const oneShotId = harness.post({
      label: 'oneshot',
      op: 'runDbMutation',
      payload: { action: DRAIN_ACTION, args: [{ fromSeq: SEED_ROWS, throughSeq: SEED_ROWS * 2, batchRows: SEED_ROWS }] },
      priority: 'low',
    });
    await waitFor(() => harness.started.some((entry) => entry.label === 'oneshot'), {
      intervalMs: 5, label: 'the single-call drain was never dispatched',
    });
    const oneShotWritePostAt = Date.now();
    const oneShotWriteId = harness.post({
      label: 'write-oneshot',
      op: 'runDbMutation',
      payload: { action: WRITE_ACTION, args: [`${WRITE_KEY}.oneshot`, { probe: Date.now() }] },
      priority: 'high',
    });
    await waitFor(() => harness.response(oneShotId), { intervalMs: 5, label: 'the single-call drain never answered' });
    await waitFor(() => harness.response(oneShotWriteId), { intervalMs: 5, label: 'the write posted during the single call never completed' });
    const oneShot = harness.response(oneShotId);
    const oneShotWrite = harness.response(oneShotWriteId);
    const oneShotMs = oneShot.at - harness.startedAt('oneshot');
    const oneShotWriteLatencyMs = oneShotWrite.at - oneShotWritePostAt;
    console.log(`[wp1c-oneshot] call=${oneShotMs}ms writeLatency=${oneShotWriteLatencyMs}ms maxBatch=${maxBatchMs}ms `
      + `batches=${batches} writeStarted=${harness.startedAt('write-oneshot')} callReply=${oneShot.at}`);
    assert.equal(oneShot.error, null, `the single-call drain failed: ${JSON.stringify(oneShot.error)}`);
    assert.equal(oneShot.result?.done, true, 'the single call consumed the whole range');
    assert.equal(oneShot.result?.deleted, SEED_ROWS,
      'the shape: the whole prefix left in ONE owner call — against the batched shape, which needed'
      + `${batches} separate calls for the same ${SEED_ROWS} rows`);
    assert.equal(oneShotWrite.error, null, `the write posted during the single call failed: ${JSON.stringify(oneShotWrite.error)}`);
    // Batched shape (step 3): the write is dispatched WHILE the sweep still has batches to run.
    assert.ok(harness.startedAt('write') < harness.response(lastBatchId).at,
      'the concurrent write was dispatched while the drain still had batches left — interleaved with the sweep');
    // shape: the write cannot start until the single call has returned. This is the mechanism
    // that turned a long hold into a lost interactive write (30 s client timeout).
    assert.ok(harness.startedAt('write-oneshot') >= oneShot.at,
      'the shape: a write posted mid-drain is not dispatched until the single call returns — its wait'
      + `is the whole call (${oneShotMs}ms), not one bounded batch (max ${maxBatchMs}ms observed)`);
  }, { seed: seedOutboxForDrain });
});

// ----------------------------------------------------------------------------------------------
// the SAME runtime proof for the population-history journal COMPACTION sweep.
//
// wrote the latest-per-key rule and an async driver; wires it to production the way
// wired the outbox drain (server/parts/47-refresh-session.js): ONE bounded `runDbMutation` per batch on
// the LOW lane, `setImmediate` between batches, a resume cursor. The production driver
// (`runCompactionBatchSweep`) with `dispatch = _compactPopulationHistoryBatchLowLane` is exactly the
// loop below, so this drives the REAL worker thread and the REAL op dispatch
// (`runDbMutation` -> `S.db.runDbOwnerMutationAction` -> `compactionBatchCall`) over a large seeded
// journal: the competing ordinary write is a genuine entry in the same single-writer queue.
// ----------------------------------------------------------------------------------------------
const COMPACTION_ACTION = 'compactPopulationHistoryBatch';
const COMPACTION_POOL = 'pool-wp5d-runtime';
const COMPACTION_SOURCE = 'src-wp5d-runtime';
const COMPACTION_ROWS = 1024;                    // 1023 superseded rows + 1 live row
const COMPACTION_BATCH_ROWS = 50;                // the shipped COMPACTION_BATCH_ROWS
const COMPACTION_OLD_MS = Date.UTC(2000, 0, 1);  // far below the 24 h lag: every superseded row is a candidate

/**
 * One dense source journal (seq 1..COMPACTION_ROWS on the single key 'k1') plus its fanout index,
 * planted on the still-open clone so the worker then compacts it. `entry_json` is a real ~64 KiB
 * payload (the overflow-chain cost), with `entityId` early enough for the
 * bounded 4 KiB prefix read to recover the compaction key.
 */
function seedCompactionJournal(dbModule) {
  const d = dbModule.dbFor('population_history_entries');
  require('../lib/migrations/population-history').ensurePopulationHistorySchema({ getDb: () => d });
  const payload = 'y'.repeat(SEED_PAYLOAD_BYTES);
  const entry = d.prepare(`
    INSERT INTO population_history_entries
      (pool_id, source_instance_id, source_seq, operation_id, entity_type, entry_sha256, entry_json, created_at)
    VALUES (?, ?, ?, ?, 'setting', ?, ?, ?)
  `);
  const fanout = d.prepare(`
    INSERT INTO population_history_fanout (pool_id, fanout_seq, source_instance_id, source_seq, created_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  d.transaction(() => {
    for (let seq = 1; seq <= COMPACTION_ROWS; seq += 1) {
      const json = JSON.stringify({
        sourceInstanceId: COMPACTION_SOURCE,
        sourceSeq: seq,
        seq,
        operationId: `wp5d-op-${seq}`,
        entityType: 'setting',
        entityId: 'k1',
        op: 'upsert',
        payload: { key: 'k1', blob: payload },
      });
      entry.run(COMPACTION_POOL, COMPACTION_SOURCE, seq, `wp5d-op-${seq}`, `sha-${seq}`, json, COMPACTION_OLD_MS);
      fanout.run(COMPACTION_POOL, seq, COMPACTION_SOURCE, seq, COMPACTION_OLD_MS);
    }
  })();
  return {
    journalFile: d.prepare('PRAGMA database_list').all().find((row) => row.name === 'main')?.file || '',
  };
}

/** Count the journal rows the worker left for the pool, straight off the file it wrote. */
function countCompactionRows(journalFile, poolId) {
  const Database = require('better-sqlite3');
  const d = new Database(journalFile);
  try { return d.prepare('SELECT COUNT(*) AS n FROM population_history_entries WHERE pool_id = ?').get(poolId).n; }
  finally { d.close(); }
}

test('l: a concurrent core write completes within its budget while the compaction sweep runs', async () => {
  await withWorker(async (harness, ctx) => {
    // --- the sweep, exactly as server/parts/47-refresh-session.js drives it — ONE low-lane
    // `runDbMutation` per batch, `setImmediate` between batches, a `{beforeSourceSeq, seen}` cursor ---
    const batchMs = [];
    let beforeSourceSeq = Number.MAX_SAFE_INTEGER;
    let seen = {};
    let batches = 0;
    let deleted = 0;
    let lastBatchId = 0;
    let done = false;
    const sweep = (async () => {
      while (!done) {
        const label = `compact-${batches + 1}`;
        const postAt = Date.now();
        const id = harness.post({
          label,
          op: 'runDbMutation',
          payload: {
            action: COMPACTION_ACTION,
            args: [{
              poolId: COMPACTION_POOL, sourceInstanceId: COMPACTION_SOURCE,
              beforeSourceSeq, seen, limit: COMPACTION_BATCH_ROWS, maxScanRows: 2000,
              // The gate proof the driver carries on every call (`runCompactionBatchSweep` adds it);
              // this hand-rolled sweep must send what the real driver sends.
              released: true,
            }],
          },
          priority: 'low',
        });
        lastBatchId = id;
        await waitFor(() => harness.response(id), { intervalMs: 5, label: `${label} never answered` });
        const reply = harness.response(id);
        assert.equal(reply.error, null, `${label} failed: ${JSON.stringify(reply.error)}`);
        batchMs.push(reply.at - postAt);
        batches += 1;
        deleted += Number(reply.result?.deleted || 0);
        beforeSourceSeq = Number(reply.result?.nextBeforeSeq ?? beforeSourceSeq);
        seen = reply.result?.seen || {};
        done = reply.result?.exhausted === true;
        if (!done) await new Promise((resolve) => setImmediate(resolve));
      }
    })();

    // --- an ordinary core write, posted while the sweep still has batches left ---------------------
    await waitFor(() => harness.started.some((entry) => entry.label === 'compact-1'), {
      intervalMs: 5, label: 'compact-1 was never dispatched',
    });
    assert.ok(COMPACTION_ROWS - 1 - deleted > 0, 'the sweep must still be incomplete when the write is posted');
    const writePostAt = Date.now();
    const writeId = harness.post({
      label: 'write',
      op: 'runDbMutation',
      payload: { action: WRITE_ACTION, args: [`${WRITE_KEY}.wp5d`, { probe: Date.now() }] },
      priority: 'high',
    });
    await waitFor(() => harness.response(writeId), { intervalMs: 5, label: 'the concurrent write never completed' });
    const writeReply = harness.response(writeId);
    const writeLatencyMs = writeReply.at - writePostAt;
    assert.equal(writeReply.error, null, `the concurrent write failed: ${JSON.stringify(writeReply.error)}`);
    await sweep;

    const maxBatchMs = Math.max(...batchMs);
    const budgetMs = Math.max(maxBatchMs + WRITE_BUDGET_SLACK_MS, WRITE_BUDGET_SLACK_MS);
    console.log(`[wp5d-compaction] batches=${batches} maxBatch=${maxBatchMs}ms writeLatency=${writeLatencyMs}ms budget=${budgetMs}ms`);
    // Each owner call stays short — the whole point of one bounded batch per call.
    assert.ok(maxBatchMs <= WRITE_BUDGET_CEILING_MS,
      `each owner call must stay short: the slowest batch was ${maxBatchMs}ms (ceiling ${WRITE_BUDGET_CEILING_MS}ms)`);
    assert.ok(writeLatencyMs <= budgetMs,
      `the concurrent write waited ${writeLatencyMs}ms; the one-batch budget is ${budgetMs}ms `
      + `(max batch ${maxBatchMs}ms + ${WRITE_BUDGET_SLACK_MS}ms)`);
    assert.ok(writeLatencyMs <= WRITE_BUDGET_CEILING_MS,
      `the concurrent write waited ${writeLatencyMs}ms — over the absolute ${WRITE_BUDGET_CEILING_MS}ms ceiling`);
    assert.ok(writeReply.at < harness.response(lastBatchId).at,
      'the write reply must arrive BEFORE the final compaction batch reply — proof it was interleaved with the sweep, '
      + 'not queued behind the whole sweep');
    assert.equal(batches, Math.ceil((COMPACTION_ROWS - 1) / COMPACTION_BATCH_ROWS), 'the sweep ran in bounded batches');
    assert.equal(deleted, COMPACTION_ROWS - 1, 'every superseded row was compacted by the bounded batches');
    assert.equal(countCompactionRows(ctx.journalFile, COMPACTION_POOL), 1,
      'only the live (latest) row per key survives the sweep');
  }, { seed: seedCompactionJournal });
});
