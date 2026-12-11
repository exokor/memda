'use strict';

// A session's ownership projection is served from
// `S._sessionOwnershipProjectionCache` while `_refreshSessionOwnershipProjection` reads the truth
// off-thread and writes the cache. Before this fix the write was the end of the story: a NEW session's
// first projection carries '' origin/executionHost/syncStatus, the corrected value landed in the cache
// and nothing rebuilt or broadcast the row, so every stream frame kept the blank values (only a
// solicited `list` — which deletes `s._lightPayloadMemo` — ever showed the right ones; that is why
// `lib/fleet-session-lists.js` on the hub treated an owner-'' row as foreign).
//
// On a landed value that DIFFERS from the previously cached one, drop that session's payload
// memo and request exactly one session-list broadcast (`reason: 'ownership-projection'`). An identical
// value requests nothing, so a broadcast-triggered rebuild cannot loop.
//
// This drives the SHIPPED module (server/parts/48-api-instance.js) through its real seam: the read-pool
// op and the session-list broadcast entry point are the only collaborators replaced (both need a booted
// server/host pool). The comparison, the cache write, the memo drop and the broadcast request are the
// production ones.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const S = require('../server/state');
const apiInstance = require('../server/parts/48-api-instance');
const runCtm = require('../server/parts/06-run-ctm');
const heartbeatToken = require('../server/parts/46-heartbeat-token');
const catalogOwnerEvidence = require('../lib/catalog-owner-evidence');
const { createPeerCatalogStream, createWithheldReporter } = require('../lib/peer-catalog-stream');
const { extractFunctionSource } = require('./helpers/source-slice');
const { resolvePayloadTitleView } = require('../lib/session-title/policy');

const SESSION_ID = 'sess-ownership-projection';
const DB_PATH = '/tmp/ctm-session-ownership-projection.test.db';

let original;
let readResult;
let readCalls;
let broadcastCalls;

// A raw `readSessionOwnership` reply, in the shape `_cacheSessionOwnershipProjection` accepts.
// `owner` is the RAW explicit owner the row carries: '' (or omitted) is a display default, never
// export proof, so the evidence path stays silent for every case that does not name one.
function ownershipRaw({ owner = '', origin = '', executionHost = '', syncStatus = '' } = {}) {
  return {
    ctmSessionId: SESSION_ID,
    currentOwnerInstanceId: owner,
    originInstanceId: origin,
    executionHostInstanceId: executionHost,
    syncStatus,
  };
}

function broadcastReasons() {
  return broadcastCalls.map((call) => call.opts?.reason);
}

function seedCache(raw) {
  return apiInstance._cacheSessionOwnershipProjection(SESSION_ID, raw);
}

function resetFixture() {
  S._sessionOwnershipProjectionCache = new Map();
  S._sessionOwnershipProjectionInflight = new Map();
  S.sessions = new Map();
  readResult = null;
  readCalls = 0;
  broadcastCalls = [];
}

before(() => {
  original = {
    sessions: S.sessions,
    getSession: S.getSession,
    dbModule: S.dbModule,
    instanceIdentityAccess: S._instanceIdentityAccess,
    ttl: S._SESSION_OWNERSHIP_PROJECTION_TTL_MS,
    cache: S._sessionOwnershipProjectionCache,
    inflight: S._sessionOwnershipProjectionInflight,
    peerCatalogPayload: S._peerCatalogPayload,
    wss: S.wss,
    runReadPoolOp: runCtm._runReadPoolOp,
    broadcastSessionList: heartbeatToken.broadcastSessionList,
  };
  S.getSession = id => S.sessions.get(id) || null;
  S.dbModule = { getDbPath: () => DB_PATH };
  S._instanceIdentityAccess = { getInstanceIdentity: () => ({ instanceId: 'instance-local' }) };
  S._SESSION_OWNERSHIP_PROJECTION_TTL_MS = 2000;
  // A booted server, as `server/init/12.js` and `server/init/07.js` leave it: the raw-proof
  // announcement is gated on the peer catalog stream and the ws server existing, so without these
  // two the evidence path silently elides its broadcast and a duplicate-announcement assertion
  // would pass for the wrong reason.
  S._peerCatalogPayload = { wiring: true };
  S.wss = { clients: new Set() };
  runCtm._runReadPoolOp = async (op) => {
    readCalls += 1;
    assert.equal(op, 'readSessionOwnership');
    return readResult === null ? null : { ownership: readResult };
  };
  heartbeatToken.broadcastSessionList = (immediate, opts) => {
    broadcastCalls.push({ immediate, opts });
  };
  resetFixture();
});

