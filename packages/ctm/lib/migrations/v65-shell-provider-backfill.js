'use strict';

// Before
// provider-process.js:1525 wrote `'shell'`, a create whose command was not a known agent CLI was
// persisted as `ctm_sessions.provider = 'unknown'` — a value no capability row exists for, so every
// reader had to special-case it (the client normalized it to `claude`, which is why a Resume on an
// exited shell dialled `claude --resume` at the owning box and was refused with
// `missing_claude_transcript`). This is the one-shot data fix for rows already written that way.
//
// SHAPE — ENSURE-ONLY, no ladder step (the same choice as v62/v63/v64). The release contract pins the
// CTM ladder to `packages/shared/release-schema.json` (1..61, contiguous) and `assertMigrationRegistry` refuses
// a registry key with no canonical version, so a v65 ladder step cannot exist while v62..v64 are
// ensure-only. db.js's `_bootEnsuresCatalog()` calls this on every boot instead; the UPDATE is
// idempotent, so a second run touches 0 rows.
//
// The UPDATE is deliberately conservative, and the WHERE clause is the whole safety argument:
//   * only `provider = 'unknown'` rows are candidates — the value the removed writer produced;
//   * only rows with NO `agent_sessions` row: an agent session is proof the row IS an agent, and a
//     census of the store found such rows to be shells or sign-in terminals rather than agents. A
//     future 'unknown' row that does have one keeps its value, so nothing that could
//     still be an agent is relabelled;
//   * `'shell'` is the capability key lib/agent-capabilities.js normalizes to (AGENT_CAPABILITIES.shell),
//     and agent_sessions is never written for a shell, so no later read is misled by the new value.
// No DDL, no version stamp, no other column — a re-run of a migrated database is a no-op by inspection.
const BACKFILL_SQL = `UPDATE ctm_sessions
   SET provider = 'shell'
 WHERE provider = 'unknown'
   AND NOT EXISTS (SELECT 1 FROM agent_sessions a WHERE a.ctm_session_id = ctm_sessions.id)`;

function _tableExists(db, table) {
  try {
    return !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  } catch {
    return false; // expected: a handle that cannot read sqlite_master (pre-boot/partial) has nothing to backfill
  }
}

/**
 * Rewrite every non-agent `provider = 'unknown'` ctm_sessions row to `'shell'`. Idempotent: returns
 * the number of rows this call changed (0 on a re-run, and 0 when either table is absent — a
 * cold/partial database is never an error here, because this is a data repair, never schema).
 */
function ensureShellProviderBackfill(db, { log = console } = {}) {
  if (!db) return 0;
  if (!_tableExists(db, 'ctm_sessions') || !_tableExists(db, 'agent_sessions')) return 0;
  let changed = 0;
  try {
    changed = db.prepare(BACKFILL_SQL).run().changes || 0;
  } catch {
    return 0; // expected: a read-only or mid-migration handle cannot write; the next boot retries
  }
  if (changed > 0) {
    log.log(`[db] shell-provider backfill: ${changed} ctm_sessions row(s) provider 'unknown' -> 'shell'`);
  }
  return changed;
}

module.exports = { ensureShellProviderBackfill, BACKFILL_SQL };
