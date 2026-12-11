'use strict';

// Schema-only boot ensure: route the ledger to the same domain as its draft/cancellation arbiter.
function ensureTerminalDraftDeliveryLedgerSchema(ensureTableSchema) {
  ensureTableSchema('terminal_draft_delivery_ledger', `
    CREATE TABLE IF NOT EXISTS terminal_draft_delivery_ledger (
      attachment_id TEXT NOT NULL, attempt_id TEXT NOT NULL, session_id TEXT NOT NULL,
      request_id TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL CHECK(revision > 0),
      image_id INTEGER, working_path TEXT NOT NULL DEFAULT '', grant_nonce TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN
        ('admitted','withdrawn','posted_unproven','write_confirmed','write_failed')),
      granted_at_ms INTEGER NOT NULL CHECK(granted_at_ms >= 0),
      posted_at_ms INTEGER NOT NULL DEFAULT 0 CHECK(posted_at_ms >= 0),
      settled_at_ms INTEGER NOT NULL DEFAULT 0 CHECK(settled_at_ms >= 0),
      PRIMARY KEY(attachment_id, attempt_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_terminal_draft_delivery_ledger_request
      ON terminal_draft_delivery_ledger(session_id, request_id, state);
    CREATE INDEX IF NOT EXISTS idx_terminal_draft_delivery_ledger_attachment
      ON terminal_draft_delivery_ledger(attachment_id, state);
  `);
}

module.exports = { ensureTerminalDraftDeliveryLedgerSchema };
