'use strict';

/*
 * CTM's compatibility wrapper for the SHARED pure source binder.
 *
 * The algorithm (and its whole TCB) lives in `packages/shared/agent-memory-source-binding.js`, so Memda can run
 * exactly the same rules without importing a CTM lib module. This file keeps the historical CTM import
 * path and its five names working: it is a re-export, never a second copy, and it adds no behaviour of
 * its own (no database, no filesystem, no clock, no process state).
 */

const {
  encodeSourceFence,
  parseSourceFence,
  bindPromptOrigins,
  validateStoredSourceAuthority,
  readBoundSourceAuthority,
} = require('@memda/shared/agent-memory-source-binding');

module.exports = {
  encodeSourceFence,
  parseSourceFence,
  bindPromptOrigins,
  validateStoredSourceAuthority,
  readBoundSourceAuthority,
};
