'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  ManagedBrowserProfileMigration,
  PROFILE_FORMAT_VERSION,
} = require('../lib/managed-browser-profile-migration');
const { BrowserSessionBroker } = require('../lib/browser-session-broker');

function record(root, overrides = {}) {
  return {
    contextId: 'ctx-1',
    ctmSessionId: 'session-1',
    mode: 'managed',
    profileDir: path.join(root, 'browser-profiles', 'ctx-1'),
    recordRevision: 3,
    ...overrides,
  };
}

function registry(initial) {
  let row = { ...initial };
  return {
    async listAll() { return [{ ...row }]; },
    async put(next) { row = { ...next, recordRevision: next.recordRevision || 1 }; return { ...row }; },
    async putWithLimits(next) { row = { ...next, recordRevision: 1 }; return { ...row }; },
    async getOwned(contextId, sessionId) {
      return row.contextId === contextId && row.ctmSessionId === sessionId ? { ...row } : null;
    },
    async compareAndPut(next, expected) {
      if (row.recordRevision !== expected) {
        throw Object.assign(new Error('stale'), { code: 'BROWSER_RECORD_REVISION_STALE' });
      }
      row = { ...next, recordRevision: expected + 1 };
      return { ...row };
    },
    current() { return { ...row }; },
  };
}

test('profile migration dry-run reports a per-profile v2 cutover without writing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-profile-dry-'));
  const legacy = record(root);
  fs.mkdirSync(legacy.profileDir, { recursive: true });
  fs.writeFileSync(path.join(legacy.profileDir, 'Cookies'), 'managed-only');
  const migration = new ManagedBrowserProfileMigration({ dataDir: root, registry: registry(legacy) });

  const result = await migration.run({ dryRun: true });

  assert.equal(result.profiles[0].status, 'pending');
  assert.equal(result.profiles[0].fromVersion, 1);
  assert.equal(result.profiles[0].toVersion, PROFILE_FORMAT_VERSION);
  assert.equal(fs.existsSync(path.join(root, 'managed-browser', 'profiles', 'v2')), false);
});

test('profile migration copies then atomically cuts over and remains idempotent', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-profile-green-'));
  const legacy = record(root);
  fs.mkdirSync(path.join(legacy.profileDir, 'Default'), { recursive: true });
  fs.writeFileSync(path.join(legacy.profileDir, 'Default', 'Cookies'), 'managed-only');
  const store = registry(legacy);
  const migration = new ManagedBrowserProfileMigration({ dataDir: root, registry: store });

  const first = await migration.run();
  const second = await migration.run();

  assert.equal(first.profiles[0].status, 'migrated');
  assert.equal(second.profiles[0].status, 'ready');
  assert.match(store.current().profileDir, /managed-browser\/profiles\/v2\/ctx-1$/);
  assert.equal(fs.readFileSync(path.join(store.current().profileDir, 'Default', 'Cookies'), 'utf8'), 'managed-only');
  assert.equal(fs.existsSync(path.join(legacy.profileDir, 'Default', 'Cookies')), true, 'rollback source is retained');
  assert.equal(JSON.parse(fs.readFileSync(path.join(store.current().profileDir, '.ctm-profile-format.json'))).version, 2);
  const marker = JSON.parse(fs.readFileSync(path.join(root, 'managed-browser', 'profile-migrations', 'ctx-1.json')));
  assert.equal(marker.phase, 'cutover');
  assert.equal(marker.rollbackAvailable, true);
});

test('profile migration fails before copying when source byte or file budgets are exceeded', async () => {
  for (const budget of [
    { maxSourceBytes: 3, maxFileCount: 10 },
    { maxSourceBytes: 100, maxFileCount: 1 },
  ]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-profile-budget-'));
    const legacy = record(root);
    fs.mkdirSync(legacy.profileDir, { recursive: true });
    fs.writeFileSync(path.join(legacy.profileDir, 'one'), '1234');
    fs.writeFileSync(path.join(legacy.profileDir, 'two'), 'x');
    const store = registry(legacy);
    let copies = 0;
    const migration = new ManagedBrowserProfileMigration({ dataDir: root, registry: store, ...budget,
      copyDirectory: async () => { copies += 1; } });

    await assert.rejects(() => migration.ensureProfile(legacy), { code: 'BROWSER_PROFILE_MIGRATION_BUDGET_EXCEEDED' });
    assert.equal(copies, 0);
    assert.equal(store.current().profileDir, legacy.profileDir);
    assert.equal(fs.existsSync(path.join(root, 'managed-browser', 'profiles', 'v2', 'ctx-1')), false);
    assert.equal((await migration.status()).profiles[0].errorCode, 'BROWSER_PROFILE_MIGRATION_BUDGET_EXCEEDED');
  }
});

