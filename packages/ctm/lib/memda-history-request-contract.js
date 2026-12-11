'use strict';

const DEFAULT_DEADLINE_MS = 12_000;
const MIN_DEADLINE_MS = 3_000;
const MAX_DEADLINE_MS = 20_000;
const SAFETY_MS = 1_500;
const RUNG_LIMITS = Object.freeze({
  meta: Object.freeze({ capMs: 2_500, floorMs: 800 }),
  window: Object.freeze({ capMs: 8_000, floorMs: 1_500 }),
  stale: Object.freeze({ capMs: 8_000, floorMs: 2_000 }),
});

function createHistoryLaneBudget(deadlineMs, options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const requested = Number(deadlineMs);
  const bounded = Math.max(
    MIN_DEADLINE_MS,
    Math.min(Number.isFinite(requested) && requested > 0 ? requested : DEFAULT_DEADLINE_MS, MAX_DEADLINE_MS),
  );
  const expiresAt = now() + bounded - SAFETY_MS;
  return {
    deadlineMs: bounded,
    expiresAt,
    remainingMs() { return Math.max(0, expiresAt - now()); },
    timeoutFor(rung) {
      const config = RUNG_LIMITS[rung];
      if (!config) return 0;
      const remaining = Math.max(0, expiresAt - now());
      return remaining >= config.floorMs ? Math.min(config.capMs, remaining) : 0;
    },
    reason() { return expiresAt - now() <= 0 || this.remainingMs() < RUNG_LIMITS.meta.floorMs ? 'budget_exhausted' : ''; },
  };
}

function classifyReadPoolMiss(error, fallback = 'meta_unavailable') {
  if (error?.code === 'CTM_READ_POOL_SLOT_TIMEOUT' || error?.code === 'CTM_READ_POOL_WAIT_BUDGET_EXCEEDED') return 'pool_timeout';
  const code = String(error?.code || error?.reason || '').toLowerCase();
  const message = String(error?.message || '').toLowerCase();
  const evidence = `${code} ${message}`;
  if (/breaker.*open|breaker_open/.test(evidence)) return 'breaker_open';
  if (/queue.*full|admission.*paused|pool.*paused|pressure/.test(evidence)) return 'pool_paused';
  if (/timeout|timed out|deadline/.test(evidence)) return 'pool_timeout';
  return fallback;
}

function readPoolQueueFullKind(error) {
  const code = String(error?.code || '').toLowerCase();
  const evidence = `${String(error?.reason || '')} ${String(error?.message || '')}`.toLowerCase();
  if (code !== 'queue_full' && !/queue.*full|admission.*paused/.test(evidence)) return '';
  return /admission.*paused|pool.*paused/.test(evidence) ? 'paused' : 'full';
}

// H2 controller incarnation, contract half (same-realm correlation only, never a proof of
// identity): a primitive positive safe integer, or its canonical decimal text
// (`^[1-9][0-9]*$`), is captured by value. Every OTHER explicit value -- own undefined/null,
// zero, negatives, fractions, NaN/Infinity, non-canonical text, objects/arrays -- is the own
// null sentinel, never omission and never a minted or coerced identity. An ABSENT input
// property stays absent, so legacy callers keep exactly the old seven-field shape and a
// headerless/markerless peer stays intentionally UNFENCED compatibility.
function normalizeHistoryControllerInstanceId(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string' && /^[1-9][0-9]*$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

// The seven-field correlation every correlated history reply already carried, plus the
// OPTIONAL controller marker when (and only when) the caller supplied the property own.
function memdaHistoryCorrelationFields(options = {}) {
  const historyRequestId = Math.max(0, Number(options.historyRequestId) || 0);
  const historyContractVersion = Math.max(0, Number(options.historyContractVersion) || 0);
  const historyCycleId = Math.max(0, Number(options.historyCycleId) || 0);
  const historyMode = String(options.historyMode || options.mode || 'replace');
  const requestedCursor = options.historyCursor ?? options.before ?? options.afterCursor
    ?? options.historyWatermark ?? options.around ?? null;
  const requestedGeneration = Math.max(0, Number(
    options.requestedGeneration ?? options.projectionEpoch
  ) || 0);
  const requestedOrderingGeneration = Math.max(0, Number(
    options.requestedOrderingGeneration ?? options.orderingEpoch
  ) || 0);
  const fields = {
    historyRequestId: historyRequestId || null,
    historyContractVersion: historyContractVersion || undefined,
    historyCycleId: historyCycleId || undefined,
    historyMode,
    requestedCursor,
    requestedGeneration,
    requestedOrderingGeneration,
  };
  if (Object.prototype.hasOwnProperty.call(options, 'historyControllerInstanceId')) {
    fields.historyControllerInstanceId = normalizeHistoryControllerInstanceId(
      options.historyControllerInstanceId
    );
  }
  return fields;
}

// The v3 HTTP fallback correlation. version < 3 stays outside the correlated contract
// entirely (null, marker or not); the old required-field/mode checks are unchanged and the
// new marker is NOT required. An explicitly supplied malformed marker is a contract fault
// carrying its own null sentinel, never a silent omission.
function memdaHistoryHttpCorrelationFromUrl(url) {
  const historyContractVersion = Math.max(0, Number(
    url?.searchParams?.get('historyContractVersion'),
  ) || 0);
  if (historyContractVersion < 3) return null;
  const input = {
    historyRequestId: url.searchParams.get('historyRequestId'),
    historyContractVersion,
    historyCycleId: url.searchParams.get('historyCycleId'),
    historyMode: url.searchParams.get('historyMode'),
    historyCursor: url.searchParams.get('historyCursor'),
    requestedGeneration: url.searchParams.get('requestedGeneration'),
    requestedOrderingGeneration: url.searchParams.get('requestedOrderingGeneration'),
  };
  if (url.searchParams.has('historyControllerInstanceId')) {
    input.historyControllerInstanceId = url.searchParams.get('historyControllerInstanceId');
  }
  const fields = memdaHistoryCorrelationFields(input);
  const requiredFields = [
    'historyRequestId',
    'historyCycleId',
    'historyMode',
    'historyCursor',
    'requestedGeneration',
    'requestedOrderingGeneration',
  ];
  const error = requiredFields.some((field) => !url.searchParams.has(field))
    || !fields.historyRequestId
    || !fields.historyCycleId
    || !['replace', 'prepend', 'append', 'newer', 'around'].includes(fields.historyMode)
    || (Object.prototype.hasOwnProperty.call(fields, 'historyControllerInstanceId')
      && fields.historyControllerInstanceId === null)
    ? 'invalid_history_contract'
    : '';
  return { fields, error };
}

module.exports = {
  DEFAULT_DEADLINE_MS,
  MAX_DEADLINE_MS,
  MIN_DEADLINE_MS,
  RUNG_LIMITS,
  SAFETY_MS,
  classifyReadPoolMiss,
  createHistoryLaneBudget,
  readPoolQueueFullKind,
  memdaHistoryCorrelationFields,
  memdaHistoryHttpCorrelationFromUrl,
};
