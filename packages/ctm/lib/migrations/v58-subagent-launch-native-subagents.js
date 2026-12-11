'use strict';

// The launch row
// (session_subagent_pick_launch, v48) recorded WHICH pick a lead was spawned with, but not whether
// that launch UNREGISTERED Codex's native sub-agent tools. So the UI could only re-derive the rule
// against the CURRENT code -- and a session launched before the deny existed would be described as
// denied although its process still advertises spawn_agent. Add ONE nullable column (no new table,
// no JSON store) so the row states what the launch DID:
//   NULL       = unknown (every row written before v58)
//   ''         = a KNOWN "this launch did not deny native sub-agents"
//   'disabled' = this launch carried CODEX_NATIVE_SUBAGENT_DENY_ARGS (lib/session-create/subagent-pick.js)
// The column is added WITHOUT a default: an old row must stay NULL (unknown), never be converted to
// the '' "known not denied" claim by a backfill.
//
// Replay-safe exactly like v50: a test template or restored snapshot can already carry the v58
// column while its compatibility marker is intentionally lowered to exercise an earlier ladder step,
// so this migration is idempotent and validates the post-state instead of assuming a clean v56.
const { ensureDelegatePrefMirrorSchema } = require('./v48-delegate-pref-mirror');

const LAUNCH_TABLE = 'session_subagent_pick_launch';

function migrateToV58({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function' || typeof setSchemaVersion !== 'function') throw new TypeError('migration dependencies are required');
  const db = getDb();
  // The launch table and its owner columns belong to v48/v49; the shared ensure keeps a partial or
  // foreign table a hard failure instead of a silent stamp. It never adds `native_subagents` itself.
  ensureDelegatePrefMirrorSchema({ getDb, includeLaunchOwnerColumns: true });
  const nativeSubagentsColumn = () => db.prepare(`PRAGMA table_info(${LAUNCH_TABLE})`).all()
    .find((row) => row.name === 'native_subagents');
  if (!nativeSubagentsColumn()) db.exec(`ALTER TABLE ${LAUNCH_TABLE} ADD COLUMN native_subagents TEXT`);
  // Post-state: nullable TEXT with no default. A NOT NULL or defaulted column could only come from a
  // foreign/pre-migrated table, and stamping that as v58 would silently claim old rows hold a known
  // value -- refuse instead.
  const column = nativeSubagentsColumn();
  if (!column || String(column.type || '').toUpperCase() !== 'TEXT' || column.notnull !== 0 || column.dflt_value != null) {
    throw new Error('existing v58 native_subagents column is incompatible');
  }
  setSchemaVersion(58);
  log.log('[db] Schema migrated to v58 (native subagent launch deny fact)');
}

module.exports = { migrateToV58 };
