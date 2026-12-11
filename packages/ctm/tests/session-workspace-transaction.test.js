'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const tx = require('../lib/session-workspace-transaction');
const { reduceWorkspaceActivity } = require('../lib/session-workspace-activity');
const sharedWorkspaceActivity = require('@memda/shared/storage/session-workspace-activity');
const { PG_HANDLERS } = require('@memda/shared/storage/pg-backend');

test('CTM exports the canonical shared workspace activity reducer', () => {
  assert.equal(reduceWorkspaceActivity, sharedWorkspaceActivity.reduceWorkspaceActivity);
});

test('PostgreSQL workspace handlers seed before lock, persist reducer state, and reject corrupt JSON', async () => {
  let stored = null;
  const sql = [];
  const client = { query: async (statement, params = []) => {
    sql.push(statement);
    if (statement.includes('SELECT state_json')) return { rows: stored == null ? [] : [{ state_json: stored }] };
    if (statement.includes('INSERT INTO ctm.session_workspace_activity') && params.length >= 3) stored = params[2];
    return { rows: [] };
  }, release() {} };
  const pool = { connect: async () => client, query: async (statement) => ({ rows: statement.includes('SELECT state_json') && stored != null ? [{ state_json: stored }] : [] }) };
  const begun = await PG_HANDLERS.beginSessionWorkspaceEpoch(pool, ['pg-session']);
  assert.equal(begun.sessionEpoch, 1);
  assert.ok(sql.findIndex((x) => x.includes('DO NOTHING')) < sql.findIndex((x) => x.includes('FOR UPDATE')));
  const result = await PG_HANDLERS.applySessionWorkspaceActivity(pool, [{ eventId:'pg-1',sessionId:'pg-session',sessionEpoch:1,actorId:'fg',actorRole:'foreground',sourceId:'p',sourceEpoch:'e',sourceSeq:1,activitySeq:1,workspace:{key:'a',path:'/a',incarnation:'1'},evidenceKind:'cwd',orderingKind:'source-start',observedAt:'2026-10-07T00:00:00Z',phase:'execution-start' }]);
  assert.equal(result.accepted, true);
  assert.equal((await PG_HANDLERS.readSessionWorkspaceTracking(pool, ['pg-session'])).selection.workspaceKey, 'a');
  stored = '{bad';
  await assert.rejects(() => PG_HANDLERS.readSessionWorkspaceTracking(pool, ['pg-session']), { code: 'SESSION_WORKSPACE_ACTIVITY_CORRUPT' });
});

test('workspace mode defaults to direct directory binding', () => {
  assert.equal(tx.normalizeWorkspaceMode(), 'link_existing');
  assert.equal(tx.normalizeWorkspaceMode(''), 'link_existing');
  assert.equal(tx.normalizeWorkspaceMode('unknown'), 'link_existing');
  assert.equal(tx.normalizeWorkspaceMode('create_worktree'), 'create_worktree');
  assert.equal(tx.normalizeWorkspaceMode('link_existing', { createWorktree: true }), 'create_worktree');
});

test('worktree name generation is deterministic and git-safe', () => {
  assert.equal(tx.defaultWorktreeName({ title: 'Demo - Widget Builder' }), 'demo-widget-builder');
  assert.equal(tx.defaultWorktreeName({ targetPath: '/workspace/demo-app' }), 'demo-app');
  assert.equal(tx.defaultWorktreeName({ branchName: 'refs/heads/Topic/Color Picker' }), 'topic-color-picker');
  assert.equal(tx.validWorktreeName('demo-widget_builder-2'), true);
  assert.equal(tx.validWorktreeName('bad/name'), false);
});

test('workspace kind keeps worktree optional for normal project directories', () => {
  assert.equal(tx.workspaceKind({ cwd: '/repo', gitTracked: true }), 'git_directory');
  assert.equal(tx.workspaceKind({ cwd: '/repo/app', gitTracked: false }), 'plain_directory');
  assert.equal(tx.workspaceKind({ cwd: '/repo/.memda/worktrees/wt-1', gitTracked: true }), 'git_worktree');
  assert.equal(tx.workspaceKind({ cwd: '/repo/app', worktreePath: '/repo/.claude/worktrees/feature' }), 'git_worktree');
});

test('namespace normalization defaults to Memda but preserves Claude when requested', () => {
  assert.equal(tx.normalizeWorkspaceNamespace(), 'memda');
  assert.equal(tx.normalizeWorkspaceNamespace('memda'), 'memda');
  assert.equal(tx.normalizeWorkspaceNamespace('claude'), 'claude');
  assert.equal(tx.normalizeWorkspaceNamespace('', 'claude'), 'claude');
});

test('workspace activity reducer selects A, B, then A and keeps a bounded recency history', () => {
  const event = (eventId, activitySeq, key) => ({
    eventId,
    sessionId: 'session-1',
    sessionEpoch: 1,
    actorId: 'foreground-1',
    actorRole: 'foreground',
    sourceId: 'provider-1',
    sourceEpoch: 'resume-1',
    sourceSeq: activitySeq,
    activitySeq,
    workspace: { key, path: `/repos/${key}`, incarnation: `inc-${key}` },
    evidenceKind: 'executor-cwd',
    orderingKind: 'source-start',
    observedAt: `2026-10-07T00:00:0${activitySeq}.000Z`,
    phase: 'execution-start',
  });

  let result = reduceWorkspaceActivity(null, event('event-a-1', 1, 'a'));
  assert.equal(result.accepted, true);
  result = reduceWorkspaceActivity(result.state, event('event-b-2', 2, 'b'));
  result = reduceWorkspaceActivity(result.state, event('event-a-3', 3, 'a'));

  assert.equal(result.state.selection.workspaceKey, 'a');
  assert.equal(result.state.selection.activitySeq, 3);
  assert.deepEqual(result.state.history.map((entry) => entry.workspaceKey), ['a', 'b']);
  assert.equal(result.state.history[0].activitySeq, 3);
});

test('workspace activity reducer rejects duplicate, stale epoch, and source replay without moving selection', () => {
  const base = {
    eventId: 'event-1', sessionId: 'session-1', sessionEpoch: 4,
    actorId: 'foreground-1', actorRole: 'foreground', sourceId: 'provider-1', sourceEpoch: 'resume-1',
    sourceSeq: 10, activitySeq: 10, workspace: { key: 'a', path: '/repo/a', incarnation: 'a-1' },
    evidenceKind: 'executor-cwd', orderingKind: 'source-start', observedAt: '2026-10-07T00:00:00.000Z', phase: 'execution-start',
  };
  const first = reduceWorkspaceActivity(null, base);
  assert.equal(reduceWorkspaceActivity(first.state, base).reason, 'duplicate_event');
  assert.equal(reduceWorkspaceActivity(first.state, { ...base, eventId: 'stale-epoch', sessionEpoch: 3, activitySeq: 11, sourceSeq: 11 }).reason, 'stale_session_epoch');
  const replay = reduceWorkspaceActivity(first.state, { ...base, eventId: 'replay', activitySeq: 11, sourceSeq: 9 });
  assert.equal(replay.reason, 'source_replay');
  assert.equal(replay.state.selection.workspaceKey, 'a');
});

test('workspace activity reducer records worker history without replacing foreground selection', () => {
  const foreground = {
    eventId: 'foreground', sessionId: 'session-1', sessionEpoch: 1, actorId: 'foreground-1', actorRole: 'foreground',
    sourceId: 'provider-1', sourceEpoch: 'resume-1', sourceSeq: 1, activitySeq: 1,
    workspace: { key: 'a', path: '/repo/a', incarnation: 'a-1' }, evidenceKind: 'executor-cwd',
    orderingKind: 'source-start', observedAt: '2026-10-07T00:00:00.000Z', phase: 'execution-start',
  };
  const first = reduceWorkspaceActivity(null, foreground);
  const worker = reduceWorkspaceActivity(first.state, {
    ...foreground, eventId: 'worker', actorId: 'worker-1', actorRole: 'worker', sourceId: 'worker-source', sourceSeq: 1,
    activitySeq: 2, workspace: { key: 'b', path: '/repo/b', incarnation: 'b-1' },
  });
  assert.equal(worker.state.selection.workspaceKey, 'a');
  assert.equal(worker.selectionChanged, false);
  assert.equal(worker.state.history.find((entry) => entry.actorId === 'worker-1').workspaceKey, 'b');
});

