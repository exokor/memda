'use strict';

// `ctm.fleetSelfRestart
// false` means "this box never restarts itself". Before the fix only two doors read it
// (`lib/fleet-update.js#scheduleLocalApply` and its re-check in `tools/fleet-apply.js#runFleetApply`'s
// local mode); every OTHER automatic door skipped it. This file pins the freeze on the doors that
// skipped it (`acceptFleetBundle`, `scheduleFleetIdleRestart`, `runFleetIdleRestart`) and
// adds the source scan: a frozen list of the automatic doors, matched against the functions that
// actually POST `/api/restart/` or spawn the apply helper, so a NEW door added without the freeze
// fails the scan.
//
// Tier: unit. `acceptFleetBundle` is driven against a REAL throwaway git repo under os.tmpdir(), and
// the two launchers through their own `runGit`/`spawner` seams — no CTM process is started, no port is
// bound, nothing is written inside the tree.
//
// The `git` spawn lives in tests/helpers/git-repo-fixture.js, never in this file: a spawn call in a
// `tests/**.test.js` is itself an integration/e2e signal (tools/classify-test-tier.js#classifyFile +
// tools/tier-placement-lint.js), and this file is a unit test — it launches no server entrypoint.
//
// @test-inputs: ../lib/fleet-update.js ../../../tools/fleet-apply.js

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const { gitIn } = require('./helpers/git-repo-fixture');
const { binDirName } = require('@memda/shared/repo-root');
const { projectDirs } = require('../../../tools/lib-repo-layout');
const fleetUpdate = require('../lib/fleet-update');
const fleetHub = require('../lib/fleet-hub');
const fleetApply = require('../../../tools/fleet-apply');

const REPO = path.resolve(__dirname, '..', '..', '..');
const CTM_DIR = projectDirs().ctm;

let tmpRoot = '';
let hubDir = '';
let shaA = '';
let shaB = '';
let bundlePath = '';
let boxFrozen = '';
let boxOpen = '';
let boxBundleFrozen = '';
let dataFrozen = '';
let dataOpen = '';

/** `git` in `cwd`, trimmed — the spawn itself is the shared fixture's (see the header). */
function git(args, cwd) {
  return gitIn(cwd)(...args).trim();
}

test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fleet-freeze-'));
  hubDir = path.join(tmpRoot, 'hub');
  fs.mkdirSync(hubDir);
  git(['init', '--quiet'], hubDir);
  git(['symbolic-ref', 'HEAD', 'refs/heads/main'], hubDir);
  // A fixture repo carries its own identity: a clone inherits none, and the helper's sanitized env
  // deliberately leaves the user's global config alone.
  git(['config', 'user.email', 'ctm-test@invalid'], hubDir);
  git(['config', 'user.name', 'ctm test'], hubDir);
  fs.writeFileSync(path.join(hubDir, 'tracked.txt'), 'one\n');
  git(['add', '-A'], hubDir);
  git(['commit', '--quiet', '-m', 'A'], hubDir);
  shaA = git(['rev-parse', 'HEAD'], hubDir);
  fs.writeFileSync(path.join(hubDir, 'tracked.txt'), 'two\n');
  git(['add', '-A'], hubDir);
  git(['commit', '--quiet', '-m', 'B'], hubDir);
  shaB = git(['rev-parse', 'HEAD'], hubDir);
  bundlePath = path.join(tmpRoot, 'A..B.bundle');
  git(['bundle', 'create', bundlePath, `${shaA}..main`], hubDir);
  // Back to A, so a clone of the hub is a box that is BEHIND the bundle's target.
  git(['reset', '--hard', shaA], hubDir);

  const makeBox = (name) => {
    const dir = path.join(tmpRoot, name);
    git(['clone', '--quiet', hubDir, dir], tmpRoot);
    git(['reset', '--hard', shaA], dir);
    assert.equal(git(['rev-parse', 'HEAD'], dir), shaA);
    return dir;
  };
  boxFrozen = makeBox('box-frozen');
  git(['config', 'ctm.fleetSelfRestart', 'false'], boxFrozen);
  boxOpen = makeBox('box-open');
  boxBundleFrozen = makeBox('box-bundle-frozen');
  git(['config', 'ctm.fleetSelfRestart', 'false'], boxBundleFrozen);
  dataFrozen = path.join(tmpRoot, 'data-frozen');
  dataOpen = path.join(tmpRoot, 'data-open');
});

