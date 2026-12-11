'use strict';

function ensureSettingsTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);
}

function setSetting(db, key, value) {
  ensureSettingsTable(db);
  db.prepare(`
    INSERT INTO settings (key, value, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `).run(key, String(value == null ? '' : value));
}

function getSetting(db, key) {
  ensureSettingsTable(db);
  return String(db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value || '');
}

module.exports = { ensureSettingsTable, setSetting, getSetting };
