'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The real cut-over's IDENTITY CARRY (packages/installer/lib/migrate/identity-carry.js).
//
// The host identity the boot compares is a hash of the DATA PATH, so a migrated install used to boot as
// a CLONE: a new instance id is minted, the brain switches to observer (it stops answering inbound) and
// its loop checkpoints are wiped, and CTM records `clone_detected`. A REHEARSAL must keep that verdict
// -- a copy must never become a responder beside the live install -- so the carry runs on the real run
// (`--apply`, not `--sandbox`) only.
//
// Everything here is evaluated with the BOOT'S OWN functions, never with the migrator's copy of the
// formula: packages/shared/host-identity.js `computeHostFingerprint` (the one both boot contexts call) and
// `ensureHostIdentity` (the verdict). Each boot's CONTEXT -- which path is hashed, at which port -- is
// assembled in `brainBootContext` / `ctmBootVerdict` below, mirroring
// packages/agent/lib/brain-host-identity.js `brainHostIdentityContext` and CTM's `_hostIdentityFingerprints`;
// the parity test at the bottom compares the migrator's re-implementation against
// `computeHostFingerprint` for exactly those inputs.
//
// Safety: every fixture lives under os.tmpdir() (asserted before the first write), no service is
// stopped or started, no launchctl/systemctl is spawned -- the system seams are injected -- and no real
// HOME, data dir or port is ever touched. Fixture ids are invented; the host name is read at runtime.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate, formatMigrate } = require('../lib/migrate');
const mapsModule = require('../lib/migrate/maps');
const identityCarry = require('../lib/migrate/identity-carry');
const { readManifest, verifyFiles, sha256FileSync } = require('../lib/migrate/files-manifest');
const { runTransformer } = require('../lib/migrate/files');
const { CURRENT, LEGACY } = require('../lib/brand');
const { tmpDir, stoppedCheckout } = require('./helpers');
// The boot's own identity code: the fingerprint formula, the locator formula and the verdict, all from
// the shared module the boot itself calls (packages/agent/lib/brain-host-identity.js requires the same one).
const { computeHostFingerprint, computeHostLocator, ensureHostIdentity } = require('@memda/shared/host-identity');

// The host name is never a literal (this tree is published): the fingerprint is computed for THIS
// machine, exactly as the boot computes it.
const HOST = os.hostname();
// The base port both the "legacy" and the target install run on: the only input the cut-over changes is
// the PATH, which is what the carry exists for.
const PORT = 4599;
const BRAIN_ID = 'memda-inst-alpha-ab12cd';
const CTM_ID = 'memda-inst-alpha-77cd21';
const CTM_IDENTITY_FILE = 'instance-id.json';
// The hashed OS machine id a real install stores (readOsMachineIdHash): a fixed value is injected here
// so the rename facts are deterministic, exactly as the boot injects it (`options.machineId`).
const MACHINE_ID = 'machine-hash-0123456789ab';
// A hostname the first boot may compute instead of the migrator's (the macOS `.local` flip the
// host-rename rule exists for). Never equal to `HOST`, so the carried fingerprint cannot match.
const FLIPPED_HOST = `${HOST}-flipped`;

// The SOURCE install's brain file: the fixture builds a LEGACY home, and the run renames the file on
// the way out (see targetBrainDbOf below).
const brainDbPath = (dataDir) => path.join(dataDir, LEGACY.brainDbFile);

function write(file, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
}

function identityJson(instanceId, hostFingerprint, extra = {}) {
  return `${JSON.stringify({ instanceId, createdAt: '2026-01-01T00:00:00.000Z', hostFingerprint, source: 'generated', ...extra }, null, 2)}\n`;
}

// The brain's identity FILE and its identity ROWS naming different ids is
// the state `packages/shared/host-identity.js:141` calls `identity_file_db_mismatch` and answers by MINTING a
// fresh id (`:145-167`). It is no longer a warning line: the run REFUSES BY NAME at plan time, before
// any write, and never reconciles the two sides (identity-carry.js `identityDisagreementRefusal`).
const IDENTITY_REFUSAL_RE = /refusing: the brain's identity file \S+ and its identity rows \(kv_store\.brain_instance_identity, brain_local_identity\) disagree; /;
// The id only the FILE carries, when a test seeds the disagreement.
const BRAIN_FILE_ONLY_ID = 'memda-inst-beta-5150aa';

