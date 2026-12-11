'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createSessionWorkspaceTrackingRuntime } = require('../lib/session-workspace-tracking-runtime');
const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
function extract(name) {
  let start = source.indexOf(`function ${name}(`); assert.ok(start >= 0);
  if (source.slice(Math.max(0, start - 6), start) === 'async ') start -= 6;
  let params = 0; let open = -1;
  for (let i = source.indexOf('(', start); i < source.length; i += 1) {
    if (source[i] === '(') params += 1;
    if (source[i] === ')') params -= 1;
    if (params === 0 && source[i] === '{') { open = i; break; }
  }
  assert.ok(open >= 0); let depth = 0;
  for (let i = open; i < source.length; i += 1) { if (source[i] === '{') depth += 1; if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1); }
  throw new Error('unterminated');
}
function deferred() {
  let resolve;
  const promise = new Promise(next => { resolve = next; });
  return { promise, resolve };
}


test('cold payload skips synchronous resolver', () => {
  let calls = 0;
  const sandbox = {
    _sessionWorkspaceBindingCache: new Map(),
    _resolveSessionWorkspaceBinding: () => { calls += 1; },
  };
  vm.runInNewContext(`${extract('_sessionWorkspaceBindingPayload')}\nthis.payload = _sessionWorkspaceBindingPayload;`, sandbox);
  assert.equal(sandbox.payload({ id: 'cold' }, { allowColdRead: false }), null);
  assert.equal(calls, 0);
});

test('tracking runtime reserves activity order before a delayed older observation resolves', async () => {
  const pending = new Map();
  const newerStarted = deferred();
  const applied = [];
  const runtime = createSessionWorkspaceTrackingRuntime({
    beginSessionWorkspaceEpoch: async () => ({ sessionEpoch: 3, nextActivitySeq: 0 }),
    applySessionWorkspaceActivity: event => { applied.push(event); return { accepted: true, state: { selection: event.workspace } }; },
    observeWorkspace: ({ path: workspacePath }) => new Promise(resolve => {
      pending.set(workspacePath, resolve);
      if (workspacePath === '/b') newerStarted.resolve();
    }),
  });
  const session = { id: 's1' };
  const older = runtime.observe(session, { eventId: 'a', actorId: 'actor', actorRole: 'foreground', sourceId: 'source', sourceEpoch: 'one', sourceSeq: 1, path: '/a', evidenceKind: 'executor-cwd', orderingKind: 'source-start', phase: 'execution-start' });
  const newer = runtime.observe(session, { eventId: 'b', actorId: 'actor', actorRole: 'foreground', sourceId: 'source', sourceEpoch: 'one', sourceSeq: 2, path: '/b', evidenceKind: 'executor-cwd', orderingKind: 'source-start', phase: 'execution-start' });
  await newerStarted.promise;
  pending.get('/b')({ workspace: { key: 'b', incarnation: 'i-b', root: '/b' }, checkout: null });
  await newer;
  pending.get('/a')({ workspace: { key: 'a', incarnation: 'i-a', root: '/a' }, checkout: null });
  await older;
  assert.deepEqual(applied.map(event => [event.workspace.key, event.activitySeq]), [['b', 2], ['a', 1]]);
});

const { emptyState, reduceWorkspaceActivity } = require('../lib/session-workspace-activity');

function trackingInput(id, dir, extra = {}) {
  return { eventId: id, actorId: 'foreground', actorRole: 'foreground', sourceId: 'source',
    sourceEpoch: 'one', sourceSeq: null, path: dir, evidenceKind: 'executor-cwd',
    orderingKind: 'completion-observed', phase: 'execution-completed', ...extra };
}

function workspaceObservation(dir) {
  return { workspace: { key: dir, incarnation: 'one', root: dir },
    checkout: { kind: 'branch', branch: dir.slice(1), ref: `refs/heads/${dir.slice(1)}`, oid: 'a'.repeat(40) },
    tracked: { state: 'known', dirtyPaths: 1 },
    integration: { state: 'known', patchUniqueCommits: 0, rawAhead: 0, mergeEffect: 'unchanged' },
    collectedAt: '2026-10-07T00:00:00.000Z' };
}

function trackingHarness(options = {}) {
  let stored = options.prior || emptyState('s1', 1);
  const applied = [];
  const runtime = createSessionWorkspaceTrackingRuntime({
    beginSessionWorkspaceEpoch: options.begin || (async () => stored),
    applySessionWorkspaceActivity: async (event) => {
      const result = reduceWorkspaceActivity(stored, event);
      stored = result.state;
      applied.push(event);
      return result;
    },
    observeWorkspace: options.observe || (async ({ path: dir }) => workspaceObservation(dir)),
    isCurrentSession: options.isCurrentSession,
    now: options.now || (() => 1000),
  });
  return { runtime, applied, stored: () => stored };
}

test('tracking reconciliation hydrates a persisted selection and never changes activity recency', async () => {
  const prior = reduceWorkspaceActivity(emptyState('s1', 1), {
    ...trackingInput('prior', '/b'), sessionId: 's1', sessionEpoch: 1, activitySeq: 7,
    workspace: { key: '/b', path: '/b', incarnation: 'one' }, evidenceKind: 'executor-cwd',
    observedAt: '2026-10-01T00:00:00Z',
  }).state;
  const { runtime, applied } = trackingHarness({ prior });
  const session = { id: 's1', cwd: '/a' };
  await runtime.refresh(session);
  assert.equal(runtime.snapshot(session).selection.path, '/b');
  assert.equal(runtime.snapshot(session).selection.activitySeq, 7);
  assert.equal(runtime.snapshot(session).selection.observedAt, '2026-10-01T00:00:00Z');
  assert.equal(runtime.gitSnapshot(session).workspaceKey, '/b');
  assert.equal(applied.length, 0);
});

test('tracking observes file parents and worker observations preserve the foreground snapshot', async () => {
  const visited = [];
  const { runtime } = trackingHarness({ observe: async ({ path: dir }) => { visited.push(dir); return workspaceObservation(dir); } });
  const session = { id: 's1', cwd: '/launch' };
  await runtime.observe(session, trackingInput('file', '/b/file.js', { pathKind: 'file' }));
  await runtime.observe(session, trackingInput('worker', '/c', { actorRole: 'worker', actorId: 'worker', sourceId: 'worker' }));
  assert.deepEqual(visited, ['/b', '/c']);
  assert.equal(runtime.snapshot(session).selection.workspaceKey, '/b');
  assert.equal(runtime.gitSnapshot(session).workspaceKey, '/b');
  assert.equal(session.cwd, '/launch');
});

test('tracking shares an in-flight observation and marks failed reconciliation stale', async () => {
  const started = deferred(); const finish = deferred();
  let calls = 0; let fail = false;
  const { runtime } = trackingHarness({ observe: async ({ path: dir }) => {
    calls += 1; started.resolve();
    if (fail) throw Object.assign(new Error('worker unavailable'), { code: 'WORKER_UNAVAILABLE' });
    await finish.promise; return workspaceObservation(dir);
  } });
  const session = { id: 's1', cwd: '/b' };
  const first = runtime.observe(session, trackingInput('first', '/b'));
  const second = runtime.observe(session, trackingInput('second', '/b'));
  await started.promise; finish.resolve(); await Promise.all([first, second]);
  assert.equal(calls, 1);
  fail = true;
  await runtime.refresh(session, { force: true });
  assert.equal(runtime.gitSnapshot(session).freshness, 'stale');
  assert.equal(runtime.snapshot(session).selection.path, '/b');
});

test('tracking retries failed initialization and fences replaced session objects', async () => {
  let begins = 0; let current = true;
  const { runtime } = trackingHarness({
    begin: async () => { if (++begins === 1) throw new Error('owner temporarily unavailable'); return emptyState('s1', 1); },
    isCurrentSession: () => current,
  });
  const session = { id: 's1', cwd: '/a' };
  await assert.rejects(runtime.observe(session, trackingInput('first', '/a')), /owner temporarily/);
  await runtime.observe(session, trackingInput('second', '/a'));
  current = false;
  const result = await runtime.observe(session, trackingInput('third', '/b'));
  assert.equal(result.accepted, false);
  assert.equal(runtime.snapshot(session).selection.path, '/a');
});

