'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// Identity coherence (F8 regression): after a migrate apply, a legacy home's `data/github-accounts.json` — class `copy` in
// lib/migrate/file-classes.json — used to arrive byte for byte. Two fields the account store's own
// reader (packages/agent/github/accounts.js) validates then named the OLD install:
//   * `ownerMachineId` kept the LEGACY instance id, while `<data dir>/instance-id.json` was mapped to
//     the CURRENT one (files.js `transformBrainIdentityJson`) -> `account_machine_mismatch`;
//   * every managed `nativeProfiles.<id>.configDir` still named `<home>/<legacy dir>/data/github/profiles/<id>`
//     -> `github_config_conflict` (accounts.js `normalizeNativeProfiles`).
// identity-carry.js re-stamps both to the FINAL data dir and the run's own id map.
//
// Before the carry rewrote `ownerMachineId`, the migrated store threw
// `account_machine_mismatch` when loaded with the migrated id. The fixture is SYNTHETIC under `tmpDir()`;
// no real home, service, port or network. Ids are invented and derived from lib/brand.js, never literals.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const identityCarry = require('../lib/migrate/identity-carry');
const mapsModule = require('../lib/migrate/maps');
const { CURRENT, LEGACY } = require('../lib/brand');
const { tmpDir, stoppedCheckout } = require('./helpers');
const { computeHostFingerprint } = require('@memda/shared/host-identity');
const { REPO_ROOT, projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout.js');
const { projectBinDirName } = require('@memda/shared/repo-root.js');

// The agent project's directory comes from the layout table, never a literal (layout-literal-lint).
const AGENT_DIR = projectDirs()[NAME_TO_PROJECT.get('@memda/agent')];
// eslint-disable-next-line import/no-dynamic-require
const { createGithubAccountStore } = require(path.join(REPO_ROOT, AGENT_DIR, 'github', 'accounts'));
// The repair tool the F8 incident was fixed forward with (packages/ctm/bin/repair-cutover-identity.js).
// The ctm dir likewise comes from the layout table; REPO_ROOT (resolved by the layout module from its own
// location) keeps resolution inside THIS checkout, so a multi-file run whose hermetic env dropped
// NODE_OPTIONS cannot fall through to an enclosing tree that predates the tool.
const CTM_DIR = projectDirs()[NAME_TO_PROJECT.get('@memda/ctm')];
// The project's (unrenamed) script-dir name comes from packages/shared/repo-root.js, never a literal
// (layout-literal-lint): the export carries `packages/ctm/bin/` and never renames that segment.
const CTM_BIN_DIR = projectBinDirName(path.join(REPO_ROOT, CTM_DIR));
// eslint-disable-next-line import/no-dynamic-require
const repairIdentity = require(path.join(REPO_ROOT, CTM_DIR, CTM_BIN_DIR, 'repair-cutover-identity.js'));

const HOST = os.hostname();
const PORT = 4599;
// Invented ids, built from the brand table so the export renames them exactly as it renames the code.
const LEGACY_CTM_ID = `${LEGACY.identityPrefix}inst-alpha-77cd21`;
const LEGACY_BRAIN_ID = `${LEGACY.identityPrefix}inst-alpha-ab12cd`;
const CURRENT_CTM_ID = `${CURRENT.identityPrefix}inst-alpha-77cd21`;
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

function write(file, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
}
const identityJson = (id, fp) => `${JSON.stringify({ instanceId: id, createdAt: '2026-01-01T00:00:00.000Z', hostFingerprint: fp, source: 'generated' }, null, 2)}\n`;
const silent = { write() {}, log() {} };

// A legacy install whose account store names the LEGACY id and the LEGACY managed-profile dir, plus the
// four identity stores the boot compares (mirrors migrate-github-profiles-carry.test.js / the staged test).
function fixture(t) {
  const base = tmpDir(t, 'migrate-github-accounts-');
  const sourceHome = path.join(base, 'source-home');
  const sourceRoot = path.join(sourceHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  const targetHome = path.join(base, 'target-home');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(targetHome, { recursive: true });

  const brainDb = path.join(dataDir, LEGACY.brainDbFile);
  const brainFp = computeHostFingerprint({ hostname: HOST, port: '', dbPath: brainDb });
  const ctmFp = computeHostFingerprint({ hostname: HOST, port: String(PORT), dbPath: dataDir });
  const brain = new DatabaseSync(brainDb);
  brain.exec('CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
  brain.prepare('INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)').run(
    identityCarry.BRAIN_IDENTITY_KV_KEY,
    JSON.stringify({ instanceId: LEGACY_BRAIN_ID, createdAt: '2026-01-01T00:00:00.000Z', hostFingerprint: brainFp, identityFilePath: path.join(dataDir, LEGACY.brainIdentityFile), source: 'generated' }),
    '2026-01-01 00:00:00',
  );
  brain.close();
  const core = new DatabaseSync(path.join(dataDir, 'core.db'));
  core.exec('CREATE TABLE instance_identity (instance_id TEXT PRIMARY KEY, created_at TEXT, host_fingerprint TEXT, source TEXT, machine_id TEXT)');
  core.prepare('INSERT INTO instance_identity VALUES (?, ?, ?, ?, ?)').run(LEGACY_CTM_ID, '2026-01-01T00:00:00.000Z', ctmFp, 'generated', '');
  core.close();
  write(path.join(dataDir, LEGACY.brainIdentityFile), identityJson(LEGACY_BRAIN_ID, brainFp));
  write(path.join(dataDir, 'instance-id.json'), identityJson(LEGACY_CTM_ID, ctmFp));
  write(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  // The account store: one managed profile (configDir = the legacy profile dir) and one non-managed
  // profile naming a path this install does not own (kept verbatim).
  const external = path.join(base, 'elsewhere', 'gh-config');
  const legacyProfiles = path.join(dataDir, 'github', 'profiles');
  write(path.join(dataDir, 'github-accounts.json'), `${JSON.stringify({
    version: 1,
    revision: 3,
    ownerMachineId: LEGACY_CTM_ID,
    nativeGh: null,
    nativeProfiles: {
      [A]: { configDir: path.join(legacyProfiles, A), source: 'managed' },
      [B]: { configDir: external, source: 'native' },
    },
    accounts: [],
    bindings: { machine: null, projects: {} },
  }, null, 4)}\n`);
  fs.mkdirSync(path.join(legacyProfiles, A), { recursive: true });
  return { base, sourceHome, sourceRoot, dataDir, targetHome, external, stage: path.join(base, 'stage') };
}

const finalDataDir = (f) => path.join(f.targetHome, CURRENT.homeDirName, 'data');
const migratedPaths = (f) => {
  const root = path.join(f.targetHome, CURRENT.homeDirName);
  const stateDir = path.join(root, 'data');
  return { root, stateDir, profileDir: path.join(stateDir, 'github', 'profiles'), accountFile: path.join(stateDir, 'github-accounts.json') };
};
// The id the MIGRATED install reads for itself: its own CTM identity file, exactly the file
// packages/agent/github/runtime.js resolves the store's machineId from.
const migratedIdentity = (f) => JSON.parse(fs.readFileSync(path.join(finalDataDir(f), 'instance-id.json'), 'utf8'));

const applyOptions = (f, extra = {}) => ({
  from: f.sourceRoot, home: f.targetHome, verb: 'apply', homedir: f.targetHome, platform: 'linux', port: PORT,
  integrations: {
    planIntegrations: () => ({ items: [], refusals: [] }),
    applyIntegrations: () => ({ applied: [], backedUp: [] }),
    finalizeIntegrations: () => ({ removed: [] }),
    rollbackIntegrations: () => ({ restored: [] }),
  },
  service: { startService: async () => ({ running: true, pid: 4242 }), stopService: async () => ({ stopped: true }) },
  exec: (file, args = []) => (args.includes('is-active') ? { status: 0, stdout: 'inactive\n', stderr: '' } : { status: 0, stdout: '', stderr: '' }),
  log: () => {},
  ...stoppedCheckout(path.dirname(f.targetHome)),
  ...extra,
});

async function stageThenApply(f, extra = {}) {
  const synced = await runMigrate({
    verb: 'sync', from: f.sourceRoot, stage: f.stage, homedir: f.targetHome, platform: 'linux', sandbox: true, minFreeGb: 0, log: () => {},
  });
  assert.equal(synced.exitCode, 0, `stage run: ${JSON.stringify(synced.refusals)}`);
  return runMigrate(applyOptions(f, { fromStaged: f.stage, ...extra }));
}

// Load the migrated store through its REAL reader with the migrated install's OWN id, and prove the
// three F8 verdicts. Throws (account_machine_mismatch / github_config_conflict) on the pre-fix bytes.
async function assertStoreLoads(f) {
  const identity = migratedIdentity(f);
  assert.equal(identity.instanceId, CURRENT_CTM_ID, 'the migrated CTM identity file holds the mapped id');
  const paths = migratedPaths(f);
  const store = createGithubAccountStore({
    paths, machineId: identity.instanceId, priorMachineIds: identity.priorInstanceIds || [],
  });
  const snap = await store.getSnapshot();
  assert.equal(snap.ownerMachineId, identity.instanceId, 'the store is owned by the migrated install');
  assert.equal(snap.nativeProfiles[A].configDir, path.join(paths.profileDir, A), 'managed configDir is under the NEW home');
  assert.deepEqual(snap.nativeProfiles[B], { configDir: f.external, source: 'native' }, 'non-managed profile is untouched');
  return snap;
}

// ---- F8: the migrated store must load at the migrated home ------------------------------------

test('F8 (non-staged): a real apply re-owns the store and moves the managed profile into the new home', async (t) => {
  const f = fixture(t);
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.filesVerify.ok, true, JSON.stringify(result.filesVerify));

  // The bytes on disk carry the mapped id and the final profile dir -- not merely accepted via lineage.
  const stored = JSON.parse(fs.readFileSync(migratedPaths(f).accountFile, 'utf8'));
  assert.equal(stored.ownerMachineId, CURRENT_CTM_ID);
  assert.equal(stored.nativeProfiles[A].configDir, path.join(migratedPaths(f).profileDir, A));
  assert.equal(stored.revision, 3, 'the carry leaves the source revision as it found it');

  await assertStoreLoads(f);
});

test('F8 (staged): a --stage then --from-staged apply re-owns the store just the same', async (t) => {
  const f = fixture(t);
  const result = await stageThenApply(f);
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.ok(result.fromStaged && result.fromStaged.renamed, 'the stage was promoted by rename');

  const stored = JSON.parse(fs.readFileSync(migratedPaths(f).accountFile, 'utf8'));
  assert.equal(stored.ownerMachineId, CURRENT_CTM_ID);
  assert.equal(stored.nativeProfiles[A].configDir, path.join(migratedPaths(f).profileDir, A));
  assert.equal(stored.nativeProfiles[A].configDir.includes(f.stage), false, 'the profile path never names the stage');

  await assertStoreLoads(f);
});

// The carry's own unit seam: planIdentityCarry -> stampGithubProfiles on a scratch data dir.
test('F8: the carry maps a brand-spelled ownerMachineId and only paths inside the home; foreign data is verbatim', (t) => {
  const base = tmpDir(t, 'migrate-github-carry-unit-');
  const dataDir = path.join(base, 'data');
  const fromHome = path.join(base, 'from-home');
  const toHome = path.join(base, 'to-home');
  const maps = mapsModule.createMaps({ legacy: LEGACY, current: CURRENT, fromHome, toHome });
  fs.mkdirSync(dataDir, { recursive: true });
  const foreign = path.join(base, 'other-home', 'gh');
  write(path.join(dataDir, 'github-accounts.json'), `${JSON.stringify({
    version: 1,
    revision: 2,
    ownerMachineId: 'ctm-not-a-brand-id-0001',
    nativeGh: null,
    nativeProfiles: {
      [A]: { configDir: path.join(fromHome, LEGACY.homeDirName, 'data', 'github', 'profiles', A), source: 'managed' },
      [B]: { configDir: foreign, source: 'managed' },
    },
    accounts: [],
    bindings: { machine: null, projects: {} },
  })}\n`);
  const plan = identityCarry.planIdentityCarry({ targetDataDir: dataDir, fingerprintDataDir: toHome, maps });
  const files = identityCarry.stampGithubProfiles({ plan, targetDataDir: dataDir });
  assert.equal(files, 1, 'the store was rewritten');
  const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'github-accounts.json'), 'utf8'));
  // No brand prefix on the id -> mapIdentity is the identity -> left exactly as written.
  assert.equal(stored.ownerMachineId, 'ctm-not-a-brand-id-0001');
  // A managed configDir is normalised to the final profile dir whatever the source spelled.
  assert.equal(stored.nativeProfiles[A].configDir, path.join(toHome, 'github', 'profiles', A));
  assert.equal(stored.nativeProfiles[B].configDir, path.join(toHome, 'github', 'profiles', B));
  // A second stamp is a byte no-op.
  const afterFirst = fs.readFileSync(path.join(dataDir, 'github-accounts.json'), 'utf8');
  assert.equal(identityCarry.stampGithubProfiles({ plan, targetDataDir: dataDir }), 0, 'already consistent');
  assert.equal(fs.readFileSync(path.join(dataDir, 'github-accounts.json'), 'utf8'), afterFirst);
});

