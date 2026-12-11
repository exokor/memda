'use strict';

// OWNER HALF: the linear CTM HISTORY JOURNAL — five ensure-only tables that give the population feed
// its OWN typed sequence instead of the legacy global `sync_outbox.seq`.
//
// WHY A NEW PROTOCOL AT ALL (the census's two findings). (1) The legacy global outbox sequence is
// shared by every source the box ever received from, so a receiver cannot filter "holes that belong
// to somebody else" out of a strict-contiguity check — one foreign gap would stall an unrelated
// source. (2) A `received` row is not re-emitted, so a snapshot cannot be reconstructed from the
// feed. This module therefore gives every (pool, SOURCE instance) its own dense, hole-free
// `source_seq`, plus exactly ONE primary fanout sequence per pool.
//
// WHY AN ENSURE-ONLY MODULE (no ladder step). The CTM migration ladder is frozen; this feature ships
// exactly the way v62-session-edit-paths.js / v64-program-store.js / lib/migrations/hub-role.js do:
// the DDL lives in lib/migrations/** (the sanctioned home for DDL outside the runner —
// lint/ddl-outside-runner.config.json), this file is a SCHEMA_SOURCE_FILE
// (lib/db-schema-source-files.js), every table is classified 'core' (lib/db-domain-tables.js), and
// lib/storage/population-history-store.js reaches it on first use through its ensureOnce(), AND db.js's
// `_bootEnsuresCatalog()` runs this same ensure on EVERY boot — schema-only, on `dbFor('population_history_entries')`,
// the flip-aware core handle — so the five tables already exist EMPTY by the time
// `_reconcileDomainSplitClassificationAtBoot()` runs. That ordering matters: a table lazily created (and
// populated) after core flipped is non-empty terminal-phase drift the safe-empty-addition auto-unpark must
// refuse, which parks the domain DOMAIN_SPLIT_CLASSIFICATION_UNSAFE. Still no ladder step, no version
// stamp, no assignment seed: an unconfigured box grows EMPTY tables and nothing else.
//
// NO SECOND PAYLOAD COPY. `population_history_fanout` is an ORDER INDEX: it names the entry by its
// logical keys ((pool_id, source_instance_id, source_seq)) and stores no payload of its own, so the
// fanout cannot drift from the entry it points at. The FK is the structural guarantee of that, and
// UNIQUE(pool_id, source_instance_id, source_seq) makes "the same entry twice in the fanout"
// impossible even for a racing writer.
//
// STRICT IDS ARE A CHECK, NOT PROSE. Every pool_id / CTM instance id column carries the same
// raw-value rule the store enforces (1..160 chars, no whitespace of any kind), so a padded or
// truncated id can never become a silently different namespace — and the store validates the RAW
// value, never a trimmed copy.

// The ID rule, as SQL: non-empty, at most 160 chars, and no space / tab / newline / CR anywhere.
function idCheck(column) {
  return `length(${column}) BETWEEN 1 AND 160`
    + ` AND instr(${column}, ' ') = 0`
    + ` AND instr(${column}, char(9)) = 0`
    + ` AND instr(${column}, char(10)) = 0`
    + ` AND instr(${column}, char(13)) = 0`;
}

const POPULATION_HISTORY_TABLES = Object.freeze([
  'population_history_entries',
  'population_history_sources',
  'population_history_fanout',
  'population_history_replicas',
  'population_history_file_seed',
]);

