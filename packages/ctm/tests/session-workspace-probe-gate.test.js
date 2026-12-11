'use strict';

// The 30 s workspace sweep re-ran a full `observeWorkspace`
// (~9 git children) for every worktree of every live session, and nearly all of those readings found
// nothing new. `probe()` now compares a stat-only key (lib/worktree-stat-key.js, injected as
// `deps.statKey`) around each observation: an unchanged, REAL key inside the backstop skips the
// observation entirely, a `force`d caller and its joiners still observe, and a 300 s backstop keeps
// an edit that made no git action from staying invisible. Without `deps.statKey` there is no gate and
// the behaviour is unchanged, which is what every other unit fake relies on.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSessionWorkspaceTrackingRuntime } = require('../lib/session-workspace-tracking-runtime');
const { emptyState, reduceWorkspaceActivity } = require('../lib/session-workspace-activity');

// Part 7 of the key is the gitDir inode (`'-'` = the directory could not be read).
const REAL_KEY = 'a|b|c|d|e|f|123|456';
const UNREAL_KEY = 'a|b|c|d|e|f|-|456';

function observationFor(dir, overrides = {}) {
  return {
    workspace: { root: dir, gitDir: `${dir}/.git`, commonDir: `${dir}/.git`,
      key: `${dir}/.git\u0000${dir}/.git`, incarnation: 'v2:11:22',
      filesystemFence: '7:11:7:22', linkedWorktreeVerified: true },
    checkout: { kind: 'branch', ref: 'refs/heads/main', branch: 'main', oid: 'a'.repeat(40) },
    tracked: { state: 'known', dirtyPaths: 1 },
    integration: { state: 'known', baseRef: 'origin/main', patchUniqueCommits: 0, rawAhead: 0, mergeEffect: 'unchanged' },
    collectedAt: '2026-11-03T00:00:00.000Z',
    ...overrides,
  };
}

// The durable selection `refresh` reconciles against, so the sweep takes the non-forced reconcile
// path (`observe()` is force=true and would always observe).
function seededSelection(id, dir) {
  const result = reduceWorkspaceActivity(emptyState(id, 1), {
    eventId: `${id}:configured`, sessionId: id, sessionEpoch: 1, actorId: id, actorRole: 'foreground',
    sourceId: 'configured', sourceEpoch: '1', sourceSeq: null, activitySeq: 1,
    workspace: { key: `${dir}/.git\u0000${dir}/.git`, path: dir, incarnation: 'v2:11:22' },
    evidenceKind: 'configured', orderingKind: 'arrival-observed',
    observedAt: '2026-11-03T00:00:00.000Z', phase: 'configured', checkout: null,
  });
  assert.equal(result.accepted, true, result.reason);
  return result.state;
}

