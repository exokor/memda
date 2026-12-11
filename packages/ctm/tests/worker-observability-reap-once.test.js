'use strict';

// The silent-stall notice:
// the WAKE half of reap-once. A worker row registers every waiter of its id, terminal included, and
// the terminal receipt producer re-publishes `'terminal'` for a generation the lead may already hold
// (the same receipt twice, and the check receipt a writer republishes after a restart). Waking a
// WHOLE-SET waiter for such a generation is the incident's 45 ms duplicate answer: the reap-once
// selection cannot return that worker anyway, so the wake only spends the lead's call and hides the
// workers that ARE still live.
//
// This file pins exactly that, and nothing else: a whole-set waiter is skipped when the row's
// delivery stamp (runtime_json.report_delivered_generation, the key the API read path writes) is at
// or past the receipt's generation; a single-id waiter on the same worker keeps today's behaviour;
// and CTM_WORKER_WAIT_REAP_ONCE=0 restores the wake for both.
//
// Invented ids only. process.env is set inside the cases (never at module top level).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const obs = require('../lib/session-create/worker-observability');
const workerNotices = require('../lib/session-create/worker-notices');

const LEAD = 'lead-reap-once';

// A durable worker row in the shape lib/api/sessions.js reads. `delivered` is the delivery
// stamp exactly where the read path writes it: inside the row's own runtime_json.
function workerRow(id, { generation = 1, delivered = null, terminal = true } = {}) {
  return {
    ctm_session_id: id,
    parent_ctm_session_id: LEAD,
    hidden_at: '',
    generation,
    terminal_status: terminal ? 'report_ready' : '',
    terminal_at: terminal ? '2026-11-16T04:06:25.394Z' : '',
    runtime_json: JSON.stringify(delivered === null ? { generation } : { generation, report_delivered_generation: delivered }),
  };
}

// The real terminal receipt producer over these rows, wired the way lib/session-create/
// delegate-worker wires it (readWorkerRuntime is readWorker._readWorkerRuntime).
function publisherFor(rows) {
  return obs.createWorkerObservability({
    getDeps: () => ({
      dbModule: {
        getWorkerSession: (id) => rows.find((row) => row.ctm_session_id === id) || null,
        updateWorkerSession: () => true,
      },
      getSession: () => null,
    }),
    readWorkerRuntime: (row) => (row && row.runtime_json ? JSON.parse(row.runtime_json) : null),
    getBaseStatus: () => ({}),
  }).publishWorkerEvent;
}

test.beforeEach(() => {
  workerNotices._resetForTest(); // the receipt producer queues a notice; this file never drains it
  assert.equal(obs.waiterCount(), 0, 'an earlier case leaked a waiter');
});

test.after(() => {
  workerNotices._resetForTest();
});

test('a terminal receipt for an ALREADY DELIVERED generation does not wake a whole-set waiter', async () => {
  const deliveredWorker = crypto.randomUUID();
  const liveWorker = crypto.randomUUID();
  const rows = [
    workerRow(deliveredWorker, { delivered: 1 }),
    workerRow(liveWorker, { terminal: false }),
  ];
  const publish = publisherFor(rows);
  const handle = obs.waitForWorkers({
    rows,
    leadId: LEAD,
    waitMs: 600000, // never reached: every wait here is woken or released explicitly
    generationById: { [deliveredWorker]: 1, [liveWorker]: 1 },
  });
  assert.equal(obs.waiterCount(), 1);

  // The fresh receipt for the delivered generation: nothing new for a waiter over the lead's set.
  publish(deliveredWorker, 'terminal', { at_ms: 1 });
  assert.equal(obs.waiterCount(), 1, 'the delivered generation does not wake the whole-set waiter');
  // ... and neither does the receipt's re-publish path (the same receipt id twice).
  publish(deliveredWorker, 'terminal', { at_ms: 2 });
  assert.equal(obs.waiterCount(), 1, 'nor the re-published receipt');

  // A worker with no delivery stamp is mail, and still wakes the same waiter, naming that worker.
  publish(liveWorker, 'terminal', { at_ms: 3 });
  assert.deepEqual(await handle.promise, { why: 'terminal', workerId: liveWorker });
  assert.equal(obs.waiterCount(), 0);
});

test('a single-id waiter on that same delivered worker still wakes (today\'s behaviour)', async () => {
  const id = crypto.randomUUID();
  const rows = [workerRow(id, { delivered: 1 })];
  const publish = publisherFor(rows);
  // waitForWorkerChange is the single-id form: it asked for exactly this worker, so its read is the
  // delivery the caller wants -- the whole-set skip must not reach it.
  const promise = obs.waitForWorkerChange(id, { generation: 1, waitMs: 600000 });
  publish(id, 'terminal', { at_ms: 1 });
  assert.equal(await promise, 'terminal');
  assert.equal(obs.waiterCount(), 0);
});

