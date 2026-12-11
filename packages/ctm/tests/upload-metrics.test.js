'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createUploadMetrics } = require('../lib/upload-metrics');
const { computeUploadSeverity } = require('../lib/upload-diagnostics');
const { createJournalLagAlarm } = require('../lib/journal-lag-alarm');
// The two server.js arrows below now record the host-scoped fact against this
// sentinel identifier instead of looping over sessions.keys(). The arrows are extracted as SOURCE
// TEXT and evaluated in a bare vm context, so every free variable they reference must be present
// in the sandbox environment — taken from the same module server.js imports it from.
const { HOST_SCOPE_ID } = require('../lib/image-canary-result-router');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const acorn = require('acorn');

const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const serverAst = acorn.parse(serverSource, { ecmaVersion: 'latest', allowHashBang: true });
function initializer(name) {
  const declaration = serverAst.body.filter(node => node.type === 'VariableDeclaration')
    .flatMap(node => node.declarations).find(node => node.id.name === name);
  assert.ok(declaration, name);
  return declaration.init;
}
const optionsNode = initializer('_uploadMetrics').arguments[0];
const contextNode = optionsNode.properties.find(node => node.key.name === 'getContext').value;
const degradedNode = optionsNode.properties.find(node => node.key.name === 'onDegradedChange').value;
const timerNode = initializer('_journalLagAlarmTimer').arguments[1];
function actualArrow(node, environment, transform = source => source) {
  assert.equal(node.type, 'ArrowFunctionExpression');
  return vm.runInNewContext(`(${transform(serverSource.slice(node.start, node.end))})`, environment);
}

test('explicit unavailable journal remains degraded until known healthy recovery', () => {
  let context = { journalBacklog: 2, journalLagMs: 31_000, journalAppendAvailable: true };
  const changes = [];
  const metrics = createUploadMetrics({ getContext: () => context, onDegradedChange: value => changes.push(value) });
  assert.equal(metrics.getStatus().degraded, true);
  context = { journalBacklog: null, journalLagMs: null, journalAppendAvailable: false,
    journalAppendError: { code: 'CTM_MEDIA_JOURNAL_UNCERTAIN' } };
  const unknown = metrics.getStatus();
  assert.equal(unknown.journalBacklog, null);
  assert.equal(unknown.journalLagMs, null);
  assert.deepEqual(unknown.degradedReasons, ['journal-unavailable']);
  assert.equal(metrics.getStatus().degraded, true);
  assert.deepEqual(changes, [true]);
  context = { journalBacklog: 0, journalLagMs: 0, journalAppendAvailable: true };
  assert.equal(metrics.getStatus().degraded, false);
  assert.deepEqual(changes, [true, false]);
});

test('legacy omitted journal context remains optional and each explicit unknown is degraded', () => {
  const metrics = createUploadMetrics();
  assert.equal(metrics.getStatus().degraded, false);
  for (const context of [{ journalLagMs: null }, { journalBacklog: null }, { journalAppendAvailable: false }]) {
    assert.deepEqual(createUploadMetrics({ getContext: () => context }).getStatus().degradedReasons, ['journal-unavailable']);
  }
});

