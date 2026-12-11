'use strict';

// bin/repair-cutover-identity.js against a fixture shaped
// like the real github-accounts.json, in a temp dir only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run } = require('../bin/repair-cutover-identity');

const OLD = 'ctm-old-3456';
const NEW = 'ctm-new-3456';
const PROFILE = '11111111-1111-4111-8111-111111111111';

function sink() {
  let text = '';
  return { write: (chunk) => { text += chunk; }, get text() { return text; } };
}

function fixture(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repair-cutover-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const accounts = {
    version: 1,
    revision: 7,
    ownerMachineId: OLD,
    nativeGh: null,
    nativeProfiles: {
      [PROFILE]: { configDir: path.join(os.tmpdir(), 'legacy-home', '.memda', 'data', 'github', 'profiles', PROFILE), source: 'managed' },
      native_profile: { configDir: '/somewhere/users/own/gh', source: 'native' },
    },
    accounts: [],
    bindings: { machine: null, projects: {} },
    ...overrides,
  };
  fs.writeFileSync(path.join(dir, 'github-accounts.json'), `${JSON.stringify(accounts, null, 2)}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'instance-id.json'), JSON.stringify({ instanceId: NEW, createdAt: 'x', hostFingerprint: 'f' }));
  return { dir, file: path.join(dir, 'github-accounts.json') };
}

const call = (args, now) => {
  const out = sink();
  const err = sink();
  const code = run(args, { stdout: out, stderr: err, now });
  return { code, out: out.text, err: err.text };
};

test('dry run lists both fixes, changes nothing, exits 2', (t) => {
  const { dir, file } = fixture(t);
  const before = fs.readFileSync(file, 'utf8');
  const r = call(['--data-dir', dir]);
  assert.equal(r.code, 2);
  assert.match(r.out, /would fix ownerMachineId/);
  assert.match(r.out, /would fix managedConfigDir/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['github-accounts.json', 'instance-id.json']);
  assert.equal(r.out.includes(OLD) || r.out.includes(NEW), false, 'no instance id value in output');
});

test('--apply backs up, writes atomically at 0600, second run exits 0', (t) => {
  const { dir, file } = fixture(t);
  const before = fs.readFileSync(file, 'utf8');
  const r = call(['--data-dir', dir, '--apply'], new Date('2026-12-04T10:00:00Z'));
  assert.equal(r.code, 0);
  const backup = path.join(dir, 'github-accounts.json.bak-20261204T100000Z');
  assert.equal(fs.readFileSync(backup, 'utf8'), before);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.ownerMachineId, NEW);
  assert.equal(after.revision, 8);
  assert.equal(after.nativeProfiles[PROFILE].configDir, path.join(dir, 'github', 'profiles', PROFILE));
  assert.equal(after.nativeProfiles.native_profile.configDir, '/somewhere/users/own/gh');
  assert.equal(fs.readdirSync(dir).some((name) => name.endsWith('.tmp')), false);
  const again = call(['--data-dir', dir, '--apply']);
  assert.equal(again.code, 0);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).revision, 8);
  assert.equal(fs.readdirSync(dir).filter((name) => name.includes('.bak-')).length, 1);
  assert.equal(call(['--data-dir', dir]).code, 0);
});

test('--target-id overrides the identity file', (t) => {
  const { dir, file } = fixture(t);
  assert.equal(call(['--data-dir', dir, '--apply', '--target-id', 'ctm-chosen-1']).code, 0);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).ownerMachineId, 'ctm-chosen-1');
});

test('refuses (exit 1, no write) on an unrecognised shape', (t) => {
  for (const overrides of [{ accounts: 'nope' }, { nativeProfiles: { bad: { source: 'managed' } } }, { ownerMachineId: '' }]) {
    const { dir, file } = fixture(t, overrides);
    const before = fs.readFileSync(file, 'utf8');
    const r = call(['--data-dir', dir, '--apply']);
    assert.equal(r.code, 1);
    assert.match(r.err, /refused/);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.equal(fs.readdirSync(dir).length, 2);
  }
  const { dir } = fixture(t);
  fs.writeFileSync(path.join(dir, 'github-accounts.json'), '{not json');
  assert.equal(call(['--data-dir', dir, '--apply']).code, 1);
  assert.equal(call(['--bogus']).code, 1);
});

test('never writes any other store; --census is read-only and names/booleans only', (t) => {
  const { dir } = fixture(t);
  fs.writeFileSync(path.join(dir, 'golive-state.json'), JSON.stringify({ steps: { identity_lock: { pinned_instance_id: OLD } } }));
  fs.writeFileSync(path.join(dir, 'machine-pool.json'), JSON.stringify({ roster: { revision: 1, by: OLD } }));
  fs.writeFileSync(path.join(dir, 'brain.db'), 'not-a-db');
  const snapshot = () => Object.fromEntries(fs.readdirSync(dir).map((n) => [n, fs.readFileSync(path.join(dir, n), 'utf8')]));
  const before = snapshot();
  const c = call(['--data-dir', dir, '--census', '--json']);
  assert.equal(c.code, 2);
  assert.deepEqual(snapshot(), before);
  const report = JSON.parse(c.out);
  const byName = Object.fromEntries(report.census.stores.map((s) => [s.store, s]));
  assert.equal(byName['github-accounts.json'].ownerStale, true);
  assert.equal(byName['golive-state.json'].stale, true);
  assert.equal(byName['machine-pool.json'].stale, true);
  assert.equal(byName['instance-id.json'].stale, false);
  assert.equal(c.out.includes(OLD) || c.out.includes(NEW), false);
  call(['--data-dir', dir, '--apply']);
  const after = snapshot();
  for (const name of ['golive-state.json', 'machine-pool.json', 'brain.db', 'instance-id.json']) assert.equal(after[name], before[name]);
});