// ── Reconciliation revalidates the hydrated durable identity through the owner CAS BEFORE
// installing any Git snapshot, and every failure publishes a finite terminal state. Before the
// repair, installSnapshot's exact four-field comparison refused the fresh observation of the
// same checkout and returned `{handled:true,changed:false}` with a null snapshot — the client
// stayed on `checking` forever.
const Database = require('better-sqlite3');
const { createSessionWorkspaceActivityStore } = require('../lib/storage/session-workspace-activity-store');
const { projectSessionWorkspaceTracking, workspaceTrackingCompatibility } = require('../lib/session-workspace-projection');
const clientTracking = require('../public/js/session-workspace-tracking');
const workspaceActivity = require('@memda/shared/storage/session-workspace-activity');

// Canonical workspace key: `commonDir` NUL `gitDir` (both are /repo/.git for this checkout).
const REPO_KEY = '/repo/.git\u0000/repo/.git';
const LEGACY_IDENTITY = '16777234:3554154422:16777234:3554154424';
const STABLE_IDENTITY = 'v2:3554154422:3554154424';

function persistentStore() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE session_workspace_activity (
    session_id TEXT PRIMARY KEY, session_epoch INTEGER NOT NULL,
    state_json TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  const store = createSessionWorkspaceActivityStore(() => db);
  store.beginSessionWorkspaceEpoch('s1');
  const seeded = store.applySessionWorkspaceActivity({
    eventId: 'legacy-configured', sessionId: 's1', sessionEpoch: 1, actorId: 's1', actorRole: 'foreground',
    sourceId: 'configured', sourceEpoch: '1', sourceSeq: null, activitySeq: 1,
    workspace: { key: REPO_KEY, path: '/repo', incarnation: LEGACY_IDENTITY },
    evidenceKind: 'configured', orderingKind: 'arrival-observed',
    observedAt: '2026-10-07T20:45:08.593Z', phase: 'configured',
    checkout: { kind: 'branch', ref: 'refs/heads/feature/usage-detail', branch: 'feature/usage-detail', oid: 'a'.repeat(40) },
  });
  assert.equal(seeded.accepted, true, seeded.reason);
  return { db, store };
}

function observedWorkspace(overrides = {}) {
  return { workspace: { root: '/repo', gitDir: '/repo/.git', commonDir: '/repo/.git', key: REPO_KEY,
    incarnation: STABLE_IDENTITY, filesystemFence: '16777233:3554154422:16777233:3554154424',
    linkedWorktreeVerified: true, ...overrides.workspace },
  checkout: overrides.checkout === undefined
    ? { kind: 'branch', ref: 'refs/heads/feature/provider-history', branch: 'feature/provider-history', oid: 'b'.repeat(40) }
    : overrides.checkout,
  tracked: { state: 'known', dirtyPaths: 2, staged: 1, unstaged: 1, conflicts: 0 },
  integration: { state: 'known', baseRef: 'origin/main', patchUniqueCommits: 3, rawBehind: 0, rawAhead: 3, mergeEffect: 'changes' },
  collectedAt: '2026-10-14T18:39:24.161Z' };
}

// The observation must describe the directory it was asked about; a replacement checkout
// therefore reports its own canonical key, inode pair and generation.
function observationFor(dir) {
  if (dir === '/repo') return observedWorkspace();
  const gitDir = '/repo/.git/worktrees' + dir;
  return { ...observedWorkspace(),
    workspace: { root: dir, gitDir, commonDir: '/repo/.git', key: `/repo/.git\u0000${gitDir}`,
      incarnation: 'v2:700:800', filesystemFence: '16777233:700:16777233:800', linkedWorktreeVerified: true },
    checkout: { kind: 'branch', ref: 'refs/heads/second', branch: 'second', oid: 'd'.repeat(40) } };
}

function persistentHarness(options = {}) {
  const { db, store } = persistentStore();
  const changes = [];
  const errors = [];
  // Every owner invocation is counted: a record refused for lost provider attribution must reach
  // the owner action ZERO times.
  const applies = [];
  const runtime = createSessionWorkspaceTrackingRuntime({
    beginSessionWorkspaceEpoch: options.beginSessionWorkspaceEpoch || ((id) => store.beginSessionWorkspaceEpoch(id)),
    applySessionWorkspaceActivity: (event) => { applies.push(event); return store.applySessionWorkspaceActivity(event); },
    revalidateSessionWorkspaceSelection: (input) => store.revalidateSessionWorkspaceSelection(input),
    bindSessionWorkspaceActivitySource: (input, bindOptions) => store.bindSessionWorkspaceActivitySource(input, bindOptions),
    isCurrentNativeActivity: options.isCurrentNativeActivity,
    observeWorkspace: options.observeWorkspace || (async ({ path: dir }) => observationFor(dir)),
    isCurrentSession: options.isCurrentSession,
    onChange: () => changes.push(1),
    onError: (_session, error) => errors.push(error.code),
    now: options.now || (() => 1000),
  });
  return { db, store, runtime, changes, errors, applies };
}

test('tracking refresh revalidates a hydrated legacy identity through the owner CAS and installs the fresh snapshot', async () => {
  const { db, store, runtime, changes } = persistentHarness();
  const session = { id: 's1', cwd: '/repo' };
  const result = await runtime.refresh(session, { force: true });
  assert.equal(result.handled, true);
  assert.equal(result.changed, true);
  const tracking = runtime.snapshot(session);
  assert.equal(tracking.selection.workspaceIncarnation, STABLE_IDENTITY, 'the durable identity converts to v2');
  assert.equal(tracking.selectionVersion, 2, 'the conversion increments selectionVersion exactly once');
  assert.equal(tracking.selection.activitySeq, 1, 'activity order is untouched by reconciliation');
  assert.equal(tracking.selection.observedAt, '2026-10-07T20:45:08.593Z');
  assert.equal(tracking.selection.lastActivityCheckout.branch, 'feature/usage-detail');
  assert.equal(runtime.gitSnapshot(session).workspaceIncarnation, STABLE_IDENTITY);
  assert.equal(runtime.gitSnapshot(session).errorCode, undefined);
  assert.equal(store.readSessionWorkspaceTracking('s1').selection.workspaceIncarnation, STABLE_IDENTITY, 'the owner row is committed');
  assert.ok(changes.length >= 1, 'onChange fires for a reconciliation that moved the row');
  const projected = projectSessionWorkspaceTracking(tracking, runtime.gitSnapshot(session));
  assert.equal(projected.git.state, 'known');
  assert.equal(projected.git.errorCode, null);
  assert.equal(projected.git.checkoutProvenance, 'current-snapshot');
  const compat = workspaceTrackingCompatibility(projected);
  assert.equal(compat.branch, 'feature/provider-history');
  assert.equal(compat.binding.currentRuntime, true);
  assert.equal(compat.status.trackedDirtyFiles, 2);
  assert.equal(compat.status.unmergedCommits, 3, 'counts come from the matching snapshot only');
  // A second refresh is idempotent: no further selection version and no fabricated activity.
  const before = store.readSessionWorkspaceTracking('s1');
  await runtime.refresh(session, { force: true });
  const after = store.readSessionWorkspaceTracking('s1');
  assert.equal(after.selectionVersion, before.selectionVersion);
  assert.equal(after.nextActivitySeq, before.nextActivitySeq);
  assert.deepEqual(after.history, before.history);
  db.close();
});

test('tracking refresh refuses a replaced workspace identity into a finite terminal state', async () => {
  const replacement = observedWorkspace({
    checkout: { kind: 'branch', ref: 'refs/heads/other', branch: 'other', oid: 'c'.repeat(40) },
  });
  replacement.workspace = { ...replacement.workspace, incarnation: 'v2:3554154422:9999999999',
    filesystemFence: '16777233:3554154422:16777233:9999999999' };
  const { db, store, runtime, changes, errors } = persistentHarness({ observeWorkspace: async () => replacement });
  const session = { id: 's1', cwd: '/repo' };
  await runtime.refresh(session, { force: true });
  const snapshot = runtime.gitSnapshot(session);
  assert.equal(snapshot.errorCode, 'WORKSPACE_IDENTITY_CHANGED');
  assert.equal(snapshot.workspaceIncarnation, 'v2:3554154422:9999999999', 'the refusal records the verified identity');
  assert.equal(runtime.snapshot(session).selection.workspaceIncarnation, LEGACY_IDENTITY, 'the durable selector is never rebound');
  // Selection coordination: the raw mismatched snapshot names the exact selector tuple it refused, so a
  // terminal refusal for A can never be presented against a newer selection B.
  assert.deepEqual(snapshot.refusedSelection, {
    sessionEpoch: runtime.snapshot(session).sessionEpoch,
    selectionVersion: runtime.snapshot(session).selectionVersion,
    workspaceKey: runtime.snapshot(session).selection.workspaceKey,
    workspaceIncarnation: runtime.snapshot(session).selection.workspaceIncarnation,
  });
  assert.equal(snapshot.refusedSelection.workspaceIncarnation, LEGACY_IDENTITY);
  assert.equal(store.readSessionWorkspaceTracking('s1').selection.workspaceIncarnation, LEGACY_IDENTITY);
  assert.equal(store.readSessionWorkspaceTracking('s1').selectionVersion, 1);
  assert.deepEqual(errors, ['WORKSPACE_IDENTITY_CHANGED'], 'one bounded diagnostic for the disposition');
  const projected = projectSessionWorkspaceTracking(runtime.snapshot(session), snapshot);
  assert.equal(projected.git.state, 'unavailable');
  assert.equal(projected.git.checkoutProvenance, 'unavailable');
  const compat = workspaceTrackingCompatibility(projected);
  assert.equal(compat.branch, '', 'the previous checkout is not presented as current');
  assert.equal(compat.binding.currentRuntime, false);
  assert.equal(compat.status.trackedDirtyFiles, null);
  assert.equal(compat.status.unmergedCommits, null);
  // A repeated identical disposition is coalesced rather than re-notified.
  const notified = changes.length;
  await runtime.refresh(session, { force: true });
  assert.equal(changes.length, notified);
  assert.deepEqual(errors, ['WORKSPACE_IDENTITY_CHANGED']);
  db.close();
});