test.after(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

// ── acceptFleetBundle (the hub-to-box bundle door) ────────────────────────────────────────────

test('acceptFleetBundle refuses self_restart_off on a frozen box, leaving the incoming ref parked', async () => {
  const response = await fleetUpdate.acceptFleetBundle(Readable.from([fs.readFileSync(bundlePath)]), {
    to: shaB,
    repoRoot: boxFrozen,
    dataDir: dataFrozen,
    port: 0,
    spawnHelper: () => { throw new Error('a frozen box must never spawn the helper'); },
  });
  assert.equal(response.status, 409, JSON.stringify(response.body));
  assert.deepEqual(response.body, { error: 'fleet_refused', reason: 'self_restart_off' });
  // The bundle was received and parked before the freeze was read: the ref stays, the file does not.
  assert.equal(git(['rev-parse', 'refs/fleet/incoming'], boxFrozen), shaB, 'the parked ref is left where it is');
  assert.equal(git(['rev-parse', 'HEAD'], boxFrozen), shaA, 'HEAD is untouched');
  const incoming = path.join(dataFrozen, 'fleet', 'incoming');
  assert.deepEqual(fs.existsSync(incoming) ? fs.readdirSync(incoming) : [], [], 'the received bundle file is unlinked');
});

test('with ctm.fleetSelfRestart unset the bundle door still hands the apply to the helper', async () => {
  const handedOff = [];
  const response = await fleetUpdate.acceptFleetBundle(Readable.from([fs.readFileSync(bundlePath)]), {
    to: shaB,
    repoRoot: boxOpen,
    dataDir: dataOpen,
    port: 0,
    spawnHelper: async (sha) => { handedOff.push(sha); },
  });
  assert.equal(response.status, 202, JSON.stringify(response.body));
  assert.deepEqual(response.body, { accepted: true, to: shaB });
  assert.deepEqual(handedOff, [shaB], 'unchanged: the key being unset still allows the automatic door');
});

// ── scheduleFleetIdleRestart (the `land sync --fleet` launcher) ───────────────────────────────

/** A scratch checkout that is its OWN main worktree (`.git` is a directory) with an entry-script dir. */
function mkOwnCheckout() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-own-')));
  fs.mkdirSync(path.join(root, '.git'));
  const binDir = path.join(root, binDirName(__dirname));
  fs.mkdirSync(binDir);
  fs.writeFileSync(path.join(binDir, 'node-bin.sh'), '#!/bin/sh\n');
  fs.writeFileSync(path.join(binDir, 'fleet-apply.js'), '// the detached helper\n');
  return root;
}

/** A `runGit` stub: the config bool is `configOut` (`null` === unset); every other call is a sha. */
const gitStub = (configOut) => async (args) => {
  if (args[0] === 'config') {
    return configOut === null
      ? { code: 1, stdout: '', stderr: '' }
      : { code: 0, stdout: `${configOut}\n`, stderr: '' };
  }
  return { code: 0, stdout: 'c'.repeat(40), stderr: '' };
};

test('scheduleFleetIdleRestart refuses self_restart_off on a frozen box and spawns nothing', async () => {
  const mine = mkOwnCheckout();
  const spawned = [];
  try {
    const result = await fleetUpdate.scheduleFleetIdleRestart({
      repoPaths: [mine],
      env: { CTM_DATA_DIR: path.join(tmpRoot, 'fleet-data'), CTM_PORT: '39999' },
      repoRoot: mine,
      runGit: gitStub('false'),
      spawner: async (mode) => { spawned.push(mode); return { unit: null, pid: 1 }; },
    });
    assert.deepEqual(result, { status: 'refused', reason: 'self_restart_off' });
    assert.deepEqual(spawned, [], 'no helper process is started');
  } finally {
    fs.rmSync(mine, { recursive: true, force: true });
  }
});

test('an unset key reads allowed and reaches the next guard (no_core_build), not the freeze', async () => {
  const mine = mkOwnCheckout();
  const spawned = [];
  try {
    const result = await fleetUpdate.scheduleFleetIdleRestart({
      repoPaths: [mine],
      env: { CTM_DATA_DIR: path.join(tmpRoot, 'fleet-data-open'), CTM_PORT: '39999' },
      repoRoot: mine,
      // Unset config + an empty `rev-parse HEAD` answer: the freeze gate passes and the NEXT guard fires.
      runGit: async (args) => (args[0] === 'config'
        ? { code: 1, stdout: '', stderr: '' }
        : { code: 1, stdout: '', stderr: '' }),
      spawner: async (mode) => { spawned.push(mode); return { unit: null, pid: 1 }; },
    });
    assert.deepEqual(result, { status: 'refused', reason: 'no_core_build' });
    assert.deepEqual(spawned, []);
  } finally {
    fs.rmSync(mine, { recursive: true, force: true });
  }
});

