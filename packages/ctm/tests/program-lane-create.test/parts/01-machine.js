// @test-inputs: ../../../lib/program/lane-create.js ../../../lib/program/lane-marker.js ../../../lib/program/placement.js ../../../lib/program/harness-pick.js ../../../lib/program/lane-model.js ../../../lib/program/lane-launch.js ../../../lib/program/staffing.js ../../../lib/program/store-read.js ../../../lib/storage/program-store.js ../../../lib/migrations/v64-program-store.js ../../../lib/api/programs.js ../../../lib/auth-rules.js ../../../lib/api/programs/ ../../../lib/auth-rules/ ../../../lib/program/economy-wiring.js ../../../lib/storage/delegate-pref-mirror-store.js ../../../lib/migrations/v48-delegate-pref-mirror.js
'use strict';
const S = require('../state');
const path = require('node:path');
const Database = require('better-sqlite3');
const EM = 'sess-em';
const TL = 'sess-tl';
const AT = '2026-11-06T00:00:00.000Z';



// --- fixtures -------------------------------------------------------------------------------------

/** A machine row shaped exactly as lib/program/placement.js reads it. */
function machine(overrides = {}) {
  return {
    id: '',
    healthy: true,
    harnesses: { ...S.HARNESS_BOTH },
    repos: [S.REPO],
    sample: { load1: 1, cores: 10, memUsedBytes: 4 * 1024 ** 3, memTotalBytes: 16 * 1024 ** 3, tasks: { running: 2 } },
    ...overrides,
  };
}

/**
 * One program (slug `prog-one`, EM = sess-em) over the real store. `staffingRow` is the
 * `staffing_defaults` settings value a test wants the TL entry to resolve from.
 */
function world({ charter = {}, staffingRow = defaultStaffing(), lanes = 0, rulings = [], tierPolicy = null } = {}) {
  const db = new Database(':memory:');
  S.OPEN_DBS.push(db);
  const store = S.createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: EM,
    charterJson: JSON.stringify({ goal_md: 'go', ...charter }), createdAt: AT,
  }).id;
  mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: AT });
  mutate('programMemberUpsert', { ctmSessionId: TL, programId, role: 'tl', ticketId: null, joinedAt: AT });
  for (let index = 0; index < lanes; index += 1) {
    mutate('programLaneCreate', {
      programId, slug: `live-${index}`, title: `live-${index}`, laneClass: 'implementation',
      whySession: 'multi_wp', scopeMd: 'scope', sourceMd: 'source', repoRoot: S.REPO,
      ctmSessionId: `sess-lane-${index}`, machineId: '', harness: 'claude-code', createdAt: AT,
    });
  }
  for (const ruling of rulings) {
    mutate('programRulingAdd', { scope: ruling.scope === 'program' ? programId : 'global', textVerbatim: ruling.text, saidAt: AT });
  }
  let setting = staffingRow;
  const dbModule = {
    db,
    store,
    dbFor: () => db,
    getDomainDb: () => db,
    programStoreMutate: (op, args) => store.mutate(op, args),
    // The second one-row settings read (`lane_tier_policy`); null = no row, which is the
    // fail-closed default the rule falls back to.
    getSetting: (key, def) => (key === 'staffing_defaults' ? setting : (key === 'lane_tier_policy' ? tierPolicy : def)),
    setSetting: (key, value) => { if (key === 'staffing_defaults') setting = value; },
    flushWal: () => {},
    setStaffingRow: (row) => { setting = row; },
  };
  return { db, store, mutate, dbModule, programId };
}

function defaultStaffing(overrides = {}) {
  return {
    v: 1,
    em: {},
    tl: { 'claude-code': { model: 'claude-opus-4-5', effort: 'high' }, 'codex-cli': { model: 'gpt-5-codex', effort: null }, ...(overrides.tl || {}) },
    placement: { prefer_not: [] },
    set_by: [],
  };
}

function launchSpies({ createSessionResult = (msg) => ({ id: msg.id }), createSessionError = null, recordError = null } = {}) {
  const calls = { create: [], submit: [], records: [] };
  return {
    calls,
    createSession: async (msg) => {
      calls.create.push(msg);
      if (createSessionError) throw createSessionError;
      return createSessionResult(msg);
    },
    submitPrompt: async (args) => { calls.submit.push(args); return { ok: true }; },
    recordBriefSubmission: async (args) => { calls.records.push(args); if (recordError) throw recordError; return { message_id: args.messageId }; },
  };
}

function argsFor(programId, overrides = {}) {
  return { ...S.ARGS, program_id: programId, ...overrides };
}

function depsFor(w, spies, overrides = {}) {
  return {
    db: w.db,
    mutate: w.mutate,
    staffingDeps: { getSetting: w.dbModule.getSetting, listModelOptions: async () => ([{ model: 'claude-opus-4-5', health: 'healthy' }]) },
    machines: [machine()],
    launchDeps: { createSession: spies.createSession, submitPrompt: spies.submitPrompt, recordBriefSubmission: spies.recordBriefSubmission },
    now: () => new Date(AT),
    ...overrides,
  };
}

