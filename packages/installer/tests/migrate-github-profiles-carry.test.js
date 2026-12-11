'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// Profile-path coherence: after a cut-over the
// GitHub account store's managed profile paths name the FINAL data dir (the exact check
// packages/agent/github/accounts.js enforces), non-managed profiles are untouched, and the legacy home's
// overlay files are byte-identical. Synthetic fixture under os.tmpdir(); no service, no real HOME.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const identityCarry = require('../lib/migrate/identity-carry');
const { CURRENT, LEGACY } = require('../lib/brand');
const { tmpDir, stoppedCheckout } = require('./helpers');
const { computeHostFingerprint } = require('@memda/shared/host-identity');

const { REPO_ROOT, projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout.js');

// The agent project's directory comes from the layout table, never a literal (layout-literal-lint).
const AGENT_DIR = projectDirs()[NAME_TO_PROJECT.get('@memda/agent')];
// eslint-disable-next-line import/no-dynamic-require
const { createGithubAccountStore } = require(path.join(REPO_ROOT, AGENT_DIR, 'github', 'accounts'));

const HOST = os.hostname();
const PORT = 4599;
const OWNER = 'ctm-fixture-owner';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const N = '33333333-3333-4333-8333-333333333333';

function write(file, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
}
const identityJson = (id, fp) => `${JSON.stringify({ instanceId: id, createdAt: '2026-01-01T00:00:00.000Z', hostFingerprint: fp, source: 'generated' }, null, 2)}\n`;

function fixture(t) {
  const base = tmpDir(t, 'migrate-github-profiles-');
  const sourceHome = path.join(base, 'source-home');
  const sourceRoot = path.join(sourceHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  const targetHome = path.join(base, 'target-home');
  fs.mkdirSync(dataDir, { recursive: true });
  const brainDb = path.join(dataDir, LEGACY.brainDbFile);
  const brainFp = computeHostFingerprint({ hostname: HOST, port: '', dbPath: brainDb });
  const ctmFp = computeHostFingerprint({ hostname: HOST, port: String(PORT), dbPath: dataDir });
  const brain = new DatabaseSync(brainDb);
  brain.exec('CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
  brain.prepare('INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)').run(
    identityCarry.BRAIN_IDENTITY_KV_KEY,
    JSON.stringify({ instanceId: 'memda-inst-alpha-ab12cd', createdAt: '2026-01-01T00:00:00.000Z', hostFingerprint: brainFp, identityFilePath: path.join(dataDir, LEGACY.brainIdentityFile), source: 'generated' }),
    '2026-01-01 00:00:00',
  );
  brain.close();
  const core = new DatabaseSync(path.join(dataDir, 'core.db'));
  core.exec('CREATE TABLE instance_identity (instance_id TEXT PRIMARY KEY, created_at TEXT, host_fingerprint TEXT, source TEXT, machine_id TEXT)');
  core.prepare('INSERT INTO instance_identity VALUES (?, ?, ?, ?, ?)').run('memda-inst-alpha-77cd21', '2026-01-01T00:00:00.000Z', ctmFp, 'generated', '');
  core.close();
  write(path.join(dataDir, LEGACY.brainIdentityFile), identityJson('memda-inst-alpha-ab12cd', brainFp));
  write(path.join(dataDir, 'instance-id.json'), identityJson('memda-inst-alpha-77cd21', ctmFp));
  write(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  const external = path.join(base, 'elsewhere', 'gh-config');
  const legacyProfiles = path.join(dataDir, 'github', 'profiles');
  write(path.join(dataDir, 'github-accounts.json'), `${JSON.stringify({
    version: 1,
    revision: 3,
    ownerMachineId: OWNER,
    nativeGh: null,
    nativeProfiles: {
      [A]: { configDir: path.join(legacyProfiles, A), source: 'managed' },
      [B]: { configDir: path.join(legacyProfiles, B), source: 'managed' },
      [N]: { configDir: external, source: 'native' },
    },
    accounts: [],
    bindings: { machine: null, projects: {} },
  }, null, 4)}\n`);
  fs.mkdirSync(path.join(legacyProfiles, A), { recursive: true });

  // The legacy home's owner overlay: a real file, plus a symlinked layer (the live boxes link
  // overlays/personal into a private checkout outside the home).
  const privateOverlay = path.join(base, 'private-checkout', 'overlays');
  write(path.join(privateOverlay, 'feature-defaults.json'), '{ "memda_memda_telemetry": true }\n');
  write(path.join(sourceRoot, 'overlays', 'company', 'feature-defaults.json'), '{ "memda_memda_telemetry": false }\n');
  fs.symlinkSync(privateOverlay, path.join(sourceRoot, 'overlays', 'personal'));
  return { base, sourceHome, sourceRoot, dataDir, targetHome, external, privateOverlay };
}

const finalDataDir = (f) => path.join(f.targetHome, CURRENT.homeDirName, 'data');

const applyOptions = (f) => ({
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
});

// Every file under `dir` (symlinks followed) as `relative path -> bytes`.
function snapshot(dir, prefix = '') {
  const out = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) Object.assign(out, snapshot(full, `${prefix}${name}/`));
    else out[`${prefix}${name}`] = fs.readFileSync(full, 'utf8');
  }
  return out;
}

test('a real run rewrites managed configDir to the final data dir; non-managed is untouched; accounts.js accepts it', async (t) => {
  const f = fixture(t);
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(result.filesVerify.ok, true, JSON.stringify(result.filesVerify));

  const file = path.join(finalDataDir(f), 'github-accounts.json');
  const text = fs.readFileSync(file, 'utf8');
  const stored = JSON.parse(text);
  const profileDir = path.join(finalDataDir(f), 'github', 'profiles');
  assert.equal(stored.nativeProfiles[A].configDir, path.join(profileDir, A));
  assert.equal(stored.nativeProfiles[B].configDir, path.join(profileDir, B));
  assert.deepEqual(stored.nativeProfiles[N], { configDir: f.external, source: 'native' }, 'non-managed profile untouched');
  assert.equal(stored.ownerMachineId, OWNER, 'only the profile paths change');
  assert.equal(stored.revision, 3);
  assert.match(text, /^\{\n {4}"version"/, 'the source indentation is kept');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  // The enforcing reader: the migrated file is accepted with no github_config_conflict.
  const root = path.join(f.targetHome, CURRENT.homeDirName);
  const paths = { root, stateDir: finalDataDir(f), profileDir, accountFile: file };
  const snap = await createGithubAccountStore({ paths, machineId: OWNER }).getSnapshot();
  assert.deepEqual(Object.keys(snap.nativeProfiles).sort(), [A, B, N]);

  // The re-stamp is on the manifest, so verify-files passed above and a resume would too.
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'migrate', 'files-manifest.json'), 'utf8'));
  const entry = manifest.entries.find((item) => item.rel === 'data/github-accounts.json');
  assert.ok(entry, 'github-accounts.json has a manifest entry');
  assert.equal(entry.modified, 'identity-carry');
});

test('a real run leaves the legacy home (overlays included) byte-identical', async (t) => {
  const f = fixture(t);
  const before = snapshot(f.sourceRoot);
  const privateBefore = snapshot(f.privateOverlay);
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.deepEqual(snapshot(f.sourceRoot), before, 'the legacy home is unchanged');
  assert.deepEqual(snapshot(f.privateOverlay), privateBefore, 'the checkout the legacy overlay links into is unchanged');
  assert.equal(fs.lstatSync(path.join(f.sourceRoot, 'overlays', 'personal')).isSymbolicLink(), true);
});
