'use strict';

// The FIRST-RUN repo-trust seed.
//
// The module is fully injectable, so every case here runs with plain functions and NO database:
// `getSetting` is a Map-backed reader over the settings it is given, `setSetting` records writes in
// order, `env` is a plain object and `proposedSeed` is a constant. The four conditions are flipped
// ONE AT A TIME from an all-true baseline; only the all-true state writes, and it writes the LIST
// before the FLAG.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { seedOnFirstRun, ENV_FLAG, ENFORCE_KEY, LIST_KEY, ANSWERED_KEY, LAST_BOOT_KEY } = require('../lib/repo-trust-first-run');
const { projectDirs } = require('../../../tools/lib-repo-layout');

// A baseline where all four conditions hold: the marker is `1` and none of the three settings
// exists. `settings` is the raw store; `getSetting` reads it, `setSetting` writes it and records the
// (key, value) order. `'env' in overrides` distinguishes "use the baseline env" from an explicit
// `env: undefined` (which the module treats as no env at all).
function world(overrides = {}) {
  const settings = overrides.settings ? { ...overrides.settings } : {};
  const writes = [];
  const lines = [];
  const deps = {
    getSetting: (key, defaultValue) => (Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : defaultValue),
    setSetting: (key, value) => { writes.push([key, value]); settings[key] = value; },
    env: 'env' in overrides ? overrides.env : { [ENV_FLAG]: '1' },
    proposedSeed: overrides.proposedSeed || (() => ['/srv/checkouts/ctm']),
    log: (line) => lines.push(line),
  };
  return { deps, settings, writes, lines };
}