test('actual server projection preserves unknown without recovery or debt replacement', () => {
  let journal = { backlog: 2, oldestLagMs: 31_000, appendAvailable: true, appendError: null };
  const diagnostics = [];
  const debts = [];
  const environment = {
    _mediaStore: { getStatus: () => ({ journal }) },
    _ctmDbWorker: { getStatus: () => ({ queueDepths: {} }) },
    sessions: new Map([['session', {}]]),
    HOST_SCOPE_ID,
    recordSessionDiagnostic: (_id, event) => diagnostics.push(event),
    _loadPressure: { recordProducerDebt: (_name, value) => debts.push(value) },
    console: { warn() {} }, Date: { now: () => 100_000 },
  };
  environment._uploadMetrics = createUploadMetrics({
    getContext: actualArrow(contextNode, environment),
    onDegradedChange: actualArrow(degradedNode, environment),
  });
  environment._journalLagAlarm = createJournalLagAlarm({ now: () => 123 });
  const poll = actualArrow(timerNode, environment);
  poll();
  assert.deepEqual(diagnostics, ['uploads-degraded', 'journal-lag-alert']);
  assert.equal(debts.length, 1);
  assert.equal(debts[0].count, 2);
  journal = { backlog: null, oldestLagMs: null, appendAvailable: false,
    appendError: { code: 'CTM_MEDIA_JOURNAL_UNCERTAIN', stage: 'sync' } };
  poll(); poll();
  const status = environment._uploadMetrics.getStatus();
  assert.equal(status.journalBacklog, null);
  assert.equal(status.journalLagMs, null);
  assert.deepEqual(Array.from(status.degradedReasons), ['journal-unavailable']);
  assert.equal(status.journalAppendError.code, 'CTM_MEDIA_JOURNAL_UNCERTAIN');
  assert.deepEqual(diagnostics, ['uploads-degraded', 'journal-lag-alert']);
  assert.equal(debts.length, 1);
  assert.equal(environment._journalLagAlarm.getStatus().active, true);
  assert.equal(environment._journalLagAlarm.getStatus().since, 123);
  assert.equal(environment._journalLagAlarm.getStatus().lastLagMs, null);
  journal = { backlog: 0, oldestLagMs: 0, appendAvailable: true, appendError: null };
  poll();
  assert.deepEqual(diagnostics, ['uploads-degraded', 'journal-lag-alert', 'uploads-recovered', 'journal-lag-clear']);
  assert.equal(debts.length, 2);
  assert.equal(debts[1].count, 0);
});

test('actual server arrow controls detect nullable context and alarm-input regressions', () => {
  let journal = { backlog: null, oldestLagMs: null, appendAvailable: false };
  const diagnostics = [];
  const environment = {
    _mediaStore: { getStatus: () => ({ journal }) },
    _ctmDbWorker: { getStatus: () => ({ queueDepths: {} }) },
    sessions: new Map([['session', {}]]),
    HOST_SCOPE_ID,
    recordSessionDiagnostic: (_id, event) => diagnostics.push(event),
    _loadPressure: { recordProducerDebt() {} },
    console: { warn() {} }, Date: { now: () => 100_000 },
  };
  const replaceExactly = (source, before, after) => {
    assert.ok(source.includes(before), 'mutation seam exists in actual arrow');
    const mutant = source.replace(before, after);
    assert.notEqual(mutant, source);
    return mutant;
  };
  const original = actualArrow(contextNode, environment)();
  const mutant = actualArrow(contextNode, environment, source => replaceExactly(source,
    'Number.isFinite(journal.oldestLagMs) ? journal.oldestLagMs : null',
    'Number(journal.oldestLagMs || 0)'))();
  assert.equal(original.journalLagMs, null);
  assert.equal(mutant.journalLagMs, 0);
  assert.throws(() => assert.equal(mutant.journalLagMs, null), { code: 'ERR_ASSERTION' });
  environment._uploadMetrics = createUploadMetrics({ getContext: actualArrow(contextNode, environment) });
  environment._journalLagAlarm = createJournalLagAlarm({ now: () => 123 });
  journal = { backlog: 2, oldestLagMs: 31_000, appendAvailable: true };
  const poll = actualArrow(timerNode, environment);
  poll();
  journal = { backlog: null, oldestLagMs: null, appendAvailable: false };
  poll();
  assert.deepEqual(diagnostics, ['journal-lag-alert']);
  const mutantPoll = actualArrow(timerNode, environment, source => replaceExactly(source,
    '_uploadMetrics.getStatus().journalLagMs;', 'Number(_uploadMetrics.getStatus().journalLagMs || 0);'));
  mutantPoll();
  assert.deepEqual(diagnostics, ['journal-lag-alert', 'journal-lag-clear']);
  assert.throws(() => assert.deepEqual(diagnostics, ['journal-lag-alert']), { code: 'ERR_ASSERTION' });
});

