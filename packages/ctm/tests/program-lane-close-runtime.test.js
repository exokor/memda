'use strict';

// @test-inputs: ../server/parts/39-handle-kill.js ../server/parts/26-record-lifecycle.js ../lib/program/lane-close.js
//   ../lib/park-composer-draft.js ../lib/terminal-composer.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js

// `closeLaneRuntime` — the ONE runtime close a program lane goes through.
//
//   *      a PLACEHOLDER (no ptyProcess) and a PTY session both end with `S.sessions.has(id) === false`
//          and `_retireStartupTaskForUserClose` called with 'program_lane_end'
//   *      a stale draft's TEXT (capped at LANE_CLOSE_DRAFT_MAX_CHARS) comes back in the result
//   *      a gate blocker (running / draft-recent / background-shell) DEFERS the close: the session
//          stays in the map, nothing is retired, and the blockers are named — a PIN does not
//   *      an id this CTM does not hold answers `absent` (no close, no retire)
//
// Tier: unit. The real close path (`closeSessionByOwner`) over a fake session map, fake PTYs and a fake
// hub socket: no agent runs, no port is opened, no child process is spawned and no service is touched.
// The `S` keys and the module exports it patches are snapshotted and put back.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const S = require('../server/state');
const phandleKill = require('../server/parts/39-handle-kill');
const apiInstance = require('../server/parts/48-api-instance');
const getHeadless = require('../server/parts/08-get-headless');
const wsOutbound = require('../server/parts/01-ws-outbound');
const heartbeatToken = require('../server/parts/46-heartbeat-token');
const waitState = require('../server/parts/30-wait-state');
const fireResume = require('../server/parts/33-fire-resume');
const recordLifecycle = require('../server/parts/26-record-lifecycle');
const { createProgramStore } = require('../lib/storage/program-store');
const { LANE_CLOSE_DRAFT_MAX_CHARS, LANE_CLOSE_REASON } = require('../lib/program/lane-close');

const OPEN_DBS = [];
after(() => {
  for (const db of OPEN_DBS) db.close();
});

const PLACEHOLDER = 'sess-placeholder-0001';
const PTY = 'sess-pty-0002';

const S_KEYS = ['sessions', '_ownerRecovery', 'delegateWorker', 'RESUME_LIFECYCLE_V2_ENABLED', 'agentSessionKernel',
  'sessionDiagnostics', '_killSessionProcess', 'sessionForWorkspaceBinding', 'resolveSessionWorkspaceBinding',
  '_instanceIdentityAccess', 'dbModule', '_deps', 'readComposerDraft', '_statusLedgerVerdict', '_ledgerLiveStatus',
  '_sessionWorkspaceBindingCache', '_sessionWorktreeStatusCache', '_richWorktreesCache', '_richWorktreesInFlight'];
const MODULE_PATCHES = [
  [apiInstance, '_sessionOwnerDecision', () => ({ ok: true, sessionId: 'stub', reason: 'untracked' })],
  [waitState, '_resolveHookApproval', () => {}],
  [fireResume, 'clearSessionResumeBlocked', () => {}],
  [heartbeatToken, 'broadcastSessionList', () => {}],
  [wsOutbound, '_wsSend', () => true],
  [getHeadless, '_retireStartupTaskForUserClose', async (id, label) => { world.calls.push(['retire', id, label]); return { retired: true }; }],
  [getHeadless, '_destroySession', async (id) => { world.calls.push(['destroy', id]); S.sessions.delete(id); }],
  // The view is the gate's input and is built from the runtime session record; it is stubbed to
  // the fields `_sessionLifecycleView` reports, so a fixture's own knobs ARE its server verdict.
  [recordLifecycle, '_sessionLifecycleView', (session) => ({
    id: session.id,
    state: 'live',
    liveStatus: session.liveStatus || 'idle',
    hasPendingApproval: !!session.hasPendingApproval,
    hasPendingInput: !!session.hasPendingInput,
    queueDepth: Number(session.queueDepth || 0),
    composerDraft: (session._parkComposerDraft && session._parkComposerDraft.state) || 'unread',
    pinned: !!session.pinned,
    hasBackgroundShell: !!session.hasBackgroundShell,
  })],
];

