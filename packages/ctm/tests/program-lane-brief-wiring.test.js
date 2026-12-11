'use strict';

// The WIRING of
// the lane launch's two brief deps from server scope into the launch itself.
//
// The defect this file exists for: lib/api/programs/parts/03-register.js
// builds `S._deps` as an explicit WHITELIST, and `recordBriefSubmission` was not on it — so in
// production the `lane-brief-<ticket>` row was never written, and every unit test still passed because
// each one injects the launch deps directly into `launchLaneSession`/`createLane` and never goes through
// the door. `watchBriefDelivery` needs the same row and the same wiring.
//
// So this file drives the HTTP DOOR: `configure({...})` with spies, then POST /api/programs/:id/lanes
// through `_handlers()`, and asserts BOTH spies were CALLED. With the deps table unwired, `laneLaunchDeps`
// answers null for both, the launch still succeeds (it is an observation, not the delivery), and
// the two spies are never called: that is the assertion that fails.
//
// Tier: unit. The store is the real lib/storage/program-store.js over an in-memory better-sqlite3 handle,
// the repo is a real (temporary) git top level, and every launch I/O is a spy — no port, no PTY, no
// process, never ../db and never lib/api-router.
//
// @test-inputs: ../lib/api/programs/parts/03-register.js ../lib/api/programs/parts/02-handle-post.js ../lib/program/lane-launch.js ../lib/program/lane-create.js ../lib/storage/program-store.js ../lib/api/programs.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const Database = require('better-sqlite3');

const gitUtils = require('../git-utils');
const { sanitizedGitEnv } = require('../../../tools/git-test-env.js');
const { createProgramStore } = require('../lib/storage/program-store');
const programsApi = require('../lib/api/programs');
// The programs API's own state object — the ONE place `S._deps` lives (lib/api/programs/state.js).
// Required AFTER the entry above, so both names are the same module instance.
const programsState = require('../lib/api/programs/state');

const OPEN_DBS = [];
const TEMP_DIRS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
  for (const dir of TEMP_DIRS) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ } }
});

const EM = 'sess-em';
const AT = '2026-11-16T21:38:02.000Z';
const TOKEN = 'the-token';

// A REAL git top level with one commit: a lane's repo_root is CLASSIFIED, so a bare path is
// refused `repo_root_not_toplevel` before any launch — the launch this file measures never happens.
const REPO = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lane-brief-wiring-'));
TEMP_DIRS.push(REPO);
test.before(async () => {
  const gitEnv = sanitizedGitEnv();
  const runGit = (args) => gitUtils.git(REPO, args, undefined, { env: gitEnv });
  await runGit(['init', '-q', '--initial-branch=main']);
  fs.writeFileSync(path.join(REPO, 'README.md'), '# base\n');
  await runGit(['add', '.']);
  await runGit(['-c', 'user.email=ctm@test', '-c', 'user.name=CTM Test', 'commit', '-q', '-m', 'init']);
});

function machine() {
  return {
    id: 'machine-under-test',
    healthy: true,
    harnesses: { 'claude-code': { installed: true, authed: true }, 'codex-cli': { installed: true, authed: true } },
    repos: [REPO],
    sample: { load1: 1, cores: 10, memUsedBytes: 4 * 1024 ** 3, memTotalBytes: 16 * 1024 ** 3, tasks: { running: 2 } },
  };
}

/** One program (`prog-one`, EM = sess-em) over the real store, plus the settings read configure() needs. */
function world() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const programId = store.mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: EM,
    charterJson: JSON.stringify({ goal_md: 'go' }), createdAt: AT,
  }).id;
  store.mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: AT });
  const staffing = {
    v: 1,
    em: {},
    tl: { 'claude-code': { model: 'claude-opus-4-5', effort: 'high' }, 'codex-cli': { model: 'gpt-5-codex', effort: null } },
    placement: { prefer_not: [] },
    set_by: [],
  };
  const dbModule = {
    db,
    dbFor: () => db,
    getDomainDb: () => db,
    programStoreMutate: (op, args) => store.mutate(op, args),
    getSetting: (key, def) => (key === 'staffing_defaults' ? staffing : def),
    setSetting: () => {},
    flushWal: () => {},
  };
  return { db, store, programId, dbModule };
}

