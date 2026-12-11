'use strict';
const S = require('../state');
const functions1 = require('./01-functions');
const RETIRED_PREFIX = '_retired_split__';
const MAX_SETTIMEOUT_DELAY_MS = 2147483647;



// The converging cutover. Runs as ONE db-owner-worker op. Everything below happens inside a
// single base-file transaction (holding the cross-connection write lock ⇒ source frozen):
//   1. merge-join-reconcile every ordinary flippable table so dest == source exactly;
//   2. rebuild the FTS indexes on dest from the just-reconciled content tables;
//   3. assert row-count parity (ordinary) / index self-consistency (FTS) as a cheap final guard;
//   4. FK-integrity-check the destination (the bulk copy ran with FK enforcement off);
//   5. rename the source tables to _retired_split__* and set the routing flag.
// Any inconsistency THROWS, rolling the base transaction back (no rename, no flag), leaving the
// domain safely pre-flip for a retry. base-resident tables in table_list are never renamed
// (defense in depth beside reconcileEnrolledDomain). Returns {flipped:true, deltas} on success.
function finalizeConvergingCutover(baseDb, destDb, domain, { assertIntegrity = true } = {}) {
  const state = functions1.getDomainSplitState(baseDb, domain);
  if (!state) throw new Error(`domain-split-migration: domain "${domain}" is not enrolled`);
  if (state.phase === 'flipped' || state.phase === 'reclaimed') return { phase: state.phase, already: true, flipped: false };
  if (state.phase !== 'copied' && state.phase !== 'verified') {
    return { phase: state.phase, flipped: false, reason: `not ready to finalize (phase=${state.phase}; must be copied/verified)` };
  }
  const flippable = state.table_list.filter((t) => !S.NEVER_SPLIT_TABLES.has(t));
  const guarded = state.table_list.filter((t) => S.NEVER_SPLIT_TABLES.has(t));
  if (guarded.length) {
    console.warn(`[domain-split] finalize ${domain}: REFUSING to rename ${guarded.length} base-resident table(s) still in table_list: ${guarded.join(',')}`);
  }
  // Reconcile with FK enforcement OFF on the destination — exactly as the bulk copy does, and
  // for the same reason plus one more: INSERT OR REPLACE is a DELETE+INSERT internally, so a
  // replaced parent row would fire ON DELETE CASCADE and wipe its children in another table
  // (observed: replacing parent rows cascade-deleted the matching child rows). Every
  // table's deletes are reconciled explicitly by syncTableDelta, and referential integrity is
  // re-validated by the foreign_key_check below, so cascade-off during the merge is correct.
  // PRAGMA foreign_keys is a no-op inside a transaction, so toggle it here, outside the txn.
  const prevFk = destDb.pragma('foreign_keys', { simple: true });
  if (prevFk) destDb.pragma('foreign_keys = OFF');

  // Fast-cutover gate: most tables have ZERO drift since the bulk copy, but pulling every row
  // through JS to prove that is O(all rows) — ~5s for telemetry's 625k rows, all held under the
  // base write lock. Instead, ATTACH the sibling and let SQLite decide identity in C via a
  // `rowid,* EXCEPT` set-difference (measured ~4-6× faster: 277k-row ctm_runtime_events 590ms vs
  // 2306ms), so the (small, rare) JS merge runs only on tables that actually changed. ATTACH must
  // be OUTSIDE any transaction. Any failure falls back to always-merge — correctness never depends
  // on the gate (a table it wrongly flags "changed" is merged anyway; it can never flag a changed
  // table "identical" because the EXCEPT is a full rowid+content comparison).
  const AUX = '_split_cutover_aux';
  let gateOn = process.env.CTM_DB_DOMAIN_SPLIT_FAST_CUTOVER !== '0';
  if (gateOn) {
    try { baseDb.exec(`ATTACH DATABASE '${String(destDb.name).replace(/'/g, "''")}' AS ${AUX}`); }
    catch (error) {
      S.errorSink.report('gate:attach-failed', error);
      gateOn = false;
    }
  }
  const tableChanged = (table) => {
    if (!gateOn) return true;
    try {
      const row = baseDb.prepare(
        `SELECT EXISTS(SELECT 1 FROM (SELECT rowid,* FROM main."${table}" EXCEPT SELECT rowid,* FROM ${AUX}."${table}")) `
        + `OR EXISTS(SELECT 1 FROM (SELECT rowid,* FROM ${AUX}."${table}" EXCEPT SELECT rowid,* FROM main."${table}")) AS diff`,
      ).get();
      return !!(row && row.diff);
    } catch (error) {
      S.errorSink.report('gate:comparison-failed', error);
      return true;
    } // unsure ⇒ merge (safe)
  };

  const deltas = {};
  const tx = baseDb.transaction(() => {
    // 1. reconcile ordinary tables (source frozen by the enclosing base write-lock transaction)
    for (const table of flippable) {
      if (functions1.isFtsTable(baseDb, table)) continue;
      if (!tableChanged(table)) continue; // identical on both sides — skip the JS merge
      const r = functions1.syncTableDelta(baseDb, destDb, table);
      if (r.inserted || r.replaced || r.deleted) deltas[table] = r;
    }
    // 2. rebuild FTS indexes on dest from the reconciled content tables
    for (const table of flippable) {
      if (functions1.isFtsTable(baseDb, table)) functions1.rebuildFtsIndex(destDb, table);
    }
    // 3. cheap final integrity guard
    if (assertIntegrity) {
      for (const table of flippable) {
        if (functions1.isFtsTable(baseDb, table)) {
          // FTS self-consistency: every content-table row is indexed on the destination.
          const contentTable = require('../../db-domains').FTS_CONTENT_TABLE[table];
          if (contentTable && destDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(contentTable)) {
            const docCount = destDb.prepare(`SELECT COUNT(*) c FROM "${table}"`).get().c;
            const rowCount = destDb.prepare(`SELECT COUNT(*) c FROM "${contentTable}"`).get().c;
            if (docCount !== rowCount) throw new Error(`finalize ${domain}: FTS "${table}" indexed ${docCount} docs but content "${contentTable}" has ${rowCount} rows`);
          }
        } else {
          const sc = baseDb.prepare(`SELECT COUNT(*) c FROM "${table}"`).get().c;
          const dc = destDb.prepare(`SELECT COUNT(*) c FROM "${table}"`).get().c;
          if (sc !== dc) throw new Error(`finalize ${domain}: row-count mismatch on "${table}" (src=${sc} dst=${dc})`);
        }
      }
      // 4. destination FK integrity (bulk copy ran FK-off; ignore cross-file parents not present here)
      try {
        const raw = destDb.pragma('foreign_key_check');
        const real = (raw || []).filter((v) => v && v.parent && destDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(v.parent));
        if (real.length) throw new Error(`finalize ${domain}: ${real.length} destination FK violation(s)`);
      } catch (e) {
        if (/destination FK violation/.test(e.message)) throw e; // rethrow our own; ignore "no foreign_key_check" on ancient sqlite
      }
    }
    // 5. flip: rename source tables + set routing flag, atomically in this same base transaction
    for (const table of flippable) {
      const stillLive = baseDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(table);
      if (stillLive) baseDb.exec(`ALTER TABLE "${table}" RENAME TO "${RETIRED_PREFIX}${table}"`);
    }
    functions1._setRoutingFlag(baseDb, domain, 'flipped');
  });
  try {
    tx();
  } finally {
    if (prevFk) { try { destDb.pragma('foreign_keys = ON'); } catch { /* best-effort restore */ } }
    if (gateOn) { try { baseDb.exec(`DETACH DATABASE ${AUX}`); } catch { /* best-effort */ } }
  }
  const updated = functions1._upsertSplitState(baseDb, domain, { phase: 'flipped', flipped_at: Date.now(), verified_at: Date.now(), table_list: flippable });
  return { phase: updated.phase, flipped: true, deltas };
}

