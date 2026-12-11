'use strict';

// @test-inputs: ../server/parts/44-session-payload.js ../server/parts/42-active-session.js ../server/parts/56-create-host.js ../server/parts/01-ws-outbound.js ../lib/api/programs/ ../lib/program/pending-grant-summary.js ../lib/program/payload-program.js ../lib/program/owner-auth.js ../lib/program/grants.js ../lib/session-status-runtime.js ../lib/migrations/v64-program-store.js ../lib/broadcast-serialize.js ../lib/storage/program-store.js

// The box states its OWN pending grants on the requesting EM's session row, and the solicited peer
// `list` reply is program-annotated like the broadcast.
//
//   A real pending grant requested by the EM puts `pendingGrantCount`/`pendingGrants` on that
//          EM's lightweight row; a lane row carries neither; a row with no grants is byte-identical to
//          the same row built with an EMPTY summary.
//   Approve / deny / an elapsed expiry leave neither key on the next row; the summary map is
//          built ONCE (at configure()/boot) and every committed write splices it in memory, so 10
//          builds and any number of transitions cost 0 further SQL reads.
//   An EM with one pending grant and no question reads the same "waiting on owner" status an
//          open owner question gives.
//   A peer socket's `list` reply carries `program.role === 'em'` on the EM row and `'tl'` on the
//          lane row.
//   The browser branch is unchanged (the merged projection still carries the stamp).
//
// Tier: unit. The states are real (one in-memory core handle over the real program DDL, the real
// programs API over it), and the row producer under test is the SHIPPED function, read from
// server/parts/44-session-payload.js and run with its collaborators stubbed — the same extraction
// tests/runtime-work-registry.test.js uses for this file. No port, no process, no timer, no wall-clock
// decision, and nothing written inside the tree.

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Database = require('better-sqlite3');

const { extractFunctionSource } = require('./helpers/source-slice');
// The producer's title fields come from the module-scope `_titleFieldsFor`, which now
// resolves through the payload-site wrapper `resolvePayloadTitleView` — injected into the sandbox
// below, never a stand-in.
const { resolvePayloadTitleView } = require('../lib/session-title/policy');

// The production db module is replaced by a holder BEFORE anything that may resolve the default program
// db (lib/program/payload-program.js#defaultDeps) is loaded — the seam tests/approval-*.test.js use.
// The annotate is called with `{}`, exactly as server/parts/46-heartbeat-token.js calls it, so the
// membership read has to come from somewhere this test controls.
const programDb = { handle: null };
const DB_PATH = require.resolve('../db');
const savedDbCache = require.cache[DB_PATH];
require.cache[DB_PATH] = { id: DB_PATH, filename: DB_PATH, loaded: true, exports: { dbFor: () => programDb.handle, getDomainDb: () => programDb.handle } };

const S = require('../server/state');
const sessionPayload = require('../server/parts/44-session-payload');
const pactiveSession = require('../server/parts/42-active-session');
const createHost = require('../server/parts/56-create-host');
const wsOutbound = require('../server/parts/01-ws-outbound');
const programsApi = require('../lib/api/programs');
const { createProgramStore } = require('../lib/storage/program-store');
const { PROGRAM_STORE_DDL } = require('../lib/migrations/v64-program-store');
const { invalidateProgramCache } = require('../lib/program/payload-program');
const { PENDING_GRANTS_SQL } = require('../lib/program/pending-grant-summary');
const { createBindings } = require('../lib/session-status-runtime');
// The card-fingerprint DOOR
// cases, moved here from tests/grant-card-fingerprint.test.js — they need the programs family's
// handlers, which this file already reaches, and must not drag it into the pure fingerprint file.
const grantsModule = require('../lib/program/grants');
const { OWNER_ASSERT_HEADER } = require('../lib/program/owner-auth');

const OPEN_DBS = [];
const SAVED = [];
function save(object, keys) {
  for (const key of keys) SAVED.push({ object, key, had: Object.prototype.hasOwnProperty.call(object, key), value: object[key] });
}
save(S, ['sessions', 'wss', '_peerCatalogStream', '_peerCatalogPayload', '_restoreInProgress', '_restoreCompletedAt', '_BROADCAST_PAYLOAD_CACHE', 'dbModule', 'remoteMachineCatalog']);
save(sessionPayload, ['_sessionPayload']);
save(wsOutbound, ['_wsSend']);
save(createHost, ['_kickPendingAutoResumeDeferred']);

after(() => {
  for (const entry of SAVED.reverse()) {
    if (entry.had) entry.object[entry.key] = entry.value;
    else delete entry.object[entry.key];
  }
  if (savedDbCache) require.cache[DB_PATH] = savedDbCache;
  else delete require.cache[DB_PATH];
  for (const db of OPEN_DBS) db.close();
});

