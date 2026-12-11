'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  backendSelectorDrift,
  launchdReloadPlan,
  parseLaunchctlEnvironment,
} = require('../lib/service-backend-drift');
const { launchdProcessTypeStatus } = require('../lib/launchd-recovery');

test('detects loaded launchd PostgreSQL selectors when persisted selectors are SQLite', () => {
  const result = backendSelectorDrift({
    persisted: { CTM_DB_BACKEND: 'sqlite', MEMDA_DB_BACKEND: 'sqlite' },
    loaded: { CTM_DB_BACKEND: 'shadow-pg', MEMDA_DB_BACKEND: 'shadow-pg' },
  });
  assert.equal(result.drifted, true);
  assert.deepEqual(result.keys, ['CTM_DB_BACKEND', 'MEMDA_DB_BACKEND']);
  assert.equal(result.requiresReload, true);
});

test('absent selectors normalize to the safe SQLite default', () => {
  const result = backendSelectorDrift({ persisted: {}, loaded: {} });
  assert.equal(result.drifted, false);
  assert.equal(result.effective.CTM_DB_BACKEND, 'sqlite');
  assert.equal(result.effective.MEMDA_DB_BACKEND, 'sqlite');
});

test('parses only backend selectors from launchctl print output', () => {
  assert.deepEqual(parseLaunchctlEnvironment(`
    environment = {
      PATH => /usr/bin:/bin
      CTM_DB_BACKEND => shadow-pg
      MEMDA_DB_BACKEND => sqlite
      CTM_DB_PG_URL => postgresql://must-not-leak
    }
  `), {
    CTM_DB_BACKEND: 'shadow-pg',
    MEMDA_DB_BACKEND: 'sqlite',
  });
});

test('reload plan uses bootout and bootstrap whenever loaded selectors drift', () => {
  const plan = launchdReloadPlan({
    persisted: { CTM_DB_BACKEND: 'sqlite', MEMDA_DB_BACKEND: 'sqlite' },
    loaded: { CTM_DB_BACKEND: 'shadow-pg', MEMDA_DB_BACKEND: 'shadow-pg' },
    domain: 'gui/501',
    label: 'com.memda.server',
    plistPath: '/tmp/com.memda.server.plist',
  });
  assert.deepEqual(plan.commands, [
    ['bootout', 'gui/501/com.memda.server'],
    ['bootstrap', 'gui/501', '/tmp/com.memda.server.plist'],
  ]);
  assert.equal(plan.drift.drifted, true);
});

// Report-only boot check for the ProcessType/Interactive plist key (keeps the CTM
// process tree out of launchd's utility scheduling band, pri 20). `present` means "the key
// exists at all"; `interactive` means its value is exactly 'Interactive' — kept distinct so a
// plist with e.g. ProcessType=Adaptive is reported truthfully (key present, wrong value) rather
// than lumped in with "no ProcessType at all".
// The async path forbids new synchronous fs on the main thread, so
// launchdProcessTypeStatus takes an injectable `readFile` (default fs.promises.readFile) and
// returns a Promise of the same shape — never rejects.
test('launchdProcessTypeStatus reports present:true, interactive:true when ProcessType is Interactive', async () => {
  const result = await launchdProcessTypeStatus({
    plistPath: '/tmp/com.memda.server.plist',
    readFile: async () => '<key>Label</key><string>com.memda.server</string>\n<key>ProcessType</key>\n<string>Interactive</string>',
  });
  assert.deepEqual(result, { present: true, interactive: true, value: 'Interactive', plistPath: '/tmp/com.memda.server.plist' });
});

test('launchdProcessTypeStatus reports present:false, interactive:false when ProcessType is missing', async () => {
  const result = await launchdProcessTypeStatus({
    plistPath: '/tmp/com.memda.server.plist',
    readFile: async () => '<key>Label</key><string>com.memda.server</string>',
  });
  assert.equal(result.present, false);
  assert.equal(result.interactive, false);
  assert.equal(result.value, '');
});

test('launchdProcessTypeStatus reports present:false, interactive:false when the plist is unreadable, never rejects', async () => {
  const result = await launchdProcessTypeStatus({
    plistPath: '/tmp/does-not-exist.plist',
    readFile: async () => { throw new Error('ENOENT'); },
  });
  assert.equal(result.present, false);
  assert.equal(result.interactive, false);
  assert.equal(result.value, '');
  assert.equal(result.plistPath, '/tmp/does-not-exist.plist');
});

test('launchdProcessTypeStatus reports present:true, interactive:false for a non-Interactive ProcessType value (Adaptive)', async () => {
  const result = await launchdProcessTypeStatus({
    plistPath: '/tmp/com.memda.server.plist',
    readFile: async () => '<key>ProcessType</key>\n<string>Adaptive</string>',
  });
  assert.equal(result.present, true);
  assert.equal(result.interactive, false);
  assert.equal(result.value, 'Adaptive');
});

test('launchdProcessTypeStatus reports present:true, interactive:false for ProcessType=Background', async () => {
  const result = await launchdProcessTypeStatus({
    plistPath: '/tmp/com.memda.server.plist',
    readFile: async () => '<key>ProcessType</key>\n<string>Background</string>',
  });
  assert.equal(result.present, true);
  assert.equal(result.interactive, false);
  assert.equal(result.value, 'Background');
});
