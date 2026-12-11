'use strict';

// lib/migrations/memda-identity-phantoms.js — the both-brand phantom scan and the per-boot counts
// line of the dc-memda-identity-rekey boot repair (split out of that module to keep it under its
// file-size ceiling). Pure over the db handle it is given; `helpers` defaults to packages/shared/session-id.js.

const sessionIds = require('@memda/shared/session-id.js'); // the ONE session-prefix decision (reads BOTH brands)

function _tableExists(db, table) {
  return !!db.prepare(
    "SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name=?",
  ).get(table);
}

/**
 * Every stored id that carries one of the pair's prefixes, over the six split-row tables.
 *
 * The boot repair accepts BOTH brands. One `LIKE ?` per prefix,
 * parameterised (no brand literal is ever interpolated into SQL), then a helper re-check so only ids
 * the pair actually accepts enter the set. In tools the pair is the identity, so this is the same
 * single prefix-LIKE predicate as before — same SQL results, same order.
 *
 * `helpers` (default: the module helper) is the test seam the export-pair tests inject.
 */
function phantomIds(db, helpers) {
  const api = helpers || sessionIds;
  const prefixes = api.sessionIdPrefixes();
  const ids = new Set();
  const scans = [
    ['session_message_rows', 'ctm_session_id'],
    ['conversation_projection_state', 'ctm_session_id'],
    ['conversation_reindex_debt', 'ctm_session_id'],
    ['conversation_update_outbox', 'ctm_session_id'],
    ['memda_history_projection_manifests', 'ctm_session_id'],
    ['conversation_sources', 'canonical_session_id'],
  ];
  for (const [table, column] of scans) {
    if (!_tableExists(db, table)) continue;
    const where = prefixes.map(() => `${column} LIKE ?`).join(' OR ');
    for (const row of db.prepare(
      `SELECT DISTINCT ${column} AS id FROM ${table} WHERE ${where}`,
    ).all(...prefixes.map((prefix) => `${prefix}%`))) {
      const id = String(row.id || '').trim();
      if (id && api.hasSessionIdPrefix(id)) ids.add(id);
    }
  }
  return [...ids].sort();
}

/** How many of these ids carry the CURRENT prefix and how many the carried LEGACY one. */
function matchCounts(ids, helpers) {
  const api = helpers || sessionIds;
  let current = 0;
  let legacy = 0;
  for (const id of ids) {
    if (id.startsWith(api.SESSION_ID_PREFIX)) current += 1;
    else legacy += 1;
  }
  return { current, legacy };
}

/**
 * The ONE counts-only boot line. No id, path or owner name ever appears in it: a
 * first boot of the public build whose carried split rows were merged by the repair reads
 * `moved=0`.
 */
function formatRekeyCountLine(result) {
  const matched = result?.matched || {};
  return `[memda-identity-rekey] matched current=${Number(matched.current || 0)}`
    + ` legacy=${Number(matched.legacy || 0)}`
    + ` moved=${Number(result?.rekeyedRows || 0)}`
    + ` sessions=${Number(result?.rekeyedSessions || 0)}`
    + ` orphan=${Number(result?.orphanPhantoms || 0)}`;
}

// One line per process (the repair can run again for background continuations, but the first boot's
// counts are the ones the runbook asks a reader to check).
let _countLineEmitted = false;

function emitCountLine(result, options) {
  if (options.silent === true || _countLineEmitted) return;
  _countLineEmitted = true;
  console.log(formatRekeyCountLine(result));
}

module.exports = {
  phantomIds,
  matchCounts,
  formatRekeyCountLine,
  emitCountLine,
  resetCountLineForTest: () => { _countLineEmitted = false; },
};
