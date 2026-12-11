'use strict';

// Schema v2: Add `slug` column to agent_sessions, backfill from JSONL first
// rows, and run a one-shot crosslink repair that unlinks agent_sessions
// whose slug differs from their claimed ctm_session's canonical slug (and
// whose file doesn't pass prefix-copy lineage).
//
// Idempotent: a pre-check on the slug column short-circuits re-runs.
// Backward-compat: JSONLs without a slug field are left with slug='' — the
// relink code refuses rather than cross-linking when slug is absent.
//
// Extracted verbatim from db.js's inline migrateToV2 (per-version extraction).

function migrateToV2(deps) {
  const { getDb, setSchemaVersion } = deps;
  const d = getDb();

  // Pre-check: if slug column already exists AND schema_version is already 2,
  // nothing to do. We allow re-running the backfill if the column exists but
  // version is unset (partial migration recovery).
  const cols = d.prepare("PRAGMA table_info(agent_sessions)").all();
  const hasSlug = cols.some((c) => c.name === 'slug');
  if (!hasSlug) {
    console.log('[db] Starting schema migration v1 -> v2 (adding slug column)...');
    d.exec("ALTER TABLE agent_sessions ADD COLUMN slug TEXT DEFAULT ''");
    d.exec('CREATE INDEX IF NOT EXISTS idx_agent_slug ON agent_sessions(slug)');
  }

  // Backfill slug from JSONL first rows. Run in a transaction for speed.
  let backfilled = 0;
  let readFailed = 0;
  try {
    const { readFirstSlug } = require('../session-lineage');
    const rows = d.prepare(
      "SELECT agent_session_id, jsonl_path FROM agent_sessions WHERE (slug IS NULL OR slug = '') AND jsonl_path IS NOT NULL AND jsonl_path != ''"
    ).all();
    const upd = d.prepare('UPDATE agent_sessions SET slug = ? WHERE agent_session_id = ?');
    const txn = d.transaction(() => {
      for (const r of rows) {
        try {
          const hdr = readFirstSlug(r.jsonl_path);
          if (hdr && hdr.slug) {
            upd.run(hdr.slug, r.agent_session_id);
            backfilled++;
          } else {
            readFailed++;
          }
        } catch (e) {
          readFailed++;
        }
      }
    });
    txn();
    console.log(`[db] v2 slug backfill: ${backfilled} populated, ${readFailed} unreadable (left empty)`);
  } catch (e) {
    console.error('[db] v2 slug backfill error:', e.message);
  }

  // Run crosslink repair. Deferred via require to avoid circular init.
  try {
    const { repairCrosslinks } = require('../../scripts/repair-crosslinks');
    const result = repairCrosslinks(d, { dryRun: false });
    console.log(`[db] v2 crosslink repair: removed=${result.removed}, reset=${result.startupResets}, kept=${result.kept}`);
  } catch (e) {
    console.error('[db] v2 crosslink repair error:', e.message);
  }

  setSchemaVersion(2);
}

module.exports = { migrateToV2 };