// Invented fixtures only.
const EM = 'abcdef01-0000-4000-8000-000000000001';
const LANE = 'abcdef01-0000-4000-8000-000000000002';
const PROGRAM = 'prg_00000000000000a1';
const T0 = 1_700_000_000_000;
// The row producer is run with a FROZEN clock (so two builds of one row are comparable), while the
// store's own clock is the real one — an expiry fixture therefore has to be real-now-relative.
const FIXED_NOW = 1_800_000_000_000;
const ISO = (ms) => new Date(ms).toISOString();
const FUTURE = () => new Date(Date.now() + 3_600_000).toISOString();
const PAST = () => new Date(Date.now() - 60_000).toISOString();
const GIT_TARGET = Object.freeze({ remote_url: 'git@github.com:owner/repo.git', ref: 'refs/heads/main', sha: 'a'.repeat(40) });

function responseRecorder() {
  return {
    status: 0, headers: null, body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

/**
 * One real core handle (the real program DDL), one program with an EM and one TL lane — written with
 * raw SQL so the row ids are the invented fixtures — and the REAL programs API configured over it. The
 * grants instance is therefore the production one, built by lib/api/programs/parts/03-register.js with
 * its `onPendingChanged` wiring; the tests reach it through the routes.
 */
function world(options = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  programDb.handle = db;
  db.exec(PROGRAM_STORE_DDL);
  // The label JOIN reaches ctm_sessions on the same core handle; it is not part of the program DDL.
  db.exec('CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY, title TEXT)');
  db.prepare('INSERT INTO programs (id, slug, title, em_ctm_session_id, charter_json, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(PROGRAM, 'prog', 'Program', EM, '{"goal_md":"go"}', 'active', ISO(T0), ISO(T0));
  db.prepare('INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, joined_at) VALUES (?,?,?,?,?)')
    .run(EM, PROGRAM, 'em', null, ISO(T0));
  db.prepare('INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, joined_at) VALUES (?,?,?,?,?)')
    .run(LANE, PROGRAM, 'tl', null, ISO(T0));
  invalidateProgramCache({ db });
  // The summary is warmed ONCE, by configure() below (the boot warm, off the request path:
  // lib/api/programs/parts/03-register.js#warmPendingGrantSummary). A raw-SQL fixture that must be
  // VISIBLE in that build therefore has to be written BEFORE configure — this is that seam.
  if (typeof options.setup === 'function') options.setup(db);

  const store = createProgramStore({ getCoreDb: () => db });
  programsApi.configure({
    dbModule: {
      dbFor: () => db, getDomainDb: () => db,
      programStoreMutate: (op, args) => store.mutate(op, args),
      getSetting: () => null, setSetting: () => {},
    },
    readJsonRequestBody: async (req) => JSON.parse(req.rawBody || '{}'),
  });
  return { db, store, handlers: programsApi._handlers() };
}

/** One pending grant, written straight to the table (the state the payload has to report). */
function insertPendingGrant(db, { id, requestedBy = EM, ageMs = 10_000, expiresAt = FUTURE(), targetJson = '{"ref":"refs/heads/main"}' } = {}) {
  db.prepare('INSERT INTO program_grants (id, program_id, grantee_session_id, requested_by, action, target_json, quote, state, expires_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, PROGRAM, LANE, requestedBy, 'git_push', targetJson, '', 'pending', expiresAt, ISO(Date.now() - ageMs), ISO(Date.now()));
  return id;
}

/** `POST /api/programs/:id/grants` through the shipped handler (a forwarded caller skips the bearer). */
async function requestGrantViaRoute(w, body = {}) {
  const req = {
    method: 'POST',
    headers: { 'x-ctm-session-id': EM },
    ctmProgramVia: 'test',
    rawBody: JSON.stringify({ action: 'git_push', target: GIT_TARGET, grantee_session_id: LANE, ...body }),
  };
  const res = responseRecorder();
  await w.handlers.handlePostGrantRequest(req, res, PROGRAM);
  return { status: res.status, body: JSON.parse(res.body || '{}') };
}

// The owner's caller identity is the EXISTING Microsoft owner session
// (`lib/owner-policy.js` isVerifiedOwner) on its own canonical origin. `Sec-Fetch-*` metadata alone is
// no longer proof of the owner — `ownerAuthOf` refuses it `owner_session_required`.
const OWNER_ORIGIN = 'https://ctm.example.com';
function ownerSessionAuth() {
  return {
    authenticated: true,
    isLoopback: false,
    source: 'microsoft-owner-session',
    principal: { kind: 'owner' },
    ownerSessionId: 'os-1',
    ownerGeneration: 0,
    origin: OWNER_ORIGIN,
  };
}

/** The owner's own card read then decision, exactly as the box's two routes accept them. */
async function ownerDecision(w, grantId, decision) {
  const headers = { origin: OWNER_ORIGIN, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' };
  const ctmAuth = ownerSessionAuth();
  const cardRes = responseRecorder();
  await w.handlers.handleGetGrantCard({ method: 'GET', headers, ctmAuth }, cardRes, grantId);
  const nonce = JSON.parse(cardRes.body || '{}').nonce;
  assert.ok(nonce, 'the box minted the single-use nonce');
  const res = responseRecorder();
  await w.handlers.handlePostGrantDecision({ method: 'POST', headers, ctmAuth, rawBody: JSON.stringify({ nonce }) }, res, grantId, decision);
  return { status: res.status, body: JSON.parse(res.body || '{}') };
}

// ── the shipped row producer, on stubbed collaborators ───────────────────────────────────────────
const PAYLOAD_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '44-session-payload.js'), 'utf8');
const PAYLOAD_BODY = extractFunctionSource(PAYLOAD_SOURCE, '_sessionPayload').text;
const GRANTS_SPREAD = extractFunctionSource(PAYLOAD_SOURCE, '_pendingGrantsSpread').text;
const TITLE_FIELDS_SPREAD = extractFunctionSource(PAYLOAD_SOURCE, '_titleFieldsFor').text;

/** The production `_sessionPayload`, with every collaborator it reads stubbed the way a broadcast has them. */
function buildRow(session, options = {}) {
  const fileInfo = () => ({ filePath: '', fileSize: 0, modifiedAt: '' });
  const sandbox = {
    session, options, path, console: { error: () => {}, warn: () => {} },
    // The row carries clock-derived fields (liveStatusAt, idleMin), so comparing two builds needs a
    // frozen clock — the same technique tests/runtime-work-registry.test.js uses on this producer.
    Date: class RowDate extends Date { static now() { return FIXED_NOW; } },
    require: (spec) => {
      assert.equal(spec, '../../lib/api/programs', 'the row producer reaches the store through the module surface');
      return programsApi;
    },
    _ownerQuestionsSpread: () => ({}), // its store is a different collaborator
    resolvePayloadTitleView, // `_titleFieldsFor`'s payload-site resolver, shipped not stubbed
    S: {
      normalizeAgentType: () => 'shell', detectAgentType: () => 'shell',
      getAgentCapabilities: () => ({ surfaces: [] }),
      restoreRuntime: { restoreStartingActive: () => false },
      _workspaceTrackingRuntime: { snapshot: () => null, gitSnapshot: () => null, landingView: () => null },
      projectSessionWorkspaceTracking: () => null, workspaceTrackingCompatibility: () => null,
      isMemdaOwnedSession: () => false, _approvalAttentionFrame: () => null,
      statusRuntime: { rowFields: () => ({}) }, waitProjection: () => null, normalizeStoreTurns: () => [],
    },
    pactiveSession: {
      _cachedActiveSessionFileInfo: fileInfo, _activeSessionFileInfo: fileInfo,
      _activeAgentSessionsForPayload: () => [], _sessionActivityIso: () => null,
      _activeSessionTitlePayload: () => ({ title: 'fixture' }),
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
    apiInstance: { _sessionOwnershipProjection: () => null },
    fireResume: { getSessionResumeBlocked: () => null },
    recordRuntime: { _remoteTerminalAgentType: () => 'shell' },
    resumeLifecycle: { _resumeLifecycleWireState: () => null },
    indexModel: { _sessionTokenSummary: () => null },
  };
  return vm.runInNewContext(`${PAYLOAD_BODY}\n${GRANTS_SPREAD}\n${TITLE_FIELDS_SPREAD}\n_sessionPayload(session, options);`, sandbox);
}

const sessionOf = (id) => ({ id, type: 'pty', createdAt: T0, lastActivity: T0, _surfacePreferenceLoaded: true, _workerFailureLoaded: true });
const grantKeys = (row) => Object.keys(row).filter((key) => /pendingGrant/i.test(key));

// ── ────────────────────────────────────────────────────────────────────────────────────────
test('a pending grant requested by the EM rides that EM\'s row; a lane row carries neither key', async () => {
  const w = world();
  const created = await requestGrantViaRoute(w);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const grantId = created.body.id;
  assert.equal(created.body.state, 'pending', 'the request is stored pending for the owner');

  const emRow = buildRow(sessionOf(EM), { lightweight: true });
  assert.equal(emRow.pendingGrantCount, 1);
  assert.equal(emRow.pendingGrants.length, 1);
  assert.equal(emRow.pendingGrants[0].id, grantId);
  assert.equal(emRow.pendingGrants[0].action, 'git_push');
  assert.deepEqual(emRow.pendingGrants[0].target, GIT_TARGET);
  assert.deepEqual(Object.keys(emRow.pendingGrants[0]).sort(), ['action', 'created_at', 'expires_at', 'id', 'target']);

  // The lane never requested anything, so its own row carries neither key.
  const laneRow = buildRow(sessionOf(LANE), { lightweight: true });
  assert.deepEqual(grantKeys(laneRow), []);

  // A row with no grants is byte-identical to the same row built with an EMPTY summary.
  const emptySummary = { summary: () => [], count: () => 0 };
  programsApi.configure({
    dbModule: { dbFor: () => w.db, getDomainDb: () => w.db, programStoreMutate: (op, args) => w.store.mutate(op, args), getSetting: () => null, setSetting: () => {} },
    readJsonRequestBody: async (req) => JSON.parse(req.rawBody || '{}'),
    pendingGrantSummary: emptySummary,
  });
  const after = buildRow(sessionOf(LANE), { lightweight: true });
  // The producer runs in a vm context, so its object's prototype is the context's — compare the bytes.
  assert.equal(JSON.stringify(after), JSON.stringify(laneRow), 'no grants spreads nothing at all');
  assert.deepEqual(grantKeys(buildRow(sessionOf(LANE), { lightweight: true })), []);
});

test('at most 5 rows ride the payload, always the count', async () => {
  // Written BEFORE configure() — the summary is built once, at that boot build (see world()'s `setup`).
  world({
    setup: (db) => {
      for (let i = 1; i <= 7; i += 1) {
        insertPendingGrant(db, { id: `g_000000000000000${i}`, ageMs: (8 - i) * 1_000 });
      }
    },
  });
  const row = buildRow(sessionOf(EM), { lightweight: true });
  assert.equal(row.pendingGrantCount, 7, 'the count is exact');
  assert.equal(row.pendingGrants.length, 5, 'the rows are capped');
  assert.equal(row.pendingGrants[0].id, 'g_0000000000000001', 'oldest first');
});

// ── ────────────────────────────────────────────────────────────────────────────────────────
test('approve and deny drop the field on the next row; an elapsed expiry never shows one', async () => {
  const w = world();
  const approved = await requestGrantViaRoute(w);
  assert.equal(buildRow(sessionOf(EM), { lightweight: true }).pendingGrantCount, 1);
  const decision = await ownerDecision(w, approved.body.id, 'approve');
  assert.equal(decision.status, 200, JSON.stringify(decision.body));
  assert.deepEqual(grantKeys(buildRow(sessionOf(EM), { lightweight: true })), [], 'an approved grant is not pending');

  const denied = await requestGrantViaRoute(w, { target: { ...GIT_TARGET, sha: 'b'.repeat(40) } });
  assert.equal(buildRow(sessionOf(EM), { lightweight: true }).pendingGrantCount, 1);
  const no = await ownerDecision(w, denied.body.id, 'deny');
  assert.equal(no.status, 200, JSON.stringify(no.body));
  assert.equal(no.body.state, 'denied');
  assert.deepEqual(grantKeys(buildRow(sessionOf(EM), { lightweight: true })), [], 'a denied grant is not pending');

  // A pending row whose expiry has already passed is not pending either — the clock is judged AT
  // READ TIME, so a row spliced in while live vanishes once its clock passes, with no write and no read.
  programsApi.pendingGrantSummary.track({
    op: 'programGrantCreate',
    args: {
      requestedBy: EM, action: 'git_push', targetJson: '{"ref":"refs/heads/main"}',
      expiresAt: PAST(), createdAt: ISO(Date.now() - 1_000), pendingUntil: null, state: 'pending',
    },
    result: { id: 'g_0000000000000009' },
  });
  const row = buildRow(sessionOf(EM), { lightweight: true });
  assert.deepEqual(grantKeys(row), [], 'an already-expired row is invisible');
});

test('the map is built ONCE, at configure()/boot; 10 payload builds make 0 further SQL reads', async () => {
  const reads = [];
  world({
    setup: (db) => {
      insertPendingGrant(db, { id: 'g_0000000000000001' });
      const realPrepare = db.prepare.bind(db);
      db.prepare = (sql) => { reads.push(sql); return realPrepare(sql); };
    },
  });
  // The boot warm is scheduled OFF the request path (setImmediate, lib/api/programs/parts/03-register.js
  // #warmPendingGrantSummary); let it run before counting the one read.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads.filter((sql) => sql === PENDING_GRANTS_SQL).length, 1, 'the boot warm built the map with exactly ONE read');
  assert.equal(buildRow(sessionOf(EM), { lightweight: true }).pendingGrantCount, 1, 'the boot build saw the fixture row');
  const afterFirst = reads.length;
  for (let i = 0; i < 10; i += 1) {
    const row = buildRow(sessionOf(EM), { lightweight: true });
    assert.equal(row.pendingGrantCount, 1, `build ${i + 1} still reports the grant`);
  }
  assert.equal(reads.length, afterFirst, 'no further SQL read for 10 more builds');
});

test('a committed transition is an in-memory SPLICE — zero further SQL reads', async () => {
  const reads = [];
  const w = world({
    setup: (db) => {
      const realPrepare = db.prepare.bind(db);
      db.prepare = (sql) => { reads.push(sql); return realPrepare(sql); };
    },
  });
  // The boot warm is scheduled OFF the request path (setImmediate); let it run so the start state is
  // "the map was built once at boot", then the committed write must cost no further read.
  await new Promise((resolve) => setImmediate(resolve));
  const created = await requestGrantViaRoute(w);
  // Only the summary's OWN statement counts: the card read and the deny both prepare their own.
  const summaryReads = () => reads.filter((sql) => sql === PENDING_GRANTS_SQL).length;
  assert.equal(summaryReads(), 1, 'only the boot warm read the pending rows');
  assert.equal(buildRow(sessionOf(EM), { lightweight: true }).pendingGrantCount, 1, 'the created row was spliced in');

  await ownerDecision(w, created.body.id, 'deny');
  assert.equal(summaryReads(), 1, 'the deny spliced the row out — never a rebuild from SQL');
  assert.deepEqual(grantKeys(buildRow(sessionOf(EM), { lightweight: true })), [], 'a denied grant is not pending');
  assert.equal(summaryReads(), 1, 'and the map is still the one that was built');
});

// ── ────────────────────────────────────────────────────────────────────────────────────────
function statusBindings(extra = {}) {
  return createBindings({
    providerIdForSession: () => 'claude-code', recordDiagnostic: () => {}, markHeartbeatDirty: () => {}, wakeQueue: () => {},
    detectorFor: () => null, mouseProvoked: () => false, markTurnClosed: () => {}, broadcastList: () => {}, maybeAutoNudge: () => false,
    scheduleBackstop: () => {}, stallDefaultMs: () => 600000, restoreStarting: () => false, isLiveTerminal: () => true,
    hasPendingWake: () => false, fsp: null, ...extra,
  });
}

test('one pending grant and no question reads exactly the status an open owner question gives', () => {
  const running = { status: 'running', reason: 'agent:turn-open' };
  const session = { id: 'em-with-grant', type: 'pty' };
  const question = statusBindings({ ownerQuestionOpenCount: () => 1 }).liveStatus(session, running, Date.now());
  const grant = statusBindings({ pendingGrantCount: () => 1 }).liveStatus(session, running, Date.now());
  assert.deepEqual(grant, question, 'the grant status is the open-question status');
  assert.deepEqual(grant, { status: 'waiting_input', reason: 'waiting:owner_question', verdict: running });

  // ... and the two readers ADD UP, so an EM waiting on both is still one waiting row.
  const both = statusBindings({ ownerQuestionOpenCount: () => 1, pendingGrantCount: () => 2 }).liveStatus(session, running, Date.now());
  assert.deepEqual(both, grant);
  // No grant and no question keeps today's status; an exited verdict is never overlaid.
  assert.equal(statusBindings({ pendingGrantCount: () => 0 }).liveStatus(session, running, Date.now()).status, 'running');
  assert.equal(statusBindings().liveStatus(session, running, Date.now()).status, 'running', 'no reader injected: today\'s status');
  const exited = { status: 'exited', reason: 'process:exited' };
  assert.deepEqual(statusBindings({ pendingGrantCount: () => 1 }).liveStatus(session, exited, Date.now()), { status: 'exited', reason: 'process:exited', verdict: exited });
});

// ── ────────────────────────────────────────────────────────────────────────────────
/** The real `handleList`, over a peer stream and a send spy — everything outside the reply is stubbed. */
function listHarness({ peer = true, identity = true } = {}) {
  const frames = [];
  S.sessions = new Map([[EM, { id: EM }], [LANE, { id: LANE }]]);
  S.wss = { clients: new Set() };
  S._restoreInProgress = false;
  S._restoreCompletedAt = 0;
  S._BROADCAST_PAYLOAD_CACHE = false; // the prewarm pass is a no-op (its cache is off)
  S._broadcastPayload = { getListSeq: () => 12 };
  S._peerCatalogStream = {
    isPeer: () => peer,
    envelopeFields: () => (peer && identity ? { catalogOwnerInstanceId: 'inst-0001', catalogEpoch: 'epoch0001' } : null),
    // The owner-local selection, reduced to "these are this provider's own rows".
    ownerLocalRows: (rows) => ({ rows: rows.filter((row) => row && row.id !== 'foreign'), withheld: 0 }),
  };
  S._peerCatalogPayload = { getListSeq: () => 7 };
  S.remoteMachineCatalog = { mergeSessionRows: (rows) => rows, hasEnabledMachines: () => false };
  sessionPayload._sessionPayload = (session) => ({ id: session.id, title: `row ${session.id}` });
  wsOutbound._wsSend = (client, raw) => { frames.push({ client, raw: String(raw) }); return 'sent'; };
  createHost._kickPendingAutoResumeDeferred = () => {};
  const ws = { readyState: 1, peerLink: peer ? 'control' : undefined };
  pactiveSession.handleList(ws);
  return { frames, ws };
}

test('a peer `list` reply is program-annotated — the EM row reads em, the lane row tl', () => {
  world();
  const { frames, ws } = listHarness({ peer: true });
  assert.equal(frames.length, 1, 'the solicited reply is the one frame');
  const envelope = JSON.parse(frames[0].raw);
  assert.equal(envelope.type, 'sessions');
  assert.equal(envelope.catalogOwnerInstanceId, 'inst-0001');
  assert.equal(envelope.listSeq, 7);
  assert.equal(ws._sessionsListSeq, null, 'a peer reply holds no delta base');
  const rows = Object.fromEntries(envelope.sessions.map((row) => [row.id, row]));
  assert.deepEqual(Object.keys(rows).sort(), [EM, LANE].sort());
  assert.equal(rows[EM].program.role, 'em', 'the EM row carries its own program stamp');
  assert.equal(rows[EM].program.id, PROGRAM);
  assert.equal(rows[EM].program.ticketId, null, 'the EM has no lane');
  assert.equal(rows[LANE].program.role, 'tl');
  assert.equal(rows[LANE].program.ticketId, null);
});

test('the browser branch keeps the merged projection (and its own envelope keys)', () => {
  world();
  const { frames, ws } = listHarness({ peer: false });
  assert.equal(frames.length, 1);
  const envelope = JSON.parse(frames[0].raw);
  assert.equal(envelope.catalogOwnerInstanceId, undefined, 'the browser envelope carries no peer identity');
  assert.equal(envelope.catalogEpoch, undefined);
  assert.equal(envelope.listSeq, 12, 'the browser reply names the sequence it holds');
  const rows = Object.fromEntries(envelope.sessions.map((row) => [row.id, row]));
  assert.equal(rows[EM].program.role, 'em');
  assert.equal(rows[LANE].program.role, 'tl');
  assert.equal(ws._sessionsListSeq, 12);
});

test('a peer with no known identity exports nothing, annotated or otherwise', () => {
  world();
  const { frames } = listHarness({ peer: true, identity: false });
  const envelope = JSON.parse(frames[0].raw);
  assert.deepEqual(envelope.sessions, []);
  assert.equal(envelope.catalogOwnerInstanceId, undefined, 'no identity, no peer fields');
});

// ══════════════════════════════════════════════════════════════════════════════════════════════════
// The CARD FINGERPRINT doors.
//
// MOVED VERBATIM (fixtures and all) from tests/grant-card-fingerprint.test.js, which now keeps only the
// PURE `grantFingerprint` contract. These five cases drive the box's card / pending / decide HANDLERS
// (`lib/api/programs.js`), which this file already reaches through the same `programsApi` singleton; the
// fingerprint file must not import the programs family, because test-reach-lint's `hubFilesOver25Pct`
// ratchet counts reach per test FILE and the family reaches the three files sitting exactly at the hub
// threshold. No coverage was dropped; the five cases are:
//   1. the pending list and the card read both carry the same 32-hex fingerprint
//   2. the fingerprint tracks target_json, expires_at and pending_until
//   3. a wrong expect_fingerprint is 409 card_changed, settled, and leaves the row pending
//   4. a decide with no expect_fingerprint keeps today's behaviour
//   5. the assert binds the decide to its own grant + verb (the hub-forward gate is unchanged)
//
//   The pending list and the card read carry a 32-hex fingerprint, STABLE across reads and
//           DIFFERENT once target_json / expires_at / pending_until change.
//   A decide POST whose `expect_fingerprint` disagrees is `409 {code:'card_changed', settled:true}`
//           with the row still pending; a matching (or absent) one behaves exactly as before.
//
// Tier: unit. The store is the real lib/storage/program-store.js over an in-memory better-sqlite3
// handle, the grants module is the production one, and the routes are driven through
// programsApi._handlers(); no port, no child process, no DB file (the handle is pushed onto OPEN_DBS
// above, so the file-level `after()` closes it).
// ══════════════════════════════════════════════════════════════════════════════════════════════════

const fpEm = 'sess-em';
const fpTl = 'sess-tl';
const fpT0 = 1_700_000_000_000;
const fpHub = 'hub-proof-1';
const FP_HEX32 = /^[0-9a-f]{32}$/;

/** One real program store + the production grants module, all ids invented. */
function fpWorld() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog', title: 'Program', emCtmSessionId: fpEm, charterJson: '{"goal_md":"go"}',
    createdAt: '2026-11-05T00:00:00.000Z',
  }).id;
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'lane', title: 'Lane', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: fpTl,
    createdAt: '2026-11-05T00:00:00.000Z',
  }).ticket_id;
  mutate('programMemberUpsert', { ctmSessionId: fpTl, programId, role: 'tl', ticketId, joinedAt: '2026-11-05T00:00:00.000Z' });
  mutate('programMemberUpsert', { ctmSessionId: fpEm, programId, role: 'em', ticketId: null, joinedAt: '2026-11-05T00:00:00.000Z' });
  const clock = { t: fpT0 };
  const grants = grantsModule.createGrants({ store: mutate, db, now: () => clock.t });
  return { db, store, mutate, grants, clock, programId, ticketId };
}