/**
 * The three spies a lane launch touches: the session create, the `lane-brief-<ticket>` row writer
 * and the delivery watch. Both of the latter are what this file asserts.
 */
function launchSpies() {
  const calls = { create: [], records: [], watches: [] };
  return {
    calls,
    createSession: async (msg) => { calls.create.push(msg); return { id: msg.id }; },
    recordBriefSubmission: async (args) => { calls.records.push(args); return { message_id: args.messageId }; },
    watchBriefDelivery: (args) => { calls.watches.push(args); return Promise.resolve({}); },
  };
}

function configureWithSpies(w, spies, extra = {}) {
  return programsApi.configure({
    dbModule: w.dbModule,
    getSetting: w.dbModule.getSetting,
    setSetting: w.dbModule.setSetting,
    listModelOptions: async () => ([{ model: 'claude-opus-4-5', health: 'healthy' }]),
    machines: [machine()],
    createSession: spies.createSession,
    recordBriefSubmission: spies.recordBriefSubmission,
    watchBriefDelivery: spies.watchBriefDelivery,
    now: () => new Date(AT),
    ...extra,
  });
}

function responseRecorder() {
  return {
    status: 0, headers: null, body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

function jsonReq(payload, { bearer = null, sessionId = null } = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json' };
  if (bearer) req.headers.authorization = `Bearer ${bearer}`;
  if (sessionId) req.headers['x-ctm-session-id'] = sessionId;
  return req;
}

function withRuntimeToken(fn) {
  const previous = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = TOKEN;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = previous;
  }
}

const LANE_BODY = Object.freeze({
  slug: 'lane-alpha', lane_class: 'implementation', why_session: 'multi_wp',
  scope_md: 'Land the alpha piece.', source_md: 'the owner\'s words',
});

test('configure() forwards recordBriefSubmission AND watchBriefDelivery to the lane launch', async () => {
  const w = world();
  const spies = launchSpies();
  configureWithSpies(w, spies);
  const { handlePostLaneCreate } = programsApi._handlers();

  const res = responseRecorder();
  await withRuntimeToken(async () => handlePostLaneCreate(
    jsonReq({ ...LANE_BODY, repo_root: REPO }, { bearer: TOKEN, sessionId: EM }),
    res, w.programId,
  ));

  assert.equal(res.status, 200, res.body);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(body.ticket_id.startsWith('lane_'), true);
  // THE assertion: the two deps reached lib/program/lane-launch.js through the deps table. Unwired, both
  // are null at the launch and neither spy is called (the launch still succeeds, so the response
  // alone can never catch it).
  assert.equal(spies.calls.records.length, 1, 'recordBriefSubmission was called');
  assert.equal(spies.calls.records[0].messageId, `lane-brief-${body.ticket_id}`);
  assert.equal(spies.calls.records[0].sessionId, body.ctm_session_id);
  assert.equal(spies.calls.watches.length, 1, 'watchBriefDelivery was called');
  assert.equal(spies.calls.watches[0].ticketId, body.ticket_id);
  assert.equal(spies.calls.watches[0].sessionId, body.ctm_session_id);
  assert.equal(spies.calls.watches[0].firstLine, '# Program lane brief', 'the needle is the delivered text\'s first line');
  assert.equal(Number.isFinite(spies.calls.watches[0].startedAt), true);
  // The row writer ran BEFORE the watch (the watch reads the row it just wrote).
  assert.equal(spies.calls.create.length, 1);
});

test('the deps table itself carries both (the whitelist is the only carrier)', () => {
  const w = world();
  const spies = launchSpies();
  configureWithSpies(w, spies);
  assert.equal(programsState._deps.recordBriefSubmission, spies.recordBriefSubmission);
  assert.equal(programsState._deps.watchBriefDelivery, spies.watchBriefDelivery);
  // A caller that passes neither still configures (the doors behave exactly as before) — the deps are
  // optional at the table, and `laneLaunchDeps` answers null for both.
  programsApi.configure({ dbModule: w.dbModule });
  assert.equal(programsState._deps.recordBriefSubmission, null);
  assert.equal(programsState._deps.watchBriefDelivery, null);
});