test('workspace activity reducer does not let a later worker allocation reject delayed foreground activity', () => {
  const make = (eventId, activitySeq, actorRole, key) => ({
    eventId, sessionId: 'session-1', sessionEpoch: 1, actorId: actorRole === 'foreground' ? 'foreground' : 'worker', actorRole,
    sourceId: actorRole, sourceEpoch: 'one', sourceSeq: activitySeq, activitySeq,
    workspace: { key, path: `/repo/${key}`, incarnation: `${key}-1` }, evidenceKind: 'executor-cwd',
    orderingKind: 'source-start', observedAt: '2026-10-07T00:00:00.000Z', phase: 'execution-start',
  });
  let result = reduceWorkspaceActivity(null, make('foreground-1', 1, 'foreground', 'a'));
  result = reduceWorkspaceActivity(result.state, make('worker-3', 3, 'worker', 'worker'));
  result = reduceWorkspaceActivity(result.state, make('foreground-2', 2, 'foreground', 'b'));
  assert.equal(result.accepted, true);
  assert.equal(result.state.nextActivitySeq, 3);
  assert.equal(result.state.selection.workspaceKey, 'b');
});

test('workspace activity reducer rejects retired source epoch and bounds IDs/history without using timestamps for order', () => {
  const make = (eventId, activitySeq, sourceEpoch = 'one') => ({
    eventId, sessionId: 'session-1', sessionEpoch: 1, actorId: 'foreground', actorRole: 'foreground', sourceId: 'provider', sourceEpoch,
    sourceSeq: activitySeq, activitySeq, workspace: { key: `repo-${activitySeq}`, path: `/repo/${activitySeq}`, incarnation: `i-${activitySeq}` },
    evidenceKind: 'executor-cwd', orderingKind: 'source-start', observedAt: `2025-01-01T00:00:${String(99 - activitySeq).padStart(2, '0')}.000Z`, phase: 'execution-start',
  });
  let result = reduceWorkspaceActivity(null, make('one', 1));
  result = reduceWorkspaceActivity(result.state, make('two', 2, 'two'));
  assert.equal(reduceWorkspaceActivity(result.state, make('old-epoch', 3, 'one')).reason, 'retired_source_epoch');
  for (let seq = 3; seq < 145; seq += 1) result = reduceWorkspaceActivity(result.state, make(`event-${seq}`, seq, 'two'));
  assert.equal(result.state.recentEventIds.length, 128);
  assert.equal(result.state.history.length, 12);
  assert.equal(result.state.selection.activitySeq, 144);
});

test('configured seed does not displace execution and execution selection is independent of timestamps', () => {
  const base = { sessionId: 'session-1', sessionEpoch: 1, actorId: 'foreground', actorRole: 'foreground', sourceId: 'provider', sourceEpoch: 'one', sourceSeq: 1, evidenceKind: 'executor-cwd', orderingKind: 'arrival-observed', workspace: { key: 'seed', path: '/seed', incarnation: 'seed-1' } };
  const seed = reduceWorkspaceActivity(null, { ...base, eventId: 'seed', activitySeq: 10, observedAt: '2099-01-01T00:00:00.000Z', phase: 'configured' });
  const execution = reduceWorkspaceActivity(seed.state, { ...base, eventId: 'execution', sourceSeq: 2, activitySeq: 1, observedAt: '2000-01-01T00:00:00.000Z', phase: 'execution-start', workspace: { key: 'real', path: '/real', incarnation: 'real-1' } });
  assert.equal(execution.state.selection.workspaceKey, 'real', 'execution supersedes a configured seed despite delayed resolution');
  assert.equal(reduceWorkspaceActivity(execution.state, { ...base, eventId: 'new-seed', sourceSeq: 3, activitySeq: 11, observedAt: '2001-01-01T00:00:00.000Z', phase: 'configured' }).reason, 'configured_after_activity');
});

// ── Durable workspace identity revalidation (revalidateSessionWorkspaceSelection) and the
// owner-authorized provider source-generation binding (bindSessionWorkspaceActivitySource).
// The fixtures use a legacy v1 identity `dev:ino:dev:ino` whose device
// numbers changed while the inode pair did not. The former four-field comparison refused a
// fresh observation of the same checkout and left the row on `checking` forever.
const Database = require('better-sqlite3');
const { createSessionWorkspaceActivityStore } = require('../lib/storage/session-workspace-activity-store');
const workspaceActivity = require('@memda/shared/storage/session-workspace-activity');

// The canonical workspace key is exactly `commonDir` NUL `gitDir` — the recipe the
// worktree observer publishes (`/repo/.git` is both the common dir and this checkout's git dir).
const WORKSPACE_KEY = '/repo/.git\u0000/repo/.git';
const LEGACY_INCARNATION = '16777234:3554154422:16777234:3554154424';
const STABLE_INCARNATION = 'v2:3554154422:3554154424';

function memoryStore() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE session_workspace_activity (
    session_id TEXT PRIMARY KEY, session_epoch INTEGER NOT NULL,
    state_json TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  return { db, store: createSessionWorkspaceActivityStore(() => db) };
}

// A faithful PostgreSQL fake: one independent lifecycle row per session, held in a Map. The SEED
// honours `INSERT ... DO NOTHING` the way PostgreSQL does — it MATERIALIZES the literal `{}` row
// for a session that has none. A single module-level `stored` variable cannot express that (it
// silently read `DO NOTHING` as a no-op), which is exactly how the earlier fixture hid the defect
// that a SEED inside `transactional` made a never-started session look started.
function pgMemoryPool() {
  const rows = new Map();
  const sql = [];
  const client = { query: async (statement, params = []) => {
    sql.push(statement);
    if (statement.includes('SELECT state_json')) {
      const stateJson = rows.get(params[0]);
      return { rows: stateJson === undefined ? [] : [{ state_json: stateJson }] };
    }
    if (statement.includes('INSERT INTO ctm.session_workspace_activity')) {
      if (statement.includes('DO NOTHING')) { if (!rows.has(params[0])) rows.set(params[0], '{}'); }
      else if (params.length >= 3) rows.set(params[0], params[2]);
    }
    return { rows: [] };
  }, release() {} };
  return { rows, sql, client, pool: { connect: async () => client, query: client.query } };
}

function verifiedWorkspace(overrides = {}) {
  return { key: WORKSPACE_KEY, incarnation: STABLE_INCARNATION, path: '/repo',
    gitDir: '/repo/.git', commonDir: '/repo/.git',
    gitDirInode: '3554154422', rootInode: '3554154424',
    filesystemFence: '16777233:3554154422:16777233:3554154424',
    linkedWorktreeVerified: true, ...overrides };
}

function revalidateInput(overrides = {}) {
  return { sessionId: 's1', sessionEpoch: 1, expectedSelectionVersion: 1,
    expectedWorkspaceKey: WORKSPACE_KEY, expectedWorkspaceIncarnation: LEGACY_INCARNATION,
    verifiedWorkspace: verifiedWorkspace(), ...overrides };
}

// A persisted legacy selection with an October-7 configured launch checkout and one
// recorded execution. Inode numbers are the real pair; only st_dev differs.
function seedLegacySelection(store) {
  assert.equal(store.beginSessionWorkspaceEpoch('s1').sessionEpoch, 1);
  const applied = store.applySessionWorkspaceActivity({
    eventId: 'legacy-execution', sessionId: 's1', sessionEpoch: 1, actorId: 'foreground-1',
    actorRole: 'foreground', sourceId: 'codex:s1', sourceEpoch: 'g1', sourceSeq: 5, activitySeq: 5,
    workspace: { key: WORKSPACE_KEY, path: '/repo', incarnation: LEGACY_INCARNATION },
    evidenceKind: 'executor-cwd', orderingKind: 'completion-observed',
    observedAt: '2026-10-07T20:45:08.593Z', phase: 'execution-completed',
    checkout: { kind: 'branch', ref: 'refs/heads/fix/delegate-auto-capability', branch: 'fix/delegate-auto-capability', oid: 'a'.repeat(40) },
  });
  assert.equal(applied.accepted, true, applied.reason);
  return applied.state;
}

