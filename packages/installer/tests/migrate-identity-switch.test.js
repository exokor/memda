'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The cut-over's identity placement, driven with the NON-identity brand pair the export
// produces (the pair every other identity test cannot show: in the source tree both brand sides are spelled
// `memda`, so every id reads alreadyCurrent).
//
// Two defects this file pins, both of which make a migrated install boot as a CLONE
// (`packages/shared/host-identity.js` `ensureHostIdentity`) instead of as the same install:
//
//   1. ROW/FILE PREFIX MISMATCH. The identity FILE's `instanceId` is remapped to the new prefix by
//      the file transform (`files.js` `transformBrainIdentityJson` -> `maps.mapIdentity`), while the
//      SAME id in the brain DB's `kv_store` row (`key='brain_instance_identity'`) is not: the column
//      is class `semantic`, which the engine copies verbatim. `ensureHostIdentity` then reads
//      `identity_file_db_mismatch` -> `clone_detected`, a new id, observer mode, wiped loop
//      checkpoints (`packages/agent/brain.js` `_ensureBrainHostIdentity`).
//   2. SPLIT-LAYOUT PLACEMENT. On a split home the real brain (and its identity file) live in
//      `<home>/live-data/`, while the engine writes every migrated database to `<target>/data/`.
//      `brainPlan` used to mirror the source-relative dir, so the identity file landed at
//      `<target>/live-data/<name>` -- beside nothing the boot reads -> `identity_file_missing`.
//
// The verdict is evaluated with the PRODUCT's own functions (`packages/shared/host-identity.js`
// `computeHostFingerprint` / `ensureHostIdentity`, the same module `packages/agent/brain.js` calls), over the
// migrated target, with the export's own brain file names -- never with the migrator's copy of the
// formula.
//
// Safety: every fixture is SYNTHETIC, under fs.mkdtempSync(os.tmpdir()) and asserted to be there
// before the first write; no real data home, no port, no service, no network. Fixture ids, host names
// and paths are invented; ids are only ever compared, never printed by the migrator's own reports.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate, formatMigrate } = require('../lib/migrate');
const mapsModule = require('../lib/migrate/maps');
const identityCarry = require('../lib/migrate/identity-carry');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');
const { tmpDir, stoppedCheckout } = require('./helpers');
// The boot's own identity code: the fingerprint formula and the verdict, both from the shared module
// the boot itself calls (packages/agent/lib/brain-host-identity.js requires the same one).
const { computeHostFingerprint, ensureHostIdentity } = require('@memda/shared/host-identity');