test('all four conditions hold — the LIST is written, then the FLAG, and one log line', () => {
  const w = world();
  const result = seedOnFirstRun(w.deps);
  assert.deepEqual(result, { seeded: true, reason: 'seeded' });
  assert.deepEqual(w.writes, [[LIST_KEY, ['/srv/checkouts/ctm']], [ENFORCE_KEY, true]], 'the list is written before the flag');
  assert.deepEqual(Object.keys(w.settings), [LIST_KEY, ENFORCE_KEY]);
  assert.equal(w.lines.length, 1, 'exactly one log line');
  assert.match(w.lines[0], /^\[repo-trust\] first run: enforcement ON, trusted: \[/);
  assert.ok(w.lines[0].includes('/srv/checkouts/ctm'), w.lines[0]);
});

test('an empty proposedSeed() still writes [] and the flag', () => {
  const w = world({ proposedSeed: () => [] });
  const result = seedOnFirstRun(w.deps);
  assert.deepEqual(result, { seeded: true, reason: 'seeded' });
  assert.deepEqual(w.writes, [[LIST_KEY, []], [ENFORCE_KEY, true]]);
  assert.ok(w.lines[0].includes('trusted: []'), w.lines[0]);
});

test('a non-array proposedSeed() is stored as [] (never a non-list enforcement state)', () => {
  const w = world({ proposedSeed: () => undefined });
  assert.equal(seedOnFirstRun(w.deps).seeded, true);
  assert.deepEqual(w.writes, [[LIST_KEY, []], [ENFORCE_KEY, true]]);
});

// --- the four conditions, flipped one at a time: each is a silent no-op that writes nothing -------

test('condition 1: a process env without the marker is a no-op that writes nothing', () => {
  for (const env of [{}, { [ENV_FLAG]: '0' }, { [ENV_FLAG]: '' }, undefined]) {
    const w = world({ env });
    const result = seedOnFirstRun(w.deps);
    assert.equal(result.seeded, false, JSON.stringify(env));
    assert.equal(result.reason, 'flag-not-set', JSON.stringify(env));
    assert.deepEqual(w.writes, [], 'nothing is written');
    assert.deepEqual(w.lines, [], 'a no-op logs nothing');
  }
});

test('condition 2: an existing repo_trust_enforce is a no-op that writes nothing', () => {
  for (const value of [false, true]) {
    const w = world({ settings: { [ENFORCE_KEY]: value } });
    const result = seedOnFirstRun(w.deps);
    assert.equal(result.seeded, false);
    assert.equal(result.reason, 'enforce-present');
    assert.deepEqual(w.writes, []);
    assert.deepEqual(w.lines, []);
  }
});

test('condition 3: an existing trusted_repo_roots is a no-op that writes nothing', () => {
  for (const value of [[], ['/srv/checkouts/other']]) {
    const w = world({ settings: { [LIST_KEY]: value } });
    const result = seedOnFirstRun(w.deps);
    assert.equal(result.seeded, false);
    assert.equal(result.reason, 'list-present');
    assert.deepEqual(w.writes, []);
    assert.deepEqual(w.lines, []);
  }
});

test('condition 4: an existing ui_repo_trust_card_answered is a no-op that writes nothing', () => {
  const w = world({ settings: { [ANSWERED_KEY]: true } });
  const result = seedOnFirstRun(w.deps);
  assert.equal(result.seeded, false);
  assert.equal(result.reason, 'answered-present');
  assert.deepEqual(w.writes, []);
  assert.deepEqual(w.lines, []);
});

test('a home that booted before (a MIGRATED or cut-over home) is never a fresh install, even with the marker', () => {
  // The migrator copies the settings table, so `ctm_last_boot_at` travels with the home. An installer
  // that wrote a fresh .env (marker 1) over that home must not turn repo trust on.
  const w = world({ settings: { [LAST_BOOT_KEY]: '2026-11-14T08:00:00.000Z' } });
  const result = seedOnFirstRun(w.deps);
  assert.equal(result.seeded, false);
  assert.equal(result.reason, 'booted-before');
  assert.deepEqual(w.writes, []);
  assert.deepEqual(w.lines, []);
});

test('a null value counts as ABSENT (a launcher may pass null), undefined too', () => {
  const w = world({ settings: { [ENFORCE_KEY]: null, [LIST_KEY]: null, [ANSWERED_KEY]: null } });
  assert.equal(seedOnFirstRun(w.deps).seeded, true);
});

// --- failure handling -----------------------------------------------------------------------------

test('a setSetting that throws does NOT throw, is reported, and leaves the flag unwritten', () => {
  const settings = {};
  const writes = [];
  const errors = [];
  const originalError = console.error;
  console.error = (line) => errors.push(String(line));
  try {
    const result = seedOnFirstRun({
      getSetting: (key, defaultValue) => (Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : defaultValue),
      setSetting: (key, value) => { writes.push([key, value]); throw new Error('disk full'); },
      env: { [ENV_FLAG]: '1' },
      proposedSeed: () => ['/srv/checkouts/ctm'],
      log: () => {},
    });
    assert.deepEqual(result, { seeded: false, reason: 'write-failed' });
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(writes, [[LIST_KEY, ['/srv/checkouts/ctm']]], 'the write was attempted');
  assert.equal(ENFORCE_KEY in settings, false, 'the flag is NEVER written when a write fails');
  assert.ok(errors.some((line) => line.includes('could not write')), `expected a report, saw ${JSON.stringify(errors)}`);
});

test('the FLAG is the LAST write — a failure on the flag leaves enforcement OFF', () => {
  const settings = {};
  const originalError = console.error;
  console.error = () => {};
  try {
    const result = seedOnFirstRun({
      getSetting: (key, defaultValue) => (Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : defaultValue),
      setSetting: (key, value) => { if (key === ENFORCE_KEY) throw new Error('busy'); settings[key] = value; },
      env: { [ENV_FLAG]: '1' },
      proposedSeed: () => ['/srv/checkouts/ctm'],
      log: () => {},
    });
    assert.deepEqual(result, { seeded: false, reason: 'write-failed' });
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(settings[LIST_KEY], ['/srv/checkouts/ctm']);
  assert.equal(ENFORCE_KEY in settings, false, 'the flag is what turns enforcement on; it was not written');
});

test('a throwing getSetting is a no-op that writes nothing (never throws into boot)', () => {
  const writes = [];
  const result = seedOnFirstRun({
    getSetting: () => { throw new Error('db down'); },
    setSetting: (key, value) => { writes.push([key, value]); },
    env: { [ENV_FLAG]: '1' },
    proposedSeed: () => [],
    log: () => {},
  });
  assert.deepEqual(result, { seeded: false, reason: 'read-failed' });
  assert.deepEqual(writes, []);
});

test('missing injectable dependencies are a no-op, never a throw', () => {
  for (const deps of [{}, { getSetting: () => undefined }, { getSetting: () => undefined, setSetting: () => {} }]) {
    assert.deepEqual(seedOnFirstRun(deps), { seeded: false, reason: 'missing-dependencies' });
  }
  assert.deepEqual(seedOnFirstRun(), { seeded: false, reason: 'missing-dependencies' });
});

test('the module exports the three keys it reads and the marker name (no drift)', () => {
  assert.equal(ENV_FLAG, 'CTM_REPO_TRUST_FIRST_RUN');
  assert.equal(ENFORCE_KEY, 'repo_trust_enforce');
  assert.equal(LIST_KEY, 'trusted_repo_roots');
  assert.equal(ANSWERED_KEY, 'ui_repo_trust_card_answered');
  assert.equal(LAST_BOOT_KEY, 'ctm_last_boot_at');
});

test('the boot wiring reads the PERSISTED setting (a second boot is a no-op because the key exists)', () => {
  // Simulates boot 1 -> boot 2 of the same data dir: the store survives, the marker stays `1`, and
  // the second run must see the keys the first wrote and do nothing.
  const settings = {};
  const writes = [];
  const deps = {
    getSetting: (key, defaultValue) => (Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : defaultValue),
    setSetting: (key, value) => { writes.push([key, value]); settings[key] = value; },
    env: { [ENV_FLAG]: '1' },
    proposedSeed: () => [path.resolve(__dirname, '..')],
    log: () => {},
  };
  assert.equal(seedOnFirstRun(deps).seeded, true, 'boot 1 seeds');
  const afterFirst = writes.length;
  const second = seedOnFirstRun(deps);
  assert.equal(second.seeded, false, 'boot 2 is a no-op: the flag is present');
  assert.equal(second.reason, 'enforce-present');
  assert.equal(writes.length, afterFirst, 'boot 2 writes nothing more');
});

// --- the launcher opt-out -------------------------------------------------------------------------
// The CTM launcher sets CTM_REPO_TRUST_FIRST_RUN=0 for every test child it starts, overriding a
// `.env`-style `1` (a launcher's process env wins over the file — CTM's loader only fills unset
// variables). This is an env-probe through the launcher's OWN child-env builder.
//
// NOTE: the hermetic FIXTURE that actually spawns a test file
// (tools/test-fixture.js#explicitBaseEnv) narrows the child env to a small allowlist plus
// `/^(?:CTM|MEMDA|MEMDA)_TEST_/`, so this key does not survive into the test file's own process env
// today. The opt-out is therefore effective for `tools/dev.sh`'s CTM and for any child that inherits
// the launcher env directly, and is a no-op for a fixture-spawned test file (whose data dir never
// carries the marker anyway).
test('the CTM launcher forces CTM_REPO_TRUST_FIRST_RUN=0 for every test child', () => {
  const { buildChildEnvWithNetworkGuard } = require('../bin/run-test-suite.js');
  const env = buildChildEnvWithNetworkGuard({ CTM_REPO_TRUST_FIRST_RUN: '1', PATH: process.env.PATH });
  assert.equal(env.CTM_REPO_TRUST_FIRST_RUN, '0', 'a `.env` 1 must be overridden by the launcher');
});

test('the Memda launcher force-sets CTM_REPO_TRUST_FIRST_RUN=0 for its test children', () => {
  // The agent project's directory comes from the tree's own resolver (the export renames it), never
  // a literal segment — layout-literal-lint / repo-root-join-lint both forbid the project spelling in
  // a test file. `projectDirs()` is the one layout table; this project's own dir is excluded, and the
  // agent launcher is the remaining project that carries tests/run-hermetic.js.
  const fs = require('node:fs');
  const repoRoot = path.join(__dirname, '..', '..', '..');
  const ownDir = path.resolve(__dirname, '..');
  const agentDir = Object.values(projectDirs()).find((dir) => (
    path.resolve(repoRoot, dir) !== ownDir
    && fs.existsSync(path.join(repoRoot, dir, 'tests', 'run-hermetic.js'))
  ));
  assert.ok(agentDir, 'the agent project directory is resolvable from the layout table');
  const source = fs.readFileSync(path.join(repoRoot, agentDir, 'tests', 'run-hermetic.js'), 'utf8');
  assert.match(source, /env:\s*\{\s*\.\.\.process\.env,\s*CTM_REPO_TRUST_FIRST_RUN:\s*'0'\s*\}/);
});
