'use strict';

// A workspace observation counts as CHANGED only when its git FACTS change. Before this, the
// change test at lib/session-workspace-tracking-runtime.js:158 compared `snapshotVersion`, which
// every 30 s probe increments, so every probe looked like a real change: `onChange` fired for all
// 105 sessions every 30 s (3.5 broadcast/s, 1.65 MB each) and the typing echo behind those frames
// waited 400-870 ms. The runtime keeps installing the newest observation; only the notification is
// conditional, and the ordering fence at runtime.js:152 keeps refusing an older observation.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSessionWorkspaceTrackingRuntime } = require('../lib/session-workspace-tracking-runtime');
const { workspaceTrackingMemoSignature, gitFactsSignature } = require('../lib/session-workspace-projection');
const { emptyState, reduceWorkspaceActivity } = require('../lib/session-workspace-activity');

const OID_A = 'a'.repeat(40);
const OID_B = 'b'.repeat(40);

// An observation as lib/observe-workspace produces it (the shape the runtime spreads, adds
// `snapshotVersion`/`freshness` to, and the projection spreads into the row's `git`).
function observationFor(dir, overrides = {}) {
  return {
    workspace: { root: dir, gitDir: `${dir}/.git`, commonDir: `${dir}/.git`,
      key: `${dir}/.git\u0000${dir}/.git`, incarnation: 'v2:11:22',
      filesystemFence: '7:11:7:22', linkedWorktreeVerified: true },
    checkout: { kind: 'branch', ref: 'refs/heads/main', branch: 'main', oid: OID_A },
    tracked: { state: 'known', dirtyPaths: 1 },
    integration: { state: 'known', baseRef: 'origin/main', patchUniqueCommits: 0, rawAhead: 0, mergeEffect: 'unchanged' },
    collectedAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}

// A previously observed foreground selection for `dir`, exactly the durable row the sweep
// reconciles against (so `refresh` takes the reconcile path, which is where the storm was).
function seededSelection(id, dir) {
  const result = reduceWorkspaceActivity(emptyState(id, 1), {
    eventId: `${id}:configured`, sessionId: id, sessionEpoch: 1, actorId: id, actorRole: 'foreground',
    sourceId: 'configured', sourceEpoch: '1', sourceSeq: null, activitySeq: 1,
    workspace: { key: `${dir}/.git\u0000${dir}/.git`, path: dir, incarnation: 'v2:11:22' },
    evidenceKind: 'configured', orderingKind: 'arrival-observed',
    observedAt: '2026-11-01T00:00:00.000Z', phase: 'configured', checkout: null,
  });
  assert.equal(result.accepted, true, result.reason);
  return result.state;
}

function runtimeHarness(options = {}) {
  const states = new Map();
  const changes = [];
  let clock = 1_000_000;
  let probeCount = 0;
  const observeWorkspace = options.observeWorkspace || (async ({ path: dir }) => {
    probeCount += 1;
    return observationFor(dir, { collectedAt: new Date(Date.UTC(2026, 10, 1, 0, 0, probeCount % 60)).toISOString() });
  });
  const runtime = createSessionWorkspaceTrackingRuntime({
    beginSessionWorkspaceEpoch: async (id) => {
      const prior = options.priorFor ? options.priorFor(id) : emptyState(id, 1);
      states.set(id, prior);
      return prior;
    },
    applySessionWorkspaceActivity: async (event) => {
      const result = reduceWorkspaceActivity(states.get(event.sessionId), event);
      states.set(event.sessionId, result.state);
      return result;
    },
    observeWorkspace,
    onChange: (session) => changes.push(session.id),
    now: () => clock,
  });
  return {
    runtime, changes,
    advance: (ms) => { clock += ms; },
    probes: () => probeCount,
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((next) => { resolve = next; });
  return { promise, resolve };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

// ── ────────────────────────────────────────────────────────────────────────────────────
// Two observations of the SAME git state that differ only in snapshotVersion/collectedAt: the
// second one calls onChange 0 times, installSnapshot returns false for it, and the newer
// observation is still the installed one.
test('a probe that moves only snapshotVersion/collectedAt is not a change', async () => {
  const dir = '/wt/ac1a';
  const session = { id: 's1', cwd: dir };
  const harness = runtimeHarness({ priorFor: (id) => seededSelection(id, dir) });
  const { runtime, changes } = harness;

  const first = await runtime.refresh(session);
  assert.equal(first.handled, true);
  assert.equal(first.changed, true, 'the first observation installs and notifies');
  assert.deepEqual(changes, ['s1'], 'exactly one notification for the first install');
  const installed = runtime.gitSnapshot(session);
  assert.equal(installed.snapshotVersion, 1);
  assert.equal(installed.collectedAt, '2026-11-01T00:00:01.000Z');

  // 30 s later the probe re-runs: a new snapshotVersion AND a new collectedAt, no other difference.
  harness.advance(30000);
  const second = await runtime.refresh(session);
  assert.equal(second.handled, true);
  assert.equal(second.changed, false, 'reconcile reports installSnapshot\'s false for a same-facts probe');
  assert.deepEqual(changes, ['s1'], 'onChange is NOT called for the second observation');
  const reinstalled = runtime.gitSnapshot(session);
  assert.equal(reinstalled.snapshotVersion, 2, 'the newer observation is still installed');
  assert.equal(reinstalled.collectedAt, '2026-11-01T00:00:02.000Z', 'collectedAt stays current for readers');
  assert.equal(installed.snapshotVersion, 1, 'the previously read snapshot object is untouched');
  assert.equal(harness.probes(), 2, 'the second observation really was a fresh probe');
});

// ── ────────────────────────────────────────────────────────────────────────────────────
// Changing tracked.dirtyPaths / checkout.oid / integration.rawAhead calls onChange exactly once
// each, and an unchanged probe in between calls it zero times.
test('each changed git fact notifies exactly once', async () => {
  const dir = '/wt/ac1b';
  const session = { id: 's1', cwd: dir };
  let facts = { dirtyPaths: 1, oid: OID_A, rawAhead: 0 };
  const harness = runtimeHarness({
    priorFor: (id) => seededSelection(id, dir),
    observeWorkspace: async ({ path }) => {
      const base = observationFor(path);
      return { ...base,
        checkout: { ...base.checkout, oid: facts.oid },
        tracked: { ...base.tracked, dirtyPaths: facts.dirtyPaths },
        integration: { ...base.integration, rawAhead: facts.rawAhead } };
    },
  });
  const { runtime, changes } = harness;
  await runtime.refresh(session);
  assert.deepEqual(changes, ['s1'], 'exactly one notification for the first install');

  const cases = [
    ['tracked.dirtyPaths', () => { facts = { ...facts, dirtyPaths: 2 }; }],
    ['checkout.oid', () => { facts = { ...facts, oid: OID_B }; }],
    ['integration.rawAhead', () => { facts = { ...facts, rawAhead: 3 }; }],
  ];
  for (const [label, mutate] of cases) {
    mutate();
    harness.advance(30000);
    const before = changes.length;
    const result = await runtime.refresh(session);
    assert.equal(result.changed, true, `${label}: a changed fact is a change`);
    assert.equal(changes.length, before + 1, `${label}: onChange is called exactly once more`);
  }

  // Nothing moved: the next probe notifies nobody.
  harness.advance(30000);
  const notified = changes.length;
  const quiet = await runtime.refresh(session);
  assert.equal(quiet.changed, false, 'an unchanged probe is not a change');
  assert.equal(changes.length, notified, 'an unchanged probe notifies nobody');
});

// An OLDER observation is still refused by the ordering fence (runtime.js:152).
// The two probe lanes (different integrationBaseRef => different probe-cache slots) both describe
// this session's workspace identity, so the fence — not the identity check — is what refuses.
test('an observation older than the installed one is still refused', async () => {
  const dir = '/wt/ac1b-fence';
  const session = { id: 's1', cwd: dir };
  const harness = runtimeHarness({ priorFor: (id) => seededSelection(id, dir) });
  const { runtime, changes } = harness;

  const laneA = await runtime.refresh(session, { integrationBaseRef: 'origin/main' });
  assert.equal(laneA.changed, true, 'the first observation installs');
  const versionA = runtime.gitSnapshot(session).snapshotVersion;
  assert.equal(changes.length, 1);

  const laneB = await runtime.refresh(session, { integrationBaseRef: '' });
  assert.equal(laneB.handled, true);
  const versionB = runtime.gitSnapshot(session).snapshotVersion;
  assert.ok(versionB > versionA, 'the second lane probed after the first');

  // Lane A still holds its cached, now OLDER observation and its clock has not expired.
  const older = await runtime.refresh(session, { integrationBaseRef: 'origin/main' });
  assert.equal(older.changed, false, 'the fence refuses an older observation');
  assert.equal(runtime.gitSnapshot(session).snapshotVersion, versionB, 'the newer observation stays installed');
  assert.equal(changes.length, 1, 'a refused observation never notifies');
});

// A freshness flip on its OWN notifies exactly once: the probe that resolves while a forced
// re-probe is queued behind it is reported `stale` (runtime.js:137).
test('a freshness flip alone notifies exactly once', async () => {
  const dir = '/wt/ac1b-freshness';
  const session = { id: 's1', cwd: dir };
  const gate = deferred();
  let hold = false;
  const harness = runtimeHarness({
    priorFor: (id) => seededSelection(id, dir),
    observeWorkspace: async ({ path }) => {
      if (hold) { hold = false; await gate.promise; }
      return observationFor(path);
    },
  });
  const { runtime, changes } = harness;
  await runtime.refresh(session);
  assert.deepEqual(changes, ['s1'], 'exactly one notification for the first install');
  assert.equal(runtime.gitSnapshot(session).freshness, 'fresh');

  hold = true;
  const held = runtime.refresh(session, { force: true });
  await flush();
  const joined = runtime.refresh(session, { force: true });
  await flush();
  gate.resolve();
  await Promise.all([held, joined]);

  assert.equal(runtime.gitSnapshot(session).freshness, 'stale', 'the joined probe is reported stale');
  assert.equal(changes.length, 2, 'the freshness flip notifies exactly once, not once per joiner');
});

// ── ──────────────────────────────────────────────────────────────────────────────────────
test('the broadcast memo key ignores snapshotVersion/collectedAt and follows git facts', () => {
  const selection = { workspaceKey: '/repo/.git\u0000/repo/.git', workspaceIncarnation: 'v2:11:22', path: '/repo' };
  const tracking = { sessionEpoch: 1, selectionVersion: 1, selection };
  const git = { workspaceKey: selection.workspaceKey, workspaceIncarnation: selection.workspaceIncarnation,
    freshness: 'fresh', state: 'known', checkoutProvenance: 'current-snapshot',
    snapshotVersion: 7, collectedAt: '2026-11-01T00:00:00.000Z',
    checkout: { kind: 'branch', branch: 'main', oid: OID_A }, tracked: { state: 'known', dirtyPaths: 1 } };
  const nextProbe = { ...git, snapshotVersion: 8, collectedAt: '2026-11-01T00:00:30.000Z' };
  const dirtier = { ...git, tracked: { state: 'known', dirtyPaths: 2 } };

  assert.equal(workspaceTrackingMemoSignature(tracking, git, null),
    workspaceTrackingMemoSignature(tracking, nextProbe, null),
    'the same facts memoize to the same key across probes');
  assert.notEqual(workspaceTrackingMemoSignature(tracking, git, null),
    workspaceTrackingMemoSignature(tracking, dirtier, null),
    'a changed git fact moves the memo key');
});

test('gitFactsSignature is a stable, sorted, order-preserving projection of the git facts', () => {
  assert.equal(gitFactsSignature(null), '', 'null has the empty signature');
  assert.equal(gitFactsSignature(undefined), '', 'undefined has the empty signature');
  assert.equal(gitFactsSignature('git'), '', 'a non-object has the empty signature');

  const a = { b: 1, a: [2, { z: 1, y: 2 }], nested: { q: null }, snapshotVersion: 1, collectedAt: 'x' };
  const b = { collectedAt: 'y', snapshotVersion: 9, nested: { q: null }, a: [2, { y: 2, z: 1 }], b: 1 };
  assert.equal(gitFactsSignature(a), gitFactsSignature(b), 'key order does not matter; the two excluded keys are dropped');
  assert.notEqual(gitFactsSignature(a), gitFactsSignature({ ...a, b: 2 }), 'any other field counts');
  assert.notEqual(gitFactsSignature({ x: [1, 2] }), gitFactsSignature({ x: [2, 1] }), 'arrays keep their order');
  assert.equal(gitFactsSignature({}), gitFactsSignature({ snapshotVersion: 3, collectedAt: null }));
});

// ── Meta-test: the measured storm ────────────────────────────────────────────────────────────
// 105 sessions, one sweep every 30 s of the injected clock, git facts unchanged. Before the fix
// every sweep notified all 105 sessions (3.5 onChange/s => the 1.65 MB broadcast per session);
// after it, the first install notifies each session exactly once and every later sweep is silent.
test('meta: 105 sessions observing unchanged git facts notify only on the first install', async () => {
  const COUNT = 105;
  const sessions = Array.from({ length: COUNT }, (_, i) => ({ id: `s${i}`, cwd: `/wt/${i}` }));
  const dirty = new Set();
  const states = new Map();
  const changes = [];
  let clock = 1_000_000;
  let probes = 0;
  const runtime = createSessionWorkspaceTrackingRuntime({
    beginSessionWorkspaceEpoch: async (id) => {
      const prior = seededSelection(id, `/wt/${id.slice(1)}`);
      states.set(id, prior);
      return prior;
    },
    applySessionWorkspaceActivity: async (event) => {
      const result = reduceWorkspaceActivity(states.get(event.sessionId), event);
      states.set(event.sessionId, result.state);
      return result;
    },
    observeWorkspace: async ({ path: dir }) => {
      probes += 1;
      const base = observationFor(dir, { collectedAt: new Date(Date.UTC(2026, 10, 1, 0, 0, probes % 60)).toISOString() });
      return dirty.has(dir) ? { ...base, tracked: { ...base.tracked, dirtyPaths: 2 } } : base;
    },
    onChange: (session) => changes.push(session.id),
    now: () => clock,
  });

  const sweep = async () => {
    const results = await Promise.all(sessions.map((session) => runtime.refresh(session)));
    return results;
  };

  // First install: exactly one notification per session.
  const firstSweep = await sweep();
  assert.equal(firstSweep.filter((result) => result.changed).length, COUNT);
  assert.equal(changes.length, COUNT, 'the first install notifies each session exactly once');
  assert.equal(new Set(changes).size, COUNT, 'every session is notified');
  changes.length = 0;
  const installedFirst = runtime.gitSnapshot(sessions[7]).snapshotVersion;

  // Ten more sweeps, 30 s apart, with unchanged git facts: silence.
  for (let step = 0; step < 10; step += 1) {
    clock += 30000;
    const results = await sweep();
    assert.equal(results.filter((result) => result.changed).length, 0, `sweep ${step + 1}: no observation counts as changed`);
    assert.equal(changes.length, 0, `sweep ${step + 1}: no broadcast`);
  }
  assert.equal(probes, COUNT * 11, 'every sweep really re-probed every session');
  assert.ok(runtime.gitSnapshot(sessions[7]).snapshotVersion > installedFirst,
    'the newest observation is still installed even when it is not a change');

  // One session's worktree goes dirty: exactly one more notification, and then silence again.
  dirty.add('/wt/7');
  clock += 30000;
  await sweep();
  assert.deepEqual(changes, ['s7'], 'only the session whose facts moved is notified');
  changes.length = 0;
  clock += 30000;
  await sweep();
  assert.deepEqual(changes, [], 'a settled worktree is silent again');
});
