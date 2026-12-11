// @test-inputs: ../../../lib/program/grants.js ../../../lib/program/events.js ../../../lib/storage/program-store.js ../../../lib/migrations/v64-program-store.js ../../../lib/api/programs.js ../../../lib/auth-rules.js ../../../lib/db-domain-tables.js ../../../lib/conversation-store-v2.js ../../../lib/program/transcript-recent.js ../../../lib/remote-relay-store.js ../../../../shared/conversation-provenance.js ../../../lib/api/programs/ ../../../lib/auth-rules/ ../../../lib/program/events/
'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const EM = 'sess-em';
const TL = 'sess-tl';
const T0 = 1_700_000_000_000;
const OWNER_ORIGIN = 'https://ctm.example.com';
const V2_INSERT_SQL = `INSERT INTO conversation_text_items_v2
    (stable_key, session_id, turn_id, kind, text, content_hash, provenance, provider, model,
     source_event_digest, provider_message_digest, created_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, '', '', ?)`;



// --- fixtures -------------------------------------------------------------------------------------

// One program with a live TL lane and an EM, all written through the real store, plus a mutable fake
// clock so "expired" is decided by the test and never by the wall clock. `ownerEvidence`
// injects the reader seam — without one the module keeps its `pending`-only behaviour.
function world({ ownerEvidence, promisedStore = false } = {}) {
  const db = new Database(':memory:');
  S.OPEN_DBS.push(db);
  const store = S.createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog', title: 'Program', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}',
    createdAt: '2026-11-05T00:00:00.000Z',
  }).id;
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'lane', title: 'Lane', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: TL,
    createdAt: '2026-11-05T00:00:00.000Z',
  }).ticket_id;
  mutate('programMemberUpsert', {
    ctmSessionId: TL, programId, role: 'tl', ticketId, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  mutate('programMemberUpsert', {
    ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  const clock = { t: T0 };
  // regression: `promisedStore` is the PRODUCTION shape. Every program-store write is dispatched
  // to the db-owner worker and answers a Promise on the main thread (server/init/01.js:260 ->
  // lib/db-owner-client.js#invokeOwnerMutation -> request(...)), so a module that reads a mutation
  // result without awaiting it reads `undefined` — which is exactly how the owner's Approve came back
  // 409 `not_pending` while the row really became `active`.
  const grantsStore = promisedStore ? (op, args) => Promise.resolve(mutate(op, args)) : mutate;
  const grants = S.grantsModule.createGrants({
    store: grantsStore, db, now: () => clock.t,
    ...(ownerEvidence ? { ownerEvidence } : {}),
  });
  return { db, store, mutate, grants, clock, programId, ticketId, promisedStore };
}

function requestGitGrant(w, overrides = {}) {
  return w.grants.requestGrant({
    programId: w.programId,
    emSessionId: EM,
    granteeSessionId: TL,
    action: 'git_push',
    target: S.GIT_TARGET,
    quote: 'push memda-oss 00000000',
    ...overrides,
  });
}

function approve(w, id, ownerAuth = { client: 'test' }) {
  return w.grants.attestOwnerClick({ id, ownerAuth });
}

function checkGit(w, id, target = S.GIT_TARGET, callerSessionId = TL) {
  return w.grants.checkGrant({ id, callerSessionId, action: 'git_push', target });
}

function grantRow(db, id) {
  return db.prepare('SELECT * FROM program_grants WHERE id = ?').get(String(id));
}

// --- the HTTP doors -----------------------------------------------------------------------

function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

function jsonReq(payload, { bearer = null, headers = {} } = {}) {
  const req = S.Readable.from([Buffer.from(JSON.stringify(payload))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json', ...headers };
  if (bearer) req.headers.authorization = `Bearer ${bearer}`;
  return req;
}

function jsonGet({ headers = {}, bearer = null } = {}) {
  const req = S.Readable.from([]);
  req.method = 'GET';
  req.headers = { ...headers };
  if (bearer) req.headers.authorization = `Bearer ${bearer}`;
  return req;
}
function ownerBrowserHeaders() { return { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' }; }
function ownerAuth() {
  return { authenticated: true, isLoopback: false, source: 'microsoft-owner-session', principal: { kind: 'owner' }, ownerSessionId: 'os-1', ownerGeneration: 0, origin: OWNER_ORIGIN };
}
function withOwner(req) { req.headers = { origin: OWNER_ORIGIN, ...req.headers }; req.ctmAuth = ownerAuth(); return req; }
function ownerGet() { return withOwner(jsonGet()); }
function ownerJsonReq(payload) { return withOwner(jsonReq(payload)); }

function makeDbModule(w) {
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

// Set/restore the runtime bearer around ONE call. The handler reads the bearer synchronously before its
// first await, and `await fn()` keeps the env in place for the whole async body either way.
async function withRuntimeToken(token, fn) {
  const previous = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = token;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = previous;
  }
}

function configureRoutes(w) {
  const dbModule = makeDbModule(w);
  // The db-owner's own `programStoreMutate` answers a promise on the main thread, so the
  // promised-store worlds drive the doors through that shape too.
  if (w.promisedStore) {
    dbModule.programStoreMutate = (op, args) => Promise.resolve(w.store.mutate(op, args));
  }
  S.programsApi.configure({ dbModule, grants: w.grants });
  return S.programsApi._handlers();
}

// The injected reader. Records every (emSessionId, sinceIso) ask so a test can pin the 2 h window.
// It also accepts the programId (bound per program) and may answer `readyTargets`.
function evidenceDep({ transcriptRows = [], programmaticSubmissions = [], readyTargets = [] } = {}) {
  const calls = [];
  const programIds = [];
  const fn = (emSessionId, sinceIso, programId) => {
    calls.push({ emSessionId, sinceIso });
    programIds.push(programId);
    return { transcriptRows, programmaticSubmissions, readyTargets };
  };
  fn.calls = calls;
  fn.programIds = programIds;
  return fn;
}

// The code-measured half: the PRODUCTION reader (lib/api/programs.js#productionOwnerEvidence)
// reading the real conversation store v2 and the real submission ledger through dbModule.dbFor.
function configureProductionRoutes(w) {
  S.programsApi.configure({ dbModule: makeDbModule(w) }); // no injected grants → the production dep is used
  return S.programsApi._handlers();
}

function seedTranscriptRow(db, { stableKey, kind, text, provenance, positionKey, atMs }) {
  db.prepare(V2_INSERT_SQL).run(stableKey, EM, 'turn_1', kind, text, Buffer.alloc(32), provenance, 'claude', atMs);
  db.prepare('INSERT INTO conversation_item_placement_v2 (session_id, stable_key, position_key, visible) VALUES (?, ?, ?, 1)')
    .run(EM, stableKey, positionKey);
}

async function postGrant(w, handlers, body) {
  const res = responseRecorder();
  await withRuntimeToken('the-token', async () => handlers.handlePostGrantRequest(
    jsonReq(body, { bearer: 'the-token' }), res, w.programId));
  return { status: res.status, body: JSON.parse(res.body) };
}

// --- DELIVERY ---------
// An ACTIVE grant is delivered by CTM to its GRANTEE lane as `grant.issued` — one event, to that lane
// only, whose prompt text CTM renders from the row at drain time. Both activation paths are covered:
// the owner-words request and the owner click. The live dev TL and box lane cases
// are out of this file's scope: they need two dev instances, not a unit fixture.

// The production router shape over this world's store/handle: the reader is the SAME grants surface the
// doors write through (lib/program/events-wiring.js wires lib/api/programs.js#readGrantForEvent).
function routedEvents(w) {
  const calls = [];
  const router = S.eventsModule.createEventRouter({
    store: w.promisedStore ? (op, args) => Promise.resolve(w.mutate(op, args)) : w.mutate,
    db: w.db,
    now: () => w.clock.t,
    sessionAlive: () => true,
    isIdle: () => true,
    readGrant: (id) => w.grants.readGrant(id),
    submit: async (args) => { calls.push(args); return { ok: true }; },
  });
  return { router, calls };
}

function grantEventRows(w) {
  return w.db.prepare('SELECT * FROM program_events ORDER BY id ASC').all();
}

// ---------------------------------------------------------------------------------------------
//
// A spoken go ("yes, push") binds to the READY push targets the LANES reported BEFORE the owner
// spoke — the sha need not be in their words. A standing go ("don't wait on me again") becomes a
// program-wide, bounded standing grant. Both are ON in source and off via CTM_PROGRAM_GO_BINDING
// / CTM_PROGRAM_STANDING_GRANTS (lib/program/grants.js reads them through lib/env-flags.js).

// The ProgramError code a rejected promise carries (the store is async in production).
async function throwCodeAsync(fn) {
  try {
    await fn();
  } catch (error) {
    assert.ok(error && error.code, `expected a typed ProgramError, got ${error && error.message}`);
    return error.code;
  }
  throw new assert.AssertionError({ message: 'expected a throw' });
}
exports.world = world;
exports.requestGitGrant = requestGitGrant;
exports.approve = approve;
exports.checkGit = checkGit;
exports.grantRow = grantRow;
exports.responseRecorder = responseRecorder;
exports.jsonReq = jsonReq;
exports.jsonGet = jsonGet;
exports.ownerBrowserHeaders = ownerBrowserHeaders;
exports.ownerAuth = ownerAuth;
exports.withOwner = withOwner;
exports.ownerGet = ownerGet;
exports.ownerJsonReq = ownerJsonReq;
exports.makeDbModule = makeDbModule;
exports.withRuntimeToken = withRuntimeToken;
exports.configureRoutes = configureRoutes;
exports.evidenceDep = evidenceDep;
exports.configureProductionRoutes = configureProductionRoutes;
exports.seedTranscriptRow = seedTranscriptRow;
exports.postGrant = postGrant;
exports.routedEvents = routedEvents;
exports.grantEventRows = grantEventRows;
exports.throwCodeAsync = throwCodeAsync;
