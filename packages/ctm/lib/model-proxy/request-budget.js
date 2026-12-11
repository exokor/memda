'use strict';

// Bounded, generation-scoped request accounting for delegated worker proxy tokens.

const { classifyFailure, nextStepFor } = require('../worker-failure-classify');
const { OUTPUT_CAP_SOURCES, POLICY_MAX_OUTPUT_TOKENS_PER_REQUEST } = require('./output-cap');
const { FINALIZATION_MAX_OUTPUT_TOKENS } = require('./worker-finalization');
const { createWorkerClock, platformClockSource, validTiming, clockUnavailable, CLOCK_UNAVAILABLE, TIMING_SOURCES } = require('./worker-clock');
const { priceUsage } = require('@memda/shared/model-pricing');

const BASELINE_POLICY = Object.freeze({
  revision: 'exec-profile-v1',
  maxProviderRequests: 128,
  maxOutputTokensTotal: 256000,
  maxOutputTokensPerRequest: POLICY_MAX_OUTPUT_TOKENS_PER_REQUEST,
  maxConsecutiveTruncationsNoAction: 2,
  deadlineMs: 30 * 60 * 1000,
});
const STORAGE_FAILURE = 'worker_budget_storage_error';
// The generation's absolute lifetime, independent of the active deadline. Source
// value is the existing worker session lifetime (delegate-worker.js:50 DEFAULT_TOKEN_TTL_MS =
// 24 h session + 10 min token grace); a lease renewal never extends it.
const ABSOLUTE_LIFETIME_MS = 24 * 60 * 60 * 1000;
// The oldest valid persisted ceiling -- legacy journals carry 4.
const LEGACY_LEASE_CEILING = 4;
// The default task ceiling, a source constant, not a profile field. Growth from one
// lease to the next stays progress-gated and never asks the owner below this.
const LEASE_CEILING = 8;
const TASK_LEASE_CEILING_MAX = 12; // LEASE_CEILING + owner extra_leases (1..4) never exceeds this
const DEFAULT_CARRY = Object.freeze({ priorRequests: 0, priorOutputTokens: 0, startLease: 1, leaseCeiling: LEASE_CEILING });
// The two finalization stops: `worker_finalization_exhausted` (the
// generation's ONE finalizing request is admitted or already done -- a known budget kind, since a
// fresh generation under the carried task budget is the remedy) and
// `worker_output_allowance_incompatible` (this request's own protocol minimum cannot fit the cap
// that could be admitted; terminal, and no request-count scalar -- hence unit 'none').
const STOP_KINDS = Object.freeze(['provider_request_budget', 'provider_output_budget', 'worker_deadline_exceeded', 'worker_absolute_deadline_exceeded', 'worker_clock_unavailable', 'model_output_limit_exhausted', STORAGE_FAILURE, 'route_contract_failed', 'worker_token_lost', 'worker_lead_stop', 'worker_finalization_exhausted', 'worker_output_allowance_incompatible']);
const STOP_UNITS = Object.freeze({ provider_request_budget: 'request', provider_output_budget: 'output_token', worker_deadline_exceeded: 'ms', worker_absolute_deadline_exceeded: 'ms', worker_clock_unavailable: 'none', model_output_limit_exhausted: 'truncation', worker_lead_stop: 'lead', worker_finalization_exhausted: 'none', worker_output_allowance_incompatible: 'none' });
// The finalization trigger shares. A generation enters finalizing on its next
// admission when the ACTIVE time it has left is at most this share of the effective deadline, or
// its request headroom is at most one, or its output headroom is at most the final reserve.
const FINALIZATION_TRIGGER_SHARE = 0.1;
const FINALIZATION_OUTPUT_SHARE = 0.1;
const MAX_TIMER_MS = 2 ** 31 - 1;

// Resolve the budget's clock. Precedence: an explicit `clock` (a real awake
// clock, or a deterministic test double), then an explicitly injected `now` -- the documented
// backwards-compatible deterministic clock, where BOTH readings are that one function, so every
// legacy caller keeps its exact arithmetic. Otherwise the production OS awake clock. A host
// with no usable awake clock yields a clock whose awake reading fails with
// worker_clock_unavailable: the generation stops and names it, and never quietly charges wall time.
function resolveClock({ clock, now }) {
  if (clock) {
    if (typeof clock.wallNow !== 'function' || typeof clock.awakeNow !== 'function') {
      throw new TypeError('worker request budget clock must expose wallNow() and awakeNow()');
    }
    return {
      basis: clock.basis === 'legacy_wall' ? 'legacy_wall' : 'awake',
      source: TIMING_SOURCES.includes(clock.source) ? clock.source : 'injected',
      wallNow: () => clock.wallNow(),
      awakeNow: () => clock.awakeNow(),
    };
  }
  if (typeof now === 'function') return { basis: 'legacy_wall', source: 'injected', wallNow: now, awakeNow: now };
  // The production OS clock is resolved LAZILY. A recovered generation replays its
  // journal and never reads -- or loads -- the native library, while the timing envelope still names
  // the platform's clock (or 'unavailable' on a platform that has none, whose first reading throws
  // worker_clock_unavailable rather than silently charging wall time).
  let production = null;
  const productionClock = () => (production || (production = createWorkerClock()));
  return {
    basis: 'awake',
    source: platformClockSource(),
    // The epoch reading is the runtime's own `Date.now`, which is INDEPENDENT of the native awake
    // library: a wall read must never be the thing that loads the native bridge (and a recovered
    // generation must therefore load nothing at all). Only the awake reading resolves the platform
    // clock, lazily, on its first use.
    wallNow: Date.now,
    awakeNow: () => productionClock().awakeNow(),
  };
}

/** One integer-ms sample of one reading, or an explicit worker_clock_unavailable. */
function sampleClock(read, label) {
  let value;
  try { value = read(); }
  catch (error) { throw error && error.code === CLOCK_UNAVAILABLE ? error : clockUnavailable(`${label} clock read failed`, error); }
  if (!Number.isSafeInteger(value) || value < 0) throw clockUnavailable(`${label} clock reading is not an integer millisecond count`);
  return value;
}

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/** The output tokens a generation's normal admissions must leave unspent for its
 *  ONE finalizing request: min(8192, max(1, floor(effectiveOutputBudget * 0.1))). At least 1, so the
 *  reserve is always real, and never more than the finalization policy cap. Normal admissions are
 *  capped at `totalRemaining - reservedFinalOutput`, and the finalizing admission may spend it.
 *  @param {number} effectiveOutputBudget the effective (base x lease) output-token total
 *  @returns {number} a positive safe integer */
function reservedFinalOutputFor(effectiveOutputBudget) {
  const tenth = Math.floor((Number.isSafeInteger(effectiveOutputBudget) ? effectiveOutputBudget : 0) * FINALIZATION_OUTPUT_SHARE);
  return Math.min(FINALIZATION_MAX_OUTPUT_TOKENS, Math.max(1, tenth));
}

/** @param {string} code @param {{limit?:number|null, used?:number|null}} [evidence]
 *  @returns {object} classifyFailure result with source 'proxy' (budget codes -> class 'budget') */
function terminalBudgetFailure(code, { limit, used, unit, lease, leaseCeiling, stop } = {}) {
  const text = String(code || '');
  const failure = classifyFailure({ source: 'proxy', code: text, message: text, limit, used, unit, lease, leaseCeiling,
    ...(text === 'worker_lead_stop' && stop ? { stop: { mode: stop.mode ?? null, reason: stop.reason ?? null, requested_at_ms: stop.at ?? null, requested_by: stop.requestedBy ?? null } } : {}) });
  // A non-budget proxy stop (e.g. worker_budget_storage_error) stays terminal, as before.
  // The class override carries the terminal next_step, never the budget one.
  return failure.class === 'budget' || failure.class === 'stopped'
    ? failure
    : { ...failure, class: 'terminal', next_step: nextStepFor({ code: text, klass: 'terminal', reason: failure.budget?.reason ?? null }) };
}

