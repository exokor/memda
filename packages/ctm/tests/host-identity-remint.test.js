'use strict';

// The CTM half — CTM's own caller mints exactly what it minted before the fix.
//
// `ensureHostIdentity`'s mismatch branch used to call
// `mintInstanceId({ ..., fallbackInstanceId: '' })`, dropping the caller's fallback. The fix
// forwards it. CTM passes its own `ctm-<host>-<port>` fallback (`db/parts/01-sync-outbox.js`
// `_defaultHostedInstanceId`, with no CTM_INSTANCE_ID / CTM_INSTANCE_TAG pin), which is exactly the
// value the mismatch branch computed on its own — so CTM's minted id is byte-for-byte what it was,
// with and without a port in the environment.
//
// The BRAIN half of the contract (the brain context keeping its own `memda-<host>-<6hex>` id space
// through a re-mint) lives in packages/agent/tests/brain-host-identity-remint.test.js: reaching the agent
// project's directory from a CTM TEST file is a new `path-contains` site for
// tools/layout-literal-lint.js, which this split removes. No cross-project require remains here.
//
// Pure: synthetic ids, temp dirs only (never a real data home), no port, no db, no network.
//
// Run: node bin/run-test-suite.js tests/host-identity-remint.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const hostIdentity = require('@memda/shared/host-identity');

const HOSTNAME = os.hostname();
// Invented fixture ids: a stable 6-hex tail, never a real install's id and never a port spelling.
const CTM_FILE_ID = `ctm-${HOSTNAME}-4711`;
const CTM_ROW_ID = `ctm-${HOSTNAME}-4712`;

function tmpDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-identity-remint-')));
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

test("CTM's own mismatch case is unchanged: it mints exactly defaultInstanceId({hostname, port})", (t) => {
  const dir = tmpDir(t);
  const fileName = 'instance-id.json';
  // Exactly what CTM's caller builds (db/parts/01-sync-outbox.js `_defaultHostedInstanceId` with no
  // CTM_INSTANCE_ID / CTM_INSTANCE_TAG pin): defaultInstanceId over the same hostname and port.
  const fallbackInstanceId = hostIdentity.defaultInstanceId({ hostname: HOSTNAME, port: '4714' });
  assert.equal(fallbackInstanceId, `ctm-${HOSTNAME}-4714`);
  const { state } = ensureWith({
    dataDir: dir,
    fileName,
    fileId: CTM_FILE_ID,
    rowId: CTM_ROW_ID,
    hostname: HOSTNAME,
    port: '4714',
    fallbackInstanceId,
  });
  assert.equal(state.cloneDetected, true);
  assert.equal(state.reason, 'identity_file_db_mismatch');
  assert.equal(
    state.identity.instanceId,
    hostIdentity.defaultInstanceId({ hostname: HOSTNAME, port: '4714' }),
    'byte-identical to the id this branch computed before the fallback was forwarded',
  );
  assert.equal(state.identity.instanceId, `ctm-${HOSTNAME}-4714`);
});

test('CTM mismatch with no port set is unchanged too (the 3456 default)', (t) => {
  const dir = tmpDir(t);
  const savedPort = process.env.CTM_PORT;
  delete process.env.CTM_PORT;
  t.after(() => {
    if (savedPort === undefined) delete process.env.CTM_PORT;
    else process.env.CTM_PORT = savedPort;
  });
  const fallbackInstanceId = hostIdentity.defaultInstanceId({ hostname: HOSTNAME, port: '' });
  const { state } = ensureWith({
    dataDir: dir,
    fileName: 'instance-id.json',
    fileId: CTM_FILE_ID,
    rowId: CTM_ROW_ID,
    hostname: HOSTNAME,
    port: '',
    fallbackInstanceId,
  });
  assert.equal(state.identity.instanceId, `ctm-${HOSTNAME}-3456`);
});

// ── Host rename ≠ clone. A fingerprint change is a RENAME only when the hashed OS machine
// id AND the host locator (port + data path, no hostname) both match a stored value; anything
// unknown or different keeps the clone mint. Synthetic hashes, temp dirs only.
const MACHINE_A = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const MACHINE_B = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const RENAME_PORT = '4761';

