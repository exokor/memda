'use strict';

// v81: the CTM
// prompt-PROVENANCE table — one row per prompt delivered through the CTM web/ws submit path,
// recording WHO sent it and FROM WHERE (the local door verdict, an honoured relay stamp and a
// label). It is a SIBLING of the prompt-origin journal (ctm_prompt_origins), NOT a change to it:
// it keeps the journal's two-frame custody proof and replica-custody contracts untouched, and the
// two tables join on (ctm_session_id, text_sha256, submission_id).
//
// NO PROMPT TEXT IS STORED HERE. `text_sha256` is the SAME content hash form as ctm_prompt_origins
// (packages/shared/agent-memory-source.js#sourceTextSha256), so a provenance row can never leak prompt
// content.
//
// DOMAIN 'core' (lib/db-domain-tables.js): small, ultra-hot control rows written beside the
// ctm_sessions identity they name, in the same core file — the v62-prompt-origin pattern.
//
// NUMBERING (report). This module takes the next free core
// ladder version 81. The CTM numbered ladder is FROZEN at v64 for this release line
// (packages/shared/release-schema.json `domains.ctm.versions`), so — exactly like v65..v80 — this module is
// ENSURE-ONLY: its one caller is the boot ensures catalog (db/parts/05-migrate-to.js
// `_bootEnsuresCatalog()`), which runs on the flip-aware core handle after the ladder. Idempotence is
// by construction (every statement is IF NOT EXISTS), so a re-run writes nothing and the DDL text is
// identical for a fresh install, a migrated install and an ensure-only caller.
//
// ORDINARY ROWID TABLE ON PURPOSE (core-domain contract): lib/domain-split-migration.js copies the
// extractable core-domain tables by selecting rowid AS __rowid and re-inserting it, which is only
// legal on a rowid table — the TEXT PRIMARY KEY below is not WITHOUT ROWID.

const PROMPT_PROVENANCE_DDL = `
    CREATE TABLE IF NOT EXISTS ctm_prompt_provenance (
      provenance_id      TEXT PRIMARY KEY,
      ctm_session_id     TEXT NOT NULL,
      submission_id      TEXT,
      text_sha256        TEXT,
      delivered_at_ms    INTEGER NOT NULL,
      delivery_path      TEXT NOT NULL CHECK (delivery_path IN ('ws-submit','ws-input','phone-forward','queue',
                           'program-event','session-ask','runtime-api','other')),
      local_actor        TEXT NOT NULL,
      local_source       TEXT NOT NULL,
      claimed_actor      TEXT,
      claimed_source     TEXT,
      surface_kind       TEXT CHECK (surface_kind IS NULL OR surface_kind IN ('web','phone','tablet')),
      surface_machine_id TEXT,
      surface_id         TEXT,
      device_id          TEXT,
      attested_by        TEXT,
      attestation        TEXT NOT NULL CHECK (attestation IN ('local','direct','relayed','none')),
      hops_json          TEXT,
      queued             INTEGER NOT NULL DEFAULT 0 CHECK (queued IN (0,1)),
      label              TEXT NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS ctm_prompt_provenance_session_at ON ctm_prompt_provenance (ctm_session_id, delivered_at_ms);
`;

// The idempotent schema ensure. Called by the boot ensures catalog (db/parts/05-migrate-to.js), so a
// database that never replayed a numbered ladder step still has the table its writer stamps.
function ensurePromptProvenanceSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  db.exec(PROMPT_PROVENANCE_DDL);
  return db;
}

module.exports = { ensurePromptProvenanceSchema, PROMPT_PROVENANCE_DDL };