// A synthetic legacy install: a brain DB whose kv row and identity file carry the LEGACY path's
// fingerprint, and CTM's own identity file + instance_identity row, also stamped for the LEGACY path --
// both computed with the boot's own formula, never with the migrator's.
//
// `brainFileInstanceId` seeds the one shape a legacy home can arrive in and the migrator must not
// "fix": the identity FILE naming an id the kv ROW does not (the boot then treats the install as a
// clone and mints a new id).
function fixture(t, { brainFileInstanceId = BRAIN_ID } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-identity-carry-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');

  const sourceHome = path.join(base, 'source-home');
  const sourceRoot = path.join(sourceHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  const targetHome = path.join(base, 'target-home');
  fs.mkdirSync(dataDir, { recursive: true });

  // The brain's formula is the FILE's real path and NO port; CTM's is the data DIR and CTM_PORT.
  const brainLegacy = computeHostFingerprint({ hostname: HOST, port: '', dbPath: brainDbPath(dataDir) });
  const brainLegacyLocator = computeHostLocator({ port: '', dbPath: brainDbPath(dataDir) });
  const ctmLegacy = computeHostFingerprint({ hostname: HOST, port: String(PORT), dbPath: dataDir });
  const ctmLegacyLocator = computeHostLocator({ port: String(PORT), dbPath: dataDir });

  const brain = new DatabaseSync(brainDbPath(dataDir));
  brain.exec('CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
  brain.prepare('INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)').run(
    identityCarry.BRAIN_IDENTITY_KV_KEY,
    JSON.stringify({
      instanceId: BRAIN_ID,
      createdAt: '2026-01-01T00:00:00.000Z',
      hostFingerprint: brainLegacy,
      identityFilePath: path.join(dataDir, LEGACY.brainIdentityFile),
      source: 'generated',
      // The rename facts a real install's kv row carries (brainIdentityRenameFields), so the boot's
      // `_isHostRename` can tell a hostname flip from a clone.
      machineId: MACHINE_ID,
      hostLocator: brainLegacyLocator,
    }),
    '2026-01-01 00:00:00',
  );
  brain.close();

  const core = new DatabaseSync(path.join(dataDir, 'core.db'));
  core.exec('CREATE TABLE instance_identity (instance_id TEXT PRIMARY KEY, created_at TEXT, host_fingerprint TEXT, source TEXT, machine_id TEXT)');
  core.prepare('INSERT INTO instance_identity VALUES (?, ?, ?, ?, ?)').run(CTM_ID, '2026-01-01T00:00:00.000Z', ctmLegacy, 'generated', MACHINE_ID);
  core.close();

  // The identity FILES carry the same rename facts the real files do (writeIdentityFile writes
  // machineId/hostLocator when set). The CTM file's locator is CTM's own formula (data dir + port).
  write(path.join(dataDir, LEGACY.brainIdentityFile), identityJson(brainFileInstanceId, brainLegacy, { machineId: MACHINE_ID, hostLocator: brainLegacyLocator }));
  write(path.join(dataDir, CTM_IDENTITY_FILE), identityJson(CTM_ID, ctmLegacy, { machineId: MACHINE_ID, hostLocator: ctmLegacyLocator }));
  // The legacy `.env`: both default-changed settings stated explicitly, so a real (unsandboxed) --apply
  // is a complete plan and does not refuse at the plan stage over an `assumed-default` pin. TEST-NET
  // host only; nothing resolves or connects.
  write(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  return { base, sourceHome, sourceRoot, dataDir, targetHome, brainLegacy, brainLegacyLocator, ctmLegacy, ctmLegacyLocator };
}

const targetRootOf = (f) => path.join(f.targetHome, CURRENT.homeDirName);
const targetDataDirOf = (f) => path.join(targetRootOf(f), 'data');
// The TARGET's brain file is named by the run's own map, never by the legacy literal (files.js
// `brainPlan`'s `mapped(file)`: `maps.mapName(path.basename(file))`). In tools that map is the
// identity, so the two spellings coincide; in the export the target holds the new brand's name
// (`<legacy>-brain.db` -> `<current>-brain.db`) and a legacy literal names a file the run never wrote.
const targetBrainDbOf = (f) => path.join(targetDataDirOf(f), runMaps(f).mapName(LEGACY.brainDbFile));

// A real `--apply` with every system seam injected: the supervisor probe reads DOWN, so the
// quiesce step passes without spawning anything; the target has no checkout, so no service is started.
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

// ---- evaluating a boot ------------------------------------------------------------------------
//
// The verdict exactly as the boot reaches it: the live fingerprint the install computes for its OWN
// path on this host, plus every stored fingerprint, through `ensureHostIdentity` (packages/shared/host-identity.js
// -- the same call packages/agent/brain.js `_ensureBrainHostIdentity` and CTM's
// db/parts/06-current-hosted.js `_primeInstanceIdentityBody` make).

function readBrainIdentityKv(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(identityCarry.BRAIN_IDENTITY_KV_KEY);
    if (!row || !row.value) return null;
    const parsed = JSON.parse(row.value);
    return {
      instance_id: String(parsed.instanceId || '').trim(),
      host_fingerprint: String(parsed.hostFingerprint || '').trim(),
      created_at: String(parsed.createdAt || '').trim(),
      // The rename facts the kv row carries (packages/agent/brain.js `_readBrainIdentityKv` ->
      // `brainIdentityRenameFields`), so `ensureHostIdentity` can recognize a hostname flip.
      machine_id: String(parsed.machineId || '').trim(),
      host_locator: String(parsed.hostLocator || '').trim(),
    };
  } finally {
    db.close();
  }
}

// `fs.realpathSync` with the boot's documented fallback (`_realPathDir`: a dir the first boot has not
// created yet resolves as spelled).
function realPathDir(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir; // expected: ENOENT on a directory this fixture never created
  }
}

// The brain's own boot context, exactly as packages/agent/lib/brain-host-identity.js `brainHostIdentityContext`
// assembles it: `dataDir` is the REAL path of the database's directory, `fileName` is the brain's own
// identity file (CURRENT.brainIdentityFile == that module's `BRAIN_IDENTITY_FILE`, the constant
// packages/installer/lib/brand.js:290 cites), `port` is EMPTY and the host is `os.hostname()` -- the formula is
// pure, so the brain FILE's real path is the whole identity.
//
// It is spelled out here rather than required: tools/layout-literal-lint.js rejects a test file that
// spells the agent project's directory as a literal, and tools/dynamic-require-lint.js rejects the
// computed `require(path.join(...))` that would replace the literal. The
// verdict below still comes from the boot's OWN `ensureHostIdentity`, and the parity test at the bottom
// compares identity-carry's re-implementation against the boot's own `computeHostFingerprint` for
// exactly these inputs.
function brainBootContext(dataDir, { hostname = os.hostname(), machineId = MACHINE_ID } = {}) {
  const realDir = realPathDir(dataDir);
  const fingerprintDbPath = path.join(realDir, CURRENT.brainDbFile);
  // `legacyBrainHostFingerprints`: the shapes THIS install may already hold a stamp for -- its own file
  // and dir spellings, at the ports it can run on. Never the legacy home's path, which is exactly why a
  // moved install reads as a clone.
  const paths = new Set([
    fingerprintDbPath,
    path.join(dataDir, CURRENT.brainDbFile),
    path.join(realDir, 'task-manager.db'),
    path.join(dataDir, 'task-manager.db'),
  ]);
  const compatibleHostFingerprints = [...new Set(['', String(PORT)])]
    .flatMap((port) => [...paths].map((dbPath) => computeHostFingerprint({ hostname, port, dbPath })));
  return {
    dataDir: realDir,
    fileName: CURRENT.brainIdentityFile,
    hostname,
    // The hashed OS machine id (brainMachineIdHash -> readOsMachineIdHash), injected so the flip is
    // deterministic; the boot passes it as `liveMachineId`.
    machineId,
    port: '',
    fingerprintDbPath,
    compatibleHostFingerprints,
    fallbackInstanceId: `memda-${hostname}`,
  };
}

function brainBootVerdict(dbPath, opts = {}) {
  const ctx = brainBootContext(path.dirname(dbPath), opts);
  const liveHostFingerprint = computeHostFingerprint({ hostname: ctx.hostname, port: ctx.port, dbPath: ctx.fingerprintDbPath });
  const row = readBrainIdentityKv(dbPath);
  return ensureHostIdentity({
    dataDir: ctx.dataDir,
    fileName: ctx.fileName,
    dbIdentityRow: row,
    liveHostFingerprint,
    compatibleHostFingerprints: ctx.compatibleHostFingerprints,
    hostname: ctx.hostname,
    port: ctx.port,
    fallbackInstanceId: ctx.fallbackInstanceId,
    // packages/agent/lib/brain-host-identity.js `brainHostIdentityContext`: the live rename facts, and the
    // stored ones come from the kv row (`_readBrainIdentityKv`) and the identity file.
    liveMachineId: ctx.machineId,
    storedMachineId: row?.machine_id,
    liveHostLocator: computeHostLocator({ port: ctx.port, dbPath: ctx.fingerprintDbPath }),
  });
}

function readCtmIdentityRow(dataDir) {
  const db = new DatabaseSync(path.join(dataDir, 'core.db'), { readOnly: true });
  try {
    return db.prepare('SELECT * FROM instance_identity ORDER BY created_at LIMIT 1').get() || null;
  } finally {
    db.close();
  }
}

function ctmBootVerdict(dataDir, port = PORT, { hostname = HOST, machineId = MACHINE_ID } = {}) {
  // db/parts/01-sync-outbox.js `_hostIdentityFingerprints`: the data DIR as spelled, the port from
  // CTM_PORT, and the sibling legacy paths as the compatible set.
  const live = computeHostFingerprint({ hostname, port: String(port), dbPath: dataDir });
  const compatible = ['task-manager.db', 'core.db', 'telemetry.db']
    .map((name) => computeHostFingerprint({ hostname, port: String(port), dbPath: path.join(dataDir, name) }));
  const row = readCtmIdentityRow(dataDir);
  return ensureHostIdentity({
    dataDir,
    dbIdentityRow: row,
    liveHostFingerprint: live,
    compatibleHostFingerprints: compatible,
    hostname,
    port: String(port),
    fallbackInstanceId: `ctm-${hostname}-${port}`,
    // db/parts/06-current-hosted.js `_primeInstanceIdentityBody`: the live machine id, the row's stored
    // one, and the live locator. CTM passes NO `storedHostLocator` (its row has no locator column), so
    // the boot reads the stored locator from the identity FILE alone.
    liveMachineId: machineId,
    storedMachineId: row?.machine_id,
    liveHostLocator: computeHostLocator({ port: String(port), dbPath: dataDir }),
  });
}

const runMaps = (f) => mapsModule.createMaps({ legacy: LEGACY, current: CURRENT, fromHome: f.sourceHome, toHome: f.targetHome });

// ---------------------------------------------------------------------------------------------
// The REAL run re-stamps both identities, so the target boots as the same install
// ---------------------------------------------------------------------------------------------

test('a real --apply carries both identities into the target home', async (t) => {
  const f = fixture(t);
  const result = await runMigrate(applyOptions(f));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  // Counts only, never a fingerprint: one brain kv row + every CTM identity row, and both files.
  assert.equal(result.identityCarry.rows, 2, `rows re-stamped: ${JSON.stringify(result.identityCarry)}`);
  assert.equal(result.identityCarry.files, 2, `files re-stamped: ${JSON.stringify(result.identityCarry)}`);
  assert.deepEqual(result.identityCarry.skipped, [], 'nothing was skipped: the port is known');
  // The two report fields the count line carries (identity file=... fileDbAgree=... rowRemapped=...):
  // the file the boot reads is beside the target brain, and in tools the brand pair is the identity, so
  // the file's id and the row's id agree by construction.
  assert.equal(result.identityCarry.file, 'placed');
  assert.equal(result.identityCarry.fileDbAgree, true);
  assert.equal(formatMigrate(result).includes('identity file=placed fileDbAgree=true rowRemapped=2'), true);

  // The brain: no clone, the id kept, and the file (not the DB) is what the verdict reads.
  const brain = brainBootVerdict(targetBrainDbOf(f));
  assert.equal(brain.cloneDetected, false, 'the migrated brain must not read as a clone');
  assert.equal(brain.reason, 'file');
  assert.equal(brain.priorInstanceId, '');
  assert.equal(brain.identity.instanceId, runMaps(f).mapIdentity(BRAIN_ID), 'the instance id is carried (brand-mapped), never re-minted');

  // CTM: the same, through its own identity file and instance_identity row.
  const ctm = ctmBootVerdict(targetDataDirOf(f));
  assert.equal(ctm.cloneDetected, false, 'the migrated CTM identity must not read as a clone');
  assert.equal(ctm.reason, 'file');
  assert.equal(ctm.identity.instanceId, runMaps(f).mapIdentity(CTM_ID));

  // The stored fingerprints are the TARGET path's, and nothing else moved.
  const kv = JSON.parse(new DatabaseSync(targetBrainDbOf(f), { readOnly: true })
    .prepare('SELECT value FROM kv_store WHERE key = ?').get(identityCarry.BRAIN_IDENTITY_KV_KEY).value);
  assert.equal(kv.hostFingerprint, identityCarry.brainFingerprint({ dataDir: targetDataDirOf(f) }));
  assert.equal(kv.identityFilePath, path.join(targetDataDirOf(f), CURRENT.brainIdentityFile));
  assert.equal(kv.instanceId, runMaps(f).mapIdentity(BRAIN_ID));
  assert.equal(kv.createdAt, '2026-01-01T00:00:00.000Z', 'every other key is untouched');
  assert.equal(readCtmIdentityRow(targetDataDirOf(f)).host_fingerprint, identityCarry.ctmFingerprint({ dataDir: targetDataDirOf(f), port: PORT }));

  // The host-rename LOCATOR is re-stamped to the TARGET too (this is the review's fix): without it a
  // hostname flip between this run and the first boot re-mints. The brain kv row and both files carry
  // their own boot's locator formula.
  assert.equal(kv.hostLocator, identityCarry.brainHostLocator({ dataDir: targetDataDirOf(f), brainDbName: CURRENT.brainDbFile }));
  const brainFile = JSON.parse(fs.readFileSync(path.join(targetDataDirOf(f), CURRENT.brainIdentityFile), 'utf8'));
  assert.equal(brainFile.hostLocator, identityCarry.brainHostLocator({ dataDir: targetDataDirOf(f), brainDbName: CURRENT.brainDbFile }));
  const ctmFile = JSON.parse(fs.readFileSync(path.join(targetDataDirOf(f), CTM_IDENTITY_FILE), 'utf8'));
  assert.equal(ctmFile.hostLocator, identityCarry.ctmHostLocator({ dataDir: targetDataDirOf(f), port: PORT }));
  // The machine id is NOT re-stamped (a move does not change it): it still rides as the source's value.
  assert.equal(kv.machineId, MACHINE_ID);

  // The source was not written to: its stored fingerprints and locators are still the legacy path's.
  assert.equal(readBrainIdentityKv(brainDbPath(f.dataDir)).host_fingerprint, f.brainLegacy);
  assert.equal(readCtmIdentityRow(f.dataDir).host_fingerprint, f.ctmLegacy);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.dataDir, CTM_IDENTITY_FILE), 'utf8')).hostLocator, f.ctmLegacyLocator);
});