/** Boot 1 under hostname `old-host`: file + row stamped with that fingerprint and the rename facts. */
function seedBoot(dir, { machineId = MACHINE_A, rowMachineId = machineId, fileMachineId = machineId, fileLocator, withRow = true, withFile = true } = {}) {
  const locator = hostIdentity.computeHostLocator({ port: RENAME_PORT, dbPath: dir });
  const oldFingerprint = hostIdentity.computeHostFingerprint({ hostname: 'old-host', port: RENAME_PORT, dbPath: dir });
  if (withFile) {
    hostIdentity.writeIdentityFile(dir, {
      instanceId: 'ctm-old-host-4761', createdAt: '2026-01-02T00:00:00.000Z', hostFingerprint: oldFingerprint,
      source: 'generated', machineId: fileMachineId, hostLocator: fileLocator === undefined ? locator : fileLocator,
    });
  }
  const row = withRow ? {
    instance_id: 'ctm-old-host-4761', host_fingerprint: oldFingerprint, created_at: '2026-01-02T00:00:00.000Z',
    source: 'generated', machine_id: rowMachineId,
  } : null;
  return { row, locator, oldFingerprint };
}

/** Boot 2 under hostname `new-host` on the same port + data dir. */
function bootRenamed(dir, row, { liveMachineId = MACHINE_A, liveHostLocator } = {}) {
  return hostIdentity.ensureHostIdentity({
    dataDir: dir,
    dbIdentityRow: row,
    liveHostFingerprint: hostIdentity.computeHostFingerprint({ hostname: 'new-host', port: RENAME_PORT, dbPath: dir }),
    compatibleHostFingerprints: [],
    hostname: 'new-host',
    port: RENAME_PORT,
    fallbackInstanceId: hostIdentity.defaultInstanceId({ hostname: 'new-host', port: RENAME_PORT }),
    liveMachineId,
    storedMachineId: row ? row.machine_id : undefined,
    liveHostLocator: liveHostLocator === undefined ? hostIdentity.computeHostLocator({ port: RENAME_PORT, dbPath: dir }) : liveHostLocator,
  });
}

test('rename: same machine id + same locator ⇒ same id, no clone, file restamped with the live fingerprint', (t) => {
  const dir = tmpDir(t);
  const { row, locator, oldFingerprint } = seedBoot(dir);
  const state = bootRenamed(dir, row);
  const live = hostIdentity.computeHostFingerprint({ hostname: 'new-host', port: RENAME_PORT, dbPath: dir });
  assert.equal(state.cloneDetected, false);
  assert.equal(state.reason, 'host_renamed');
  assert.equal(state.renamedFrom, 'host_fingerprint_changed');
  assert.equal(state.identity.instanceId, 'ctm-old-host-4761');
  assert.equal(state.lineage, null);
  assert.equal(state.priorInstanceId, '');
  assert.equal(state.priorHostFingerprint, oldFingerprint);
  assert.equal(state.identity.createdAt, '2026-01-02T00:00:00.000Z', 'the original birth time is kept');
  const file = hostIdentity.readIdentityFile(dir);
  assert.equal(file.instanceId, 'ctm-old-host-4761');
  assert.equal(file.hostFingerprint, live, 'the file carries the live fingerprint');
  assert.equal(file.machineId, MACHINE_A, 'the file keeps the hashed machine id');
  assert.equal(file.hostLocator, locator);
});

test('rename: a DIFFERENT machine id is still a clone (a DB copied to another machine)', (t) => {
  const dir = tmpDir(t);
  const { row } = seedBoot(dir);
  const state = bootRenamed(dir, row, { liveMachineId: MACHINE_B });
  assert.equal(state.cloneDetected, true);
  assert.equal(state.reason, 'host_fingerprint_changed');
  assert.notEqual(state.identity.instanceId, 'ctm-old-host-4761');
  assert.equal(state.lineage.priorInstanceId, 'ctm-old-host-4761');
  assert.equal(hostIdentity.readIdentityFile(dir).machineId, MACHINE_B, 'the re-mint records the live machine id');
});

