#!/usr/bin/env node
'use strict';

// (worker budget calibration): READ-ONLY calibration report over the durable worker
// evidence (worker_sessions rows + the per-generation request-budget journals). Proposes a
// profile under design rule R'' and applies it only through the Memda admin API
// (PUT /api/models/exec-profiles/:identity/:harness).
//
//   node bin/worker-profile-calibrate.js [--data-dir <dir>] [--db <core.db>] [--json <out.json>]
//        [--identity <model_id>=<identity_id> ...] [--apply --memda-url http://127.0.0.1:<PORT>]
//        [--min-tasks 5] [--quantile 0.90]     (--min-success is an alias of --min-tasks)
//
// Rule R'' (right-censored, per TASK): the sample is one task = all its resumed generations, with
// T = total provider requests (both harnesses; turns are only a fallback for a row that recorded no
// request count). A task that ended report_ready is an event; a task stopped by a size cap
// (error_max_turns, provider_request_budget, worker_deadline_exceeded, provider_output_budget) is
// RIGHT-CENSORED at T ("needed more than T"), not dropped. Quota/transient/auth/repeated-action/
// no-verified-write/running tasks are excluded and listed. The Kaplan-Meier product-limit curve keeps
// the censored tasks. A generation runs a lease of base x 1..4 and CTM renews it while the worker
// progresses, so the proposed BASE is half the p90: max_provider_requests = clamp(ceil(q90 / 2), 128, 2500)
// when the curve reaches 1 - quantile; else the base doubles (min(2 * current base, 2500),
// 'quantile_undefined_censored') only if a censored task was stopped by a request/turn cap at or above the current base
// (last generation provider_request_budget / error_max_turns with T >= base), otherwise it is kept ('quantile_undefined_not_request_bound'). max_turns no longer drives a
// proxied worker; it is kept only so the store's max_provider_requests >= max_turns CHECK holds.
// Proposals need >= min-tasks tasks in the curve.
// Caveat: KM assumes censoring is independent of the true need; a cap that fires on stuck tasks
// is informative censoring, so the estimate is a floor on the need, never a ceiling.
// This tool never seeds a number by hand, never writes to the data dir, and never opens the DB for writing.

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const BASELINE = { max_turns: 60, deadline_ms: 1800000, no_progress_terminal_turns: 40, max_output_tokens_total: 256000 };
const DEADLINE_FLOOR_MS = 1800000;
const DEADLINE_CAP_MS = 5400000;
const MIN_REQUESTS_BASE = 128;
const MAX_REQUESTS_BASE = 2500;
const MIN_OUTPUT_TOKENS = 256000;
const MAX_OUTPUT_TOKENS = 2500000;
// Below this many measured requests, the mean is too noisy to size a deadline from.
const MIN_LATENCY_SAMPLES = 50;
const TOOL_VERSION = 3;
const RULE = "R''";
const CENSOR_CODES = new Set(['error_max_turns', 'provider_request_budget', 'worker_deadline_exceeded', 'provider_output_budget']);
// What a recorded `used` MEASURES is stated by its unit, never inferred from the stop code.
// request/turn are counts that can be read as provider requests; ms/output_token/truncation/none are
// not, and a unit this tool does not know is never assumed to be a count.
const COUNT_UNITS = new Set(['request', 'turn']);
// The two codes that always meant a count before rows recorded a unit, so a legacy row (no unit on
// either the failure block or the live stop record) is still read as a count for exactly these.
const LEGACY_COUNT_CODES = new Set(['provider_request_budget', 'error_max_turns']);
// A record that STATES a unit this tool cannot read (a number, a blank string, an array) is not the
// same as one that states none at all: the first is unreadable evidence and fails closed, the second
// lets the next source -- and finally the legacy count codes -- speak.
const UNREADABLE_UNIT = Symbol('unreadable-unit');

const HELP = `Usage: worker-profile-calibrate.js [--data-dir <dir>] [--db <path to core.db>] [--json <out.json>]
         [--identity <model_id>=<identity_id> ...] [--apply --memda-url http://127.0.0.1:<PORT>]
         [--min-tasks 5] [--quantile 0.90]
Read-only report of delegated-worker TASKS (all generations) grouped by (model, harness): Kaplan-Meier
over right-censored provider-request counts, with a rule-R'' proposal: the base lease is half the p90, so a
p90 task fits within lease 2 of 4. --min-success is an alias of --min-tasks.
--apply PUTs one calibrated profile per group through the Memda admin API; it refuses the primary (:3457).`;

