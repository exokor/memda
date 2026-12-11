'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');
const { checkDomainSplitHealth } = require('../lib/domain-split-health');
const { resolveDomainDbPath } = require('../lib/domain-db-paths');

function createStateDb(file, { corePhase = 'flipped' } = {}) {
  const db = new Database(file);
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE ctm_domain_split_state (
      domain TEXT PRIMARY KEY,
      phase TEXT NOT NULL,
      table_list TEXT NOT NULL DEFAULT '[]',
      cursor TEXT NOT NULL DEFAULT '{}',
      updated_at INTEGER NOT NULL
    );
  `);
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?)',
  ).run('domain_routing_flip:core', JSON.stringify('flipped'));
  db.prepare(`
    INSERT INTO ctm_domain_split_state
      (domain, phase, table_list, cursor, updated_at)
    VALUES ('core', ?, '[]', '{}', 1)
  `).run(corePhase);
  return db;
}

test('health reports sibling strays, Gate 4 failure, and an incomplete newest backup set', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-split-health-'));
  const backupDir = path.join(dir, 'backups');
  const dbPath = path.join(dir, 'task-manager.db');
  fs.mkdirSync(backupDir);

  const base = createStateDb(dbPath);
  const corePath = resolveDomainDbPath('core', dbPath, {
    splitEnabled: true,
    flipped: true,
  });
  const core = new Database(corePath);
  const telemetry = new Database(resolveDomainDbPath('telemetry', dbPath, {
    splitEnabled: true,
    flipped: true,
  }));
  try {
    base.exec('CREATE TABLE ctm_device_tokens (id TEXT PRIMARY KEY)');
    core.exec(`
      CREATE TABLE ctm_device_tokens (id TEXT PRIMARY KEY);
      INSERT INTO ctm_device_tokens (id) VALUES ('stale-1'), ('stale-2');
    `);
  } finally {
    telemetry.close();
    core.close();
    base.close();
  }

  const backupPath = path.join(backupDir, 'task-manager-2026-07-29T010203.db');
  const backup = createStateDb(backupPath);
  backup.close();
  // No core member with that same stamp on purpose: the base backup says core was
  // flipped, so that missing member makes this newest backup set incomplete.

  try {
    const report = await checkDomainSplitHealth({ dbPath, backupDir });

    assert.strictEqual(report.ok, false);
    assert.strictEqual(report.domains.core.phase, 'flipped');
    assert.strictEqual(report.domains.core.strayRows, 2);
    assert.deepStrictEqual(report.domains.core.strayTables, [
      { table: 'ctm_device_tokens', rows: 2 },
    ]);
    assert.strictEqual(report.gate4.ok, false);
    assert.strictEqual(report.backup.complete, false);
    assert.deepStrictEqual(report.backup.requiredDomains, ['core']);
    assert.deepStrictEqual(report.backup.missingDomains, ['core']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the authenticated diagnostics route runs the health probe off-process', () => {
  const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const accessSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'access.js'), 'utf8');
  const routeIndex = accessSource.indexOf('/api/diagnostics/domain-split');
  const authIndex = serverSource.indexOf('if (!await _authorizeHttpRequest(req, res, url)) return;');
  const phaseIndex = serverSource.indexOf("{ phase: 'api-authorized-early' }");
  const dispatchIndex = serverSource.indexOf('await _dispatchAuthorizedApiRequest(req, res, url)', authIndex);
  const dispatchStart = serverSource.indexOf('async function _dispatchAuthorizedApiRequest(req, res, url)');
  assert.ok(routeIndex > 0, 'diagnostics route is registered');
  assert.ok(authIndex > 0 && dispatchIndex > authIndex, 'the extracted dispatcher is behind HTTP authorization');
  assert.ok(dispatchStart > 0 && phaseIndex > dispatchStart && phaseIndex < authIndex, 'authorized phase belongs to the guarded dispatcher');
  assert.match(accessSource, /runDomainSplitHealthProbe/);
});
