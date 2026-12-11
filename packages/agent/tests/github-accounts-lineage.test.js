'use strict';

// A GitHub accounts store stamped
// with a PRIOR id of this same machine (recorded append-only in the identity file) is accepted and
// re-stamped to the live id; any other foreign id keeps account_machine_mismatch.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createGithubAccountStore } = require('../github/accounts');
const { readLocalIdentity } = require('../github/runtime');
const hostIdentity = require('@memda/shared/host-identity');

function fixture(ownerMachineId) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-lineage-'));
  const stateDir = path.join(root, 'data');
  fs.mkdirSync(stateDir, { recursive: true });
  const paths = {
    root,
    stateDir,
    profileDir: path.join(stateDir, 'github', 'profiles'),
    accountFile: path.join(stateDir, 'github-accounts.json'),
  };
  fs.writeFileSync(paths.accountFile, JSON.stringify({
    version: 1, revision: 4, ownerMachineId, nativeGh: null, nativeProfiles: {}, accounts: [],
    bindings: { machine: null, projects: {} },
  }, null, 2) + '\n', { mode: 0o600 });
  return { root, paths };
}

test('a prior id is accepted, re-stamped once (revision+1), and a second read is a no-op', async (t) => {
  const { root, paths } = fixture('ctm-old-3456');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createGithubAccountStore({ paths, machineId: 'ctm-new-3456', priorMachineIds: ['ctm-old-3456'] });
  const first = await store.getSnapshot();
  assert.equal(first.ownerMachineId, 'ctm-new-3456');
  assert.equal(first.revision, 5);
  const onDisk = JSON.parse(fs.readFileSync(paths.accountFile, 'utf8'));
  assert.equal(onDisk.ownerMachineId, 'ctm-new-3456');
  assert.equal(onDisk.revision, 5);
  assert.equal(fs.statSync(paths.accountFile).mode & 0o777, 0o600);
  const bytes = fs.readFileSync(paths.accountFile, 'utf8');
  const second = await store.getSnapshot();
  assert.equal(second.revision, 5);
  assert.equal(fs.readFileSync(paths.accountFile, 'utf8'), bytes);
});

test('an id NOT in the priors still throws account_machine_mismatch and writes nothing', async (t) => {
  const { root, paths } = fixture('someone-else');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const before = fs.readFileSync(paths.accountFile, 'utf8');
  const store = createGithubAccountStore({ paths, machineId: 'ctm-new-3456', priorMachineIds: ['ctm-old-3456'] });
  await assert.rejects(() => store.getSnapshot(), (error) => error.code === 'account_machine_mismatch');
  assert.equal(fs.readFileSync(paths.accountFile, 'utf8'), before);
  const noPriors = createGithubAccountStore({ paths, machineId: 'ctm-new-3456' });
  await assert.rejects(() => noPriors.getSnapshot(), (error) => error.code === 'account_machine_mismatch');
});

test('an identity file without priorInstanceIds reads [] and round-trips unchanged', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-lineage-id-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'instance-id.json'), JSON.stringify({ instanceId: 'ctm-a-3456', createdAt: 'x', hostFingerprint: 'f' }));
  assert.deepEqual(hostIdentity.readIdentityFile(dir).priorInstanceIds, []);
  const local = await readLocalIdentity({ CTM_GITHUB_IDENTITY_FILE: path.join(dir, 'instance-id.json') });
  assert.deepEqual(local, { instanceId: 'ctm-a-3456', priorInstanceIds: [] });
  hostIdentity.writeIdentityFile(dir, hostIdentity.readIdentityFile(dir));
  assert.equal('priorInstanceIds' in JSON.parse(fs.readFileSync(path.join(dir, 'instance-id.json'), 'utf8')), false);
});

test('priors persist append-only, newest last, de-duplicated, capped at 16; a mint appends the prior id', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-lineage-prior-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const many = Array.from({ length: 20 }, (_, i) => `id-${i}`).concat(['id-3']);
  hostIdentity.writeIdentityFile(dir, { instanceId: 'cur', createdAt: 'x', hostFingerprint: 'f', priorInstanceIds: many });
  const read = hostIdentity.readIdentityFile(dir).priorInstanceIds;
  assert.equal(read.length, 16);
  assert.equal(read[read.length - 1], 'id-3');
  assert.equal(new Set(read).size, 16);
  // a clone-detected re-mint appends the id it replaces
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-lineage-mint-'));
  t.after(() => fs.rmSync(d2, { recursive: true, force: true }));
  hostIdentity.writeIdentityFile(d2, { instanceId: 'ctm-old-1', createdAt: 'x', hostFingerprint: 'fp-old', machineId: 'machine-A', priorInstanceIds: ['ctm-older'] });
  const ensured = hostIdentity.ensureHostIdentity({
    dataDir: d2, liveHostFingerprint: 'fp-new', liveMachineId: 'machine-A', hostname: 'h', port: '1', fallbackInstanceId: 'ctm-new-1',
  });
  assert.equal(ensured.cloneDetected, true);
  assert.deepEqual(hostIdentity.readIdentityFile(d2).priorInstanceIds, ['ctm-older', 'ctm-old-1']);
  assert.equal(hostIdentity.readIdentityFile(d2).instanceId, 'ctm-new-1');
});

// SAFETY: a re-mint records the replaced id as a PRIOR only when it can prove the same physical
// machine. A copy on another host (stored machine id != live) or a file that cannot prove its host records
// none, so a cloned data dir never inherits the GitHub account store bound to the original id.
for (const [label, stored, live] of [
  ['a different physical machine', 'machine-A', 'machine-B'],
  ['an identity file with no machine id', '', 'machine-A'],
  ['a live host that cannot report a machine id', 'machine-A', ''],
]) {
  test(`a re-mint on ${label} does NOT record the replaced id as a prior`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-lineage-xhost-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    hostIdentity.writeIdentityFile(dir, { instanceId: 'ctm-old-1', createdAt: 'x', hostFingerprint: 'fp-old', ...(stored ? { machineId: stored } : {}) });
    const ensured = hostIdentity.ensureHostIdentity({
      dataDir: dir, liveHostFingerprint: 'fp-new', liveMachineId: live, hostname: 'h', port: '1', fallbackInstanceId: 'ctm-new-1',
    });
    assert.equal(ensured.cloneDetected, true);
    const priors = hostIdentity.readIdentityFile(dir).priorInstanceIds;
    assert.deepEqual(priors, []);
    // the consequence: an account store still stamped with the replaced id is NOT inherited
    const { root, paths } = fixture('ctm-old-1');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const before = fs.readFileSync(paths.accountFile, 'utf8');
    const store = createGithubAccountStore({ paths, machineId: 'ctm-new-1', priorMachineIds: priors });
    await assert.rejects(() => store.getSnapshot(), (error) => error.code === 'account_machine_mismatch');
    assert.equal(fs.readFileSync(paths.accountFile, 'utf8'), before);
  });
}