after(() => {
  S.sessions = original.sessions;
  S.getSession = original.getSession;
  S.dbModule = original.dbModule;
  S._instanceIdentityAccess = original.instanceIdentityAccess;
  S._SESSION_OWNERSHIP_PROJECTION_TTL_MS = original.ttl;
  S._sessionOwnershipProjectionCache = original.cache;
  S._sessionOwnershipProjectionInflight = original.inflight;
  S._peerCatalogPayload = original.peerCatalogPayload;
  S.wss = original.wss;
  runCtm._runReadPoolOp = original.runReadPoolOp;
  heartbeatToken.broadcastSessionList = original.broadcastSessionList;
});

test('a refresh landing a different projection drops the memo and requests exactly one broadcast', async () => {
  resetFixture();
  seedCache(ownershipRaw({ origin: '', executionHost: '', syncStatus: '' }));
  const session = { id: SESSION_ID, _lightPayloadMemo: { key: 'stale', payload: { id: SESSION_ID } } };
  S.sessions.set(SESSION_ID, session);
  readResult = ownershipRaw({ origin: 'inst-origin', executionHost: 'inst-host', syncStatus: 'synced' });

  await apiInstance._refreshSessionOwnershipProjection(SESSION_ID);

  assert.equal(readCalls, 1, 'the refused-to-cache path still performs one read');
  assert.deepEqual(broadcastReasons(), ['ownership-projection'],
    'a changed projection requests exactly one ownership-projection broadcast');
  assert.equal(broadcastCalls[0].immediate, false, 'the debounced entry point is used, as handleList uses it');
  assert.equal('_lightPayloadMemo' in session, false, 'the session payload memo is dropped so the row rebuilds');
  assert.equal(
    apiInstance._sessionOwnershipProjection(SESSION_ID, { refresh: false }).executionHostInstanceId,
    'inst-host',
    'the corrected projection is what a rebuild now reads'
  );
});

test('a refresh landing an identical projection requests nothing and keeps the memo', async () => {
  resetFixture();
  const raw = ownershipRaw({ origin: 'inst-origin', executionHost: 'inst-host', syncStatus: 'synced' });
  seedCache(raw);
  const memo = { key: 'fresh', payload: { id: SESSION_ID } };
  const session = { id: SESSION_ID, _lightPayloadMemo: memo };
  S.sessions.set(SESSION_ID, session);
  readResult = ownershipRaw({ origin: 'inst-origin', executionHost: 'inst-host', syncStatus: 'synced' });

  await apiInstance._refreshSessionOwnershipProjection(SESSION_ID);

  assert.equal(readCalls, 1);
  assert.deepEqual(broadcastReasons(), [], 'an unchanged projection requests no broadcast');
  assert.equal(session._lightPayloadMemo, memo, 'the memo survives an unchanged projection');
});

test('two consecutive refreshes landing the same new value request exactly one broadcast', async () => {
  resetFixture();
  const session = { id: SESSION_ID, _lightPayloadMemo: { key: 'stale', payload: {} } };
  S.sessions.set(SESSION_ID, session);
  readResult = ownershipRaw({ origin: 'inst-origin', executionHost: 'inst-host', syncStatus: 'synced' });

  await apiInstance._refreshSessionOwnershipProjection(SESSION_ID);
  await apiInstance._refreshSessionOwnershipProjection(SESSION_ID);

  assert.equal(readCalls, 2, 'both refreshes really read');
  assert.deepEqual(broadcastReasons(), ['ownership-projection'],
    'only the first landing differs from the cached value (no broadcast loop)');
});

test('an unknown session (no ownership row) requests nothing and touches no memo', async () => {
  resetFixture();
  readResult = null;

  await apiInstance._refreshSessionOwnershipProjection(SESSION_ID);
  await apiInstance._refreshSessionOwnershipProjection(SESSION_ID);

  assert.equal(readCalls, 2);
  assert.deepEqual(broadcastReasons(), [], 'null -> null is not a change');
  assert.equal(S.sessions.size, 0);
});