function percentile(values, p) {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1];
}

function parseJson(text) {
  if (!text) return {};
  try { const v = JSON.parse(text); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
}

function harnessFor(launch, row) {
  if (launch.harness) return String(launch.harness);
  return String(row.agent || '') === 'codex' ? 'codex-cli' : 'claude-code';
}

const count = (v) => (Number.isFinite(v) && v >= 0 ? v : null);

// A timing reading this tool will measure from: a safe, non-negative integer number of milliseconds.
const isTimingReading = (v) => Number.isSafeInteger(v) && v >= 0;

// Records of one generation journal up to and including its terminal record (a request that
// completes after process exit may append behind it; that line is not evidence).
function trimJournal(records) {
  const out = [];
  for (const r of Array.isArray(records) ? records : []) {
    if (!r || typeof r !== 'object') continue;
    out.push(r);
    if (r.type === 'terminal') break;
  }
  return out;
}

// The unit a recorded measurement states: a normalised unit string, null when the record states NO
// unit (undefined or explicit null), or UNREADABLE_UNIT when it states one this tool cannot read.
const unitOf = (v) => {
  if (v === undefined || v === null) return null;
  return typeof v === 'string' && v.trim() ? v.trim().toLowerCase() : UNREADABLE_UNIT;
};

// The generation a journal record belongs to: a record that names a DIFFERENT generation than the
// journal it was read from is stale or mis-sorted and must never be paired with this journal's lines.
const inGeneration = (record, generation) => record.generation === undefined || Number(record.generation) === generation;

// One request's latency sample, from its generation's journal. A v4 admit/complete pair that
// states the SAME requestId, in the SAME generation, with timing.basis 'awake' on both sides measures
// ACTIVE elapsed time: the two readings are OS awake time, so host sleep is not charged to the worker.
// The sample is the difference of those readings (never the record's own wall `durationMs`, which
// includes host sleep). Every other shape -- no admit, a different requestId or generation, a
// legacy_wall basis on either side, a reading that is not a safe NON-NEGATIVE integer, or a
// difference that is negative or unrepresentable -- keeps the pre-existing wall `durationMs`
// fallback and is reported with basis 'wall', so an untrusted pair is never claimed as an awake
// measurement and a mixed new/old journal never silently mixes the two bases into one figure. The
// fallback is itself a measurement only while it is a safe, non-negative integer; a negative or
// unrepresentable wall `durationMs` yields no sample and no basis count at all.
function requestLatencySample(completeRecord, admitsByRequestId, generation) {
  const wall = isTimingReading(completeRecord.durationMs) ? completeRecord.durationMs : null;
  const wallFallback = { ms: wall, basis: 'wall' };
  const admitted = typeof completeRecord.requestId === 'string' ? admitsByRequestId.get(completeRecord.requestId) : null;
  if (!admitted) return wallFallback;
  if (!inGeneration(admitted, generation) || !inGeneration(completeRecord, generation)) return wallFallback;
  const before = admitted.timing;
  const after = completeRecord.timing;
  if (!before || !after || before.basis !== 'awake' || after.basis !== 'awake') return wallFallback;
  // Both readings must be safe AND non-negative -- a negative pair whose difference happens to
  // come out positive (before -10, after -5 -> "5") is not a duration and is not evidence.
  if (!isTimingReading(before.activeElapsedMs) || !isTimingReading(after.activeElapsedMs)) return wallFallback;
  const active = after.activeElapsedMs - before.activeElapsedMs;
  if (!Number.isSafeInteger(active) || active < 0) return wallFallback; // a regressed or unrepresentable reading is not a measurement
  return { ms: active, basis: 'awake' };
}

// One sample per complete record of one generation's journal, each paired with the admit that
// PRECEDED it at the same requestId (a completion can never pair with a later admit).
function requestLatencySamples(records, generation) {
  const admitsByRequestId = new Map();
  const samples = [];
  for (const record of records) {
    if (record.type === 'admit') {
      if (typeof record.requestId === 'string' && !admitsByRequestId.has(record.requestId)) admitsByRequestId.set(record.requestId, record);
    } else if (record.type === 'complete') samples.push(requestLatencySample(record, admitsByRequestId, generation));
  }
  return samples;
}

// The cap the task was launched under: executionProfile.base.maxTurns, else values.maxTurns / extension, else launch.maxTurns.
function currentMaxTurnsOf(launch) {
  const ep = launch.executionProfile || {};
  const pos = (v) => (Number.isFinite(v) && v > 0 ? v : null);
  const ext = pos(ep.extension) || 1;
  return pos(ep.base?.maxTurns) ?? (pos(ep.values?.maxTurns) ? Math.round(ep.values.maxTurns / ext) : null) ?? pos(launch.maxTurns);
}

// The request cap the task was launched under, from the launch recipe; null when unrecorded.
function currentMaxProviderRequestsOf(launch) {
  const v = launch.executionProfile?.values?.maxProviderRequests ?? launch.requestPolicy?.maxProviderRequests;
  return Number.isSafeInteger(v) && v > 0 ? v : null;
}

// Normalise one task (worker_sessions row + its journals) into a KM sample.
// journalsByGeneration: { [generation]: rawRecords[] }.
function describeTask(row, journalsByGeneration = {}) {
  const launch = parseJson(row.launch_json);
  const runtime = parseJson(row.runtime_json);
  const failure = parseJson(row.failure_json);
  const liveGen = Math.max(1, Number(row.generation) || 1);
  const harness = harnessFor(launch, row);
  const unit = 'request';
  const replaced = new Map((Array.isArray(runtime.generations) ? runtime.generations : []).map((g) => [Number(g?.generation), g]));
  const generations = [];
  const allDurations = [];
  // How many of `allDurations` are awake active time vs the wall fallback, so the report
  // names the basis of the latency it sized a deadline from.
  const latencyBases = { awake: 0, wall: 0 };
  let reconstructed = false;
  for (let g = 1; g <= liveGen; g += 1) {
    const records = trimJournal(journalsByGeneration[g]);
    const terminal = records.find((r) => r.type === 'terminal') || null;
    const completes = records.filter((r) => r.type === 'complete');
    for (const sample of requestLatencySamples(records, g)) {
      if (sample.ms === null) continue;
      allDurations.push(sample.ms);
      latencyBases[sample.basis] += 1;
    }
    const old = replaced.get(g);
    let gen = null;
    if (terminal) {
      // The terminal record's request/token counts come from the last persisted status-read
      // snapshot, which goes stale once a lead stops polling; the journal's complete lines are
      // ground truth, so the larger of the two wins.
      const journalTokens = completes.reduce((sum, c) => sum + (count(c.outputTokens) || 0), 0);
      const atLeast = (recorded, observed) => (recorded === null && !completes.length ? null : Math.max(recorded ?? 0, observed));
      gen = { generation: g, turns: count(terminal.turns), providerRequests: atLeast(count(terminal.providerRequests), completes.length), status: String(terminal.status || ''),
        failureClass: String(terminal.failureClass || ''), terminalCode: String(terminal.terminalCode || ''), durationMs: count(terminal.durationMs),
        outputTokens: atLeast(count(terminal.outputTokens), journalTokens), source: 'terminal_record' };
    } else if (old) {
      gen = { generation: g, turns: count(old.turns), providerRequests: completes.length || count(old.requestBudget?.requestCount),
        status: String(old.terminalStatus || ''), failureClass: String(old.failureClass || ''), terminalCode: String(old.terminalCode || ''),
        durationMs: null, outputTokens: count(old.requestBudget?.knownOutputTokens), source: 'runtime_generations' };
    } else if (g === liveGen) {
      const budget = runtime.requestBudget || {};
      const created = Date.parse(row.created_at);
      const ended = Date.parse(row.terminal_at);
      const status = String(row.terminal_status || '') || (runtime.exitCode === 0 && (runtime.report_present === true || runtime.reportPresent === true) ? 'report_ready' : '');
      // A row without turns may still say how far it got: failure.budget.used, or the whole cap for a cap stop.
      const code = String(failure.code || budget.terminalCode || '');
      // Whether failure.budget.used is COUNT evidence is stated by its unit, never decided by
      // excluding stop codes. The failure block's unit wins, then the live stop record's; request/turn
      // are counts, ms/output_token/truncation/none are not, and an unrecognized unit is never read as
      // a count (a false count is worse than none). A unit that is PRESENT but unreadable (7, '', '  ')
      // is not "no unit": it fails closed as unknown and never falls through to the live stop record.
      // Only a record stating NO unit -- absent or explicit null -- consults the next source, and only a
      // legacy row that recorded NO unit anywhere is read from its code, and only for the two codes that
      // always meant a count -- error_max_turns keeps its max_turns limit fallback. Recorded
      // requestCount/completion counts are untouched by any of this and keep priority over the budget.
      const failureUnit = unitOf(failure.budget?.unit);
      const statedUnit = failureUnit === null ? unitOf(budget.stop?.unit) : failureUnit;
      const usedIsCount = statedUnit === null
        ? LEGACY_COUNT_CODES.has(code)
        : statedUnit !== UNREADABLE_UNIT && COUNT_UNITS.has(statedUnit);
      const posInt = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null);
      const fromBudget = usedIsCount ? (posInt(failure.budget?.used) ?? (code === 'error_max_turns' ? (posInt(failure.budget?.limit) ?? posInt(launch.executionProfile?.values?.maxTurns) ?? posInt(launch.maxTurns)) : null)) : null;
      const rowTurns = count(runtime.turns);
      const rowRequests = count(budget.requestCount) ?? (completes.length || null);
      const useBudget = rowTurns === null && rowRequests === null && fromBudget !== null;
      gen = { generation: g, turns: useBudget ? fromBudget : rowTurns, providerRequests: useBudget ? fromBudget : rowRequests,
        status, failureClass: String(failure.class || ''), terminalCode: String(failure.code || budget.terminalCode || ''),
        durationMs: Number.isFinite(created) && Number.isFinite(ended) && ended >= created ? ended - created : null,
        outputTokens: count(budget.knownOutputTokens), source: 'row' };
    } else if (completes.length) {
      gen = { generation: g, turns: null, providerRequests: completes.length, status: '', failureClass: '', terminalCode: '', durationMs: null, outputTokens: null, source: 'journal_count' };
    }
    if (!gen) { reconstructed = true; continue; }
    if (gen.source === 'row' || gen.source === 'journal_count') reconstructed = true;
    generations.push(gen);
  }
  const genT = (g) => g.providerRequests ?? g.turns;
  const T = generations.reduce((sum, g) => sum + (genT(g) || 0), 0);
  const last = generations[generations.length - 1] || null;
  // Did the LAST generation enter CTM's bounded finalization? Such a
  // generation was asked for one final report inside its existing allowance, so its report is a
  // bounded best effort that may be complete OR partial: neither completion nor right-censoring is
  // proven by its presence, and this tool has no task oracle to decide between them. It is therefore
  // EXCLUDED from the completion curve instead of being counted as task success (or as a censoring
  // stop). The evidence is the last generation's OWN finalization: a finalizing admit in its journal,
  // the generation-matched runtime snapshot's phase, or the finalization-exhausted stop code -- an
  // earlier generation's finalization never speaks for a later ordinary one.
  const isBoundedFinalization = (gen) => {
    if (!gen) return false;
    if (gen.terminalCode === 'worker_finalization_exhausted') return true;
    const generation = gen.generation;
    if (trimJournal(journalsByGeneration[generation]).some((record) => record && record.type === 'admit'
      && record.phase === 'finalizing' && inGeneration(record, generation))) return true;
    const budget = runtime.requestBudget;
    return Boolean(budget && typeof budget === 'object' && budget.phase === 'finalizing'
      && Number(budget.generation) === generation);
  };
  let event = null;
  let excluded = null;
  if (!last || !last.status) excluded = 'running';
  else if (isBoundedFinalization(last)) excluded = 'bounded_finalization';
  // Configuration failures remain excluded whether or not a report file exists.
  else if (last.terminalCode === 'worker_output_allowance_incompatible') excluded = 'other_failure';
  else if (last.status === 'report_ready' || CENSOR_CODES.has(last.terminalCode)) {
    if (T <= 0) excluded = 'no_evidence';
    else event = last.status === 'report_ready' ? 1 : 0; // the code is the authority: old rows mis-classed cap stops
  }
  else if (last.failureClass === 'quota') excluded = 'quota';
  else if (last.failureClass === 'transient') excluded = 'transient';
  else if (last.failureClass === 'terminal') excluded = /auth|40[13]/.test(last.terminalCode) ? 'auth' : 'terminal';
  else if (/^worker_repeated_(action|error)$/.test(last.terminalCode)) excluded = 'repeated_action';
  else excluded = 'other_failure';
  const durations = generations.map((g) => g.durationMs).filter(Number.isFinite);
  const tokens = generations.map((g) => g.outputTokens).filter(Number.isFinite);
  const finiteDurations = allDurations.filter(Number.isFinite);
  return {
    createdAt: String(row.created_at || ''), currentMaxTurns: currentMaxTurnsOf(launch), currentMaxProviderRequests: currentMaxProviderRequestsOf(launch),
    id: String(row.ctm_session_id), model: String(launch.model || row.model || ''), harness, unit, generations, T, event, excluded,
    evidence: reconstructed ? 'reconstructed' : 'ledger',
    wallMs: durations.length ? durations.reduce((a, b) => a + b, 0) : null,
    outputTokens: tokens.length ? tokens.reduce((a, b) => a + b, 0) : null,
    requestDurationP50Ms: percentile(allDurations, 50) ?? count(runtime.requestBudget?.requestDurationP50Ms),
    requestDurationSumMs: finiteDurations.length ? finiteDurations.reduce((a, b) => a + b, 0) : 0,
    requestDurationCount: finiteDurations.length,
    requestDurationBasis: latencyBases,
  };
}