// limit/used for a budget stop, read from a budget snapshot (limits + counters).
function budgetEvidence(code, snapshot, { nowMs } = {}) {
  const s = snapshot || {}, l = s.limits || {};
  if (s.stop) return { limit: s.stop.limit, used: s.stop.used }; // the frozen record is the evidence
  if (code === 'provider_request_budget') return { limit: l.maxProviderRequests, used: s.requestCount };
  if (code === 'provider_output_budget') return { limit: l.maxOutputTokensTotal, used: (s.knownOutputTokens || 0) + (s.reservedOutputTokens || 0) };
  // The deadline's `used` is ACTIVE elapsed time. A snapshot carrying v4 awake
  // timing states it directly; a legacy snapshot keeps the legacy wall arithmetic.
  if (code === 'worker_deadline_exceeded') {
    const timing = s.timing;
    if (timing && timing.basis === 'awake' && Number.isSafeInteger(timing.activeElapsedMs)) return { limit: l.deadlineMs, used: timing.activeElapsedMs };
    return { limit: l.deadlineMs, used: Number.isFinite(nowMs) && Number.isFinite(s.deadlineAt) && Number.isFinite(l.deadlineMs) ? nowMs - (s.deadlineAt - l.deadlineMs) : null };
  }
  if (code === 'worker_absolute_deadline_exceeded') {
    const timing = s.timing;
    if (timing && Number.isSafeInteger(timing.wallElapsedMs)) return { limit: ABSOLUTE_LIFETIME_MS, used: timing.wallElapsedMs };
    return { limit: ABSOLUTE_LIFETIME_MS, used: null };
  }
  if (code === 'model_output_limit_exhausted') return { limit: l.maxConsecutiveTruncationsNoAction, used: s.consecutiveTruncationsNoAction };
  return {};
}

function sameLimits(left, right) {
  // The base limits only — the carry fields ride on the journaled limits
  // but are compared separately (a v1 admit has none and implies the default carry).
  return ['revision', 'maxProviderRequests', 'maxOutputTokensTotal', 'maxOutputTokensPerRequest', 'maxConsecutiveTruncationsNoAction', 'deadlineMs']
    .every((key) => left && right && left[key] === right[key]);
}

// ── The task-scoped carry-in ─────────────────────────────
// A generation mints its budget with the task's prior counts and lease state,
// so request/output admission and lease renewal compare TASK totals, never the
// generation's own counters alone. Missing fields take their defaults; anything
// else is a caller bug and fails closed with a TypeError.

/** @param {object} [carry] @returns {Readonly<{priorRequests:number, priorOutputTokens:number, startLease:number, leaseCeiling:number}>} */
function normalizeCarry(carry) {
  if (carry === undefined || carry === null) return DEFAULT_CARRY;
  if (typeof carry !== 'object' || Array.isArray(carry)) throw new TypeError('worker request budget carry is invalid');
  const source = { ...DEFAULT_CARRY, ...carry };
  const allowed = ['priorRequests', 'priorOutputTokens', 'startLease', 'leaseCeiling'];
  for (const key of Object.keys(carry)) if (!allowed.includes(key)) throw new TypeError('worker request budget carry is invalid');
  if (!Number.isSafeInteger(source.priorRequests) || source.priorRequests < 0
    || !Number.isSafeInteger(source.priorOutputTokens) || source.priorOutputTokens < 0
    || !Number.isSafeInteger(source.leaseCeiling) || source.leaseCeiling < LEGACY_LEASE_CEILING || source.leaseCeiling > TASK_LEASE_CEILING_MAX
    || !Number.isSafeInteger(source.startLease) || source.startLease < 1 || source.startLease > source.leaseCeiling) {
    throw new TypeError('worker request budget carry is invalid');
  }
  return Object.freeze({ ...source });
}

/** The carry fields of a journaled admit's limits: recovering a budget
 *  from its journal reconstructs the carry so the recovered snapshot matches the
 *  live one. A v1 admit (no carry fields) yields the default carry. */
function carryFromLimits(limits) {
  if (!limits || typeof limits !== 'object') return DEFAULT_CARRY;
  return normalizeCarry({
    priorRequests: limits.priorRequests !== undefined ? limits.priorRequests : DEFAULT_CARRY.priorRequests,
    priorOutputTokens: limits.priorOutputTokens !== undefined ? limits.priorOutputTokens : DEFAULT_CARRY.priorOutputTokens,
    startLease: limits.startLease !== undefined ? limits.startLease : DEFAULT_CARRY.startLease,
    leaseCeiling: limits.leaseCeiling !== undefined ? limits.leaseCeiling : DEFAULT_CARRY.leaseCeiling,
  });
}

function isAcceptedAnswer(stop, streamIntegrity, textBytes) {
  return stop === 'end_turn' && streamIntegrity === 'complete' && textBytes > 0;
}

/** The display-only totals — spend and gross context — folded exactly
 *  where a completion is recorded (the live path and the journal replay). Extracted from
 *  createRequestBudget so neither grows past its function-size ceiling. `apply(record)` takes the same
 *  journaled/replayed completion object the two call sites already had; the two snapshot getters feed
 *  the snapshot verbatim. Nothing here is ever read by admission, lease renewal or any stop (source
 *  pins spend-never-enforced, context-never-enforced). */
function createDisplayTotals() {
  let spendUsd = 0;
  let pricedRequests = 0;
  let unpricedRequests = 0;
  let lastPricingBasis = 'unpriced';
  let contextTokensTotal = 0; // Σ (input + cache_read + cache_write) over completed requests
  let contextTokensLast = null; // that sum for the latest completed request (null until one lands)
  let contextTokensPeak = 0; // max over completed requests
  let compactionsObserved = 0; // +1 when a sum < 0.5 x the previous last AND the previous >= 50,000

  // Fold one journaled/replayed completion's pricing into the sums.
  // Priced-ness is "costUsd is a finite number" — a priced $0 (local_free) is a
  // real price; null means usage-unknown or unpriced. No magnitude comparison
  // anywhere (source pin spend-never-enforced).
  function applySpend({ costUsd, pricingBasis } = {}) {
    if (typeof costUsd === 'number' && Number.isFinite(costUsd)) {
      spendUsd += costUsd;
      pricedRequests += 1;
      if (pricingBasis) lastPricingBasis = pricingBasis;
    } else {
      unpricedRequests += 1;
    }
  }

  // Fold one completion's GROSS context tokens — the sum the request itself
  // carried, input + cache_read + cache_write — into the display-only counters beside spendUsd.
  // A completion with no usable usage is skipped and leaves every counter untouched: output_tokens
  // absent is exactly priceCompletion's `usage_unknown`, and a record that carries no token counts
  // at all is a legacy journal, never a real zero.
  function applyContext(record) {
    if (!record || !Number.isSafeInteger(record.outputTokens)) return;
    const tokenCount = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
    const parts = [tokenCount(record.inputTokens), tokenCount(record.cacheReadTokens), tokenCount(record.cacheWriteTokens)];
    if (parts.every((value) => value === null)) return;
    const sum = parts.reduce((total, value) => total + (value ?? 0), 0);
    // A compaction is a context that shrank by more than half, from a genuinely large one. The
    // observation is display-only: nothing is stopped, journaled or enforced from it.
    if (contextTokensLast !== null && contextTokensLast >= 50000 && sum < 0.5 * contextTokensLast) compactionsObserved += 1;
    contextTokensTotal += sum;
    if (sum > contextTokensPeak) contextTokensPeak = sum;
    contextTokensLast = sum;
  }

  return {
    apply: (record) => { applySpend(record); applyContext(record); },
    pricingBasis: () => lastPricingBasis,
    spendSnapshot: () => ({ usd: pricedRequests > 0 ? Math.round(spendUsd * 1e6) / 1e6 : null, pricedRequests, unpricedRequests }),
    contextSnapshot: () => ({ totalTokens: contextTokensTotal, lastTokens: contextTokensLast, peakTokens: contextTokensPeak, compactions: compactionsObserved }),
  };
}

