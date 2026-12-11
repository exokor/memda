'use strict';

// The receipt
// COMPLETER. A phone command whose receipt is stuck at `reserved`/`unknown` (a restart mid-command,
// or a lost answer) must never answer "unresolved" forever (a widely cited engineering write-up). Within
// SETTLE_DEADLINE_MS of the receipt's created_at the server settles it from the one piece of
// durable evidence it has — the submission ledger row for the same id — and writes a final, stamped
// result onto the receipt. Two callers share this ONE function:
//
//   * the coordinator's replay branch (lib/remote-command-coordinator.js), so a phone
//     `Check delivery` settles on the spot, and
//   * the boot sweep `settleStaleRemoteCommandReceipts` (server/init/05.js), so a stale receipt is
//     settled with NO replay at all, BEFORE the orphan sweep rewrites its pending submission to
//     `needs_attention` / `orphaned_restart` (which would destroy the evidence).
//
// The settle rule is exactly the table:
//   session.send_message: none | 'received'                                   → not delivered, effect none, 'not_dispatched'
//                         'typed_to_pty' | 'enter_sent'                       → not delivered, effect partial, 'typed_not_sent'
//                         'observing' | accepted | 'launched_with_prompt'     → delivered
//                         'blocked' | 'failed' | 'needs_attention'            → not delivered, effect from the row's
//                                                                               last_error registry spec, else
//                                                                               restart_mid_command / unknown
//   any other phone action                                                      → not delivered, effect unknown, 'restart_mid_command'
//
// The ROOT_PROMPT / ROOT_DELIVERY / CARRIED_INPUT receipts are NEVER settled here — the root
// prompt flow reconciles its own (lib/root-prompt-flow.js#reconcileMissingMarkers). The gate is the
// receipt's action, applied by both callers (the coordinator skips them before it even reads the age;
// the sweep skips them per row).

const { specFor, SETTLE_DEADLINE_MS } = require('../public/js/core/remote-outcome-codes');
const store = require('./remote-command-store');
const relayStore = require('./remote-relay-store');
const { CARRIED_INPUT_ACTION, ROOT_PROMPT_ACTION, ROOT_DELIVERY_ACTION } = require('./remote-command-purpose');

const SEND_MESSAGE_ACTION = 'session.send_message';

// The submission statuses, split by the input effect they prove.
const ACCEPTED_STATUSES = new Set([
  'accepted_by_terminal', 'durable_user_message_seen', 'response_started', 'queued_by_agent',
]);
const PARTIAL_STATUSES = new Set(['typed_to_pty', 'enter_sent']);
const DELIVERED_STATUSES = new Set(['observing', 'launched_with_prompt']);
const FAILED_STATUSES = new Set(['blocked', 'failed', 'needs_attention']);

// Plain English for the three codes this module mints (a raw code is never shown on its own).
const NOT_DISPATCHED_MESSAGE = 'CTM restarted before this was sent. Nothing was typed.';
const TYPED_NOT_SENT_MESSAGE = "Typed into the terminal but not sent. The text is in the terminal's input.";
const RESTART_MID_COMMAND_MESSAGE = 'CTM restarted while running this command. Open the session to see its current state.';

// Receipts the root prompt flow owns; the completer must never touch them.
const SETTLE_EXCLUDED_ACTIONS = Object.freeze(new Set([ROOT_PROMPT_ACTION, ROOT_DELIVERY_ACTION, CARRIED_INPUT_ACTION]));

function isExcludedAction(action) {
  return SETTLE_EXCLUDED_ACTIONS.has(action);
}

function notDelivered(action, error, message, effect) {
  return Object.freeze({
    ok: false,
    type: action,
    result: Object.freeze({ ok: false, error, message, input_effect: effect }),
  });
}

function delivered(action) {
  return Object.freeze({
    ok: true,
    type: action,
    result: Object.freeze({ ok: true, delivered: true, message: '' }),
  });
}

/**
 * The settle verdict for one stale receipt, as a wrapped final result ready for the receipt
 * store's `completeRemoteCommand` / the runtime's outcome stamp. Pure: it reads only its arguments.
 *
 * @param {{ action?: string, commandId?: string, submission?: object|null }} input
 * @returns {{ ok: boolean, type: string, result: object }}
 */
