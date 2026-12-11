'use strict';

// Retryability is a property of the ERROR, decided
// ONCE, here. A CLOSED table of error kinds — every kind names whether it is retryable and how it
// is recognized (exact `.code`, HTTP status, `.name`, or a message pattern). The six kernel retry
// engines (lib/kernel/retry-policy.js's header comment lists them) classify through
// `isRetryable(err)` / `classifyKind(err)` instead of re-deciding the same question in six places.
//
// This table is CLOSED in the sense that tests/error-kinds-exhaustive.test.js scans the known
// throw sites / provider error mappings (llm/, channels/, lib/scheduler.js, lib/job-breaker.js,
// lib/boot-job-retry.js, lib/resource-governor.js, lib/sqlite-connection-budget.js,
// packages/shared/sqlite-write-lock.js) for `.code = '...'` / `.code === '...'` string literals and fails
// the build the moment one of those literals is not registered in CODE_KIND — the whole point is
// that a NEW thrown code cannot silently fall through to the FATAL default without a human
// deciding, once, whether it is retryable.
//
// Adding a kind: add one entry to KINDS, then (if it is recognized by an exact `.code`) add it to
// CODE_KIND. Message/status-pattern kinds do not need a CODE_KIND entry — the exhaustiveness test
// only polices literal `.code` strings, since those are the deterministic, greppable throw sites;
// message substrings are inherently open-ended (arbitrary provider prose) and are classified
// best-effort by pattern, never held to closed-set exhaustiveness.

const KINDS = Object.freeze({
  NETWORK_TRANSIENT: { retryable: true },
  RATE_LIMIT: { retryable: true },
  OVERLOADED: { retryable: true },
  SERVER_ERROR: { retryable: true },
  RESOURCE_DEFERRED: { retryable: true },
  WORKER_TIMEOUT: { retryable: true },
  WATCHDOG_TIMEOUT: { retryable: true },
  WRITE_LOCK_BUSY: { retryable: true },
  CONNECTION_BUDGET: { retryable: true },
  AUTH: { retryable: false },
  CONTEXT_OVERFLOW: { retryable: false },
  ABORT: { retryable: false },
  FATAL: { retryable: false },
});

// Exact `.code` -> kind. This is the closed set tests/error-kinds-exhaustive.test.js enforces.
const CODE_KIND = Object.freeze({
  MEMDA_RESOURCE_DEFERRED: 'RESOURCE_DEFERRED',
  MEMDA_WORKER_REQUEST_TIMEOUT: 'WORKER_TIMEOUT',
  MEMDA_SCHEDULER_WATCHDOG_TIMEOUT: 'WATCHDOG_TIMEOUT',
  SQLITE_WRITE_LOCK_BUSY: 'WRITE_LOCK_BUSY',
  // Item 4: the HOLDER blew its own per-hold budget (packages/shared/sqlite-write-lock.js). Unlike
  // WRITE_LOCK_BUSY — a contention race that a later attempt wins — this says the transaction
  // itself is too big to hold the primary lock, so an identical retry blows the identical budget
  // and starves every other writer for another budget's worth. FATAL: the fix is to chunk the
  // write (lib/bounded-write.js), never to retry it.
  SQLITE_WRITE_LOCK_HOLD_BUDGET: 'FATAL',
  MEMDA_SQLITE_CONNECTION_BUDGET: 'CONNECTION_BUDGET',
  MEMDA_JOB_BREAKER_TIMEOUT: 'WATCHDOG_TIMEOUT',
  ECONNRESET: 'NETWORK_TRANSIENT',
  ECONNREFUSED: 'NETWORK_TRANSIENT',
  ETIMEDOUT: 'NETWORK_TRANSIENT',
  EAI_AGAIN: 'NETWORK_TRANSIENT',
  ENOTFOUND: 'NETWORK_TRANSIENT',
  ECONNABORTED: 'NETWORK_TRANSIENT',
  ABORT_ERR: 'ABORT',
  // MEMDA_SQLITE_CONNECTION_BUDGET_UNKNOWN carries its own retryAfterMs hint (probe failure,
  // not a hard capacity denial) — same family as CONNECTION_BUDGET, retryable.
  MEMDA_SQLITE_CONNECTION_BUDGET_UNKNOWN: 'CONNECTION_BUDGET',
  // Codes assigned at throw sites in llm/ that are deliberately NOT retry-classified errors
  // (request/replay-shape invariants, provider routing/tool-name validation — retrying any of
  // these would just fail identically) — registered here as FATAL so the exhaustiveness scan
  // recognizes them as a deliberate decision, not an omission.
  AI_PROVIDER_ERROR: 'FATAL',
  AI_PROVIDER_UNAVAILABLE_LOCAL: 'FATAL',
  MEMDA_UNSUPPORTED_REPLAY_ARTIFACT: 'FATAL',
  MEMDA_REPLAY_REQUEST_INVARIANT: 'FATAL',
  MEMDA_PROVIDER_TOOL_NAME_INVARIANT: 'FATAL',
  MEMDA_EMPTY_PROVIDER_MESSAGES: 'FATAL',
  MEMDA_INVALID_PROVIDER_MESSAGES: 'FATAL',
  MEMDA_UNPAIRED_TOOL_BLOCKS: 'FATAL',
  MODEL_REQUIRES_DATA_RETENTION: 'FATAL',
  MODEL_ROUTE_ALIAS_SUFFIX: 'FATAL',
  TOOL_TURN_REASONING_UNSUPPORTED: 'FATAL',
  ANTHROPIC_TOOL_NAME_REQUIRED: 'FATAL',
  ANTHROPIC_TOOL_NAME_DUPLICATE: 'FATAL',
  ANTHROPIC_TOOL_NAME_INPUT_ARRAY_REQUIRED: 'FATAL',
  ANTHROPIC_TOOL_ALIAS_INVALID: 'FATAL',
  ANTHROPIC_TOOL_NAME_COLLISION: 'FATAL',
  ANTHROPIC_TOOL_NAME_NOT_REGISTERED: 'FATAL',
  ANTHROPIC_RESPONSE_TOOL_NAME_REQUIRED: 'FATAL',
  ANTHROPIC_RESPONSE_TOOL_NAME_UNDECLARED: 'FATAL',
  ANTHROPIC_RESPONSE_CONTENT_ARRAY_REQUIRED: 'FATAL',
  ANTHROPIC_WIRE_TOOL_NAME_INVALID: 'FATAL',
  // packages/shared/sqlite-write-lock.js: process-liveness / lock-file-existence control-flow codes, not
  // genuine transient failures a retry loop should chase — the lock module already has its own
  // foreign-hold handling around these (protocol 2 has no stale window: a dead holder's kernel
  // lock is dropped by the OS). EISDIR is the same family as EEXIST: an object at the record
  // path that is not our record file (the fail-fast fixtures use a directory) is somebody else's
  // claim, and SQLITE_WRITE_LOCK_STATE is the lock DB found inside a transaction — a bug state,
  // never a race worth retrying.
  ESRCH: 'FATAL',
  ENOENT: 'FATAL',
  EEXIST: 'FATAL',
  EISDIR: 'FATAL',
  SQLITE_WRITE_LOCK_STATE: 'FATAL',
  // BEGIN EXCLUSIVE on the lock DB lost the race for the EXCLUSIVE lock: contention, exactly like
  // SQLITE_WRITE_LOCK_BUSY above, and won by the same later attempt.
  SQLITE_BUSY: 'WRITE_LOCK_BUSY',
  CTM_MAIN_WRITE_ESCAPE: 'FATAL',
  CTM_MAIN_THREAD_WRITE_FORBIDDEN: 'FATAL',
  // A loop wrote directly to a brain handle this process opened
  // read-only instead of routing through brainWrite/the brain owner. An
  // identical retry hits the identical readonly connection — the scheduler
  // disables the job (lib/scheduler.js _isWriteForbiddenError) rather than
  // retrying it. Never retryable.
  SQLITE_READONLY: 'FATAL',
});

