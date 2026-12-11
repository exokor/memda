'use strict';

// The origin follower
// must not move the checkout while a live restart inhibitor carries the `build` scope.
//
//   A tick with a live build inhibitor spawns NO `land sync` and logs exactly one line,
//          `[fleet-origin-follower] deferred: build inhibited by <ids>`; the next tick after release
//          runs normally.
//   `restart`-only and `memda`-only inhibitors do not pause the follower.
//
// Then the failure paths: an unreadable registry, a malformed entry file and a throwing registry
// reader all DEFER (fail closed) instead of spawning; a throwing deferral writer never kills the
// tick; an expired hold and a dead holder do not pause; `recordDeferredSync` outside a repository
// is a no-op.
//
// Unit tier on purpose (tools/classify-test-tier.js): the git fixture is built through
// tests/helpers/landing-world.js#createWorldRegistry, so no spawn call lives in THIS file, and every
// seam — runLand, loadConfig, accountTick, setIntervalImpl, now, log, inhibitors, inhibitorDir,
// recordDeferred — is injected. No case starts a real `land sync`, none sleeps, and nothing is
// written in-tree. CTM_SESSION_ID is cleared in test.before and restored in test.after so
// no session identity can leak into a hold.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const follower = require('../lib/fleet-origin-follower');
const inhibitors = require('../lib/restart-inhibitors');
const { createWorldRegistry } = require('./helpers/landing-world');

const world = createWorldRegistry();
const { mkTmp, initRepo, runOk, cleanup } = world;

const T0 = 1_700_000_000_000;
const HOLD_MS = 6 * 60 * 60 * 1000;

let root = '';
let repo = '';
let registrySeq = 0;
let savedSessionId;

test.before(() => {
  root = mkTmp('ctm-fof-inhibit-');
  repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  initRepo(repo);
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'one\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'init']);
  // Never set process.env at module top level. A holder's session identity must not leak into
  // a case, so the ambient CTM_SESSION_ID is put aside for the duration of this file.
  savedSessionId = process.env.CTM_SESSION_ID;
  delete process.env.CTM_SESSION_ID;
});

test.after(async () => {
  if (savedSessionId === undefined) delete process.env.CTM_SESSION_ID;
  else process.env.CTM_SESSION_ID = savedSessionId;
  await cleanup();
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch { /* expected: best-effort temp cleanup */ }
});