test('workspace incarnation parses only its two exact shapes and never fuzzy-matches', () => {
  assert.equal(workspaceActivity.SCHEMA_VERSION, 2);
  assert.equal(workspaceActivity.workspaceIncarnationV2(11, 22), 'v2:11:22');
  assert.deepEqual(workspaceActivity.parseWorkspaceIncarnation('v2:3554154422:3554154424'), { kind: 'v2', gitDirInode: '3554154422', rootInode: '3554154424' });
  assert.deepEqual(workspaceActivity.parseWorkspaceIncarnation(LEGACY_INCARNATION), { kind: 'v1', gitDirDev: '16777234', gitDirInode: '3554154422', rootDev: '16777234', rootInode: '3554154424' });
  // Four decimal fields IS the legacy v1 shape (whatever the values) — the parser never
  // special-cases a particular decimal value.
  assert.deepEqual(workspaceActivity.parseWorkspaceIncarnation('3554154422:3554154424:16777234:16777234'),
    { kind: 'v1', gitDirDev: '3554154422', gitDirInode: '3554154424', rootDev: '16777234', rootInode: '16777234' });
  for (const value of ['v2:11', '1:2:3', 'v2:1:2:3', 'v2:1:2:', 'v1:1:2:3', 'v2:a:b', '', null, undefined]) {
    assert.equal(workspaceActivity.parseWorkspaceIncarnation(value), null, `must not parse ${String(value)}`);
  }
  assert.equal(workspaceActivity.filesystemFence({ dev: 7, ino: 11 }, { dev: 7, ino: 22 }), '7:11:7:22');
});

test('legacy device-only identity converts exactly once through the owner CAS and preserves activity recency', () => {
  const { db, store } = memoryStore();
  seedLegacySelection(store);
  const converted = store.revalidateSessionWorkspaceSelection(revalidateInput());
  assert.equal(converted.accepted, true, converted.reason);
  assert.equal(converted.selectionChanged, true);
  const stored = store.readSessionWorkspaceTracking('s1');
  assert.equal(stored.selection.workspaceIncarnation, STABLE_INCARNATION);
  assert.equal(stored.selectionVersion, 2);
  assert.equal(stored.selection.activitySeq, 5, 'activity order is untouched');
  assert.equal(stored.selection.observedAt, '2026-10-07T20:45:08.593Z', 'observation time is untouched');
  assert.equal(stored.selection.evidence, 'executor-cwd');
  assert.equal(stored.selection.ordering, 'completion-observed');
  assert.equal(stored.selection.lastActivityCheckout.branch, 'fix/delegate-auto-capability');
  assert.equal(stored.history[0].workspaceIncarnation, STABLE_INCARNATION, 'history identity moves with the selection');
  assert.equal(stored.history[0].activitySeq, 5);
  assert.equal(stored.nextActivitySeq, 5, 'no activity is synthesized');
  // A later observation of the same checkout is idempotent: no second version, no write churn.
  const again = store.revalidateSessionWorkspaceSelection(revalidateInput({ expectedSelectionVersion: 2, expectedWorkspaceIncarnation: STABLE_INCARNATION }));
  assert.equal(again.accepted, true);
  assert.equal(again.selectionChanged, false);
  assert.equal(store.readSessionWorkspaceTracking('s1').selectionVersion, 2);
  db.close();
});

test('workspace identity CAS refuses an inode, key, path or unverified back-reference replacement', () => {
  const { db, store } = memoryStore();
  seedLegacySelection(store);
  const refusals = [
    ['root inode', { incarnation: 'v2:3554154422:9999999999', rootInode: '9999999999', filesystemFence: '16777233:3554154422:16777233:9999999999' }],
    ['git dir inode', { incarnation: 'v2:9999999999:3554154424', gitDirInode: '9999999999', filesystemFence: '16777233:9999999999:16777233:3554154424' }],
    ['canonical key', { key: '/other/.git\u0000/other/.git', gitDir: '/other/.git', commonDir: '/other/.git' }],
    ['root path', { path: '/renamed' }],
    ['unverified back-reference', { linkedWorktreeVerified: false }],
  ];
  for (const [label, patch] of refusals) {
    const result = store.revalidateSessionWorkspaceSelection(revalidateInput({ verifiedWorkspace: verifiedWorkspace(patch) }));
    assert.equal(result.accepted, false, label);
    assert.equal(result.reason, 'workspace_identity_changed', label);
    assert.equal(result.selectionChanged, false, label);
  }
  const stored = store.readSessionWorkspaceTracking('s1');
  assert.equal(stored.selection.workspaceIncarnation, LEGACY_INCARNATION, 'the durable selector is never rebound or erased');
  assert.equal(stored.selectionVersion, 1, 'a refused revalidation does not advance the selection');
  db.close();
});

test('a delayed identity CAS loses to a newer selection without touching activity order or history', () => {
  const { db, store } = memoryStore();
  seedLegacySelection(store);
  // A newer execution moves the selection forward while the older reconciliation is in flight.
  const newer = store.applySessionWorkspaceActivity({
    eventId: 'newer-execution', sessionId: 's1', sessionEpoch: 1, actorId: 'foreground-1',
    actorRole: 'foreground', sourceId: 'codex:s1', sourceEpoch: 'g1', sourceSeq: 9, activitySeq: 9,
    workspace: { key: '/repo-b\0/repo-b/.git', path: '/repo-b', incarnation: 'v2:700:800' },
    evidenceKind: 'executor-cwd', orderingKind: 'completion-observed',
    observedAt: '2026-10-08T00:00:00.000Z', phase: 'execution-completed', checkout: null,
  });
  assert.equal(newer.accepted, true);
  const before = store.readSessionWorkspaceTracking('s1');
  const stale = store.revalidateSessionWorkspaceSelection(revalidateInput());
  assert.equal(stale.accepted, false);
  assert.equal(stale.reason, 'selection_changed', 'the older CAS sees a newer selection version');
  const after = store.readSessionWorkspaceTracking('s1');
  assert.deepEqual(after.selection, before.selection);
  assert.equal(after.selectionVersion, before.selectionVersion);
  assert.equal(after.nextActivitySeq, before.nextActivitySeq);
  assert.deepEqual(after.history.map((entry) => [entry.workspaceKey, entry.activitySeq]),
    before.history.map((entry) => [entry.workspaceKey, entry.activitySeq]));
  assert.deepEqual(after.sourceCursors, before.sourceCursors);
  // A wrong expected key/incarnation is the same refusal, never a silent rebind.
  assert.equal(store.revalidateSessionWorkspaceSelection(revalidateInput({ expectedWorkspaceKey: 'other' })).reason, 'selection_changed');
  assert.equal(store.revalidateSessionWorkspaceSelection(revalidateInput({ sessionEpoch: 0 })).reason, 'stale_session_epoch');
  assert.equal(store.revalidateSessionWorkspaceSelection({ sessionId: 'missing', sessionEpoch: 1, expectedSelectionVersion: 0 }).reason, 'epoch_not_started');
  db.close();
});

test('a malformed or non-v2 observation is rejected without rebinding the durable selector', () => {
  const { db, store } = memoryStore();
  seedLegacySelection(store);
  for (const patch of [
    { incarnation: '1:2:3:4' },
    { filesystemFence: '16777233:1:16777233:2' },
    { filesystemFence: null },
    { filesystemFence: 'not-a-fence' },
    { linkedWorktreeVerified: 'true' },
    { gitDirInode: 3554154422 },
  ]) {
    const result = store.revalidateSessionWorkspaceSelection(revalidateInput({ verifiedWorkspace: verifiedWorkspace(patch) }));
    assert.equal(result.accepted, false, JSON.stringify(patch));
    assert.equal(result.reason, 'invalid_observation', JSON.stringify(patch));
  }
  assert.equal(store.readSessionWorkspaceTracking('s1').selection.workspaceIncarnation, LEGACY_INCARNATION);
  db.close();
});

test('beginSessionWorkspaceEpoch fences in-flight callbacks but retains durable provider cursors and bindings', () => {
  const { db, store } = memoryStore();
  seedLegacySelection(store);
  store.bindSessionWorkspaceActivitySource({ sessionId: 's1', sessionEpoch: 1, sourceId: 'codex:s1', sourceFingerprint: 'fp-1' });
  const before = store.readSessionWorkspaceTracking('s1');
  const second = store.beginSessionWorkspaceEpoch('s1');
  assert.equal(second.sessionEpoch, 2, 'the CTM epoch increments');
  assert.equal(second.schemaVersion, 2);
  assert.deepEqual(second.recentEventIds, before.recentEventIds, 'replay protection survives hydration');
  assert.deepEqual(second.sourceCursors, before.sourceCursors, 'durable source cursors survive');
  assert.deepEqual(second.sourceEpochs, before.sourceEpochs);
  assert.deepEqual(second.sourceBindings, before.sourceBindings);
  assert.equal(second.selection.workspaceIncarnation, LEGACY_INCARNATION, 'identity is revalidated, never reset');
  assert.equal(second.nextActivitySeq, before.nextActivitySeq);
  assert.equal(second.selectionVersion, before.selectionVersion);
  // The epoch fence still rejects a COMPLETE activity event from the fenced lifetime (built
  // from a full event shape, not from an owner-CAS input, so validate() passes and the epoch
  // check is the one that decides).
  assert.equal(store.applySessionWorkspaceActivity({
    eventId: 'fenced', sessionId: 's1', sessionEpoch: 1, actorId: 'foreground-1', actorRole: 'foreground',
    sourceId: 'codex:s1', sourceEpoch: 'g1', sourceSeq: 6, activitySeq: 6,
    workspace: { key: WORKSPACE_KEY, path: '/repo', incarnation: LEGACY_INCARNATION },
    evidenceKind: 'executor-cwd', orderingKind: 'completion-observed',
    observedAt: '2026-10-08T00:00:00.000Z', phase: 'execution-completed', checkout: null,
  }).reason, 'stale_session_epoch');
  db.close();
});

