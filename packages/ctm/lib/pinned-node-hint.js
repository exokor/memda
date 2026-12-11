'use strict';

// Shared classifier + message for the "wrong Node ABI" failure
// mode a bin/ CLI hits when better-sqlite3 (or any other native addon) was built against a
// different NODE_MODULE_VERSION than the `node` currently on PATH. Both
// bin/activation-payload-report.js and bin/memory-census.js print this same actionable hint
// instead of letting the raw native-load stack trace reach the user.

function isNodeAbiMismatchError(error) {
  if (!error) return false;
  if (error.code === 'ERR_DLOPEN_FAILED') return true;
  return /NODE_MODULE_VERSION/i.test(String(error.message || ''));
}

function pinnedNodeHintMessage(toolLabel) {
  return `[${toolLabel}] a native module failed to load (Node ABI mismatch).\n`
    + 'Run with PATH="$HOME/.memda/notarized-node/bin:$PATH"';
}

module.exports = { isNodeAbiMismatchError, pinnedNodeHintMessage };
