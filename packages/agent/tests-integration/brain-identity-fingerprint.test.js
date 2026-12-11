'use strict';

// The identity/responder acceptance suite.
//
// ONE fingerprint per brain file: the main daemon env (MEMDA_PORT / CTM_PORT /
//        CTM_DATA_DIR / HOSTNAME set) and the brain-owner env (lib/brain-owner-env.js's
//        whitelist, which drops all four) agree — computed in two REAL child processes,
//        including five concurrent owner-vs-main rounds against one brain (the ping-pong
//        reproduced and shown gone: one stable instance id, cloneDetected false).
// Upgrade, no false clone: every legacy fingerprint shape measured, synthesized
//        in a temp dir WITH THAT DIR'S PATHS, boots cloneDetected:false, keeps its stored
//        instance id and rewrites kv to the value. A second boot is `false` too.
// A real copy is still caught: copy a booted brain elsewhere → cloneDetected:true,
//        a new instance id, kv responder observer; a second boot is STILL observer;
//        configureResponderMode('active') flips it and a third boot is active.
// instance-id.json (CTM's file) is untouched by brain initDb — bytes AND mtime —
//        and memda-brain-identity.json exists.
// A responder mode configured BEFORE initDb is applied after the identity step,
//        survives in kv for ANOTHER process to read, and beats a clone verdict
//        made in the same boot.
//
// Hygiene: temp dirs only (never ~/.memda); one textual initDb() call in this file (H-4,
// in `initBrain` at module scope); env set in before() and restored in after(); no sleeps
// and no wall-clock budgets; the legacy fixtures are SYNTHESIZED (never copied from a real
// brain) by computing the legacy formula with the temp dir's own paths.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const Database = require('better-sqlite3');

const brain = require('../brain');
const hostIdentity = require('@memda/shared/host-identity');
const { computeHostFingerprint } = hostIdentity;
const { buildOwnerEnv } = require('../lib/brain-owner-env');
const {
  BRAIN_IDENTITY_FILE,
  brainHostIdentityContext,
  brainMachineIdHash,
} = require('../lib/brain-host-identity');

const IDENTITY_KV_KEY = 'brain_instance_identity';
const RESPONDER_KV_KEY = 'brain_responder_mode';
// The ports a legacy install could have hashed into the old formula.
const LEGACY_CTM_PORT = '4700';
const LEGACY_MEMDA_PORT = '4701';
// The one child program this file spawns: it boots a brain by an EXPLICIT path and
// reports the identity + responder verdict exactly as a real process would.
const CHILD_PROGRAM = `
const brain = require(process.argv[1]);
brain.initDb(process.argv[2]);
const identity = brain.getBrainIdentityState();
const responder = brain.getResponderMode();
process.stdout.write(JSON.stringify({
  instanceId: identity.instanceId,
  hostFingerprint: identity.hostFingerprint,
  cloneDetected: identity.cloneDetected,
  identityFilePath: identity.identityFilePath,
  responderMode: responder.mode,
  responderSource: responder.source,
}));
brain.closeDb(true);
`;

const tempDirs = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function brainDbPath(dir) {
  return path.join(dir, 'brain.db');
}

/** The ONLY initDb() call in this file — every boot below goes through it. */
function initBrain(dir) {
  brain.initDb(brainDbPath(dir));
}

function closeBrain() {
  try { brain.closeDb(true); } catch { /* expected: an already-closed handle must not fail teardown */ }
}

/** mkdtemp's spelling (`/var/...` on darwin) and its realpath (`/private/var/...`). */
function realPath(dir) {
  try { return fs.realpathSync(dir); } catch { return dir; }
}

function readKv(dir, key) {
  const d = new Database(brainDbPath(dir), { readonly: true, fileMustExist: true });
  try {
    const row = d.prepare('SELECT value FROM kv_store WHERE key = ?').get(key);
    return row ? JSON.parse(row.value) : null;
  } finally {
    d.close();
  }
}

