'use strict';

// The switch carries the checkout-local `landing.boxId` from
// --legacy-source to --checkout when the target has none, refuses a conflicting value in preflight, and
// its rollback unsets ONLY a value it wrote. Two real temp git repos; the only git the switch runs is
// local config (no network, no identity needed).

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const SW = require('../lib/cutover/switch');
const { LANDING_BOX_ID_KEY } = require('../lib/cutover/env-step');
const { projectDirs } = require('../../../tools/lib-repo-layout.js');
const CTM_DIR = projectDirs().ctm;

function tmpHome(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-boxid-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(dir, args) {
  return execFileSync('git', ['--git-dir', path.join(dir, '.git'), ...args], { encoding: 'utf8' });
}

function gitGet(dir, key) {
  const res = spawnSync('git', ['-C', dir, 'config', '--local', '--get', key], { encoding: 'utf8' });
  return res.status === 0 ? res.stdout.trim() : null;
}

function gitKeys(dir) {
  const res = spawnSync('git', ['-C', dir, 'config', '--local', '--get-regexp', '^landing\\.'], { encoding: 'utf8' });
  return res.status === 0 ? res.stdout.trim().split('\n').filter(Boolean).sort() : [];
}

function world(t, { legacyBoxId = 'bx-test01' } = {}) {
  const home = tmpHome(t);
  const checkout = path.join(home, 'new-co');
  fs.mkdirSync(path.join(checkout, CTM_DIR), { recursive: true });
  fs.writeFileSync(path.join(checkout, CTM_DIR, 'server.js'), '// server\n');
  execFileSync('git', ['init', '-q'], { cwd: checkout });
  execFileSync('git', ['add', '-A'], { cwd: checkout });
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'x'], { cwd: checkout });
  const legacySource = path.join(home, 'legacy-co');
  fs.mkdirSync(legacySource, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: legacySource });
  if (legacyBoxId) execFileSync('git', ['-C', legacySource, 'config', '--local', LANDING_BOX_ID_KEY, legacyBoxId]);
  return { home, checkout, legacySource };
}

const QUIESCED_GO = Object.freeze({
  ok: true, stale: false, switchReady: true, liveEvidence: false, receipt: { go: true, sourceChangedTotal: 0 },
});