// ── runFleetIdleRestart (the detached `--idle-restart` helper) ────────────────────────────────

test('runFleetIdleRestart re-checks the freeze and refuses before any idle wait or restart', async () => {
  const lines = [];
  const outcome = await fleetApply.runFleetIdleRestart({
    env: { CTM_DATA_DIR: dataFrozen, CTM_PORT: '39999' },
    repoRoot: boxFrozen,
    out: (line) => lines.push(line),
  });
  assert.equal(outcome.status, 'refused');
  const verdict = JSON.parse(fs.readFileSync(fleetUpdate.fleetRestartVerdictPath(dataFrozen), 'utf8'));
  // The reason PROVES the freeze short-circuited: with CTM_PORT 39999 nothing is listening, so a run
  // that reached the idle wait could never report self_restart_off.
  assert.equal(verdict.reason, 'self_restart_off');
  assert.equal(verdict.status, 'refused');
});

test('an unset key leaves the helper unchanged — an unreadable HEAD is still no_core_build', async () => {
  const bare = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-bare-')));
  fs.mkdirSync(path.join(bare, '.git'));
  const dataDir = path.join(tmpRoot, 'data-bare');
  try {
    const outcome = await fleetApply.runFleetIdleRestart({
      env: { CTM_DATA_DIR: dataDir, CTM_PORT: '39999' },
      repoRoot: bare,
      out: () => {},
    });
    assert.equal(outcome.status, 'refused');
    const verdict = JSON.parse(fs.readFileSync(fleetUpdate.fleetRestartVerdictPath(dataDir), 'utf8'));
    assert.equal(verdict.reason, 'no_core_build');
  } finally {
    fs.rmSync(bare, { recursive: true, force: true });
  }
});

// ── runFleetApply in BUNDLE (non-local) mode ─────────────────────────────────────────────────
//
// Before the fix the freeze sat behind `if (local && …)`, so the helper the HUB drives — a bundle apply —
// skipped it. This lives here, not in tests-integration/fleet-apply.test.js, because that file is
// already at its 1500-line cap (tools/file-size-lint.js) and a delegated worker must not compact a file
// to fit; this unit test drives the same door with the same real frozen clone, and both the restart
// command and the HTTP dial throw, so "nothing was attempted" is proven rather than inferred.

/** The box's `runGit` for `runFleetApply`: argv in, `{ code, stdout, stderr }` out — never a throw. */
async function boxGitRunner(args, { cwd } = {}) {
  try {
    return { code: 0, stdout: gitIn(cwd)(...args), stderr: '' };
  } catch (error) {
    return {
      code: Number.isInteger(error && error.status) ? error.status : 1,
      stdout: String((error && error.stdout) || ''),
      stderr: String((error && error.stderr) || ''),
    };
  }
}

test('runFleetApply refuses self_restart_off in BUNDLE (non-local) mode too', async () => {
  // The state the route leaves behind after `acceptFleetBundle`: the ref is parked and the helper is
  // handed a NON-local apply. The freeze must short-circuit it before any restart.
  git(['fetch', bundlePath, '+refs/heads/main:refs/fleet/incoming'], boxBundleFrozen);
  const dialed = [];
  const result = await fleetApply.runFleetApply({
    to: shaB,
    local: false,
    repoRoot: boxBundleFrozen,
    dataDir: path.join(tmpRoot, 'data-bundle'),
    runGit: boxGitRunner,
    runCmd: async () => { throw new Error('a frozen box must never run the restart command'); },
    fetchImpl: async (url) => { dialed.push(String(url)); throw new Error('a frozen box must never dial'); },
    log: () => {},
  });
  assert.equal(result.code, 3, JSON.stringify(result));
  assert.equal(result.verdict, 'refused');
  assert.equal(result.reason, 'self_restart_off');
  assert.deepEqual(dialed, [], 'no /readyz or restart call was made');
  assert.equal(git(['rev-parse', 'HEAD'], boxBundleFrozen), shaA, 'HEAD is untouched');
});

// ── The hub records the refusal and never resends the same bundle ───────────────────────────

