'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// Gate 1 of packages/ctm/.
//
// A REAL (non-sandbox) `--stage` then `--from-staged` apply into a temp HOME, then the BOOT'S OWN
// verdict functions (packages/shared/host-identity.js) on the PROMOTED home, for all four stores the boot
// compares: the brain identity file, the brain kv row, CTM's instance-id.json and CTM's
// instance_identity row. The staged path used to stamp the fingerprints of the STAGE directory; the
// stage is renamed away at promote, so the promoted install booted as a clone.
//
// A non-staged real apply is the control: it stamps the final path directly and must read as the same
// install. Everything lives under os.tmpdir(); no service, port, launchctl or real HOME is touched. The
// host name is read at runtime; fixture ids are invented. A fingerprint VALUE is never printed: every
// assertion message names a store and a reason only.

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

// A legacy install whose four stores carry the LEGACY path's fingerprints (the boot's own formula).
// `homeLink`: the target HOME is reached through a symlink (a spelled path that differs from its
// realpath), so the brain (realpath) and CTM (as spelled) formulas diverge on purpose.
function fixture(t, { homeLink = false } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-staged-identity-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(path.dirname(base), fs.realpathSync(os.tmpdir()), 'the fixture root is under os.tmpdir()');
  const sourceHome = path.join(base, 'source-home');
  const sourceRoot = path.join(sourceHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  const realHome = path.join(base, 'target-home-real');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(realHome, { recursive: true });
  let targetHome = realHome;
  if (homeLink) {
    targetHome = path.join(base, 'target-home-link');
    fs.symlinkSync(realHome, targetHome);
  }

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
  write(path.join(dataDir, CTM_IDENTITY_FILE), identityJson(CTM_ID, ctmLegacy));
  write(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');
  return { base, sourceHome, sourceRoot, dataDir, targetHome, realHome, stage: path.join(base, 'stage') };
}

const maps = (f) => mapsModule.createMaps({ legacy: LEGACY, current: CURRENT, fromHome: f.sourceHome, toHome: f.targetHome });
const finalDataDir = (f) => path.join(f.targetHome, CURRENT.homeDirName, 'data');
const brainDbOf = (f) => path.join(finalDataDir(f), maps(f).mapName(LEGACY.brainDbFile));

// A real apply with every system seam injected (nothing is spawned or started).
const applyOptions = (f, extra = {}) => ({
  from: f.sourceRoot,
  home: f.targetHome,
  verb: 'apply',
  homedir: f.targetHome,
  platform: 'linux',
  port: PORT,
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

// ---- the boot's own formulas, as each boot assembles them -------------------------------------

const realPathDir = (dir) => { try { return fs.realpathSync(dir); } catch { return dir; /* expected: dir not created yet */ } };

function brainLive(dataDir) {
  const realDir = realPathDir(dataDir);
  const dbPath = path.join(realDir, CURRENT.brainDbFile);
  return { realDir, dbPath, fingerprint: computeHostFingerprint({ hostname: HOST, port: '', dbPath }) };
}

const ctmLive = (dataDir) => computeHostFingerprint({ hostname: HOST, port: String(PORT), dbPath: dataDir });

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

function readKv(brainDb) {
  const db = new DatabaseSync(brainDb, { readOnly: true });
  try {
    const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(identityCarry.BRAIN_IDENTITY_KV_KEY);
    return row ? JSON.parse(row.value) : null;
  } finally { db.close(); }
}

function readCtmRow(dataDir) {
  const db = new DatabaseSync(path.join(dataDir, 'core.db'), { readOnly: true });
  try { return db.prepare('SELECT * FROM instance_identity ORDER BY created_at LIMIT 1').get() || null; } finally { db.close(); }
}

// Store-by-store comparison of what is STORED in the promoted home with what the boot computes live.
// Returns store names and reasons only; never a value.
function storeVerdicts(f) {
  const dataDir = finalDataDir(f);
  const brain = brainLive(dataDir);
  const kv = readKv(brainDbOf(f));
  const out = {
    'brain-file': readJson(path.join(dataDir, CURRENT.brainIdentityFile)).hostFingerprint === brain.fingerprint,
    'brain-kv': kv.hostFingerprint === brain.fingerprint,
    'brain-kv-path': kv.identityFilePath === path.join(brain.realDir, CURRENT.brainIdentityFile),
    'ctm-file': readJson(path.join(dataDir, CTM_IDENTITY_FILE)).hostFingerprint === ctmLive(dataDir),
    'ctm-row': readCtmRow(dataDir).host_fingerprint === ctmLive(dataDir),
  };
  return out;
}

// The boot verdicts (packages/shared/host-identity.js ensureHostIdentity), as brain.js / db/parts make the call.
function brainVerdict(f) {
  const brain = brainLive(finalDataDir(f));
  const kv = readKv(brainDbOf(f));
  const compatible = ['', String(PORT)].flatMap((port) => [
    path.join(brain.realDir, CURRENT.brainDbFile), path.join(finalDataDir(f), CURRENT.brainDbFile),
  ].map((dbPath) => computeHostFingerprint({ hostname: HOST, port, dbPath })));
  return ensureHostIdentity({
    dataDir: brain.realDir,
    fileName: CURRENT.brainIdentityFile,
    dbIdentityRow: { instance_id: kv.instanceId, host_fingerprint: kv.hostFingerprint, created_at: kv.createdAt },
    liveHostFingerprint: brain.fingerprint,
    compatibleHostFingerprints: compatible,
    hostname: HOST,
    port: '',
    fallbackInstanceId: `memda-${HOST}`,
  });
}

function ctmVerdict(f) {
  const dataDir = finalDataDir(f);
  const compatible = ['task-manager.db', 'core.db', 'telemetry.db']
    .map((name) => computeHostFingerprint({ hostname: HOST, port: String(PORT), dbPath: path.join(dataDir, name) }));
  return ensureHostIdentity({
    dataDir,
    dbIdentityRow: readCtmRow(dataDir),
    liveHostFingerprint: ctmLive(dataDir),
    compatibleHostFingerprints: compatible,
    hostname: HOST,
    port: String(PORT),
    fallbackInstanceId: `ctm-${HOST}-${PORT}`,
  });
}

function assertNotAClone(f, label) {
  // Stored-vs-live per store first (these name WHICH store is wrong), then the boot's own verdict.
  const stores = storeVerdicts(f);
  const wrong = Object.entries(stores).filter(([, ok]) => !ok).map(([name]) => name);
  assert.deepEqual(wrong, [], `${label}: stored fingerprint does not match the boot formula for the promoted home in store(s): ${wrong.join(', ')}`);
  const brain = brainVerdict(f);
  assert.equal(brain.cloneDetected, false, `${label}: the promoted brain reads as a clone (reason=${brain.reason})`);
  const ctm = ctmVerdict(f);
  assert.equal(ctm.cloneDetected, false, `${label}: the promoted CTM reads as a clone (reason=${ctm.reason})`);
  assert.equal(brain.identity.instanceId, maps(f).mapIdentity(BRAIN_ID), `${label}: brain id carried, not re-minted`);
  assert.equal(ctm.identity.instanceId, maps(f).mapIdentity(CTM_ID), `${label}: CTM id carried, not re-minted`);
}

// ---------------------------------------------------------------------------------------------

test('control: a real NON-staged apply stamps the final path (not a clone, all four stores)', async (t) => {
  const f = fixture(t);
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assertNotAClone(f, 'non-staged');
});

test('a real --stage then --from-staged apply leaves the promoted home NOT a clone (all four stores)', async (t) => {
  const f = fixture(t);
  const result = await stageThenApply(f);
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.ok(result.fromStaged && result.fromStaged.renamed, 'the stage was promoted by rename');
  assertNotAClone(f, 'staged');
});

test('the staged brain kv identityFilePath is realpath(final)/<identity file>', async (t) => {
  const f = fixture(t);
  const result = await stageThenApply(f);
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  const kv = readKv(brainDbOf(f));
  assert.equal(kv.identityFilePath, path.join(fs.realpathSync(finalDataDir(f)), CURRENT.brainIdentityFile), 'identityFilePath names the final data dir');
  assert.equal(kv.identityFilePath.includes(f.stage), false, 'identityFilePath never names the stage');
});

test('a symlinked HOME -- the brain hashes the realpath, CTM hashes the path as spelled', async (t) => {
  const f = fixture(t, { homeLink: true });
  assert.notEqual(fs.realpathSync(f.targetHome), f.targetHome, 'the fixture HOME is a symlink');
  const result = await stageThenApply(f);
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assertNotAClone(f, 'staged+symlinked-home');
  // parity: the installer's own formulas agree with the boot's for the spelled/real dirs
  const spelled = finalDataDir(f);
  assert.notEqual(realPathDir(spelled), spelled, 'spelled and real data dirs differ');
  assert.equal(identityCarry.ctmFingerprint({ dataDir: spelled, port: PORT }), ctmLive(spelled), 'CTM: hashes the spelled path');
  assert.equal(identityCarry.brainFingerprint({ dataDir: spelled, brainDbName: CURRENT.brainDbFile }), brainLive(spelled).fingerprint, 'brain: hashes the realpath');
  assert.notEqual(ctmLive(spelled), ctmLive(realPathDir(spelled)), 'the two formulas really diverge under a symlinked HOME');
});

// ---------------------------------------------------------------------------------------------
// The runtime assertion after promote, and the mutation meta-test that proves it is
// able to fail (the mechanism is not self-comparing).
// ---------------------------------------------------------------------------------------------

const SW = require('../lib/cutover/switch');
const { INTEGRITY_EXIT_CODE } = require('../lib/cutover/integrity-step');
const { formatMigrate } = require('../lib/migrate');
const { projectDirs } = require('../../../tools/lib-repo-layout.js');

// The OLD behaviour, re-created by patching the carry so it hashes the WRITE location (the stage) again.
function mutateCarryToHashTheStage(t) {
  const original = identityCarry.beginCarry;
  identityCarry.beginCarry = (opts) => original({ ...opts, fingerprintDataDir: opts.targetDataDir });
  t.after(() => { identityCarry.beginCarry = original; });
}

// Every fingerprint value this fixture could leak: the stage's, the final's, the legacy's.
function fingerprintValuesOf(f) {
  const stageData = path.join(f.stage, 'target', CURRENT.homeDirName, 'data');
  const values = new Set();
  for (const dir of [stageData, finalDataDir(f), f.dataDir]) {
    values.add(computeHostFingerprint({ hostname: HOST, port: String(PORT), dbPath: dir }));
    values.add(computeHostFingerprint({ hostname: HOST, port: '', dbPath: path.join(realPathDir(dir), CURRENT.brainDbFile) }));
    values.add(computeHostFingerprint({ hostname: HOST, port: '', dbPath: path.join(realPathDir(dir), LEGACY.brainDbFile) }));
  }
  return [...values];
}

function assertNoFingerprintIn(text, f, where) {
  for (const value of fingerprintValuesOf(f)) assert.equal(text.includes(value), false, `${where} must not contain a fingerprint value`);
}

test('a deliberately wrong stamp (carry hashes the stage) fails the migrate step before env/service/start', async (t) => {
  const f = fixture(t);
  mutateCarryToHashTheStage(t);
  const calls = { start: 0, apply: 0 };
  const result = await stageThenApply(f, {
    service: { startService: async () => { calls.start += 1; return { running: true, pid: 1 }; }, stopService: async () => ({ stopped: true }) },
    integrations: {
      planIntegrations: () => ({ items: [], refusals: [] }),
      applyIntegrations: () => { calls.apply += 1; return { applied: [], backedUp: [] }; },
      finalizeIntegrations: () => ({ removed: [] }),
      rollbackIntegrations: () => ({ restored: [] }),
    },
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.ok, false);
  assert.equal(result.identityAssertionFailed, true);
  assert.match(result.refusals.join('\n'), /identity_assertion_failed: brain-file: .*brain-kv: .*ctm-file: .*ctm-row: /s);
  assert.deepEqual(calls, { start: 0, apply: 0 }, 'no service was started and no integration applied');
  assert.equal(result.steps.some((s) => ['env', 'service', 'start'].includes(s.name)), false, 'env/service/start never ran');
  // Counts/stores/reasons only, in every output the run produced.
  assertNoFingerprintIn(JSON.stringify(result), f, 'the result');
  assertNoFingerprintIn(formatMigrate(result), f, 'the printed summary');
  assertNoFingerprintIn(fs.readFileSync(path.join(f.realHome, CURRENT.homeDirName, 'migrate', 'journal.json'), 'utf8'), f, 'the journal');

  // The existing rollback-after-staged-rename path takes the promoted home out again.
  const rolled = await runMigrate({
    from: f.sourceRoot, home: f.targetHome, verb: 'rollback', homedir: f.targetHome, platform: 'linux',
    integrations: { planIntegrations: () => ({ items: [], refusals: [] }), rollbackIntegrations: () => ({ restored: [] }) },
    service: { stopService: async () => ({ stopped: true }) },
    exec: () => ({ status: 0, stdout: '', stderr: '' }),
    log: () => {},
    ...stoppedCheckout(path.dirname(f.targetHome)),
  });
  assert.equal(rolled.exitCode, 0, JSON.stringify(rolled.refusals));
  assert.equal(fs.existsSync(path.join(f.realHome, CURRENT.homeDirName, 'data')), false, 'the promoted home was set aside');
});

test('the unmutated staged run records a green assertion (all four stores, no values)', async (t) => {
  const f = fixture(t);
  const result = await stageThenApply(f);
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.identityAssertion.ok, true);
  assert.deepEqual(result.identityAssertion.checks.map((c) => `${c.store}:${c.ok}`), ['brain-file:true', 'brain-kv:true', 'ctm-file:true', 'ctm-row:true']);
  assertNoFingerprintIn(JSON.stringify(result.identityAssertion), f, 'the assertion report');
});

// The switch driver on top of the real migrator: the mutation fails the cutover BEFORE `start`, with
// INTEGRITY_EXIT_CODE, and the rollback command is still printed (nothing is live yet).
function switchWorld(f) {
  const checkout = path.join(f.targetHome, 'new-co');
  fs.mkdirSync(path.join(checkout, projectDirs().ctm), { recursive: true });
  const legacySource = path.join(f.targetHome, 'legacy-co');
  fs.mkdirSync(legacySource, { recursive: true });
  return { checkout, legacySource };
}

test('through the switch, the mutated carry exits INTEGRITY_EXIT_CODE and `start` never runs', async (t) => {
  const f = fixture(t);
  const synced = await runMigrate({
    verb: 'sync', from: f.sourceRoot, stage: f.stage, homedir: f.targetHome, platform: 'linux', sandbox: true, minFreeGb: 0, log: () => {},
  });
  assert.equal(synced.exitCode, 0, JSON.stringify(synced.refusals));
  mutateCarryToHashTheStage(t);
  const w = switchWorld(f);
  const logged = [];
  const result = await SW.runSwitch({
    fs, platform: 'linux', env: {}, run: () => ({ status: 0, stdout: '' }), exec: () => ({ status: 0, stdout: '', stderr: '' }),
    httpGet: async () => 200, isPortFree: async () => true, listProcesses: () => [], sleep: async () => {}, now: () => 'T0',
    log: (line) => logged.push(String(line)), nodeBin: '/opt/node/bin/node', realHome: true,
    sealStatus: () => ({ ok: true, baseId: 'x', at: new Date().toISOString() }),
    migrate: async (options) => runMigrate(applyOptions(f, { fromStaged: f.stage, verb: options.verb })),
    stage: f.stage, home: f.targetHome, checkout: w.checkout, legacySource: w.legacySource,
  });
  assert.equal(result.exitCode, INTEGRITY_EXIT_CODE, JSON.stringify(result.refusals));
  assert.equal(result.identityAssertionFailed, true);
  assert.ok(result.refusals.some((line) => /identity_assertion_failed/.test(line)), JSON.stringify(result.refusals));
  const started = (name) => result.steps.some((s) => s.name === name && s.state === 'done');
  assert.equal(started('env') || started('service') || started('start'), false, 'env, service and start never ran');
  assert.ok(logged.some((line) => line.startsWith('rollback:')), 'nothing is live, so the rollback command is printed');
  assertNoFingerprintIn(JSON.stringify(result), f, 'the switch result');
  assertNoFingerprintIn(logged.join('\n'), f, 'the switch log');
});
