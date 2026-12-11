'use strict';

// Per-million rate canonicalization for the brain.
// One write-side helper for the upsert choke points
// and the migration-80 repair of rates already stored with float noise
// (e.g. 0.19999999999999998 for 0.2).

const { canonicalRateNumber } = require('@memda/shared/usage-pricing');

const COST_COLUMNS = ['cost_per_1m_input', 'cost_per_1m_output', 'cost_per_1m_cache_read', 'cost_per_1m_cache_write'];

/** null for absent/non-finite; canonical number otherwise (a negative, which canonicalRate rejects, passes through unchanged). */
function canonicalRateOrNull(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  try {
    return canonicalRateNumber(n);
  } catch (_) { /* expected: negative rate is not canonicalizable; keep the caller's value as before */
    return n;
  }
}

function canonicalizeTable(db, table) {
  const exists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  if (!exists) return 0;
  const rows = db.prepare(`SELECT rowid AS rid, ${COST_COLUMNS.join(', ')} FROM ${table}`).all();
  let changedRows = 0;
  for (const row of rows) {
    const sets = [];
    const values = [];
    for (const col of COST_COLUMNS) {
      if (row[col] == null) continue;
      const next = canonicalRateOrNull(row[col]);
      if (next != null && next !== row[col]) { sets.push(`${col} = ?`); values.push(next); }
    }
    if (!sets.length) continue;
    db.prepare(`UPDATE ${table} SET ${sets.join(', ')} WHERE rowid = ?`).run(...values, row.rid);
    changedRows++;
  }
  return changedRows;
}

/** Migration 80: rewrite noisy stored rates to canonical; leaves updated_at alone; idempotent. */
function canonicalizeStoredRates(db) {
  const counts = { model_facts: 0, model_registry: 0 };
  db.transaction(() => {
    counts.model_facts = canonicalizeTable(db, 'model_facts');
    counts.model_registry = canonicalizeTable(db, 'model_registry');
  })();
  console.error(`[migration 80] canonicalized stored per-million rates: model_facts ${counts.model_facts}, model_registry ${counts.model_registry}`);
  return counts;
}

module.exports = { canonicalizeStoredRates, canonicalRateOrNull };