test('the owner allocates provider source generations and fences retired ones', () => {
  const { db, store } = memoryStore();
  seedLegacySelection(store);
  const first = store.bindSessionWorkspaceActivitySource({ sessionId: 's1', sessionEpoch: 1, sourceId: 'codex:s1', sourceFingerprint: 'fp-1' });
  assert.equal(first.accepted, true);
  assert.match(first.sourceEpoch, /^[0-9a-f-]{36}$/, 'the owner allocates a crypto.randomUUID epoch');
  // An unchanged fingerprint resumes the same generation and records no activity.
  const resumed = store.bindSessionWorkspaceActivitySource({ sessionId: 's1', sessionEpoch: 1, sourceId: 'codex:s1', sourceFingerprint: 'fp-1' });
  assert.equal(resumed.sourceEpoch, first.sourceEpoch);
  let stored = store.readSessionWorkspaceTracking('s1');
  assert.equal(stored.nextActivitySeq, 5, 'binding never advances activity');
  assert.equal(stored.sourceBindings['codex:s1'].epoch, first.sourceEpoch);
  // A bound event must carry the active generation.
  const bound = (eventId, sourceSeq, sourceEpoch) => ({ eventId, sessionId: 's1', sessionEpoch: 1, actorId: 'foreground-1',
    actorRole: 'foreground', sourceId: 'codex:s1', sourceEpoch, sourceSeq, activitySeq: sourceSeq,
    workspace: { key: WORKSPACE_KEY, path: '/repo', incarnation: STABLE_INCARNATION },
    evidenceKind: 'executor-cwd', orderingKind: 'completion-observed', observedAt: '2026-10-07T00:00:00.000Z', phase: 'execution-completed' });
  assert.equal(store.applySessionWorkspaceActivity(bound('retired', 6, 'g1')).reason, 'retired_source_epoch');
  assert.equal(store.applySessionWorkspaceActivity(bound('active', 6, first.sourceEpoch)).accepted, true);
  // Replacement requires the expectedSourceEpoch CAS and retires the prior cursor.
  assert.equal(store.bindSessionWorkspaceActivitySource({ sessionId: 's1', sessionEpoch: 1, sourceId: 'codex:s1', sourceFingerprint: 'fp-2' }).reason, 'source_binding_changed');
  assert.equal(store.bindSessionWorkspaceActivitySource({ sessionId: 's1', sessionEpoch: 1, sourceId: 'codex:s1', sourceFingerprint: 'fp-2', expectedSourceEpoch: 'wrong' }).reason, 'source_binding_changed');
  const replaced = store.bindSessionWorkspaceActivitySource({ sessionId: 's1', sessionEpoch: 1, sourceId: 'codex:s1', sourceFingerprint: 'fp-2', expectedSourceEpoch: first.sourceEpoch, resetReason: 'source_replaced' });
  assert.equal(replaced.accepted, true);
  assert.notEqual(replaced.sourceEpoch, first.sourceEpoch);
  stored = store.readSessionWorkspaceTracking('s1');
  assert.equal(stored.sourceCursors[`codex:s1\u0000${first.sourceEpoch}`].retired, true, 'the replaced cursor is retired');
  assert.equal(stored.sourceCursors[`codex:s1\u0000${replaced.sourceEpoch}`], undefined, 'the new generation starts clean');
  assert.equal(stored.sourceBindings['codex:s1'].fingerprint, 'fp-2');
  // A late event from the retired generation can never reactivate it.
  assert.equal(store.applySessionWorkspaceActivity(bound('late', 99, first.sourceEpoch)).reason, 'retired_source_epoch');
  // An in-place truncate of the same fingerprint still needs the CAS and a fresh generation.
  const truncated = store.bindSessionWorkspaceActivitySource({ sessionId: 's1', sessionEpoch: 1, sourceId: 'codex:s1', sourceFingerprint: 'fp-2', resetReason: 'source_truncated', expectedSourceEpoch: null });
  assert.equal(truncated.reason, 'source_binding_changed');
  const truncated2 = store.bindSessionWorkspaceActivitySource({ sessionId: 's1', sessionEpoch: 1, sourceId: 'codex:s1', sourceFingerprint: 'fp-2', resetReason: 'source_truncated', expectedSourceEpoch: replaced.sourceEpoch });
  assert.equal(truncated2.accepted, true);
  assert.notEqual(truncated2.sourceEpoch, replaced.sourceEpoch);
  // Invalid inputs are refused, never silently accepted.
  for (const patch of [{ sourceId: '' }, { sourceFingerprint: '' }, { resetReason: 'not-a-reason' }]) {
    assert.equal(store.bindSessionWorkspaceActivitySource({ sessionId: 's1', sessionEpoch: 1, sourceId: 'codex:s1', sourceFingerprint: 'fp-3', ...patch }).reason, 'invalid_source');
  }
  assert.equal(store.bindSessionWorkspaceActivitySource({ sessionId: 's1', sessionEpoch: 2, sourceId: 'codex:s1', sourceFingerprint: 'fp-3' }).reason, 'stale_session_epoch');
  assert.equal(store.bindSessionWorkspaceActivitySource({ sessionId: 'missing', sessionEpoch: 1, sourceId: 'x', sourceFingerprint: 'f' }).reason, 'epoch_not_started');
  db.close();
});