const CONTEXT_OVERFLOW_PATTERNS = ['context length exceeded', 'context_length_exceeded', 'maximum context'];
const AUTH_MESSAGE_PATTERNS = ['invalid_auth', 'unauthorized', 'token_expired', 'not_authed'];
const NETWORK_MESSAGE_PATTERNS = [
  'econnreset', 'econnrefused', 'etimedout', 'eai_again', 'enotfound', 'econnaborted',
  'socket hang up', 'connection reset', 'network timeout', 'fetch failed', 'terminated',
];
const RATE_LIMIT_MESSAGE_PATTERNS = ['rate limit', 'too many requests'];
const OVERLOADED_MESSAGE_PATTERNS = ['overloaded', 'service unavailable', 'try again'];

function normalizedStatus(err) {
  const status = Number(err && (err.status ?? err.statusCode));
  return Number.isFinite(status) ? status : 0;
}

function normalizedMessage(err) {
  return String((err && (err.message || err.body)) || '').toLowerCase();
}

function includesAny(haystack, patterns) {
  return patterns.some((p) => haystack.includes(p));
}

// classifyKind(err) -> one KINDS key. Deterministic precedence, decided once:
//   1. exact .code lookup (closed set, policed by the exhaustiveness test)
//   2. .name === 'AbortError'
//   3. context-overflow message (never retry, even if status looks retryable)
//   4. auth status/message
//   5. HTTP status buckets (429 / 529/503 / other 5xx)
//   6. network / rate-limit / overloaded message patterns
//   7. FATAL (default — an unrecognized error is never assumed retryable)
function classifyKind(err) {
  if (!err) return 'FATAL';
  const code = err.code != null ? String(err.code) : '';
  if (code && Object.prototype.hasOwnProperty.call(CODE_KIND, code)) return CODE_KIND[code];
  if (err.name === 'AbortError' || code === 'ABORT_ERR') return 'ABORT';

  const message = normalizedMessage(err);
  if (includesAny(message, CONTEXT_OVERFLOW_PATTERNS)) return 'CONTEXT_OVERFLOW';

  const status = normalizedStatus(err);
  if (status === 401 || status === 403 || includesAny(message, AUTH_MESSAGE_PATTERNS)) return 'AUTH';

  if (status === 429) return 'RATE_LIMIT';
  if (status === 529 || status === 503) return 'OVERLOADED';
  if (status >= 500 && status < 600) return 'SERVER_ERROR';

  if (includesAny(message, NETWORK_MESSAGE_PATTERNS)) return 'NETWORK_TRANSIENT';
  if (includesAny(message, RATE_LIMIT_MESSAGE_PATTERNS)) return 'RATE_LIMIT';
  if (includesAny(message, OVERLOADED_MESSAGE_PATTERNS)) return 'OVERLOADED';

  return 'FATAL';
}

function isRetryable(err) {
  const kind = classifyKind(err);
  return KINDS[kind].retryable === true;
}

module.exports = {
  KINDS,
  CODE_KIND,
  classifyKind,
  isRetryable,
};