/** The display-only context counters for one worker row — the whole
 *  precedence decision, so no call site has to re-implement it. Only a finite value **> 0** wins:
 *  the observer OBJECT existing is not a value (a Claude worker's turn counter always exists but
 *  reports null for these two fields — the bug where `observer? …` short-circuited the
 *  fallback), and a persisted 0 is "unknown", not a measurement. Order: observer > 0, then the
 *  persisted runtime > 0, then the proxy budget snapshot's `context` (see createDisplayTotals).
 *  `totalTokens`/`compactionsObserved` are proxy-only: the observer keeps no running total. Never
 *  consulted by admission, lease renewal or any stop (source pin context-never-enforced). */
function workerContextCounters(observer, requestBudget, persisted) {
  const context = requestBudget && typeof requestBudget === 'object' && requestBudget.context && typeof requestBudget.context === 'object' ? requestBudget.context : {};
  const finite = (value) => (Number.isFinite(value) ? value : null);
  const positive = (value) => (Number.isFinite(value) && value > 0 ? value : null);
  const observedLast = observer ? positive(observer.contextTokens) : null;
  const observedPeak = observer ? positive(observer.peakContextTokens) : null;
  const persistedLast = persisted ? positive(persisted.contextTokens) : null;
  const persistedPeak = persisted ? positive(persisted.peakContextTokens) : null;
  return {
    contextTokens: observedLast ?? persistedLast ?? finite(context.lastTokens),
    peakContextTokens: observedPeak ?? persistedPeak ?? finite(context.peakTokens),
    contextTokensTotal: finite(context.totalTokens),
    compactionsObserved: finite(context.compactions),
  };
}