test('a changed projection with no live session object still requests the broadcast once', async () => {
  resetFixture();
  seedCache(ownershipRaw({ origin: '', executionHost: '', syncStatus: '' }));
  readResult = ownershipRaw({ origin: 'inst-origin', executionHost: 'inst-host', syncStatus: 'synced' });

  await apiInstance._refreshSessionOwnershipProjection(SESSION_ID);

  assert.deepEqual(broadcastReasons(), ['ownership-projection']);
  assert.equal(S.sessions.size, 0, 'no session object was invented to carry a memo');
});

test('a refresh moving BOTH the raw export proof and the projection announces exactly once', async () => {
  resetFixture();
  // The cache write announces the MOVED raw proof (`catalog-owner-evidence-changed`); the refresh's
  // own projection announcement must stand down, or one landed change is reported twice — which is
  // exactly what the shipped module did before the proof check moved into the refresh body.
  seedCache(ownershipRaw({ owner: 'inst-local', origin: '', executionHost: '', syncStatus: '' }));
  const session = { id: SESSION_ID, _lightPayloadMemo: { key: 'stale', payload: { id: SESSION_ID } } };
  S.sessions.set(SESSION_ID, session);
  broadcastCalls.length = 0; // the seed's own unknown -> known announcement is not this assertion's subject
  readResult = ownershipRaw({ owner: 'inst-foreign', origin: 'inst-origin', executionHost: 'inst-host', syncStatus: 'synced' });

  await apiInstance._refreshSessionOwnershipProjection(SESSION_ID);

  assert.equal(readCalls, 1, 'one read');
  assert.deepEqual(broadcastReasons(), ['catalog-owner-evidence-changed'],
    'the proof announcement is the ONE broadcast — never a second ownership-projection one');
  assert.equal('_lightPayloadMemo' in session, false, 'the session payload memo is still dropped');
});

// =================================================================================================
// The former `peer-catalog-live-owner-proof` test file, folded in to stay under the test-file
// ceiling. Every case keeps its name; its fixtures and hooks are scoped to this describe.
//
// A box exports a peer catalog of the sessions it owns, but a row is WITHHELD (`unproven`) when the
// owner-proof cache holds no entry for a live session, or an entry written from a read that resolved
// "no row". The memo rows a broadcast re-sends keep their old proof, so a box's solicited list reply
// came back short (0-19 of ~50 rows) while its broadcasts stayed full.
//
// The fix has two halves, both driven through the SHIPPED modules here:
//   * the box keeps a STICKY live owner proof on the live session object
//     (server/parts/48-api-instance.js): an explicit raw owner, once seen, survives a cache miss, an
//     eviction and a `{value:null}` rewrite; only a later explicit owner replaces it.
//   * the export predicate consults that proof LAST (lib/peer-catalog-stream.js): a row that would be
//     `unproven` is offered it, once identity is known and the row carries an id, and a row it
//     resolves is counted `rescued`.
//
// Rows are produced by the SHIPPED producer `_sessionPayload` (server/parts/44-session-payload.js),
// extracted and run in a vm exactly as tests/runtime-work-registry.test.js does, against the real
// ownership cache and the real `_liveOwnerProof`, so the meta-test below exercises the whole seam.
// =================================================================================================