// Product-limit estimator. Ties: events are processed before censorings at the same t.
function kaplanMeier(samples) {
  const obs = samples.filter((s) => Number.isFinite(s.T) && s.T > 0);
  const ts = [...new Set(obs.map((s) => s.T))].sort((a, b) => a - b);
  const table = [];
  let atRisk = obs.length;
  let S = 1;
  for (const t of ts) {
    const events = obs.filter((s) => s.T === t && s.event).length;
    const censored = obs.filter((s) => s.T === t && !s.event).length;
    if (events) S *= 1 - events / atRisk;
    table.push({ t, atRisk, events, censored, S });
    atRisk -= events + censored;
  }
  return {
    table,
    quantile(q) {
      const row = table.find((r) => r.S <= 1 - q + 1e-12);
      return row ? row.t : null;
    },
  };
}

// summary: { samples: [{T, event, wallMs, outputTokens, stopCode}], n_excluded }  (stopCode: last generation's terminalCode, '' if none)
// With >= MIN_LATENCY_SAMPLES measured requests, the deadline must also fit the request budget at the
// observed mean request latency: a model with no successful task (wall p90 undefined) otherwise
// keeps the 30-minute baseline and its budget can never be reached.
const REQUEST_CAP_CODES = new Set(['provider_request_budget', 'error_max_turns']);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function proposeProfile(summary, { minTasks = 5, quantile = 0.90, current } = {}) {
  const samples = summary.samples || [];
  if (samples.length < minTasks) return null;
  const km = kaplanMeier(samples);
  const q = km.quantile(quantile);
  let maxRequests;
  let reason;
  if (q !== null) { maxRequests = clamp(Math.ceil(q / 2), MIN_REQUESTS_BASE, MAX_REQUESTS_BASE); reason = 'quantile'; }
  else {
    const base = Number.isFinite(current?.max_provider_requests) ? current.max_provider_requests : MIN_REQUESTS_BASE;
    const requestBound = samples.some((s) => !s.event && REQUEST_CAP_CODES.has(s.stopCode) && s.T >= base);
    if (requestBound) { maxRequests = Math.min(2 * base, MAX_REQUESTS_BASE); reason = 'quantile_undefined_censored'; }
    else { maxRequests = base; reason = 'quantile_undefined_not_request_bound'; }
  }
  const events = samples.filter((s) => s.event);
  const wallP = percentile(events.filter((s) => Number.isFinite(s.wallMs)).map((s) => s.wallMs), 90);
  const wallTerm = wallP === null ? null : Math.ceil(wallP / 2);
  const latencyTerm = (summary.latency_samples >= MIN_LATENCY_SAMPLES && Number.isFinite(summary.mean_request_ms))
    ? Math.ceil(maxRequests * summary.mean_request_ms) : null;
  const raw = Math.max(DEADLINE_FLOOR_MS, wallTerm ?? 0, latencyTerm ?? 0);
  const deadlineReason = latencyTerm !== null && latencyTerm === raw && raw > DEADLINE_FLOOR_MS
    ? 'request_budget_latency' : (wallTerm !== null && wallTerm === raw && raw > DEADLINE_FLOOR_MS ? 'wall_p90' : 'baseline');
  const outP90 = percentile(events.filter((s) => Number.isFinite(s.outputTokens)).map((s) => s.outputTokens), 90);
  const profile = {
    // max_turns no longer drives a proxied worker; the store CHECK needs max_provider_requests >= max_turns.
    max_turns: Math.min(Number.isFinite(current?.max_turns) ? current.max_turns : BASELINE.max_turns, maxRequests),
    max_provider_requests: maxRequests,
    max_output_tokens_total: clamp(outP90 === null ? MIN_OUTPUT_TOKENS : Math.ceil(outP90 / 2), MIN_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS),
    deadline_ms: clamp(raw, DEADLINE_FLOOR_MS, DEADLINE_CAP_MS),
    no_progress_terminal_turns: BASELINE.no_progress_terminal_turns,
  };
  const evidence = {
    n: samples.length, n_censored: samples.filter((s) => !s.event).length, n_excluded: summary.n_excluded || 0,
    km: km.table, quantile: q, reason, tool_version: TOOL_VERSION, rule: RULE, unit: 'request', out_p90: outP90,
    deadline_reason: deadlineReason, mean_request_ms: summary.mean_request_ms ?? null, latency_samples: summary.latency_samples ?? 0,
    latency_basis: summary.latency_basis ?? null,
  };
  return { profile, evidence };
}