function fpDbModule(w) {
  return {
    db: w.db,
    dbFor: () => w.db,
    getDomainDb: () => w.db,
    programStoreMutate: (op, args) => w.store.mutate(op, args),
    getSetting: (_key, def) => def,
    setSetting: () => {},
    flushWal: () => {},
  };
}

/** The hub-forward owner caller: a PROVEN machine-pool peer carrying the captured assert (branch c). */
function fpOwnerReq(method, path, { assert: assertValue = '', body } = {}) {
  const headers = {};
  if (assertValue) headers[OWNER_ASSERT_HEADER] = assertValue;
  const req = {
    method, url: path, headers,
    ctmAuth: { authenticated: true, isLoopback: false, source: 'machine-pool', proven: true, provenInstanceId: fpHub },
  };
  if (body !== undefined) req.rawBody = JSON.stringify(body);
  return req;
}

function fpHandlers(w) {
  programsApi.configure({
    dbModule: fpDbModule(w),
    grants: w.grants,
    readJsonRequestBody: async (req) => JSON.parse(req.rawBody || '{}'),
  });
  return programsApi._handlers();
}

function fpRequestGrant(w, overrides = {}) {
  return w.grants.requestGrant({
    programId: w.programId, emSessionId: fpEm, granteeSessionId: fpTl, action: 'git_push',
    target: GIT_TARGET, quote: 'push memda-oss 00000000', ttlMs: 60_000, ...overrides,
  });
}