function deferred() {
  let resolve;
  const promise = new Promise((next) => { resolve = next; });
  return { promise, resolve };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function gateHarness(options = {}) {
  const dir = options.dir || '/wt/gate';
  const states = new Map();
  const changes = [];
  let clock = 1_000_000;
  let probeCount = 0;
  let key = options.key || REAL_KEY;
  let throws = false;
  let keyGate = null;
  let dirtyPaths = 1;
  const runtime = createSessionWorkspaceTrackingRuntime({
    beginSessionWorkspaceEpoch: async (id) => { const prior = seededSelection(id, dir); states.set(id, prior); return prior; },
    applySessionWorkspaceActivity: async (event) => {
      const result = reduceWorkspaceActivity(states.get(event.sessionId), event);
      states.set(event.sessionId, result.state);
      return result;
    },
    observeWorkspace: async ({ path: probedDir }) => {
      probeCount += 1;
      return observationFor(probedDir, { tracked: { state: 'known', dirtyPaths } });
    },
    // Omitting `statKey` must leave the behaviour untouched.
    ...(options.ungated ? {} : { statKey: async () => {
      if (keyGate) await keyGate;
      if (throws) throw Object.assign(new Error('key unavailable'), { code: 'EKEY' });
      return key;
    } }),
    onChange: (session) => changes.push(session.id),
    now: () => clock,
  });
  return {
    runtime, changes, dir,
    session: (id = 's1') => ({ id, cwd: dir }),
    advance: (ms) => { clock += ms; },
    probes: () => probeCount,
    moveKey: (next) => { key = next; },
    breakKey: (next) => { throws = next; },
    holdKey: (promise) => { keyGate = promise; },
    releaseKey: () => { keyGate = null; },
    dirty: (count) => { dirtyPaths = count; },
    stats: () => runtime.probeStats(),
  };
}

// ── ────────────────────────────────────────────────────────────────────────────────────
test('an unchanged stat key inside the backstop skips the observation and notifies nobody', async () => {
  const harness = gateHarness();
  const session = harness.session();

  const first = await harness.runtime.refresh(session);
  assert.equal(first.handled, true);
  assert.equal(first.changed, true, 'the first observation installs and notifies');
  assert.equal(harness.probes(), 1);
  assert.deepEqual(harness.stats(), {
    cached: 0,
    gated: 0,
    backstopFoundChange: 0,
    observed: { forced: 0, invalidated: 0, cold: 1, ungated: 0, keyMoved: 0, backstop: 0 },
  }, 'a cold slot observes (no previous value to key on)');

  // Inside the 30 s TTL: the fast path, untouched by the gate, and counted as `cached`.
  harness.advance(1000);
  await harness.runtime.refresh(session);
  assert.equal(harness.probes(), 1, 'the TTL fast path returns the held value');
  assert.equal(harness.stats().cached, 1);

  // Past the TTL with an unchanged key: the gate answers from the key alone.
  harness.advance(30000);
  const second = await harness.runtime.refresh(session);
  assert.equal(second.handled, true);
  assert.equal(second.changed, false, 'a gated probe reports no change');
  assert.equal(harness.probes(), 1, 'the gate skipped the observation entirely');
  assert.deepEqual(harness.changes, ['s1'], 'onChange is not called for a gated probe');
  assert.equal(harness.stats().gated, 1);
  assert.equal(harness.stats().observed.cold, 1, 'the gate observes nobody');
  assert.equal(harness.runtime.gitSnapshot(session).snapshotVersion, 1,
    'the SAME observation object is returned (no new snapshotVersion)');
});

// ── ────────────────────────────────────────────────────────────────────────────────────
test('a moved key, a forced probe and the backstop each observe exactly once', async () => {
  const harness = gateHarness();
  const session = harness.session();
  await harness.runtime.refresh(session);
  assert.equal(harness.probes(), 1);

  harness.moveKey('a|b|c|d|e|f|999|456');
  harness.advance(31000);
  const moved = await harness.runtime.refresh(session);
  assert.equal(harness.probes(), 2, 'a moved key observes');
  assert.equal(moved.handled, true);
  assert.equal(harness.runtime.gitSnapshot(session).snapshotVersion, 2, 'the moved-key observation is installed');
  assert.equal(harness.stats().observed.keyMoved, 1);

  harness.advance(31000);
  await harness.runtime.refresh(session, { force: true });
  assert.equal(harness.probes(), 3, 'force always observes, key unchanged or not');
  assert.equal(harness.stats().observed.forced, 1);

  harness.advance(301000);
  await harness.runtime.refresh(session);
  assert.equal(harness.probes(), 4, 'the 300 s backstop observes even with an unchanged key');
  const stats = harness.stats();
  assert.equal(stats.observed.backstop, 1);
  assert.equal(stats.gated, 0, 'nothing was gated in this sequence');
  assert.equal(stats.observed.cold, 1);
});

// ── ────────────────────────────────────────────────────────────────────────────────────
test('an unreadable key and a key with no gitDir inode never gate', async () => {
  const throwing = gateHarness();
  const session = throwing.session();
  await throwing.runtime.refresh(session);
  assert.equal(throwing.probes(), 1);

  throwing.breakKey(true);
  throwing.advance(31000);
  await throwing.runtime.refresh(session);
  assert.equal(throwing.probes(), 2, 'a stat key that throws is "key moved", never a cached answer');
  assert.equal(throwing.stats().observed.keyMoved, 1);
  throwing.breakKey(false);

  const unreal = gateHarness({ dir: '/wt/unreal', key: UNREAL_KEY });
  const other = unreal.session('s2');
  await unreal.runtime.refresh(other);
  assert.equal(unreal.probes(), 1);
  unreal.advance(31000);
  await unreal.runtime.refresh(other);
  assert.equal(unreal.probes(), 2, 'a key whose gitDir inode is "-" is never trusted to gate');
  assert.equal(unreal.stats().gated, 0);
  assert.equal(unreal.stats().observed.keyMoved, 1);
});

// ── ────────────────────────────────────────────────────────────────────────────────────
test('without deps.statKey there is no gate and two probes 31 s apart both observe', async () => {
  const harness = gateHarness({ ungated: true });
  const session = harness.session();
  await harness.runtime.refresh(session);
  harness.advance(31000);
  await harness.runtime.refresh(session);
  assert.equal(harness.probes(), 2, "today's behaviour is preserved verbatim without a key");
  const stats = harness.stats();
  assert.equal(stats.gated, 0);
  assert.deepEqual(stats.observed, { forced: 0, invalidated: 0, cold: 1, ungated: 1, keyMoved: 0, backstop: 0 },
    'the ungated path is counted, and it is the only reason the second probe ran');
});

// ── ────────────────────────────────────────────────────────────────────────────────────
test('the backstop counts the observations only it could see', async () => {
  const harness = gateHarness();
  const session = harness.session();
  await harness.runtime.refresh(session);

  // An edit that made no git action: the key does not move, so only the backstop can see it.
  harness.dirty(2);
  harness.advance(301000);
  const result = await harness.runtime.refresh(session);
  assert.equal(harness.probes(), 2);
  const stats = harness.stats();
  assert.equal(stats.observed.backstop, 1);
  assert.equal(stats.backstopFoundChange, 1, 'the backstop reading really did differ from the held one');
  assert.equal(result.changed, true, 'and the changed facts reach the client');
});

test('a backstop observation that agrees with the held one is not counted as a find', async () => {
  const harness = gateHarness();
  const session = harness.session();
  await harness.runtime.refresh(session);
  harness.advance(301000);
  const result = await harness.runtime.refresh(session);
  assert.equal(harness.probes(), 2);
  assert.equal(harness.stats().observed.backstop, 1);
  assert.equal(harness.stats().backstopFoundChange, 0, 'nothing moved; the backstop found nothing');
  assert.equal(result.changed, false);
});

// ── Counters ──────────────────────────────────────────────────────────────────────────────────
test('probeStats returns a fresh plain object every call', () => {
  const harness = gateHarness();
  const first = harness.stats();
  const second = harness.stats();
  assert.notEqual(first, second);
  assert.notEqual(first.observed, second.observed);
  assert.deepEqual(first, second);
});

// ── The joined forced caller ──────────────────────────────────────────────────────────────────
// A `force`d caller (native activity, configured observation) that arrives while the gate is still
// reading the key must be honoured by the very observation it joined, not by a
// cached answer and not by a second observation.
test('a forced caller joining a gate probe forces exactly one observation', async () => {
  const harness = gateHarness({ dir: '/wt/join' });
  const session = harness.session();
  await harness.runtime.refresh(session);
  assert.equal(harness.probes(), 1);

  harness.advance(31000);
  const held = deferred();
  harness.holdKey(held.promise);
  const sweep = harness.runtime.refresh(session);
  await flush();
  const forced = harness.runtime.observe(session, {
    eventId: 'forced', path: harness.dir, actorId: 's1', actorRole: 'foreground', sourceId: 'configured',
    sourceEpoch: '1', evidenceKind: 'configured', orderingKind: 'arrival-observed', phase: 'configured',
  });
  await flush();
  held.resolve();
  harness.releaseKey();
  await Promise.all([sweep, forced]);

  assert.equal(harness.probes(), 2, 'the joined probe observed exactly once');
  assert.equal(harness.stats().observed.forced, 1, 'and it is counted as the forced observation it was');
  assert.equal(harness.stats().gated, 0, 'the forced caller is never answered from the gate');
  assert.equal(harness.runtime.gitSnapshot(session).freshness, 'fresh');
});