function summarizeGroup(model, harness, tasks, opts = {}) {
  const minTasks = opts.minTasks ?? 5;
  const used = tasks.filter((t) => !t.excluded);
  const excluded = tasks.filter((t) => t.excluded);
  const samples = used.map((t) => ({ T: t.T, event: t.event, wallMs: t.wallMs, outputTokens: t.outputTokens,
    stopCode: String(t.generations?.[t.generations.length - 1]?.terminalCode || '') }));
  const km = kaplanMeier(samples);
  // Latency does not depend on success, so every task in the group contributes, excluded ones included.
  const latencySamples = tasks.reduce((sum, t) => sum + (Number.isFinite(t.requestDurationCount) ? t.requestDurationCount : 0), 0);
  const meanRequestMs = latencySamples
    ? Math.round(tasks.reduce((sum, t) => sum + (Number.isFinite(t.requestDurationSumMs) ? t.requestDurationSumMs : 0), 0) / latencySamples)
    : null;
  // The basis those latency samples were measured on -- awake ACTIVE time, or the wall
  // fallback a legacy / unpaired journal keeps. Reported so a deadline sized from wall-inclusive
  // samples never reads as if it were sized from awake time. null when no task stated a basis.
  const basisRows = tasks.map((t) => t.requestDurationBasis).filter((b) => b && Number.isFinite(b.awake) && Number.isFinite(b.wall));
  const latencyBasis = basisRows.length
    ? basisRows.reduce((acc, b) => ({ awake: acc.awake + b.awake, wall: acc.wall + b.wall }), { awake: 0, wall: 0 })
    : null;
  const summary = {
    model, harness, unit: 'request',
    n_tasks: tasks.length, n_used: used.length, n_censored: used.filter((t) => !t.event).length,
    n_excluded: excluded.length, excluded: excluded.map((t) => ({ id: t.id, reason: t.excluded })),
    n_reconstructed: tasks.filter((t) => t.evidence === 'reconstructed').length,
    km: km.table, p50: km.quantile(0.5), p90: km.quantile(opts.quantile ?? 0.90),
    request_duration_ms: percentile(tasks.map((t) => t.requestDurationP50Ms), 50),
    mean_request_ms: meanRequestMs, latency_samples: latencySamples, latency_basis: latencyBasis,
    samples, source_rows: tasks.map((t) => t.id),
  };
  const newest = [...tasks].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : (a.id < b.id ? 1 : -1)))[0];
  summary.current_max_turns = newest?.currentMaxTurns ?? BASELINE.max_turns;
  summary.current_max_turns_row = newest?.currentMaxTurns ? newest.id : null;
  summary.current_max_provider_requests = newest?.currentMaxProviderRequests ?? MIN_REQUESTS_BASE;
  const proposed = proposeProfile(summary, { ...opts, current: { max_turns: summary.current_max_turns, max_provider_requests: summary.current_max_provider_requests } });
  if (proposed) {
    summary.proposal = proposed.profile;
    summary.evidence = { ...proposed.evidence, current_max_turns: summary.current_max_turns, current_max_provider_requests: summary.current_max_provider_requests, current_max_turns_row: summary.current_max_turns_row };
  }
  else summary.uncalibrated = `uncalibrated (${used.length} tasks < ${minTasks})`;
  return summary;
}