test('the migrated identity files are re-recorded on the manifest, so verify-files passes', async (t) => {
  const f = fixture(t);
  const result = await runMigrate(applyOptions(f));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(result.filesVerify.ok, true, JSON.stringify(result.filesVerify));
  const manifest = JSON.parse(fs.readFileSync(path.join(targetRootOf(f), 'migrate', 'files-manifest.json'), 'utf8'));
  const entry = manifest.entries.find((item) => item.rel === `data/${CURRENT.brainIdentityFile}`);
  assert.ok(entry, `the identity file has a manifest entry: ${manifest.entries.map((i) => i.rel).join(', ')}`);
  // A transform entry whose producer is no longer the whole story is verified by size + sha256
  // (files-manifest.js `rerecordTargetFile`), which is what makes the re-stamp survive a resume.
  assert.equal(entry.modified, 'identity-carry');
  assert.equal(entry.bytes, fs.statSync(path.join(targetDataDirOf(f), CURRENT.brainIdentityFile)).size);
  assert.equal(manifest.entries.some((item) => item.rel === `data/${CTM_IDENTITY_FILE}` && item.modified === 'identity-carry'), true);

  // The receipt reports the carry as counts, never as values.
  const receipt = JSON.parse(fs.readFileSync(path.join(targetRootOf(f), 'migrated-from.json'), 'utf8'));
  assert.deepEqual(receipt.identityCarry, { files: result.identityCarry.files, rows: result.identityCarry.rows, skipped: [] });

  // An AGREEING pair refuses about nothing.
  assert.equal(IDENTITY_REFUSAL_RE.test(result.refusals.join('; ')), false, 'no disagreement, no refusal');
  assert.equal(formatMigrate(result).includes('disagree'), false, 'and no disagreement line in the summary');
});

