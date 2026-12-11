'use strict';

// F10 -- `land doctor`'s integrator-machine check. A MIRROR that forwards over the pool must name a
// pool MEMBER; when the integrator re-minted its instance id during its own switch, the mirror's cached
// id matches nothing and every forward fails PERMANENTLY. `integratorMachineState(cwd, config)` is the
// check; it reads this box's own roster, so the test writes a temp pool state and a temp git repo.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env.js');
const { integratorMachineState } = require('../lib/landing/sync-cli');

const INTEGRATOR = 'bx-000aaa';
const LIVE = 'ctm-hosta-3456';
const DEAD = 'ctm-hosta-3456-abc123';

function tmpDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function repo(t, keys) {
  const dir = tmpDir(t, 'ldoctor-repo-');
  execFileSync('git', ['init', '-q'], { cwd: dir, env: sanitizedGitEnv() });
  for (const [key, value] of Object.entries(keys)) execFileSync('git', ['-C', dir, 'config', '--local', key, value], { cwd: dir, env: sanitizedGitEnv() });
  return dir;
}

// Point the pool reader at a temp data dir for the duration of one test.
function withPool(t, members, body) {
  const dataDir = tmpDir(t, 'ldoctor-pool-');
  fs.writeFileSync(path.join(dataDir, 'machine-pool.json'), JSON.stringify({ token: 'ctmpool1_abcdefghijkl.secret', members }));
  const saved = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDir;
  t.after(() => {
    if (saved === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = saved;
  });
  return body();
}

const MIRROR_CONFIG = Object.freeze({ integrator: INTEGRATOR });

test('F10: a mirror naming a DEAD pool member FAILS with the remedy', async (t) => {
  await withPool(t, [LIVE], async () => {
    const cwd = repo(t, { 'landing.boxId': 'bx-mirror1', 'landing.transport': 'pool', 'landing.integratorMachine': DEAD });
    const state = await integratorMachineState(cwd, MIRROR_CONFIG);
    assert.equal(state.ok, false);
    assert.equal(state.detail, `landing.integratorMachine '${DEAD}' is not a member of this pool; re-run the switch with --integrator-machine <successor id>`);
  });
});

test('F10: a mirror naming a LIVE pool member is ok', async (t) => {
  await withPool(t, [LIVE], async () => {
    const cwd = repo(t, { 'landing.boxId': 'bx-mirror1', 'landing.transport': 'pool', 'landing.integratorMachine': LIVE });
    const state = await integratorMachineState(cwd, MIRROR_CONFIG);
    assert.deepEqual(state, { ok: true, detail: LIVE });
  });
});

test('F10: a mirror missing landing.integratorMachine FAILS with its own message', async (t) => {
  await withPool(t, [LIVE], async () => {
    const cwd = repo(t, { 'landing.boxId': 'bx-mirror1', 'landing.transport': 'pool' });
    const state = await integratorMachineState(cwd, MIRROR_CONFIG);
    assert.equal(state.ok, false);
    assert.match(state.detail, /landing\.integratorMachine is not set/);
  });
});

test('F10: the integrator itself is ok (not a pool mirror)', async (t) => {
  await withPool(t, [LIVE], async () => {
    const cwd = repo(t, { 'landing.boxId': INTEGRATOR, 'landing.transport': 'pool', 'landing.integratorMachine': DEAD });
    const state = await integratorMachineState(cwd, MIRROR_CONFIG);
    assert.deepEqual(state, { ok: true, detail: 'not a pool mirror' });
  });
});

test('F10: a mirror with a non-pool transport is ok (not a pool mirror)', async (t) => {
  await withPool(t, [LIVE], async () => {
    const cwd = repo(t, { 'landing.boxId': 'bx-mirror1', 'landing.transport': 'ssh', 'landing.integratorMachine': DEAD });
    const state = await integratorMachineState(cwd, MIRROR_CONFIG);
    assert.deepEqual(state, { ok: true, detail: 'not a pool mirror' });
  });
});