function fpRawRow(w, id) {
  return w.db.prepare('SELECT * FROM program_grants WHERE id = ?').get(String(id));
}

async function fpCard(w, h, id) {
  const res = responseRecorder();
  await h.handleGetGrantCard(fpOwnerReq('GET', `/api/programs/grants/${id}/card?session=${fpEm}`, { assert: `card:${id}` }), res, id);
  return { res, body: JSON.parse(res.body) };
}

async function fpPending(w, h, session = fpEm) {
  const res = responseRecorder();
  await h.handleGetPendingGrants(fpOwnerReq('GET', `/api/programs/grants/pending?session=${session}`, { assert: 'pending' }), res, new URL(`http://localhost/api/programs/grants/pending?session=${session}`));
  return { res, body: JSON.parse(res.body) };
}

async function fpDecide(w, h, id, verb, body) {
  const res = responseRecorder();
  await h.handlePostGrantDecision(fpOwnerReq('POST', `/api/programs/grants/${id}/${verb}?session=${fpEm}`, { assert: `${verb}:${id}`, body }), res, id, verb);
  return { res, body: JSON.parse(res.body) };
}

// --- The fingerprint the pending list and the card read return -------------------------------

test('the pending list and the card read both carry the same 32-hex fingerprint', async () => {
  const w = fpWorld();
  const h = fpHandlers(w);
  const { id } = await fpRequestGrant(w);

  const list = await fpPending(w, h);
  assert.equal(list.res.status, 200);
  const row = list.body.grants.find((entry) => entry.id === id);
  assert.ok(row, 'the pending row is listed');
  assert.match(row.fingerprint, FP_HEX32, 'the pending row carries a 32-hex fingerprint');

  const first = await fpCard(w, h, id);
  assert.equal(first.res.status, 200);
  assert.match(first.body.grant.fingerprint, FP_HEX32);
  assert.equal(first.body.grant.fingerprint, row.fingerprint, 'the card read and the pending list agree');

  const second = await fpCard(w, h, id);
  assert.equal(second.body.grant.fingerprint, first.body.grant.fingerprint, 'stable across reads');
});