test('tracking refresh publishes a bounded unknown state when the probe fails, never indefinite checking', async () => {
  const { db, runtime, errors } = persistentHarness({
    observeWorkspace: async () => { throw Object.assign(new Error('worktree worker unavailable'), { code: 'WORKER_UNAVAILABLE' }); },
  });
  const session = { id: 's1', cwd: '/repo' };
  await runtime.refresh(session, { force: true });
  const snapshot = runtime.gitSnapshot(session);
  assert.equal(snapshot.errorCode, 'WORKSPACE_PROBE_FAILED', 'a raw worker code is normalized onto the closed set');
  assert.equal(snapshot.freshness, 'stale');
  assert.deepEqual(errors, ['WORKSPACE_PROBE_FAILED']);
  const projected = projectSessionWorkspaceTracking(runtime.snapshot(session), snapshot);
  assert.notEqual(projected.git.state, 'checking', 'a failed probe terminates in a finite state');
  assert.equal(projected.git.checkoutProvenance, 'unavailable');
  db.close();
});

// A cwd that EXISTS but is not inside a git work tree is a FACT about the workspace, not a probe
// failure: git exits 128 with `fatal: not a git repository (or any of the parent directories): .git`
// (git-utils.js#_wrapGitError copies stderr into `.message`; the worker preserves it). It must be
// published as `vcs:false`/state `none` with NO diagnostic, and render NO branch chip — while a real
// probe failure keeps `WORKSPACE_PROBE_FAILED` and its diagnostic.
test('tracking refresh classifies a non-git cwd as a fact with no chip and no probe-failure diagnostic', async () => {
  const { db, runtime, changes, errors } = persistentHarness({
    observeWorkspace: async () => {
      throw Object.assign(new Error('fatal: not a git repository (or any of the parent directories): .git'), { code: 128 });
    },
  });
  const session = { id: 's1', cwd: '/plain-dir' };
  await runtime.refresh(session, { force: true });
  const snapshot = runtime.gitSnapshot(session);
  assert.equal(snapshot.vcs, false, 'the non-git cwd is recorded as a fact, not a failure');
  assert.equal(snapshot.state, 'none');
  assert.equal(snapshot.errorCode, null, 'a non-git cwd carries no error code');
  assert.deepEqual(errors, [], 'no workspace-tracking-unavailable diagnostic is recorded');
  assert.ok(changes.length >= 1, 'the transition to vcs:false is broadcast');
  const projected = projectSessionWorkspaceTracking(runtime.snapshot(session), snapshot);
  assert.equal(projected.git.state, 'none');
  assert.equal(projected.git.errorCode, null);
  const compat = workspaceTrackingCompatibility(projected);
  assert.equal(compat.branch, '', 'no branch is presented for a non-git cwd');
  assert.equal(compat.status.state, 'none');
  // End-to-end through the client presenter/chip renderer: no chip at all (empty ref/display).
  const view = clientTracking.present(projected);
  assert.equal(view.branch.kind, 'none');
  assert.equal(view.branch.ref, '');
  assert.equal(view.branch.display, '');
  assert.equal(view.state, 'none');
  const renderBadge = (branch) => (branch ? `<span class="branch-badge">${branch}</span>` : '');
  assert.equal(clientTracking.branchBadgeHtml(projected, '☍', renderBadge), '', 'the sidebar chip is suppressed');
  // A repeated non-git disposition is coalesced: no second broadcast, still no diagnostic.
  const notified = changes.length;
  await runtime.refresh(session, { force: true });
  assert.equal(changes.length, notified, 'a repeated non-git disposition is coalesced');
  assert.deepEqual(errors, []);
  db.close();
});

test('tracking refresh keeps a genuine probe failure on WORKSPACE_PROBE_FAILED with its diagnostic and chip', async () => {
  const { db, runtime, changes, errors } = persistentHarness({
    observeWorkspace: async () => { throw Object.assign(new Error('worktree worker unavailable'), { code: 'WORKER_UNAVAILABLE' }); },
  });
  const session = { id: 's1', cwd: '/repo' };
  await runtime.refresh(session, { force: true });
  const snapshot = runtime.gitSnapshot(session);
  assert.equal(snapshot.errorCode, 'WORKSPACE_PROBE_FAILED', 'a raw worker code is still normalized onto the closed set');
  assert.notEqual(snapshot.vcs, false, 'a real failure is never classified as a non-git fact');
  assert.deepEqual(errors, ['WORKSPACE_PROBE_FAILED'], 'a real failure still records exactly one diagnostic');
  assert.ok(changes.length >= 1);
  const projected = projectSessionWorkspaceTracking(runtime.snapshot(session), snapshot);
  assert.equal(projected.git.state, 'unknown');
  const view = clientTracking.present(projected);
  assert.equal(view.branch.kind, 'unknown', 'a real failure keeps the unknown chip');
  assert.notEqual(clientTracking.branchBadgeHtml(projected, '☍',
    (branch) => `<span class="branch-badge">${branch}</span>`), '', 'a real failure still renders a chip');
  db.close();
});

// Failure path of publishNoRepository: with NO selection to key the fact to (a fresh session whose
// first observation is the non-git cwd), the helper is a no-op — and it must still record NO
// diagnostic, because "not a git repository" is a fact however it is reached.
test('tracking refresh records no diagnostic for a non-git cwd that has no selection to key', async () => {
  const errors = [];
  const runtime = createSessionWorkspaceTrackingRuntime({
    beginSessionWorkspaceEpoch: async () => emptyState('s1', 1),
    applySessionWorkspaceActivity: async () => ({ accepted: false, reason: 'not_attributable' }),
    observeWorkspace: async () => {
      throw Object.assign(new Error('fatal: not a git repository (or any of the parent directories): .git'), { code: 128 });
    },
    onError: (_session, error) => errors.push(error.code),
    now: () => 1000,
  });
  const session = { id: 's1', cwd: '/plain-dir' };
  const result = await runtime.refresh(session);
  assert.equal(result.handled, false, 'with no selection there is nothing to publish');
  assert.equal(runtime.gitSnapshot(session), null, 'no snapshot is invented without a selection');
  assert.deepEqual(errors, [], 'a non-git cwd records no probe-failure diagnostic even with no selection');
});

test('tracking refresh maps a Git identity failure onto the closed error-code set', async () => {
  const { db, runtime } = persistentHarness({
    observeWorkspace: async () => { throw Object.assign(new Error('administrative directory is not registered'), { code: 'GIT_OBSERVATION_IDENTITY_UNVERIFIED' }); },
  });
  const session = { id: 's1', cwd: '/repo' };
  await runtime.refresh(session, { force: true });
  assert.equal(runtime.gitSnapshot(session).errorCode, 'WORKSPACE_IDENTITY_CHANGED');
  assert.equal(projectSessionWorkspaceTracking(runtime.snapshot(session), runtime.gitSnapshot(session)).git.state, 'unavailable');
  db.close();
});