// --- the HTTP door (POST /api/programs/:id/lanes) ---------------------------------------------------

function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

function jsonReq(payload, { bearer = null, sessionId = null } = {}) {
  const req = S.Readable.from([Buffer.from(JSON.stringify(payload))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json' };
  if (bearer) req.headers.authorization = `Bearer ${bearer}`;
  if (sessionId) req.headers['x-ctm-session-id'] = sessionId;
  return req;
}

function withRuntimeToken(token, fn) {
  const previous = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = token;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = previous;
  }
}

function configureRoute(w, spies, extra = {}) {
  return S.programsApi.configure({
    dbModule: w.dbModule,
    listModelOptions: async () => ([{ model: 'claude-opus-4-5', health: 'healthy' }]),
    machines: [machine()],
    createSession: spies.createSession,
    submitPrompt: spies.submitPrompt,
    recordBriefSubmission: spies.recordBriefSubmission,
    now: () => new Date(AT),
    ...extra,
  });
}

// --- The routed economy door --------------------------------------
//
// The bug: a ROUTED `default:claude` row was refused `economy_route_native`, because the
// lane door dropped the economy wiring `configure()` had been handed, so the rule saw
// `delegateDefault: null` — the SAME reason a real native pick produces. These tests drive the REAL
// door over the REAL mirror store and the REAL adapter, so the two states can never merge again.

/** The mirror over an in-memory core DB with the v48 schema — the store this box reads. */
function mirrorStore() {
  const db = new Database(':memory:');
  S.OPEN_DBS.push(db);
  S.ensureDelegatePrefMirrorSchema({ getDb: () => db });
  return S.createDelegatePrefMirrorStore({
    getCoreDb: () => db,
    tableExists: (name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name),
  });
}

// --- the db-owner PROMISE store (the production shape) ---------------------------------------------

// In production every program-store write is dispatched to the db-owner worker and answers a PROMISE on
// the main thread (server/init/01.js:260 -> lib/db-owner-client.js#invokeOwnerMutation -> request(...)).
// A module that reads a mutation result without awaiting it reads `undefined`, so the created lane
// ticket would come back undefined. The wrapper also counts how many writes are in flight together:
// the three writes must stay strictly sequential (`await`), never `Promise.all` — the membership row
// and the session-id patch both depend on the row the create wrote first.
function promisedStore(store) {
  const ops = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const mutate = (op, args) => {
    ops.push(op);
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    return Promise.resolve(store.mutate(op, args)).finally(() => { inFlight -= 1; });
  };
  return { mutate, ops, maxInFlight: () => maxInFlight };
}

// --- The program_lanes unique-slug constraint ---
//
// `program_lanes` carries `UNIQUE (program_id, slug)` (lib/migrations/v64-program-store.js:65), and a
// launch that fails AFTER the row exists (`launch_failed`) used to leave that row ended while it still
// owned the slug: every retry with the same slug hit the raw constraint, which the route layer answers
// with an untyped 500. The re-adopt REUSES exactly that leftover — same ticket, so the same
// `<slug>-<hex6>` branch and therefore the same worktree — and refuses every other occupation of the
// name with the typed `lane_slug_taken` (409).

/** A launch whose `createSession` throws `failures` times, then succeeds: the retry path's own fixture. */
function flakyLaunch({ failures = 1 } = {}) {
  const calls = { create: [], submit: [] };
  let left = failures;
  return {
    calls,
    createSession: async (msg) => {
      calls.create.push(msg);
      if (left > 0) {
        left -= 1;
        throw new Error('pty spawn refused');
      }
      return { id: msg.id };
    },
    submitPrompt: async (args) => { calls.submit.push(args); return { ok: true }; },
    recordBriefSubmission: async (args) => ({ message_id: args.messageId }),
  };
}

/** Records the (repoRoot, branch) pairs the lane asked the worktree creator for. */
function worktreeSpy() {
  const calls = [];
  return {
    calls,
    createWorktree: async ({ repoRoot, name, branch }) => {
      calls.push({ repoRoot, name, branch });
      return { path: path.join(repoRoot, '.claude', 'worktrees', name) };
    },
  };
}
exports.machine = machine;
exports.world = world;
exports.defaultStaffing = defaultStaffing;
exports.launchSpies = launchSpies;
exports.argsFor = argsFor;
exports.depsFor = depsFor;
exports.responseRecorder = responseRecorder;
exports.jsonReq = jsonReq;
exports.withRuntimeToken = withRuntimeToken;
exports.configureRoute = configureRoute;
exports.mirrorStore = mirrorStore;
exports.promisedStore = promisedStore;
exports.flakyLaunch = flakyLaunch;
exports.worktreeSpy = worktreeSpy;