const POPULATION_HISTORY_DDL = `
    -- The per-source JOURNAL: one immutable row per captured entry, dense from 1 with no holes.
    -- source_seq is allocated by the store as (last_seq + 1) inside the SAME transaction that writes
    -- the row, so a hole is impossible by construction. UNIQUE(pool_id, source_instance_id,
    -- operation_id) is the IDEMPOTENCY KEY: an at-least-once replay of the same operation id is a
    -- retry (identical entry_sha256) or a coded 409 (different body) — never a second row.
    CREATE TABLE IF NOT EXISTS population_history_entries (
      pool_id            TEXT NOT NULL CHECK (${idCheck('pool_id')}),
      source_instance_id TEXT NOT NULL CHECK (${idCheck('source_instance_id')}),
      source_seq         INTEGER NOT NULL CHECK (source_seq > 0),
      operation_id       TEXT NOT NULL,
      entity_type        TEXT NOT NULL,
      entry_sha256       TEXT NOT NULL,
      entry_json         TEXT NOT NULL,
      created_at         INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (pool_id, source_instance_id, source_seq),
      UNIQUE (pool_id, source_instance_id, operation_id)
    );

    -- The per-source CURSOR row: the ONE place a source's high-water mark, its bounded bootstrap
    -- phase/cursor and its retained byte count live. The same table records a LOCALLY allocated
    -- cursor and an ACCEPTED FOREIGN UPLOAD's cursor, and the pool_id in the key is what keeps two
    -- pools from ever sharing a sequence.
    CREATE TABLE IF NOT EXISTS population_history_sources (
      pool_id            TEXT NOT NULL CHECK (${idCheck('pool_id')}),
      source_instance_id TEXT NOT NULL CHECK (${idCheck('source_instance_id')}),
      last_seq           INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
      seed_phase         TEXT NOT NULL DEFAULT 'folders',
      seed_cursor        TEXT NOT NULL DEFAULT '',
      seed_done          INTEGER NOT NULL DEFAULT 0 CHECK (seed_done IN (0, 1)),
      stored_bytes       INTEGER NOT NULL DEFAULT 0 CHECK (stored_bytes >= 0),
      updated_at         INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (pool_id, source_instance_id)
    );

    -- The ONE primary fanout order per pool: fanout_seq is a strict, contiguous, pool-wide sequence
    -- (allocated MAX(fanout_seq) + 1 inside the writer's IMMEDIATE transaction). It carries NO
    -- payload — the entry is addressed by its logical keys, so the two can never disagree.
    CREATE TABLE IF NOT EXISTS population_history_fanout (
      pool_id            TEXT NOT NULL CHECK (${idCheck('pool_id')}),
      fanout_seq         INTEGER NOT NULL CHECK (fanout_seq > 0),
      source_instance_id TEXT NOT NULL CHECK (${idCheck('source_instance_id')}),
      source_seq         INTEGER NOT NULL CHECK (source_seq > 0),
      created_at         INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (pool_id, fanout_seq),
      UNIQUE (pool_id, source_instance_id, source_seq),
      FOREIGN KEY (pool_id, source_instance_id, source_seq)
        REFERENCES population_history_entries (pool_id, source_instance_id, source_seq)
    );

    -- Where a REPLICA (the standby, or an explicit offline reader) got to, per pool. Keyed by the
    -- pool + the PRIMARY it replicated, so a replica row never claims a cursor for a feed that
    -- primary is not writing.
    CREATE TABLE IF NOT EXISTS population_history_replicas (
      pool_id             TEXT NOT NULL CHECK (${idCheck('pool_id')}),
      primary_instance_id TEXT NOT NULL CHECK (${idCheck('primary_instance_id')}),
      last_seq            INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
      updated_at          INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (pool_id, primary_instance_id)
    );

    -- The bounded RAW-FILE bootstrap's work list: exactly one row per (pool, source, session) whose
    -- transcript still has to be copied. A fault is a real state (a failed read is NOT silently
    -- "done") — seed_done only becomes true once no row here is pending or faulted.
    CREATE TABLE IF NOT EXISTS population_history_file_seed (
      pool_id            TEXT NOT NULL CHECK (${idCheck('pool_id')}),
      source_instance_id TEXT NOT NULL CHECK (${idCheck('source_instance_id')}),
      session_id         TEXT NOT NULL,
      state              TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'ok', 'fault')),
      error              TEXT NOT NULL DEFAULT '',
      attempts           INTEGER NOT NULL DEFAULT 0,
      updated_at         INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (pool_id, source_instance_id, session_id)
    );
`;

// Idempotent schema ensure: boot catalog before reconciliation, and store once per handle.
// Every statement is IF NOT EXISTS, so a second call is free.
function ensurePopulationHistorySchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  db.exec(POPULATION_HISTORY_DDL);
  return db;
}

module.exports = { ensurePopulationHistorySchema, POPULATION_HISTORY_DDL, POPULATION_HISTORY_TABLES };