test.describe('peer-catalog-live-owner-proof', () => {
  const OWN = 'hub-1';
  const FOREIGN = 'box-2';
  const PAYLOAD_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '44-session-payload.js'), 'utf8');
  const PAYLOAD_BODY = extractFunctionSource(PAYLOAD_SOURCE, '_sessionPayload').text;
  const TITLE_FIELDS = extractFunctionSource(PAYLOAD_SOURCE, '_titleFieldsFor').text;

  // A proof line is emitted at most once per 60 s, and the module state behind that floor is shared
  // across tests. Every proof-logging test drives `Date.now` to its own value far above any real clock
  // reading, so a line this test expects is never suppressed by an earlier one.
  let fakeClock = 3_000_000_000_000;
  function withFakeClock(advanceMs, fn) {
    fakeClock += advanceMs;
    const saved = Date.now;
    Date.now = () => fakeClock;
    try { return fn(); } finally { Date.now = saved; }
  }

  function captureConsoleLog(fn) {
    const lines = [];
    const saved = console.log;
    console.log = (line) => lines.push(String(line));
    try { fn(); } finally { console.log = saved; }
    return lines;
  }

  /** The SHIPPED row producer `_sessionPayload(session, { lightweight: true })`, on stubbed
   * collaborators — the `apiInstance` seam is the REAL one, reading the real ownership cache. */
  function buildRow(session) {
    const empty = () => ({});
    const sandbox = {
      session, options: { lightweight: true }, path,
      _ownerQuestionsSpread: () => ({}),
      _pendingGrantsSpread: () => ({}),
      resolvePayloadTitleView,
      Date,
      require: () => ({ annotate: () => ({}), pendingSummary: () => null }),
      S: {
        normalizeAgentType: () => 'claude', detectAgentType: () => 'claude',
        getAgentCapabilities: () => ({ surfaces: [] }),
        restoreRuntime: { restoreStartingActive: () => false },
        _workspaceTrackingRuntime: { snapshot: () => null, gitSnapshot: () => null, landingView: () => null },
        projectSessionWorkspaceTracking: () => null, workspaceTrackingCompatibility: () => null,
        isMemdaOwnedSession: () => false, _approvalAttentionFrame: () => null,
        statusRuntime: { rowFields: () => ({}) }, waitProjection: () => null, normalizeStoreTurns: () => [],
        runtimeWorkRegistry: { summary: () => null },
        RECOVERED_PROMPT_RESCUE_ENABLED: false, _recoveredPromptRescueService: { snapshot: () => null },
        _publicRecoveredPromptRescueProjection: () => null,
        RESUME_LIFECYCLE_V2_ENABLED: false, legacyResumeFieldsForAttempt: () => null,
        MEMDA_ACTIVITY_RECENCY_ENABLED: false, memdaActivityRecency: { activityProjection: () => null },
        _codingSessionModelRuntime: null, computeDrift: () => ({ drift: null }), _driftPending: new Map(),
        MEMDA_SESSIONS_DIR: '/tmp/memda-sessions', memdaTranscript: { resolveSessionTranscriptId: () => null },
      },
      pactiveSession: {
        _cachedActiveSessionFileInfo: empty, _activeSessionFileInfo: empty,
        _activeAgentSessionsForPayload: () => [], _sessionActivityIso: () => null,
        _activeSessionTitlePayload: () => ({ title: 'Fixture' }),
      },
      recentSession: { _apiAgentSessionIds: () => [] },
      markServer: {
        _serverObservedTimeMs: (value) => Number(value) || 0,
        _memdaPendingPermissionProjection: () => null,
        _standupLiveStatusWithReasonForSession: () => ({ status: 'idle', verdict: null }),
        _sessionHasOpenTurn: () => false, _activeTurnObservedMs: () => 0, _sessionPhaseProjection: () => null,
      },
      completeRestore: {
        _isRestoreInterruptedSession: () => false, _isServerWaitingForInput: () => false,
        _sessionAttentionMarkers: () => ({ dismissedAt: 0, dismissedInputAt: 0, lastInputAt: 0, active: false }),
      },
      remoteTerminal: { _isLiveTerminalSession: () => false },
      phandleKill: { _sessionWorktreeStatusPayload: () => null, _sessionWorkspaceBindingPayload: () => null },
      apiInstance: { _sessionOwnershipProjection: (id) => apiInstance._sessionOwnershipProjection(id, { refresh: false }) },
      fireResume: { getSessionResumeBlocked: () => null },
      recordRuntime: { _remoteTerminalAgentType: () => 'claude' },
      stateSync: { _appliedTreeForSession: () => null },
      resumeLifecycle: { _resumeLifecycleWireState: () => null },
      indexModel: { _sessionTokenSummary: () => null },
    };
    return vm.runInNewContext(`${PAYLOAD_BODY}\n${TITLE_FIELDS}\n_sessionPayload(session, options);`, sandbox);
  }

  /** The production stream wiring (server/init/12.js): the DI projection reads the real cache and the
   * live proof reads the real `_liveOwnerProof`. */
  function liveProofStream({ identity = { instanceId: OWN, lineage: new Set() }, onWithheld, getLiveOwnerProof } = {}) {
    return createPeerCatalogStream({
      getInstanceIdentity: () => identity,
      isSameOwnerLineage: (candidate, current) => candidate === current || (identity && identity.lineage ? identity.lineage.has(candidate) : false),
      getOwnershipProjection: (id) => apiInstance._sessionOwnershipProjection(id, { refresh: false }),
      randomToken: () => 'epoch-live',
      ...(getLiveOwnerProof === undefined ? { getLiveOwnerProof: (id) => apiInstance._liveOwnerProof(id) } : { getLiveOwnerProof }),
      onWithheld,
    });
  }

  function rawOwned(owner = OWN, extra = {}) {
    return { currentOwnerInstanceId: owner, ...extra };
  }

  let proofOriginal;
  before(() => {
    proofOriginal = {
      sessions: S.sessions, cache: S._sessionOwnershipProjectionCache, inflight: S._sessionOwnershipProjectionInflight,
      identity: S._instanceIdentityAccess, ttl: S._SESSION_OWNERSHIP_PROJECTION_TTL_MS, getSession: S.getSession,
      dbModule: S.dbModule,
      runReadPoolOp: runCtm._runReadPoolOp,
    };
  });
  after(() => {
    S.sessions = proofOriginal.sessions;
    S._sessionOwnershipProjectionCache = proofOriginal.cache;
    S._sessionOwnershipProjectionInflight = proofOriginal.inflight;
    S._instanceIdentityAccess = proofOriginal.identity;
    S._SESSION_OWNERSHIP_PROJECTION_TTL_MS = proofOriginal.ttl;
    S.getSession = proofOriginal.getSession;
    S.dbModule = proofOriginal.dbModule;
    runCtm._runReadPoolOp = proofOriginal.runReadPoolOp;
  });
  beforeEach(() => {
    S.sessions = new Map();
    S._sessionOwnershipProjectionCache = new Map();
    S._sessionOwnershipProjectionInflight = new Map();
    S.getSession = (id) => S.sessions.get(id) || null;
    S.dbModule = { getDbPath: () => '/tmp/ctm-peer-catalog-live-owner-proof.test.db' };
    S._instanceIdentityAccess = { getInstanceIdentity: () => ({ instanceId: OWN }) };
    S._SESSION_OWNERSHIP_PROJECTION_TTL_MS = 60_000;
  });

  test('live proof: only an EXPLICIT raw owner on a LIVE session sticks, and a later one replaces it', () => {
    S.sessions.set('live-1', { id: 'live-1' });
    apiInstance._cacheSessionOwnershipProjection('live-1', rawOwned(OWN));
    assert.equal(apiInstance._liveOwnerProof('live-1'), OWN, 'an explicit owner is remembered');

    // A blank raw owner is a display default, never proof, and it does not clear what is known.
    apiInstance._cacheSessionOwnershipProjection('live-1', { ctmSessionId: 'live-1' });
    assert.equal(apiInstance._liveOwnerProof('live-1'), OWN, 'a blank raw owner leaves the proof untouched');

    // A later explicit owner replaces it.
    apiInstance._cacheSessionOwnershipProjection('live-1', rawOwned(FOREIGN));
    assert.equal(apiInstance._liveOwnerProof('live-1'), FOREIGN, 'a later explicit owner replaces the proof');

    // A mirror id the box does not hold live never gets a proof, however explicit the raw row is.
    const mirror = { id: 'mirror-1' };
    apiInstance._cacheSessionOwnershipProjection('mirror-1', rawOwned(OWN));
    assert.equal(apiInstance._liveOwnerProof('mirror-1'), null, 'a non-live id carries no sticky proof');
    apiInstance._cacheSessionOwnershipProjection('mirror-1', rawOwned(FOREIGN));
    assert.equal(mirror._ownerProof, undefined, 'the mirror object itself is never stamped');
    assert.equal(apiInstance._liveOwnerProof(''), null, 'an empty id never has a proof');
  });

  test('a live session proved once stays local after its cache entry is deleted (counted rescued)', () => {
    S.sessions.set('live-a', { id: 'live-a' });
    apiInstance._cacheSessionOwnershipProjection('live-a', rawOwned(OWN));
    S._sessionOwnershipProjectionCache.delete('live-a');
    assert.equal(apiInstance._sessionOwnershipProjection('live-a', { refresh: false }), null, 'the cache really is cold');

    const stream = liveProofStream();
    const picked = stream.ownerLocalRows([{ id: 'live-a', title: 'Live A' }]);
    assert.deepEqual(picked.rows.map((r) => r.id), ['live-a'], 'the sticky proof keeps the row');
    assert.equal(picked.withheld, 0);
    assert.equal(picked.rescued, 1, 'the row was pulled out of unproven by the live proof');
    assert.equal(stream.getStats().rescued, 1);
  });

  test('the same holds after the entry is rewritten {value:null}', () => {
    S.sessions.set('live-b', { id: 'live-b' });
    apiInstance._cacheSessionOwnershipProjection('live-b', rawOwned(OWN));
    apiInstance._cacheSessionOwnershipProjection('live-b', null);
    assert.equal(apiInstance._sessionOwnershipProjection('live-b', { refresh: false }), null, 'the entry is a null projection');

    const picked = liveProofStream().ownerLocalRows([{ id: 'live-b' }]);
    assert.deepEqual(picked.rows.map((r) => r.id), ['live-b']);
    assert.equal(picked.rescued, 1);
  });

  test('a later read naming a non-lineage owner replaces the sticky proof (row turns foreign)', () => {
    S.sessions.set('live-c', { id: 'live-c' });
    apiInstance._cacheSessionOwnershipProjection('live-c', rawOwned(OWN));
    apiInstance._cacheSessionOwnershipProjection('live-c', rawOwned(FOREIGN));
    S._sessionOwnershipProjectionCache.delete('live-c');

    const picked = liveProofStream().ownerLocalRows([{ id: 'live-c' }]);
    assert.equal(picked.rows.length, 0, 'a non-lineage owner is no longer local');
    assert.equal(picked.foreign, 1, 'the renamed owner is provably foreign');
    assert.equal(picked.unproven, 0, 'it is not a proof gap');
    assert.equal(picked.rescued, 1, 'the live proof still resolved the row');
  });

  test('a never-proven session stays unproven, and a mirror row never gets a proof', () => {
    S.sessions.set('live-d', { id: 'live-d' });
    apiInstance._cacheSessionOwnershipProjection('live-d', { ctmSessionId: 'live-d' }); // blank raw owner: no proof
    assert.equal(apiInstance._liveOwnerProof('live-d'), null, 'a blank raw owner proves nothing');

    const picked = liveProofStream().ownerLocalRows([{ id: 'live-d' }]);
    assert.equal(picked.rows.length, 0);
    assert.equal(picked.unproven, 1);
    assert.equal(picked.rescued, 0);
  });

  test('fresh rows against an emptied cache and memo rows give the same ownerLocalRows id set (meta)', () => {
    const N = 6;
    const sessions = [];
    for (let i = 0; i < N; i += 1) {
      const id = `meta-live-${i}`;
      sessions.push({ id, type: 'pty', createdAt: 1_000 + i, lastActivity: 2_000 + i });
      S.sessions.set(id, sessions[i]);
      apiInstance._cacheSessionOwnershipProjection(id, rawOwned(OWN));
    }
    const stream = liveProofStream();
    const memoRows = sessions.map(buildRow);
    const memoIds = stream.ownerLocalRows(memoRows).rows.map((r) => r.id).sort();
    assert.equal(memoIds.length, N, 'every memo row is owner-local');

    // The same rows, built FRESH, against an EMPTIED proof cache — the shape a solicited reply has
    // when it rebuilds from a cold cache. The sticky live proof is the only thing left to classify on.
    S._sessionOwnershipProjectionCache = new Map();
    const freshRows = sessions.map(buildRow);
    assert.equal(freshRows.every((r) => r.ownership === null), true, 'the fresh rows carry no cached projection');
    const freshResult = stream.ownerLocalRows(freshRows);
    assert.deepEqual(freshResult.rows.map((r) => r.id).sort(), memoIds, 'the fresh id set equals the memo id set');
    assert.equal(freshResult.rescued, N, 'every fresh row was rescued by the sticky proof');
    assert.equal(freshResult.unproven, 0);
  });

  test('the sticky proof stays on the session object and never rides the exported row', () => {
    S.sessions.set('serial-1', { id: 'serial-1', type: 'pty', createdAt: 1_000, lastActivity: 2_000 });
    apiInstance._cacheSessionOwnershipProjection('serial-1', rawOwned(OWN));
    assert.equal(apiInstance._liveOwnerProof('serial-1'), OWN, 'the live session carries the proof');

    const row = buildRow(S.sessions.get('serial-1'));
    assert.equal(Object.prototype.hasOwnProperty.call(row, '_ownerProof'), false, 'the built row has no proof field');
    assert.equal(JSON.stringify(row).includes('_ownerProof'), false, 'nothing serializes the proof');
    assert.equal(apiInstance._liveOwnerProof('serial-1'), OWN, 'building the row does not clear the proof');
  });

  test('prune spares live keys and drops non-live keys oldest-first to the bound', () => {
    const cache = S._sessionOwnershipProjectionCache;
    const live = [];
    for (let i = 0; i < 120; i += 1) {
      const key = `old-live-${i}`;
      live.push(key);
      S.sessions.set(key, { id: key });
      cache.set(key, { at: 1, value: null });
    }
    for (let i = 0; i < 400; i += 1) cache.set(`cold-${i}`, { at: 1, value: null });
    assert.equal(cache.size, 520);

    withFakeClock(0, () => apiInstance._pruneSessionOwnershipProjectionCache());
    assert.ok(cache.size <= 400, `bounded to <= 400 (was ${cache.size})`);
    assert.equal(cache.size, 400);
    for (const key of live) assert.equal(cache.has(key), true, `live key ${key} is spared`);
    assert.equal(cache.has('cold-0'), false, 'the oldest non-live key is dropped first');
  });

  test('an all-live cache over the bound drops nothing and reports one prune line in 60 s', () => {
    const cache = S._sessionOwnershipProjectionCache;
    for (let i = 0; i < 520; i += 1) {
      const key = `live-${i}`;
      S.sessions.set(key, { id: key });
      cache.set(key, { at: 1, value: null });
    }
    const lines = captureConsoleLog(() => {
      withFakeClock(5_000_000, () => apiInstance._pruneSessionOwnershipProjectionCache());
      withFakeClock(1, () => apiInstance._pruneSessionOwnershipProjectionCache());
    });
    assert.equal(cache.size, 520, 'nothing is dropped when every key is live');
    assert.equal(lines.length, 1, 'the prune line is rate-limited to once per 60 s');
    assert.match(lines[0], /^\[owner-proof\] prune size=520 dropped=0 liveSpared=520$/);
  });

  test('ownerLocalRows reports rescued and the unproven reasons, and the reporter prints them', () => {
    S.sessions.set('rescued-1', { id: 'rescued-1' });
    apiInstance._cacheSessionOwnershipProjection('rescued-1', rawOwned(OWN));
    S._sessionOwnershipProjectionCache.delete('rescued-1');

    const nullEvidenceProjection = {};
    catalogOwnerEvidence.rememberCatalogOwnerEvidence(nullEvidenceProjection, {}); // a KNOWN lack of proof

    const withheld = [];
    const stream = liveProofStream({ onWithheld: (info) => withheld.push(info) });
    const result = stream.ownerLocalRows([
      { id: 'rescued-1' },
      { id: 'null-evidence', ownership: nullEvidenceProjection },
      { id: 'no-proof-at-all' },
    ]);
    assert.deepEqual(result.rows.map((r) => r.id), ['rescued-1']);
    assert.equal(result.rescued, 1);
    assert.equal(result.unproven, 2);
    assert.deepEqual(result.reasons, { noIdentity: 0, nullEvidence: 1, noProof: 1 });

    const noIdentityStream = liveProofStream({ identity: null });
    const noIdentityResult = noIdentityStream.ownerLocalRows([{ id: 'anything' }]);
    assert.equal(noIdentityResult.reasons.noIdentity, 1, 'an unknown identity is its own reason');

    // The production line sink receives every count, so the operator can tell the three apart.
    const lines = [];
    createWithheldReporter({ log: (line) => lines.push(line), now: () => 1_000_000 })(withheld[0]);
    assert.deepEqual(lines, [
      '[peer-catalog] withheld unproven=2 foreign=0 kept=1 rescued=1 noIdentity=0 nullEvidence=1 noProof=1',
    ]);
  });

  test('a live session whose ownership read resolves "no row" is counted and logged once per 60 s', async () => {
    S.sessions.set('live-null', { id: 'live-null' });
    runCtm._runReadPoolOp = async () => null; // a resolved read that names no ownership row

    const captured = [];
    const savedLog = console.log;
    const savedNow = Date.now;
    console.log = (line) => captured.push(String(line));
    Date.now = () => (fakeClock += 5_000_000);
    try {
      await apiInstance._refreshSessionOwnershipProjection('live-null');
    } finally {
      console.log = savedLog;
      Date.now = savedNow;
    }
    assert.equal(captured.length, 1, 'one live-null line for the first resolved-null read');
    assert.match(captured[0], /^\[owner-proof\] live-null id=live-nul count=1$/);
    assert.equal(S._sessionOwnershipProjectionCache.get('live-null').value, null, 'the cache write is kept');
  });
});