// ---------------------------------------------------------------------------------------------
// A FILE/ROW id disagreement REFUSES BY NAME at plan time
// ---------------------------------------------------------------------------------------------
//
// `packages/shared/host-identity.js:137-143` reads the state as `identity_file_db_mismatch` and `:145-167`
// answers it by minting a fresh instance id (`cloneDetected: true`): the FILE is the boot's authority
// for who this install is, the kv/local-identity ROW is the old lineage, and a pair that disagrees is
// how a CLONE is detected. Picking a side for the operator would destroy that signal, so the run
// refuses by name -- before any write -- and names the identity file (home-relative) and the two rows
// it disagrees with, in shape form only.
test('a seeded file/row id disagreement refuses at plan time and writes nothing to the target', async (t) => {
  const f = fixture(t, { brainFileInstanceId: BRAIN_FILE_ONLY_ID });
  const result = await runMigrate(applyOptions(f));

  assert.equal(result.exitCode, 1, `refused: ${result.refusals.join('; ')}`);
  const refusal = result.refusals.find((line) => line.includes('identity file'));
  assert.ok(refusal, result.refusals.join('; '));
  assert.match(refusal, IDENTITY_REFUSAL_RE);
  assert.equal(/boot the legacy build once so it settles its identity, then rerun/.test(refusal), true, refusal);
  // Home-relative, and never an id VALUE (neither side's).
  assert.equal(refusal.includes(BRAIN_FILE_ONLY_ID), false, refusal);
  assert.equal(refusal.includes(BRAIN_ID), false, refusal);
  assert.equal(refusal.includes(f.sourceHome), false, refusal);
  // The name is the one the fixture wrote, from the brand pair at runtime: the layout resolves the file
  // by BOTH spellings (layout-source.js `identityCandidates`), so a literal would only match one tree.
  assert.equal(refusal.includes(LEGACY.brainIdentityFile), true, `the identity file is named: ${refusal}`);
  // NOTHING was written to the target, and the source is exactly as it was.
  assert.equal(fs.existsSync(targetRootOf(f)), false, 'the target root was never created');
  const sourceFile = JSON.parse(fs.readFileSync(path.join(f.dataDir, LEGACY.brainIdentityFile), 'utf8'));
  assert.equal(sourceFile.instanceId, BRAIN_FILE_ONLY_ID, 'the file keeps its own id');
  assert.equal(readBrainIdentityKv(brainDbPath(f.dataDir)).instance_id, BRAIN_ID, 'the row keeps its own id');
});

test('the refusal is silent for a missing row, a missing file, and an agreeing pair', (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-identity-refusal-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);
  const brainName = CURRENT.brainDbFile;
  const identityName = CURRENT.brainIdentityFile;

  // The four shapes the source can arrive in, each seeded on its own data dir.
  const seed = (label, { fileId = null, rowId = null }) => {
    const dataDir = path.join(base, label);
    fs.mkdirSync(dataDir, { recursive: true });
    if (fileId) write(path.join(dataDir, identityName), identityJson(fileId, 'fingerprint-irrelevant'));
    if (rowId) {
      const db = new DatabaseSync(path.join(dataDir, brainName));
      db.exec('CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
      db.prepare('INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)')
        .run(identityCarry.BRAIN_IDENTITY_KV_KEY, JSON.stringify({ instanceId: rowId, hostFingerprint: 'x', createdAt: '2026-01-01T00:00:00.000Z' }), '2026-01-01 00:00:00');
      db.close();
    }
    return { dataDir, brainPath: path.join(dataDir, brainName) };
  };

  const cases = [
    ['agrees', seed('agrees', { fileId: BRAIN_ID, rowId: BRAIN_ID }), false],
    ['disagrees', seed('disagrees', { fileId: BRAIN_FILE_ONLY_ID, rowId: BRAIN_ID }), true],
    // The file present and the row ABSENT is NOT the mismatch: `packages/shared/host-identity.js:141` needs a
    // `dbInstanceId`, so the boot keeps the file's id (`:170-186`) and there is nothing to refuse.
    ['row missing', seed('row-missing', { fileId: BRAIN_ID }), false],
    // No identity file at all: the boot bootstraps from the row (`reason: db_bootstrap`) and keeps the id.
    ['file missing', seed('file-missing', { rowId: BRAIN_ID }), false],
  ];
  for (const [label, dirs, refuses] of cases) {
    const line = identityCarry.identityDisagreementRefusal({ home: base, dataDir: dirs.dataDir, brainPath: dirs.brainPath });
    assert.equal(Boolean(line), refuses, `${label}: refusal`);
    if (line) {
      assert.match(line, IDENTITY_REFUSAL_RE);
      assert.equal(line.includes(BRAIN_FILE_ONLY_ID), false, `${label}: no id value`);
    }
    // A run that never built a carry prints nothing at all.
    assert.equal(identityCarry.formatIdentityCarry(null), '');
  }
});

// ---------------------------------------------------------------------------------------------
// The REHEARSAL path is unchanged -- the scratch copy still reads as a clone
// ---------------------------------------------------------------------------------------------