test('tracking runtime exposes the owner-authorized source binder and never fabricates a generation', async () => {
  const { db, store, runtime } = persistentHarness();
  assert.equal(typeof runtime.bindSource, 'function');
  const bound = await runtime.bindSource({ sessionId: 's1', sessionEpoch: 1, sourceId: 'codex:s1', sourceFingerprint: 'fp-1' });
  assert.equal(bound.accepted, true);
  assert.match(bound.sourceEpoch, /^[0-9a-f-]{36}$/);
  assert.equal(store.readSessionWorkspaceTracking('s1').sourceBindings['codex:s1'].epoch, bound.sourceEpoch);
  assert.equal(store.readSessionWorkspaceTracking('s1').nextActivitySeq, 1, 'binding records no activity');
  const bare = createSessionWorkspaceTrackingRuntime({
    beginSessionWorkspaceEpoch: async () => ({ sessionEpoch: 1, nextActivitySeq: 0 }),
    applySessionWorkspaceActivity: () => ({ accepted: true, state: null }),
    observeWorkspace: async () => observedWorkspace(),
  });
  assert.equal(bare.bindSource, null, 'no owner binder injected means no generation can be invented');
  db.close();
});

test('tracking refresh publishes nothing for a probe whose selection was superseded while revalidation was in flight', async () => {
  const { db, store } = persistentStore();
  const started = deferred();
  const gate = deferred();
  const changes = [];
  const runtime = createSessionWorkspaceTrackingRuntime({
    beginSessionWorkspaceEpoch: (id) => store.beginSessionWorkspaceEpoch(id),
    applySessionWorkspaceActivity: (event) => store.applySessionWorkspaceActivity(event),
    revalidateSessionWorkspaceSelection: async (input) => {
      started.resolve();
      await gate.promise;
      return store.revalidateSessionWorkspaceSelection(input);
    },
    observeWorkspace: async ({ path: dir }) => observationFor(dir),
    onChange: () => changes.push(1),
    now: () => 1000,
  });
  const session = { id: 's1', cwd: '/repo' };
  const refresh = runtime.refresh(session, { force: true });
  await started.promise;
  // A newer execution lands while the older revalidation is awaiting the owner; the in-flight
  // probe must not publish a refusal for the superseded selection.
  const epoch = store.readSessionWorkspaceTracking('s1').sessionEpoch;
  const newer = store.applySessionWorkspaceActivity({
    eventId: 'newer', sessionId: 's1', sessionEpoch: epoch, actorId: 'foreground', actorRole: 'foreground',
    sourceId: 'codex:s1', sourceEpoch: 'g1', sourceSeq: 9, activitySeq: 9,
    workspace: { key: '/repo-b\u0000/repo-b/.git', path: '/repo-b', incarnation: 'v2:700:800' },
    evidenceKind: 'executor-cwd', orderingKind: 'completion-observed',
    observedAt: '2026-10-14T18:39:24.161Z', phase: 'execution-completed', checkout: null,
  });
  assert.equal(newer.accepted, true, newer.reason);
  gate.resolve();
  const result = await refresh;
  assert.equal(result.handled, true);
  assert.equal(result.changed, false, 'a superseded probe publishes no snapshot');
  const snapshot = runtime.gitSnapshot(session);
  assert.ok(!snapshot || snapshot.errorCode === undefined, 'a superseded probe never publishes an identity refusal');
  assert.equal(runtime.snapshot(session).selection.workspaceKey, '/repo-b\u0000/repo-b/.git', 'the newer selection is adopted');
  assert.equal(runtime.snapshot(session).selectionVersion, newer.state.selectionVersion);
  assert.equal(store.readSessionWorkspaceTracking('s1').selection.workspaceKey, '/repo-b\u0000/repo-b/.git');
  assert.equal(store.readSessionWorkspaceTracking('s1').selectionVersion, newer.state.selectionVersion);
  assert.deepEqual(changes, [], 'no reconciliation notification is emitted for a superseded probe');
  db.close();
});

test('projection scopes checkout provenance and never joins another workspace count', () => {
  const selection = { workspaceKey: REPO_KEY, workspaceIncarnation: STABLE_IDENTITY, path: '/repo',
    phase: 'execution-completed', evidence: 'executor-cwd', observedAt: '2026-10-07T20:45:08.593Z',
    lastActivityCheckout: { kind: 'branch', branch: 'observed-earlier', ref: 'refs/heads/observed-earlier', oid: 'e'.repeat(40) } };
  const tracking = { sessionEpoch: 1, selectionVersion: 1, selection, history: [] };
  // Selection coordination: a refusal snapshot must name the exact selector tuple it refused, so the
  // projection can prove the refusal belongs to the CURRENT selection before presenting it.
  const currentRefusal = { sessionEpoch: 1, selectionVersion: 1, workspaceKey: REPO_KEY, workspaceIncarnation: STABLE_IDENTITY };
  // No snapshot for the selected version: an explicit pending state, no counts.
  let projected = projectSessionWorkspaceTracking(tracking, null);
  assert.equal(projected.git.state, 'checking', 'checking iff a probe for the selected version is pending');
  assert.equal(projected.git.checkoutProvenance, 'last-observed', 'a validated v2 selection may show its last observation');
  assert.equal(workspaceTrackingCompatibility(projected).binding.currentRuntime, false);
  assert.equal(workspaceTrackingCompatibility(projected).status.trackedDirtyFiles, null);
  // An UNVALIDATED legacy selection never presents its old checkout, even while pending.
  const unvalidated = projectSessionWorkspaceTracking({ ...tracking,
    selection: { ...selection, workspaceIncarnation: LEGACY_IDENTITY } }, null);
  assert.equal(unvalidated.git.checkoutProvenance, 'unavailable');
  assert.equal(workspaceTrackingCompatibility(unvalidated).branch, '');
  // A snapshot from ANOTHER workspace is a pending observation, never its branch or counts.
  projected = projectSessionWorkspaceTracking(tracking, { workspaceKey: '/other\0/other/.git',
    workspaceIncarnation: 'v2:5:6', freshness: 'fresh', checkout: { kind: 'branch', branch: 'other' },
    tracked: { state: 'known', dirtyPaths: 9 }, integration: { state: 'known', patchUniqueCommits: 4 } });
  assert.equal(projected.git.state, 'checking', 'a snapshot for another workspace is not this version\'s observation');
  assert.equal(projected.git.checkoutProvenance, 'last-observed',
    'the selected version may still show ITS validated last observation, labelled');
  let compat = workspaceTrackingCompatibility(projected);
  assert.equal(compat.branch, 'observed-earlier', 'the other workspace branch is never adopted');
  assert.notEqual(compat.branch, 'other', 'A\'s branch never appears for B');
  assert.equal(compat.binding.currentRuntime, false);
  assert.equal(compat.status.trackedDirtyFiles, null, 'the other workspace counts are never joined');
  assert.equal(compat.status.unmergedCommits, null);
  // A validated last-observed checkout for this identity is labelled, not presented as current.
  projected = projectSessionWorkspaceTracking(tracking, { workspaceKey: REPO_KEY, workspaceIncarnation: STABLE_IDENTITY,
    freshness: 'stale', state: 'unknown', errorCode: 'WORKSPACE_PROBE_FAILED',
    checkout: { kind: 'branch', branch: 'observed-earlier' }, tracked: { state: 'known', dirtyPaths: 4 } });
  assert.equal(projected.git.state, 'unknown');
  assert.equal(projected.git.checkoutProvenance, 'last-observed');
  compat = workspaceTrackingCompatibility(projected);
  assert.equal(compat.branch, 'observed-earlier');
  assert.equal(compat.binding.checkoutProvenance, 'last-observed');
  assert.equal(compat.binding.currentRuntime, false);
  assert.equal(compat.status.trackedDirtyFiles, null, 'a stale snapshot never claims current counts');
  assert.equal(compat.status.unmergedCommits, null);
  // An identity refusal withholds the branch and every count, and keeps the refused identity.
  projected = projectSessionWorkspaceTracking(tracking, { workspaceKey: REPO_KEY, workspaceIncarnation: 'v2:9:9',
    state: 'unavailable', freshness: 'stale', errorCode: 'WORKSPACE_IDENTITY_CHANGED',
    refusedSelection: currentRefusal });
  assert.equal(projected.git.state, 'unavailable');
  assert.equal(projected.git.checkoutProvenance, 'unavailable');
  assert.equal(projected.workspaceKey, REPO_KEY, 'the refusal is keyed to the selection it refused');
  compat = workspaceTrackingCompatibility(projected);
  assert.equal(compat.branch, '');
  assert.equal(compat.binding.checkoutProvenance, 'unavailable');
  assert.equal(compat.status.trackedDirtyFiles, null);
  assert.equal(compat.status.unmergedCommits, null);
  // An UNAVAILABLE identity code is stronger than a stale checkout: even when the snapshot's
  // key/incarnation happen to match the selection, the refusal clears the checkout.
  projected = projectSessionWorkspaceTracking(tracking, { workspaceKey: REPO_KEY, workspaceIncarnation: STABLE_IDENTITY,
    state: 'unavailable', freshness: 'stale', errorCode: 'WORKSPACE_IDENTITY_CHANGED',
    refusedSelection: currentRefusal,
    checkout: { kind: 'branch', branch: 'must-not-surface' }, tracked: { state: 'known', dirtyPaths: 7 } });
  assert.equal(projected.git.state, 'unavailable');
  assert.equal(projected.git.checkoutProvenance, 'unavailable');
  compat = workspaceTrackingCompatibility(projected);
  assert.equal(compat.branch, '', 'the refused checkout branch never surfaces');
  assert.equal(compat.binding.currentRuntime, false);
  assert.equal(compat.binding.checkoutProvenance, 'unavailable');
  assert.equal(compat.binding.isMain, false);
  assert.equal(compat.status.trackedDirtyFiles, null);
  assert.equal(compat.status.unmergedCommits, null);
  // The current-snapshot path keeps the pre-existing binding fields, `isMain` included.
  const current = projectSessionWorkspaceTracking(tracking, { workspaceKey: REPO_KEY, workspaceIncarnation: STABLE_IDENTITY,
    freshness: 'fresh', checkout: { kind: 'branch', branch: 'main' },
    tracked: { state: 'known', dirtyPaths: 0 }, integration: { state: 'known', baseRef: 'refs/heads/main', patchUniqueCommits: 0, rawAhead: 1, mergeEffect: 'changes' } });
  const currentCompat = workspaceTrackingCompatibility(current);
  assert.ok(Object.prototype.hasOwnProperty.call(currentCompat.binding, 'isMain'), 'binding.isMain is preserved');
  assert.equal(currentCompat.binding.isMain, true);
  assert.equal(currentCompat.binding.currentRuntime, true);
  assert.equal(currentCompat.status.state, 'observed');
  // A configured selection keeps its configured launch checkout, scoped and never current.
  const configured = projectSessionWorkspaceTracking({ ...tracking,
    selection: { ...selection, phase: 'configured', lastActivityCheckout: { kind: 'branch', branch: 'launch-context' } } }, null);
  assert.equal(configured.git.state, 'checking');
  const configuredCompat = workspaceTrackingCompatibility(configured);
  assert.equal(configuredCompat.binding.checkoutProvenance, 'configured');
  assert.equal(configuredCompat.branch, 'launch-context');
  assert.equal(configuredCompat.binding.currentRuntime, false);
});
// ── The native workspace-activity delivery path.
//
// The provider source generation is OWNER-allocated: the stream and the record can never supply
// one, a reader-observed reset allocates exactly one new generation, and a late record from a
// retired generation is refused rather than rebound as current. `identityVerified` and the reader
// fence (`readerId`/`resetSerial`) are the caller's proof that the bytes belong to this session's
// canonical transcript.
const READER_ID = 'reader-1';
const SOURCE_PATH = '/repo/.codex/rollout.jsonl';

