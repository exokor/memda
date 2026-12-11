'use strict';

// The gross CONTEXT counters a worker request carried (display-only).
//
// lib/model-proxy/request-budget.js already prices every completion for DISPLAY (spendUsd,
// source pin "spend-never-enforced"). The gross CONTEXT counters ride beside it — the sum the
// request itself carried, input + cache_read + cache_write — folded at the same two places applySpend
// is fed (the live completion and the journal replay), so a restarted proxy rebuilds the same values.
// They ride in the snapshot as `context: { totalTokens, lastTokens, peakTokens, compactions }` next to
// `spend`. Display-only: no admission, lease renewal, lease ceiling or stop reads them.
//
// The delegate-worker status/runtime fallback is exercised through `workerContextCounters`,
// the module-level helper delegate-worker.js calls at its three status/runtime sites; the call sites
// themselves live in delegate-worker.js, which is held at its file-size cap by same-line edits.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { BASELINE_POLICY, createRequestBudget, workerContextCounters } = require('../lib/model-proxy/request-budget');
const delegateWorker = require('../lib/session-create/delegate-worker');

const identity = {
  ctmSessionId: '5e55e5a2-5e55-49cc-8ecd-a8c6e0328d9c', generation: 1,
  modelId: 'vendor/model-x', routeId: 'route-x', policyRevision: 'exec-profile-v1',
};
const policy = { ...BASELINE_POLICY, maxProviderRequests: 64, maxOutputTokensTotal: 1_000_000, maxOutputTokensPerRequest: 64000 };

// A store that only collects what the budget appends: byte-for-byte the `records[]` a restarted
// proxy replays. No fs, no DB — the same replay path the real journal reader feeds.
function collectorStore() {
  const records = [];
  return { records, append: async (record) => { records.push(record); } };
}

async function makeBudget({ store = null, records = [] } = {}) {
  const budget = createRequestBudget({ identity, policy, store, records, now: () => 1_000_000, setTimer: () => null, clearTimer: () => {} });
  await budget.ready;
  return budget;
}

// One admitted + completed generation request carrying `usage`. requestedMaxOutput is generous so a
// completion never trips the route-contract stop.
async function completeOne(budget, usage) {
  const admission = await budget.admit({ ...identity, endpoint: 'generation', requestedMaxOutput: 1000 });
  assert.equal(admission.accepted, true, 'the fixture admission is accepted');
  const done = await budget.complete(admission.requestId, { status: 200, stop: 'end_turn', streamIntegrity: 'complete', visibleTextBytes: 12, usage });
  assert.equal(done, true, 'the fixture completion is applied');
}

// Fixture: net usage whose context sums are 40,000 / 90,000 / 30,000 / 35,000, then
// a fifth completion with no usage at all. The requested 50,000 threshold is the compaction floor.
const FOUR_USAGES = [
  { input_tokens: 100, cache_read_input_tokens: 39000, cache_creation_input_tokens: 900, output_tokens: 50 }, // 40,000
  { input_tokens: 100, cache_read_input_tokens: 89900, output_tokens: 50 }, // 90,000
  { input_tokens: 100, cache_read_input_tokens: 29900, output_tokens: 50 }, // 30,000 -> < 0.5 x 90,000
  { input_tokens: 100, cache_read_input_tokens: 34900, output_tokens: 50 }, // 35,000
];

test('the context counters sum per-request usage and count one compaction', async () => {
  const store = collectorStore();
  const budget = await makeBudget({ store });

  assert.deepEqual(budget.snapshot().context, { totalTokens: 0, lastTokens: null, peakTokens: 0, compactions: 0 },
    'a fresh generation reports no context yet — lastTokens is null, never a fabricated 0');

  for (const usage of FOUR_USAGES) await completeOne(budget, usage);

  assert.deepEqual(budget.snapshot().context, { totalTokens: 195000, lastTokens: 35000, peakTokens: 90000, compactions: 1 },
    'total 195,000; last 35,000; peak 90,000; one compaction (90k -> 30k is under half, previous was over 50k)');

  // A 5th completion whose usage is empty carries no usable measurement: output_tokens is absent, the
  // exact condition priceCompletion calls `usage_unknown`. Every counter is left exactly as it was.
  const before = budget.snapshot().context;
  await completeOne(budget, {});
  assert.deepEqual(budget.snapshot().context, before, 'a usage_unknown completion changes no context counter');
  assert.equal(budget.snapshot().lastRequest.usageKnown, false, 'the 5th completion really did arrive as usage_unknown');

  // Display-only: nothing here opened a stop or moved the request accounting.
  assert.equal(budget.snapshot().stop, null, 'the counters never stop a generation');
});