test('a rehearsal (--apply --sandbox) still evaluates as a clone and carries nothing', async (t) => {
  const f = fixture(t);
  const result = await runMigrate(applyOptions(f, { sandbox: true, homedir: f.sourceHome, setAsideExistingTarget: true }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(result.identityCarry.rows, 0, JSON.stringify(result.identityCarry));
  assert.equal(result.identityCarry.files, 0, JSON.stringify(result.identityCarry));
  // A copy must never be re-stamped. In TOOLS the brand pair is the identity, so the copy's file and kv
  // row still carry the same id (fileDbAgree=true) -- what makes it a clone is the FINGERPRINT, which
  // hashes the OLD path. The export pair is where the two
  // sides also disagree on the id; the verdict is a clone there either way.
  assert.equal(result.identityCarry.file, 'placed');
  assert.equal(result.identityCarry.fileDbAgree, true);

  // The migrated copy still holds the LEGACY path's fingerprints...
  const identityPath = path.join(targetDataDirOf(f), CURRENT.brainIdentityFile);
  assert.equal(JSON.parse(fs.readFileSync(identityPath, 'utf8')).hostFingerprint, f.brainLegacy);
  assert.equal(readCtmIdentityRow(targetDataDirOf(f)).host_fingerprint, f.ctmLegacy);

  // ...so a boot over the copy MINTED a new instance id and went observer (evaluated LAST: the verdict
  // writes the new identity into the copy).
  const brain = brainBootVerdict(targetBrainDbOf(f));
  assert.equal(brain.cloneDetected, true, 'a rehearsal copy must never read as the same install');
  assert.equal(brain.reason, 'host_fingerprint_changed');
  assert.notEqual(brain.identity.instanceId, BRAIN_ID);
  const ctm = ctmBootVerdict(targetDataDirOf(f));
  assert.equal(ctm.cloneDetected, true);
  assert.equal(ctm.reason, 'host_fingerprint_changed');
});

// ---------------------------------------------------------------------------------------------
// A hostname FLIP between the migrate run and the first boot is a RENAME, not a clone
// ---------------------------------------------------------------------------------------------
//
// The carry re-stamps only the FINGERPRINT, computed with the migrator's `os.hostname()`. When the
// first boot's `os.hostname()` differs (the macOS `<name>.local` <-> DHCP flip the rename rule exists
// for, packages/shared/host-identity.js:52-54), a STALE locator (naming the pre-migration data dir)
// would turn the rename into a clone. The fix re-stamps the locator to the TARGET, so the machine id +
// locator both agree and the id is kept.

test('a hostname flip between the migrate run and the first boot keeps the id (a rename)', async (t) => {
  const f = fixture(t);
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('; '));

  // The same tree, the same port, the same machine id -- but the boot's hostname has moved, so the
  // fingerprint the carry wrote (hashed with the migrator's `HOST`) no longer matches.
  const ctm = ctmBootVerdict(targetDataDirOf(f), PORT, { hostname: FLIPPED_HOST });
  assert.equal(ctm.cloneDetected, false, `a hostname flip after migration must NOT re-mint (reason ${ctm.reason})`);
  assert.equal(ctm.reason, 'host_renamed');
  assert.equal(ctm.identity.instanceId, runMaps(f).mapIdentity(CTM_ID), 'the CTM id is carried, never re-minted');

  const brain = brainBootVerdict(targetBrainDbOf(f), { hostname: FLIPPED_HOST });
  assert.equal(brain.cloneDetected, false, `a hostname flip must NOT re-mint the brain (reason ${brain.reason})`);
  assert.equal(brain.reason, 'host_renamed');
  assert.equal(brain.identity.instanceId, runMaps(f).mapIdentity(BRAIN_ID), 'the brain id is carried, never re-minted');
});

test('control: the SAME flip re-mints when the locator is stale (the pre-fix carry output)', async (t) => {
  const f = fixture(t);
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, result.refusals.join('; '));

  // Rewrite the target identities back to the PRE-FIX carry's output: the fingerprint stays re-stamped
  // to the target path (with the migrator's hostname), the locator goes back to naming the OLD data dir.
  // This is exactly what the carry produced before the fix, and it is what turned a flip into a re-mint.
  const ctmFile = path.join(targetDataDirOf(f), CTM_IDENTITY_FILE);
  const ctmParsed = JSON.parse(fs.readFileSync(ctmFile, 'utf8'));
  assert.equal(ctmParsed.hostFingerprint, identityCarry.ctmFingerprint({ dataDir: targetDataDirOf(f), port: PORT }), 'the fingerprint is the TARGET path (pre-fix carry)');
  ctmParsed.hostLocator = f.ctmLegacyLocator;
  fs.writeFileSync(ctmFile, `${JSON.stringify(ctmParsed, null, 2)}\n`, { mode: 0o600 });
  const brainFile = path.join(targetDataDirOf(f), CURRENT.brainIdentityFile);
  const brainParsed = JSON.parse(fs.readFileSync(brainFile, 'utf8'));
  brainParsed.hostLocator = f.brainLegacyLocator;
  fs.writeFileSync(brainFile, `${JSON.stringify(brainParsed, null, 2)}\n`, { mode: 0o600 });
  const brainDb = new DatabaseSync(targetBrainDbOf(f));
  const kvRow = brainDb.prepare('SELECT value FROM kv_store WHERE key = ?').get(identityCarry.BRAIN_IDENTITY_KV_KEY);
  brainDb.prepare('UPDATE kv_store SET value = ? WHERE key = ?').run(
    JSON.stringify({ ...JSON.parse(kvRow.value), hostLocator: f.brainLegacyLocator }),
    identityCarry.BRAIN_IDENTITY_KV_KEY,
  );
  brainDb.close();

  // A machine id + a stale locator is NOT a rename: the flip re-mints, exactly as the outage observed.
  const ctm = ctmBootVerdict(targetDataDirOf(f), PORT, { hostname: FLIPPED_HOST });
  assert.equal(ctm.cloneDetected, true, 'a stale locator must re-mint on the flip (the pre-fix bug)');
  assert.equal(ctm.reason, 'host_fingerprint_changed');
  assert.notEqual(ctm.identity.instanceId, runMaps(f).mapIdentity(CTM_ID));
  const brain = brainBootVerdict(targetBrainDbOf(f), { hostname: FLIPPED_HOST });
  assert.equal(brain.cloneDetected, true, 'a stale locator must re-mint the brain on the flip');
  assert.equal(brain.reason, 'host_fingerprint_changed');
});

test('a data-only run (no verb) carries nothing', async (t) => {
  const f = fixture(t);
  const result = await runMigrate({ ...applyOptions(f), verb: null, homedir: f.sourceHome, sandbox: true });

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(result.identityCarry.rows, 0);
  assert.equal(result.identityCarry.files, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(targetDataDirOf(f), CURRENT.brainIdentityFile), 'utf8')).hostFingerprint, f.brainLegacy);
});

// ---------------------------------------------------------------------------------------------
// A RE-RUN must not fail verify-files because a failed attempt already
// carried the identity. The switch is a `--sync` stage promoted by `--apply --from-staged`
// (sync/from-staged.js), and its file step is the incremental applier (sync/files-delta.js).
// ---------------------------------------------------------------------------------------------

// A `--sync` stage behind one clean pass: its `state.json` holds the per-file records a later
// `--apply --from-staged` seeds its manifest from -- for the identity files, the PRE-carry transform.
async function syncStage(f) {
  const stage = path.join(f.base, 'stage');
  // The switch renames the stage onto `<home>/<homeDirName>`, so HOME itself must exist and be on the
  // same filesystem (prepareFromStaged stats it before anything runs).
  fs.mkdirSync(f.targetHome, { recursive: true });
  const r = await runMigrate({ verb: 'sync', from: f.sourceRoot, stage, homedir: f.targetHome, platform: 'linux', sandbox: true, minFreeGb: 0, log: () => {} });
  assert.equal(r.exitCode, 0, r.refusals.join('; '));
  assert.equal(fs.existsSync(path.join(stage, 'target', CURRENT.homeDirName)), true, 'the sync staged a target');
  return stage;
}

const stagedRootOf = (stage) => path.join(stage, 'target', CURRENT.homeDirName);
// The final pass: `--apply --from-staged`, non-sandbox so the identity carry really runs, every system
// seam injected. `home` must equal `homedir` for a run that changes the machine (index.js).
const fromStagedOptions = (f, stage, extra = {}) => ({ ...applyOptions(f), home: f.targetHome, homedir: f.targetHome, fromStaged: stage, ...extra });

test('consecutive attempts over the same staged target all pass verify-files (no alternation)', async (t) => {
  const f = fixture(t);
  const stage = await syncStage(f);
  const stagedRoot = stagedRootOf(stage);
  const identityRels = [`data/${CURRENT.brainIdentityFile}`, `data/${CTM_IDENTITY_FILE}`];

  // Attempt 1: the carry runs, then the process dies at the transform-files boundary, i.e. AFTER the
  // carry re-recorded and flushed the manifest. Nothing is promoted, so the next attempt reuses the stage.
  const first = await runMigrate(fromStagedOptions(f, stage, { crash: (name) => { if (name === 'transform-files') throw new Error('injected crash after transform-files'); } }));
  assert.equal(first.exitCode, 3, first.refusals.join('; '));
  assert.equal(first.identityCarry.files, 2, JSON.stringify(first.identityCarry));
  const afterFirst = readManifest(stagedRoot);
  for (const rel of identityRels) {
    const entry = afterFirst.entries.find((item) => item.rel === rel);
    assert.equal(entry.modified, 'identity-carry', `${rel} is marked carried after attempt 1`);
    assert.equal(entry.sha256, sha256FileSync(path.join(stagedRoot, rel)), `${rel} manifest sha is the bytes on disk`);
  }

  // Attempts 2..4: each seeds the manifest from the stage's state (the PRE-carry transform), sees the
  // file ALREADY carries the fingerprint (identityCarry.files 0), and must re-record the entry so
  // verify-files checks the bytes on disk. All three pass -- the old bug alternated pass/fail.
  for (const attempt of [2, 3, 4]) {
    const r = await runMigrate(fromStagedOptions(f, stage, { crash: (name) => { if (name === 'verify-files') throw new Error('injected crash after verify-files'); } }));
    assert.equal(r.exitCode, 3, `attempt ${attempt} reached the verify-files boundary: ${r.refusals.join('; ')}`);
    assert.equal(r.identityCarry.files, 0, `attempt ${attempt}: nothing needed re-stamping (already carried)`);
    assert.equal(r.filesVerify.ok, true, `attempt ${attempt} verify-files: ${JSON.stringify(r.filesVerify)}`);
    assert.equal(r.filesVerify.mismatches, 0, `attempt ${attempt} mismatches`);
  }
});