/** A fresh registry dir beneath the one mkdtemp root (no second mkdtemp, so the file stays unit-tier). */
function freshRegistry() {
  registrySeq += 1;
  const dir = path.join(root, `registry-${registrySeq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** A hold written by the registry's OWN writer, so `listSync` classifies it exactly as production. */
function acquireHold(dir, { scopes = ['build'], holdMs = HOLD_MS, now, holder } = {}) {
  return inhibitors.acquire({
    scopes,
    reason: 'follower test hold',
    holdMs,
    dir,
    ...(now === undefined ? {} : { now }),
    ...(holder === undefined ? {} : { holder }),
  });
}

/** The `<git common dir>` of the scratch repo — where `land sync` keeps `sync-state.json`. */
function commonDirOf() {
  return runOk(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
}

/**
 * Arm one follower with every seam injected. `opts.recordDeferred` is passed through ONLY when the
 * caller names it, so the cases that want the production writer get `start`'s own default.
 */
function arm(opts = {}) {
  const calls = [];
  const lines = [];
  let tick = null;
  const handle = follower.start({
    repoRoot: opts.repoRoot || repo,
    dataDir: path.join(root, 'data'),
    port: 4321,
    env: {},
    loadConfig: () => ({
      target: 'main',
      publish: {
        remote: 'origin', branch: 'main', follow: true, followIntervalMs: 900000, ...(opts.publish || {}),
      },
    }),
    runLand: (args) => { calls.push(args); return Promise.resolve({ verdict: 'pulled', code: 0 }); },
    accountTick: async () => null,
    inhibitors: opts.inhibitors || inhibitors,
    inhibitorDir: opts.registryDir,
    ...(Object.prototype.hasOwnProperty.call(opts, 'recordDeferred') ? { recordDeferred: opts.recordDeferred } : {}),
    resolverTick: opts.resolverTick || null,
    setIntervalImpl: (fn) => { tick = fn; return { unref() {} }; },
    now: () => T0,
    log: (line) => lines.push(line),
  });
  return { handle, calls, lines, tick: () => tick() };
}

const DEFERRED_RE = /\[fleet-origin-follower\] deferred: build inhibited by /;

/** Let the async tick settle: the interval callback is `void tick()`, so drain a macrotask. */
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Drive one tick and let its async body finish before asserting. The interval callback is
 * `void tick()`, so the tick's promise is never handed back to the caller; a single `await` only
 * drains the microtasks queued so far, which is one hop short of a path that awaits `runLand` and
 * then the resolver's `after()`. `flush()` (setImmediate) drains them all — the same reason the
 * integration file defines `flush()`.
 */
async function tickOnce(armed) {
  await armed.tick();
  await flush();
}

// ── A live build inhibitor defers the tick ───────────────────────────────────────────────

test('a live build inhibitor skips the pull and logs exactly one deferral line', async () => {
  const dir = freshRegistry();
  const hold = acquireHold(dir);
  const recorded = [];
  const armed = arm({ registryDir: dir, recordDeferred: (args) => { recorded.push(args); } });

  await tickOnce(armed);

  assert.equal(armed.calls.length, 0, 'no land sync is spawned');
  assert.equal(armed.lines.length, 1, 'exactly one line for the tick');
  assert.match(armed.lines[0], DEFERRED_RE);
  assert.ok(armed.lines[0].endsWith(hold.id), `the line names the hold: ${armed.lines[0]}`);
  assert.equal(recorded.length, 1, 'the deferral is recorded once');
  assert.deepEqual(recorded[0].ids, [hold.id]);
  assert.equal(recorded[0].repoRoot, repo);
  assert.equal(recorded[0].now, T0, 'the caller clock, not Date.now()');
  armed.handle.stop();
});

test('the next tick after release runs normally', async () => {
  const dir = freshRegistry();
  const hold = acquireHold(dir);
  const armed = arm({ registryDir: dir, recordDeferred: () => {} });

  await tickOnce(armed);
  assert.equal(armed.calls.length, 0, 'deferred while held');

  fs.unlinkSync(inhibitors.entryPath(dir, hold.id));
  await tickOnce(armed);

  assert.equal(armed.calls.length, 1, 'the same armed follower pulls once released');
  assert.deepEqual(armed.calls[0].pullOnly, true);
  assert.match(armed.lines[1], /origin-follow: sync pulled$/);
  armed.handle.stop();
});

test('several build holds are comma-joined into ONE line', async () => {
  const dir = freshRegistry();
  const first = acquireHold(dir, { scopes: ['build'] });
  const second = acquireHold(dir, { scopes: ['build', 'restart'] });
  acquireHold(dir, { scopes: ['restart'] });
  const armed = arm({ registryDir: dir, recordDeferred: () => {} });

  await tickOnce(armed);

  assert.equal(armed.calls.length, 0);
  assert.equal(armed.lines.length, 1);
  assert.ok(armed.lines[0].includes(first.id), 'first build hold is named');
  assert.ok(armed.lines[0].includes(second.id), 'the build+restart hold is named too');
  armed.handle.stop();
});

test('the deferral is recorded as lastDeferral, and land sync\'s lastSync is left alone', async () => {
  const dir = freshRegistry();
  const hold = acquireHold(dir);
  const file = path.join(commonDirOf(), 'landing', 'sync-state.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Exactly what a real `land sync` verdict leaves behind (lib/landing/sync.js:112-117).
  fs.writeFileSync(file, `${JSON.stringify({
    contract: 1,
    fetchedAt: '2026-11-01T00:00:00.000Z',
    lastSync: { verdict: 'pulled', at: '2026-11-01T00:00:00.000Z', fenceOid: null, attemptedAt: '2026-11-01T00:00:00.000Z' },
  })}\n`);

  const armed = arm({ registryDir: dir }); // the production recordDeferredSync
  await tickOnce(armed);
  armed.handle.stop();

  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(state.lastSync.verdict, 'pulled', 'lastSync is land sync\'s verdict, never overwritten');
  assert.equal(state.lastSync.at, '2026-11-01T00:00:00.000Z');
  assert.equal(state.fetchedAt, '2026-11-01T00:00:00.000Z', 'the other fields survive the merge');
  assert.deepEqual(state.lastDeferral, { at: new Date(T0).toISOString(), inhibitedBy: [hold.id] });
});

test('the resolver after() hook is skipped under a hold, and runs once released', async () => {
  const dir = freshRegistry();
  const hold = acquireHold(dir);
  let after = 0;
  const armed = arm({
    registryDir: dir,
    publish: { resolve: 'session' },
    recordDeferred: () => {},
    resolverTick: { busy: async () => false, after: async () => { after += 1; } },
  });

  await tickOnce(armed);
  assert.equal(armed.calls.length, 0, 'the hold also stops the full sync');
  assert.equal(after, 0, 'the resolver pass cannot defeat the hold');

  fs.unlinkSync(inhibitors.entryPath(dir, hold.id));
  await tickOnce(armed);
  assert.equal(armed.calls.length, 1);
  assert.equal(after, 1, 'without a hold the hook runs again');
  armed.handle.stop();
});

// ── restart-only / memda-only inhibitors do not pause ───────────────────────────────────

for (const scope of ['restart', 'memda']) {
  test(`a ${scope}-only inhibitor does not pause the follower`, async () => {
    const dir = freshRegistry();
    acquireHold(dir, { scopes: [scope] });
    const armed = arm({ registryDir: dir, recordDeferred: () => {} });

    await tickOnce(armed);

    assert.equal(armed.calls.length, 1, 'the pull runs');
    assert.equal(armed.lines.length, 1);
    assert.doesNotMatch(armed.lines[0], DEFERRED_RE, 'and nothing is deferred');
    assert.match(armed.lines[0], /origin-follow: sync pulled$/);
    armed.handle.stop();
  });
}

test('an empty registry is not a deferral', async () => {
  const armed = arm({ registryDir: freshRegistry(), recordDeferred: () => {} });
  await tickOnce(armed);
  assert.equal(armed.calls.length, 1);
  assert.doesNotMatch(armed.lines[0], DEFERRED_RE);
  armed.handle.stop();
});

// ── failure paths ──────────────────────────────────────────────────────────────────────────────

test('failure: an unreadable registry defers (fail closed) instead of spawning', async () => {
  const notADir = path.join(root, 'registry-is-a-file');
  fs.writeFileSync(notADir, 'not a directory\n');
  const recorded = [];
  const armed = arm({ registryDir: notADir, recordDeferred: (args) => { recorded.push(args); } });

  await tickOnce(armed);

  assert.equal(armed.calls.length, 0, 'a fault is never read as "no holds"');
  assert.equal(armed.lines.length, 1);
  assert.match(armed.lines[0], DEFERRED_RE);
  assert.ok(armed.lines[0].includes(notADir), 'the faulty registry is named');
  assert.deepEqual(recorded[0].ids, [notADir]);
  armed.handle.stop();
});

test('failure: a malformed entry file defers instead of spawning', async () => {
  const dir = freshRegistry();
  fs.writeFileSync(path.join(dir, 'junk.json'), '{ this is not json\n');
  const armed = arm({ registryDir: dir, recordDeferred: () => {} });

  await tickOnce(armed);

  assert.equal(armed.calls.length, 0);
  assert.match(armed.lines[0], DEFERRED_RE);
  assert.ok(armed.lines[0].includes(path.join(dir, 'junk.json')));
  armed.handle.stop();
});

test('failure: a throwing registry reader defers instead of spawning', async () => {
  const dir = freshRegistry();
  const armed = arm({
    registryDir: dir,
    recordDeferred: () => {},
    inhibitors: { listSync() { throw new Error('reader exploded'); } },
  });

  await tickOnce(armed);

  assert.equal(armed.calls.length, 0, 'listSync documents it never throws; a throw still defers');
  assert.equal(armed.lines.length, 1);
  assert.match(armed.lines[0], DEFERRED_RE);
  armed.handle.stop();
});

test('failure: a throwing deferral writer never kills the tick', async () => {
  const dir = freshRegistry();
  acquireHold(dir);
  const armed = arm({ registryDir: dir, recordDeferred: () => { throw new Error('writer boom'); } });

  await tickOnce(armed);

  assert.equal(armed.calls.length, 0);
  assert.equal(armed.lines.length, 1, 'still exactly one line');
  assert.match(armed.lines[0], DEFERRED_RE);
  armed.handle.stop();
});

test('failure: an expired hold and a dead holder do not pause', async () => {
  const expiredDir = freshRegistry();
  acquireHold(expiredDir, { now: Date.now() - (HOLD_MS + 60 * 60 * 1000) });
  const expired = arm({ registryDir: expiredDir, recordDeferred: () => {} });
  await tickOnce(expired);
  assert.equal(expired.calls.length, 1, 'past its expires_at the hold is over');
  expired.handle.stop();

  const deadDir = freshRegistry();
  // A pid beyond any Linux `pid_max` (2^22), so the holder can never read live.
  acquireHold(deadDir, { holder: { pid: 2147483646, start_token: 'ticks:1', host: 'nohost', cmd: 'gone' } });
  const dead = arm({ registryDir: deadDir, recordDeferred: () => {} });
  await tickOnce(dead);
  assert.equal(dead.calls.length, 1, 'a dead holder releases its hold');
  dead.handle.stop();
});

// ── the seams themselves ───────────────────────────────────────────────────────────────────────

test('buildHolders keeps live build entries and invalid entries, and nothing else', () => {
  const entries = [
    { state: 'live', scopes: ['build'], id: 'inh_build' },
    { state: 'live', scopes: ['restart'], id: 'inh_restart' },
    { state: 'live', scopes: ['build', 'memda'], id: 'inh_both' },
    { state: 'expired', scopes: ['build'], id: 'inh_expired' },
    { state: 'stale', scopes: ['build'], id: 'inh_stale' },
    { state: 'live', scopes: undefined, id: 'inh_noscopes' },
    { state: 'invalid', file: '/reg/junk.json' },
  ];
  const kept = follower.buildHolders({ dir: '/unused', inhibitors: { listSync: () => entries } });
  assert.deepEqual(kept.map((entry) => entry.id || entry.file), ['inh_build', 'inh_both', '/reg/junk.json']);
});

test('holderIds names a live hold by id and an invalid entry by its file', () => {
  assert.deepEqual(follower.holderIds([{ id: 'inh_1', state: 'live' }]), ['inh_1']);
  assert.deepEqual(follower.holderIds([{ state: 'invalid', file: '/reg/x.json' }]), ['/reg/x.json']);
  assert.deepEqual(follower.holderIds([{ state: 'invalid' }]), ['invalid']);
  assert.deepEqual(follower.holderIds([{ id: 7 }]), ['7']);
});

test('recordDeferredSync outside a repository is a no-op', () => {
  // A plain directory under the fixture root: not a checkout, so `commonDir` throws and the writer
  // gives up. `fs.mkdirSync` (not a second mkdtemp) keeps this file unit-tier (tools/classify-test-tier.js).
  const notARepo = path.join(root, 'not-a-repo');
  fs.mkdirSync(notARepo, { recursive: true });
  assert.doesNotThrow(() => follower.recordDeferredSync({ repoRoot: notARepo, ids: ['inh_x'] }));
  assert.equal(fs.existsSync(path.join(notARepo, 'landing')), false, 'nothing is written');
});
