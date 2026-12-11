'use strict';

const Database = require('better-sqlite3');

function rawLegacyBootstrapReady(ctmDbPath) {
  let db;
  try {
    db = new Database(ctmDbPath, { readonly: true, fileMustExist: true });
    const exists = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1").get(name));
    const shape = (name, requiredColumns, requireContextNote = false) => {
      if (!exists(name)) return { exists: false, empty: true, provenance: true };
      const columns = db.prepare(`PRAGMA table_info(${name})`).all();
      const names = new Set(columns.map((column) => column.name));
      const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name)?.sql || '';
      const current = names.has('provenance') && requiredColumns.every((column) => names.has(column))
        && (!requireContextNote || /'context_note'/.test(schema));
      return { exists: true, provenance: current, empty: !db.prepare(`SELECT 1 FROM ${name} LIMIT 1`).get() };
    };
    if (!exists('session_message_rows') && !exists('session_conversations')) return false;
    const commonColumns = ['stable_key', 'session_id', 'turn_id', 'kind', 'text',
      'content_hash', 'provider', 'model', 'source_event_digest',
      'provider_message_digest', 'created_at_ms'];
    const text = shape('conversation_text_items_v2',
      [...commonColumns, 'item_id', 'content_version', 'updated_at_ms'], true);
    const stage = shape('conversation_import_stage_v2',
      [...commonColumns, 'import_generation', 'position_key'], true);
    return (!text.exists || (text.provenance && text.empty))
      && (!stage.exists || (stage.provenance && stage.empty));
  } catch {
    // Expected: unreadable or partial shapes fail closed into ordinary defer.
    return false;
  } finally {
    try { db?.close(); } catch { /* expected: failed readonly open has no handle */ }
  }
}

module.exports = { rawLegacyBootstrapReady };