let world = null;

function realStore() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  return { db, store };
}

/**
 * One test world: the real close path over a fake session map. `sessions` are plain records — a
 * `ptyProcess` is any truthy value (the PTY branch never touches it beyond signalling).
 */
function installWorld(sessions = []) {
  const { db, store } = realStore();
  world = {
    db, store, calls: [],
    saved: new Map(S_KEYS.map((key) => [key, S[key]])),
    savedPatches: MODULE_PATCHES.map(([mod, key]) => [mod, key, mod[key]]),
  };

  S.sessions = new Map(sessions.map((session) => [session.id, session]));
  S._ownerRecovery = { rejectRequest: () => null };
  S.delegateWorker = { retireWorkerLater: () => {} };
  S.RESUME_LIFECYCLE_V2_ENABLED = false;
  S.agentSessionKernel = { forgetSession: (id) => world.calls.push(['forget', id]) };
  S.sessionDiagnostics = { clear: (id) => world.calls.push(['diagnostics-clear', id]) };
  // The PTY branch signals the process and the real exit handler then drops the record; the fake exit
  // does exactly that (the retire stays the idempotent backstop it is in production).
  S._killSessionProcess = (session) => {
    world.calls.push(['kill', session.id]);
    S.sessions.delete(session.id);
  };
  S.sessionForWorkspaceBinding = (session) => session;
  S.resolveSessionWorkspaceBinding = () => null;
  S._sessionWorkspaceBindingCache = new Map();
  S._sessionWorktreeStatusCache = new Map();
  S._richWorktreesCache = new Map();
  S._richWorktreesInFlight = new Map();
  S._instanceIdentityAccess = { getCachedInstanceId: () => 'box-self' };
  S.dbModule = {
    dbFor: () => db,
    getDomainDb: () => db,
    programStoreMutate: (op, args) => store.mutate(op, args),
    getWorkerSession: () => null,
    listLiveWorkerSessions: () => [],
  };
  S._deps = { grants: null };
  S._statusLedgerVerdict = (session) => ({ status: String((session && session.status) || 'unknown'), reason: '' });
  S._ledgerLiveStatus = (session, verdict) => ({ status: (verdict && verdict.status) || '', reason: '', verdict: verdict || null });
  // lib/park-composer-draft#readComposerDraft, as server/init/01.js binds it. The default answers
  // "no draft"; a test that wants one patches this (and `getHeadless._getHeadlessRows` for its text).
  S.readComposerDraft = async (session) => ({ state: 'empty', reason: 'composer-empty', chars: 0, at: 0 });
  getHeadless._getHeadlessRows = async () => [];
  for (const [mod, key, value] of MODULE_PATCHES) mod[key] = value;
  return world;
}

function restoreWorld() {
  if (!world) return;
  for (const key of S_KEYS) {
    if (world.saved.get(key) === undefined) delete S[key];
    else S[key] = world.saved.get(key);
  }
  for (const [mod, key, value] of world.savedPatches) mod[key] = value;
  world = null;
}

async function withWorld(sessions, fn) {
  const w = installWorld(sessions);
  try {
    return await fn(w);
  } finally {
    restoreWorld();
  }
}

const retired = (w) => w.calls.filter(([kind]) => kind === 'retire');
const boxSession = (id, extra = {}) => ({ id, type: 'claude', agentRole: 'lead', clients: [], ...extra });
/** A composer row the real lib/terminal-composer.js reads as a non-empty draft. */
const composerRows = (text) => [{ text: `› ${text}`, wrapped: false, dim: false }];

// --- The placeholder and the PTY both leave the map -----------------------------------------

