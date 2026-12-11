'use strict';

// Schema v9: Canonicalize Memda session model aliases.
//
// Session model ids are provider-native model ids. UI labels such as
// `@default`/`@latest` are route aliases and must not persist as model ids,
// because they can bypass provider route policy and point at a stale concrete
// provider instance.
//
// Extracted verbatim from db.js's inline migrateToV9.
// `tableExists`/`canonicalSessionModelPreferenceId` are db.js's own
// `_tableExists`/`_canonicalSessionModelPreferenceId`, passed in via deps because
// both are shared with non-migration call sites.

function migrateToV9(deps) {
  const { getDb, setSchemaVersion, tableExists, canonicalSessionModelPreferenceId } = deps;
  const d = getDb();
  let changed = 0;
  if (tableExists('session_model_preferences')) {
    const rows = d.prepare(`
      SELECT ctm_session_id, model_id
      FROM session_model_preferences
      WHERE lower(model_id) GLOB '*@default'
         OR lower(model_id) GLOB '*@latest'
         OR model_id GLOB '*@20[0-9][0-9][0-9][0-9][0-9][0-9]'
    `).all();
    if (rows.length) {
      const update = d.prepare(`
        UPDATE session_model_preferences
        SET model_id = ?, registry_id = '', provider_id = '', updated_at = datetime('now')
        WHERE ctm_session_id = ?
      `);
      const txn = d.transaction(() => {
        for (const row of rows) {
          const canonical = canonicalSessionModelPreferenceId(row.model_id);
          if (!canonical || canonical === row.model_id) continue;
          changed += update.run(canonical, row.ctm_session_id).changes || 0;
        }
      });
      txn();
    }
  }
  setSchemaVersion(9);
  console.log(`[db] Schema migrated to v9 (canonical Memda model aliases, changed=${changed})`);
}

module.exports = { migrateToV9 };