function nativeDelivery(deps) {
  const { runtime } = deps;
  const session = { id: 's1', cwd: '/repo' };
  return {
    session,
    delivery: (n, extra = {}) => runtime.observeNativeActivity(session, {
      eventId: `codex:record:exec-${n}:execution-completed`,
      actorId: 'codex:record', actorRole: 'foreground',
      sourceId: 'codex:record', sourceFingerprint: `fp-${extra.fingerprint || 1}`,
      sourceResetReason: extra.resetReason || null,
      // The production server ALWAYS forwards the caller's narrow provider thread; a fixture that
      // omits it is a non-native shape and would (correctly) bypass the runtime's relink guard.
      providerSessionId: 'codex:record',
      sourceFilePath: SOURCE_PATH,
      identityVerified: true,
      readerId: extra.readerId || READER_ID,
      resetSerial: extra.resetSerial === undefined ? 0 : extra.resetSerial,
      path: `/repo/nested-${n}`, evidenceKind: 'executor-cwd',
      orderingKind: 'completion-observed', phase: 'execution-completed', sourceSeq: n,
      observedAt: '2026-10-14T18:39:24.161Z',
      ...(extra.sourceEpoch !== undefined ? { sourceEpoch: extra.sourceEpoch } : {}),
    }),
  };
}

test('native activity binds its source through the owner and fences a retired generation', async () => {
  const { db, store, runtime } = persistentHarness();
  const { delivery, session } = nativeDelivery({ runtime });
  assert.equal(typeof runtime.observeNativeActivity, 'function');

  // The harness seeds one durable configured activity, so capture the baseline rather than
  // assuming an empty history — existing durable state is never reset by this path.
  const before = store.readSessionWorkspaceTracking('s1').nextActivitySeq;
  const bindAlone = await store.bindSessionWorkspaceActivitySource({
    sessionId: 's1', sessionEpoch: store.readSessionWorkspaceTracking('s1').sessionEpoch,
    sourceId: 'codex:record', sourceFingerprint: 'fp-1', resetReason: null,
  });
  assert.equal(bindAlone.accepted, true, bindAlone.reason);
  assert.equal(store.readSessionWorkspaceTracking('s1').nextActivitySeq, before,
    'binding a source ALONE records no activity');

  const first = await delivery(10);
  assert.equal(first.accepted, true, first.reason);
  assert.equal(store.readSessionWorkspaceTracking('s1').nextActivitySeq, before + 1,
    'one native execution advances activity exactly once');
  const epoch = store.readSessionWorkspaceTracking('s1').sourceBindings['codex:record'].epoch;
  assert.ok(epoch, 'the owner allocated a generation');

  // Same fingerprint + same reader generation: the owner RESUMES the bound generation.
  const resumed = await delivery(20);
  assert.equal(resumed.accepted, true, resumed.reason);
  assert.equal(store.readSessionWorkspaceTracking('s1').sourceBindings['codex:record'].epoch, epoch);
  assert.equal(store.readSessionWorkspaceTracking('s1').nextActivitySeq, before + 2);

  // A truncate the READER proved advances the generation exactly once. The reader must also move
  // its own generation fence (`resetSerial` 0 -> 1): a fingerprint change the SAME reader
  // generation did not explain is not a proven truncate, so the owner refuses it.
  const truncated = await delivery(21, { fingerprint: 2, resetSerial: 1, resetReason: 'source_truncated' });
  assert.equal(truncated.accepted, true, truncated.reason);
  const nextEpoch = store.readSessionWorkspaceTracking('s1').sourceBindings['codex:record'].epoch;
  assert.notEqual(nextEpoch, epoch);

  // A late record from the retired reader generation (serial 0, the pre-truncate epoch) is refused;
  // the active generation is untouched.
  const late = await delivery(5, { sourceEpoch: epoch });
  assert.equal(late.accepted, false);
  assert.equal(late.reason, 'source_binding_changed');
  const lateStaleReader = await delivery(4, { resetSerial: 0 });
  assert.equal(lateStaleReader.accepted, false);
  assert.equal(lateStaleReader.reason, 'source_binding_changed');
  // Even without naming an epoch, a fingerprint change the reader did NOT explain is refused.
  const staleFingerprint = await delivery(6, { fingerprint: 1 });
  assert.equal(staleFingerprint.accepted, false);
  assert.equal(staleFingerprint.reason, 'source_binding_changed');
  assert.equal(store.readSessionWorkspaceTracking('s1').sourceBindings['codex:record'].epoch, nextEpoch);
  assert.equal(runtime.snapshot(session).selection.path, '/repo/nested-21');
  db.close();
});

test('one reader reset allocates one owner generation while many records share it', async () => {
  const { db, store, runtime } = persistentHarness();
  const { delivery } = nativeDelivery({ runtime });
  const before = store.readSessionWorkspaceTracking('s1').nextActivitySeq;
  // First observed reset (serial 0 -> 1) with a new inode fingerprint: one new generation.
  const firstReset = await delivery(1, { fingerprint: 2, resetSerial: 1, resetReason: 'source_replaced' });
  assert.equal(firstReset.accepted, true, firstReset.reason);
  const epoch = store.readSessionWorkspaceTracking('s1').sourceBindings['codex:record'].epoch;
  // Every later record of the SAME reader generation re-uses that generation — a persistent
  // resetReason on the generation must not re-bind, and must not churn the epoch.
  for (const n of [2, 3, 4]) {
    const next = await delivery(n, { fingerprint: 2, resetSerial: 1, resetReason: 'source_replaced' });
    assert.equal(next.accepted, true, `${n}: ${next.reason}`);
    assert.equal(store.readSessionWorkspaceTracking('s1').sourceBindings['codex:record'].epoch, epoch,
      `${n}: the same reader generation never allocates a second owner epoch`);
  }
  // A record from an OLDER reader generation is refused.
  const older = await delivery(2, { fingerprint: 2, resetSerial: 0 });
  assert.equal(older.accepted, false);
  assert.equal(older.reason, 'source_binding_changed');
  assert.equal(store.readSessionWorkspaceTracking('s1').nextActivitySeq, before + 4);
  db.close();
});