test('a carried identity file changed afterwards still refuses at verify-files', async (t) => {
  const f = fixture(t);
  const stage = await syncStage(f);
  const stagedRoot = stagedRootOf(stage);
  const first = await runMigrate(fromStagedOptions(f, stage, { crash: (name) => { if (name === 'transform-files') throw new Error('injected'); } }));
  assert.equal(first.exitCode, 3, first.refusals.join('; '));

  const rel = `data/${CURRENT.brainIdentityFile}`;
  const file = path.join(stagedRoot, rel);
  const manifest = readManifest(stagedRoot);
  const entry = manifest.entries.find((item) => item.rel === rel);
  assert.equal(entry.modified, 'identity-carry', 'the entry is the carried, re-recorded one');
  assert.equal(entry.sha256, sha256FileSync(file, fs), 'and its sha is the on-disk sha');

  // Something OTHER than the carry rewrites the file, to the same length but different bytes.
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  parsed.hostFingerprint = '0'.repeat(24);
  fs.writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
  assert.equal(fs.statSync(file).size, entry.bytes, 'the tamper kept the length, so only the sha can catch it');

  const outcome = verifyFiles({ targetRoot: stagedRoot, srcRoot: f.sourceRoot, manifest, maps: runMaps(f), transform: runTransformer, fs });
  assert.equal(outcome.ok, false, 'a carried file changed afterwards must still refuse');
  assert.equal(outcome.mismatches.some((line) => line.includes(rel)), true, outcome.mismatches.join('; '));
  assert.equal(outcome.sourceChangedSinceTransform, 0, 'the SOURCE did not move: this is not the source-changed path');
});

// ---------------------------------------------------------------------------------------------
// The carry's own rules
// ---------------------------------------------------------------------------------------------

test('planIdentityCarry: no resolvable port skips CTM and names the reason (never a guess)', () => {
  const dir = path.join(os.tmpdir(), 'unused-target-data');
  const plan = identityCarry.planIdentityCarry({ targetDataDir: dir, dbNames: ['core.db'], port: undefined });
  assert.equal(plan.rows.some((rule) => rule.table === identityCarry.CTM_IDENTITY_TABLE), false, 'no CTM row is planned without a port');
  assert.equal(plan.files.some((file) => file.name === CTM_IDENTITY_FILE), false);
  assert.equal(plan.skipped.length, 1);
  assert.match(plan.skipped[0], /^ctm\(/);

  // The brain is port-free by construction, so it is ALWAYS planned: one kv row on the brain database,
  // and one CTM row plan per migrated database (whichever of them actually holds `instance_identity` --
  // a pre-split install keeps it in task-manager.db, a split one in core.db).
  const withPort = identityCarry.planIdentityCarry({ targetDataDir: dir, dbNames: [CURRENT.brainDbFile, 'core.db'], port: 3456 });
  assert.deepEqual(withPort.rows.map((rule) => [rule.file, rule.table]), [
    [CURRENT.brainDbFile, identityCarry.KV_TABLE],
    [CURRENT.brainDbFile, identityCarry.CTM_IDENTITY_TABLE],
    ['core.db', identityCarry.CTM_IDENTITY_TABLE],
  ]);
  assert.equal(withPort.files.length, 2);
  assert.deepEqual(withPort.skipped, []);
});

test('restampIdentityJsonText: only the named keys move, and the rest of the bytes stay', () => {
  const text = '{"instanceId":"memda-inst-alpha-1","hostFingerprint":"old","identityFilePath":"/legacy","other":{"hostFingerprint":"nested"}}';
  const out = identityCarry.restampIdentityJsonText(text, { hostFingerprint: 'new', identityFilePath: '/target' });
  assert.equal(out, '{"instanceId":"memda-inst-alpha-1","hostFingerprint":"new","identityFilePath":"/target","other":{"hostFingerprint":"nested"}}');
  assert.equal(identityCarry.restampIdentityJsonText(text, { hostFingerprint: 'new' }), text.replace('"old"', '"new"'));
  assert.equal(identityCarry.restampIdentityJsonText('{}', { hostFingerprint: 'new' }), '{}', 'a key the row does not have is not added');
});

// ---------------------------------------------------------------------------------------------
// Parity: the migrator's re-implementation against the boot's own functions
// ---------------------------------------------------------------------------------------------

test('parity: the re-implemented fingerprints equal the boot functions for the same inputs', (t) => {
  const dir = tmpDir(t);
  for (const port of ['', '3456', String(PORT)]) {
    for (const dbPath of [dir, path.join(dir, 'memda-brain.db'), '/Users/example/data']) {
      assert.equal(
        identityCarry.hostFingerprint({ hostname: HOST, port, dbPath }),
        computeHostFingerprint({ hostname: HOST, port, dbPath }),
        `computeHostFingerprint({ port: '${port}', dbPath: '${dbPath}' })`,
      );
      // The locator is the fingerprint's own inputs minus the hostname (computeHostLocator): the
      // migrator re-stamps it now, so it must equal the boot's implementation byte for byte.
      assert.equal(
        identityCarry.hostLocator({ port, dbPath }),
        computeHostLocator({ port, dbPath }),
        `computeHostLocator({ port: '${port}', dbPath: '${dbPath}' })`,
      );
    }
  }

  // The brain: the file's REAL path and NO port (brainBootContext, above, is the boot's own assembly
  // of it). A directory that does not exist yet must hash as spelled, exactly as `_realPathDir` does.
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  const brainDb = path.join(dir, 'data', CURRENT.brainDbFile);
  const ctx = brainBootContext(path.dirname(brainDb));
  assert.equal(
    identityCarry.brainFingerprint({ dataDir: path.dirname(brainDb), brainDbName: CURRENT.brainDbFile }),
    computeHostFingerprint({ hostname: ctx.hostname, port: ctx.port, dbPath: ctx.fingerprintDbPath }),
  );
  assert.equal(
    identityCarry.brainHostLocator({ dataDir: path.dirname(brainDb), brainDbName: CURRENT.brainDbFile }),
    computeHostLocator({ port: ctx.port, dbPath: ctx.fingerprintDbPath }),
    'the brain locator equals the boot\'s liveHostLocator (realpath, no port)',
  );
  assert.equal(
    identityCarry.brainFingerprint({ dataDir: path.join(dir, 'not-created-yet'), brainDbName: CURRENT.brainDbFile }),
    computeHostFingerprint({ hostname: os.hostname(), port: '', dbPath: path.join(dir, 'not-created-yet', CURRENT.brainDbFile) }),
    'an absent data dir resolves as spelled, never through a lookup that throws',
  );
  assert.equal(
    identityCarry.brainHostLocator({ dataDir: path.join(dir, 'not-created-yet'), brainDbName: CURRENT.brainDbFile }),
    computeHostLocator({ port: '', dbPath: path.join(dir, 'not-created-yet', CURRENT.brainDbFile) }),
    'an absent data dir resolves as spelled for the locator too',
  );
  // CTM's: the data dir as spelled, with CTM_PORT.
  assert.equal(
    identityCarry.ctmFingerprint({ dataDir: path.join(dir, 'data'), port: PORT }),
    computeHostFingerprint({ hostname: os.hostname(), port: String(PORT), dbPath: path.join(dir, 'data') }),
  );
  assert.equal(
    identityCarry.ctmHostLocator({ dataDir: path.join(dir, 'data'), port: PORT }),
    computeHostLocator({ port: String(PORT), dbPath: path.join(dir, 'data') }),
    'the CTM locator equals the boot\'s liveHostLocator (data dir + port)',
  );
});

// ------------------------------------------------------------------------------------------------
// The box's STABLE uuid survives the install MOVE byte for byte.
//
// This is a CARRY test, not an identity-carry ADDITION, and it lives beside the fingerprint carry
// because it is the same identity question. identity-carry.js re-stamps exactly the two values the boot
// HASHES (instance_identity.host_fingerprint, the brain kv identity row) and nothing else — it never
// reads or writes machine_self, and it must not start: `machine_self.box_uuid` is deliberately NOT
// derived from a path, a hostname or a fingerprint, so re-stamping it would be the very re-mint the
// design forbids. The row instead rides the generic column carry: both objects are classified in
// column-classes.json, and the engine copies their cells verbatim. A re-minted uuid would silently
// split one physical box into two identities and orphan every row already filed under the old uuid on
// the coordinator's pool_box_ids map.
//
// Safety is the file's own: the fixture is synthetic, under os.tmpdir(), and no service/port/network is
// touched (the system seams are injected, exactly like the tests above).

const MIGRATE_DIR_BOX = path.join(__dirname, '..', 'lib', 'migrate');
const BOX_COLUMNS = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR_BOX, 'column-classes.json'), 'utf8'));
const BOX_FILE_CLASSES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR_BOX, 'file-classes.json'), 'utf8'));
const BOX_MAPS = mapsModule.createMaps({ legacy: LEGACY, current: CURRENT });