test('SQLite and PostgreSQL workspace owner actions agree on revalidation and source binding', async () => {
  const { db, store } = memoryStore();
  seedLegacySelection(store);
  // PG side: the same event stream through the shared owner actions over a fake pool.
  let stored = null;
  const sql = [];
  const client = { query: async (statement, params = []) => {
    sql.push(statement);
    if (statement.includes('SELECT state_json')) return { rows: stored == null ? [] : [{ state_json: stored }] };
    if (statement.includes('INSERT INTO ctm.session_workspace_activity') && params.length >= 3) stored = params[2];
    return { rows: [] };
  }, release() {} };
  const pool = { connect: async () => client, query: async (statement) => ({ rows: statement.includes('SELECT state_json') && stored != null ? [{ state_json: stored }] : [] }) };
  const pg = PG_HANDLERS;
  await pg.beginSessionWorkspaceEpoch(pool, ['s1']);
  await pg.applySessionWorkspaceActivity(pool, [{ eventId: 'legacy-execution', sessionId: 's1', sessionEpoch: 1, actorId: 'foreground-1',
    actorRole: 'foreground', sourceId: 'codex:s1', sourceEpoch: 'g1', sourceSeq: 5, activitySeq: 5,
    workspace: { key: WORKSPACE_KEY, path: '/repo', incarnation: LEGACY_INCARNATION },
    evidenceKind: 'executor-cwd', orderingKind: 'completion-observed', observedAt: '2026-10-07T20:45:08.593Z',
    phase: 'execution-completed', checkout: { kind: 'branch', ref: 'refs/heads/fix/delegate-auto-capability', branch: 'fix/delegate-auto-capability', oid: 'a'.repeat(40) } }]);
  const pgConverted = await pg.revalidateSessionWorkspaceSelection(pool, [revalidateInput()]);
  const sqConverted = store.revalidateSessionWorkspaceSelection(revalidateInput());
  assert.equal(pgConverted.accepted, true, pgConverted.reason);
  assert.deepEqual(pgConverted.state, sqConverted.state, 'both owners produce the same v2 state');
  assert.equal((await pg.readSessionWorkspaceTracking(pool, ['s1'])).selection.workspaceIncarnation, STABLE_INCARNATION);
  const pgRefused = await pg.revalidateSessionWorkspaceSelection(pool, [revalidateInput({ expectedSelectionVersion: 9 })]);
  assert.equal(pgRefused.reason, 'selection_changed');
  assert.equal(pgRefused.selectionChanged, false);
  const pgFirst = await pg.bindSessionWorkspaceActivitySource(pool, [{ sessionId: 's1', sessionEpoch: 1, sourceId: 'codex:s1', sourceFingerprint: 'fp-1' }]);
  const sqFirst = store.bindSessionWorkspaceActivitySource({ sessionId: 's1', sessionEpoch: 1, sourceId: 'codex:s1', sourceFingerprint: 'fp-1' }, { newSourceEpoch: () => pgFirst.sourceEpoch });
  assert.equal(pgFirst.accepted, true);
  assert.equal(sqFirst.sourceEpoch, pgFirst.sourceEpoch, 'the SQLite owner accepts an injected generation; the PG owner allocates its own');
  const pgReplaced = await pg.bindSessionWorkspaceActivitySource(pool, [{ sessionId: 's1', sessionEpoch: 1, sourceId: 'codex:s1', sourceFingerprint: 'fp-2', expectedSourceEpoch: pgFirst.sourceEpoch, resetReason: 'source_truncated' }]);
  const sqReplaced = store.bindSessionWorkspaceActivitySource({ sessionId: 's1', sessionEpoch: 1, sourceId: 'codex:s1', sourceFingerprint: 'fp-2', expectedSourceEpoch: pgFirst.sourceEpoch, resetReason: 'source_truncated' }, { newSourceEpoch: () => pgReplaced.sourceEpoch });
  assert.equal(pgReplaced.accepted, true);
  assert.equal(sqReplaced.accepted, true);
  assert.equal(sqReplaced.sourceEpoch, pgReplaced.sourceEpoch);
  assert.equal((await pg.readSessionWorkspaceTracking(pool, ['s1'])).sourceCursors[`codex:s1\u0000${pgFirst.sourceEpoch}`].retired, true);
  assert.equal(store.readSessionWorkspaceTracking('s1').sourceCursors[`codex:s1\u0000${pgFirst.sourceEpoch}`].retired, true);
  assert.equal((await pg.bindSessionWorkspaceActivitySource(pool, [{ sessionId: 's1', sessionEpoch: 1, sourceId: 'codex:s1', sourceFingerprint: 'fp-3' }])).reason, 'source_binding_changed');
  assert.equal(store.bindSessionWorkspaceActivitySource({ sessionId: 's1', sessionEpoch: 1, sourceId: 'codex:s1', sourceFingerprint: 'fp-3' }).reason, 'source_binding_changed');
  assert.equal((await pg.revalidateSessionWorkspaceSelection(pool, [{ sessionId: 'absent', sessionEpoch: 1, expectedSelectionVersion: 0 }])).reason, 'epoch_not_started');
  db.close();
});

test('the workspace reducer module Memda loads exports the same surface and behaviour', () => {
  // The two files are DISTINCT physical modules, so function-object identity is a reference
  // check, not a contract. Compare the surface and the behaviour on one meaningful event.
  const memda = require('@memda/shared/storage/session-workspace-activity');
  for (const name of ['cloneState', 'emptyState', 'filesystemFence', 'parseWorkspaceIncarnation',
    'reduceWorkspaceActivity', 'revalidateWorkspaceSelection', 'bindWorkspaceActivitySource', 'workspaceIncarnationV2']) {
    assert.equal(typeof memda[name], 'function', `memda copy must export ${name}`);
  }
  assert.equal(memda.SCHEMA_VERSION, workspaceActivity.SCHEMA_VERSION);
  const commonEvent = {
    eventId: 'vendored-parity', sessionId: 's1', sessionEpoch: 1, actorId: 'foreground-1',
    actorRole: 'foreground', sourceId: 'codex:s1', sourceEpoch: 'g1', sourceSeq: 5, activitySeq: 5,
    workspace: { key: WORKSPACE_KEY, path: '/repo', incarnation: LEGACY_INCARNATION },
    evidenceKind: 'executor-cwd', orderingKind: 'completion-observed',
    observedAt: '2026-10-07T20:45:08.593Z', phase: 'execution-completed',
    checkout: { kind: 'branch', ref: 'refs/heads/main', branch: 'main', oid: 'a'.repeat(40) },
  };
  assert.deepEqual(memda.reduceWorkspaceActivity(null, commonEvent),
    workspaceActivity.reduceWorkspaceActivity(null, commonEvent), 'both copies reduce an event identically');
  assert.deepEqual(memda.revalidateWorkspaceSelection(null, { sessionId: 's1', sessionEpoch: 1 }),
    workspaceActivity.revalidateWorkspaceSelection(null, { sessionId: 's1', sessionEpoch: 1 }));
});

test('both owners normalize a cold `{}` seed and a v1 row to the same complete v2 state', async () => {
  // The PG seed inserts the literal '{}'. A fake that MATERIALIZES that seed (rather than
  // leaving the row missing) is what makes the first begin read the cold row back.
  let stored = null;
  const client = { query: async (statement, params = []) => {
    if (statement.includes('SELECT state_json')) return { rows: stored == null ? [] : [{ state_json: stored }] };
    if (statement.includes('INSERT INTO ctm.session_workspace_activity')) {
      if (statement.includes('DO NOTHING')) stored = '{}';
      else if (params.length >= 3) stored = params[2];
    }
    return { rows: [] };
  }, release() {} };
  const pool = { connect: async () => client, query: async () => ({ rows: [] }) };
  const pgCold = await PG_HANDLERS.beginSessionWorkspaceEpoch(pool, ['cold']);
  const { db, store } = memoryStore();
  const sqliteCold = store.beginSessionWorkspaceEpoch('cold');
  assert.deepEqual(pgCold, sqliteCold, 'a cold `{}` row upgrades to the same complete v2 shape in both owners');
  assert.equal(sqliteCold.schemaVersion, 2);
  assert.equal(sqliteCold.sessionEpoch, 1);
  assert.equal(sqliteCold.selection, null);
  assert.deepEqual(sqliteCold.history, []);
  assert.deepEqual(sqliteCold.sourceCursors, {});
  assert.deepEqual(sqliteCold.sourceEpochs, {});
  assert.deepEqual(sqliteCold.recentEventIds, []);
  assert.deepEqual(sqliteCold.sourceBindings, {});
  assert.equal(sqliteCold.nextActivitySeq, 0);
  assert.equal(sqliteCold.selectionVersion, 0);
  // A v1 row (no sourceBindings, schemaVersion 1) upgrades to the same complete shape.
  db.prepare(`INSERT INTO session_workspace_activity (session_id, session_epoch, state_json, updated_at)
    VALUES (?, ?, ?, datetime('now'))`).run('v1row', 3, JSON.stringify({
    schemaVersion: 1, sessionId: 'v1row', sessionEpoch: 3, nextActivitySeq: 4, selectionVersion: 1,
    selection: null, history: [], sourceCursors: { 'codex\u0000g1': { seq: 4, lastActivitySeq: 4, retired: false } },
    sourceEpochs: { codex: { epoch: 'g1', lastActivitySeq: 4 } }, recentEventIds: ['e1'],
  }));
  const upgraded = store.beginSessionWorkspaceEpoch('v1row');
  assert.equal(upgraded.sessionEpoch, 4);
  assert.equal(upgraded.schemaVersion, 2);
  assert.deepEqual(upgraded.sourceBindings, {}, 'the v2 field is materialized, not left undefined');
  assert.deepEqual(upgraded.sourceCursors, { 'codex\u0000g1': { seq: 4, lastActivitySeq: 4, retired: false } });
  assert.deepEqual(upgraded.recentEventIds, ['e1']);
  assert.equal(upgraded.nextActivitySeq, 4);
  db.close();
});