test('the fingerprint tracks target_json, expires_at and pending_until', async () => {
  const w = fpWorld();
  const h = fpHandlers(w);
  const { id } = await fpRequestGrant(w);
  const base = (await fpCard(w, h, id)).body.grant.fingerprint;

  // A different target_json text.
  w.db.prepare('UPDATE program_grants SET target_json = ? WHERE id = ?')
    .run(JSON.stringify({ ...GIT_TARGET, sha: 'b'.repeat(40) }), String(id));
  const afterTarget = (await fpCard(w, h, id)).body.grant.fingerprint;
  assert.notEqual(afterTarget, base, 'a new target_json moves the fingerprint');

  // A different expires_at.
  w.db.prepare('UPDATE program_grants SET expires_at = ? WHERE id = ?').run('2027-01-01T00:00:00.000Z', String(id));
  const afterExpiry = (await fpCard(w, h, id)).body.grant.fingerprint;
  assert.notEqual(afterExpiry, afterTarget, 'a new expires_at moves the fingerprint');

  // A different pending_until.
  w.db.prepare('UPDATE program_grants SET pending_until = ? WHERE id = ?').run('2027-01-02T00:00:00.000Z', String(id));
  const afterPending = (await fpCard(w, h, id)).body.grant.fingerprint;
  assert.notEqual(afterPending, afterExpiry, 'a new pending_until moves the fingerprint');
});