// ---- the repair tool (F8 fix-forward for an already-re-minted box) -----------------------------

test('repair: an already-re-minted store is re-owned by repair-cutover-identity.js; the dry run writes nothing', async (t) => {
  const base = tmpDir(t, 'migrate-github-repair-');
  const root = path.join(base, CURRENT.homeDirName);
  const dataDir = path.join(root, 'data');
  const profileDir = path.join(dataDir, 'github', 'profiles');
  fs.mkdirSync(path.join(profileDir, A), { recursive: true });
  write(path.join(dataDir, 'instance-id.json'), identityJson(CURRENT_CTM_ID, computeHostFingerprint({ hostname: HOST, port: String(PORT), dbPath: dataDir })));

  const stale = `${JSON.stringify({
    version: 1,
    revision: 7,
    ownerMachineId: LEGACY_CTM_ID,
    nativeGh: null,
    nativeProfiles: { [A]: { configDir: path.join(dataDir, 'github', 'profiles-old', A), source: 'managed' } },
    accounts: [],
    bindings: { machine: null, projects: {} },
  }, null, 2)}\n`;
  const accountFile = path.join(dataDir, 'github-accounts.json');
  write(accountFile, stale);

  // Dry run: exit 2 (would change) and the file is untouched.
  assert.equal(repairIdentity.run(['--data-dir', dataDir], { stdout: silent, stderr: silent }), 2);
  assert.equal(fs.readFileSync(accountFile, 'utf8'), stale, 'the dry run changes nothing');

  // Apply: re-owned to the migrated id, managed path moved into the new home, revision bumped once.
  assert.equal(repairIdentity.run(['--data-dir', dataDir, '--apply'], { stdout: silent, stderr: silent }), 0);
  const fixed = JSON.parse(fs.readFileSync(accountFile, 'utf8'));
  assert.equal(fixed.ownerMachineId, CURRENT_CTM_ID);
  assert.equal(fixed.nativeProfiles[A].configDir, path.join(profileDir, A));
  assert.equal(fixed.revision, 8);

  // The repaired store loads through its real reader with the migrated id, no mismatch, no conflict.
  const store = createGithubAccountStore({
    paths: { root, stateDir: dataDir, profileDir, accountFile }, machineId: CURRENT_CTM_ID,
  });
  const snap = await store.getSnapshot();
  assert.equal(snap.ownerMachineId, CURRENT_CTM_ID);
  assert.equal(snap.nativeProfiles[A].configDir, path.join(profileDir, A));
});