test('the owner refuses new source generations past SOURCE_CAP instead of evicting active bindings', () => {
  const { db, store } = memoryStore();
  seedLegacySelection(store);
  const epochs = [];
  for (let i = 0; i < 64; i += 1) {
    const bound = store.bindSessionWorkspaceActivitySource({ sessionId: 's1', sessionEpoch: 1, sourceId: `src-${i}`, sourceFingerprint: `fp-${i}` });
    assert.equal(bound.accepted, true, `src-${i}: ${bound.reason}`);
    epochs.push(bound.sourceEpoch);
  }
  const before = store.readSessionWorkspaceTracking('s1').sourceBindings;
  assert.equal(Object.keys(before).length, 64);
  // A 65th NEW source is an honest admission failure — never a silent eviction of another
  // source's active binding, which would let that source's late events bypass the fence.
  const refused = store.bindSessionWorkspaceActivitySource({ sessionId: 's1', sessionEpoch: 1, sourceId: 'src-64', sourceFingerprint: 'fp-64' });
  assert.equal(refused.accepted, false);
  assert.equal(refused.reason, 'source_capacity');
  assert.equal(refused.sourceEpoch, null);
  const after = store.readSessionWorkspaceTracking('s1').sourceBindings;
  assert.deepEqual(after, before, 'every existing binding is preserved');
  assert.equal(after['src-64'], undefined);
  assert.equal(after['src-0'].epoch, epochs[0]);
  // At the cap an existing binding still resumes and still replaces through its CAS.
  assert.equal(store.bindSessionWorkspaceActivitySource({ sessionId: 's1', sessionEpoch: 1, sourceId: 'src-0', sourceFingerprint: 'fp-0' }).sourceEpoch, epochs[0]);
  const replaced = store.bindSessionWorkspaceActivitySource({ sessionId: 's1', sessionEpoch: 1, sourceId: 'src-0', sourceFingerprint: 'fp-0b', expectedSourceEpoch: epochs[0], resetReason: 'source_replaced' });
  assert.equal(replaced.accepted, true, replaced.reason);
  assert.notEqual(replaced.sourceEpoch, epochs[0]);
  // A late event from the earlier generation of that source remains fenced.
  const boundEvent = (eventId, sourceSeq, sourceEpoch) => ({ eventId, sessionId: 's1', sessionEpoch: 1,
    actorId: 'foreground-1', actorRole: 'foreground', sourceId: 'src-0', sourceEpoch, sourceSeq, activitySeq: sourceSeq,
    workspace: { key: WORKSPACE_KEY, path: '/repo', incarnation: STABLE_INCARNATION },
    evidenceKind: 'executor-cwd', orderingKind: 'completion-observed',
    observedAt: '2026-10-07T00:00:00.000Z', phase: 'execution-completed' });
  assert.equal(store.applySessionWorkspaceActivity(boundEvent('late-src-0', 3, epochs[0])).reason, 'retired_source_epoch');
  assert.equal(store.applySessionWorkspaceActivity(boundEvent('active-src-0', 3, replaced.sourceEpoch)).accepted, true);
  // A malformed source scalar is refused rather than accepted without a binding.
  assert.equal(store.bindSessionWorkspaceActivitySource({ sessionId: 's1', sessionEpoch: 1, sourceId: 'x'.repeat(513), sourceFingerprint: 'f' }).reason, 'invalid_source');
  assert.equal(store.bindSessionWorkspaceActivitySource({ sessionId: 's1', sessionEpoch: 1, sourceId: 'fresh-source', sourceFingerprint: 'y'.repeat(513) }).reason, 'invalid_source');
  assert.equal(store.readSessionWorkspaceTracking('s1').sourceBindings['fresh-source'], undefined);
  db.close();
});

test('a delayed caller cannot rebind a source generation through the unchanged-fingerprint join', () => {
  const { db, store } = memoryStore();
  seedLegacySelection(store);
  const before = store.readSessionWorkspaceTracking('s1');
  const bind = (patch = {}) => store.bindSessionWorkspaceActivitySource({
    sessionId: 's1', sessionEpoch: 1, sourceId: 'codex:s1', sourceFingerprint: 'fp-1', ...patch,
  });
  const first = bind();
  assert.equal(first.accepted, true, first.reason);
  assert.match(first.sourceEpoch, /^[0-9a-f-]{36}$/);
  // A same-inode truncate with the unchanged fingerprint advances g1 -> g2 (expectedSourceEpoch
  // names the generation being replaced).
  const truncated = bind({ expectedSourceEpoch: first.sourceEpoch, resetReason: 'source_truncated' });
  assert.equal(truncated.accepted, true, truncated.reason);
  assert.notEqual(truncated.sourceEpoch, first.sourceEpoch);
  const afterTruncate = store.readSessionWorkspaceTracking('s1');
  assert.equal(afterTruncate.sourceBindings['codex:s1'].epoch, truncated.sourceEpoch);
  assert.equal(afterTruncate.sourceCursors[`codex:s1\u0000${first.sourceEpoch}`].retired, true,
    'the retired first-generation cursor is fenced');
  // A DELAYED caller still carrying g1 and the unchanged fingerprint must NOT be rebound to g2:
  // the named epoch is the fence, even though the fingerprint would otherwise join.
  const stale = bind({ expectedSourceEpoch: first.sourceEpoch });
  assert.equal(stale.accepted, false);
  assert.equal(stale.reason, 'source_binding_changed');
  assert.equal(stale.sourceEpoch, truncated.sourceEpoch, 'the ACTIVE generation is reported, never replaced');
  const preserved = store.readSessionWorkspaceTracking('s1');
  assert.deepEqual(preserved.sourceBindings, afterTruncate.sourceBindings, 'the active binding is preserved');
  assert.deepEqual(preserved.sourceCursors, afterTruncate.sourceCursors, 'every cursor of the refused state is preserved');
  assert.equal(preserved.selectionVersion, before.selectionVersion, 'a refused fence moves no selection');
  assert.equal(preserved.nextActivitySeq, before.nextActivitySeq, 'a refused fence records no activity');
  // Naming the CURRENT epoch joins g2 without recording activity...
  const current = bind({ expectedSourceEpoch: truncated.sourceEpoch });
  assert.equal(current.accepted, true, current.reason);
  assert.equal(current.sourceEpoch, truncated.sourceEpoch);
  // ...and so does the deliberate initial/hydration join with no expected epoch at all.
  const hydrated = bind();
  assert.equal(hydrated.accepted, true, hydrated.reason);
  assert.equal(hydrated.sourceEpoch, truncated.sourceEpoch);
  const joined = store.readSessionWorkspaceTracking('s1');
  assert.equal(joined.nextActivitySeq, before.nextActivitySeq, 'a join records no activity');
  assert.deepEqual(joined.sourceBindings, afterTruncate.sourceBindings);
  // Late g1 activity is still fenced after every join above...
  const boundEvent = (eventId, sourceEpoch) => ({ eventId, sessionId: 's1', sessionEpoch: 1,
    actorId: 'foreground-1', actorRole: 'foreground', sourceId: 'codex:s1', sourceEpoch, sourceSeq: 9, activitySeq: 9,
    workspace: { key: WORKSPACE_KEY, path: '/repo', incarnation: LEGACY_INCARNATION },
    evidenceKind: 'executor-cwd', orderingKind: 'completion-observed',
    observedAt: '2026-10-08T00:00:00.000Z', phase: 'execution-completed', checkout: null });
  assert.equal(store.applySessionWorkspaceActivity(boundEvent('late-g1', first.sourceEpoch)).reason, 'retired_source_epoch');
  // ...while the active generation still accepts its own event.
  assert.equal(store.applySessionWorkspaceActivity(boundEvent('active-g2', truncated.sourceEpoch)).accepted, true);
  // Replacing g2 still requires naming g2.
  assert.equal(bind({ sourceFingerprint: 'fp-2' }).reason, 'source_binding_changed');
  assert.equal(bind({ sourceFingerprint: 'fp-2', expectedSourceEpoch: first.sourceEpoch }).reason, 'source_binding_changed');
  assert.equal(bind({ sourceFingerprint: 'fp-2', expectedSourceEpoch: truncated.sourceEpoch }).accepted, true);
  db.close();
});

