'use strict';

// v82: the
// owner-PRESENCE persistence tables — the durable half of the pure in-memory model
// (lib/owner-presence.js), so a restart can still answer "the owner was last active on <machine>'s
// <kind> N min ago" instead of starting from "No owner surface known.".
//
// TWO TABLES, both CORE (`lib/db-domain-tables.js`), beside the presence's own identity (ctm_sessions)
// — the v81-prompt-provenance pattern:
//   * owner_presence_surfaces — THIS machine's surfaces. One row per surface id (the ws clientId),
//     carrying its last persisted state and the wall-clock ms of its last owner input/update. Because
//     the row is written and read by the SAME machine, its absolute timestamps stay meaningful across
//     a restart (the clock is the machine's own) — this is the ONE spot the clock-free rule does not
//     reach, and only for the local surface list.
//   * owner_presence_origins — REMOTE origin summaries. One row per (origin instance, surface). The
//     wire carries AGES, so the receiver DERIVES the absolute `last_input_at_ms` from its own receipt
//     clock at write time (`receivedAtMs - (inputAgeMs + heldMs)`); the restored row therefore renders
//     with the same true age it had when it was last heard, on the machine that heard it.
//
// NO PROMPT TEXT, URL, TITLE OR IP. The only identity columns are the pool's own instance ids
// and display names, the surface's opaque ws clientId and its closed-vocabulary kind/door/state.
//
// DOMAIN 'core' (lib/db-domain-tables.js): small, ultra-hot control rows written beside the session
// identity they describe, from the core owner worker.
//
// NUMBERING (report). This module takes the next free core
// ladder version 82. The CTM numbered ladder is FROZEN at v64 for this release line
// (packages/shared/release-schema.json `domains.ctm.versions`), so — exactly like v65..v81 — this module is
// ENSURE-ONLY: its caller is the boot ensures catalog (db/parts/05-migrate-to.js
// `_bootEnsuresCatalog()`), which runs on the flip-aware core handle after the ladder. Idempotence is
// by construction (every statement is IF NOT EXISTS), so a re-run writes nothing and the DDL text is
// identical for a fresh install, a migrated install and an ensure-only caller.
//
// ORDINARY ROWID TABLES ON PURPOSE (core-domain contract): lib/domain-split-migration.js copies the
// extractable core-domain tables by selecting rowid AS __rowid and re-inserting it, which is only
// legal on a rowid table. `owner_presence_origins`' composite TEXT PRIMARY KEY is an ordinary
// constraint on a rowid table (no WITHOUT ROWID), so it copies the same way.

const OWNER_PRESENCE_DDL = `
    CREATE TABLE IF NOT EXISTS owner_presence_surfaces (
      surface_id            TEXT PRIMARY KEY,
      machine_instance_id   TEXT,
      machine_display_name  TEXT,
      kind                  TEXT NOT NULL CHECK (kind IN ('web','phone','tablet')),
      door                  TEXT NOT NULL CHECK (door IN ('loopback','owner-session','device-token')),
      state                 TEXT NOT NULL CHECK (state IN ('active','idle','away','gone')),
      last_input_at_ms      INTEGER,
      updated_at_ms         INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS owner_presence_origins (
      origin_instance_id    TEXT NOT NULL,
      surface_id            TEXT NOT NULL,
      machine_display_name  TEXT,
      kind                  TEXT NOT NULL CHECK (kind IN ('web','phone','tablet')),
      door                  TEXT NOT NULL CHECK (door IN ('loopback','owner-session','device-token')),
      state                 TEXT NOT NULL CHECK (state IN ('active','idle','away','gone')),
      last_input_at_ms      INTEGER,
      last_heard_at_ms      INTEGER,
      updated_at_ms         INTEGER NOT NULL,
      PRIMARY KEY (origin_instance_id, surface_id)
    ) STRICT;
`;

// The idempotent schema ensure. Called by the boot ensures catalog (db/parts/05-migrate-to.js), so a
// database that never replayed a numbered ladder step still has the tables its persist op stamps.
function ensureOwnerPresenceSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  db.exec(OWNER_PRESENCE_DDL);
  return db;
}

module.exports = { ensureOwnerPresenceSchema, OWNER_PRESENCE_DDL };
