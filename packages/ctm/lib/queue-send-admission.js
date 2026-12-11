'use strict';

const QUEUE_SEND_DEFERRED = 'CTM_QUEUE_SEND_DEFERRED';
const MAX_RETRY_AFTER_MS = 30_000;
const MAX_AUTO_RETRIES = 8;

function boundedPositiveInteger(value, max) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return Math.min(max, Math.max(1, Math.floor(number)));
}

function retryPolicy({ retryAfterMs, maxAutoRetries } = {}) {
  const normalizedRetryAfterMs = boundedPositiveInteger(retryAfterMs, MAX_RETRY_AFTER_MS);
  if (!normalizedRetryAfterMs) return {};
  const normalizedMaxAutoRetries = maxAutoRetries == null
    ? 1
    : boundedPositiveInteger(maxAutoRetries, MAX_AUTO_RETRIES);
  return {
    retryAfterMs: normalizedRetryAfterMs,
    maxAutoRetries: normalizedMaxAutoRetries,
  };
}

function deferQueueSend({
  code = 'target_not_ready',
  reason = code,
  message = reason,
  retryAfterMs,
  maxAutoRetries,
} = {}) {
  const normalizedCode = String(code || 'target_not_ready');
  const normalizedReason = String(reason || normalizedCode);
  const normalizedMessage = String(message || normalizedReason);
  const error = new Error(normalizedMessage);
  error.code = QUEUE_SEND_DEFERRED;
  error.queueDeferral = {
    code: normalizedCode,
    reason: normalizedReason,
    message: normalizedMessage,
    ...retryPolicy({ retryAfterMs, maxAutoRetries }),
  };
  return error;
}

function queueSendDeferral(error) {
  if (!error || error.code !== QUEUE_SEND_DEFERRED) return null;
  const value = error.queueDeferral;
  if (!value || typeof value !== 'object') return null;
  const code = String(value.code || value.reason || 'target_not_ready');
  const reason = String(value.reason || code);
  return {
    code,
    reason,
    message: String(value.message || error.message || reason),
    ...retryPolicy(value),
  };
}

function mayResumeStoredQueueSend({ source, resultReason, recoveredDeferredAdmission } = {}) {
  // The recovery bit is supplied through a server-private Symbol after the
  // persisted queue/turn reconciliation proves admission never occurred.
  if (source !== 'queue') return false;
  return resultReason === 'history_deferred_queued' || recoveredDeferredAdmission === true;
}

module.exports = {
  QUEUE_SEND_DEFERRED,
  deferQueueSend,
  mayResumeStoredQueueSend,
  queueSendDeferral,
};
