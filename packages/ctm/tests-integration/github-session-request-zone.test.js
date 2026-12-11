// @test-inputs: ../lib/github-session-wiring.js ../lib/github-session-context.js ../lib/main-db-census.js ../lib/control-snapshot.js
'use strict';

// A resume-context failure: a Resume runs in its
// WS request's zone, and on a primary the main-DB request guard (lib/main-db-census.js, REQUEST_MODE
// `throw`) refuses a main-thread `SELECT value FROM settings WHERE key = ?` with
// CTM_MAIN_DB_REQUEST_FORBIDDEN. `readSetting` reported that as `context_unavailable`, so every parked
// session on a host the guard covered failed to resume. The composition root now hands the selector
// service `snapshotSettingsDbModule(S.dbModule, S._controlSnapshot)`; this file proves both halves:
// the raw DB owner is refused inside the zone (the failure, reproduced), the snapshot adapter is not.

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const MACHINE = 'ctm-test-machine';
const SESSION = '11111111-2222-4333-8444-555555555555';
const savedEnv = {};
let census = null;
let rawDb = null;
let db = null;

before(() => {
  for (const key of ['CTM_MAIN_DB_REQUEST_MODE', 'DEV_CTM_PORT', 'CTM_MAIN_DB_TRIPWIRE']) savedEnv[key] = process.env[key];
  process.env.CTM_MAIN_DB_REQUEST_MODE = 'throw';
  delete process.env.DEV_CTM_PORT;
  delete process.env.CTM_MAIN_DB_TRIPWIRE;
  // REQUEST_MODE is read once at module load, so load the census only after the env is pinned.
  delete require.cache[require.resolve('../lib/main-db-census')];
  census = require('../lib/main-db-census');
  rawDb = new Database(':memory:');
  rawDb.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
  db = census.maybeInstrument(rawDb);
});

after(() => {
  if (rawDb) rawDb.close();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  delete require.cache[require.resolve('../lib/main-db-census')];
});

function ownerDbModule() {
  return {
    getSetting(key, defaultValue) {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
      return row ? JSON.parse(row.value) : defaultValue;
    },
    getSettingsByPrefix(prefix) {
      return db.prepare('SELECT key, value FROM settings WHERE key LIKE ?').all(`${prefix}%`)
        .map((row) => ({ key: row.key, value: JSON.parse(row.value) }));
    },
    async setSetting() {},
  };
}

function serviceWith(dbModule) {
  const { createGithubSessionService } = require('../lib/github-session-context');
  return createGithubSessionService({
    instanceRole: 'primary',
    dbModule,
    getMachineId: () => MACHINE,
    // An injected world reader means "metadata exists": the zero-metadata short-circuit is
    // skipped, so this exercises the settings read an accounted host performs.
    readWorld: async () => ({ ownerMachineId: MACHINE, revision: 0, accounts: [], bindings: {} }),
  });
}

function inZone(fn) {
  return census.runInRequestZone({ method: 'WS', pathname: '/ws/message' }, fn);
}

test('the guard is armed in throw mode: a main-thread settings read in a request zone is refused', () => {
  assert.throws(
    () => inZone(() => ownerDbModule().getSetting('github_account_session:x', null)),
    (error) => error.code === 'CTM_MAIN_DB_REQUEST_FORBIDDEN',
  );
});

test('reproduction: the raw DB owner makes readLaunchInputs fail context_unavailable inside the zone', async () => {
  const service = serviceWith(ownerDbModule());
  await assert.rejects(
    inZone(() => service.readLaunchInputs({ sessionId: SESSION })),
    (error) => error.code === 'context_unavailable' && error.hint === 'setting_read'
      && error.causeType === 'CTM_MAIN_DB_REQUEST_FORBIDDEN',
  );
});

test('fix: the snapshot adapter answers readLaunchInputs inside the zone with no main-DB read', async () => {
  const { snapshotSettingsDbModule } = require('../lib/github-session-wiring');
  const { createControlSnapshot } = require('../lib/control-snapshot');
  const snapshot = createControlSnapshot();
  snapshot.publish({ settings: {}, permissionRules: [], permRules: [] }, { source: 'test' });
  assert.ok(snapshot.status().generation > 0, 'the snapshot is published');
  const service = serviceWith(snapshotSettingsDbModule(ownerDbModule(), snapshot));
  const inputs = await inZone(() => service.readLaunchInputs({ sessionId: SESSION }));
  assert.equal(inputs.enabled, true);
  assert.equal(inputs.machineId, MACHINE);
  assert.equal(inputs.desiredSetting, null);
});

test('the adapter falls back to the DB owner before the first snapshot publish (boot, outside a zone)', () => {
  const { snapshotSettingsDbModule } = require('../lib/github-session-wiring');
  const { createControlSnapshot } = require('../lib/control-snapshot');
  const calls = [];
  const owner = {
    getSetting: (key, def) => { calls.push(['get', key]); return def; },
    getSettingsByPrefix: (prefix) => { calls.push(['prefix', prefix]); return []; },
    setSetting: async (key) => { calls.push(['set', key]); },
  };
  const adapter = snapshotSettingsDbModule(owner, createControlSnapshot());
  assert.equal(adapter.getSetting('k', 'd'), 'd');
  assert.deepEqual(adapter.getSettingsByPrefix('p'), []);
  return adapter.setSetting('w').then(() => {
    assert.deepEqual(calls, [['get', 'k'], ['prefix', 'p'], ['set', 'w']]);
  });
});