// In-file rollback (pre-reclaim only): renames `_retired_split__*` back to
// their live names and clears the routing flag. Safe to call again (rename
// only applies if the retired copy still exists); leaves the domain back at
// 'verified' (the destination file's data is untouched, so re-flipping later
// is exactly as safe as the first flip).
function rollbackFlip(baseDb, domain) {
  const state = functions1.getDomainSplitState(baseDb, domain);
  if (!state || state.phase !== 'flipped') {
    throw new Error(`domain-split-migration: cannot rollback domain "${domain}" from phase "${state ? state.phase : 'none'}" (must be "flipped")`);
  }
  const tx = baseDb.transaction(() => {
    for (const table of state.table_list) {
      const retiredExists = baseDb.prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?",
      ).get(`${RETIRED_PREFIX}${table}`);
      if (retiredExists) baseDb.exec(`ALTER TABLE "${RETIRED_PREFIX}${table}" RENAME TO "${table}"`);
    }
    functions1._setRoutingFlag(baseDb, domain, 'pre-flip');
  });
  tx();
  return functions1._upsertSplitState(baseDb, domain, { phase: 'verified' });
}

// ---------------------------------------------------------------------------
// Phase 4 — reclaim (deferred, grace-guarded, no VACUUM).
// ---------------------------------------------------------------------------

function reclaimDomain(baseDb, domain, { graceMs = 0, now = Date.now() } = {}) {
  const state = functions1.getDomainSplitState(baseDb, domain);
  if (!state) throw new Error(`domain-split-migration: domain "${domain}" is not enrolled`);
  if (state.phase === 'reclaimed') return { phase: state.phase, reclaimed: false, already: true };
  if (state.phase !== 'flipped') {
    return { phase: state.phase, reclaimed: false, reason: `not flipped yet (phase=${state.phase})` };
  }
  if (!state.flipped_at || (now - state.flipped_at) < graceMs) {
    return { phase: state.phase, reclaimed: false, reason: 'grace window not elapsed' };
  }
  const tx = baseDb.transaction(() => {
    for (const table of state.table_list) {
      baseDb.exec(`DROP TABLE IF EXISTS "${RETIRED_PREFIX}${table}"`);
    }
  });
  tx();
  return { ...functions1._upsertSplitState(baseDb, domain, { phase: 'reclaimed' }), reclaimed: true };
} // 2^31 - 1
function reclaimTimerDelayMs(pendingUntil, now = Date.now()) {
  const raw = Math.max(60_000, Number(pendingUntil) - Number(now) + 60_000);
  return Math.min(raw, MAX_SETTIMEOUT_DELAY_MS);
}
exports.finalizeConvergingCutover = finalizeConvergingCutover;
exports.rollbackFlip = rollbackFlip;
exports.reclaimDomain = reclaimDomain;
exports.reclaimTimerDelayMs = reclaimTimerDelayMs;
