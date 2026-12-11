'use strict';
// Acceptance cases:
// the landing ETA is counted in TRAINS.
//
// The formula these cases pin replaced `position × median(last 20 gate seconds)`, which is wrong
// under batching in two independent ways: a batch writes the same `gateSeconds` once per MEMBER (so
// one 8-member train was eight samples), and a position counts JOBS while the runner takes
// `effectiveWindow` of them W at a time. The observed symptom was "job 6 of 8 · 524m" for a job two
// trains away.
//
// `trainEta` is PURE (no fs, no clock: `nowMs` is injected), so most cases are just
// arithmetic. Another case builds a real `<root>/metrics/` directory in a scratch tmpdir — two day files,
// so the claimed set has to carry ACROSS files — and reads it back through the fs wrapper.
// The CTM view fields are covered in tests/landing-ctm-view.test.js.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const eta = require('../lib/landing/eta');
const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');

const NOW = Date.parse('2026-11-10T19:05:00.000Z');
const startedBefore = (seconds) => new Date(NOW - seconds * 1000).toISOString();
const samplesOf = (count, value) => Array.from({ length: count }, () => value);

// `jobs` is a Map<id, job>, exactly what `etaReader` builds from `queue.listJobs`.
function jobsOf(entries) {
  return new Map(entries.map((entry) => [entry.id, {
    id: entry.id,
    branch: `b-${entry.id}`,
    state: entry.state,
    timestamps: entry.started === undefined ? {} : { started: startedBefore(entry.started) },
  }]));
}

function mkRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-eta-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeMetrics(root, day, rows) {
  fs.mkdirSync(path.join(root, 'metrics'), { recursive: true });
  fs.writeFileSync(path.join(root, 'metrics', `${day}.jsonl`), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

// --- One sample per train -------------------------------------------------------------------

describe('recentTrainSeconds — one sample per TRAIN', () => {
  test('a PASS batch row is ONE sample and its members\' landed transitions (an OLDER day file) add none', (t) => {
    const root = mkRoot(t);
    const members = Array.from({ length: 8 }, (_, index) => `m${index + 1}`);
    // Newest day: the batch row, which `finishBatch` writes AFTER the members' own transitions.
    writeMetrics(root, '2026-11-10', [
      { contract: 2, event: 'batch', batchId: 'b-1', members, verdict: 'PASS', gateSeconds: 5690.7 },
    ]);
    // Older day: the eight member transitions of the SAME train. One train, one sample — the batch
    // row claims them, and the claim survives the file boundary (the meta-test).
    writeMetrics(root, '2026-11-09', members.map((id) => (
      { contract: 1, jobId: id, from: 'in_progress', to: 'landed', gateSeconds: 5690.7 }
    )));

    assert.deepStrictEqual(eta.recentTrainSeconds(root), [5690.7], 'one train is one sample, not nine');
  });

  test('a FAIL batch row is no sample, and its members\' later-scanned landed transitions add none either', (t) => {
    const root = mkRoot(t);
    const members = Array.from({ length: 8 }, (_, index) => `f${index + 1}`);
    writeMetrics(root, '2026-11-10', [
      { contract: 2, event: 'batch', batchId: 'b-fail', members, verdict: 'FAIL', reason: 'attributed', gateSeconds: 3.5 },
    ]);
    writeMetrics(root, '2026-11-09', members.map((id) => (
      { contract: 1, jobId: id, from: 'in_progress', to: 'landed', gateSeconds: 5690.7 }
    )));

    assert.deepStrictEqual(eta.recentTrainSeconds(root), [], 'a train that FAILed is not a landed train');
  });

  test('a landed singleton transition with no batch row is one sample', (t) => {
    const root = mkRoot(t);
    writeMetrics(root, '2026-11-10', [
      { contract: 1, jobId: 'solo', from: 'in_progress', to: 'landed', gateSeconds: 890 },
      { contract: 2, event: 'refused', reason: 'duplicate_submitter', session: null, branch: null },
    ]);

    assert.deepStrictEqual(eta.recentTrainSeconds(root), [890], 'the transition counts, the refusal does not');
  });

  test('a `job` event row (the landed_base_red FAIL promotion) claims its job and is never a sample', (t) => {
    const root = mkRoot(t);
    // The promotion row is written AFTER the job's own landed transition, so the newest-first scan
    // sees it first: the job is claimed and its transition row (same train, older line) is skipped.
    writeMetrics(root, '2026-11-10', [
      { contract: 1, jobId: 'br-1', from: 'in_progress', to: 'landed', gateSeconds: 4321 },
      { contract: 2, event: 'job', jobId: 'br-1', verdict: 'FAIL', reason: 'landed_base_red', gateSeconds: 4321 },
    ]);

    assert.deepStrictEqual(eta.recentTrainSeconds(root), [], 'a base-red landing is not a train that passed');
  });

  test('non-positive and non-numeric gateSeconds are not samples; a torn line is skipped; `limit` stops the scan', (t) => {
    const root = mkRoot(t);
    fs.mkdirSync(path.join(root, 'metrics'), { recursive: true });
    const lines = [
      JSON.stringify({ contract: 1, jobId: 'z0', to: 'landed', gateSeconds: 0 }),
      JSON.stringify({ contract: 1, jobId: 'z1', to: 'landed', gateSeconds: null }),
      JSON.stringify({ contract: 1, jobId: 'z2', to: 'failed', gateSeconds: 99 }),
      JSON.stringify({ contract: 1, jobId: 'z3', to: 'landed', gateSeconds: 30 }),
      JSON.stringify({ contract: 1, jobId: 'z4', to: 'landed', gateSeconds: 20 }),
      '{"contract":1,"jobId":"z5","to":"lan',
    ];
    fs.writeFileSync(path.join(root, 'metrics', '2026-11-10.jsonl'), `${lines.join('\n')}\n`);

    assert.deepStrictEqual(eta.recentTrainSeconds(root), [20, 30], 'newest line first, torn line skipped');
    assert.deepStrictEqual(eta.recentTrainSeconds(root, 1), [20], 'the limit stops the scan');
    assert.deepStrictEqual(eta.recentTrainSeconds(path.join(root, 'nothing-here')), [], 'a missing metrics dir is "no samples"');
  });
});

// --- The arithmetic ----------------------------------------------------------------

describe('trainEta — trains ahead, remaining time, p50/p90', () => {
  test('a representative shape — 4 in flight started 1,000 s ago, 4 queued, window 3, max 8', () => {
    const order = ['i1', 'i2', 'i3', 'i4', 'q1', 'q2', 'q3', 'q4'];
    const jobs = jobsOf([
      ...order.slice(0, 4).map((id) => ({ id, state: 'in_progress', started: 1000 })),
      ...order.slice(4).map((id) => ({ id, state: 'queued' })),
    ]);
    const base = { order, jobs, samples: samplesOf(20, 1200), windowSize: 3, batchMax: 8, nowMs: NOW };

    // The 4 queued jobs are ONE next train (fill: the runnable backlog is 4, capped at max 8), so the
    // 2nd queued job is 1 train away, not 6 jobs: 200 s remaining + 1,200 s for its own train.
    assert.deepStrictEqual(eta.trainEta({ ...base, jobId: 'q2' }),
      { trains_ahead: 1, eta_s: 1400, eta_p90_s: 1400 });
    // A member of the RUNNING train: nothing ahead, only what is left of its own gate.
    assert.deepStrictEqual(eta.trainEta({ ...base, jobId: 'i2' }),
      { trains_ahead: 0, eta_s: 200, eta_p90_s: 200 });
  });

  test('8 queued with nothing in flight, window 4, max 4 — the last job is one train (2,400 s) away', () => {
    const order = Array.from({ length: 8 }, (_, index) => `q${index + 1}`);
    const jobs = jobsOf(order.map((id) => ({ id, state: 'queued' })));
    const base = { order, jobs, samples: samplesOf(20, 1200), windowSize: 4, batchMax: 4, nowMs: NOW };

    assert.deepStrictEqual(eta.trainEta({ ...base, jobId: 'q8' }),
      { trains_ahead: 1, eta_s: 2400, eta_p90_s: 2400 });
    assert.deepStrictEqual(eta.trainEta({ ...base, jobId: 'q1' }),
      { trains_ahead: 0, eta_s: 1200, eta_p90_s: 1200 });
  });

  test('19 samples → both ETAs null, but the train count is still known', () => {
    const order = ['q1', 'q2'];
    const jobs = jobsOf(order.map((id) => ({ id, state: 'queued' })));
    assert.deepStrictEqual(
      eta.trainEta({ order, jobs, jobId: 'q1', samples: samplesOf(19, 1200), windowSize: 1, batchMax: 8, nowMs: NOW }),
      { trains_ahead: 0, eta_s: null, eta_p90_s: null },
    );
  });

  test('elapsed past p50 clamps the remaining time at 0 — never a negative ETA', () => {
    const order = ['i1', 'q1'];
    const jobs = jobsOf([{ id: 'i1', state: 'in_progress', started: 5000 }, { id: 'q1', state: 'queued' }]);
    const base = { order, jobs, samples: samplesOf(20, 1200), windowSize: 3, batchMax: 8, nowMs: NOW };

    assert.strictEqual(eta.trainEta({ ...base, jobId: 'i1' }).eta_s, 0);
    // The queued job's own train still costs a full q — only the RUNNING train's share is clamped.
    assert.strictEqual(eta.trainEta({ ...base, jobId: 'q1' }).eta_s, 1200);
  });

  test('fill:false falls back to min(windowSize, batchMax) — the same window the runner would use', () => {
    const order = Array.from({ length: 8 }, (_, index) => `q${index + 1}`);
    const jobs = jobsOf(order.map((id) => ({ id, state: 'queued' })));
    const base = { order, jobs, samples: samplesOf(20, 1200), windowSize: 2, batchMax: 8, nowMs: NOW };

    // No fill: W = min(2, 8) = 2, so the 3rd queued job waits for one whole train.
    assert.strictEqual(eta.trainEta({ ...base, jobId: 'q3', fill: false }).trains_ahead, 1);
    // Fill (the default): the 8 runnable jobs are ONE train, capped at max 8 → nothing ahead.
    assert.strictEqual(eta.trainEta({ ...base, jobId: 'q3', fill: true }).trains_ahead, 0);
  });

  test('a job outside the queue order has no train count and no ETA', () => {
    const order = ['q1'];
    const jobs = jobsOf([{ id: 'q1', state: 'queued' }]);
    assert.deepStrictEqual(
      eta.trainEta({ order, jobs, jobId: 'unknown', samples: samplesOf(20, 1200), windowSize: 1, batchMax: 8, nowMs: NOW }),
      { trains_ahead: null, eta_s: null, eta_p90_s: null },
    );
  });

  test('p90 is a nearest-rank quantile over the samples; p50 stays the median', () => {
    // 20 samples: 1 … 20. Median = 10.5 → rounded 11 (the ETA is whole seconds),
    // p90 = sorted[ceil(18) - 1] = sorted[17] = 18.
    const samples = Array.from({ length: 20 }, (_, index) => index + 1);
    const order = ['q1'];
    const jobs = jobsOf([{ id: 'q1', state: 'queued' }]);
    const result = eta.trainEta({ order, jobs, jobId: 'q1', samples, windowSize: 1, batchMax: 8, nowMs: NOW });

    assert.strictEqual(result.eta_s, 11, 'one train, median');
    assert.strictEqual(result.eta_p90_s, 18, 'one train, p90');
    assert.strictEqual(eta.quantile([], 0.9), null);
    assert.strictEqual(eta.quantile([5], 0.9), 5);
    assert.strictEqual(eta.quantile(samples, 0.9), 18);
  });

  test('etaReader reads queue, jobs, window and metrics once and answers per job', (t) => {
    const root = mkRoot(t);
    queue.writeQueue(root, ['i1', 'q1', 'q2']);
    for (const [id, jobState] of [['i1', 'in_progress'], ['q1', 'queued'], ['q2', 'queued']]) {
      queue.writeJob(root, {
        contract: 1, id, branch: `b-${id}`, title: id, state: jobState, priority: 'normal',
        timestamps: { queued: new Date(NOW - 60_000).toISOString(), ...(jobState === 'in_progress' ? { started: startedBefore(1000) } : {}) },
      });
    }
    state.writeJsonAtomic(path.join(root, 'window.json'), { contract: 1, size: 3 });
    writeMetrics(root, '2026-11-10', Array.from({ length: 20 }, (_, index) => (
      { contract: 1, jobId: `t${index}`, from: 'in_progress', to: 'landed', gateSeconds: 1200 }
    )));

    const reader = eta.etaReader(root, { batchMax: 8, nowMs: NOW });
    assert.deepStrictEqual(reader('q1'), { trains_ahead: 1, eta_s: 1400, eta_p90_s: 1400 });
    assert.deepStrictEqual(reader('i1'), { trains_ahead: 0, eta_s: 200, eta_p90_s: 200 });
    assert.strictEqual(reader('nope').eta_s, null, 'an unknown job is never given a number');
  });
});