test('a PLACEHOLDER (no ptyProcess) is retired + destroyed and leaves S.sessions', async () => {
  await withWorld([boxSession(PLACEHOLDER)], async (w) => {
    const result = await phandleKill.closeLaneRuntime(PLACEHOLDER);

    assert.deepEqual(result, { state: 'closed' });
    assert.deepEqual(retired(w), [['retire', PLACEHOLDER, LANE_CLOSE_REASON]]);
    assert.equal(LANE_CLOSE_REASON, 'program_lane_end', 'the retire label is the lane one, not the × one');
    assert.deepEqual(w.calls.filter(([kind]) => kind === 'destroy'), [['destroy', PLACEHOLDER]]);
    assert.equal(S.sessions.has(PLACEHOLDER), false, 'the session left the map — no reviver can reach it');
    assert.deepEqual(w.calls.filter(([kind]) => kind === 'kill'), [], 'a placeholder has no process to signal');
  });
});

test('a PTY session is signalled, retired with the lane label, and leaves S.sessions', async () => {
  await withWorld([boxSession(PTY, { ptyProcess: { pid: 4242 } })], async (w) => {
    const result = await phandleKill.closeLaneRuntime(PTY);

    assert.deepEqual(result, { state: 'closed' });
    assert.deepEqual(retired(w), [['retire', PTY, LANE_CLOSE_REASON]]);
    assert.deepEqual(w.calls.filter(([kind]) => kind === 'kill'), [['kill', PTY]], 'the one close path signals the PTY');
    assert.equal(S.sessions.has(PTY), false);
  });
});

test('an id this CTM does not hold answers absent, and touches nothing', async () => {
  await withWorld([], async (w) => {
    const result = await phandleKill.closeLaneRuntime('sess-not-here-0003');
    assert.deepEqual(result, { state: 'absent' });
    assert.deepEqual(w.calls, [], 'no retire, no kill, no destroy');
    assert.deepEqual(await phandleKill.closeLaneRuntime(''), { state: 'absent' }, 'an empty id is absent, never a throw');
  });
});

// --- The stale draft's text -----------------------------------------------------------

test('a stale composer draft rides back as `draft` — read the same way park reads it', async () => {
  const fresh = boxSession(PTY, { ptyProcess: { pid: 1 }, lastUserInputAt: 0 });
  await withWorld([fresh], async (w) => {
    let draftReads = 0;
    S.readComposerDraft = async (session, { getRows }) => {
      draftReads += 1;
      assert.equal(session.id, PTY, 'the verdict is read for THIS session');
      assert.equal(typeof getRows, 'function', 'with the server mirror reader, exactly as session-park.js does');
      session._parkComposerDraft = { state: 'text', reason: 'composer-text', chars: 21, at: 0 };
      return session._parkComposerDraft;
    };
    getHeadless._getHeadlessRows = async (id) => (id === PTY ? composerRows('finish the rename then land') : []);

    const result = await phandleKill.closeLaneRuntime(PTY);

    assert.deepEqual(result, { state: 'closed', draft: 'finish the rename then land' });
    assert.equal(draftReads, 1, 'the composer is read once for the verdict');
    assert.equal(S.sessions.has(PTY), false);
    assert.deepEqual(retired(w), [['retire', PTY, LANE_CLOSE_REASON]]);
  });
});

test('the draft copy is capped at LANE_CLOSE_DRAFT_MAX_CHARS', async () => {
  const long = 'x'.repeat(LANE_CLOSE_DRAFT_MAX_CHARS + 500);
  await withWorld([boxSession(PTY, { ptyProcess: { pid: 1 }, lastUserInputAt: 0 })], async () => {
    S.readComposerDraft = async (session) => {
      session._parkComposerDraft = { state: 'text', reason: 'composer-text', chars: long.length, at: 0 };
      return session._parkComposerDraft;
    };
    getHeadless._getHeadlessRows = async () => composerRows(long);

    const result = await phandleKill.closeLaneRuntime(PTY);

    assert.equal(result.state, 'closed');
    assert.equal(result.draft.length, LANE_CLOSE_DRAFT_MAX_CHARS);
  });
});

// --- The gate DEFERS rather than destroying something -------------------------------------------