test('with CTM_WORKER_WAIT_REAP_ONCE=0 a whole-set waiter is woken again (the rollback is whole-rule)', async () => {
  const id = crypto.randomUUID();
  const rows = [workerRow(id, { delivered: 1 })];
  const publish = publisherFor(rows);
  const saved = process.env.CTM_WORKER_WAIT_REAP_ONCE;
  try {
    process.env.CTM_WORKER_WAIT_REAP_ONCE = '0';
    const handle = obs.waitForWorkers({
      rows,
      leadId: LEAD,
      waitMs: 600000,
      generationById: { [id]: 1 },
    });
    publish(id, 'terminal', { at_ms: 1 });
    assert.deepEqual(await handle.promise, { why: 'terminal', workerId: id }, 'OFF restores the pre-change wake');
  } finally {
    if (saved === undefined) delete process.env.CTM_WORKER_WAIT_REAP_ONCE;
    else process.env.CTM_WORKER_WAIT_REAP_ONCE = saved;
  }
  assert.equal(obs.waiterCount(), 0);
});

// ── The status reader skips an IDENTICAL runtime_json write ────────────────────────────────
//
// `getWorkerStatusWithProgress` derived `nextRuntime` from the row it re-read AFTER the progress await
// and always wrote the whole runtime_json back. On a loaded primary that was tens of thousands of
// main-thread UPDATEs of an unchanged ≈19 KB blob. The fix compares the serialized value with the row's own
// `runtime_json` and skips the write when they are byte-for-byte equal. These cases count the writes.

/** One status reader over an in-memory worker row, with the injected progress capture. */
function statusReaderFor({ row, session, capture }) {
  const updates = [];
  const reader = obs.createWorkerObservability({
    getDeps: () => ({
      dbModule: {
        getWorkerSession: () => row,
        updateWorkerSession: (id, patch) => { updates.push({ id, patch }); Object.assign(row, patch); return true; },
      },
      getSession: () => session,
      captureWorkerProgress: capture,
    }),
    readWorkerRuntime: (r) => (r && r.runtime_json ? JSON.parse(r.runtime_json) : null),
    getBaseStatus: () => ({}),
  });
  return { updates, reader };
}

/** A worker row whose recipe carries a cwd, so the status path enters its progress branch. */
function progressRow(id) {
  return {
    ctm_session_id: id, parent_ctm_session_id: LEAD, generation: 1,
    launch_json: JSON.stringify({ cwd: '/tmp/example-worker-cwd' }), runtime_json: '',
  };
}

test('two consecutive status reads with no change issue ZERO runtime_json UPDATEs on the second', async () => {
  const id = crypto.randomUUID();
  const snapshot = { scope: 'workspace', atMs: 1000, fingerprint: 'unchanged', filesChanged: 1, linesAdded: 1, linesRemoved: 0, untrackedFiles: 0 };
  const row = progressRow(id);
  const session = { _workerGeneration: 1 };
  const { updates, reader } = statusReaderFor({ row, session, capture: () => snapshot });

  await reader.getWorkerStatusWithProgress(id, { now: () => 1000 });
  assert.equal(updates.length, 1, 'the first read persists the progress record');

  await reader.getWorkerStatusWithProgress(id, { now: () => 1000 });
  assert.equal(updates.length, 1, 'an identical second read writes nothing');
});

test('a changed progress record issues exactly ONE runtime_json progress UPDATE', async () => {
  const id = crypto.randomUUID();
  const row = progressRow(id);
  const session = { _workerGeneration: 1 };
  let snapshot = { scope: 'workspace', atMs: 1000, fingerprint: 'before', filesChanged: 1, linesAdded: 1, linesRemoved: 0, untrackedFiles: 0 };
  const { updates, reader } = statusReaderFor({ row, session, capture: () => snapshot });
  // The progress write alone -- a fingerprint change also publishes a 'progress' EVENT receipt (its own
  // legitimate runtime_json write), which is not the per-poll write this case is about.
  const progressWrites = () => updates.filter((u) => {
    const r = JSON.parse(u.patch.runtime_json);
    return !!(r && r.progress && !r.event_receipts);
  });

  await reader.getWorkerStatusWithProgress(id, { now: () => 1000 });
  assert.equal(progressWrites().length, 1, 'the first read persists the progress record');

  // A real workspace change past the 5 s progress cache: the next read captures a new fingerprint.
  snapshot = { scope: 'workspace', atMs: 7000, fingerprint: 'after', filesChanged: 2, linesAdded: 3, linesRemoved: 1, untrackedFiles: 0 };
  await reader.getWorkerStatusWithProgress(id, { now: () => 7000 });
  assert.equal(progressWrites().length, 2, 'a changed progress record adds exactly one more progress UPDATE');
  assert.equal(JSON.parse(row.runtime_json).progress.generations[0].current.fingerprint, 'after');
});