test('profile migration deterministically fails before copying when free space cannot cover source plus reserve', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-profile-space-'));
  const legacy = record(root);
  fs.mkdirSync(legacy.profileDir, { recursive: true });
  fs.writeFileSync(path.join(legacy.profileDir, 'Cookies'), 'managed-only');
  const store = registry(legacy);
  let copies = 0;
  const migration = new ManagedBrowserProfileMigration({ dataDir: root, registry: store,
    minFreeBytes: 1024, statfs: async () => ({ bavail: 1n, bsize: 1n }),
    copyDirectory: async () => { copies += 1; } });

  await assert.rejects(() => migration.ensureProfile(legacy), { code: 'BROWSER_PROFILE_MIGRATION_DISK_SPACE_LOW' });
  assert.equal(copies, 0);
  assert.equal(store.current().profileDir, legacy.profileDir);
  assert.equal((await migration.status()).profiles[0].errorCode, 'BROWSER_PROFILE_MIGRATION_DISK_SPACE_LOW');
});

test('failed copy leaves the old profile untouched and Browser Use recoverably unavailable', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-profile-fail-'));
  const legacy = record(root);
  fs.mkdirSync(legacy.profileDir, { recursive: true });
  fs.writeFileSync(path.join(legacy.profileDir, 'sentinel'), 'keep');
  const store = registry(legacy);
  const migration = new ManagedBrowserProfileMigration({
    dataDir: root,
    registry: store,
    copyDirectory: async () => { throw new Error('injected copy fault'); },
  });

  await assert.rejects(() => migration.ensureProfile(legacy), (error) => {
    assert.equal(error.code, 'BROWSER_PROFILE_MIGRATION_UNAVAILABLE');
    assert.equal(error.status, 503);
    assert.equal(error.recoverable, true);
    return true;
  });
  assert.equal(store.current().profileDir, legacy.profileDir);
  assert.equal(fs.readFileSync(path.join(legacy.profileDir, 'sentinel'), 'utf8'), 'keep');
  assert.equal(fs.existsSync(path.join(root, 'managed-browser', 'profiles', 'v2', 'ctx-1')), false);
  const marker = JSON.parse(fs.readFileSync(path.join(root, 'managed-browser', 'profile-migrations', 'ctx-1.json')));
  assert.equal(marker.phase, 'failed');
  assert.equal(marker.rollbackAvailable, true);
  assert.equal(Object.hasOwn(marker, 'errorMessage'), false);
});

test('migration never copies a normal browser profile or a profile outside CTM data', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-profile-fence-'));
  const external = record(root, { profileDir: path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome') });
  let copied = false;
  const migration = new ManagedBrowserProfileMigration({
    dataDir: root,
    registry: registry(external),
    copyDirectory: async () => { copied = true; },
  });

  await assert.rejects(() => migration.ensureProfile(external), { code: 'BROWSER_PROFILE_PATH_INVALID' });
  assert.equal(copied, false);
});

test('migration rejects an internal legacy-profile symlink before copying and preserves the source', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-profile-internal-link-')));
  const legacy = record(root);
  const defaultDir = path.join(legacy.profileDir, 'Default');
  fs.mkdirSync(defaultDir, { recursive: true });
  fs.writeFileSync(path.join(defaultDir, 'Cookies'), 'managed-only');
  fs.symlinkSync('Default', path.join(legacy.profileDir, 'Current'));
  const store = registry(legacy);
  let copied = false;
  const migration = new ManagedBrowserProfileMigration({
    dataDir: root,
    registry: store,
    copyDirectory: async () => { copied = true; },
  });

  await assert.rejects(() => migration.ensureProfile(legacy), {
    code: 'BROWSER_PROFILE_PATH_INVALID',
  });

  assert.equal(copied, false);
  assert.equal(store.current().profileDir, legacy.profileDir);
  assert.equal(fs.readFileSync(path.join(defaultDir, 'Cookies'), 'utf8'), 'managed-only');
  assert.equal(fs.lstatSync(path.join(legacy.profileDir, 'Current')).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(path.join(legacy.profileDir, 'Current')), 'Default');
  assert.equal(fs.existsSync(path.join(root, 'managed-browser', 'profiles', 'v2', 'ctx-1')), false);
});