function createRequestBudget({ identity, policy = BASELINE_POLICY, rates = null, now, clock: clockOption = null, store = null, records = [], storageError = false, resumeLostToken = false, setTimer = setTimeout, clearTimer = clearTimeout, carry: carryOption } = {}) {
  if (!identity || typeof identity.ctmSessionId !== 'string' || !identity.ctmSessionId
      || !Number.isSafeInteger(identity.generation) || identity.generation < 1
      || typeof identity.modelId !== 'string' || !identity.modelId
      || typeof identity.routeId !== 'string' || !identity.routeId) {
    throw new TypeError('worker request budget identity is incomplete');
  }
  const carry = normalizeCarry(carryOption); // the task's prior counts and lease state
  const revision = typeof policy.revision === 'string' && /^[a-zA-Z0-9._:-]{1,64}$/.test(policy.revision)
    ? policy.revision : BASELINE_POLICY.revision;
  const limits = Object.freeze({
    revision,
    maxProviderRequests: positiveInteger(policy.maxProviderRequests, BASELINE_POLICY.maxProviderRequests),
    maxOutputTokensTotal: positiveInteger(policy.maxOutputTokensTotal, BASELINE_POLICY.maxOutputTokensTotal),
    maxOutputTokensPerRequest: positiveInteger(policy.maxOutputTokensPerRequest, BASELINE_POLICY.maxOutputTokensPerRequest),
    maxConsecutiveTruncationsNoAction: positiveInteger(policy.maxConsecutiveTruncationsNoAction, BASELINE_POLICY.maxConsecutiveTruncationsNoAction),
    deadlineMs: positiveInteger(policy.deadlineMs, BASELINE_POLICY.deadlineMs),
  });
  const clock = resolveClock({ clock: clockOption, now });
  // Live reads sample current timing; recovered and terminal snapshots
  // preserve recorded observations. `awakeStartedAt`
  // is the mint's raw OS sample and is never persisted (no raw monotonic epoch on disk).
  const timing = { basis: clock.basis, source: clock.source, startedAt: 0, activeElapsedMs: 0, wallElapsedMs: 0, absoluteExpiresAt: 0 };
  let awakeStartedAt = null;
  let lastAwakeSample = null; // the last VALID awake reading: a regression is measured against this, not only the mint sample
  let timingMeasured = false; // true once a real measurement exists, so a stop's evidence is never a fabricated default
  let replayed = false; // a recovered generation's snapshot shows the journal's measurement and never re-reads the clock
  let clockFailure = null;
  const readWall = () => sampleClock(clock.wallNow, 'wall');
  const wallNow = () => { try { return readWall(); } catch { return Date.now(); /* a broken wall reading still needs a journal timestamp */ } };
  // The generation's epoch origin. A FRESH generation takes it from ONE wall sample at
  // construction; a RECOVERED one derives it from its own journal and never reads -- or loads -- a
  // clock (the replay branch below), reporting ABSENT timing when the journal states no origin at all.
  let startedAt = null;
  let lastJournalAt = null; // the newest journal `at` of a recovered generation: the stamp a read-only replay reuses
  let lease = carry.startLease; // The task's lease carries into this generation
  let deadlineAt = null;
  let stop = null;
  let unknownUsageRequests = 0;
  let timer = null;
  let timerSeq = 0;
  let disposed = false;
  // Effective limits = base x lease for requests, output tokens and deadline; the per-request cap and truncation cap are not scaled.
  const effective = () => ({
    ...limits,
    maxProviderRequests: limits.maxProviderRequests * lease,
    maxOutputTokensTotal: limits.maxOutputTokensTotal * lease,
    deadlineMs: limits.deadlineMs * lease,
  });
  const requests = new Map();
  let nextRequestId = 1;
  let requestCount = 0;
  let knownOutputTokens = 0;
  let reservedOutputTokens = 0;
  // Working -> finalizing -> terminal. The phase IS the finalization
  // state: 'working' while no finalizing request has been admitted, 'finalizing' from the moment
  // the one durable finalizing admit is committed (and restored on replay from its record).
  let finalizationRequestId = null;
  let consecutiveTruncationsNoAction = 0;
  let completedToolCalls = 0;
  let visibleTextBytes = 0;
  let lastRequest = null;
  let lastThrottle = null; // The most recent 429 completion and the provider's Retry-After (ms) when it sent one
  let incompleteStreams = 0; // display-only stall count -- never read by any stop logic
  let incompleteStreamMs = 0;
  const recordIncomplete = (integrity, ms) => { if (integrity === 'incomplete' || integrity === 'aborted') { incompleteStreams += 1; if (Number.isSafeInteger(ms) && ms >= 0) incompleteStreamMs += ms; } };
  const completedDurationsMs = [];
  const recordDuration = (ms) => { if (Number.isSafeInteger(ms) && ms >= 0 && completedDurationsMs.length < limits.maxProviderRequests * carry.leaseCeiling) completedDurationsMs.push(ms); };
  let streamIntegrity = 'unknown';
  let operationQueue = Promise.resolve();
  // Display-only totals (spend + gross context). Folded at the two
  // completion sites below; never read by admission, lease renewal or any stop (source pins).
  const totals = createDisplayTotals();

  // Price one completion for display. Returns
  // { inputTokens, cacheReadTokens, cacheWriteTokens, costUsd, pricingBasis }.
  // Never 0 for unknown: costUsd is null unless a price was actually applied.
  function priceCompletion(usage) {
    const tokenCount = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
    const inputTokens = tokenCount(usage?.input_tokens);
    const cacheReadTokens = tokenCount(usage?.cache_read_input_tokens);
    const cacheWriteTokens = tokenCount(usage?.cache_creation_input_tokens);
    const outputTokens = tokenCount(usage?.output_tokens);
    if (outputTokens === null) return { inputTokens, cacheReadTokens, cacheWriteTokens, costUsd: null, pricingBasis: 'usage_unknown' };
    if (!rates) return { inputTokens, cacheReadTokens, cacheWriteTokens, costUsd: null, pricingBasis: 'unpriced' };
    const priced = priceUsage({
      input_tokens: inputTokens ?? 0,
      cache_read_input_tokens: cacheReadTokens ?? 0,
      cache_creation_input_tokens: cacheWriteTokens ?? 0,
      output_tokens: outputTokens,
    }, rates);
    return {
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      costUsd: priced.costUsd,
      pricingBasis: rates.source === 'list_price_fallback' ? 'list_price_fallback' : 'model_registry',
    };
  }

  function serialize(operation) {
    const result = operationQueue.then(operation, operation);
    operationQueue = result.then(() => undefined, () => { memoryStop(STORAGE_FAILURE); });
    return result;
  }

  // One append queue per generation: two records written while one operation resolves (the stop a
  // clock fault opened and the completion that releases a reservation, say) are ordered rather than
  // interleaved inside a single write.
  let appendQueue = Promise.resolve();
  function appendRecord(record) {
    const next = appendQueue.then(() => store.append(record));
    appendQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  /** The journal `at` stamp for a record: the last MEASURED wall instant. A recovered generation
   *  never reads a clock here -- it reuses the newest `at` its own journal already states. */
  function stamp() {
    if (Number.isSafeInteger(startedAt)) return startedAt + (Number.isSafeInteger(timing.wallElapsedMs) ? timing.wallElapsedMs : 0);
    return Number.isSafeInteger(lastJournalAt) ? lastJournalAt : 0;
  }

  function buildStop(kind, extra) {
    const at = stamp();
    const eff = effective();
    let limit = null, used = null;
    // `used` is the TASK total (prior + this generation), so the stop
    // record states what the whole task consumed, not just this run.
    if (kind === 'provider_request_budget') { limit = eff.maxProviderRequests; used = carry.priorRequests + requestCount; }
    else if (kind === 'provider_output_budget') { limit = eff.maxOutputTokensTotal; used = carry.priorOutputTokens + knownOutputTokens + reservedOutputTokens; }
    // The active deadline's `used` is ACTIVE elapsed time -- wall time spent
    // asleep is not work. Absolute expiry is a separate, wall-based limit that never renews.
    else if (kind === 'worker_deadline_exceeded') { limit = eff.deadlineMs; used = timing.activeElapsedMs; }
    else if (kind === 'worker_absolute_deadline_exceeded') { limit = ABSOLUTE_LIFETIME_MS; used = timing.wallElapsedMs; }
    else if (kind === 'model_output_limit_exhausted') { limit = eff.maxConsecutiveTruncationsNoAction; used = consecutiveTruncationsNoAction; }
    // v4 -- a stop always carries the timing envelope, so its version says so. The
    // envelope states the LAST VALID measurement (a clock fault stops the generation with the
    // evidence it actually has); `source: 'unavailable'` marks a generation that never obtained a
    // measurement, so nothing is ever presented as a reading that did not happen.
    const evidence = timingMeasured ? { ...timing } : { ...timing, source: 'unavailable' };
    const record = { v: 4, type: 'stop', generation: identity.generation, kind, unit: STOP_UNITS[kind] || 'none', limit, used,
      lease, leaseCeiling: carry.leaseCeiling, unknownUsageRequests, at,
      // A stop written with no usable measurement records NO timing envelope rather than a fabricated
      // one (a recovered generation whose journal never stated an origin, say).
      ...(validTiming(evidence) ? { timing: evidence } : {}) };
    // Lead stop: who/why/how, optional strings bounded to 512 chars.
    for (const key of ['mode', 'reason', 'requestedBy']) {
      if (extra && typeof extra[key] === 'string' && extra[key]) record[key] = extra[key].slice(0, 512);
    }
    return record;
  }

  function disarmTimer() {
    timerSeq += 1;
    if (timer !== null && timer !== undefined) clearTimer(timer);
    timer = null;
  }

  // One observation of the OS awake clock, relative to the mint sample.
  // A nonfinite, non-integer or regressing reading is an explicit stop -- never a reset of the
  // allowance and never a negative elapsed. A regression is measured against the LAST VALID reading
  // as well as the mint sample: a clock that jumps backwards mid-generation is faulty even while it
  // is still above its mint value. `wallElapsedMs` is measured independently: it is the epoch delta,
  // so it DOES include host sleep, which is exactly what absolute expiry needs.
  function observeTiming() {
    const awake = sampleClock(clock.awakeNow, 'awake');
    if (awakeStartedAt === null) throw clockUnavailable('the generation has no mint awake sample');
    if (awake < awakeStartedAt) throw clockUnavailable('awake clock regressed below the mint sample');
    if (lastAwakeSample !== null && awake < lastAwakeSample) throw clockUnavailable('awake clock regressed below its last valid reading');
    const wall = readWall();
    lastAwakeSample = awake;
    timing.activeElapsedMs = awake - awakeStartedAt;
    timing.wallElapsedMs = Math.max(0, wall - timing.startedAt);
    timingMeasured = true;
    return timing;
  }

  // The generation's one clock-failure stop. It is durable like every other stop: it goes through
  // the same serialized decision, so the record is written before the refusal resolves and every
  // later read sees it. Its evidence is the last VALID measurement (or an explicitly 'unavailable'
  // source when the clock was never readable at all) -- never a fabricated success, never a
  // wall-clock stand-in. Only a genuine storage failure, where no record can be written at all,
  // stays in memory.
  function failClock(error) {
    if (!clockFailure) {
      clockFailure = error || clockUnavailable('the OS awake clock is unusable');
      console.warn(`[request-budget] worker clock unavailable (${String(clockFailure.code || 'worker_clock_unavailable').slice(0, 48)})`); // one line per generation
    }
    return decideStop(CLOCK_UNAVAILABLE);
  }

  // Fresh observation, or null once the clock stop has already been taken.
  function observe() {
    if (awakeStartedAt === null || stop) return null;
    try { return observeTiming(); }
    catch (error) { failClock(error); return null; }
  }

  // A status read of a LIVE generation samples the CURRENT awake elapsed, so a
  // progress guard renewing at 75 % sees time spent inside an in-flight provider request. It is a
  // pure read: no stop is decided and nothing is journaled. Only a LIVE generation is sampled -- a
  // TERMINAL generation keeps its frozen stop evidence and a RECOVERED (replayed) generation keeps
  // the journal's measurement, never advanced by the current clock (an absence of timing stays
  // absent). A faulty reading is left to the next admit/timer, which names it durably.
  function sampleLiveTiming() {
    if (stop || replayed || awakeStartedAt === null) return timing;
    try { observeTiming(); } catch { /* expected: a read-only sample cannot decide a stop -- every mutation path (admit, renew, timer, stop) enforces clock health durably */ }
    return timing;
  }

  // The one decision helper shared by the timer and the lazy admission path: the active deadline
  // first, then the absolute one. Returns the stop kind, or null while both allowances remain.
  function breachKind(t) {
    if (t.activeElapsedMs >= effective().deadlineMs) return 'worker_deadline_exceeded';
    if (t.wallElapsedMs >= ABSOLUTE_LIFETIME_MS) return 'worker_absolute_deadline_exceeded';
    return null;
  }

  function nextTimerMs(t) {
    return Math.max(0, Math.min(effective().deadlineMs - t.activeElapsedMs, ABSOLUTE_LIFETIME_MS - t.wallElapsedMs));
  }

  // In-memory stop with no append: storage-error and lost-token states, where the journal is broken or unknown.
  function memoryStop(kind, extra) {
    if (stop) return;
    stop = buildStop(kind, extra);
    disarmTimer();
  }

  // The first stop of the generation, from any source. Returns a Promise when a store must journal
  // it. One decision per generation: a second caller (a clock fault racing a limit, say) joins the
  // decision already in flight instead of appending a second stop record, and the FIRST kind wins.
  let stopDecision = null;
  function decideStop(kind, extra) {
    if (stop) return undefined;
    if (stopDecision) return stopDecision;
    if (!store || kind === STORAGE_FAILURE) { memoryStop(kind, extra); return undefined; }
    const record = buildStop(kind, extra);
    stopDecision = appendRecord(record).then(() => { if (!stop) { stop = record; disarmTimer(); } }, () => memoryStop(STORAGE_FAILURE));
    return stopDecision;
  }

  // One observation + schedule. `capture` is used exactly once, by the FIRST arm: that
  // arm runs synchronously at construction (a caller's injected timer must see its handle immediately),
  // and a fault it observes is CAPTURED instead of being decided here, so the durable stop is opened
  // inside `ready`'s serialized initialization -- `ready` can therefore never settle before that stop is
  // written. Every later (re-arm) call decides the fault and RETURNS the pending stop decision, so its
  // caller joins it instead of resolving as if the timer had been armed.
  function armTimer({ capture = false } = {}) {
    disarmTimer();
    if (disposed || stop || (capture && initialClockFault)) return undefined;
    if (awakeStartedAt === null) return stopDecision || undefined; // no mint sample: nothing to schedule
    let t = null;
    try { t = observeTiming(); }
    catch (error) {
      if (capture) { if (!initialClockFault) initialClockFault = error; return undefined; }
      return failClock(error);
    }
    const seq = timerSeq;
    timer = setTimer(() => onDeadline(seq), Math.min(MAX_TIMER_MS, nextTimerMs(t)));
    if (timer && typeof timer.unref === 'function') timer.unref();
    return undefined;
  }

  // A timer callback is a hint to re-evaluate the clocks, never expiry evidence by itself: after
  // a host sleep it fires with active allowance left, so it REARMS rather than stopping blindly.
  // The whole decision happens INSIDE the serialized operation: a lease renewal queued ahead of
  // this stale callback has already scaled the allowance and re-armed the timer, so the callback
  // finds its seq stale, observes the NEW limits, and decides nothing.
  function onDeadline(seq) {
    if (seq !== timerSeq || stop || disposed) return undefined;
    timer = null;
    const decide = () => {
      if (seq !== timerSeq || stop || disposed) return undefined;
      const t = observe();
      // A faulty reading has already opened the generation's ONE durable stop. This
      // queued operation JOINS that decision and resolves with it -- it is never resolved early, so
      // no later mutation can be serialized behind a stop that has not been written yet.
      if (!t) return stop ? undefined : stopDecision;
      if (stop) return undefined;
      const kind = breachKind(t);
      if (!kind) return armTimer(); // a fault while re-arming opens the same durable stop: join it
      return decideStop(kind);
    };
    return store ? serialize(decide) : decide();
  }

  let initialClockFault = null; // the mint clock fault: a durable stop, run as the FIRST serialized mutation below
  if (storageError) memoryStop(STORAGE_FAILURE);
  if (records.length) {
    let journalStop = null;
    let derivedKind = '';
    try {
      for (const record of records) {
        if (Number.isSafeInteger(record.at) && (lastJournalAt === null || record.at > lastJournalAt)) lastJournalAt = record.at;
        if (record.type === 'terminal') continue; // generation-end fact; carries no budget state
        if (record.type === 'stop') { if (!journalStop) journalStop = record; continue; }
        if (record.type === 'lease') {
          // A live renewal is refused the moment the generation enters finalizing
          // (renewLease returns worker_finalization_exhausted without appending), so a journal that
          // renews a lease AFTER its finalizing admit states a history that cannot have happened.
          // It fails closed here exactly as the store reader refuses it, instead of silently
          // restoring an allowance the finalization policy says was never granted.
          if (finalizationRequestId !== null) throw new Error('worker budget journal renews the lease after finalization');
          if (record.lease !== lease + 1 || record.lease > carry.leaseCeiling) throw new Error('worker budget lease out of order');
          lease = record.lease;
          continue;
        }
        if (record.type === 'admit') {
          // The journaled limits carry the carry-in; a v1 admit has no carry
          // fields, so its implied carry is the DEFAULT one — it matches only a
          // budget minted with the default carry (the "policy changed" guard).
          const implied = carryFromLimits(record.limits);
          if (!sameLimits(record.limits, limits)
            || implied.priorRequests !== carry.priorRequests || implied.priorOutputTokens !== carry.priorOutputTokens
            || implied.startLease !== carry.startLease || implied.leaseCeiling !== carry.leaseCeiling) throw new Error('worker budget policy changed');
          // The phase replays from the record and restores finalizationRequestId. Only
          // working|finalizing is meaningful, and 'absent' is a legacy record (working). A journal
          // that admits finalization twice, or continues admitting work after it, is inconsistent and
          // fails closed (the catch below stops the recovered generation with a storage error) rather
          // than handing out a second final attempt.
          // The OPTIONAL PHASE ITSELF is validated here too, not only by the store reader: a caller
          // that hands this replay path its own `records` array (the direct/replay construction used
          // by recovery and by the calibration reader) must not be able to smuggle in a phase this
          // build does not know -- an unknown value is a malformed journal, never a third state.
          if (record.phase !== undefined && record.phase !== 'working' && record.phase !== 'finalizing') {
            throw new Error('worker budget journal admit phase is invalid');
          }
          if (record.phase === 'finalizing') {
            if (finalizationRequestId !== null) throw new Error('worker budget journal admits finalization twice');
            finalizationRequestId = record.requestId;
          } else if (finalizationRequestId !== null) throw new Error('worker budget journal admits work after finalization');
          // The journaled deadline is startedAt + base x lease-at-admit; recover the earliest startedAt and recompute below.
          if (Number.isSafeInteger(record.deadlineAt)) {
            const origin = record.deadlineAt - limits.deadlineMs * lease;
            if (Number.isSafeInteger(origin)) startedAt = startedAt === null ? origin : Math.min(startedAt, origin);
          }
          requests.set(record.requestId, { endpoint: 'generation', generation: identity.generation, maxOutput: record.reservation, completed: false });
          requestCount += 1;
          reservedOutputTokens += record.reservation;
          const suffix = Number(record.requestId.split('-').at(-1));
          if (Number.isSafeInteger(suffix)) nextRequestId = Math.max(nextRequestId, suffix + 1);
        } else {
          const entry = requests.get(record.requestId);
          if (!entry) throw new Error('orphan completion');
          entry.completed = true;
          reservedOutputTokens -= entry.maxOutput; // Every reservation is released, known usage or not
          if (record.outputTokens !== null) {
            knownOutputTokens += record.outputTokens;
            if (record.outputTokens > entry.maxOutput && !derivedKind) derivedKind = 'route_contract_failed';
          } else unknownUsageRequests += 1;
          const completedActions = record.streamIntegrity === 'complete' && record.completedToolCalls > 0;
          const acceptedAnswer = isAcceptedAnswer(record.stop, record.streamIntegrity, record.visibleTextBytes);
          if (completedActions || acceptedAnswer) consecutiveTruncationsNoAction = 0;
          else if (record.stop === 'max_tokens') {
            consecutiveTruncationsNoAction += 1;
            if (consecutiveTruncationsNoAction >= limits.maxConsecutiveTruncationsNoAction && !derivedKind) derivedKind = 'model_output_limit_exhausted';
          }
          if (completedActions) completedToolCalls += record.completedToolCalls;
          visibleTextBytes += record.visibleTextBytes;
          recordDuration(record.durationMs);
          recordIncomplete(record.streamIntegrity, record.durationMs);
          streamIntegrity = record.streamIntegrity;
          lastRequest = { requestId: record.requestId, status: record.status, stop: record.stop,
            completedToolCalls: record.completedToolCalls, visibleTextBytes: record.visibleTextBytes,
            streamIntegrity: record.streamIntegrity, durationMs: record.durationMs,
            usageKnown: record.outputTokens !== null, outputTokens: record.outputTokens,
            retryAfterMs: record.retryAfterMs ?? null };
          if (record.status === 429) lastThrottle = { at: record.at, retryAfterMs: record.retryAfterMs ?? null };
          totals.apply(record); // Rebuild the spend + context sums on restore
        }
      }
      // A journal that states no admit (a v1-v3 stop-only record) still carries its own origin in an
      // ms-unit stop: `used` is the elapsed it measured, `at` the instant it was taken.
      if (startedAt === null) {
        const msStop = records.find((record) => record.type === 'stop' && record.unit === 'ms'
          && Number.isSafeInteger(record.at) && Number.isSafeInteger(record.used));
        if (msStop) startedAt = msStop.at - msStop.used;
      }
      // A v4 record carries the exact measured timing; replay shows THAT
      // measurement and never advances it with the current clock (`replayed` freezes the snapshot
      // so a status read cannot load the native clock either). A v1-v3 journal has no awake
      // evidence at all, so it keeps a legacy_wall basis and the wall offset its own records
      // measured -- old wall time is never relabelled as awake time. When a journal states no origin
      // at all, the timing is ABSENT rather than a fabricated "now" (or a zero elapsed).
      const replayedTiming = records.filter((record) => validTiming(record.timing)).at(-1);
      if (replayedTiming) {
        startedAt = replayedTiming.timing.startedAt;
        Object.assign(timing, replayedTiming.timing);
      } else {
        const originKnown = Number.isSafeInteger(startedAt);
        timing.basis = 'legacy_wall';
        timing.source = 'legacy_journal';
        timing.startedAt = startedAt;
        timing.activeElapsedMs = originKnown && Number.isSafeInteger(lastJournalAt) ? Math.max(0, lastJournalAt - startedAt) : null;
        timing.wallElapsedMs = timing.activeElapsedMs;
        timing.absoluteExpiresAt = originKnown ? startedAt + ABSOLUTE_LIFETIME_MS : null;
      }
      timingMeasured = true;
      replayed = true;
      if (journalStop && !stop) stop = { ...journalStop }; // the durable record is authoritative over anything re-derived
      else if (resumeLostToken) memoryStop('worker_token_lost');
      else if (derivedKind) memoryStop(derivedKind);
    } catch {
      memoryStop(STORAGE_FAILURE); // HANDLE: an unreadable or inconsistent journal fails closed
    }
  } else {
    // The mint samples: the ONE wall reading and the ONE awake reading a FRESH generation's elapsed is
    // measured from. Neither is silently replaced: a wall clock that cannot be read does NOT become
    // Date.now and then pass for a healthy clock (Date.now supplies the diagnostic epoch stamp only, so
    // the durable stop still states when it was taken), and a host with no usable awake clock stops by
    // name instead of charging wall time. Either fault is opened inside `ready`'s initialization below.
    // A recovered generation takes neither read (above), so a status replay loads no native clock.
    let wallFault = null;
    let wallSample = null;
    try { wallSample = readWall(); } catch (error) { wallFault = error; }
    startedAt = wallFault ? Date.now() : wallSample; // diagnostic epoch stamp, never a stand-in clock
    timing.startedAt = startedAt;
    timing.absoluteExpiresAt = startedAt + ABSOLUTE_LIFETIME_MS;
    if (wallFault) initialClockFault = wallFault;
    if (!stop) {
      try { awakeStartedAt = sampleClock(clock.awakeNow, 'awake'); }
      catch (error) { if (!initialClockFault) initialClockFault = error; }
    }
  }
  deadlineAt = Number.isSafeInteger(startedAt) ? startedAt + limits.deadlineMs * lease : null;
  // The FIRST timer arm runs synchronously here -- a caller's injected timer sees its handle immediately
  // -- but a fault it observes is captured rather than escaping the queue, so the stop that fault opens
  // is part of the initialization below.
  armTimer({ capture: true });
  // The generation's FIRST durable mutation (a mint clock fault that already opened its
  // stop) runs as operation #1 of the SAME serialized sequence every later admit/complete/renew/stop
  // joins. `ready` is how a caller awaits it -- a registration cannot race its own initialization, and
  // a store-less budget is ready immediately ('ready' is a resolved promise; its stop is already set).
  const ready = store
    ? serialize(() => (initialClockFault ? failClock(initialClockFault) : undefined)).then(() => undefined, () => undefined)
    : (initialClockFault ? (failClock(initialClockFault), Promise.resolve()) : Promise.resolve());

  function matches(candidate) {
    return candidate && candidate.ctmSessionId === identity.ctmSessionId
      && candidate.generation === identity.generation && candidate.modelId === identity.modelId
      && candidate.routeId === identity.routeId && candidate.policyRevision === identity.policyRevision
      && candidate.harness === identity.harness;
  }

  // A refusal at a configured limit ends the generation, as the deadline does: record the code so the status path stops and names it.
  // With a store the stop record is durable before the refusal resolves.
  function refuse(code) {
    const pending = decideStop(code);
    const result = () => ({ accepted: false, code: stop ? stop.kind : code });
    return pending ? pending.then(result) : result();
  }

  function admitNow(request = {}) {
    if (!matches(request)) return { accepted: false, code: 'worker_token_binding_mismatch' };
    if (request.endpoint === 'count_tokens') {
      // count_tokens stays EXEMPT: no phase, no reservation, no request count, no finalization.
      const requestId = `count-${nextRequestId++}`;
      requests.set(requestId, { endpoint: 'count_tokens', generation: identity.generation, maxOutput: 0, completed: false });
      return { accepted: true, requestId, maxOutputTokens: 0, exempt: true };
    }
    if (request.endpoint !== 'generation') return { accepted: false, code: 'worker_request_endpoint_denied' };
    if (stop) return { accepted: false, code: stop.kind };
    // A stop decision already in flight is authoritative -- no admission may commit behind a stop
    // that is not written yet. The refusal resolves with that decision (never beside it).
    if (stopDecision) return stopDecision.then(() => ({ accepted: false, code: stop ? stop.kind : CLOCK_UNAVAILABLE }));
    // A replayed generation is historical/read-only (there is no cross-boot active
    // resumption). The refusal names the IDENTITY truth; it is never a clock fault, because no clock
    // was read, and it grants no fresh time and appends nothing.
    if (replayed) return { accepted: false, code: 'worker_token_lost' };
    // The lazy backstop is the same observation + decision helper the timer uses,
    // in the same order (active deadline, then absolute), so the two can never disagree.
    const t = observe();
    if (!t) {
      // A faulty reading has already opened the generation's durable stop; this refusal resolves
      // after it is written, exactly like `refuse`, so a caller that sees the code can read it back.
      const refusal = () => ({ accepted: false, code: stop ? stop.kind : CLOCK_UNAVAILABLE });
      return stopDecision ? stopDecision.then(refusal) : refusal();
    }
    const breach = breachKind(t);
    if (breach) return refuse(breach);
    // The generation has already admitted its ONE finalizing request. A request
    // arriving while that one is still IN FLIGHT is refused with the same known code and NO durable
    // stop -- the admitted final response is still streaming, and a stop recorded here would cancel
    // the very report this policy exists to obtain (the durable finalizing admit is the evidence for
    // the refusal). The check runs BEFORE the request/output exhaustion refusals: the finalizing
    // admission is usually what consumed the last of both. It grants no extra request or token.
    if (finalizationRequestId !== null) {
      const finalEntry = requests.get(finalizationRequestId);
      if (finalEntry && !finalEntry.completed) return { accepted: false, code: 'worker_finalization_exhausted' };
    }
    const nowMs = startedAt + t.wallElapsedMs; // the observation's own wall reading: journal `at` and timing agree
    const eff = effective();
    // Admission compares the TASK totals (prior + this generation)
    // against base x lease, so a resumed worker cannot spend the base again.
    if (carry.priorRequests + requestCount >= eff.maxProviderRequests) return refuse('provider_request_budget');
    const totalRemaining = eff.maxOutputTokensTotal - carry.priorOutputTokens - knownOutputTokens - reservedOutputTokens;
    if (totalRemaining <= 0) return refuse('provider_output_budget');
    // Once the admitted finalizing request has COMPLETED, a further generation request is the
    // terminal refusal, recorded normally (the exhausted-budget refusals above keep their own,
    // more specific code when the budget itself is what ran out).
    if (finalizationRequestId !== null) return refuse('worker_finalization_exhausted');
    // The phase transition, decided with the EXISTING arithmetic -- the
    // observation's own active elapsed against the effective (base x lease) deadline, the task
    // request totals admission already compares, and the output headroom the final reserve protects.
    const reservedFinalOutput = reservedFinalOutputFor(eff.maxOutputTokensTotal);
    const taskRequests = carry.priorRequests + requestCount;
    const finalizing = (eff.deadlineMs - t.activeElapsedMs) <= eff.deadlineMs * FINALIZATION_TRIGGER_SHARE
      || (eff.maxProviderRequests - taskRequests) <= 1
      || totalRemaining <= reservedFinalOutput;
    const requested = positiveInteger(request.requestedMaxOutput, limits.maxOutputTokensPerRequest);
    const routeLimit = positiveInteger(request.routeMaxOutput, limits.maxOutputTokensPerRequest);
    // Normal admissions may not spend the final reserve; the ONE finalizing admission may use what
    // is left, still capped by the per-request/route limits and by the finalization policy cap.
    const spendable = finalizing
      ? Math.min(FINALIZATION_MAX_OUTPUT_TOKENS, totalRemaining)
      : totalRemaining - reservedFinalOutput;
    const reservation = Math.min(requested, limits.maxOutputTokensPerRequest, routeLimit, spendable);
    if (reservation <= 0) return refuse('provider_output_budget');
    // The request's own protocol minimum, computed by the caller from the
    // wire this body will actually be sent to. A cap that cannot fit it is refused durably by name
    // BEFORE any reservation is committed and before any provider call -- never by disabling or
    // lowering the caller's thinking and never by raising the cap to make the request fit.
    const minimumOutputTokens = positiveInteger(request.minimumOutputTokens, 1);
    if (reservation < minimumOutputTokens) return refuse('worker_output_allowance_incompatible');
    const requestId = `${identity.generation}-${nextRequestId++}`;
    const phase = finalizing ? 'finalizing' : 'working';
    const commitAdmission = () => {
      requests.set(requestId, { endpoint: 'generation', generation: identity.generation, maxOutput: reservation, completed: false });
      requestCount += 1;
      reservedOutputTokens += reservation;
      if (finalizing) finalizationRequestId = requestId; // at most ONE finalizing request per generation
      return { accepted: true, requestId, maxOutputTokens: reservation, requestCount, phase };
    };
    if (!store) return commitAdmission();
    // The journaled admit limits carry the carry-in, so a replay
    // of this journal reconstructs the same task scope.
    const journaledLimits = { ...limits, priorRequests: carry.priorRequests, priorOutputTokens: carry.priorOutputTokens, startLease: carry.startLease, leaseCeiling: carry.leaseCeiling };
    // The record carries the exact observation taken before this admission is
    // visible, so a replay states what was measured instead of recomputing it later.
    // The v4 admit also carries the phase, so the finalization admit is durable
    // BEFORE the provider dispatch it authorizes.
    return appendRecord({ type: 'admit', requestId, generation: identity.generation, reservation, phase, deadlineAt, limits: journaledLimits, timing: { ...t }, at: nowMs })
      .then(commitAdmission, () => { memoryStop(STORAGE_FAILURE); return { accepted: false, code: STORAGE_FAILURE }; });
  }

  function admit(request = {}) {
    return store ? serialize(() => admitNow(request)) : admitNow(request);
  }

  function completeNow(requestId, telemetry = {}) {
    // A replayed generation is historical/read-only. A completion arriving for it is
    // not a live provider outcome, so it is refused before any state is touched: no record is appended,
    // no reservation is released and no counter moves (the recovered reservation stays historical
    // evidence). A LIVE generation that was stopped mid-request still releases its reservation below.
    if (replayed) return false;
    const entry = requests.get(requestId);
    if (!entry || entry.completed || entry.generation !== identity.generation) return false;
    if (telemetry.ctmSessionId !== undefined && !matches(telemetry)) return false;
    if (entry.endpoint === 'count_tokens') { entry.completed = true; return true; }
    const actual = telemetry.usage && telemetry.usage.output_tokens;
    const usageKnown = Number.isSafeInteger(actual) && actual >= 0;
    const stop = ['end_turn', 'max_tokens', 'tool_use', 'stop_sequence'].includes(telemetry.stop) ? telemetry.stop : 'unknown';
    const completedCalls = Number.isSafeInteger(telemetry.completedToolCalls) && telemetry.completedToolCalls > 0 ? telemetry.completedToolCalls : 0;
    const textBytes = Number.isSafeInteger(telemetry.visibleTextBytes) && telemetry.visibleTextBytes > 0 ? telemetry.visibleTextBytes : 0;
    // Faces emit stream_interrupted / invalid_response; the journal vocabulary is incomplete / invalid.
    const rawIntegrity = telemetry.streamIntegrity === 'stream_interrupted' ? 'incomplete'
      : telemetry.streamIntegrity === 'invalid_response' ? 'invalid' : telemetry.streamIntegrity;
    const integrity = ['complete', 'incomplete', 'invalid', 'aborted'].includes(rawIntegrity) ? rawIntegrity : 'unknown';
    // A completion is observed but never refused for a clock fault -- the reservation must
    // still be released; the fault has already taken the generation's stop.
    const t = observe();
    if (store && entry.endpoint === 'generation') {
      const opaque = (value) => typeof value === 'string' && value.length > 0 && value.length <= 160 && /^[A-Za-z0-9._:@/+\-]+$/.test(value) ? value : null;
      const record = {
        type: 'complete', requestId, generation: identity.generation, at: t ? startedAt + t.wallElapsedMs : stamp(),
        status: Number.isInteger(telemetry.status) ? telemetry.status : null,
        stop,
        outputTokens: usageKnown ? actual : null,
        completedToolCalls: completedCalls,
        visibleTextBytes: textBytes,
        streamIntegrity: integrity,
        durationMs: Number.isFinite(telemetry.durationMs) && telemetry.durationMs >= 0 ? Math.floor(telemetry.durationMs) : null,
        outputCapSource: OUTPUT_CAP_SOURCES.includes(telemetry.outputCapSource) ? telemetry.outputCapSource : null,
        invocationId: opaque(telemetry.invocationId),
        downstreamRequestId: opaque(telemetry.downstreamRequestId),
        downstreamResponseId: opaque(telemetry.downstreamResponseId),
        retryAfterMs: Number.isSafeInteger(telemetry.retryAfterMs) && telemetry.retryAfterMs >= 0 ? telemetry.retryAfterMs : null,

        ...priceCompletion(telemetry.usage),
      };
      if (t) record.timing = { ...t };
      return appendRecord(record).then(() => applyCompletion(entry, telemetry, record, requestId), () => { memoryStop(STORAGE_FAILURE); return false; });
    }
    return applyCompletion(entry, telemetry, {
      stop, completedToolCalls: completedCalls, visibleTextBytes: textBytes, streamIntegrity: integrity,
      status: Number.isInteger(telemetry.status) ? telemetry.status : null,
      durationMs: Number.isFinite(telemetry.durationMs) && telemetry.durationMs >= 0 ? Math.floor(telemetry.durationMs) : null,
      outputTokens: usageKnown ? actual : null,
      retryAfterMs: Number.isSafeInteger(telemetry.retryAfterMs) && telemetry.retryAfterMs >= 0 ? telemetry.retryAfterMs : null,
      ...priceCompletion(telemetry.usage),
    }, requestId);
  }

  function applyCompletion(entry, telemetry, record, requestId) {
    const actual = record.outputTokens;
    const usageKnown = actual !== null;
    const stop = record.stop;
    const completedCalls = record.completedToolCalls;
    const textBytes = record.visibleTextBytes;
    const integrity = record.streamIntegrity;
    const withinReservation = usageKnown && actual <= entry.maxOutput;
    entry.completed = true;
    // Display-only spend and context folds — never consulted by any stop logic.
    totals.apply(record);
    const completedActions = integrity === 'complete' && completedCalls > 0;
    const acceptedAnswer = isAcceptedAnswer(stop, integrity, textBytes);
    const action = completedActions || acceptedAnswer;
    let stopKind = '';
    reservedOutputTokens -= entry.maxOutput; // Release the reservation whether or not usage was reported
    if (usageKnown) {
      knownOutputTokens += actual;
      if (!withinReservation) stopKind = 'route_contract_failed';
    } else unknownUsageRequests += 1;
    if (completedActions) completedToolCalls += completedCalls;
    visibleTextBytes += textBytes;
    recordDuration(record.durationMs);
    recordIncomplete(integrity, record.durationMs);
    streamIntegrity = integrity;
    lastRequest = {
      requestId,
      status: record.status,
      stop,
      completedToolCalls: completedCalls,
      visibleTextBytes: textBytes,
      streamIntegrity,
      durationMs: record.durationMs,
      usageKnown,
      outputTokens: usageKnown ? actual : null,
      retryAfterMs: record.retryAfterMs ?? null,
    };
    if (record.status === 429) lastThrottle = { at: record.at !== undefined ? record.at : wallNow(), retryAfterMs: record.retryAfterMs ?? null };
    if (action) consecutiveTruncationsNoAction = 0;
    else if (stop === 'max_tokens') {
      consecutiveTruncationsNoAction += 1;
      if (consecutiveTruncationsNoAction >= limits.maxConsecutiveTruncationsNoAction && !stopKind) stopKind = 'model_output_limit_exhausted';
    }
    const pending = stopKind ? decideStop(stopKind) : undefined;
    return pending ? pending.then(() => true) : true;
  }

  function renewLease({ generation, lease: next } = {}) {
    const reject = (code) => ({ accepted: false, code });
    const run = () => {
      if (generation !== identity.generation) return reject('lease_generation_mismatch');
      if (stop) return reject('budget_stopped');
      // A replayed generation is historical/read-only: its identity is unusable, and the
      // refusal says so instead of naming a clock fault for a clock that was never read.
      if (replayed) return reject('worker_token_lost');
      // A stop decision already in flight is authoritative: no lease may be granted behind a stop that is
      // not written yet -- the refusal resolves with that decision.
      if (stopDecision) return stopDecision.then(() => reject(stop ? stop.kind : CLOCK_UNAVAILABLE));
      // A generation that has entered finalizing never renews its lease. The
      // refusal names the phase fact, changes nothing (no lease, no record) and creates NO stop --
      // the admitted final response is still streaming and must not be canceled by a renewal that
      // arrived too late. The progress guard reads the same phase off the snapshot and stops asking.
      if (finalizationRequestId !== null) return reject('worker_finalization_exhausted');
      if (next !== lease + 1) return reject('lease_not_next');
      if (next > carry.leaseCeiling) return reject('lease_ceiling'); // The ceiling is the task's, not the constant
      // A renewal scales the ACTIVE allowance; the absolute 24 h expiry is fixed at
      // the generation's mint and is never extended here.
      const t = observe();
      if (!t) {
        // A faulty reading opened the durable stop: the refusal resolves only once that stop is
        // written, so a caller can always read back the record it was refused by.
        const refusal = () => reject(stop ? stop.kind : CLOCK_UNAVAILABLE);
        return stopDecision ? stopDecision.then(refusal) : refusal();
      }
      // A renewal must not revive a generation whose allowance is ALREADY spent.
      // The timer is a hint, not the authority -- if it has not run yet, this decision is the one
      // that persists the stop (with the limits the generation actually had), rather than handing
      // out a fresh allowance to a worker that has none left.
      const breach = breachKind(t);
      if (breach) {
        const pending = decideStop(breach);
        const refused = () => reject(stop ? stop.kind : breach);
        return pending ? pending.then(refused) : refused();
      }
      const apply = () => {
        if (stop) return reject('budget_stopped');
        lease = next;
        deadlineAt = startedAt + limits.deadlineMs * lease;
        // A fault observed while re-arming has already opened the durable stop: the acceptance resolves
        // only once that stop is written, so a caller never sees a granted lease beside an unwritten stop.
        const armed = armTimer();
        const granted = { accepted: true, lease, limits: effective() };
        return armed ? armed.then(() => granted, () => granted) : granted;
      };
      if (!store) return apply();
      return appendRecord({ type: 'lease', generation: identity.generation, lease: next, timing: { ...t }, at: startedAt + t.wallElapsedMs })
        .then(apply, () => { memoryStop(STORAGE_FAILURE); return reject(STORAGE_FAILURE); });
    };
    return store ? serialize(run) : run();
  }

  // Lead-owned stop: idempotent -- an existing stop (any kind) is returned, never re-journaled.
  function stopNow({ kind = 'worker_lead_stop', mode, reason, requestedBy } = {}) {
    const extra = { mode, reason, requestedBy };
    const run = () => {
      // A replayed generation is historical/read-only -- a lead stop cannot append to
      // history. The refusal names the unusable identity, and an already-frozen stop is returned exactly
      // as the journal stated it (never replaced, never re-journaled).
      if (replayed) return { accepted: false, code: 'worker_token_lost', stop: stop ? { ...stop } : null };
      observe(); // refresh the stop's timing evidence; a fault stops the generation by name
      if (stop) return { accepted: false, code: 'budget_stopped', stop: { ...stop } };
      const finish = () => ({ accepted: !!stop && stop.kind === kind, stop: stop ? { ...stop } : null });
      const pending = decideStop(kind, extra);
      return pending ? pending.then(finish) : finish();
    };
    return store ? serialize(run) : run();
  }

  function dispose() {
    disposed = true;
    disarmTimer();
  }

  function complete(requestId, telemetry = {}) {
    return store ? serialize(() => completeNow(requestId, telemetry)) : completeNow(requestId, telemetry);
  }

  function snapshot() {
    const sortedDurations = [...completedDurationsMs].sort((a, b) => a - b);
    return {
      generation: identity.generation,
      capabilityRevision: identity.capabilityRevision || '',
      policyRevision: limits.revision,
      // The finalization phase a caller (the proxy, the progress guard, a status
      // read) branches on, and the id of the ONE finalizing request that carries it. A read is
      // side-effect free: it never writes a journal record, decides a stop or dials a provider.
      phase: finalizationRequestId === null ? 'working' : 'finalizing',
      finalizationRequestId,
      requestCount,
      knownOutputTokens,
      reservedOutputTokens,
      completedToolCalls,
      visibleTextBytes,
      consecutiveTruncationsNoAction,
      deadlineAt,
      terminalCode: stop ? stop.kind : '',
      limits: effective(),
      baseLimits: { ...limits },
      lease,
      leaseCeiling: carry.leaseCeiling,
      priorRequests: carry.priorRequests,
      priorOutputTokens: carry.priorOutputTokens,
      taskRequests: carry.priorRequests + requestCount,
      taskOutputTokens: carry.priorOutputTokens + knownOutputTokens,
      startedAt,
      // A LIVE generation samples the current awake elapsed on every status
      // read (nothing is decided or journaled here), so a guard's 75 % renewal sees time spent
      // inside an in-flight request; a recovered generation replays the journal's measurement, and
      // a stopped generation keeps its frozen evidence. `basis` says whether `activeElapsedMs` is
      // OS awake time ('awake') or the legacy wall stand-in ('legacy_wall'); `absoluteExpiresAt`
      // is an epoch deadline that no lease renewal extends.
      timing: { ...sampleLiveTiming() },
      unknownUsageRequests,
      stop: stop ? { ...stop } : null,
      streamIntegrity,
      lastRequest: lastRequest && { ...lastRequest },
      lastThrottle: lastThrottle ? { ...lastThrottle } : null,
      requestDurationP50Ms: sortedDurations.length ? sortedDurations[Math.ceil(sortedDurations.length / 2) - 1] : null,
      completedRequests: completedDurationsMs.length,
      incompleteStreams,
      incompleteStreamMs,
      // Display-only spend. usd is null until at least one request
      // was priced; never a comparison target anywhere (source pin).
      spend: totals.spendSnapshot(),
      // Display-only gross context counters, journaled/replayed exactly like the
      // spend sums. `lastTokens` is null until a completion with usable usage lands; never a
      // comparison target for admission, renewal or any stop (source pin context-never-enforced).
      context: totals.contextSnapshot(),
      pricingBasis: totals.pricingBasis(),
    };
  }

  return { identity: { ...identity }, policy: limits, admit, complete, snapshot, renewLease, stopNow, dispose, ready };
}

module.exports = { BASELINE_POLICY, STORAGE_FAILURE, LEGACY_LEASE_CEILING, LEASE_CEILING, TASK_LEASE_CEILING_MAX, ABSOLUTE_LIFETIME_MS, STOP_KINDS, FINALIZATION_TRIGGER_SHARE, reservedFinalOutputFor, createRequestBudget, workerContextCounters, normalizeCarry, carryFromLimits, terminalBudgetFailure, budgetEvidence };