test('a compaction needs a genuinely large previous context (>= 50,000)', async () => {
  const budget = await makeBudget({ store: collectorStore() });
  // 40,000 -> 30,000 is a >half shrink but the previous context was under the 50,000 floor: not a compaction.
  await completeOne(budget, { input_tokens: 100, cache_read_input_tokens: 39900, output_tokens: 50 });
  await completeOne(budget, { input_tokens: 100, cache_read_input_tokens: 29900, output_tokens: 50 });
  assert.deepEqual(budget.snapshot().context, { totalTokens: 70000, lastTokens: 30000, peakTokens: 40000, compactions: 0 });
});

test('a rebuilt budget replays the same context counters from the journaled records[] as spend', async () => {
  const store = collectorStore();
  const first = await makeBudget({ store });
  for (const usage of FOUR_USAGES) await completeOne(first, usage);
  await completeOne(first, {}); // the usage_unknown completion is journaled too, and stays a no-op on replay
  const live = first.snapshot();

  const rebuilt = await makeBudget({ store: collectorStore(), records: store.records.map((record) => ({ ...record })) });
  const replayed = rebuilt.snapshot();

  assert.deepEqual(replayed.context, live.context, 'the journal replay rebuilds the identical context counters');
  assert.deepEqual(replayed.context, { totalTokens: 195000, lastTokens: 35000, peakTokens: 90000, compactions: 1 });
  assert.deepEqual(replayed.spend, live.spend, 'and the spend sums are rebuilt from the same records[] path, unchanged');
  assert.equal(store.records.filter((record) => record.type === 'complete').length, 5, 'all five completions were journaled');
});

// The one helper delegate-worker.js calls at all three runtime/status sites.
const BUDGET_CONTEXT = { totalTokens: 195000, lastTokens: 35000, peakTokens: 90000, compactions: 1 };

test('a null observer falls back to the budget snapshot context', () => {
  assert.deepEqual(workerContextCounters(null, { context: BUDGET_CONTEXT }),
    { contextTokens: 35000, peakContextTokens: 90000, contextTokensTotal: 195000, compactionsObserved: 1 });
  // undefined observer is the same as null (a worker whose turn counter never attached).
  assert.deepEqual(workerContextCounters(undefined, { context: BUDGET_CONTEXT }),
    { contextTokens: 35000, peakContextTokens: 90000, contextTokensTotal: 195000, compactionsObserved: 1 });
});

test('a non-null observer value wins over the budget snapshot', () => {
  const observer = { contextTokens: 777, peakContextTokens: 888 };
  // totalTokens/compactionsObserved are proxy-only -- the observer keeps no running total, so they
  // still come from the budget even when the observer supplies last/peak.
  assert.deepEqual(workerContextCounters(observer, { context: BUDGET_CONTEXT }),
    { contextTokens: 777, peakContextTokens: 888, contextTokensTotal: 195000, compactionsObserved: 1 });
});

test('a missing budget (and missing observer) yields nulls, never a fabricated zero', () => {
  const nulls = { contextTokens: null, peakContextTokens: null, contextTokensTotal: null, compactionsObserved: null };
  assert.deepEqual(workerContextCounters(null, null), nulls);
  assert.deepEqual(workerContextCounters(undefined, {}), nulls);
  assert.deepEqual(workerContextCounters(null, { context: null }), nulls);
});

test('the helper reads a real budget snapshot', async () => {
  const budget = await makeBudget({ store: collectorStore() });
  for (const usage of FOUR_USAGES) await completeOne(budget, usage);
  assert.deepEqual(workerContextCounters(null, budget.snapshot()),
    { contextTokens: 35000, peakContextTokens: 90000, contextTokensTotal: 195000, compactionsObserved: 1 },
    'the snapshot the proxy persists is exactly what the worker row falls back to');
});