// The NON-identity brand pair (the export's), built as tests/migrate-provider-keys.test.js builds it:
// the export renames CURRENT, never LEGACY.
const EXPORT_SPELLINGS = ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'];
const exportSpelling = (value) => renameSpelling(value, LEGACY.spellings, EXPORT_SPELLINGS);
const EXPORT_CURRENT = {
  ...CURRENT,
  spellings: EXPORT_SPELLINGS,
  stateDirId: exportSpelling(CURRENT.stateDirId),
  identityPrefix: exportSpelling(CURRENT.identityPrefix),
  brainDbFile: exportSpelling(CURRENT.brainDbFile),
  brainIdentityFile: exportSpelling(CURRENT.brainIdentityFile),
};
const BRAND = { legacy: LEGACY, current: EXPORT_CURRENT };

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
// The committed manifests as the export leaves them: the TEXT renamed through the same spelling map,
// because index.js consumes the manifest exactly as read.
function exportManifests() {
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(LEGACY.spellings.map(escapeRe).join('|'), 'g');
  const map = new Map(LEGACY.spellings.map((s, i) => [s, EXPORT_SPELLINGS[i]]));
  const rename = (text) => JSON.parse(text.replace(re, (m) => map.get(m)));
  return {
    columns: rename(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8')),
    files: rename(fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.json'), 'utf8')),
  };
}
const MANIFESTS = exportManifests();

// The host name is never a literal (this tree is published): the fingerprint is computed for THIS
// machine, exactly as the boot computes it.
const HOST = os.hostname();
// The port the target install runs on. The cut-over changes the PATH, never the port.
const PORT = 4599;
// The fixture's ids, built from the brand map's own LEGACY prefix rather than spelled: the export
// renames every brand spelling outside a keep block, so a spelled-out id would arrive in the exported
// test already carrying the CURRENT prefix -- the fixture would no longer hold a legacy id and the
// file/row mismatch this file pins would collapse into agreement.
const legacyId = (suffix) => `${LEGACY.identityPrefix}inst-alpha-${suffix}`;
const BRAIN_ID = legacyId('ab12cd');
const PRIOR_BRAIN_ID = legacyId('000000');
const CTM_ID = legacyId('77cd21');
const CTM_IDENTITY_FILE = 'instance-id.json';

function write(file, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
}

function identityJson(instanceId, hostFingerprint) {
  return `${JSON.stringify({ instanceId, createdAt: '2026-01-01T00:00:00.000Z', hostFingerprint, source: 'generated' }, null, 2)}\n`;
}

// A synthetic legacy install in one of the two real layouts, plus the HOME the migration writes into.
//
//   flat   <src home>/data/<brain>, <src home>/data/<brain identity file>
//   split  <src home>/data/<brain> is a 0-BYTE leftover and <src home>/live-data/<brain> is the real
//          brain, with the identity file beside it (the legacy service pins
//          MEMDA_DATA_DIR=<home>/live-data)
function fixture(t, { layout = 'flat' } = {}) {
  const base = tmpDir(t, 'migrate-identity-switch-');
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  const sourceHome = path.join(base, 'source-home');
  const sourceRoot = path.join(sourceHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  const brainDir = layout === 'split' ? path.join(sourceRoot, 'live-data') : dataDir;
  const targetHome = path.join(base, 'target-home');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(targetHome, { recursive: true });

  // The brain's formula is the FILE's real path and NO port; CTM's is the data DIR and CTM_PORT.
  const brainPath = path.join(brainDir, LEGACY.brainDbFile);
  const brainLegacy = computeHostFingerprint({ hostname: HOST, port: '', dbPath: brainPath });
  const ctmLegacy = computeHostFingerprint({ hostname: HOST, port: String(PORT), dbPath: dataDir });

  if (layout === 'split') fs.writeFileSync(path.join(dataDir, LEGACY.brainDbFile), '');
  const brain = new DatabaseSync(brainPath);
  brain.exec('CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
  brain.prepare('INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)').run(
    identityCarry.BRAIN_IDENTITY_KV_KEY,
    JSON.stringify({
      instanceId: BRAIN_ID,
      createdAt: '2026-01-01T00:00:00.000Z',
      hostFingerprint: brainLegacy,
      source: 'generated',
      identityFilePath: path.join(brainDir, LEGACY.brainIdentityFile),
      cloneDetected: false,
      priorInstanceId: PRIOR_BRAIN_ID,
      cloneReason: '',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }),
    '2026-01-01 00:00:00',
  );
  brain.close();

  const core = new DatabaseSync(path.join(dataDir, 'core.db'));
  core.exec('CREATE TABLE instance_identity (instance_id TEXT PRIMARY KEY, created_at TEXT, host_fingerprint TEXT, source TEXT, machine_id TEXT)');
  core.prepare('INSERT INTO instance_identity VALUES (?, ?, ?, ?, ?)').run(CTM_ID, '2026-01-01T00:00:00.000Z', ctmLegacy, 'generated', '');
  core.close();

  write(path.join(brainDir, LEGACY.brainIdentityFile), identityJson(BRAIN_ID, brainLegacy));
  write(path.join(dataDir, CTM_IDENTITY_FILE), identityJson(CTM_ID, ctmLegacy));
  // The legacy `.env`: both default-changed settings stated explicitly, so a real (unsandboxed)
  // --apply is a complete plan and does not refuse at the plan stage over an `assumed-default` pin.
  // TEST-NET host only; nothing resolves or connects.
  write(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');
  write(path.join(sourceRoot, 'live-data', 'state.json'), '{ "ok": true }\n');
  return { base, sourceHome, sourceRoot, dataDir, brainDir, brainPath, targetHome, brainLegacy, ctmLegacy };
}

const runMaps = (f) => mapsModule.createMaps({ legacy: LEGACY, current: EXPORT_CURRENT, fromHome: f.sourceHome, toHome: f.targetHome });
const targetRootOf = (f) => path.join(f.targetHome, EXPORT_CURRENT.homeDirName);
const targetDataDirOf = (f) => path.join(targetRootOf(f), 'data');
// The TARGET names come from the run's own map, never from a legacy literal: the export writes the
// new brand's spelling (`<legacy>-brain.db` -> `<current>-brain.db`).
const targetBrainDbOf = (f) => path.join(targetDataDirOf(f), runMaps(f).mapName(LEGACY.brainDbFile));
const targetBrainIdentityOf = (f) => path.join(targetDataDirOf(f), runMaps(f).mapName(LEGACY.brainIdentityFile));

// A real `--apply` with every system seam injected.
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

function realPathDir(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir; // expected: ENOENT on a directory this fixture never created
  }
}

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
    };
  } finally {
    db.close();
  }
}

// The verdict exactly as the EXPORTED install's brain reaches it: the identity file beside the brain
// (`<dataDir>/<current brain identity file>`), the live fingerprint hashed over the target's OWN brain
// file path, and the kv row -- all through `ensureHostIdentity`, the boot's own call. No compatible
// fingerprint set is supplied: the carry's whole job is to make the stored fingerprint equal the LIVE
// one, so a target that only "matches" through a legacy alias must not read as a pass here.
function brainBootVerdict(dataDir) {
  const realDir = realPathDir(dataDir);
  const fileName = EXPORT_CURRENT.brainIdentityFile;
  const fingerprintDbPath = path.join(realDir, EXPORT_CURRENT.brainDbFile);
  return ensureHostIdentity({
    dataDir: realDir,
    fileName,
    dbIdentityRow: readBrainIdentityKv(path.join(realDir, EXPORT_CURRENT.brainDbFile)),
    liveHostFingerprint: computeHostFingerprint({ hostname: HOST, port: '', dbPath: fingerprintDbPath }),
    compatibleHostFingerprints: [],
    hostname: HOST,
    port: '',
    fallbackInstanceId: `${EXPORT_CURRENT.identityPrefix}${HOST}`,
  });
}

function kvRowOf(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return JSON.parse(db.prepare('SELECT value FROM kv_store WHERE key = ?').get(identityCarry.BRAIN_IDENTITY_KV_KEY).value);
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------------------------
// The real switch boots the target as the SAME install (both layouts)
// ---------------------------------------------------------------------------------------------

for (const layout of ['flat', 'split']) {
  test(`${layout}: the same install boots -- one id in the file and the row, the file beside the target brain`, async (t) => {
    const f = fixture(t, { layout });
    const logs = [];
    const result = await runMigrate(applyOptions(f, { brand: BRAND, manifests: MANIFESTS, log: (line) => logs.push(line) }));

    assert.equal(result.exitCode, 0, result.refusals.join('; '));
    assert.equal(result.ok, true);
    assert.equal(result.verify.ok, true, 'verify-dbs still passes: the carry runs before it');
    assert.equal(result.filesVerify.ok, true, JSON.stringify(result.filesVerify));

    const maps = runMaps(f);
    // (a) the identity file is BESIDE THE TARGET BRAIN, whatever the source layout, and nowhere else.
    const identityPath = targetBrainIdentityOf(f);
    assert.equal(fs.existsSync(identityPath), true, `the identity file is beside the target brain (${identityPath})`);
    assert.equal(fs.existsSync(path.join(targetRootOf(f), 'live-data', path.basename(identityPath))), false,
      'no source-mirrored copy of the identity file is left behind');
    // the split layout's unit pins the data dir at `<home>/live-data`, so the rest of that
    // directory is ADOPTED into `<target>/data/` where the new build reads it; a flat home pins
    // nothing, so the manifest's own `live-data` copy class still decides and the file arrives under
    // `<target>/live-data/` exactly as before.
    const restDir = layout === 'split' ? 'data' : 'live-data';
    assert.equal(fs.existsSync(path.join(f.targetHome, EXPORT_CURRENT.homeDirName, restDir, 'state.json')), true,
      `the rest of ${layout === 'split' ? 'the pinned live-data dir is adopted into <target>/data': 'live-data is still carried'} `);

    // (b) the file and the kv row carry the SAME, brand-mapped id.
    const fileIdentity = JSON.parse(fs.readFileSync(identityPath, 'utf8'));
    const kv = kvRowOf(targetBrainDbOf(f));
    assert.equal(fileIdentity.instanceId, maps.mapIdentity(BRAIN_ID), 'the file id is the brand-mapped id');
    assert.equal(kv.instanceId, fileIdentity.instanceId, 'the kv row id equals the file id');
    assert.equal(kv.priorInstanceId, maps.mapIdentity(PRIOR_BRAIN_ID), 'the prior id is mapped the same way');
    assert.equal(kv.createdAt, '2026-01-01T00:00:00.000Z', 'every other key is untouched');
    assert.equal(kv.identityFilePath, identityPath, 'the recorded identity path is the file the boot reads');

    // (c) the PRODUCT's own verdict over the migrated target: the same install, not a clone.
    const verdict = brainBootVerdict(targetDataDirOf(f));
    assert.equal(verdict.cloneDetected, false, `the migrated target must not read as a clone (${verdict.reason})`);
    assert.equal(verdict.reason, 'file');
    assert.equal(verdict.identity.instanceId, maps.mapIdentity(BRAIN_ID));

    // (d) counts and the printed line: counts and booleans only, never an id.
    assert.equal(result.identityCarry.files, 2, JSON.stringify(result.identityCarry));
    assert.equal(result.identityCarry.rows, 2, JSON.stringify(result.identityCarry));
    assert.deepEqual(result.identityCarry.skipped, []);
    const line = formatMigrate(result);
    assert.equal(line.includes('identity file=placed fileDbAgree=true rowRemapped=2'), true, line);
    assert.equal(`${logs.join('\n')}\n${line}`.includes(BRAIN_ID), false, 'a report never carries an instance id');

    // (e) the legacy home is not written to.
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.brainDir, LEGACY.brainIdentityFile), 'utf8')).instanceId, BRAIN_ID);
  });
}