test('migration rejects a symlink introduced during copy before cutover and preserves the legacy source', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-profile-copy-link-race-'));
  const legacy = record(root);
  fs.mkdirSync(path.join(legacy.profileDir, 'Default'), { recursive: true });
  fs.writeFileSync(path.join(legacy.profileDir, 'Default', 'Cookies'), 'managed-only');
  const store = registry(legacy);
  const migration = new ManagedBrowserProfileMigration({
    dataDir: root,
    registry: store,
    copyDirectory: async (source, target) => {
      await fs.promises.cp(source, target, { recursive: true, errorOnExist: true });
      await fs.promises.symlink('Default', path.join(target, 'Current'));
    },
  });

  await assert.rejects(() => migration.ensureProfile(legacy), {
    code: 'BROWSER_PROFILE_PATH_INVALID',
  });

  assert.equal(store.current().profileDir, legacy.profileDir);
  assert.equal(fs.readFileSync(path.join(legacy.profileDir, 'Default', 'Cookies'), 'utf8'), 'managed-only');
  assert.equal(fs.existsSync(path.join(legacy.profileDir, 'Current')), false);
  assert.equal(fs.existsSync(path.join(root, 'managed-browser', 'profiles', 'v2', 'ctx-1')), false);
});

test('migration revalidates the legacy tree after copy and refuses a source symlink race', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-profile-source-link-race-')));
  const legacy = record(root);
  fs.mkdirSync(path.join(legacy.profileDir, 'Default'), { recursive: true });
  fs.writeFileSync(path.join(legacy.profileDir, 'Default', 'Cookies'), 'managed-only');
  const store = registry(legacy);
  const migration = new ManagedBrowserProfileMigration({
    dataDir: root,
    registry: store,
    copyDirectory: async (source, target) => {
      await fs.promises.cp(source, target, { recursive: true, errorOnExist: true });
      await fs.promises.symlink('Default', path.join(source, 'Current'));
    },
  });

  await assert.rejects(() => migration.ensureProfile(legacy), {
    code: 'BROWSER_PROFILE_PATH_INVALID',
  });

  assert.equal(store.current().profileDir, legacy.profileDir);
  assert.equal(fs.readFileSync(path.join(legacy.profileDir, 'Default', 'Cookies'), 'utf8'), 'managed-only');
  assert.equal(fs.lstatSync(path.join(legacy.profileDir, 'Current')).isSymbolicLink(), true);
  assert.equal(fs.existsSync(path.join(root, 'managed-browser', 'profiles', 'v2', 'ctx-1')), false);
});

test('migration refuses an existing v2 cutover target containing an internal symlink', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-profile-existing-target-link-')));
  const legacy = record(root);
  fs.mkdirSync(legacy.profileDir, { recursive: true });
  fs.writeFileSync(path.join(legacy.profileDir, 'Cookies'), 'managed-only');
  const target = path.join(root, 'managed-browser', 'profiles', 'v2', 'ctx-1');
  fs.mkdirSync(path.join(target, 'Default'), { recursive: true });
  fs.writeFileSync(path.join(target, '.ctm-profile-format.json'), JSON.stringify({ version: 2 }));
  fs.symlinkSync('Default', path.join(target, 'Current'));
  const store = registry(legacy);
  const migration = new ManagedBrowserProfileMigration({ dataDir: root, registry: store });

  await assert.rejects(() => migration.ensureProfile(legacy), {
    code: 'BROWSER_PROFILE_PATH_INVALID',
  });

  assert.equal(store.current().profileDir, legacy.profileDir);
  assert.equal(fs.readFileSync(path.join(legacy.profileDir, 'Cookies'), 'utf8'), 'managed-only');
  assert.equal(fs.lstatSync(path.join(target, 'Current')).isSymbolicLink(), true);
});