test('upload metrics report rolling percentiles, failures, journal state, and urgent yield', () => {
  let now = 10_000;
  const metrics = createUploadMetrics({
    now: () => now,
    getContext: () => ({ journalBacklog: 2, journalLagMs: 500, laneDepth: 3 }),
  });
  metrics.recordUpload({ latencyMs: 100, ok: true });
  metrics.recordUpload({ latencyMs: 300, ok: true });
  metrics.recordUpload({ latencyMs: 50, ok: false });
  metrics.recordUrgentYield(125);
  const status = metrics.getStatus();
  assert.equal(status.p50Ms, 100);
  assert.equal(status.p95Ms, 300);
  assert.equal(status.failureCount, 1);
  assert.equal(status.journalBacklog, 2);
  assert.equal(status.urgentYieldP95Ms, 125);
});

test('upload degradation raises and clears on the five-minute window', () => {
  let now = 1_000;
  const transitions = [];
  const metrics = createUploadMetrics({ now: () => now, windowMs: 5_000,
    onDegradedChange: value => transitions.push(value) });
  // Five successes clear the sample floor. Below it there is deliberately no latency
  // verdict at all -- one slow success is not a percentile.
  for (let i = 0; i < 5; i += 1) metrics.recordUpload({ latencyMs: 2_500, ok: true });
  assert.equal(metrics.getStatus().degraded, true);
  now += 6_000;
  assert.equal(metrics.getStatus().degraded, false);
  assert.deepEqual(transitions, [true, false]);
});

test('journal lag independently raises and clears upload degradation', () => {
  let journalLagMs = 31_000;
  const transitions = [];
  const metrics = createUploadMetrics({
    getContext: () => ({ journalLagMs }),
    onDegradedChange: (value, status) => transitions.push({ value, reasons: status.degradedReasons }),
  });
  assert.equal(metrics.getStatus().degraded, true);
  journalLagMs = 0;
  assert.equal(metrics.getStatus().degraded, false);
  assert.deepEqual(transitions, [
    { value: true, reasons: ['journal-lag'] },
    { value: false, reasons: [] },
  ]);
});

// A lag past the
// 30s threshold must emit EXACTLY ONE of 'journal-drain-deferred' (known load-pressure shed
// rejection) or 'journal-lag' (unexplained wedge) -- never both, never neither, while degraded.
test('journal lag with a known load-pressure deferral reports journal-drain-deferred, not journal-lag', () => {
  const metrics = createUploadMetrics({
    getContext: () => ({ journalLagMs: 45_000, journalDeferred: true }),
  });
  const status = metrics.getStatus();
  assert.equal(status.degraded, true);
  assert.deepEqual(status.degradedReasons, ['journal-drain-deferred']);
  assert.equal(status.journalDeferred, true);
});

test('journal lag without a known deferral cause still reports journal-lag (real wedge)', () => {
  const metrics = createUploadMetrics({
    getContext: () => ({ journalLagMs: 45_000, journalDeferred: false }),
  });
  const status = metrics.getStatus();
  assert.equal(status.degraded, true);
  assert.deepEqual(status.degradedReasons, ['journal-lag']);
  assert.equal(status.journalDeferred, false);
});

test('healthy p95 and journal lag report no degraded reasons regardless of journalDeferred', () => {
  const metrics = createUploadMetrics({
    getContext: () => ({ journalLagMs: 0, journalDeferred: true }),
  });
  metrics.recordUpload({ latencyMs: 50, ok: true });
  const status = metrics.getStatus();
  assert.equal(status.degraded, false);
  assert.deepEqual(status.degradedReasons, []);
});

// upload-p95 must remain unaffected by journalDeferred (it's an independent reason).
test('upload-p95 degraded reason is unchanged by journalDeferred', () => {
  const metrics = createUploadMetrics({
    getContext: () => ({ journalLagMs: 0, journalDeferred: true }),
  });
  // Five samples: the sample floor, so this test keeps testing the journalDeferred
  // independence it is about and not the floor.
  for (let i = 0; i < 5; i += 1) metrics.recordUpload({ latencyMs: 2_500, ok: true });
  const status = metrics.getStatus();
  assert.equal(status.degraded, true);
  assert.deepEqual(status.degradedReasons, ['upload-p95']);
});