test("rename: a missing live or stored machine id keeps today's clone verdict", (t) => {
  for (const [label, seed, live] of [
    ['no live machine id', {}, ''],
    ['no stored machine id (row or file)', { rowMachineId: '', fileMachineId: '' }, MACHINE_A],
  ]) {
    const dir = tmpDir(t);
    const { row } = seedBoot(dir, seed);
    const state = bootRenamed(dir, row, { liveMachineId: live });
    assert.equal(state.cloneDetected, true, `${label}: clone`);
    assert.equal(state.reason, 'host_fingerprint_changed', label);
  }
});

test('rename: stored machine ids that DISAGREE (row vs file) are never a rename', (t) => {
  const dir = tmpDir(t);
  const { row } = seedBoot(dir, { rowMachineId: MACHINE_A, fileMachineId: MACHINE_B });
  assert.equal(bootRenamed(dir, row).cloneDetected, true);
});

test('rename: the same machine id in ANOTHER data dir / port is still a clone (dev copy, rehearsal, cp -r)', (t) => {
  const dir = tmpDir(t);
  const { row } = seedBoot(dir);
  // Same machine, but the live locator names another place: a copy, not a rename.
  const moved = bootRenamed(dir, row, { liveHostLocator: hostIdentity.computeHostLocator({ port: '4762', dbPath: dir }) });
  assert.equal(moved.cloneDetected, true);
  // …and a file written before the locator existed cannot prove the place either.
  const legacyDir = tmpDir(t);
  const legacy = seedBoot(legacyDir, { fileLocator: '' });
  assert.equal(bootRenamed(legacyDir, legacy.row).cloneDetected, true, 'no stored locator ⇒ fingerprint verdict');
});

test('rename: file-only (no DB row) with machineId + locator in the file ⇒ rename', (t) => {
  const dir = tmpDir(t);
  seedBoot(dir, { withRow: false });
  const state = bootRenamed(dir, null);
  assert.equal(state.cloneDetected, false);
  assert.equal(state.reason, 'host_renamed');
  assert.equal(state.renamedFrom, 'identity_file_fingerprint_changed');
  assert.equal(state.identity.instanceId, 'ctm-old-host-4761');
});

test('rename: file id ≠ row id keeps the clone verdict regardless of machine id', (t) => {
  const dir = tmpDir(t);
  const { row } = seedBoot(dir);
  const state = bootRenamed(dir, { ...row, instance_id: 'ctm-some-other-id' });
  assert.equal(state.cloneDetected, true);
});

test('rename: a same-host boot backfills machineId + locator into an older file (so the NEXT rename is seen)', (t) => {
  const dir = tmpDir(t);
  const live = hostIdentity.computeHostFingerprint({ hostname: 'old-host', port: RENAME_PORT, dbPath: dir });
  hostIdentity.writeIdentityFile(dir, { instanceId: 'ctm-old-host-4761', createdAt: '2026-01-02T00:00:00.000Z', hostFingerprint: live, source: 'generated' });
  const raw = JSON.parse(fs.readFileSync(hostIdentity.identityFilePath(dir), 'utf8'));
  assert.equal('machineId' in raw, false, 'a caller that passes no rename facts writes the old four-key file');
  const state = hostIdentity.ensureHostIdentity({
    dataDir: dir, dbIdentityRow: null, liveHostFingerprint: live, hostname: 'old-host', port: RENAME_PORT,
    liveMachineId: MACHINE_A, liveHostLocator: hostIdentity.computeHostLocator({ port: RENAME_PORT, dbPath: dir }),
  });
  assert.equal(state.reason, 'file');
  const file = hostIdentity.readIdentityFile(dir);
  assert.equal(file.machineId, MACHINE_A);
  assert.equal(file.hostLocator, hostIdentity.computeHostLocator({ port: RENAME_PORT, dbPath: dir }));
  // …and the next boot under a new hostname is then a rename.
  assert.equal(bootRenamed(dir, null).reason, 'host_renamed');
});