// Parse each <id>.<generation>.jsonl line by line, without the strict store reader and without
// creating anything under the data dir.
function readJournals(dataDir, id) {
  const dir = path.join(dataDir, 'worker-request-budgets');
  const out = {};
  let names;
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const name of names) {
    const m = name.startsWith(`${id}.`) && /^(\d+)\.jsonl$/.exec(name.slice(id.length + 1));
    if (!m) continue;
    let text;
    try { text = fs.readFileSync(path.join(dir, name), 'utf8'); } catch (err) {
      process.stderr.write(`journal ${name} unreadable (${err.message}); skipped\n`);
      continue;
    }
    const records = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { records.push(JSON.parse(line)); } catch { /* expected: a torn or partial journal line is skipped */ }
    }
    out[Number(m[1])] = trimJournal(records);
  }
  return out;
}

async function buildReport({ dbPath, dataDir, minTasks = 5, quantile = 0.90 }) {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  let rows;
  try { rows = db.prepare('SELECT * FROM worker_sessions ORDER BY created_at, ctm_session_id').all(); } finally { db.close(); }
  const groups = new Map();
  for (const row of rows) {
    const d = describeTask(row, readJournals(dataDir, String(row.ctm_session_id)));
    const key = `${d.model}\u0000${d.harness}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(d);
  }
  const summaries = [...groups.values()].map((list) => summarizeGroup(list[0].model, list[0].harness, list, { minTasks, quantile }));
  return { tool_version: TOOL_VERSION, rule: RULE, generated_at: new Date().toISOString(), min_tasks: minTasks, quantile, groups: summaries };
}

function parseArgs(argv) {
  const args = { identities: {}, minTasks: 5, quantile: 0.90, apply: false };
  const takeValue = (i, name) => {
    if (i + 1 >= argv.length) throw new Error(`${name} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--apply') args.apply = true;
    else if (a === '--data-dir') { args.dataDir = takeValue(i, a); i += 1; }
    else if (a === '--db') { args.db = takeValue(i, a); i += 1; }
    else if (a === '--json') { args.json = takeValue(i, a); i += 1; }
    else if (a === '--memda-url') { args.memdaUrl = takeValue(i, a); i += 1; }
    else if (a === '--min-tasks' || a === '--min-success') { args.minTasks = Number(takeValue(i, a)); i += 1; }
    else if (a === '--quantile') { args.quantile = Number(takeValue(i, a)); i += 1; }
    else if (a === '--identity') {
      const v = takeValue(i, a); i += 1;
      const eq = v.lastIndexOf('=');
      if (eq <= 0 || eq === v.length - 1) throw new Error('--identity expects <model_id>=<identity_id>');
      args.identities[v.slice(0, eq)] = v.slice(eq + 1);
    } else throw new Error(`unknown argument ${a}`);
  }
  if (!Number.isInteger(args.minTasks) || args.minTasks < 1) throw new Error('--min-tasks must be a positive integer');
  if (!(args.quantile > 0 && args.quantile < 1)) throw new Error('--quantile must be a number in (0, 1)');
  return args;
}