test('native activity reports a refused 65th source honestly and preserves the 64 bindings', async () => {
  const { db, store, runtime } = persistentHarness();
  const session = { id: 's1', cwd: '/repo' };
  const input = (i) => ({
    eventId: `codex:src-${i}:x:execution-completed`, actorId: `src-${i}`, actorRole: 'foreground',
    sourceId: `src-${i}`, sourceFingerprint: 'fp', sourceFilePath: SOURCE_PATH, identityVerified: true,
    readerId: READER_ID, resetSerial: 0,
    path: `/repo/src-${i}`, evidenceKind: 'executor-cwd', orderingKind: 'completion-observed',
    phase: 'execution-completed', sourceSeq: i, observedAt: '2026-10-14T18:39:24.161Z',
  });
  for (let i = 0; i < 64; i += 1) {
    const result = await runtime.observeNativeActivity(session, input(i));
    assert.equal(result.accepted, true, `${i}: ${result.reason}`);
  }
  const overflow = await runtime.observeNativeActivity(session, input(64));
  assert.equal(overflow.accepted, false);
  assert.equal(overflow.reason, 'source_capacity');
  assert.equal(overflow.transient, undefined, 'a full source table is a closed refusal, never retried');
  assert.equal(Object.keys(store.readSessionWorkspaceTracking('s1').sourceBindings).length, 64);
  // An already-bound source still resumes through its own CAS after the refusal. The item id must
  // be NEW: a repeated event id stays a duplicate and must still be refused.
  const resumed = await runtime.observeNativeActivity(session, {
    ...input(0), eventId: 'codex:src-0:y:execution-completed', sourceSeq: 100,
  });
  assert.equal(resumed.accepted, true, resumed.reason);
  const duplicate = await runtime.observeNativeActivity(session, input(0));
  assert.equal(duplicate.accepted, false);
  assert.equal(duplicate.reason, 'duplicate_event');
  db.close();
});

// ── The caller's provider attribution is re-checked at EVERY async
// boundary of the production runtime, INCLUDING inside observe() where the Git probe and then the
// owner promise are awaited. The pre-fix
// behaviour: `{accepted:true,applied:1,selected:'/repo/b'}` after the mapping went false mid-probe.
test('a native record relinked away while the Git probe is in flight applies nothing and publishes nothing', async () => {
  const probeEntered = deferred();
  const probeRelease = deferred();
  let current = true;
  const { db, store, runtime, changes, applies } = persistentHarness({
    isCurrentNativeActivity: () => current,
    observeWorkspace: async ({ path: dir }) => {
      // Hold ONLY the native record's probe; the hydration refresh below must run to completion.
      if (dir === '/repo/nested-1') { probeEntered.resolve(); await probeRelease.promise; }
      return observationFor(dir);
    },
  });
  const { delivery, session } = nativeDelivery({ runtime });
  // Hydrate durable state first so the relink lands during the PROBE (the exact production race),
  // not during state hydration.
  await runtime.refresh(session, { force: true });
  const before = store.readSessionWorkspaceTracking('s1');
  const changesBefore = changes.length;
  const snapshotBefore = runtime.snapshot(session).selection;
  const gitBefore = runtime.gitSnapshot(session);

  const pending = delivery(1);
  await probeEntered.promise;   // the Git probe is in flight; the owner has NOT been invoked
  current = false;              // the tab is relinked to another provider thread
  probeRelease.resolve();
  const refused = await pending;

  assert.equal(refused.accepted, false, 'a relinked record is refused, never applied');
  assert.equal(refused.reason, 'not_attributable');
  assert.equal(applies.length, 0, 'the owner action is never invoked for an unattributable record');
  const after = store.readSessionWorkspaceTracking('s1');
  assert.equal(after.selectionVersion, before.selectionVersion, 'no new durable selection');
  assert.equal(after.nextActivitySeq, before.nextActivitySeq, 'no durable activity was recorded');
  assert.equal(after.selection.path, before.selection.path);
  assert.equal(after.selection.activitySeq, before.selection.activitySeq);
  assert.equal(changes.length, changesBefore, 'nothing is broadcast');
  assert.equal(runtime.snapshot(session).selection.path, snapshotBefore.path, 'the visible selector is untouched');
  assert.equal(runtime.snapshot(session).selectionVersion, before.selectionVersion);
  assert.equal(runtime.gitSnapshot(session), gitBefore, 'no snapshot is installed for the refused record');

  // The mapping is current again: the SAME runtime commits the record exactly once, through the
  // owner, and publishes it.
  current = true;
  const accepted = await delivery(2);
  assert.equal(accepted.accepted, true, accepted.reason);
  assert.equal(applies.length, 1, 'exactly one owner invocation for the accepted record');
  const committed = store.readSessionWorkspaceTracking('s1');
  assert.ok(committed.nextActivitySeq > before.nextActivitySeq, 'durable activity advanced once');
  assert.equal(committed.selection.path, '/repo/nested-2');
  assert.equal(runtime.snapshot(session).selection.path, '/repo/nested-2');
  assert.equal(runtime.snapshot(session).selection.activitySeq, committed.nextActivitySeq);
  assert.ok(changes.length > changesBefore, 'the accepted record is published');
  db.close();

  // A relink that lands while the durable state is still HYDRATING is refused at the pre-bind
  // boundary too: the record still never reaches the owner.
  const hydrationEntered = deferred();
  const hydrationRelease = deferred();
  let hydrating = true;
  let holder = null;
  const second = persistentHarness({
    isCurrentNativeActivity: () => hydrating,
    beginSessionWorkspaceEpoch: async (id) => {
      hydrationEntered.resolve();
      await hydrationRelease.promise;
      return holder.store.beginSessionWorkspaceEpoch(id);
    },
  });
  holder = second;
  const late = nativeDelivery({ runtime: second.runtime }).delivery(9);
  await hydrationEntered.promise;
  hydrating = false;
  hydrationRelease.resolve();
  const lateResult = await late;
  assert.equal(lateResult.accepted, false, 'a relink during hydration never reaches the owner');
  assert.equal(lateResult.reason, 'not_attributable');
  assert.equal(second.applies.length, 0);
  second.db.close();
});

test('native activity keeps only the latest unprocessed record while the owner/Git works', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const visited = [];
  const { db, runtime } = persistentHarness({
    observeWorkspace: async ({ path: dir }) => { visited.push(dir); await gate; return observationFor(dir); },
  });
  const { delivery, session } = nativeDelivery({ runtime });
  const first = delivery(1);
  const second = delivery(2);
  const third = delivery(3);
  release();
  const results = await Promise.all([first, second, third]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(results.every((result) => result.accepted), JSON.stringify(results));
  assert.equal(visited.length, 2, 'a burst coalesces into the in-flight record plus the latest pending one');
  // The newest accepted metadata owns the selector; the resolved observation is the one that was
  // actually asked for (the fixture observer is directory-aware).
  assert.equal(runtime.snapshot(session).selection.activitySeq, 3);
  assert.equal(runtime.snapshot(session).selection.path, '/repo/nested-3');
  db.close();
});

test('a later older record never displaces a newer pending or accepted one', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const visited = [];
  const { db, runtime } = persistentHarness({
    observeWorkspace: async ({ path: dir }) => { visited.push(dir); await gate; return observationFor(dir); },
  });
  const { delivery, session } = nativeDelivery({ runtime });
  // A read-lane replay (lower sourceSeq, same reader generation) arrives while a newer record is
  // in flight: the pending slot keeps the greater source position.
  const newer = delivery(9);
  const older = delivery(4);
  release();
  const [newerResult, olderResult] = await Promise.all([newer, older]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(newerResult.accepted, true, newerResult.reason);
  assert.equal(olderResult.accepted, true, olderResult.reason);
  assert.deepEqual(visited, ['/repo/nested-9'], 'the older record never displaces the newer pending one');
  assert.equal(runtime.snapshot(session).selection.path, '/repo/nested-9');
  db.close();
});

