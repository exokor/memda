'use strict';

const MIGRATION_DISPOSITIONS = Object.freeze({
  continueNow: 'continue_now',
  retryAt: 'retry_at',
  waitForSourceChange: 'wait_for_source_change',
  complete: 'complete',
  failedPermanent: 'failed_permanent',
});

const VALID_DISPOSITIONS = new Set(Object.values(MIGRATION_DISPOSITIONS));
const LEGACY_CONTINUE_ACTIONS = new Set([
  'append',
  'checkpoint_reset',
  'source_changed',
  'source_grew',
  'stage',
]);
const LEGACY_COMPLETE_ACTIONS = new Set(['', 'activate', 'append', 'complete', 'noop', 'stage']);
const LEGACY_RETRY_ACTIONS = new Set(['', 'retry_backoff', 'retry_scheduled']);
const LEGACY_WAIT_ACTIONS = new Set(['', 'stuck', 'wait_for_source_change']);
const MIGRATION_CONTRACT_ERROR_CODE = 'migration_result_contract_violation';
const MAX_NODE_TIMEOUT_MS = 2_147_483_647;

function _isResultObject(result) {
  return result !== null && typeof result === 'object' && !Array.isArray(result);
}

function migrationResultAction(result) {
  return String(result?.action || result?.reason || '');
}

function _hasContinueEvidence(result) {
  const action = migrationResultAction(result);
  return LEGACY_CONTINUE_ACTIONS.has(action)
    || (action === 'noop' && Math.max(0, Number(result?.bytesRead || 0)) > 0);
}

function _hasFiniteRetryAt(result) {
  return Number.isSafeInteger(result?.retryAtMs) && result.retryAtMs >= 0;
}

// A contract-violating result can still be a fully
// consumed source — the producer bug is in HOW it announced completion, not in whether it
// reached EOF. Support both the in-memory camelCase names (lib/memda-history-migrator-v2.js's
// `_result` funnel) and the snake_case names the log emitter (api-prompts.js) writes, in case
// either spelling ever reaches this function directly.
function byteOffsetCaughtUp(result) {
  const byteOffset = Number.isSafeInteger(result?.byteOffset) ? result.byteOffset
    : (Number.isSafeInteger(result?.byte_offset) ? result.byte_offset : null);
  const sourceSize = Number.isSafeInteger(result?.sourceSize) ? result.sourceSize
    : (Number.isSafeInteger(result?.source_size) ? result.source_size : null);
  return Number.isSafeInteger(byteOffset) && Number.isSafeInteger(sourceSize)
    && byteOffset >= sourceSize;
}

function _explicitDispositionIsValid(result, explicit) {
  const action = migrationResultAction(result);
  switch (explicit) {
    case MIGRATION_DISPOSITIONS.continueNow:
      return result.hasMore === true && _hasContinueEvidence(result);
    case MIGRATION_DISPOSITIONS.retryAt:
      return result.hasMore === true && _hasFiniteRetryAt(result)
        && LEGACY_RETRY_ACTIONS.has(action);
    case MIGRATION_DISPOSITIONS.waitForSourceChange:
      return result.hasMore === true && result.retryAtMs == null
        && (LEGACY_WAIT_ACTIONS.has(action)
          || ['checkpoint_too_large_stuck', 'import_step_stuck'].includes(String(result.errorCode || '')));
    case MIGRATION_DISPOSITIONS.complete:
      return result.hasMore === false && LEGACY_COMPLETE_ACTIONS.has(action);
    case MIGRATION_DISPOSITIONS.failedPermanent:
      return result.hasMore === true && (action === '' || action === 'failed_permanent');
    default:
      return false;
  }
}

function migrationResultContractErrorCode(result) {
  if (!_isResultObject(result) || typeof result.hasMore !== 'boolean') {
    return MIGRATION_CONTRACT_ERROR_CODE;
  }
  const explicit = String(result?.disposition || '');
  if (explicit) {
    return VALID_DISPOSITIONS.has(explicit) && _explicitDispositionIsValid(result, explicit)
      ? '' : MIGRATION_CONTRACT_ERROR_CODE;
  }
  const action = migrationResultAction(result);
  const errorCode = String(result?.errorCode || '');
  if (result.hasMore === false) {
    return LEGACY_COMPLETE_ACTIONS.has(action) ? '' : MIGRATION_CONTRACT_ERROR_CODE;
  }
  if ((action === 'wait_for_source_change' && result.retryAtMs == null)
      || action === 'stuck'
      || errorCode === 'checkpoint_too_large_stuck'
      || errorCode === 'import_step_stuck'
      || action === 'failed_permanent'
      || (LEGACY_RETRY_ACTIONS.has(action) && action !== '' && _hasFiniteRetryAt(result))
      || _hasContinueEvidence(result)) return '';
  return MIGRATION_CONTRACT_ERROR_CODE;
}

function resolveMigrationDisposition(result) {
  if (migrationResultContractErrorCode(result)) {
    // A violating shape at EOF must not become an infinite hot re-poll — wait for
    // the source to change instead of scheduling a bounded retry that never resolves anything.
    return byteOffsetCaughtUp(result)
      ? MIGRATION_DISPOSITIONS.waitForSourceChange
      : MIGRATION_DISPOSITIONS.retryAt;
  }
  const explicit = String(result?.disposition || '');
  if (VALID_DISPOSITIONS.has(explicit)) return explicit;
  const action = migrationResultAction(result);
  const errorCode = String(result?.errorCode || '');
  if (action === 'wait_for_source_change' || action === 'stuck'
      || errorCode === 'checkpoint_too_large_stuck') {
    return MIGRATION_DISPOSITIONS.waitForSourceChange;
  }
  if (action === 'failed_permanent') return MIGRATION_DISPOSITIONS.failedPermanent;
  if (LEGACY_RETRY_ACTIONS.has(action) && action !== '') {
    return MIGRATION_DISPOSITIONS.retryAt;
  }
  if (result?.hasMore === true && _hasContinueEvidence(result)) {
    return MIGRATION_DISPOSITIONS.continueNow;
  }
  return MIGRATION_DISPOSITIONS.complete;
}

function boundedTimerDelay(delayMs) {
  const numeric = Number(delayMs);
  if (numeric === Number.POSITIVE_INFINITY) return MAX_NODE_TIMEOUT_MS;
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.min(MAX_NODE_TIMEOUT_MS, Math.floor(numeric));
}

function normalizeSourceObservationErrorCode(error, stat = null) {
  if (stat && typeof stat.isFile === 'function' && !stat.isFile()) return 'NOT_FILE';
  const code = String(error?.code || '').toUpperCase();
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'ENOENT';
  if (code === 'EACCES' || code === 'EPERM') return 'EACCES';
  return error ? 'STAT_FAILED' : '';
}

module.exports = {
  LEGACY_CONTINUE_ACTIONS,
  MAX_NODE_TIMEOUT_MS,
  MIGRATION_CONTRACT_ERROR_CODE,
  MIGRATION_DISPOSITIONS,
  boundedTimerDelay,
  byteOffsetCaughtUp,
  migrationResultAction,
  migrationResultContractErrorCode,
  normalizeSourceObservationErrorCode,
  resolveMigrationDisposition,
};