// A fixed literal, not a fresh uuid: the assertion is byte-equality, so a deterministic value makes a
// failure readable. Its shape is the column's (a v4 uuid).
const BOX_UUID = '5f3a0b7c-9d21-4e55-8a0e-2c4b6d8f1a37';
// Synthetic instance ids in the acceptance-criteria style (never a real machine id).
const BOX_SELF_ID = 'ctm-test-laptop-v1';
const BOX_ALIAS_ID = 'ctm-test-laptop-v0';
const BOX_EXAMPLE_ID = 'ctm-test-example-v1';
// Three provenances: a declaration, an alias proof, the owner's link.
const BOX_POOL_ROWS = [
  [BOX_SELF_ID, BOX_UUID, 'declared'],
  [BOX_ALIAS_ID, BOX_UUID, 'alias_proof'],
  [BOX_EXAMPLE_ID, BOX_UUID, 'owner'],
];

/** The fixture tables built with EXACTLY the manifest's own columns (an unclassified source column refuses the run). */
function boxFixtureDdl(dbKey, table) {
  const columns = Object.keys(BOX_COLUMNS.dbs[dbKey].tables[table]);
  return `CREATE TABLE "${table}" (${columns.map((name) => `"${name}"`).join(', ')})`;
}

function boxReadRows(dbPath, sql, params = []) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

function boxTargetCore(toHome) {
  const dataDir = path.join(toHome, CURRENT.homeDirName, 'data');
  return path.join(dataDir, BOX_MAPS.mapName('core.db'));
}

/** A synthetic legacy home holding the two objects, under os.tmpdir() (asserted). */
function boxFixture(t) {
  const base = tmpDir(t, 'migrate-box-uuid-');
  const sourceHome = path.join(base, 'example-home');
  const sourceRoot = path.join(sourceHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  const toHome = path.join(base, 'example-target');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(toHome, { recursive: true });
  // The legacy default-changed settings, stated explicitly: an --apply refuses an assumed default.
  fs.writeFileSync(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  const core = new DatabaseSync(path.join(dataDir, 'core.db'));
  core.exec(boxFixtureDdl('core.db', 'machine_self'));
  core.exec(boxFixtureDdl('core.db', 'pool_box_ids'));
  core.prepare('INSERT INTO machine_self (id, box_uuid) VALUES (?, ?)').run(1, BOX_UUID);
  const pool = core.prepare('INSERT INTO pool_box_ids (instance_id, box_uuid, source, proven_at_ms) VALUES (?, ?, ?, ?)');
  for (const [instanceId, boxUuid, source] of BOX_POOL_ROWS) pool.run(instanceId, boxUuid, source, 1765000000000);
  core.close();

  return { base, sourceHome, sourceRoot, dataDir, toHome };
}

// A full apply with every system seam faked: the quiesce step's down-check reads the supervisor
// through the exec seam, so the fixture models a STOPPED job. The manifests are NOT passed --
// production reads the two committed files, and the committed files are exactly what these tests are
// about.
function boxSupervisorStoppedExec(file, args = []) {
  if (file === 'launchctl' && args[0] === 'print') return { status: 1, stdout: '', stderr: '' };
  if (file === 'systemctl' && args.includes('is-active')) return { status: 0, stdout: 'inactive\n', stderr: '' };
  return { status: 0, stdout: '', stderr: '' };
}

function boxApplyOptions(f) {
  return {
    from: f.sourceRoot,
    home: f.toHome,
    verb: 'apply',
    homedir: f.toHome,
    brand: { legacy: LEGACY, current: CURRENT },
    manifests: { columns: BOX_COLUMNS, files: BOX_FILE_CLASSES },
    integrations: {
      planIntegrations: () => ({ items: [], refusals: [] }),
      applyIntegrations: () => ({ applied: [], backedUp: [] }),
      finalizeIntegrations: () => ({ removed: [] }),
      rollbackIntegrations: () => ({ restored: [] }),
    },
    service: { startService: async () => ({ running: true, pid: 4242 }), stopService: async () => ({ stopped: true }) },
    exec: boxSupervisorStoppedExec,
    log: () => {},
    ...stoppedCheckout(path.dirname(f.toHome)),
  };
}

test('a migrate rehearsal carries machine_self.box_uuid byte-for-byte (never re-minted)', async (t) => {
  const f = boxFixture(t);
  const result = await runMigrate(boxApplyOptions(f));
  assert.notEqual(result.exitCode, 3, `an internal error: ${result.error && result.error.message}`);
  assert.equal(result.exitCode, 0, (result.refusals || []).join('\n'));
  assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));
  assert.equal(result.verify.mismatches, 0);

  const rows = boxReadRows(boxTargetCore(f.toHome), 'SELECT id, box_uuid FROM machine_self');
  assert.equal(rows.length, 1, 'exactly one machine_self row crosses');
  assert.equal(rows[0].id, 1);
  assert.equal(rows[0].box_uuid, BOX_UUID, 'the uuid must be the SOURCE cell byte for byte; a re-mint splits one box into two identities');
  assert.notEqual(rows[0].box_uuid, '', 'the carried cell must not be blanked');
});

test('pool_box_ids crosses with its source tokens intact (a proof is never downgraded)', async (t) => {
  const f = boxFixture(t);
  const result = await runMigrate(boxApplyOptions(f));
  assert.equal(result.exitCode, 0, (result.refusals || []).join('\n'));

  const rows = boxReadRows(boxTargetCore(f.toHome), 'SELECT instance_id, box_uuid, source FROM pool_box_ids ORDER BY instance_id');
  assert.deepEqual(
    rows.map((row) => [row.instance_id, row.box_uuid, row.source]),
    [...BOX_POOL_ROWS].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    'every instance id must still map to the one box uuid, with the same provenance',
  );
});