// Put the
// main-loop-block attribution on every recorded sample; this is the code that
// READS it. This test pins the storage site itself (the object literal pushed in recordUpload) plus
// the coercion of both fields, since every verdict is computed from them.
test('recordUpload stores stall attribution (clamped, stringified) for the verdicts', () => {
  // "Stores them" is not fully observable through getStatus({}), so pin the storage site too: the
  // object literal pushed in recordUpload must carry both fields.
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'upload-metrics.js'), 'utf8');
  const moduleAst = acorn.parse(source, { ecmaVersion: 'latest' });
  const stack = [moduleAst];
  let recordUpload = null;
  while (stack.length && !recordUpload) {
    const node = stack.pop();
    if (!node || typeof node.type !== 'string') continue;
    if (node.type === 'FunctionDeclaration' && node.id && node.id.name === 'recordUpload') { recordUpload = node; break; }
    for (const key of Object.keys(node)) {
      if (key === 'parent') continue;
      const value = node[key];
      if (Array.isArray(value)) stack.push(...value.filter(entry => entry && typeof entry.type === 'string'));
      else if (value && typeof value.type === 'string') stack.push(value);
    }
  }
  assert.ok(recordUpload, 'recordUpload is declared in lib/upload-metrics.js');
  const body = source.slice(recordUpload.start, recordUpload.end);
  assert.match(body, /stallOverlapMs\s*:/, 'the recorded sample stores stallOverlapMs');
  assert.match(body, /stallSignal\s*:/, 'the recorded sample stores stallSignal');

  // Coercion: a number is clamped at >= 0 and the signal is a string, whatever the caller passes.
  const metrics = createUploadMetrics({ now: () => 1_000 });
  metrics.recordUpload({ latencyMs: 3_186, ok: true, source: 'mobile',
    stallOverlapMs: 3_114, stallSignal: 'main_descheduled' });
  metrics.recordUpload({ latencyMs: 25, ok: true, stallOverlapMs: -5, stallSignal: 42 });
  metrics.recordUpload({ latencyMs: 25, ok: true });
  const status = metrics.getStatus();
  assert.equal(status.sampleCount, 3, 'attributed samples are ordinary samples');
  assert.equal(status.successCount, 3);
  assert.equal(status.p95Ms, 3_186, 'raw latency is still the reported p95 (unchanged meaning)');
  // 3,186 ms latency with 3,114 ms of overlap is 97.7% main-loop block -- a host
  // stall, not a slow upload, and only 3 successes so no upload-p95 verdict either.
  assert.deepEqual(status.degradedReasons, ['host-stall']);
  assert.equal(status.hostStallSamples, 1, 'the -5 overlap clamps to 0, so sample 2 is not a stall');
  assert.equal(status.hostStallMaxMs, 3_186);
  assert.equal(status.hostStallSignal, 'main_descheduled', 'the non-string signal is stringified');
  assert.equal(status.attributedP95Ms, 72, 'attributed = 3186 - 3114 for that sample, 25 for the rest');
});

// ---------------------------------------------------------------------------------------------
// The verdict: attribute before you alert, no percentile verdict below the sample floor,
// a host stall is its own calm fact, one degraded run is one episode.
// ---------------------------------------------------------------------------------------------

// An ordinary 25 ms upload followed by a
// 3,186 ms request that spent 2,807 ms descheduled (signal `main_descheduled`). Before the fix
// this lit "Uploads degraded" via p95 == max; now it is a host fact.
test('a stalled window reports host-stall (info), not upload-p95', () => {
  const metrics = createUploadMetrics({ now: () => 1_700_000_000_000 });
  metrics.recordUpload({ latencyMs: 25, ok: true });
  metrics.recordUpload({ latencyMs: 3_186, ok: true, stallOverlapMs: 2_807, stallSignal: 'main_descheduled' });
  const status = metrics.getStatus();
  assert.deepEqual(status.degradedReasons, ['host-stall']);
  assert.equal(status.degradedReasons.includes('upload-p95'), false);
  assert.equal(status.attributedP95Ms, 379, '3,186 - 2,807 attributed for the slow sample');
  assert.equal(status.p95Ms, 3_186, 'the raw latency is still reported, unchanged');
  assert.equal(status.hostStallSamples, 1);
  assert.equal(status.hostStallMaxMs, 3_186);
  assert.equal(status.hostStallSignal, 'main_descheduled');
  assert.equal(status.degraded, true);
  assert.equal(computeUploadSeverity({ degraded: status.degraded, degradedReasons: status.degradedReasons }), 'info');
});