test('a transient owner failure retains one latest record for the next normal drain', async () => {
  const { db, store } = persistentHarness();
  // Force the OWNER action to fail once, then recover.
  const calls = [];
  const realApply = store.applySessionWorkspaceActivity;
  let failNext = true;
  const flaky = createSessionWorkspaceTrackingRuntime({
    beginSessionWorkspaceEpoch: (id) => store.beginSessionWorkspaceEpoch(id),
    applySessionWorkspaceActivity: (event) => {
      calls.push(event.eventId);
      if (failNext) { failNext = false; throw Object.assign(new Error('owner busy'), { code: 'SQLITE_BUSY' }); }
      return realApply(event);
    },
    bindSessionWorkspaceActivitySource: (input, options) => store.bindSessionWorkspaceActivitySource(input, options),
    observeWorkspace: async ({ path: dir }) => observationFor(dir),
    onChange: () => {}, onError: () => {}, now: () => 1000,
  });
  const flakySession = { id: 's1', cwd: '/repo' };
  const send = (n) => flaky.observeNativeActivity(flakySession, {
    eventId: `codex:record:exec-${n}:execution-completed`, actorId: 'codex:record', actorRole: 'foreground',
    sourceId: 'codex:record', sourceFingerprint: 'fp-1', sourceResetReason: null,
    sourceFilePath: SOURCE_PATH, identityVerified: true, readerId: READER_ID, resetSerial: 0,
    path: `/repo/nested-${n}`, evidenceKind: 'executor-cwd', orderingKind: 'completion-observed',
    phase: 'execution-completed', sourceSeq: n, observedAt: '2026-10-14T18:39:24.161Z',
  });
  const failed = await send(7);
  assert.equal(failed.accepted, false);
  assert.equal(failed.transient, true, 'an owner failure is transient, never a fabricated accept');
  const versionAfterFailure = store.readSessionWorkspaceTracking('s1').selectionVersion;
  assert.equal(calls.filter((id) => id.endsWith('exec-7:execution-completed')).length, 1,
    'the failed record is not retried in a loop inside the same drain');
  // The NEXT normal drain (a fresh call) re-delivers the retained record and commits it.
  const recovered = await send(7);
  assert.equal(recovered.accepted, true, recovered.reason);
  assert.equal(store.readSessionWorkspaceTracking('s1').selectionVersion, versionAfterFailure + 1);
  assert.equal(flaky.snapshot(flakySession).selection.path, '/repo/nested-7');
  db.close();
});

test('a refused replay never pays for a Git probe', async () => {
  const { db, store } = persistentHarness();
  const probeCalls = [];
  const counting = createSessionWorkspaceTrackingRuntime({
    beginSessionWorkspaceEpoch: (id) => store.beginSessionWorkspaceEpoch(id),
    applySessionWorkspaceActivity: (event) => store.applySessionWorkspaceActivity(event),
    bindSessionWorkspaceActivitySource: (input, options) => store.bindSessionWorkspaceActivitySource(input, options),
    observeWorkspace: async ({ path: dir }) => { probeCalls.push(dir); return observationFor(dir); },
    onChange: () => {}, onError: () => {}, now: () => 1000,
  });
  const session = { id: 's1', cwd: '/repo' };
  const send = (n) => counting.observeNativeActivity(session, {
    eventId: `codex:record:exec-${n}:execution-completed`, actorId: 'codex:record', actorRole: 'foreground',
    sourceId: 'codex:record', sourceFingerprint: 'fp-1', sourceResetReason: null,
    sourceFilePath: SOURCE_PATH, identityVerified: true, readerId: READER_ID, resetSerial: 0,
    path: `/repo/nested-${n}`, evidenceKind: 'executor-cwd', orderingKind: 'completion-observed',
    phase: 'execution-completed', sourceSeq: n, observedAt: '2026-10-14T18:39:24.161Z',
  });
  assert.equal((await send(5)).accepted, true);
  const probesAfterFirst = probeCalls.length;
  // Same event id: a duplicate is refused by the preflight, BEFORE the Git probe.
  const duplicate = await send(5);
  assert.equal(duplicate.accepted, false);
  assert.equal(duplicate.reason, 'duplicate_event');
  assert.equal(probeCalls.length, probesAfterFirst, 'a duplicate event id costs no Git probe');
  // Same source position, different id: refused by the durable cursor, again before the probe.
  const replay = await counting.observeNativeActivity(session, {
    eventId: 'codex:record:exec-4:execution-completed', actorId: 'codex:record', actorRole: 'foreground',
    sourceId: 'codex:record', sourceFingerprint: 'fp-1', sourceResetReason: null,
    sourceFilePath: SOURCE_PATH, identityVerified: true, readerId: READER_ID, resetSerial: 0,
    path: '/repo/nested-4', evidenceKind: 'executor-cwd', orderingKind: 'completion-observed',
    phase: 'execution-completed', sourceSeq: 4, observedAt: '2026-10-14T18:39:24.161Z',
  });
  assert.equal(replay.accepted, false);
  assert.equal(replay.reason, 'source_replay');
  assert.equal(probeCalls.length, probesAfterFirst, 'a source-position replay costs no Git probe');
  db.close();
});

test('a delayed older A refusal can never be presented against a newer selection B', async () => {
  const started = deferred();
  const gate = deferred();
  const { db, store } = persistentStore();
  let deferCas = true;
  const runtime = createSessionWorkspaceTrackingRuntime({
    beginSessionWorkspaceEpoch: (id) => store.beginSessionWorkspaceEpoch(id),
    applySessionWorkspaceActivity: (event) => store.applySessionWorkspaceActivity(event),
    revalidateSessionWorkspaceSelection: async (input) => {
      // Hold the stale A probe inside the owner CAS, then run the REAL owner CAS for the tuple that
      // probe started with. It can only lose if B genuinely landed through the runtime first.
      if (deferCas) { started.resolve(); await gate.promise; }
      return store.revalidateSessionWorkspaceSelection(input);
    },
    observeWorkspace: async ({ path: dir }) => observationFor(dir),
    onChange: () => {}, onError: () => {}, now: () => 1000,
  });
  const session = { id: 's1', cwd: '/repo' };
  const refresh = runtime.refresh(session, { force: true });
  await started.promise;

  // B arrives through the REAL runtime path, so the owner AND the runtime both learn it.
  const newer = await runtime.observe(session, {
    eventId: 'newer-b', actorId: 'foreground', actorRole: 'foreground', sourceId: 'codex:s1',
    sourceEpoch: 'g1', sourceSeq: 9, path: '/repo-b', evidenceKind: 'executor-cwd',
    orderingKind: 'completion-observed', phase: 'execution-completed',
    observedAt: '2026-10-14T18:39:24.161Z',
  });
  assert.equal(newer.accepted, true, newer.reason);
  assert.equal(runtime.snapshot(session).selection.path, '/repo-b');
  const bTuple = {
    sessionEpoch: runtime.snapshot(session).sessionEpoch,
    selectionVersion: runtime.snapshot(session).selectionVersion,
    workspaceKey: runtime.snapshot(session).selection.workspaceKey,
    workspaceIncarnation: runtime.snapshot(session).selection.workspaceIncarnation,
  };
  const bVersion = bTuple.selectionVersion;

  deferCas = false;
  gate.resolve();
  const result = await refresh;
  // The stale A probe is superseded: it publishes no refusal and cannot roll the selector back.
  assert.equal(result.handled, true);
  assert.equal(result.changed, false);
  const snapshot = runtime.gitSnapshot(session);
  assert.ok(!snapshot || snapshot.errorCode === undefined,
    'a superseded probe never publishes an identity refusal');
  assert.equal(runtime.snapshot(session).selection.path, '/repo-b');
  assert.equal(runtime.snapshot(session).selectionVersion, bVersion);
  assert.equal(store.readSessionWorkspaceTracking('s1').selection.path, '/repo-b');
  assert.equal(store.readSessionWorkspaceTracking('s1').selectionVersion, bVersion);
  assert.deepEqual(store.readSessionWorkspaceTracking('s1').selection.workspaceKey, bTuple.workspaceKey);
  // A refusal that DOES publish names the exact current selector tuple, never a stale one.
  assert.ok(bTuple.workspaceIncarnation.startsWith('v2:'));
  db.close();
});

test('a successful snapshot installation never carries a stale refusal fence', async () => {
  const { db, runtime } = persistentHarness();
  const session = { id: 's1', cwd: '/repo' };
  await runtime.refresh(session, { force: true });
  const snapshot = runtime.gitSnapshot(session);
  assert.equal(snapshot.errorCode, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(snapshot, 'refusedSelection'), false,
    'a healthy snapshot must not carry a refusal tuple');
  db.close();
});

