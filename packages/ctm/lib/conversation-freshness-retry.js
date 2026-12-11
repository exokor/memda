'use strict';

const { classifyPermanentFault } = require('./conversation-source-registry');

function stableReasonCode(value, fallback) {
  const first = String(value || '').split(':', 1)[0].trim().toLowerCase();
  const code = first
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return code || fallback;
}

function conversationFreshnessRetryReason(baseReason, schedulerReason) {
  return `${stableReasonCode(baseReason, 'conversation-freshness-debt')}:${stableReasonCode(
    schedulerReason,
    'scheduled',
  )}`;
}

// A per-source import result that still owes freshness work. Permanent faults
// (a transcript file that is gone) are NOT outstanding: retrying cannot fix them.
function isOutstandingImportResult(result) {
  return !!result && !result.imported && result.permanent !== true && !!(result.reason || result.error);
}

// The verdict that decides freshness-debt marking for a targeted import result:
// true when the import still owes work (failed, unresolved, or a non-permanent skip).
function importResultOwesRetry(r) {
  return Number(r?.failed || 0) > 0
    || Number(r?.missing || 0) > 0
    || (Array.isArray(r?.results) && r.results.some(isOutstandingImportResult));
}

// Logs each permanently-missing source once per process (not once per minute).
const _permanentLogged = new Set();
function logPermanentImportSkips(results, reason, log) {
  for (const x of Array.isArray(results) ? results : []) {
    if (!x || x.permanent !== true || _permanentLogged.has(x.sourceId)) continue;
    if (_permanentLogged.size > 4096) _permanentLogged.clear();
    _permanentLogged.add(x.sourceId);
    log(`[targeted-import] ${reason}: ${String(x.sourceId).slice(0, 8)}: ${x.reason} (permanent; debt cleared)`);
  }
}

// The debt loop only ever carries a string, never the Error object. `no-jsonl-path` is a message
// match, `E_CROSS_TAB_CLAIM` a code match, so an error-code-shaped cause is classified as both (a
// plain sentence is not fed as a code — that would arm the substring IDENTITY rule).
function permanentFaultForCause(cause) {
  const token = String(cause || '').trim();
  const code = /^E_[A-Z0-9_]+$/.test(token.toUpperCase()) ? token.toUpperCase() : '';
  return classifyPermanentFault({ message: token, code });
}

// The cause a per-source import result reports, or '' when every row is retryable. The mark path
// classifies whatever this returns, so a permanent fault parks the source on the spot.
function permanentImportFaultCause(results) {
  for (const x of Array.isArray(results) ? results : []) {
    const message = String(x?.reason || x?.error || '').trim();
    if (message && permanentFaultForCause(message) !== null) return message;
  }
  return '';
}

// A refusal at ADMISSION: requestTargetedConversationImport turns a low-priority request away at the
// door (the db-owner ingest is parked, or the server is under a transient load surge) before any
// worker op runs. No import ran, so it is not an attempt and must never spend the retry ceiling.
const ADMISSION_REFUSAL_CAUSES = new Set(['load_pressure', 'ingest_parked']);

function isAdmissionRefusal(cause) {
  return ADMISSION_REFUSAL_CAUSES.has(String(cause || '').trim());
}

// The one decision the freshness-debt loop makes about one source.
//
// The loop's own map entry is DELETED by the drain before the import is dispatched, so a re-mark
// that read `prev.attempts` saw `{}` and restarted at 0 — the durable DEBT_ATTEMPT_CEILING was
// never consulted and a stuck source was re-dispatched as a base-writer op every 5 s, forever
// The caller now carries the attempt count
// in a side map across the delete and hands it back here as `prevAttempts`.
//
// `attempts` is the carried count (dispatches already made); `park` is the verdict: at the
// ceiling, or immediately for a permanent fault, the entry is stored with `parked: true` and is
// never dispatched again.
//
// A refusal at admission (`refused: true`, i.e. load_pressure/ingest_parked) is NOT an attempt — no
// import ran — so it never parks and never spends the ceiling; the source stays pending and retries.
function decideFreshnessDebtRetry({ prevAttempts = 0, cause = '', ceiling = 5, refused = false } = {}) {
  const attempts = Math.max(0, Math.trunc(Number(prevAttempts) || 0));
  const limit = Math.max(1, Math.trunc(Number(ceiling) || 1));
  if (refused === true) return { attempts, park: false, classification: null };
  const classification = permanentFaultForCause(cause);
  return { attempts, park: classification !== null || attempts >= limit, classification };
}

module.exports = {
  conversationFreshnessRetryReason,
  isAdmissionRefusal,
  isOutstandingImportResult,
  importResultOwesRetry,
  logPermanentImportSkips,
  permanentImportFaultCause,
  decideFreshnessDebtRetry,
};
