'use strict';

const MAX_ERROR_CODE_CHARS = 64;
const MAX_CLEANUP_MESSAGE_CHARS = 240;

function _safeErrorCode(value) {
  const code = String(value || '').slice(0, MAX_ERROR_CODE_CHARS);
  return /^[A-Za-z0-9_.:-]+$/.test(code) ? code : '';
}

function serializeCleanupError(error) {
  if (!error) return undefined;
  const code = _safeErrorCode(error.code);
  const message = `secondary cleanup failed${code ? ` (${code})` : ''}`
    .slice(0, MAX_CLEANUP_MESSAGE_CHARS);
  return {
    message,
    code: code || undefined,
  };
}

function hydrateCleanupError(value) {
  const serialized = serializeCleanupError(value);
  if (!serialized) return undefined;
  const error = new Error(serialized.message);
  if (serialized.code) error.code = serialized.code;
  return error;
}

module.exports = {
  MAX_CLEANUP_MESSAGE_CHARS,
  hydrateCleanupError,
  serializeCleanupError,
};