test('a repeated source position blocks replay even after the 128-event ring evicts its id', async () => {
  const { db, store } = persistentHarness();
  const epoch = store.readSessionWorkspaceTracking('s1').sessionEpoch;
  const base = {
    sessionId: 's1', sessionEpoch: epoch, actorId: 'foreground', actorRole: 'foreground',
    sourceId: 'codex:record', sourceEpoch: 'g1',
    workspace: { key: '/repo', path: '/repo', incarnation: 'v2:1:2' },
    evidenceKind: 'executor-cwd', orderingKind: 'completion-observed',
    observedAt: '2026-10-14T18:39:24.161Z', phase: 'execution-completed',
  };
  const bind = await store.bindSessionWorkspaceActivitySource({
    sessionId: 's1', sessionEpoch: epoch, sourceId: 'codex:record', sourceFingerprint: 'fp', resetReason: null,
  });
  assert.equal(bind.accepted, true, bind.reason);
  for (let i = 0; i < 130; i += 1) {
    const result = store.applySessionWorkspaceActivity({
      ...base, eventId: `codex:record:exec-${i}:execution-completed`,
      sourceEpoch: bind.sourceEpoch, sourceSeq: 1000 + i, activitySeq: i + 1,
    });
    assert.equal(result.accepted, true, `${i}: ${result.reason}`);
  }
  const tracking = store.readSessionWorkspaceTracking('s1');
  assert.equal(tracking.recentEventIds.length, 128);
  assert.equal(tracking.recentEventIds.includes('codex:record:exec-0:execution-completed'), false,
    'the first event id has been evicted from the ring');
  // The durable source cursor — not the evicted event id — is what refuses the replay.
  const replay = store.applySessionWorkspaceActivity({
    ...base, eventId: 'codex:record:exec-0:execution-completed',
    sourceEpoch: bind.sourceEpoch, sourceSeq: 1000, activitySeq: 999,
  });
  assert.equal(replay.accepted, false);
  assert.equal(replay.reason, 'source_replay');
  db.close();
});

test('a subagent-role record cannot displace the parent foreground selection', async () => {
  const { db, store, runtime } = persistentHarness();
  const session = { id: 's1', cwd: '/repo' };
  const send = (n, role) => runtime.observeNativeActivity(session, {
    eventId: `codex:record:exec-${n}:execution-completed`, actorId: 'codex:record', actorRole: role,
    sourceId: 'codex:record', sourceFingerprint: 'fp-1', sourceResetReason: null,
    sourceFilePath: SOURCE_PATH, identityVerified: true, readerId: READER_ID, resetSerial: 0,
    path: `/repo/wt-${n}`, evidenceKind: 'executor-cwd', orderingKind: 'completion-observed',
    phase: 'execution-completed', sourceSeq: n, observedAt: '2026-10-14T18:39:24.161Z',
  });
  const root = await send(1, 'foreground');
  assert.equal(root.accepted, true, root.reason);
  const child = await send(2, 'subagent');
  assert.equal(child.accepted, true, child.reason);
  const tracking = store.readSessionWorkspaceTracking('s1');
  assert.equal(tracking.selection.path, '/repo/wt-1', 'the parent selection is retained');
  assert.equal(tracking.selection.actorRole, 'foreground');
  assert.ok(tracking.history.some((entry) => entry.actorRole === 'subagent' && entry.path === '/repo/wt-2'),
    'the child observation is retained as history only');
  assert.equal(runtime.snapshot(session).selection.path, '/repo/wt-1');
  db.close();
});

function nativeInput(eventId, sourceSeq, extra = {}) {
  return {
    eventId, actorId: 'codex:record', actorRole: 'foreground',
    sourceId: 'codex:record', sourceFingerprint: 'fp-1', sourceResetReason: null,
    // Same narrow provider-thread field the production caller forwards, so this fixture is an
    // honest native shape (see nativeDelivery above).
    providerSessionId: 'codex:record',
    sourceFilePath: SOURCE_PATH, identityVerified: true,
    readerId: extra.readerId || READER_ID, resetSerial: extra.resetSerial === undefined ? 0 : extra.resetSerial,
    path: extra.path || `/repo/nested-${sourceSeq}`, evidenceKind: 'executor-cwd',
    orderingKind: 'completion-observed', phase: 'execution-completed', sourceSeq,
    observedAt: '2026-10-14T18:39:24.161Z',
    ...(extra.sourceEpoch !== undefined ? { sourceEpoch: extra.sourceEpoch } : {}),
  };
}

test('a restart replay is refused without another Git probe and without epoch churn', async () => {
  const { db, store } = persistentHarness();
  const probeCalls = [];
  const runtime = createSessionWorkspaceTrackingRuntime({
    beginSessionWorkspaceEpoch: (id) => store.beginSessionWorkspaceEpoch(id),
    applySessionWorkspaceActivity: (event) => store.applySessionWorkspaceActivity(event),
    bindSessionWorkspaceActivitySource: (input, options) => store.bindSessionWorkspaceActivitySource(input, options),
    observeWorkspace: async ({ path: dir }) => { probeCalls.push(dir); return observationFor(dir); },
    onChange: () => {}, onError: () => {}, now: () => 1000,
  });
  const session = { id: 's1', cwd: '/repo' };
  const first = await runtime.observeNativeActivity(session, nativeInput('codex:record:exec-5:execution-completed', 5, { readerId: 'reader-restart-1' }));
  assert.equal(first.accepted, true, first.reason);
  assert.equal(probeCalls.length, 1);

  // A NEW reader instance (a restart) with an UNCHANGED fingerprint joins the same owner epoch and
  // cursor, so an already-applied position is still refused — and it costs no Git probe.
  const duplicate = await runtime.observeNativeActivity(session, nativeInput('codex:record:exec-5:execution-completed', 5, { readerId: 'reader-restart-2' }));
  assert.equal(duplicate.accepted, false);
  assert.equal(duplicate.reason, 'duplicate_event');
  assert.equal(probeCalls.length, 1, 'a restart replay costs no Git probe');
  const older = await runtime.observeNativeActivity(session, nativeInput('codex:record:exec-4:execution-completed', 4, { readerId: 'reader-restart-2' }));
  assert.equal(older.accepted, false);
  assert.equal(older.reason, 'source_replay');
  assert.equal(probeCalls.length, 1, 'an older position after a restart costs no Git probe');
  assert.equal(Object.keys(store.readSessionWorkspaceTracking('s1').sourceBindings).length, 1,
    'joining an unchanged source never allocates a second owner epoch');
  // A genuinely new position through the restarted reader is still accepted.
  const next = await runtime.observeNativeActivity(session, nativeInput('codex:record:exec-6:execution-completed', 6, { readerId: 'reader-restart-2' }));
  assert.equal(next.accepted, true, next.reason);
  db.close();
});

test('an ordinary refresh recovers a retained native record after a transient owner failure', async () => {
  const { db, store } = persistentHarness();
  let failNext = true;
  const flaky = createSessionWorkspaceTrackingRuntime({
    beginSessionWorkspaceEpoch: (id) => store.beginSessionWorkspaceEpoch(id),
    applySessionWorkspaceActivity: (event) => {
      if (failNext) { failNext = false; throw Object.assign(new Error('owner busy'), { code: 'SQLITE_BUSY' }); }
      return store.applySessionWorkspaceActivity(event);
    },
    bindSessionWorkspaceActivitySource: (input, options) => store.bindSessionWorkspaceActivitySource(input, options),
    observeWorkspace: async ({ path: dir }) => observationFor(dir),
    onChange: () => {}, onError: () => {}, now: () => 1000,
  });
  const session = { id: 's1', cwd: '/repo' };
  const failed = await flaky.observeNativeActivity(session, nativeInput('codex:record:exec-7:execution-completed', 7));
  assert.equal(failed.accepted, false);
  assert.equal(failed.transient, true, 'an owner failure is transient, never a fabricated accept');
  const versionBefore = store.readSessionWorkspaceTracking('s1').selectionVersion;

  // No new provider record arrives: the NEXT ORDINARY refresh is what recovers the retained record.
  await flaky.refresh(session, { force: true });
  assert.equal(flaky.snapshot(session).selection.path, '/repo/nested-7',
    'the retained record is committed by an ordinary refresh');
  assert.equal(store.readSessionWorkspaceTracking('s1').selectionVersion, versionBefore + 1);
  assert.equal(store.readSessionWorkspaceTracking('s1').selection.phase, 'execution-completed');
  db.close();
});
