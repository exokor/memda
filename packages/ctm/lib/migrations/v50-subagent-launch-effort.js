'use strict';

// The native launch row
// (session_subagent_pick_launch, v48) recorded WHICH native model a lead's subagents were spawned
// with, but not the reasoning effort that spawn actually applied -- so an effort-only change was
// invisible. Add ONE nullable column to the existing row (no new table, no transport_json store):
//   NULL  = unknown / not configured (every row written before v50, and every launch whose native
//           path installs no role file: Claude native/inherit/routed, none, unservable)
//   ''    = a KNOWN "no role effort override" -- the Codex native-child role file carries no
//           model_reasoning_effort line. NOT a guarantee that the child runs at its model default:
//           Codex role config preserves any previously resolved effort, and an implicit child may
//           inherit or request the CLI default.
//   token = the bounded effort identifier CTM actually wrote into that Codex role file
// The column is added WITHOUT a default: an old row must stay NULL (unknown), never be converted to
// the '' "known no-role-override" claim by a backfill.
//
// Replay-safe exactly like v49: a test template or restored snapshot can already carry the v50
// column while its compatibility marker is intentionally lowered to exercise an earlier ladder step,
// so this migration is idempotent and validates the post-state instead of assuming a clean v49.
const { ensureDelegatePrefMirrorSchema } = require('./v48-delegate-pref-mirror');

const LAUNCH_TABLE = 'session_subagent_pick_launch';

function migrateToV50({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function' || typeof setSchemaVersion !== 'function') throw new TypeError('migration dependencies are required');
  const db = getDb();
  // The launch table and its owner columns belong to v48/v49; the shared ensure keeps a partial or
  // foreign table a hard failure instead of a silent stamp. It never adds `effort` itself.
  ensureDelegatePrefMirrorSchema({ getDb, includeLaunchOwnerColumns: true });
  const effortColumn = () => db.prepare(`PRAGMA table_info(${LAUNCH_TABLE})`).all().find((row) => row.name === 'effort');
  if (!effortColumn()) db.exec(`ALTER TABLE ${LAUNCH_TABLE} ADD COLUMN effort TEXT`);
  // Post-state: nullable TEXT with no default. A NOT NULL or defaulted effort column could only come
  // from a foreign/pre-migrated table, and stamping that as v50 would silently claim old rows hold a
  // known value -- refuse instead.
  const column = effortColumn();
  if (!column || String(column.type || '').toUpperCase() !== 'TEXT' || column.notnull !== 0 || column.dflt_value != null) {
    throw new Error('existing v50 effort column is incompatible');
  }
  setSchemaVersion(50);
  log.log('[db] Schema migrated to v50 (native subagent launch effort)');
}

module.exports = { migrateToV50 };