test('host-stall clears once the stalled sample leaves the five-minute window', () => {
  let now = 1_700_000_000_000;
  const metrics = createUploadMetrics({ now: () => now });
  metrics.recordUpload({ latencyMs: 25, ok: true });
  metrics.recordUpload({ latencyMs: 3_186, ok: true, stallOverlapMs: 2_807, stallSignal: 'main_descheduled' });
  assert.deepEqual(metrics.getStatus().degradedReasons, ['host-stall']);
  now += 5 * 60_000 + 1;
  const cleared = metrics.getStatus();
  assert.deepEqual(cleared.degradedReasons, []);
  assert.equal(cleared.degraded, false);
  assert.equal(cleared.hostStallSamples, 0);
  assert.equal(cleared.hostStallMaxMs, 0);
  assert.equal(cleared.hostStallSignal, '');
});

// The sample floor. 4 slow successes are not a percentile; the 5th is.
test('five 2,500 ms successes report upload-p95, four do not', () => {
  const four = createUploadMetrics({ now: () => 1_700_000_000_000 });
  for (let i = 0; i < 4; i += 1) four.recordUpload({ latencyMs: 2_500, ok: true });
  const below = four.getStatus();
  assert.equal(below.degraded, false, 'below the floor there is no verdict');
  assert.equal(below.p95Ms, 2_500, 'the raw p95 is still reported');
  assert.equal(below.attributedP95Ms, 2_500, 'attributed p95 is still reported');
  assert.deepEqual(below.degradedReasons, []);

  const five = createUploadMetrics({ now: () => 1_700_000_000_000 });
  for (let i = 0; i < 5; i += 1) five.recordUpload({ latencyMs: 2_500, ok: true });
  const above = five.getStatus();
  assert.equal(above.degradedReasons.includes('upload-p95'), true);
  assert.deepEqual(above.degradedReasons, ['upload-p95']);
  assert.equal(computeUploadSeverity({ degraded: above.degraded, degradedReasons: above.degradedReasons }), 'warning');
});

// One degraded run = one episode id, stamped at the false->true transition.
test('episodeId is stable across a run, 0 when healthy, new on the next run', () => {
  let now = 1_000;
  const transitions = [];
  const metrics = createUploadMetrics({ now: () => now, windowMs: 5_000,
    onDegradedChange: (degraded, status) => transitions.push({ degraded, episodeId: status.episodeId }) });
  for (let i = 0; i < 5; i += 1) metrics.recordUpload({ latencyMs: 2_500, ok: true });
  const first = metrics.getStatus();
  assert.equal(first.degraded, true);
  const id = first.episodeId;
  assert.equal(id, 1_000, 'the id is the transition timestamp');
  assert.equal(metrics.getStatus().episodeId, id);
  assert.equal(metrics.getStatus().episodeId, id, 'every getStatus() in the run returns the same id');

  now += 6_000; // past windowMs: the window empties
  const recovered = metrics.getStatus();
  assert.equal(recovered.degraded, false);
  assert.equal(recovered.episodeId, 0, '0 when healthy');

  for (let i = 0; i < 5; i += 1) metrics.recordUpload({ latencyMs: 2_500, ok: true });
  const second = metrics.getStatus();
  assert.equal(second.degraded, true);
  assert.ok(second.episodeId > 0, 'a new run gets a new id');
  assert.notEqual(second.episodeId, id, 'strictly different from the previous run');

  assert.deepEqual(transitions, [
    { degraded: true, episodeId: id },
    { degraded: false, episodeId: 0 },
    { degraded: true, episodeId: second.episodeId },
  ], 'one onDegradedChange per transition, with status.episodeId already set');

  // The clause "if now() could equal the previous episodeId, use max(now(), previous + 1)": a
  // frozen clock (or one that goes backwards) must still produce a strictly new id per run.
  let frozen = 2_000;
  let lagMs = 0;
  const clock = createUploadMetrics({ now: () => frozen, getContext: () => ({ journalLagMs: lagMs }) });
  lagMs = 31_000;
  assert.equal(clock.getStatus().episodeId, 2_000);
  lagMs = 0;
  assert.equal(clock.getStatus().episodeId, 0);
  lagMs = 31_000;
  assert.equal(clock.getStatus().episodeId, 2_001, 'never reuses the previous run id');
});