function refusesPrimary(url) {
  return /:3457(?![0-9])/.test(String(url));
}

function formatGroup(g) {
  const f = (v) => (v === null || v === undefined ? 'undefined' : v);
  const reasons = {};
  for (const e of g.excluded) reasons[e.reason] = (reasons[e.reason] || 0) + 1;
  const reasonText = Object.entries(reasons).map(([k, v]) => `${k} ${v}`).join(', ');
  const lines = [
    `${g.model} / ${g.harness}`,
    `  n_tasks ${g.n_tasks}, n_censored ${g.n_censored}, n_excluded ${g.n_excluded}${reasonText ? ` (${reasonText})` : ''}, reconstructed ${g.n_reconstructed}`,
    `  KM (provider requests):  t  at_risk  events  censored  S`,
    ...g.km.map((r) => `    ${r.t}  ${r.atRisk}  ${r.events}  ${r.censored}  ${r.S.toFixed(4)}`),
    `  current_max_turns ${g.current_max_turns} (${g.current_max_turns_row || 'baseline'})`,
    `  p50 ${f(g.p50)}, p90 ${f(g.p90)}, request_duration_p50_ms ${g.request_duration_ms ?? '-'}`,
  ];
  for (const e of g.excluded) lines.push(`  excluded ${e.id}: ${e.reason}`);
  lines.push(g.proposal ? `  proposal ${JSON.stringify(g.proposal)} reason ${g.evidence.reason}` : `  ${g.uncalibrated}`);
  return lines.join('\n');
}

