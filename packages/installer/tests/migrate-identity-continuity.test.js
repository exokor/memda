'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// Identity continuity for packages/ctm.
//
// The identity-continuity root cause: a REAL data-dir move (~/.memda/data -> ~/.memda/data) re-mints
// the CTM instance id because the boot hashes hostname:port:dbPath. This test runs a real
// (non-sandbox) migrate apply into a scratch HOME -- both the non-staged form and the `--stage` then
// `--from-staged` form -- and then runs the BOOT'S OWN verdict (`ensureHostIdentity` from
// packages/shared/host-identity.js, exactly as CTM calls it from
// packages/ctm/db/parts/06-current-hosted.js) on the final `<H>/.memda/data`.
//
// On the unmodified base the staged run stamps the fingerprints of the STAGE directory, which is
// renamed away at promote, so the promoted install boots as a clone (`source: 'clone_detected'`).
// After the fix it reads back as the same install (`source: 'file'`), instance id unchanged.
//
// Everything lives under os.tmpdir(); no service, port, launchctl or real HOME is touched. The host
// name is read at runtime; fixture ids are invented. A fingerprint value is never compared or printed
// by name here beyond the boot's own return value.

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
const { stoppedCheckout } = require('./helpers');
const { computeHostFingerprint, ensureHostIdentity } = require('@memda/shared/host-identity');

const HOST = os.hostname();
const PORT = 4599;
const BRAIN_ID = 'memda-inst-alpha-ab12cd';
const CTM_ID = 'memda-inst-alpha-77cd21';
const CTM_IDENTITY_FILE = 'instance-id.json';

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode: 0o600 });
}

const identityJson = (instanceId, hostFingerprint) => `${JSON.stringify({
  instanceId, createdAt: '2026-01-01T00:00:00.000Z', hostFingerprint, source: 'generated',
}, null, 2)}\n`;

// A legacy install (`<H>/.memda/data`) whose four stores carry the LEGACY path's fingerprints,
// computed with the boot's own formula.
function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-identity-continuity-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(path.dirname(base), fs.realpathSync(os.tmpdir()), 'the fixture root is under os.tmpdir()');
  const sourceHome = path.join(base, 'source-home');
  const sourceRoot = path.join(sourceHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  const targetHome = path.join(base, 'target-home');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(targetHome, { recursive: true });

  const brainDb = path.join(dataDir, LEGACY.brainDbFile);
  const brainLegacy = computeHostFingerprint({ hostname: HOST, port: '', dbPath: brainDb });
  const ctmLegacy = computeHostFingerprint({ hostname: HOST, port: String(PORT), dbPath: dataDir });
  const brain = new DatabaseSync(brainDb);
  brain.exec('CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
  brain.prepare('INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)').run(
    identityCarry.BRAIN_IDENTITY_KV_KEY,
    JSON.stringify({
      instanceId: BRAIN_ID, createdAt: '2026-01-01T00:00:00.000Z', hostFingerprint: brainLegacy,
      identityFilePath: path.join(dataDir, LEGACY.brainIdentityFile), source: 'generated',
    }),
    '2026-01-01 00:00:00',
  );
  brain.close();
  const core = new DatabaseSync(path.join(dataDir, 'core.db'));
  core.exec('CREATE TABLE instance_identity (instance_id TEXT PRIMARY KEY, created_at TEXT, host_fingerprint TEXT, source TEXT, machine_id TEXT)');
  core.prepare('INSERT INTO instance_identity VALUES (?, ?, ?, ?, ?)').run(CTM_ID, '2026-01-01T00:00:00.000Z', ctmLegacy, 'generated', '');
  core.close();
  write(path.join(dataDir, LEGACY.brainIdentityFile), identityJson(BRAIN_ID, brainLegacy));
  // CTM's identity file carries no `source`; the boot's file branch reports it as `file` (the boot
  // writes a minted id's `source` itself, so an untouched carried file reads back as `file`).
  write(path.join(dataDir, CTM_IDENTITY_FILE), `${JSON.stringify({
    instanceId: CTM_ID, createdAt: '2026-01-01T00:00:00.000Z', hostFingerprint: ctmLegacy,
  }, null, 2)}\n`);
  write(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');
  return { base, sourceHome, sourceRoot, dataDir, targetHome, stage: path.join(base, 'stage') };
}

const maps = (f) => mapsModule.createMaps({ legacy: LEGACY, current: CURRENT, fromHome: f.sourceHome, toHome: f.targetHome });
const finalDataDir = (f) => path.join(f.targetHome, CURRENT.homeDirName, 'data');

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

// The CTM boot verdict, as packages/ctm/db/parts/06-current-hosted.js:_primeInstanceIdentityBody
// assembles it: the live fingerprint for the spelled data dir at the port, plus the compatible
// fingerprints of the three databases the resolver knows.
function ctmBootVerdict(f) {
  const dataDir = finalDataDir(f);
  const compatible = ['task-manager.db', 'core.db', 'telemetry.db']
    .map((name) => computeHostFingerprint({ hostname: HOST, port: String(PORT), dbPath: path.join(dataDir, name) }));
  const db = new DatabaseSync(path.join(dataDir, 'core.db'), { readOnly: true });
  let row;
  try { row = db.prepare('SELECT * FROM instance_identity ORDER BY created_at LIMIT 1').get() || null; } finally { db.close(); }
  return ensureHostIdentity({
    dataDir,
    dbIdentityRow: row,
    liveHostFingerprint: computeHostFingerprint({ hostname: HOST, port: String(PORT), dbPath: dataDir }),
    compatibleHostFingerprints: compatible,
    hostname: HOST,
    port: String(PORT),
    fallbackInstanceId: `ctm-${HOST}-${PORT}`,
  });
}

function assertSameInstall(f, label) {
  const ensured = ctmBootVerdict(f);
  assert.equal(ensured.cloneDetected, false, `${label}: the promoted CTM reads as a clone (reason=${ensured.reason})`);
  assert.equal(ensured.identity.source, 'file', `${label}: the boot verdict source is the carried file, not a re-mint`);
  assert.equal(ensured.identity.instanceId, maps(f).mapIdentity(CTM_ID), `${label}: the CTM instance id is unchanged across the move`);
}

test('control: a real NON-staged apply boot-verifies as the same install (source=file, id unchanged)', async (t) => {
  const f = fixture(t);
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assertSameInstall(f, 'non-staged');
  // The final identity file names the carried id, never a re-mint.
  const stored = JSON.parse(fs.readFileSync(path.join(finalDataDir(f), CTM_IDENTITY_FILE), 'utf8'));
  assert.equal(stored.instanceId, maps(f).mapIdentity(CTM_ID));
  assert.notEqual(stored.source, 'clone_detected');
});

test('a real --stage then --from-staged apply boot-verifies as the same install (source=file, id unchanged)', async (t) => {
  const f = fixture(t);
  const result = await stageThenApply(f);
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.ok(result.fromStaged && result.fromStaged.renamed, 'the stage was promoted by rename');
  assertSameInstall(f, 'staged');
});