test('migration rolls back cutover when the target gains a symlink during the registry update', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-profile-cutover-link-race-')));
  const legacy = record(root);
  fs.mkdirSync(path.join(legacy.profileDir, 'Default'), { recursive: true });
  fs.writeFileSync(path.join(legacy.profileDir, 'Default', 'Cookies'), 'managed-only');
  const store = registry(legacy);
  const compareAndPut = store.compareAndPut.bind(store);
  let injected = false;
  store.compareAndPut = async (next, expected) => {
    const updated = await compareAndPut(next, expected);
    if (!injected && next.profileDir !== legacy.profileDir) {
      injected = true;
      await fs.promises.symlink('Default', path.join(next.profileDir, 'Current'));
    }
    return updated;
  };
  const migration = new ManagedBrowserProfileMigration({ dataDir: root, registry: store });

  await assert.rejects(() => migration.ensureProfile(legacy), {
    code: 'BROWSER_PROFILE_PATH_INVALID',
  });

  assert.equal(store.current().profileDir, legacy.profileDir);
  assert.equal(fs.readFileSync(path.join(legacy.profileDir, 'Default', 'Cookies'), 'utf8'), 'managed-only');
});

test('concurrent per-profile migration performs one copy and one cutover', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-profile-race-'));
  const legacy = record(root);
  fs.mkdirSync(legacy.profileDir, { recursive: true });
  fs.writeFileSync(path.join(legacy.profileDir, 'sentinel'), 'one');
  const store = registry(legacy);
  let copies = 0;
  // The copy used to sleep 20 ms to hold the migration in flight. A test-held gate is the
  // same window without a timer: the copy cannot finish until the test releases it, so the second
  // ensureProfile call is guaranteed to arrive while the first one is still migrating.
  let releaseCopy;
  const copyGate = new Promise((resolve) => { releaseCopy = resolve; });
  const migration = new ManagedBrowserProfileMigration({
    dataDir: root,
    registry: store,
    copyDirectory: async (source, target) => {
      copies += 1;
      await copyGate;
      await fs.promises.cp(source, target, { recursive: true, errorOnExist: true });
    },
  });

  const first = migration.ensureProfile(legacy);
  const second = migration.ensureProfile(legacy);
  releaseCopy();
  const results = await Promise.all([first, second]);
  assert.equal(copies, 1);
  assert.equal(results.every((item) => item.profileDir === store.current().profileDir), true);
});

test('new managed contexts initialize directly at v2 without a legacy copy', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-profile-new-'));
  const next = record(root, {
    profileDir: path.join(root, 'managed-browser', 'profiles', 'v2', 'ctx-1'),
    recordRevision: 1,
  });
  const store = registry(next);
  const migration = new ManagedBrowserProfileMigration({ dataDir: root, registry: store });

  const result = await migration.ensureProfile(next);

  assert.equal(result.profileDir, next.profileDir);
  assert.equal(JSON.parse(fs.readFileSync(path.join(next.profileDir, '.ctm-profile-format.json'))).version, 2);
});

test('browser broker resolves profile migration before opening and allocates new contexts in v2', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-profile-broker-'));
  const legacy = record(root, {
    lastUrl: 'https://example.test/', origin: 'https://example.test', grants: [],
    pageId: 'page-1', navigationEpoch: 0, leaseGeneration: 'lease-1', controlOwner: 'agent',
    processGeneration: 'process-1', status: 'agent_operating',
  });
  fs.mkdirSync(legacy.profileDir, { recursive: true });
  fs.writeFileSync(path.join(legacy.profileDir, 'sentinel'), 'managed');
  const store = registry(legacy);
  const calls = [];
  const adapter = {
    async open(input) { calls.push(input); return { browser: { connected: true }, page: { isClosed: () => false } }; },
    async navigate() {}, async observe() {}, async close() {}, isLive: () => true,
  };
  const migration = new ManagedBrowserProfileMigration({ dataDir: root, registry: store });
  const broker = new BrowserSessionBroker({ registry: store, adapter, dataDir: root, profileMigration: migration,
    setIntervalImpl: () => ({ unref() {} }) });

  await broker._openCurrent(legacy);
  assert.match(calls[0].profileDir, /managed-browser\/profiles\/v2\/ctx-1$/);

  const created = await broker.createContext({ ctmSessionId: 'session-1', providerTurnId: 'turn-1',
    toolCallId: 'call-1', url: 'https://example.test/' });
  assert.match((await store.getOwned(created.ref.contextId, 'session-1')).profileDir,
    /managed-browser\/profiles\/v2\//);
});