function settleStaleReceipt({ action, commandId, submission } = {}) {
  const type = typeof action === 'string' && action ? action : String(action == null ? '' : action);
  if (type !== SEND_MESSAGE_ACTION) {
    return notDelivered(type, 'restart_mid_command', RESTART_MID_COMMAND_MESSAGE, 'unknown');
  }
  const status = submission && typeof submission.status === 'string' ? submission.status : '';
  if (!submission || status === '' || status === 'received') {
    return notDelivered(type, 'not_dispatched', NOT_DISPATCHED_MESSAGE, 'none');
  }
  if (PARTIAL_STATUSES.has(status)) {
    return notDelivered(type, 'typed_not_sent', TYPED_NOT_SENT_MESSAGE, 'partial');
  }
  if (DELIVERED_STATUSES.has(status) || ACCEPTED_STATUSES.has(status)) {
    return delivered(type);
  }
  if (FAILED_STATUSES.has(status)) {
    const lastError = typeof submission.last_error === 'string' ? submission.last_error : '';
    const spec = lastError ? specFor(lastError) : null;
    if (spec) return notDelivered(type, lastError, spec.fallback, spec.effect);
    return notDelivered(type, 'restart_mid_command', RESTART_MID_COMMAND_MESSAGE, 'unknown');
  }
  // A status this build does not recognise proves nothing about the input.
  return notDelivered(type, 'restart_mid_command', RESTART_MID_COMMAND_MESSAGE, 'unknown');
}

function receiptEntry(row) {
  return {
    namespaceHash: row.namespace_hash,
    commandId: row.command_id,
    instanceId: row.instance_id,
    action: row.action,
    sessionId: row.session_id,
    payloadHash: row.payload_hash,
    claimNonce: row.claim_nonce,
  };
}

function resolveNow(now) {
  if (typeof now === 'function') {
    const value = now();
    return Number.isFinite(value) ? value : Date.now();
  }
  return Number.isFinite(now) ? now : Date.now();
}

/**
 * Boot sweep: settle EVERY receipt left `reserved`/`unknown` and older than
 * `olderThanMs`, with no replay needed. MUST run before the orphan sweep
 * (`remote-relay-store.js#expireOrphanedSubmissions`) so it reads the submission's true pending
 * status, not its post-orphan `needs_attention`/`orphaned_restart` rewrite.
 *
 * @returns {Array<object>} the store's `completeRemoteCommand` results for the rows it settled.
 */
function settleStaleRemoteCommandReceipts(db, options = {}) {
  const at = resolveNow(options.now);
  const olderThanMs = Math.max(1, Number(options.olderThanMs || SETTLE_DEADLINE_MS) || SETTLE_DEADLINE_MS);
  const cutoff = at - olderThanMs;
  // An explicit CTM_DB_DOMAIN_SPLIT=0 boot never stamps v18, so the v47 receipt table is never
  // created there. A table that does not exist holds no stale receipt: settle nothing instead of
  // throwing, which crashed boot (server/init/05.js) on every such instance.
  if (!db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='ctm_remote_command_receipts'").get()) return [];
  const rows = db.prepare(`
    SELECT * FROM ctm_remote_command_receipts
    WHERE state IN ('reserved', 'unknown') AND created_at <= ?
    ORDER BY created_at ASC, receipt_id ASC
  `).all(cutoff);
  const settled = [];
  for (const row of rows) {
    // Never settle the receipts the root prompt flow reconciles itself.
    if (isExcludedAction(row.action)) continue;
    let submission = null;
    try { submission = relayStore.getRemoteSubmission(db, row.command_id); } catch { submission = null; }
    const wrapped = settleStaleReceipt({ action: row.action, commandId: row.command_id, submission });
    try {
      const saved = store.completeRemoteCommand(db, receiptEntry(row), wrapped, at);
      if (saved && saved.state === 'completed') settled.push(saved);
    } catch {
      // Expected: a concurrently completed row, or a row a later migration rewrote — the next sweep
      // (or the replay) settles it. A boot sweep must never throw and abort the rest of boot.
    }
  }
  return settled;
}

module.exports = {
  settleStaleReceipt,
  settleStaleRemoteCommandReceipts,
  isExcludedAction,
  SETTLE_EXCLUDED_ACTIONS,
};
