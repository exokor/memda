'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

function loadBrainWithTelemetry(events) {
  const brainPath = require.resolve('../brain');
  const telemetryPath = require.resolve('../telemetry');
  const compatPath = require.resolve('../compat');
  delete require.cache[brainPath];
  require.cache[telemetryPath] = {
    id: telemetryPath,
    filename: telemetryPath,
    loaded: true,
    exports: {
      getVersion: () => '9.9.9-test',
      track: (event, meta) => events.push({ event, meta }),
    },
  };
  require.cache[compatPath] = {
    id: compatPath,
    filename: compatPath,
    loaded: true,
    exports: { checkDeprecations() {} },
  };
  return require('../brain');
}

test('initDb reports old untracked installs as upgrades, not fresh installs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-upgrade-telemetry-'));
  const dbPath = path.join(dir, 'brain.db');
  const pre = new Database(dbPath);
  pre.exec(`
    PRAGMA user_version = 8;
    CREATE TABLE kv_store (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT DEFAULT (datetime('now'))
    );
    INSERT INTO kv_store (key, value) VALUES ('legacy_key', '1');
  `);
  pre.close();

  const events = [];
  const brain = loadBrainWithTelemetry(events);
  try {
    brain.initDb(dbPath);
    const upgrade = events.find(e => e.event === 'upgrade');
    assert.ok(upgrade, `expected upgrade event, got ${JSON.stringify(events)}`);
    assert.equal(upgrade.meta.from, 'unknown');
    assert.equal(upgrade.meta.to, '9.9.9-test');
    assert.equal(upgrade.meta.first_tracked, true);
    assert.equal(events.some(e => e.event === 'install'), false);
  } finally {
    try { brain.closeDb(true); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
