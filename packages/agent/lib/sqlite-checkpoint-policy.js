'use strict';

function authorizeCheckpoint(mode, context = {}) {
  const normalized = String(mode || 'PASSIVE').toUpperCase();
  if (normalized === 'PASSIVE') return normalized;
  if (normalized === 'TRUNCATE' && context.verifiedQuiet === true && Number(context.pending) === 0) return normalized;
  const error = new Error(`${normalized} checkpoint requires an explicitly verified quiet window`);
  error.code = 'MEMDA_CHECKPOINT_QUIET_WINDOW_REQUIRED';
  throw error;
}

module.exports = { authorizeCheckpoint };
