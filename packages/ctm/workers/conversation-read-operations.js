'use strict';

/*
 * The conversation read operations of the read-pool worker, in ONE closed dispatch helper so that
 * workers/read-pool-worker.js::_runOp stays under its own function-size budget.
 *
 * This is a PURE mechanical move of four existing `case` blocks — `ctmConversationChanges`,
 * `ctmConversationItems` (the one-transcript-ingestor change feed / bootstrap snapshot) and the
 * two provenance reads `resolvePromptOriginAuthorities` / `resolveSourceBoundAuthority`. The
 * ops, arguments, domain routing and return values are unchanged:
 *   - the conversation feed reads the BASE firehose file through `readonlyDb`;
 *   - the provenance reads use `readonlyRoutedDb` because both the conversation item (firehose) and
 *     the origin journal (core) are reached through one ROUTED read-only handle.
 * `readonlyDb`, `readonlyRoutedDb` and `transferJson` are injected by the caller so the worker keeps
 * ownership of handle lifecycle, task-liveness/cancellation (`_assertTaskLive`) and result transfer.
 * Dispatch is closed to exactly those four ops: any other op is a programming error, never a silent
 * `undefined`.
 */

function runConversationReadOperation(op, payload, { readonlyDb, readonlyRoutedDb, transferJson } = {}) {
  switch (op) {
    // Conversation change feed: one page of change events /
    // bootstrap snapshot items. Pure reads over the firehose file (base handle — firehose never
    // flips), re-running the same pure module as the main-thread fallback → result parity by
    // construction.
    case 'ctmConversationChanges':
    case 'ctmConversationItems': {
      const feed = require('../lib/conversation-change-feed');
      const args = (payload && payload.args) || {};
      const conn = readonlyDb(payload.dbPath);
      if (op === 'ctmConversationChanges') return transferJson(feed.readConversationChanges(conn, args));
      return transferJson(feed.readConversationItemsSnapshot(conn, args));
    }

    // The provenance authority resolver for a bounded feed batch from the CTM prompt-origin journal.
    // ROUTED read
    // (both tables are domain core, so core.db after the flip) via a read-only handle; the module is
    // the SAME pure resolver the unit tests exercise, and it is the only storage-touching half.
    case 'resolvePromptOriginAuthorities': {
      const originRead = require('../lib/prompt-origin-read');
      return transferJson(originRead.resolvePromptOriginAuthoritiesFromStore(
        readonlyRoutedDb(payload.dbPath),
        (payload && payload.args) || {},
      ));
    }

    // The durable source-bound authority lookup. Reads the conversation
    // item (firehose: the base file), its placement, the CTM agent_sessions mapping and the immutable
    // journal binding (core: core.db) through ONE routed read-only handle.
    case 'resolveSourceBoundAuthority': {
      const originRead = require('../lib/prompt-origin-read');
      return transferJson(originRead.resolveSourceBoundAuthorityFromStore(
        readonlyRoutedDb(payload.dbPath),
        (payload && payload.args) || {},
      ));
    }

    default: {
      const error = new Error(`Unknown conversation read operation: ${op}`);
      error.code = 'CTM_READ_POOL_CONVERSATION_OP_UNKNOWN';
      throw error;
    }
  }
}

module.exports = { runConversationReadOperation };