// Lifecycle precondition, PostgreSQL parity. `beginSessionWorkspaceEpoch` is the ONLY writer
// that may create the lifecycle row. A mutation on a session that never started an epoch must
// refuse with `epoch_not_started` and leave no row behind — exactly as the SQLite owner reports
// it. The defect this fences: a SEED inside `transactional` materialized the literal `{}`, a
// truthy prior, so the reducer accepted the event for a session that never started.
test('an unseeded PostgreSQL session refuses every owner mutation and creates no lifecycle row', async () => {
  const { rows, sql, pool } = pgMemoryPool();
  const { db, store } = memoryStore();
  const sessionId = 'never-started';
  const activity = { eventId: 'early-activity', sessionId, sessionEpoch: 1, actorId: 'foreground-1',
    actorRole: 'foreground', sourceId: 'codex:never-started', sourceEpoch: 'g1', sourceSeq: 1, activitySeq: 1,
    workspace: { key: WORKSPACE_KEY, path: '/repo', incarnation: STABLE_INCARNATION },
    evidenceKind: 'executor-cwd', orderingKind: 'completion-observed',
    observedAt: '2026-10-07T00:00:00.000Z', phase: 'execution-completed' };
  const bindInput = { sessionId, sessionEpoch: 1, sourceId: 'codex:never-started', sourceFingerprint: 'fp-1' };
  const pgApplied = await PG_HANDLERS.applySessionWorkspaceActivity(pool, [activity]);
  const pgRevalidated = await PG_HANDLERS.revalidateSessionWorkspaceSelection(pool, [revalidateInput({ sessionId })]);
  const pgBound = await PG_HANDLERS.bindSessionWorkspaceActivitySource(pool, [bindInput]);
  const refusalSql = sql.slice();
  for (const result of [pgApplied, pgRevalidated, pgBound]) {
    assert.equal(result.accepted, false, 'a never-started session accepts nothing');
    assert.equal(result.reason, 'epoch_not_started');
  }
  assert.equal(pgApplied.state, null);
  assert.equal(pgBound.sourceEpoch, null);
  assert.equal(pgRevalidated.selectionChanged, false);
  assert.equal(rows.size, 0, 'no owner mutation creates the lifecycle row');
  assert.equal(refusalSql.some((statement) => statement.includes('DO NOTHING')), false,
    'only beginSessionWorkspaceEpoch may seed the lifecycle row');
  // The SQLite owner reports the SAME refusal for the same never-started session, and its table
  // stays empty too — parity of behaviour, not just of the reason string.
  const sqApplied = store.applySessionWorkspaceActivity(activity);
  const sqRevalidated = store.revalidateSessionWorkspaceSelection(revalidateInput({ sessionId }));
  const sqBound = store.bindSessionWorkspaceActivitySource(bindInput);
  assert.deepEqual(pgApplied, sqApplied);
  assert.deepEqual(pgRevalidated, sqRevalidated);
  assert.deepEqual(pgBound, sqBound);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_workspace_activity').get().n, 0);
  // Fixture control: this fake really does MATERIALIZE `DO NOTHING` as `{}` — pointing it at a
  // session that already holds that cold seed reproduces the wrong acceptance the fix fences out,
  // so the assertions above are a live fence and not an artifact of an inert fake.
  const seeded = pgMemoryPool();
  seeded.rows.set('cold-seed', '{}');
  const wrong = await PG_HANDLERS.applySessionWorkspaceActivity(seeded.pool, [{ ...activity, sessionId: 'cold-seed' }]);
  assert.equal(wrong.accepted, true, 'a materialized `{}` prior is what the seed-inside-transaction defect looked like');
  assert.equal(wrong.reason, null);
  // After the ONLY sanctioned writer runs, the same stream is accepted...
  const begun = await PG_HANDLERS.beginSessionWorkspaceEpoch(pool, [sessionId]);
  assert.equal(begun.sessionEpoch, 1);
  assert.equal(rows.size, 1, 'beginSessionWorkspaceEpoch seeds the lifecycle row');
  assert.equal(sql.some((statement) => statement.includes('DO NOTHING')), true);
  const pgAccepted = await PG_HANDLERS.applySessionWorkspaceActivity(pool, [activity]);
  assert.equal(pgAccepted.accepted, true, pgAccepted.reason);
  assert.equal((await PG_HANDLERS.readSessionWorkspaceTracking(pool, [sessionId])).selection.workspaceKey, WORKSPACE_KEY);
  const sqBegun = store.beginSessionWorkspaceEpoch(sessionId);
  assert.equal(sqBegun.sessionEpoch, 1);
  const sqAccepted = store.applySessionWorkspaceActivity(activity);
  assert.equal(sqAccepted.accepted, true, sqAccepted.reason);
  assert.deepEqual(pgAccepted.state, sqAccepted.state, 'both owners persist the same accepted v2 state');
  // ...and an event still carrying the pre-begin epoch is fenced by the owner, not retagged.
  assert.equal((await PG_HANDLERS.beginSessionWorkspaceEpoch(pool, [sessionId])).sessionEpoch, 2);
  assert.equal(store.beginSessionWorkspaceEpoch(sessionId).sessionEpoch, 2);
  const pgStale = await PG_HANDLERS.applySessionWorkspaceActivity(pool, [activity]);
  const sqStale = store.applySessionWorkspaceActivity(activity);
  assert.equal(pgStale.accepted, false);
  assert.equal(pgStale.reason, 'stale_session_epoch');
  assert.deepEqual(pgStale, sqStale);
  assert.equal((await PG_HANDLERS.readSessionWorkspaceTracking(pool, [sessionId])).sessionEpoch, 2);
  assert.equal(store.readSessionWorkspaceTracking(sessionId).sessionEpoch, 2);
  assert.equal(rows.size, 1, 'a refused event still creates no additional row');
  db.close();
});