function writeKv(dir, key, body) {
  const d = new Database(brainDbPath(dir));
  try {
    d.prepare(`
      INSERT INTO kv_store (key, value, updated_at)
      VALUES (?, ?, datetime('now'))
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(key, JSON.stringify(body));
  } finally {
    d.close();
  }
}

function runChild(env, dbPath) {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['-e', CHILD_PROGRAM, require.resolve('../brain'), dbPath],
      { env, encoding: 'utf8', timeout: 120000, cwd: dirnameOfRepo() },
      (error, stdout, stderr) => {
        if (error) { reject(new Error(`child failed: ${error.message}\n${stderr}`)); return; }
        try { resolve(JSON.parse(stdout)); } catch {
          reject(new Error(`unparseable child output: ${stdout}\n${stderr}`));
        }
      },
    );
  });
}

function dirnameOfRepo() {
  return path.resolve(__dirname, '..', '..', '..');
}

/** The MAIN process's env, as agent.js runs under: ports + HOSTNAME + the CTM dir. */
function mainProcessEnv(dir) {
  const env = {
    ...process.env,
    MEMDA_DATA_DIR: dir,
    MEMDA_PROCESS_ROLE: 'memda-daemon',
    MEMDA_PORT: LEGACY_MEMDA_PORT,
    CTM_PORT: LEGACY_CTM_PORT,
    CTM_DATA_DIR: dir,
    HOSTNAME: 'memda-identity-main-host',
    NODE_ENV: 'test',
    // The concurrency meta-test boots two processes on ONE brain at a time, and the
    // daemon role's write-lock tier is 0 ms FAIL-FAST by design (brain.js's
    // `_sqliteWriteLockTimeoutMs`: "never block the daemon main thread"). Without this
    // knob the second boot dies with SQLITE_WRITE_LOCK_BUSY — an infrastructure flake,
    // not an identity one. This is the documented contention knob; it is NOT part of the
    // fingerprint and NOT part of the compat list, so it cannot mask a
    // fingerprint disagreement. `buildOwnerEnv` propagates any `MEMDA_SQLITE_*` key, so
    // the owner child waits on the same budget instead of fail-fasting at 0.
    MEMDA_SQLITE_WRITE_LOCK_TIMEOUT_MS: '15000',
  };
  // The env override is resolved FIRST by getResponderMode; these tests assert the
  // kv row, so the override must be ABSENT (not the string "undefined") in every child.
  for (const key of ['MEMDA_RESPONDER_MODE']) delete env[key];
  return env;
}

/** The legacy shapes: every (port, path spelling) pair an existing install can hold. */
function legacyShapes(dir, hostname) {
  const spelled = dir;
  const real = realPath(dir);
  return [
    {
      label: 'dev-4566 shape (port "", the mkdtemp spelling of the db path)',
      inputs: { hostname, port: '', dbPath: path.join(spelled, 'brain.db') },
    },
    {
      label: 'main process (MEMDA_PORT) on the spelled db path',
      inputs: { hostname, port: LEGACY_MEMDA_PORT, dbPath: path.join(spelled, 'brain.db') },
    },
    {
      label: 'ctmPort() on the realpath db path',
      inputs: { hostname, port: LEGACY_CTM_PORT, dbPath: path.join(real, 'brain.db') },
    },
    {
      label: 'shared-dir install (ctmPort, <dir>/task-manager.db)',
      inputs: { hostname, port: LEGACY_CTM_PORT, dbPath: path.join(spelled, 'task-manager.db') },
    },
    {
      label: 'ctmPort()+1 on the spelled db path',
      inputs: { hostname, port: String(Number(LEGACY_CTM_PORT) + 1), dbPath: path.join(spelled, 'brain.db') },
    },
  ];
}

let savedEnv = null;
const ENV_KEYS = ['CTM_PORT', 'MEMDA_PORT', 'CTM_DATA_DIR', 'HOSTNAME', 'MEMDA_RESPONDER_MODE'];

before(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.CTM_PORT = LEGACY_CTM_PORT;
  process.env.MEMDA_PORT = LEGACY_MEMDA_PORT;
  // The legacy formula hashed env.HOSTNAME as well as os.hostname(); pinning both to the
  // OS name keeps the synthesized fixtures honest about which spelling matched.
  process.env.HOSTNAME = os.hostname();
  delete process.env.CTM_DATA_DIR;
  delete process.env.MEMDA_RESPONDER_MODE;
});

after(() => {
  closeBrain();
  for (const [key, value] of Object.entries(savedEnv || {})) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: a temp dir already removed must not fail teardown */ }
  }
  tempDirs.length = 0;
});

describe('brain identity — one fingerprint per brain file', () => {
  it('the owner env and the main env compute the same fingerprint for one brain', async () => {
    const dir = tempDir('memda-identity-owner-main-');
    const dbPath = brainDbPath(dir);
    initBrain(dir);
    closeBrain();

    const mainEnv = mainProcessEnv(dir);
    const ownerEnv = buildOwnerEnv(dbPath, true, mainEnv);
    // The owner env is a whitelist: the four variables the OLD formula hashed are gone.
    for (const key of ['MEMDA_PORT', 'CTM_PORT', 'CTM_DATA_DIR', 'HOSTNAME']) {
      assert.equal(ownerEnv[key], undefined, `owner env must not carry ${key}`);
    }
    // …while the write-lock contention knob (module-scope note in mainProcessEnv) DOES
    // travel with it, so the concurrent boots below wait instead of fail-fasting at 0.
    assert.equal(ownerEnv.MEMDA_SQLITE_WRITE_LOCK_TIMEOUT_MS, '15000');

    const main = await runChild(mainEnv, dbPath);
    const owner = await runChild(ownerEnv, dbPath);

    assert.equal(owner.hostFingerprint, main.hostFingerprint);
    assert.equal(owner.instanceId, main.instanceId);
    assert.equal(main.cloneDetected, false);
    assert.equal(owner.cloneDetected, false);
    assert.equal(path.basename(main.identityFilePath), BRAIN_IDENTITY_FILE);
    assert.equal(readKv(dir, IDENTITY_KV_KEY).hostFingerprint, main.hostFingerprint);
  });

  it('(meta): five concurrent owner/main rounds keep ONE instance id (the ping-pong is gone)', async () => {
    const dir = tempDir('memda-identity-concurrent-');
    const dbPath = brainDbPath(dir);
    // Pre-boot so the rounds exercise IDENTITY, not the migration ladder (a real brain is
    // already migrated); the race under test is the identity reconciliation itself.
    initBrain(dir);
    closeBrain();

    const mainEnv = mainProcessEnv(dir);
    const ownerEnv = buildOwnerEnv(dbPath, true, mainEnv);
    const rounds = [];
    for (let round = 0; round < 5; round += 1) {
      rounds.push(await Promise.all([runChild(mainEnv, dbPath), runChild(ownerEnv, dbPath)]));
    }
    const seen = rounds.flat();

    const instanceIds = new Set(seen.map((result) => result.instanceId));
    assert.equal(
      instanceIds.size,
      1,
      `one stable instance id across five concurrent rounds, got ${JSON.stringify([...instanceIds])}`,
    );
    const fingerprints = new Set(seen.map((result) => result.hostFingerprint));
    assert.equal(fingerprints.size, 1, `one fingerprint across five rounds, got ${JSON.stringify([...fingerprints])}`);
    assert.equal(
      seen.every((result) => result.cloneDetected === false),
      true,
      `no round may declare a clone: ${JSON.stringify(seen.filter((r) => r.cloneDetected !== false))}`,
    );
    assert.equal(readKv(dir, IDENTITY_KV_KEY).instanceId, [...instanceIds][0]);
  });

  it('every legacy fingerprint shape upgrades without a clone verdict', () => {
    const hostname = os.hostname();
    const dir = tempDir('memda-identity-legacy-upgrade-');
    for (const shape of legacyShapes(dir, hostname)) {
      // Each shape is re-created with THIS dir's paths — the fixture is the legacy formula
      // over the temp dir, never a copy of any real brain.
      const legacyFingerprint = computeHostFingerprint(shape.inputs);
      const legacyInstanceId = 'memda-legacy-instance-1';
      const context = brainHostIdentityContext(brainDbPath(dir));
      assert.equal(
        context.compatibleHostFingerprints.includes(legacyFingerprint),
        true,
        `must accept ${shape.label}`,
      );

      initBrain(dir);
      closeBrain();
      // A legacy install: CTM's instance-id.json (never read again) and NO brain identity
      // file — the kv row is the only place the legacy fingerprint survives.
      fs.writeFileSync(path.join(dir, 'instance-id.json'), JSON.stringify({ instanceId: legacyInstanceId }));
      fs.rmSync(path.join(dir, BRAIN_IDENTITY_FILE), { force: true });
      writeKv(dir, IDENTITY_KV_KEY, {
        instanceId: legacyInstanceId,
        hostFingerprint: legacyFingerprint,
        createdAt: '2026-01-01T00:00:00.000Z',
        source: 'legacy',
      });

      initBrain(dir);
      const first = brain.getBrainIdentityState();
      assert.equal(first.cloneDetected, false, `${shape.label}: must not read as a clone`);
      assert.equal(first.instanceId, legacyInstanceId, `${shape.label}: must keep its instance id`);
      assert.equal(
        readKv(dir, IDENTITY_KV_KEY).hostFingerprint,
        first.hostFingerprint,
        `${shape.label}: kv must be rewritten to the expected value`,
      );
      closeBrain();

      initBrain(dir);
      assert.equal(brain.getBrainIdentityState().cloneDetected, false, `${shape.label}: the second boot is not a clone either`);
      assert.equal(brain.getBrainIdentityState().instanceId, legacyInstanceId);
      closeBrain();
    }
  });

  it('a real copy is caught, stays observer, and an explicit active flips it', () => {
    const sourceDir = tempDir('memda-identity-copy-source-');
    initBrain(sourceDir);
    const source = brain.getBrainIdentityState();
    closeBrain();
    assert.ok(source.instanceId);
    assert.equal(fs.existsSync(path.join(sourceDir, BRAIN_IDENTITY_FILE)), true);

    const cloneDir = tempDir('memda-identity-copy-clone-');
    // `cp -r` of a booted data dir: the db AND the identity file (whose stored fingerprint
    // is derived from the SOURCE path, so it cannot match the copy's).
    fs.copyFileSync(brainDbPath(sourceDir), brainDbPath(cloneDir));
    fs.copyFileSync(path.join(sourceDir, BRAIN_IDENTITY_FILE), path.join(cloneDir, BRAIN_IDENTITY_FILE));

    initBrain(cloneDir);
    const clone = brain.getBrainIdentityState();
    assert.equal(clone.cloneDetected, true);
    assert.equal(clone.priorInstanceId, source.instanceId);
    assert.notEqual(clone.instanceId, source.instanceId);
    assert.equal(brain.getResponderMode().mode, 'observer');
    assert.equal(readKv(cloneDir, RESPONDER_KV_KEY).mode, 'observer');
    assert.equal(readKv(cloneDir, RESPONDER_KV_KEY).source, 'clone-detection');
    closeBrain();

    // The verdict PERSISTS — the next boot's fingerprint matches (the clone boot
    // rewrote it), and observer mode must survive that.
    initBrain(cloneDir);
    assert.equal(brain.getBrainIdentityState().cloneDetected, false);
    assert.equal(brain.getBrainIdentityState().instanceId, clone.instanceId);
    assert.equal(brain.getResponderMode().mode, 'observer');
    brain.configureResponderMode('active', { source: 'test', reason: 'owner_override' });
    closeBrain();

    initBrain(cloneDir);
    assert.equal(brain.getResponderMode().mode, 'active');
    assert.equal(brain.getBrainIdentityState().cloneDetected, false);
    closeBrain();
  });

  it('brain initDb never touches CTM instance-id.json, and writes its own identity file', () => {
    const dir = tempDir('memda-identity-initdb-');
    const ctmFile = path.join(dir, 'instance-id.json');
    const ctmBytes = `${JSON.stringify({
      instanceId: 'ctm-legacy-instance',
      createdAt: '2026-01-01T00:00:00.000Z',
      hostFingerprint: 'ctm-legacy-fingerprint',
      source: 'generated',
    }, null, 2)}\n`;
    fs.writeFileSync(ctmFile, ctmBytes);
    const beforeStat = fs.statSync(ctmFile);

    initBrain(dir);
    const identity = brain.getBrainIdentityState();
    const afterStat = fs.statSync(ctmFile);

    assert.equal(fs.readFileSync(ctmFile, 'utf8'), ctmBytes, 'instance-id.json bytes must be untouched');
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs, 'instance-id.json mtime must be untouched');
    assert.equal(path.basename(identity.identityFilePath), BRAIN_IDENTITY_FILE);
    assert.equal(fs.existsSync(path.join(dir, BRAIN_IDENTITY_FILE)), true);
    closeBrain();
  });

  it('a mode configured before initDb lands after the identity step and reaches another process', async () => {
    const dir = tempDir('memda-identity-early-mode-');
    initBrain(dir);
    closeBrain();

    // Configured while NO db is open (agent.js's order) — held, not dropped.
    brain.configureResponderMode('observer', { source: 'config', reason: 'daemon_boot' });
    assert.equal(brain.getResponderMode().mode, 'observer');

    initBrain(dir);
    const mode = brain.getResponderMode();
    assert.equal(mode.mode, 'observer');
    assert.equal(mode.source, 'config');
    const row = readKv(dir, RESPONDER_KV_KEY);
    assert.equal(row.mode, 'observer');
    assert.equal(row.source, 'config');
    assert.equal(row.instanceId, brain.getBrainIdentityState().instanceId);
    closeBrain();

    // …and the verdict is DATA: a fresh process (the owner env) reads the same mode.
    const other = await runChild(buildOwnerEnv(brainDbPath(dir), true, mainProcessEnv(dir)), brainDbPath(dir));
    assert.equal(other.responderMode, 'observer');
    assert.equal(other.responderSource, 'config');

    // The hard case: explicit config beats a CLONE VERDICT made in the same boot.
    const cloneDir = tempDir('memda-identity-early-mode-clone-');
    fs.copyFileSync(brainDbPath(dir), brainDbPath(cloneDir));
    brain.configureResponderMode('active', { source: 'config', reason: 'daemon_boot' });
    initBrain(cloneDir);
    assert.equal(brain.getBrainIdentityState().cloneDetected, true);
    assert.equal(brain.getResponderMode().mode, 'active');
    assert.equal(readKv(cloneDir, RESPONDER_KV_KEY).mode, 'active');
    closeBrain();
  });

  // Host rename ≠ clone (2026-11-22: os.hostname() moved `<name>.local` → `<name>.lan`; the brain
  // minted `memda-<name>.lan-…`, went observer and wiped loop_checkpoints). The boot under the OLD
  // hostname is synthesized by restamping the stored fingerprints with that name — the machine id
  // and the host locator the first boot recorded stay as they are, exactly as after a real rename.
  it('a hostname rename on the same machine keeps the id, never goes observer and keeps the loop cursors', (t) => {
    if (!brainMachineIdHash()) { t.skip('this host exposes no OS machine id'); return; }
    const dir = tempDir('memda-identity-rename-');
    initBrain(dir);
    const first = brain.getBrainIdentityState();
    closeBrain();
    const kv = readKv(dir, IDENTITY_KV_KEY);
    assert.equal(kv.machineId, brainMachineIdHash(), 'the kv row records the hashed machine id');
    assert.ok(kv.hostLocator, 'and the host locator');
    assert.equal(hostIdentity.readIdentityFile(dir, BRAIN_IDENTITY_FILE).machineId, brainMachineIdHash());

    const context = brainHostIdentityContext(brainDbPath(dir));
    const oldFingerprint = computeHostFingerprint({ hostname: 'memda-old-hostname.example', port: '', dbPath: context.fingerprintDbPath });
    writeKv(dir, IDENTITY_KV_KEY, { ...kv, hostFingerprint: oldFingerprint });
    const filePath = path.join(dir, BRAIN_IDENTITY_FILE);
    fs.writeFileSync(filePath, JSON.stringify({ ...JSON.parse(fs.readFileSync(filePath, 'utf8')), hostFingerprint: oldFingerprint }));
    const d = new Database(brainDbPath(dir));
    try {
      d.prepare("INSERT OR REPLACE INTO loop_checkpoints (loop_name, last_run_at) VALUES ('rename-fixture-loop', '2026-11-22T00:00:00.000Z')").run();
    } finally { d.close(); }

    initBrain(dir);
    const renamed = brain.getBrainIdentityState();
    assert.equal(renamed.cloneDetected, false, 'a rename is not a clone');
    assert.equal(renamed.cloneReason, 'host_renamed');
    assert.equal(renamed.instanceId, first.instanceId, 'the instance id survives the rename');
    assert.equal(renamed.cursorResetCount, 0);
    // (Earlier cases leave a process-level responder state behind, so the verdict is read where the
    // clone path persists it — kv row — rather than from this process's in-memory mode.)
    closeBrain();
    assert.notEqual(readKv(dir, RESPONDER_KV_KEY)?.source, 'clone-detection', 'no persisted clone-detection observer verdict');
    const ro = new Database(brainDbPath(dir), { readonly: true, fileMustExist: true });
    try {
      assert.ok(ro.prepare("SELECT 1 FROM loop_checkpoints WHERE loop_name = 'rename-fixture-loop'").get(), 'loop cursors are kept');
    } finally { ro.close(); }
    assert.equal(readKv(dir, IDENTITY_KV_KEY).hostFingerprint, renamed.hostFingerprint, 'kv carries the live fingerprint');

    // Upgrade: a row written before the machine id existed keeps today's clone verdict on its first
    // renamed boot, and that boot records the machine id so the NEXT rename is recognized.
    const legacyDir = tempDir('memda-identity-rename-legacy-');
    initBrain(legacyDir);
    closeBrain();
    const legacyKv = readKv(legacyDir, IDENTITY_KV_KEY);
    const legacyContext = brainHostIdentityContext(brainDbPath(legacyDir));
    const legacyOld = computeHostFingerprint({ hostname: 'memda-old-hostname.example', port: '', dbPath: legacyContext.fingerprintDbPath });
    const { machineId: _m, hostLocator: _l, ...legacyBody } = legacyKv;
    writeKv(legacyDir, IDENTITY_KV_KEY, { ...legacyBody, hostFingerprint: legacyOld });
    fs.rmSync(path.join(legacyDir, BRAIN_IDENTITY_FILE), { force: true });
    initBrain(legacyDir);
    assert.equal(brain.getBrainIdentityState().cloneDetected, true, 'no stored machine id ⇒ today\'s verdict');
    closeBrain();
    assert.equal(readKv(legacyDir, IDENTITY_KV_KEY).machineId, brainMachineIdHash(), 'the upgrade boot records the machine id');
  });
});

// The BRAIN half of the re-mint contract: a brain identity re-mint stays in the BRAIN's own id space.
//
// `ensureHostIdentity`'s mismatch branch used to call
// `mintInstanceId({ ..., fallbackInstanceId: '' })`, dropping the caller's fallback. The brain
// (`packages/agent/lib/brain-host-identity.js` `brainDefaultInstanceId` -> `memda-<host>-<6hex>`) then got
// `defaultInstanceId`'s CTM spelling `ctm-<host>-<CTM_PORT>` — a foreign id space — written into
// the identity file, the `brain_instance_identity` kv row and `brain_local_identity` (packages/agent/brain.js
// `_writeBrainIdentityKv` / `_ensureBrainLocalClockIdentity`).
//
// The fix forwards the caller's `fallbackInstanceId`. These cases pin the brain half of the contract:
// the brain context keeps its own prefix, and a re-mint DIFFERS from the id it replaces (a re-mint
// equal to the prior id would undo clone detection), with CTM_PORT unable to leak in.
//
// Pure: synthetic ids, temp dirs only (never a real data home), no port, no db, no network.

const HOSTNAME = os.hostname();
// Invented fixture ids: a stable 6-hex tail, never a real install's id and never a port spelling.
const BRAIN_FILE_ID = `memda-${HOSTNAME}-0f1e2d`;
const BRAIN_ROW_ID = `memda-${HOSTNAME}-ab12cd`;

function tmpDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'brain-host-identity-remint-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** One stored state: the identity FILE's id (or none) and the kv ROW's id (or none). */
function ensureWith({ dataDir, fileName, fileId, rowId, hostname, port, fallbackInstanceId }) {
  const fingerprintDbPath = path.join(dataDir, 'fixture-brain.db');
  fs.writeFileSync(fingerprintDbPath, '');
  const live = hostIdentity.computeHostFingerprint({ hostname, port, dbPath: fingerprintDbPath });
  const filePath = hostIdentity.identityFilePath(dataDir, fileName);
  if (fileId) {
    hostIdentity.writeIdentityFile(dataDir, {
      instanceId: fileId, createdAt: '2026-01-02T00:00:00.000Z', hostFingerprint: live, source: 'file',
    }, fileName);
  } else {
    fs.rmSync(filePath, { force: true });
  }
  const state = hostIdentity.ensureHostIdentity({
    dataDir,
    fileName,
    dbIdentityRow: rowId ? { instance_id: rowId, host_fingerprint: live, created_at: '2026-01-02T00:00:00.000Z' } : null,
    liveHostFingerprint: live,
    compatibleHostFingerprints: [],
    hostname,
    port,
    fallbackInstanceId,
  });
  const written = JSON.parse(fs.readFileSync(filePath, 'utf8')).instanceId;
  return { state, written };
}

it('the brain context supplies its own id space as the fallback', (t) => {
  const dir = tmpDir(t);
  const dbPath = path.join(dir, 'memda-brain.db');
  fs.writeFileSync(dbPath, '');
  const context = brainHostIdentityContext(dbPath);
  assert.equal(path.basename(context.fileName), BRAIN_IDENTITY_FILE);
  assert.equal(context.port, '', 'the brain fingerprint carries no port');
  assert.match(context.fallbackInstanceId, /^memda-/, 'the brain mints in its OWN id space');
  assert.match(context.fallbackInstanceId, /-[0-9a-f]{6}$/, 'the brain default: a 6-hex db-path hash tail');
  assert.ok(!context.fallbackInstanceId.startsWith('ctm-'), 'never the CTM id space');
});

it('brain mismatch: the re-mint keeps the brain prefix and differs from BOTH stored ids', (t) => {
  const dir = tmpDir(t);
  const dbPath = path.join(dir, 'memda-brain.db');
  fs.writeFileSync(dbPath, '');
  const context = brainHostIdentityContext(dbPath);
  const { state, written } = ensureWith({
    dataDir: context.dataDir,
    fileName: context.fileName,
    fileId: BRAIN_FILE_ID,
    rowId: BRAIN_ROW_ID,
    hostname: context.hostname,
    port: context.port,
    fallbackInstanceId: context.fallbackInstanceId,
  });
  assert.equal(state.cloneDetected, true);
  assert.equal(state.reason, 'identity_file_db_mismatch');
  assert.equal(state.priorInstanceId, BRAIN_ROW_ID, 'the row is the prior id');
  assert.match(state.identity.instanceId, /^memda-/, 'the mint stays in the brain id space');
  assert.ok(!state.identity.instanceId.startsWith('ctm-'), 'never a ctm-<host>-<port> id');
  assert.notEqual(state.identity.instanceId, BRAIN_FILE_ID);
  assert.notEqual(state.identity.instanceId, BRAIN_ROW_ID);
  assert.equal(written, state.identity.instanceId, 'the identity file carries the minted id');
});

it('brain mismatch: the CTM port cannot leak into a brain re-mint', (t) => {
  const dir = tmpDir(t);
  const dbPath = path.join(dir, 'memda-brain.db');
  fs.writeFileSync(dbPath, '');
  const context = brainHostIdentityContext(dbPath);
  const savedPort = process.env.CTM_PORT;
  process.env.CTM_PORT = '4713';
  t.after(() => {
    if (savedPort === undefined) delete process.env.CTM_PORT;
    else process.env.CTM_PORT = savedPort;
  });
  const { state } = ensureWith({
    dataDir: context.dataDir,
    fileName: context.fileName,
    fileId: BRAIN_FILE_ID,
    rowId: BRAIN_ROW_ID,
    hostname: context.hostname,
    port: context.port,
    fallbackInstanceId: context.fallbackInstanceId,
  });
  assert.ok(!state.identity.instanceId.includes('4713'), `no CTM port in ${state.identity.instanceId}`);
});

it('a re-mint never returns the id it is replacing (fallback === prior)', (t) => {
  const dir = tmpDir(t);
  const dbPath = path.join(dir, 'memda-brain.db');
  fs.writeFileSync(dbPath, '');
  const context = brainHostIdentityContext(dbPath);
  // The row already holds the fallback id (a brain booted once from it) while the FILE disagrees:
  // returning the fallback unchanged would silently undo clone detection, so a fresh suffix lands.
  const { state, written } = ensureWith({
    dataDir: context.dataDir,
    fileName: context.fileName,
    fileId: `memda-${HOSTNAME}-00aa11`,
    rowId: context.fallbackInstanceId,
    hostname: context.hostname,
    port: context.port,
    fallbackInstanceId: context.fallbackInstanceId,
  });
  assert.equal(state.cloneDetected, true);
  assert.notEqual(state.identity.instanceId, context.fallbackInstanceId, 'differs from the id it replaces');
  assert.match(state.identity.instanceId, /^memda-/, 'and keeps the brain id space');
  assert.match(state.identity.instanceId, /-[0-9a-f]{6}$/, 'the documented mintInstanceId suffix');
  assert.equal(written, state.identity.instanceId);
});

it('the agree case keeps the stored id (no mint at all)', (t) => {
  const dir = tmpDir(t);
  const dbPath = path.join(dir, 'memda-brain.db');
  fs.writeFileSync(dbPath, '');
  const context = brainHostIdentityContext(dbPath);
  const { state, written } = ensureWith({
    dataDir: context.dataDir,
    fileName: context.fileName,
    fileId: BRAIN_FILE_ID,
    rowId: BRAIN_FILE_ID,
    hostname: context.hostname,
    port: context.port,
    fallbackInstanceId: context.fallbackInstanceId,
  });
  assert.equal(state.cloneDetected, false);
  assert.equal(state.reason, 'file');
  assert.equal(state.identity.instanceId, BRAIN_FILE_ID);
  assert.equal(written, BRAIN_FILE_ID);
});