async function applyReport(report, args, fetchImpl, out) {
  const calibrated = report.groups.filter((g) => g.proposal);
  if (!calibrated.length) { out('nothing to apply'); return 0; }
  let failed = 0;
  for (const g of calibrated) {
    const identity = args.identities[g.model];
    if (!identity) { out(`skip ${g.model}/${g.harness}: identity unknown (pass --identity ${g.model}=<identity_id>)`); continue; }
    const url = `${args.memdaUrl.replace(/\/+$/, '')}/api/models/exec-profiles/${encodeURIComponent(identity)}/${encodeURIComponent(g.harness)}`;
    const body = {
      ...g.proposal, source: 'calibrated',
      evidence: { ...g.evidence, source_rows: g.source_rows, excluded: g.excluded, generated_at: report.generated_at },
    };
    try {
      const res = await fetchImpl(url, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      out(`PUT ${g.model}/${g.harness} -> ${res.status}`);
      if (!res.ok) failed += 1;
    } catch (err) {
      out(`PUT ${g.model}/${g.harness} failed: ${err.message}`);
      failed += 1;
    }
  }
  return failed ? 1 : 0;
}

async function main(argv = process.argv.slice(2), { fetchImpl = globalThis.fetch, out = (s) => process.stdout.write(`${s}\n`) } = {}) {
  let args;
  try { args = parseArgs(argv); } catch (err) { process.stderr.write(`${err.message}\n${HELP}\n`); return 2; }
  if (args.help) { out(HELP); return 0; }
  if (args.apply) {
    if (!args.memdaUrl) { process.stderr.write('--apply requires --memda-url\n'); return 2; }
    if (refusesPrimary(args.memdaUrl)) {
      process.stderr.write('refusing --apply: rule R-double-prime calibration never writes to the primary Memda (:3457); point --memda-url at a dev instance\n');
      return 2;
    }
  }
  const dataDir = path.resolve(args.dataDir || require('../lib/data-dir').getDataDir());
  const dbPath = path.resolve(args.db || path.join(dataDir, 'core.db'));
  let report;
  try { report = await buildReport({ dbPath, dataDir, minTasks: args.minTasks, quantile: args.quantile }); } catch (err) {
    process.stderr.write(`calibration failed: ${err.message}\n`);
    return 1;
  }
  for (const g of report.groups) out(formatGroup(g));
  if (!report.groups.length) out('no worker_sessions rows');
  if (args.json) fs.writeFileSync(args.json, `${JSON.stringify(report, null, 2)}\n`);
  if (args.apply) return applyReport(report, args, fetchImpl, out);
  return 0;
}

module.exports = { main, percentile, kaplanMeier, proposeProfile, summarizeGroup, describeTask, readJournals, buildReport, refusesPrimary, TOOL_VERSION };

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (err) => { process.stderr.write(`${err.stack || err}\n`); process.exitCode = 1; });
}