// --- A mismatched expect_fingerprint is a 409 that changes nothing ---------------------------

test('a wrong expect_fingerprint is 409 card_changed, settled, and leaves the row pending', async () => {
  const w = fpWorld();
  const h = fpHandlers(w);
  const { id } = await fpRequestGrant(w);

  const read = await fpCard(w, h, id);
  const wrong = await fpDecide(w, h, id, 'approve', { nonce: read.body.nonce, expect_fingerprint: '0'.repeat(32) });
  assert.equal(wrong.res.status, 409);
  assert.deepEqual(wrong.body, { ok: false, code: 'card_changed', settled: true });
  assert.equal(fpRawRow(w, id).state, 'pending', 'a stale decision never moves the row');

  // The card is re-read (a fresh nonce) and the SAME fingerprint now approves, exactly as before.
  const fresh = await fpCard(w, h, id);
  assert.equal(fresh.body.grant.fingerprint, read.body.grant.fingerprint);
  const ok = await fpDecide(w, h, id, 'approve', { nonce: fresh.body.nonce, expect_fingerprint: fresh.body.grant.fingerprint });
  assert.equal(ok.res.status, 200);
  assert.equal(ok.body.ok, true);
  assert.equal(ok.body.state, 'active');
  assert.equal(fpRawRow(w, id).state, 'active');
});

test('a decide with no expect_fingerprint keeps today\'s behaviour', async () => {
  const w = fpWorld();
  const h = fpHandlers(w);
  const { id } = await fpRequestGrant(w);
  const read = await fpCard(w, h, id);
  const ok = await fpDecide(w, h, id, 'approve', { nonce: read.body.nonce });
  assert.equal(ok.res.status, 200);
  assert.equal(ok.body.state, 'active');
});

test('the assert binds the decide to its own grant + verb (the hub-forward gate is unchanged)', async () => {
  const w = fpWorld();
  const h = fpHandlers(w);
  const { id } = await fpRequestGrant(w);
  const read = await fpCard(w, h, id);

  // The right nonce and fingerprint, but an assert bound to another grant: still refused.
  const res = responseRecorder();
  await h.handlePostGrantDecision(
    fpOwnerReq('POST', `/api/programs/grants/${id}/approve?session=${fpEm}`, { assert: 'approve:g_other', body: { nonce: read.body.nonce } }),
    res, id, 'approve',
  );
  assert.equal(res.status, 403);
  assert.equal(fpRawRow(w, id).state, 'pending');
});