test('a box that refused self_restart_off is already_attempted — the hub never resends that target', () => {
  const target = 'b'.repeat(40);
  const status = {
    channel: 'git',
    branch: 'main',
    head: 'a'.repeat(40),
    runningSha: 'a'.repeat(40),
    clean: true,
    state: 'idle',
    originSync: { configured: false },
    guard: { blockingCount: 0 },
  };
  const plan = fleetHub.planFleetAction({
    machines: [{ instanceId: 'box-a', url: 'http://box-a.test', enabled: true, health: 'reachable' }],
    statuses: new Map([['box-a', status]]),
    ancestry: new Map([['box-a', true]]),
    target,
    // Exactly what `_sendBundle` records after the box answers 409 self_restart_off: one spent attempt
    // for this (box, target), whatever the verdict (`_recordAttempt` + the planner's `already_attempted`).
    hubState: {
      inFlight: null,
      boxes: { 'box-a': { lastSentAt: 0, attempts: { [target]: { sentAt: 1, verdict: 'refused', reason: 'self_restart_off' } } } },
    },
    now: 1000,
  });
  assert.equal(plan.decisions.get('box-a').reason, 'already_attempted');
  assert.equal(plan.send, null, 'the hub does not resend the refused bundle on the next sweep');
});

// ── The source scan (a new automatic door must be added to this frozen list) ─────────────────

/**
 * The automatic doors: every entry point whose own code POSTs a restart or spawns the apply helper.
 * The value names the module the door is EXPORTED from, so one table drives both the scan below and
 * the "is this really an entry point" assertion.
 */
const FROZEN_DOORS = Object.freeze({
  acceptFleetBundle: 'update',        // lib/fleet-update.js — the hub-to-box bundle POST
  runFleetApply: 'apply',             // tools/fleet-apply.js — bundle AND local apply, and the rollback restart
  runFleetIdleRestart: 'apply',       // tools/fleet-apply.js — the detached `--idle-restart` half
  scheduleFleetIdleRestart: 'update', // lib/fleet-update.js — the `land sync --fleet` launcher
  scheduleLocalApply: 'update',       // lib/fleet-update.js — the single-repo `land sync` launcher
});

/** The two files scanned, and the module object each door's export must be reachable through. */
const SCANNED = Object.freeze({
  apply: `${binDirName(__dirname)}/fleet-apply.js`,
  update: `${CTM_DIR}/lib/fleet-update.js`,
});
const DOOR_MODULES = Object.freeze({ apply: fleetApply, update: fleetUpdate });

/** What an automatic door's body contains: the restart POST, or one of the two spawn call sites. */
const DOOR_MARKERS = Object.freeze(['/api/restart/', '_spawnFleetApplyDetached(', 'waitForIdleAndRestart(']);

const isCommentLine = (line) => {
  const s = line.trim();
  return s.startsWith('//') || s.startsWith('*') || s.startsWith('/*') || s.startsWith('*/');
};
/** A line that DECLARES a function rather than calling one (the helper's own definition is not a door). */
const isDeclarationLine = (line) => /^(?:async\s+)?function\s+[A-Za-z0-9_$]+\s*\(/.test(line);

/** The name of the top-level `function NAME(` that encloses line `index`, or null. */
function enclosingFunction(lines, index) {
  for (let i = index; i >= 0; i -= 1) {
    const match = /^(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/.exec(lines[i]);
    if (match) return match[1];
  }
  return null;
}

test('every function that POSTs a restart or spawns the helper is in the frozen door list', () => {
  const found = new Set();
  for (const relative of Object.values(SCANNED)) {
    const file = path.join(REPO, relative);
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, index) => {
      if (isCommentLine(line) || isDeclarationLine(line)) return;
      if (!DOOR_MARKERS.some((marker) => line.includes(marker))) return;
      const name = enclosingFunction(lines, index);
      assert.ok(name, `${relative}:${index + 1} names a restart call but no enclosing top-level function`);
      found.add(name);
    });
  }
  // A new automatic door (a new function with one of these call sites) makes `found` grow and fails
  // here; deleting a door from the list makes it shrink and fails here too.
  assert.deepEqual([...found].sort(), Object.keys(FROZEN_DOORS).sort());
  // …and each door is really EXPORTED (a private helper is not an entry point).
  for (const [name, where] of Object.entries(FROZEN_DOORS)) {
    assert.equal(typeof DOOR_MODULES[where][name], 'function', `${name} must be exported from ${SCANNED[where]}`);
  }
});