// ---------------------------------------------------------------------------------------------
// A production-found bug: a Claude worker's observer ALWAYS exists
// but reports contextTokens/peakContextTokens null, so a call site written as
// `observer ? observer.contextTokens : fallback` never reaches the fallback — the row showed null
// while the budget knew the numbers. The whole precedence now lives in workerContextCounters, which
// accepts only a finite value > 0 at each level: observer, then persisted runtime, then the budget.
// ---------------------------------------------------------------------------------------------

const LIVE_BUDGET = { context: { totalTokens: 9402615, lastTokens: 118068, peakTokens: 164497, compactions: 1 } };

test('a present-but-null observer value falls through to the budget context (the live bug)', () => {
  const observer = { count: 12, contextTokens: null, peakContextTokens: null, compactions: [] }; // a real Claude worker observer
  assert.equal(workerContextCounters(observer, LIVE_BUDGET).contextTokens, 118068);
  assert.equal(workerContextCounters(observer, LIVE_BUDGET).peakContextTokens, 164497);
  assert.equal(workerContextCounters(observer, LIVE_BUDGET).contextTokensTotal, 9402615);
  assert.equal(workerContextCounters(observer, LIVE_BUDGET).compactionsObserved, 1);
  // absent fields behave exactly like explicit nulls.
  assert.equal(workerContextCounters({ count: 3 }, LIVE_BUDGET).contextTokens, 118068);
});

test('an observer reporting 0 is "unknown", not a measurement -- the budget wins', () => {
  assert.equal(workerContextCounters({ contextTokens: 0, peakContextTokens: 0 }, LIVE_BUDGET).contextTokens, 118068);
  assert.equal(workerContextCounters({ contextTokens: 0, peakContextTokens: 0 }, LIVE_BUDGET).peakContextTokens, 164497);
});

test('a real observer value still wins', () => {
  assert.equal(workerContextCounters({ contextTokens: 50000, peakContextTokens: 60000 }, LIVE_BUDGET).contextTokens, 50000);
  assert.equal(workerContextCounters({ contextTokens: 50000, peakContextTokens: 60000 }, LIVE_BUDGET).peakContextTokens, 60000);
});

test('observer > persisted runtime > budget, and a 0 at either level is unknown', () => {
  const persisted = { contextTokens: 70000, peakContextTokens: 80000 };
  assert.equal(workerContextCounters(null, LIVE_BUDGET, persisted).contextTokens, 70000);
  assert.equal(workerContextCounters(null, LIVE_BUDGET, persisted).peakContextTokens, 80000);
  assert.equal(workerContextCounters(null, LIVE_BUDGET, { contextTokens: 0, peakContextTokens: 0 }).contextTokens, 118068, 'persisted 0 falls through to the budget');
  assert.equal(workerContextCounters({ contextTokens: 50000, peakContextTokens: 60000 }, LIVE_BUDGET, persisted).contextTokens, 50000, 'the observer wins over the persisted runtime');
  assert.equal(workerContextCounters({ contextTokens: null, peakContextTokens: null }, LIVE_BUDGET, persisted).contextTokens, 70000, 'a present-but-null observer does not shadow the persisted leg');
});

test('END-TO-END: getWorkerStatus surfaces the budget counters for a Claude worker whose observer reports null', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-counts-'));
  try {
    const id = crypto.randomUUID();
    const workerRow = { ctm_session_id: id, generation: 1, agent: 'claude', terminal_status: 'exited',
      report_path: path.join(dataDir, 'worker-reports', `${id}.md`),
      runtime_json: JSON.stringify({ generation: 1, requestBudget: LIVE_BUDGET }) };
    const session = { _exitCode: 0, _workerTurnCounter: { count: 12, lastActivityAt: 10, contextTokens: null, peakContextTokens: null, compactions: [] } };
    delegateWorker.configure({
      getDataDir: () => dataDir,
      getSession: () => session,
      dbModule: { getAgentSessionByCtmId: () => ({ agent_role: 'worker' }), getWorkerSession: () => workerRow },
    });
    const status = delegateWorker.getWorkerStatus(id);
    assert.equal(status.context_tokens, 118068, 'the row must show the budget lastTokens, not null');
    assert.equal(status.peak_context_tokens, 164497);
    assert.equal(status.context_tokens_total, 9402615);
    assert.equal(status.compactions_observed, 1);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
