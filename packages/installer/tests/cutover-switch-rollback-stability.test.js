'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// A rollback is only "rolled back" when the legacy job STAYS up --
// 200 on every probe through a stability window AND an unchanged run count. Otherwise it exits 1, names
// the port and prints the legacy job's log tail. Everything runs against a temp HOME with injected
// seams: no real service, no systemctl/launchctl, no real port.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { LEGACY } = require('../lib/brand');
const SW = require('../lib/cutover/switch');
const { projectDirs } = require('../../../tools/lib-repo-layout.js');
const CTM_DIR = projectDirs().ctm;

function tmpHome(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-stab-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function world(t) {
  const home = tmpHome(t);
  const checkout = path.join(home, 'new-co');
  fs.mkdirSync(path.join(checkout, CTM_DIR), { recursive: true });
  fs.writeFileSync(path.join(checkout, CTM_DIR, 'server.js'), '// server\n');
  const legacySource = path.join(home, 'legacy-co');
  fs.mkdirSync(legacySource, { recursive: true });
  return { home, checkout, legacySource };
}

const QUIESCED_GO = Object.freeze({
  ok: true, stale: false, switchReady: true, liveEvidence: false, receipt: { go: true, sourceChangedTotal: 0 },
});

function fakes(overrides = {}) {
  return {
    fs,
    platform: 'linux',
    env: {},
    run: () => ({ status: 0, stdout: '' }),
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
}

// Apply once so the journal carries the `start` step's undo (its port), the thing the rollback reads.
async function applied(t) {
  const w = world(t);
  fs.writeFileSync(path.join(w.legacySource, '.env'), 'MEMDA_API_TOKEN=x\n');
  const result = await SW.runSwitch({ ...fakes(), home: w.home, checkout: w.checkout, legacySource: w.legacySource, port: 4321, receipt: '/tmp/irrelevant' });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  return w;
}

test('200 once then 0 -- the rollback exits 1, names the port and prints the log tail', async (t) => {
  const w = await applied(t);
  let probes = 0;
  const logs = [];
  const deps = fakes({
    httpGet: async () => { probes += 1; return probes === 1 ? 200 : 0; },
    stabilityWindowMs: 0,
    exec: (file) => (file === 'journalctl' ? { status: 0, stdout: 'boom-a\nboom-b\n' } : { status: 0, stdout: '' }),
    log: (line) => logs.push(line),
  });
  const back = await SW.runSwitch({ ...deps, verb: 'rollback', home: w.home, checkout: w.checkout, legacySource: w.legacySource, port: 9999 });
  assert.equal(back.exitCode, 1, JSON.stringify(back.refusals));
  assert.ok(back.refusals.some((line) => line.includes('port 4321')), JSON.stringify(back.refusals));
  assert.deepEqual(back.legacyLogTail, ['boom-a', 'boom-b'], 'the legacy job log tail is on the result');
  assert.ok(logs.includes('boom-a') && logs.includes('boom-b'), 'and printed');
});

test('200 throughout with an unchanged run count -- exit 0, no tail', async (t) => {
  const w = await applied(t);
  const logs = [];
  const deps = fakes({ stabilityWindowMs: 0, serviceExec: { runCount: () => 5 }, log: (line) => logs.push(line) });
  const back = await SW.runSwitch({ ...deps, verb: 'rollback', home: w.home, checkout: w.checkout, legacySource: w.legacySource, port: 4321 });
  assert.equal(back.exitCode, 0, JSON.stringify(back.refusals));
  assert.deepEqual(back.legacyRuns, { before: 5, after: 5, measured: true });
  assert.ok(back.notes.includes('rolled back'), JSON.stringify(back.notes));
  assert.equal(back.legacyLogTail, undefined, 'no tail on success');
});

test('200 throughout but the run count increases -- exit 1, no success wording', async (t) => {
  const w = await applied(t);
  let calls = 0;
  const logs = [];
  const deps = fakes({
    stabilityWindowMs: 0,
    serviceExec: { runCount: () => { calls += 1; return calls === 1 ? 5 : 6; } },
    log: (line) => logs.push(line),
  });
  const back = await SW.runSwitch({ ...deps, verb: 'rollback', home: w.home, checkout: w.checkout, legacySource: w.legacySource, port: 4321 });
  assert.equal(back.exitCode, 1, JSON.stringify(back.refusals));
  assert.deepEqual(back.legacyRuns, { before: 5, after: 6, measured: true });
  assert.ok(back.refusals.some((line) => line.includes('restarted 5 -> 6')), JSON.stringify(back.refusals));
  assert.ok(!back.refusals.some((line) => line.includes('rolled back')), 'no success wording on the failure path');
  assert.ok(!back.notes.some((line) => line.includes('rolled back')), JSON.stringify(back.notes));
});

test('tailUnitLog returns [] on a missing/unreadable log and never throws', () => {
  const throwing = () => { throw new Error('no manager'); };
  const noFile = { readFileSync: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } };
  assert.deepEqual(SW.tailUnitLog({ exec: throwing, fs: noFile, home: '/nonexistent', brand: { legacy: LEGACY }, platform: 'darwin' }, 'com.x.server', 40), []);
  assert.deepEqual(SW.tailUnitLog({ exec: throwing, fs: noFile, home: '/nonexistent', brand: { legacy: LEGACY }, platform: 'linux' }, 'ctm.service', 40), []);
  assert.deepEqual(SW.tailUnitLog({ exec: () => ({ status: 1, stdout: '' }), fs: noFile, home: '/nonexistent', brand: { legacy: LEGACY }, platform: 'linux' }, 'ctm.service', 40), []);
});

test('a dry run starts nothing, so the window is a no-op', async (t) => {
  const w = await applied(t);
  const deps = fakes({ serviceExec: { runCount: () => { throw new Error('must not be called in a dry run'); } } });
  const back = await SW.runSwitch({ ...deps, verb: 'rollback', dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource, port: 4321 });
  assert.equal(back.exitCode, 0, JSON.stringify(back.refusals));
});

test('the stability window probes once per intervalMs (default 1/s over 20 s)', async (t) => {
  const w = await applied(t);
  let probes = 0;
  const deps = fakes({
    httpGet: async () => { probes += 1; return 200; },
    stabilityWindowMs: 20_000,
    serviceExec: { runCount: () => 1 },
  });
  const back = await SW.runSwitch({ ...deps, verb: 'rollback', home: w.home, checkout: w.checkout, legacySource: w.legacySource, port: 4321 });
  assert.equal(back.exitCode, 0, JSON.stringify(back.refusals));
  // 1 for the first 200 (legacyAnswers) + 20 window probes at 1/s over 20 s.
  assert.equal(probes, 21, `probes=${probes}`);
});

// The default stability window. A legacy CTM that answers one 200 and then crash-loops is not up;
// a 20 s window is only two 10 s restart-throttle intervals. The default must be at
// least 60 s, and `legacyStaysUp` must actually spend it (proven with a fake `sleep`, never a real wait).
test('the default stability window is at least 60 s, and legacyStaysUp spends it', async () => {
  assert.ok(SW.DEFAULT_STABILITY_WINDOW_MS >= 60_000, `default window ${SW.DEFAULT_STABILITY_WINDOW_MS} < 60000`);
  let slept = 0;
  const ctx = {
    dryRun: false, platform: 'linux', brand: { legacy: LEGACY }, verifyTimeoutMs: 0, note: () => {},
    httpGet: async () => 200,
    sleep: async (ms) => { slept += ms; },
    serviceExec: { runCount: () => 5 },
  };
  const out = await SW.legacyStaysUp(ctx, 4321);
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.ok(slept >= 60_000, `the default window only slept ${slept} ms`);
  assert.deepEqual(out.runs, { before: 5, after: 5, measured: true });
});

// A restart-count INCREASE across the window fails the check (the job crash-looped).
test('a restart-count increase during the window fails the check', async () => {
  let calls = 0;
  const ctx = {
    dryRun: false, platform: 'linux', brand: { legacy: LEGACY }, verifyTimeoutMs: 0, note: () => {},
    httpGet: async () => 200, sleep: async () => {},
    serviceExec: { runCount: () => { calls += 1; return calls === 1 ? 5 : 6; } },
  };
  const out = await SW.legacyStaysUp(ctx, 4321, { windowMs: 2_000, intervalMs: 1_000 });
  assert.equal(out.ok, false, JSON.stringify(out));
  assert.deepEqual(out.runs, { before: 5, after: 6, measured: true });
});

// A /livez failure LATER in the window fails the check, even after the first 200.
test('a /livez failure later in the window fails the check', async () => {
  let probes = 0;
  const ctx = {
    dryRun: false, platform: 'linux', brand: { legacy: LEGACY }, verifyTimeoutMs: 0, note: () => {},
    httpGet: async () => { probes += 1; return probes <= 3 ? 200 : 0; },
    sleep: async () => {},
    serviceExec: { runCount: () => 5 },
  };
  const out = await SW.legacyStaysUp(ctx, 4321, { windowMs: 3_000, intervalMs: 1_000 });
  assert.equal(out.ok, false, JSON.stringify(out));
  assert.equal(out.code, 0, 'the failing probe code is reported');
});

// An unreadable restart count is reported as UNMEASURED, never as an unchanged pass.
test('an unreadable restart count is reported unmeasured, not silently passed', async () => {
  const ctx = {
    dryRun: false, platform: 'linux', brand: { legacy: LEGACY }, verifyTimeoutMs: 0, note: () => {},
    httpGet: async () => 200, sleep: async () => {},
  };
  const out = await SW.legacyStaysUp(ctx, 4321, { windowMs: 2_000, intervalMs: 1_000 });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.deepEqual(out.runs, { before: null, after: null, measured: false });
});