// Replay durability under retention pressure (native replay). The cursor table keeps at most 64
// entries, but a source whose binding never changed must not lose its high-water cursor because
// OTHER sources rotated: otherwise a re-delivered event is recorded as new — silently corrupting
// activity ordering and, for a foreground source, the selected workspace. Retirement is fenced by
// the binding epoch, which is what makes it safe to evict retired cursors preferentially.
test('an active bound source cursor survives 140 rotations of another source and still refuses replay', async () => {
  const workspace = { key: WORKSPACE_KEY, path: '/repo', incarnation: STABLE_INCARNATION };
  const SOURCE_IDS = Array.from({ length: 64 }, (_, index) => `src-${index}`);
  const ROTATIONS = 140; // > RECENT_EVENT_CAP (128), so the oldest event IDs are long evicted
  const event = (sessionId, sourceId, sourceEpoch, sourceSeq, activitySeq, eventId) => ({
    eventId, sessionId, sessionEpoch: 1, actorId: 'foreground-1', actorRole: 'foreground',
    sourceId, sourceEpoch, sourceSeq, activitySeq, workspace,
    evidenceKind: 'executor-cwd', orderingKind: 'completion-observed',
    observedAt: '2026-10-07T00:00:00.000Z', phase: 'execution-completed' });
  const activeCursorKeys = (ids, epochs, bindings) => ids.map((id) => `${id}\u0000${bindings[id] ? bindings[id].epoch : epochs.get(id)}`);

  // ---- SQLite owner: the real reducer through the real store --------------------------------
  const { db, store } = memoryStore();
  const sessionId = 'rotation-sqlite';
  assert.equal(store.beginSessionWorkspaceEpoch(sessionId).sessionEpoch, 1);
  const epochs = new Map();
  for (const sourceId of SOURCE_IDS) {
    const bound = store.bindSessionWorkspaceActivitySource({ sessionId, sessionEpoch: 1, sourceId,
      sourceFingerprint: `fp-${sourceId}` });
    assert.equal(bound.accepted, true, `${sourceId}: ${bound.reason}`);
    epochs.set(sourceId, bound.sourceEpoch);
  }
  let activitySeq = 0;
  for (const sourceId of SOURCE_IDS) {
    activitySeq += 1;
    const applied = store.applySessionWorkspaceActivity(
      event(sessionId, sourceId, epochs.get(sourceId), 1, activitySeq, `first-${sourceId}`));
    assert.equal(applied.accepted, true, `${sourceId}: ${applied.reason}`);
  }
  const originalSrc63 = epochs.get('src-63');
  for (let rotation = 0; rotation < ROTATIONS; rotation += 1) {
    const replaced = store.bindSessionWorkspaceActivitySource({ sessionId, sessionEpoch: 1,
      sourceId: 'src-63', sourceFingerprint: `fp-src-63-${rotation}`,
      expectedSourceEpoch: epochs.get('src-63'), resetReason: 'source_truncated' });
    assert.equal(replaced.accepted, true, `rotation ${rotation}: ${replaced.reason}`);
    epochs.set('src-63', replaced.sourceEpoch);
    activitySeq += 1;
    const applied = store.applySessionWorkspaceActivity(
      event(sessionId, 'src-63', replaced.sourceEpoch, 1, activitySeq, `rotate-${rotation}`));
    assert.equal(applied.accepted, true, `rotation ${rotation}: ${applied.reason}`);
  }
  const rotated = store.readSessionWorkspaceTracking(sessionId);
  assert.equal(rotated.recentEventIds.includes('first-src-0'), false,
    'the 128-event retention window has already forgotten src-0');
  assert.equal(Object.keys(rotated.sourceBindings).length, 64, 'every active binding is retained');
  assert.equal(Object.keys(rotated.sourceCursors).length, 64);
  for (const key of activeCursorKeys(SOURCE_IDS, epochs, rotated.sourceBindings)) {
    assert.equal(Boolean(rotated.sourceCursors[key]), true, `active cursor ${key} must be retained`);
  }
  assert.equal(rotated.sourceCursors[`src-63\u0000${originalSrc63}`], undefined,
    'the retired generations are the evictable ones, and they were evicted');
  // Replaying src-0's ORIGINAL sequence is a replay, not a new observation: src-0's binding never
  // changed, so its cursor must still carry the high-water mark even though the event ID is gone.
  const beforeReplay = store.readSessionWorkspaceTracking(sessionId);
  const replay = store.applySessionWorkspaceActivity(
    event(sessionId, 'src-0', epochs.get('src-0'), 1, 1, 'first-src-0'));
  assert.equal(replay.accepted, false);
  assert.equal(replay.reason, 'source_replay');
  assert.equal(replay.selectionChanged, false);
  const afterReplay = store.readSessionWorkspaceTracking(sessionId);
  assert.equal(afterReplay.nextActivitySeq, beforeReplay.nextActivitySeq, 'a refusal records no activity');
  assert.equal(afterReplay.selectionVersion, beforeReplay.selectionVersion, 'a refusal moves no selection');
  assert.deepEqual(afterReplay.selection, beforeReplay.selection);
  assert.deepEqual(afterReplay.sourceCursors, beforeReplay.sourceCursors, 'a refusal evicts nothing');
  // ...while the next genuine src-0 sequence is still accepted.
  const fresh = store.applySessionWorkspaceActivity(
    event(sessionId, 'src-0', epochs.get('src-0'), 2, activitySeq + 1, 'src-0-seq2'));
  assert.equal(fresh.accepted, true, fresh.reason);
  // A late event from a retired src-63 generation is refused by the BINDING epoch, i.e. even
  // though that generation's cursor was evicted by the cap.
  const late = store.applySessionWorkspaceActivity(
    event(sessionId, 'src-63', originalSrc63, 1, activitySeq + 2, 'late-original-src-63'));
  assert.equal(late.accepted, false);
  assert.equal(late.reason, 'retired_source_epoch');
  // Resets with NO activity must stay bounded too: the pre-fix bind wrote one retired cursor per
  // reset and never capped them, so a session could grow without bound and forget live cursors.
  const resetSession = 'reset-only-sqlite';
  assert.equal(store.beginSessionWorkspaceEpoch(resetSession).sessionEpoch, 1);
  const firstBind = store.bindSessionWorkspaceActivitySource({ sessionId: resetSession, sessionEpoch: 1,
    sourceId: 'src-r', sourceFingerprint: 'fp-r0' });
  assert.equal(firstBind.accepted, true, firstBind.reason);
  let resetEpoch = firstBind.sourceEpoch;
  const beforeResets = store.readSessionWorkspaceTracking(resetSession);
  for (let reset = 0; reset < ROTATIONS; reset += 1) {
    const replaced = store.bindSessionWorkspaceActivitySource({ sessionId: resetSession, sessionEpoch: 1,
      sourceId: 'src-r', sourceFingerprint: `fp-r${reset + 1}`,
      expectedSourceEpoch: resetEpoch, resetReason: 'source_replaced' });
    assert.equal(replaced.accepted, true, `reset ${reset}: ${replaced.reason}`);
    resetEpoch = replaced.sourceEpoch;
  }
  const afterResets = store.readSessionWorkspaceTracking(resetSession);
  assert.ok(Object.keys(afterResets.sourceCursors).length <= 64,
    `resets without activity must stay capped, saw ${Object.keys(afterResets.sourceCursors).length}`);
  assert.equal(Object.keys(afterResets.sourceBindings).length, 1);
  assert.equal(afterResets.sourceCursors[`src-r\u0000${resetEpoch}`], undefined,
    'a bound generation with no events has no cursor to protect');
  assert.equal(afterResets.nextActivitySeq, beforeResets.nextActivitySeq, 'resets record no activity');
  assert.equal(afterResets.selectionVersion, beforeResets.selectionVersion);
  assert.equal(afterResets.selection, null);
  assert.deepEqual(afterResets.recentEventIds, []);
  assert.deepEqual(afterResets.sourceEpochs, {});

  // ---- PostgreSQL owner: same reducer, same invariants through the faithful row-map fixture ---
  const { pool } = pgMemoryPool();
  const pgSession = 'rotation-pg';
  await PG_HANDLERS.beginSessionWorkspaceEpoch(pool, [pgSession]);
  const pgEpochs = new Map();
  for (const sourceId of SOURCE_IDS) {
    const bound = await PG_HANDLERS.bindSessionWorkspaceActivitySource(pool, [{ sessionId: pgSession,
      sessionEpoch: 1, sourceId, sourceFingerprint: `fp-${sourceId}` }]);
    assert.equal(bound.accepted, true, `pg ${sourceId}: ${bound.reason}`);
    pgEpochs.set(sourceId, bound.sourceEpoch);
  }
  let pgSeq = 0;
  for (const sourceId of SOURCE_IDS) {
    pgSeq += 1;
    const applied = await PG_HANDLERS.applySessionWorkspaceActivity(pool,
      [event(pgSession, sourceId, pgEpochs.get(sourceId), 1, pgSeq, `first-${sourceId}`)]);
    assert.equal(applied.accepted, true, `pg ${sourceId}: ${applied.reason}`);
  }
  const pgOriginalSrc63 = pgEpochs.get('src-63');
  for (let rotation = 0; rotation < ROTATIONS; rotation += 1) {
    const replaced = await PG_HANDLERS.bindSessionWorkspaceActivitySource(pool, [{ sessionId: pgSession,
      sessionEpoch: 1, sourceId: 'src-63', sourceFingerprint: `fp-src-63-${rotation}`,
      expectedSourceEpoch: pgEpochs.get('src-63'), resetReason: 'source_truncated' }]);
    assert.equal(replaced.accepted, true, `pg rotation ${rotation}: ${replaced.reason}`);
    pgEpochs.set('src-63', replaced.sourceEpoch);
    pgSeq += 1;
    const applied = await PG_HANDLERS.applySessionWorkspaceActivity(pool,
      [event(pgSession, 'src-63', replaced.sourceEpoch, 1, pgSeq, `rotate-${rotation}`)]);
    assert.equal(applied.accepted, true, `pg rotation ${rotation}: ${applied.reason}`);
  }
  const pgRotated = await PG_HANDLERS.readSessionWorkspaceTracking(pool, [pgSession]);
  assert.equal(pgRotated.recentEventIds.includes('first-src-0'), false);
  assert.equal(Object.keys(pgRotated.sourceBindings).length, 64);
  assert.equal(Object.keys(pgRotated.sourceCursors).length, 64);
  for (const key of activeCursorKeys(SOURCE_IDS, pgEpochs, pgRotated.sourceBindings)) {
    assert.equal(Boolean(pgRotated.sourceCursors[key]), true, `pg active cursor ${key} must be retained`);
  }
  const pgBeforeReplay = await PG_HANDLERS.readSessionWorkspaceTracking(pool, [pgSession]);
  const pgReplay = await PG_HANDLERS.applySessionWorkspaceActivity(pool,
    [event(pgSession, 'src-0', pgEpochs.get('src-0'), 1, 1, 'first-src-0')]);
  assert.equal(pgReplay.accepted, false);
  assert.equal(pgReplay.reason, 'source_replay');
  const pgAfterReplay = await PG_HANDLERS.readSessionWorkspaceTracking(pool, [pgSession]);
  assert.deepEqual(pgAfterReplay, pgBeforeReplay, 'a refused replay leaves the PostgreSQL row byte-identical');
  const pgFresh = await PG_HANDLERS.applySessionWorkspaceActivity(pool,
    [event(pgSession, 'src-0', pgEpochs.get('src-0'), 2, pgSeq + 1, 'src-0-seq2')]);
  assert.equal(pgFresh.accepted, true, pgFresh.reason);
  const pgLate = await PG_HANDLERS.applySessionWorkspaceActivity(pool,
    [event(pgSession, 'src-63', pgOriginalSrc63, 1, pgSeq + 2, 'late-original-src-63')]);
  assert.equal(pgLate.accepted, false);
  assert.equal(pgLate.reason, 'retired_source_epoch');
  db.close();
});
