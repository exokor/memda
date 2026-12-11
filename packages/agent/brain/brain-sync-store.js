'use strict';

// The storage-layer half of brain sync (no DDL here — that is
// brain/schema.js / brain/brain-sync-v2-schema.js). The v1 outbox transport is retired;
// what remains is the replicated-row reader and the v2 clock host-local helpers.
// Everything that reads a replicated ROW lives in this module so that raw SQL against the
// replicated tables stays in the storage layer (tests/knowledge-read-bounds.test.js).

const REPLICATED_TABLES = Object.freeze(['memories', 'knowledge', 'entities', 'people']);

// Memory SOURCES whose rows
// are a per-host index rather than shared content. `skill_reference` is one row per skill installed
// on THIS machine (loops/brain-custom-writes.js; skills/claude-code-reader.js), so it is host-local
// by construction: it is never captured, never applied, never in the digest and
// never taken from a join snapshot. Every one of those rules reads this constant — no other
// file spells the source for sync purposes (same premise as CouchDB `_local` documents).
const HOST_LOCAL_MEMORY_SOURCES = Object.freeze(['skill_reference']);

function isHostLocalMemorySource(source) {
  return HOST_LOCAL_MEMORY_SOURCES.includes(String(source ?? ''));
}

function _assertTable(table) {
  if (!REPLICATED_TABLES.includes(table)) throw new Error(`brain-sync-store: not a replicated table: ${table}`);
}

// The live row as the peer should receive it, or null when it is gone (the reader then ships a
// delete). Identifiers never come from a peer: the table is one of four literals.
function readReplicatedRow(db, table, id) {
  _assertTable(table);
  return db.prepare(`SELECT * FROM "${table}" WHERE id = ?`).get(id) || null;
}

function knowledgeRowExists(db, id) {
  return !!db.prepare('SELECT 1 AS hit FROM knowledge WHERE id = ?').get(id);
}

// This brain's own instance id — the value the capture trigger cannot stamp cheaply ('' in
// brain_row_clock means "this host"). Same precedence as
// lib/brain-host-identity.js: the kv identity record, then the owner table.
function localBrainInstanceId(db) {
  try {
    const row = db.prepare(`
      SELECT COALESCE(
        (SELECT CASE WHEN json_valid(value) THEN json_extract(value, '$.instanceId') END
           FROM kv_store WHERE key = 'brain_instance_identity'),
        (SELECT value FROM owner WHERE key = 'instance_id'),
        '') AS id
    `).get();
    return String(row?.id || '');
  } catch {
    return ''; // REPORT: a brain without kv_store/owner yet (bootstrap) has no identity to stamp; '' stays "this host"
  }
}

// The CLOCK seed walk — the v2 replacement for v1's history
// backfill (that walk is deleted). It exists because a row whose clock row is missing
// (written before the v2 triggers, or before this host knew its own instance id) is not
// ADDRESSABLE — a peer asks "everything from origin X after seq N" and never learns it exists.
// One clock row per replicated row, bounded page per call, host-local cursor in kv_store, one
// transaction per call. Nothing here fires a capture trigger — brain_row_clock,
// brain_local_seq, brain_vv and kv_store carry none — so the sentinel is not needed either.
const CLOCK_SEED_KEY = 'brain_sync.clock_seed';
// History loses to any real captured edit (LWW compares the clock first); two seeds of the
// same id on two hosts tiebreak deterministically by origin id. Shared with the seed walk.
const BACKFILL_CLOCK = '1970-01-01T00:00:00.000Z';
// entities, people, knowledge, memories; knowledge walks rowid DESCENDING, because every
// superseded_by target has a higher rowid than the row pointing at it.
const CLOCK_SEED_ORDER = Object.freeze(['entities', 'people', 'knowledge', 'memories']);
const CLOCK_SEED_DESCENDING = new Set(['knowledge']);

// Read side (and the job's own no-op check): where the walk is, and whether it is over.
function clockSeedState(db) {
  const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(CLOCK_SEED_KEY);
  let parsed = {};
  if (row && row.value) {
    try {
      parsed = JSON.parse(row.value) || {};
    } catch {
      parsed = {}; // HANDLE: a corrupt cursor restarts the walk from the top — every re-seed is idempotent (ON CONFLICT DO NOTHING)
    }
  }
  return {
    done: parsed.done === true,
    table: CLOCK_SEED_ORDER.includes(parsed.table) ? parsed.table : CLOCK_SEED_ORDER[0],
    after: Number.isInteger(parsed.after) ? parsed.after : null,
  };
}