test('each blocker alone defers the close and leaves the session exactly where it was', async () => {
  const cases = [
    ['running', { liveStatus: 'running' }],
    ['approval', { hasPendingApproval: true }],
    ['input', { hasPendingInput: true }],
    ['queue', { queueDepth: 2 }],
    ['background-shell', { hasBackgroundShell: true }],
    ['draft-recent', { draft: 'half-typed', lastUserInputAt: Date.now() }],
  ];
  for (const [name, extra] of cases) {
    const { draft, ...sessionExtra } = extra;
    await withWorld([boxSession(PTY, { ptyProcess: { pid: 7 }, ...sessionExtra })], async (w) => {
      if (draft) {
        S.readComposerDraft = async (session) => {
          session._parkComposerDraft = { state: 'text', reason: 'composer-text', chars: draft.length, at: 0 };
          return session._parkComposerDraft;
        };
      }
      const result = await phandleKill.closeLaneRuntime(PTY);

      assert.equal(result.state, 'deferred', name);
      assert.ok(result.blockers.length >= 1, `${name}: the blocker is named`);
      assert.equal(S.sessions.has(PTY), true, `${name}: nothing was closed`);
      assert.deepEqual(w.calls, [], `${name}: no retire, no kill, no destroy`);
    });
  }
});

test('a PINNED session still closes — the pin is not a deferral reason', async () => {
  await withWorld([boxSession(PTY, { ptyProcess: { pid: 5 }, pinned: true, lastUserInputAt: 0 })], async (w) => {
    const result = await phandleKill.closeLaneRuntime(PTY);

    assert.deepEqual(result, { state: 'closed' }, 'the stale row pin does not keep a finished lane alive');
    assert.equal(S.sessions.has(PTY), false);
    assert.deepEqual(retired(w), [['retire', PTY, LANE_CLOSE_REASON]]);
  });
});

test('a draft OLDER than the grace does not block — the close proceeds (its text is kept)', async () => {
  await withWorld([boxSession(PTY, { ptyProcess: { pid: 9 }, lastUserInputAt: Date.now() - 11 * 60_000 })], async (w) => {
    S.readComposerDraft = async (session) => {
      session._parkComposerDraft = { state: 'text', reason: 'composer-text', chars: 8, at: 0 };
      return session._parkComposerDraft;
    };
    getHeadless._getHeadlessRows = async () => composerRows('stale text');

    const result = await phandleKill.closeLaneRuntime(PTY);

    assert.deepEqual(result, { state: 'closed', draft: 'stale text' }, 'a stale program delivery no longer pins a finished lane');
    assert.equal(S.sessions.has(PTY), false);
    assert.deepEqual(retired(w), [['retire', PTY, LANE_CLOSE_REASON]]);
  });
});

test('an unreadable composer is never a draft — the close still happens, with no draft copy', async () => {
  await withWorld([boxSession(PTY, { ptyProcess: { pid: 11 }, lastUserInputAt: 0 })], async (w) => {
    S.readComposerDraft = async (session) => {
      session._parkComposerDraft = { state: 'unknown', reason: 'rows-error', chars: 0, at: 0 };
      return session._parkComposerDraft;
    };
    const result = await phandleKill.closeLaneRuntime(PTY);
    assert.deepEqual(result, { state: 'closed' });
    assert.deepEqual(retired(w), [['retire', PTY, LANE_CLOSE_REASON]]);
  });
});

test('an unreadable MIRROR for the draft text costs the copy, never the close', async () => {
  await withWorld([boxSession(PTY, { ptyProcess: { pid: 13 }, lastUserInputAt: 0 })], async (w) => {
    S.readComposerDraft = async (session) => {
      session._parkComposerDraft = { state: 'text', reason: 'composer-text', chars: 5, at: 0 };
      return session._parkComposerDraft;
    };
    getHeadless._getHeadlessRows = async () => { throw new Error('mirror unavailable'); };

    const result = await phandleKill.closeLaneRuntime(PTY);

    assert.deepEqual(result, { state: 'closed' }, 'the close is not lost to a failed text read');
    assert.deepEqual(retired(w), [['retire', PTY, LANE_CLOSE_REASON]]);
  });
});