// ---------------------------------------------------------------------------------------------
// The rehearsal copy is unchanged -- still a clone, and the carry does nothing
// ---------------------------------------------------------------------------------------------

test('a rehearsal (--apply --sandbox) of the same home still boots as a clone and carries nothing', async (t) => {
  const f = fixture(t, { layout: 'split' });
  const result = await runMigrate(applyOptions(f, {
    brand: BRAND, manifests: MANIFESTS, sandbox: true, homedir: f.sourceHome, setAsideExistingTarget: true,
  }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(result.identityCarry.rows, 0, JSON.stringify(result.identityCarry));
  assert.equal(result.identityCarry.files, 0, JSON.stringify(result.identityCarry));

  // The copy holds the LEGACY fingerprint (nothing re-stamped), so a boot over it mints a new id and
  // goes observer: the file/db pair does NOT agree, which is what a copy must keep saying.
  const kv = kvRowOf(targetBrainDbOf(f));
  assert.equal(kv.hostFingerprint, f.brainLegacy);
  assert.equal(kv.instanceId, BRAIN_ID, 'the copy keeps the legacy id');
  const verdict = brainBootVerdict(targetDataDirOf(f));
  assert.equal(verdict.cloneDetected, true, 'a rehearsal copy must never read as the same install');
  assert.equal(formatMigrate(result).includes('identity file=placed fileDbAgree=false rowRemapped=0'), true, formatMigrate(result));
});