function _writeClockSeedState(db, state) {
  db.prepare(`
    INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(CLOCK_SEED_KEY, JSON.stringify(state));
}

// The same self-initialising counter the capture triggers use, so a seed and a live write can
// never mint the same seq for two different rows.
function _nextLocalSeq(db) {
  db.prepare(`
    INSERT INTO brain_local_seq (id, next_seq) VALUES (1, 1)
    ON CONFLICT(id) DO UPDATE SET next_seq = next_seq + 1
  `).run();
  return Number(db.prepare('SELECT next_seq FROM brain_local_seq WHERE id = 1').get().next_seq);
}

function _bumpLocalVv(db, originInstanceId, seq) {
  if (!(seq > 0)) return;
  db.prepare(`
    INSERT INTO brain_vv (origin_instance_id, max_seq) VALUES (?, ?)
    ON CONFLICT(origin_instance_id) DO UPDATE SET max_seq = MAX(max_seq, excluded.max_seq)
  `).run(originInstanceId, seq);
}

// Up to `limit` rows of one replicated table that have NO clock row, in walk order.
function _clockSeedRows(db, table, after, limit) {
  const missing = `NOT EXISTS (SELECT 1 FROM brain_row_clock c WHERE c.table_name = '${table}' AND c.row_id = t.id)`;
  if (CLOCK_SEED_DESCENDING.has(table)) {
    return db.prepare(`SELECT t.rowid AS rid, t.id AS id FROM "${table}" t WHERE ${missing} AND t.rowid < ? ORDER BY t.rowid DESC LIMIT ?`)
      .all(after == null ? Number.MAX_SAFE_INTEGER : after, limit);
  }
  return db.prepare(`SELECT t.rowid AS rid, t.id AS id FROM "${table}" t WHERE ${missing} AND t.rowid > ? ORDER BY t.rowid ASC LIMIT ?`)
    .all(after == null ? 0 : after, limit);
}

// The v1 clock rows still carry '' ("this host") and often seq 0. Adopt them: once the origin is
// the local id the row is addressable, and the ones that already have a seq keep it (only a 0
// gets a fresh one). Bounded by the caller's budget, and resumable for free — an adopted row no
// longer matches `origin_instance_id = ''`, so the next call continues where this one stopped.
function _adoptUnknownOriginPage(db, localId, budget) {
  const select = db.prepare(`
    SELECT row_id AS rowId, origin_seq AS originSeq FROM brain_row_clock
    WHERE table_name = ? AND origin_instance_id = '' ORDER BY rowid ASC LIMIT ?
  `);
  const adopt = db.prepare('UPDATE brain_row_clock SET origin_instance_id = ?, origin_seq = ? WHERE table_name = ? AND row_id = ?');
  let adopted = 0;
  let maxSeq = 0;
  for (const table of REPLICATED_TABLES) {
    if (adopted >= budget) break;
    for (const row of select.all(table, budget - adopted)) {
      const seq = Number(row.originSeq) > 0 ? Number(row.originSeq) : _nextLocalSeq(db);
      adopt.run(localId, seq, table, row.rowId);
      maxSeq = Math.max(maxSeq, seq);
      adopted += 1;
    }
  }
  _bumpLocalVv(db, localId, maxSeq);
  return adopted;
}

// One bounded, resumable page of the clock seed walk. `limit` is the row budget for the WHOLE
// call (adoptions and seeds together), so a caller can bound the work it is about to do —
// job-driven, never boot-driven.
function seedClockPage(db, { limit = 2000 } = {}) {
  const budget = Math.max(0, Math.floor(Number(limit) || 0));
  const state = clockSeedState(db);
  const localId = localBrainInstanceId(db);
  // No identity yet: nothing can be addressed, and guessing one would fork this host's seq
  // space. The job stays pending (done: false) until the boot write lands.
  if (!localId) {
    return { seeded: 0, rewritten: 0, done: false, table: state.table, reason: 'identity_unknown' };
  }
  if (state.done || budget === 0) return { seeded: 0, rewritten: 0, done: state.done, table: state.table };

  const stamp = db.prepare(`
    INSERT INTO brain_row_clock (table_name, row_id, updated_at, origin_instance_id, origin_seq, deleted)
    VALUES (?, ?, ?, ?, ?, 0)
    ON CONFLICT(table_name, row_id) DO NOTHING
  `);
  let seeded = 0;
  let rewritten = 0;
  let table = state.table;
  let after = state.after;
  let done = false;
  db.transaction(() => {
    rewritten = _adoptUnknownOriginPage(db, localId, budget);
    let remaining = budget - rewritten;
    let index = Math.max(0, CLOCK_SEED_ORDER.indexOf(table));
    let maxSeq = 0;
    while (remaining > 0 && index < CLOCK_SEED_ORDER.length) {
      table = CLOCK_SEED_ORDER[index];
      const requested = remaining;
      const rows = _clockSeedRows(db, table, after, requested);
      for (const row of rows) {
        after = Number(row.rid);
        remaining -= 1;
        if (row.id == null || row.id === '') continue; // a rowid with no id is unreachable by a peer; the cursor still moves past it
        const seq = _nextLocalSeq(db);
        stamp.run(table, String(row.id), BACKFILL_CLOCK, localId, seq);
        maxSeq = Math.max(maxSeq, seq);
        seeded += 1;
      }
      if (rows.length < requested) {
        index += 1;
        after = null;
      }
    }
    done = index >= CLOCK_SEED_ORDER.length;
    _bumpLocalVv(db, localId, maxSeq);
    _writeClockSeedState(db, { table, after: done ? null : after, done });
  }).immediate();
  return { seeded, rewritten, done, table };
}

module.exports = {
  REPLICATED_TABLES,
  HOST_LOCAL_MEMORY_SOURCES,
  isHostLocalMemorySource,
  BACKFILL_CLOCK,
  CLOCK_SEED_KEY,
  CLOCK_SEED_ORDER,
  readReplicatedRow,
  knowledgeRowExists,
  localBrainInstanceId,
  clockSeedState,
  seedClockPage,
};