// The switch's git seam: real `git`, so `readGitBoxId`/`gitconfigStep` see the actual repo state.
function fakes(overrides = {}) {
  const deps = {
    fs,
    platform: 'linux',
    env: {},
    run: (cmd, args) => {
      const res = spawnSync(cmd, args, { encoding: 'utf8' });
      return { status: res.status === null ? 127 : res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
    },
    exec: () => ({ status: 0, stdout: '', stderr: '' }),
    httpGet: async () => 200,
    isPortFree: async () => true,
    listProcesses: () => [],
    sleep: async () => {},
    now: () => 'T0',
    log: () => {},
    nodeBin: '/opt/node/bin/node',
    migrate: async () => ({ ok: true, exitCode: 0, refusals: [] }),
    realHome: true,
    receiptCheck: () => QUIESCED_GO,
    ...overrides,
  };
  return deps;
}

test('an apply carries landing.boxId from --legacy-source to --checkout', async (t) => {
  const w = world(t);
  fs.writeFileSync(path.join(w.legacySource, '.env'), 'MEMDA_API_TOKEN=x\n');
  assert.equal(gitGet(w.checkout, LANDING_BOX_ID_KEY), null, 'the target starts with none');
  const result = await SW.runSwitch({ ...fakes(), home: w.home, checkout: w.checkout, legacySource: w.legacySource, port: 4321, receipt: '/tmp/irrelevant' });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(gitGet(w.checkout, LANDING_BOX_ID_KEY), 'bx-test01');
  assert.deepEqual(result.gitconfig, [{ key: LANDING_BOX_ID_KEY, value: 'bx-test01', cwd: w.checkout }]);
});

test('a conflicting target value is refused in preflight, in a dry run too', async (t) => {
  const w = world(t);
  execFileSync('git', ['-C', w.checkout, 'config', '--local', LANDING_BOX_ID_KEY, 'bx-other']);
  const result = await SW.runSwitch({ ...fakes(), dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  assert.ok(
    result.refusals.some((line) => line.includes(`has landing.boxId bx-other but --legacy-source has bx-test01`)),
    JSON.stringify(result.refusals),
  );
  assert.equal(gitGet(w.checkout, LANDING_BOX_ID_KEY), 'bx-other', 'the target is untouched');
});

test('a dry run reports the carry as planned and writes nothing', async (t) => {
  const w = world(t);
  fs.writeFileSync(path.join(w.legacySource, '.env'), 'MEMDA_API_TOKEN=x\n');
  const result = await SW.runSwitch({ ...fakes(), dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  const step = result.steps.find((entry) => entry.name === 'gitconfig');
  assert.ok(step && String(step.postcondition).includes('would carry landing.boxId bx-test01'), JSON.stringify(result.steps));
  assert.equal(gitGet(w.checkout, LANDING_BOX_ID_KEY), null, 'a dry run writes nothing');
});

test('an equal target value is a no-op (no rewrite)', async (t) => {
  const w = world(t);
  fs.writeFileSync(path.join(w.legacySource, '.env'), 'MEMDA_API_TOKEN=x\n');
  execFileSync('git', ['-C', w.checkout, 'config', '--local', LANDING_BOX_ID_KEY, 'bx-test01']);
  const result = await SW.runSwitch({ ...fakes(), home: w.home, checkout: w.checkout, legacySource: w.legacySource, port: 4321, receipt: '/tmp/irrelevant' });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.gitconfig, null, 'nothing was carried because the value already matched');
});

test('rollback unsets only the value the step wrote, and touches no other landing.* key', async (t) => {
  const w = world(t);
  fs.writeFileSync(path.join(w.legacySource, '.env'), 'MEMDA_API_TOKEN=x\n');
  execFileSync('git', ['-C', w.checkout, 'config', '--local', 'landing.otherKey', 'keep-me']);
  const legacyConfigBefore = fs.readFileSync(path.join(w.legacySource, '.git', 'config'), 'utf8');
  assert.equal((await SW.runSwitch({ ...fakes(), home: w.home, checkout: w.checkout, legacySource: w.legacySource, port: 4321, receipt: '/tmp/irrelevant' })).exitCode, 0);
  assert.equal(gitGet(w.checkout, LANDING_BOX_ID_KEY), 'bx-test01');
  const back = await SW.runSwitch({ ...fakes({ stabilityWindowMs: 0 }), verb: 'rollback', home: w.home, checkout: w.checkout, legacySource: w.legacySource, port: 4321 });
  assert.equal(back.exitCode, 0, JSON.stringify(back.refusals));
  assert.equal(gitGet(w.checkout, LANDING_BOX_ID_KEY), null, 'the value the switch wrote is unset');
  assert.equal(gitGet(w.checkout, 'landing.otherKey'), 'keep-me', 'another landing.* key is untouched');
  assert.deepEqual(gitKeys(w.checkout), ['landing.otherkey keep-me'], 'only the other landing.* key remains');
  assert.equal(fs.readFileSync(path.join(w.legacySource, '.git', 'config'), 'utf8'), legacyConfigBefore, 'the legacy checkout config is untouched');
});

test('rollback leaves a value the switch did NOT write (it changed since)', async (t) => {
  const w = world(t);
  fs.writeFileSync(path.join(w.legacySource, '.env'), 'MEMDA_API_TOKEN=x\n');
  assert.equal((await SW.runSwitch({ ...fakes(), home: w.home, checkout: w.checkout, legacySource: w.legacySource, port: 4321, receipt: '/tmp/irrelevant' })).exitCode, 0);
  // The operator re-identified the box between the switch and the rollback.
  execFileSync('git', ['-C', w.checkout, 'config', '--local', LANDING_BOX_ID_KEY, 'bx-reidentified']);
  const back = await SW.runSwitch({ ...fakes({ stabilityWindowMs: 0 }), verb: 'rollback', home: w.home, checkout: w.checkout, legacySource: w.legacySource, port: 4321 });
  assert.equal(back.exitCode, 0, JSON.stringify(back.refusals));
  assert.equal(gitGet(w.checkout, LANDING_BOX_ID_KEY), 'bx-reidentified', 'a value this run did not write is left');
});