// A long mostly-fast window is one episode, and a later latency rise
// escalates its severity without opening a new run (no false->true transition).
test('50 uploads with every 10th host-stalled is host-stall only, and one episode', () => {
  const now = 1_700_000_000_000;
  const transitions = [];
  const metrics = createUploadMetrics({ now: () => now,
    onDegradedChange: (degraded, status) => transitions.push({ degraded, episodeId: status.episodeId, reasons: [...status.degradedReasons] }) });
  for (let i = 0; i < 50; i += 1) {
    if (i % 10 === 9) metrics.recordUpload({ latencyMs: 3_000, ok: true, stallOverlapMs: 2_900, stallSignal: 'main_descheduled' });
    else metrics.recordUpload({ latencyMs: 25, ok: true });
  }
  const stalled = metrics.getStatus();
  assert.deepEqual(stalled.degradedReasons, ['host-stall'], 'host-stall only -- no upload-p95');
  assert.equal(stalled.successCount, 50);
  assert.equal(stalled.hostStallSamples, 5);
  assert.equal(stalled.hostStallMaxMs, 3_000);
  assert.equal(stalled.attributedP95Ms, 100, '45 samples of 25 ms and 5 of 100 ms');
  assert.equal(stalled.p95Ms, 3_000, 'raw p95 is still the raw number');
  assert.equal(computeUploadSeverity({ degraded: stalled.degraded, degradedReasons: stalled.degradedReasons }), 'info');

  for (let i = 0; i < 5; i += 1) metrics.recordUpload({ latencyMs: 2_500, ok: true });
  const escalated = metrics.getStatus();
  assert.equal(escalated.degradedReasons[0], 'upload-p95', 'upload-p95 sorts ahead of host-stall');
  assert.deepEqual(escalated.degradedReasons, ['upload-p95', 'host-stall'], 'the host fact is still reported');
  assert.equal(computeUploadSeverity({ degraded: escalated.degraded, degradedReasons: escalated.degradedReasons }), 'warning');

  assert.equal(transitions.length, 1, 'escalation is not a new episode');
  assert.equal(transitions[0].degraded, true);
  assert.deepEqual(transitions[0].reasons, ['host-stall'], 'the transition itself was the host stall');
  assert.equal(escalated.episodeId, transitions[0].episodeId, 'the escalation reuses the same episode id');
});

// 'host-stall' never fires on a slow success that has no deschedule evidence, and never
// fires on a fast one, whatever the overlap.
test('host-stall requires both a slow sample and a majority-overlapping main-loop block', () => {
  const metrics = createUploadMetrics({ now: () => 1_700_000_000_000 });
  metrics.recordUpload({ latencyMs: 3_000, ok: true, stallOverlapMs: 0, stallSignal: 'main_descheduled' });
  metrics.recordUpload({ latencyMs: 3_000, ok: true, stallOverlapMs: 1_499, stallSignal: 'main_descheduled' });
  metrics.recordUpload({ latencyMs: 1_500, ok: true, stallOverlapMs: 1_500, stallSignal: 'main_descheduled' });
  metrics.recordUpload({ latencyMs: 500, ok: false, stallOverlapMs: 500 });
  const status = metrics.getStatus();
  assert.equal(status.hostStallSamples, 0, '49.97% overlap, sub-threshold latency and a failure are none of them a stall');
  assert.deepEqual(status.degradedReasons, []);
  assert.equal(status.hostStallSignal, '');

  metrics.recordUpload({ latencyMs: 4_000, ok: true, stallOverlapMs: 2_000, stallSignal: 'main_descheduled' });
  metrics.recordUpload({ latencyMs: 4_000, ok: true, stallOverlapMs: 3_999, stallSignal: 'io_wait' });
  const stalled = metrics.getStatus();
  assert.equal(stalled.hostStallSamples, 2);
  assert.equal(stalled.hostStallMaxMs, 4_000, 'the max latency among the stalled samples');
  assert.equal(stalled.hostStallSignal, 'main_descheduled', 'the signal of the max one (first max wins on a tie)');
});