test('the cut-over pool step and the identity carry never re-mint or clear the box identity', () => {
  // lib/cutover/pool-step.js moves the CTM INSTANCE ID (the successor re-key); it must not touch the box
  // identity column or the map that resolves the ids it changes. Read as TEXT (the installer is published
  // alone and may carry no node_modules), the same way pool-step reads the successor module.
  const poolStep = fs.readFileSync(path.join(__dirname, '..', 'lib', 'cutover', 'pool-step.js'), 'utf8');
  assert.equal(/\bbox_uuid\b/.test(poolStep), false, 'pool-step must not name box_uuid');
  assert.equal(/\bmachine_self\b/.test(poolStep), false, 'pool-step must not read or write machine_self');
  // …and the identity carry re-stamps the two HASHED values only, so it can neither mint nor clear a uuid.
  const carry = fs.readFileSync(path.join(MIGRATE_DIR_BOX, 'identity-carry.js'), 'utf8');
  assert.equal(/\bbox_uuid\b/.test(carry), false, 'identity-carry must not name box_uuid');
});

test('the committed manifest classes both objects (the carry above depends on it)', () => {
  const core = BOX_COLUMNS.dbs['core.db'].tables;
  assert.equal(typeof core.machine_self.box_uuid, 'string', 'machine_self.box_uuid must be classed');
  assert.ok(core.pool_box_ids, 'pool_box_ids must be classed');
  for (const column of ['instance_id', 'box_uuid', 'source', 'proven_at_ms']) {
    assert.equal(typeof core.pool_box_ids[column], 'string', `pool_box_ids.${column} must be classed`);
  }
});

// ------------------------------------------------------------------------------------------------
// The per-DB
// `memda_db_identity` row survives the install MOVE byte for byte.
//
// A migrate is a MOVE of the same DB content, not a re-create, so the row a coordinator keys a
// replica by must cross unchanged: re-minting `db_uuid` or re-writing `generation`/`db_name` would
// present the moved DB as a different lineage. identity-carry.js re-stamps only the two HASHED values,
// never this table; the row rides the generic column carry because every column is classed
// `semantic`/`plain` — neither a VALUE_CLASS the engine rewrites (engine.js VALUE_CLASSES) — so the copy
// is verbatim by construction. Proven here the way the migrator runs: a synthetic home through a real
// `runMigrate`, once with the tree's own brand pair and once with a NON-identity pair.

const PER_DB_IDENTITY_DBS = ['core.db', 'task-manager.db', 'telemetry.db', CURRENT.brainDbFile];
const PER_DB_IDENTITY_COLUMNS = ['db_uuid', 'box_uuid', 'db_name', 'generation', 'created_at_ms'];
const PER_DB_IDENTITY_DDL = 'CREATE TABLE "memda_db_identity" ('
  + '"db_uuid" TEXT PRIMARY KEY, "box_uuid" TEXT NOT NULL, "db_name" TEXT NOT NULL, '
  + '"generation" INTEGER NOT NULL DEFAULT 1, "created_at_ms" INTEGER NOT NULL)';

// A distinct made-up identity per db_name: a v4-shaped uuid, a synthetic box uuid, and a fixed clock
// (a deterministic value makes a byte-equality failure readable). Nothing here is an install value.
function perDbIdentityRow(dbName, n) {
  return {
    db_uuid: `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`,
    box_uuid: `box-fixture-${n}-aa11bb`,
    db_name: dbName,
    generation: 1 + n,
    created_at_ms: 1765000000000 + n,
  };
}

// The NON-identity brand pair (the export's, built the way tests/migrate-env-adoption.test.js builds it).
const PER_DB_EXPORT_SPELLINGS = ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'];
const PER_DB_EXPORT_CURRENT = { ...CURRENT, spellings: PER_DB_EXPORT_SPELLINGS };

/** A synthetic legacy home whose data dir holds one identity row per replica DB (under os.tmpdir()). */
function perDbIdentityFixture(t) {
  const base = tmpDir(t, 'migrate-db-identity-');
  const sourceHome = path.join(base, 'example-home');
  const sourceRoot = path.join(sourceHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  const toHome = path.join(base, 'example-target');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(toHome, { recursive: true });
  for (let i = 0; i < PER_DB_IDENTITY_DBS.length; i += 1) {
    const row = perDbIdentityRow(PER_DB_IDENTITY_DBS[i], i + 1);
    const db = new DatabaseSync(path.join(dataDir, PER_DB_IDENTITY_DBS[i]));
    db.exec(PER_DB_IDENTITY_DDL);
    db.prepare(`INSERT INTO "memda_db_identity" (${PER_DB_IDENTITY_COLUMNS.map((c) => `"${c}"`).join(', ')}) VALUES (?, ?, ?, ?, ?)`)
      .run(...PER_DB_IDENTITY_COLUMNS.map((c) => row[c]));
    db.close();
  }
  return { base, sourceRoot, toHome };
}

function perDbIdentityRead(toHome, dbName) {
  const file = path.join(toHome, CURRENT.homeDirName, 'data', dbName);
  if (!fs.existsSync(file)) return null;
  return boxReadRows(file, `SELECT ${PER_DB_IDENTITY_COLUMNS.map((c) => `"${c}"`).join(', ')} FROM "memda_db_identity"`)[0] || null;
}

test('the committed manifest classes every identity column without a rewriting VALUE_CLASS', () => {
  for (const dbName of PER_DB_IDENTITY_DBS) {
    const tables = (((BOX_COLUMNS.dbs || {})[dbName] || {}).tables) || {};
    assert.ok(tables.memda_db_identity, `${dbName}/memda_db_identity is missing from column-classes.json`);
    for (const column of PER_DB_IDENTITY_COLUMNS) {
      const klass = tables.memda_db_identity[column];
      assert.ok(klass === 'plain' || klass === 'semantic',
        `${dbName}/memda_db_identity.${column} is class ${klass}: it must be plain/semantic so the row is carried byte-equal`);
    }
  }
});

test('a real runMigrate carries every identity row byte-equal (this tree\'s own brand pair)', async (t) => {
  const f = perDbIdentityFixture(t);
  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, log: () => {} });
  assert.equal(result.exitCode, 0, (result.refusals || []).join('\n'));
  for (let i = 0; i < PER_DB_IDENTITY_DBS.length; i += 1) {
    const dbName = PER_DB_IDENTITY_DBS[i];
    const got = perDbIdentityRead(f.toHome, dbName);
    assert.ok(got, `${dbName}: the target has no identity row after migrate`);
    assert.deepEqual({ ...got }, perDbIdentityRow(dbName, i + 1), `${dbName}: every identity column must be carried byte-equal`);
  }
});

test('a non-identity brand pair does not rewrite any identity column', async (t) => {
  const f = perDbIdentityFixture(t);
  const result = await runMigrate({
    from: f.sourceRoot, home: f.toHome,
    brand: { legacy: LEGACY, current: PER_DB_EXPORT_CURRENT }, log: () => {},
  });
  assert.equal(result.exitCode, 0, (result.refusals || []).join('\n'));
  for (let i = 0; i < PER_DB_IDENTITY_DBS.length; i += 1) {
    const dbName = PER_DB_IDENTITY_DBS[i];
    const got = perDbIdentityRead(f.toHome, dbName);
    assert.ok(got, `${dbName}: the target has no identity row after migrate`);
    // Byte-equal under a pair whose spellings DIFFER from the tree's: the row is never a brand cell.
    assert.deepEqual({ ...got }, perDbIdentityRow(dbName, i + 1), `${dbName}: a brand rename must not touch the identity row`);
  }
});
