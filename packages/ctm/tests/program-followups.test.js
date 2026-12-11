'use strict';

// @test-inputs: ../lib/program/followups.js ../lib/program/followups-flag.js ../lib/storage/program-followup-store.js ../lib/storage/program-store.js ../lib/migrations/v97-program-followups.js ../lib/db-domain-tables.js ../lib/db-schema-source-files.js ../db/parts/05-migrate-to.js ../lib/api/programs.js ../lib/api/programs/ ../lib/program/board.js ../lib/program/board-compact.js ../lib/program/store-read.js

// THE
// PROGRAM FOLLOW-UP RECORD — the durable "pending next" item an ended lane, an EM or a ready report's
// push files leave behind, and the state machine that settles it.
//
// Tier: unit. In-memory SQLite only (never a real DB, never the data dir, no port, no child process).
// Everything is driven over the REAL store (lib/storage/program-store.js) through
// lib/storage/program-followup-store.js, so the ops this test exercises are the ones production
// composes. The flag module is read in its own test (no raw process.env write in this file).
//
// Acceptance criteria covered: the add/settle/list round-trip plus every refusal, and the
// migration is idempotent — run the ensure twice — plus the reuse on (source_ticket_id, source_ref).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test, after } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const {
  createFollowups, FOLLOWUP_KINDS, OWNER_KINDS, FOLLOWUP_STATES, newFollowupId,
} = require('../lib/program/followups');
const {
  ensureProgramFollowupsSchema, PROGRAM_FOLLOWUPS_DDL, ENSURE_ONLY_OWNER_QUESTION_COLUMNS,
} = require('../lib/migrations/v97-program-followups');
const { programFollowupsEnabled } = require('../lib/program/followups-flag');
const { TABLE_DOMAINS, CORE_TABLE_BOUNDS } = require('../lib/db-domain-tables');
const { SCHEMA_SOURCE_FILES } = require('../lib/db-schema-source-files');
// The HTTP door (lib/api/programs/followups-route.js) and the board half (lib/program/
// board.js + board-compact.js). Driven through the REAL handler seam and the REAL board over the same
// in-memory handle — unit tier, no port, no child process.
const { Readable } = require('node:stream');
const programsApi = require('../lib/api/programs');
const { buildBoard } = require('../lib/program/board');
const { compactBoard } = require('../lib/program/board-compact');

const AT_MS = Date.parse('2026-12-05T10:00:00.000Z');
const PID = 'prog-follow';
const OPEN_DBS = [];
after(() => {
  for (const db of OPEN_DBS) db.close();
});

/** One store on a fresh in-memory handle, ensured (program tables + the v97 follow-up table). */
function openStore() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  return { db, store };
}

/** A follow-up core over the real store mutation, with a fixed clock. */
function core(store, extra = {}) {
  return createFollowups({ store: store.mutate, now: () => AT_MS, ...extra });
}

async function addOpen(fu, over = {}) {
  const res = await fu.add({
    programId: PID, sourceKind: 'em', kind: 'implement',
    text: 'start the follow-up work now', ...over,
  });
  assert.equal(res.ok, true, `add should succeed: ${JSON.stringify(res)}`);
  return res;
}

// --- round-trip --------------------------------------------------------------------------

test('add/get/list round-trip — the row is open, keyed fu_, and carries its clock base', async () => {
  const { store } = openStore();
  const fu = core(store);
  const added = await addOpen(fu);
  assert.match(added.id, /^fu_[0-9a-f]{16}$/, 'the id is fu_ + 16 lowercase hex');
  const row = await fu.get({ id: added.id });
  assert.equal(row.id, added.id);
  assert.equal(row.state, 'open');
  assert.equal(row.program_id, PID);
  assert.equal(row.source_kind, 'em');
  assert.equal(row.kind, 'implement');
  assert.equal(row.needs_owner, 0, 'implement is not an owner-blocked kind');
  assert.equal(row.clock_base_ms, AT_MS, 'clock_base_ms is `now`');
  assert.equal(row.push_count, 0);
  assert.equal(row.settled_at, null);
  const list = await fu.list({ programId: PID });
  assert.equal(list.length, 1);
  assert.equal(list[0].id, added.id);
  assert.deepEqual(await fu.list({ programId: 'another-program' }), [], 'another program sees nothing');
});

test('settle started moves the row and requires a successor ticket', async () => {
  const { store } = openStore();
  const fu = core(store);
  const { id } = await addOpen(fu);
  const bad = await fu.settle({ programId: PID, id, state: 'started' });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'invalid_request');
  assert.equal(bad.field, 'successor_ticket_id');
  const ok = await fu.settle({ programId: PID, id, state: 'started', successorTicketId: 'lane-next' });
  assert.equal(ok.ok, true);
  assert.equal(ok.row.state, 'started');
  assert.equal(ok.row.successor_ticket_id, 'lane-next');
  assert.equal((await fu.list({ programId: PID, states: ['open'] })).length, 0, 'it left the open set');
  assert.equal((await fu.list({ programId: PID, states: ['started'] })).length, 1);
});

test('done and waived require a 10..300 char note', async () => {
  const { store } = openStore();
  const fu = core(store);
  const a = await addOpen(fu);
  const missing = await fu.settle({ programId: PID, id: a.id, state: 'done' });
  assert.equal(missing.code, 'invalid_request');
  assert.equal(missing.field, 'note');
  const short = await fu.settle({ programId: PID, id: a.id, state: 'done', note: 'too short' });
  assert.equal(short.field, 'note');
  const long = await fu.settle({ programId: PID, id: a.id, state: 'waived', note: 'x'.repeat(301) });
  assert.equal(long.field, 'note');
  const ok = await fu.settle({ programId: PID, id: a.id, state: 'done', note: 'landed and verified twice' });
  assert.equal(ok.ok, true);
  assert.equal(ok.row.state, 'done');
  assert.equal(ok.row.settle_note, 'landed and verified twice');
  assert.equal(ok.row.settled_by, 'em');
  assert.equal(typeof ok.row.settled_at, 'string');
});

test('dismissed is reachable only with by: owner', async () => {
  const { store } = openStore();
  const fu = core(store);
  const a = await addOpen(fu);
  const refused = await fu.settle({ programId: PID, id: a.id, state: 'dismissed' });
  assert.equal(refused.code, 'invalid_request');
  assert.equal(refused.field, 'by');
  const ok = await fu.settle({ programId: PID, id: a.id, state: 'dismissed', by: 'owner' });
  assert.equal(ok.ok, true);
  assert.equal(ok.row.state, 'dismissed');
  assert.equal(ok.row.settled_by, 'owner');
});

test('an unknown id and a foreign program are followup_unknown; a settled row is followup_not_open', async () => {
  const { store } = openStore();
  const fu = core(store);
  const unknown = await fu.settle({ programId: PID, id: 'fu_0000000000000000', state: 'started', successorTicketId: 't' });
  assert.equal(unknown.code, 'followup_unknown');
  const a = await addOpen(fu);
  const foreign = await fu.settle({ programId: 'other-prog', id: a.id, state: 'started', successorTicketId: 't' });
  assert.equal(foreign.code, 'followup_unknown');
  await fu.settle({ programId: PID, id: a.id, state: 'started', successorTicketId: 't' });
  const again = await fu.settle({ programId: PID, id: a.id, state: 'done', note: 'a long enough note' });
  assert.equal(again.code, 'followup_not_open');
});

test('add validation: kind, text length and sourceKind are refused with the offending field', async () => {
  const { store } = openStore();
  const fu = core(store);
  const badKind = await fu.add({ programId: PID, kind: 'nope', text: 'a long enough sentence' });
  assert.equal(badKind.code, 'invalid_request');
  assert.equal(badKind.field, 'kind');
  const short = await fu.add({ programId: PID, kind: 'implement', text: 'short' });
  assert.equal(short.field, 'text');
  const long = await fu.add({ programId: PID, kind: 'implement', text: 'x'.repeat(501) });
  assert.equal(long.field, 'text');
  const noPid = await fu.add({ kind: 'implement', text: 'a long enough sentence' });
  assert.equal(noPid.field, 'program_id');
  const badSource = await fu.add({ programId: PID, sourceKind: 'made_up', kind: 'implement', text: 'a long enough sentence' });
  assert.equal(badSource.field, 'source_kind');
  // The kind/text constants stay closed sets.
  assert.deepEqual([...FOLLOWUP_KINDS], ['implement', 'push', 'publish', 'restart', 'go', 'other']);
  assert.deepEqual([...FOLLOWUP_STATES], ['open', 'started', 'done', 'waived', 'dismissed']);
  assert.deepEqual([...OWNER_KINDS].sort(), ['go', 'publish', 'push', 'restart']);
});

test('add: needsOwner defaults from OWNER_KINDS; an explicit value wins', async () => {
  const { store } = openStore();
  const fu = core(store);
  const g = await addOpen(fu, { kind: 'go', text: 'owner must say go before this starts' });
  assert.equal((await fu.get({ id: g.id })).needs_owner, 1, 'go is owner-blocked by default');
  const p = await addOpen(fu, { kind: 'push', needsOwner: false, text: 'push after the grant is consumed' });
  assert.equal((await fu.get({ id: p.id })).needs_owner, 0, 'an explicit false wins');
});

// --- Reuse on (ticket, sha) ----------------------------------------------------------------

test('the same lane_ready_push (ticket, sha) is reused; a different sha or ticket inserts', async () => {
  const { store } = openStore();
  const fu = core(store);
  const base = { programId: PID, sourceKind: 'lane_ready_push', sourceTicketId: 'lane-1', kind: 'push' };
  const first = await fu.add({ ...base, sourceRef: 'sha-aaa', text: 'push lane-1 (sha-aaa) once the owner says go' });
  assert.equal(first.ok, true);
  assert.equal(first.reused, false);
  const again = await fu.add({ ...base, sourceRef: 'sha-aaa', text: 'a different wording, same ticket and sha' });
  assert.equal(again.reused, true, 'the same (ticket, sha) is the same row');
  assert.equal(again.id, first.id, 'the existing row is returned, not a second one');
  assert.equal((await fu.list({ programId: PID })).length, 1);
  const otherSha = await fu.add({ ...base, sourceRef: 'sha-bbb', text: 'push lane-1 (sha-bbb)' });
  assert.equal(otherSha.reused, false);
  assert.notEqual(otherSha.id, first.id);
  const otherTicket = await fu.add({ ...base, sourceTicketId: 'lane-2', sourceRef: 'sha-aaa', text: 'push lane-2 (sha-aaa)' });
  assert.equal(otherTicket.reused, false);
  assert.equal((await fu.list({ programId: PID })).length, 3);
});

test('onAdded fires once for a NEW row and never for a reuse', async () => {
  const { store } = openStore();
  const seen = [];
  const fu = core(store, { onAdded: (row) => { seen.push(row.id); } });
  const base = { programId: PID, sourceKind: 'lane_ready_push', sourceTicketId: 'lane-1', kind: 'push' };
  const first = await fu.add({ ...base, sourceRef: 'sha-aaa', text: 'the first push for this lane and sha' });
  await fu.add({ ...base, sourceRef: 'sha-aaa', text: 'the duplicate push for this lane and sha' });
  assert.deepEqual(seen, [first.id], 'exactly the new row was announced');
});

test('onAdded throwing never fails the record write (reported, not propagated)', async () => {
  const { store } = openStore();
  const fu = core(store, { onAdded: () => { throw new Error('hook boom'); } });
  const res = await fu.add({ programId: PID, kind: 'implement', text: 'a follow-up whose hook will throw' });
  assert.equal(res.ok, true, 'the write succeeded despite the hook');
  assert.ok(await fu.get({ id: res.id }), 'the row exists');
});

// --- Bookkeeping ----------------------------------------------------------------------

test('appendRulingListed appends once and is idempotent for the same ruling', async () => {
  const { store } = openStore();
  const fu = core(store);
  const { id } = await addOpen(fu);
  await fu.appendRulingListed(id, 'rul-1');
  await fu.appendRulingListed(id, 'rul-1');
  await fu.appendRulingListed(id, 'rul-2');
  assert.deepEqual(JSON.parse((await fu.get({ id })).rulings_listed_json), ['rul-1', 'rul-2']);
  const unknown = await fu.appendRulingListed('fu_0000000000000000', 'rul-1');
  assert.equal(unknown.code, 'followup_unknown');
});

test('markPushed increments push_count; resetClock re-bases clock_base_ms', async () => {
  const { store } = openStore();
  const fu = core(store);
  const { id } = await addOpen(fu);
  await fu.markPushed(id, AT_MS + 60_000);
  await fu.markPushed(id, AT_MS + 120_000);
  assert.equal((await fu.get({ id })).push_count, 2);
  const later = AT_MS + 6 * 3600_000;
  await fu.resetClock(id, later);
  assert.equal((await fu.get({ id })).clock_base_ms, later);
});

test('newFollowupId mints distinct ids in the fu_ shape', () => {
  const a = newFollowupId();
  const b = newFollowupId();
  assert.match(a, /^fu_[0-9a-f]{16}$/);
  assert.notEqual(a, b);
});

// --- The migration is idempotent ---------------------------------------------------------

test('the v97 ensure creates the table + two indexes and adds the owner_questions columns; a second run is a no-op', () => {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  // owner_questions exists but WITHOUT the two v97 link columns — exactly the earlier shape the
  // PRAGMA-guarded ALTERs must widen.
  db.exec(`CREATE TABLE owner_questions (id TEXT PRIMARY KEY, asker_session_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'open')`);
  ensureProgramFollowupsSchema({ getDb: () => db });
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='program_followups'").all();
  assert.equal(tables.length, 1, 'the table exists');
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_program_followups_%'").all().map((r) => r.name).sort();
  assert.deepEqual(indexes, ['idx_program_followups_program_state', 'idx_program_followups_ready_push']);
  const cols = db.prepare('PRAGMA table_info(owner_questions)').all().map((c) => c.name);
  assert.ok(cols.includes('followup_id'), 'owner_questions gained followup_id');
  assert.ok(cols.includes('close_kind'), 'owner_questions gained close_kind');
  const schemaBefore = db.prepare("SELECT sql FROM sqlite_master ORDER BY name").all();
  // Run it again — nothing may change and nothing may throw.
  ensureProgramFollowupsSchema({ getDb: () => db });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='program_followups'").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index' AND name LIKE 'idx_program_followups_%'").get().n, 2);
  assert.deepEqual(db.prepare("SELECT sql FROM sqlite_master ORDER BY name").all(), schemaBefore, 'the schema is byte-identical after a second ensure');
  // The exported DDL + guard lists are the contract the boot catalog reads.
  assert.equal(PROGRAM_FOLLOWUPS_DDL.length, 3);
  assert.deepEqual(ENSURE_ONLY_OWNER_QUESTION_COLUMNS.map(([t, c]) => `${t}.${c}`),
    ['owner_questions.followup_id', 'owner_questions.close_kind']);
});

test('the ensure on a handle with no owner_questions table still creates program_followups and adds no column', () => {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  assert.doesNotThrow(() => ensureProgramFollowupsSchema({ getDb: () => db }));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='program_followups'").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='owner_questions'").get().n, 0);
});

test('the boot ensures catalog registers the label on the core handle program_followups lives on', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'db/parts/05-migrate-to.js'), 'utf8');
  assert.match(source, /label: 'program-followups'/);
  assert.match(source, /v97-program-followups'\)\.ensureProgramFollowupsSchema\(\{ getDb: \(\) => writeLock\.dbFor\('program_followups'\) \}\)/);
});

// --- domain tagging + flag ----------------------------------------------------------------------

test('program_followups is a core table with a growth bound, and v97 is a schema source file', () => {
  assert.equal(TABLE_DOMAINS.program_followups, 'core');
  assert.deepEqual(CORE_TABLE_BOUNDS.program_followups, { kind: 'live-cardinality', of: 'programs' });
  assert.ok(SCHEMA_SOURCE_FILES.includes('lib/migrations/v97-program-followups.js'));
});

test('the flag is ON by default and OFF only for the falsey tokens boolFlag names', () => {
  const saved = process.env.CTM_PROGRAM_FOLLOWUPS;
  try {
    delete process.env.CTM_PROGRAM_FOLLOWUPS;
    assert.equal(programFollowupsEnabled(), true, 'unset is ON');
    process.env.CTM_PROGRAM_FOLLOWUPS = '1';
    assert.equal(programFollowupsEnabled(), true);
    process.env.CTM_PROGRAM_FOLLOWUPS = '0';
    assert.equal(programFollowupsEnabled(), false, "'0' is OFF");
    process.env.CTM_PROGRAM_FOLLOWUPS = 'false';
    assert.equal(programFollowupsEnabled(), false, "'false' is OFF (the canonical boolFlag parser)");
  } finally {
    if (saved === undefined) delete process.env.CTM_PROGRAM_FOLLOWUPS;
    else process.env.CTM_PROGRAM_FOLLOWUPS = saved;
  }
});

// --- unlisted shapes ----------------------------------------------------------------------------

test('unlisted shape: a row read by the store is exactly the v97 column set (no drift)', async () => {
  const { store } = openStore();
  const fu = core(store);
  const { id } = await addOpen(fu);
  const row = await fu.get({ id });
  assert.deepEqual(Object.keys(row).sort(), [
    'clock_base_ms', 'created_at', 'id', 'kind', 'needs_owner', 'owner_question_id', 'program_id',
    'push_count', 'rulings_listed_json', 'settle_note', 'settled_at', 'settled_by', 'source_kind',
    'source_ref', 'source_ticket_id', 'state', 'successor_ticket_id', 'text', 'updated_at',
  ]);
});

test('unlisted shape: settle refuses state "open" (a settle never moves a row back to open)', async () => {
  const { store } = openStore();
  const fu = core(store);
  const { id } = await addOpen(fu);
  const res = await fu.settle({ programId: PID, id, state: 'open' });
  assert.equal(res.code, 'invalid_request');
  assert.equal(res.field, 'state');
});

test('unlisted shape: list states: [] means every state; the default is only open', async () => {
  const { store } = openStore();
  const fu = core(store);
  const a = await addOpen(fu);
  const b = await addOpen(fu, { text: 'a second follow-up that will be started' });
  await fu.settle({ programId: PID, id: b.id, state: 'started', successorTicketId: 'lane-2' });
  const all = await fu.list({ programId: PID, states: [] });
  assert.equal(all.length, 2);
  const open = await fu.list({ programId: PID });
  assert.deepEqual(open.map((r) => r.id), [a.id]);
});

test('unlisted shape: a missing store dependency throws a TypeError at construction', () => {
  assert.throws(() => createFollowups({}), /store/);
  assert.throws(() => createFollowups({ store: {} }), /store/);
});

test('unlisted shape: a fixed number clock is accepted as `now`; updated_at tracks it', async () => {
  const { store } = openStore();
  const fu = createFollowups({ store: store.mutate, now: AT_MS });
  const { id } = await addOpen(fu);
  assert.equal((await fu.get({ id })).clock_base_ms, AT_MS);
  const ok = await fu.settle({ programId: PID, id, state: 'started', successorTicketId: 'lane-x' });
  assert.equal(ok.row.settled_at, new Date(AT_MS).toISOString());
});

// --- The HTTP door and the board half -------------------------------
//
// Tier: unit. The route is driven through the REAL handler seam (lib/api/programs._handlers()) over an
// in-memory handle, and the board through the REAL buildBoard/compactBoard — no port, no child process.
// The runtime bearer lives in the environment only for the duration of each test (restored in
// `finally`).

const ROUTE_TOKEN = 'followup-door-token';
const EM_SESSION = 'ctm-followup-em';
const LANE_SESSION = 'ctm-followup-lane';

/** One request through the door: the payload as the body, the caller identity in the header. */
function routeReq(payload, sessionId) {
  const req = Readable.from([Buffer.from(JSON.stringify(payload || {}))]);
  req.method = 'POST';
  req.headers = { authorization: `Bearer ${ROUTE_TOKEN}` };
  if (sessionId) req.headers['x-ctm-session-id'] = sessionId;
  return req;
}

/** The response recorder the neighbouring door tests use: `writeHead(status)` then `end(body)`. */
function routeRes() {
  return {
    status: 0, body: '',
    writeHead(status) { this.status = status; return this; },
    end(body) { this.body = String(body || ''); return this; },
  };
}

function routeJson(res) { return JSON.parse(res.body || '{}'); }

/** Run `fn` with the runtime bearer set (and restored), so `requireRuntimeBearer` admits the call. */
async function withDoorToken(fn) {
  const saved = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = ROUTE_TOKEN;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = saved;
  }
}

/** A program with an EM membership row and a non-EM lane membership row, wired into the real route. */
function routeWorld() {
  const { db, store } = openStore();
  store.mutate('programCreate', {
    id: PID, slug: 'follow', title: 'follow', emCtmSessionId: EM_SESSION, charter: {}, createdAt: AT_MS,
  });
  store.mutate('programMemberUpsert', {
    ctmSessionId: EM_SESSION, programId: PID, role: 'em', ticketId: null, joinedAt: new Date(AT_MS).toISOString(),
  });
  store.mutate('programMemberUpsert', {
    ctmSessionId: LANE_SESSION, programId: PID, role: 'tl', ticketId: 'lane-follow', joinedAt: new Date(AT_MS).toISOString(),
  });
  programsApi.configure({
    dbModule: {
      dbFor: () => db,
      getDomainDb: () => db,
      programStoreMutate: (op, args) => store.mutate(op, args),
      getSetting: () => null,
      setSetting: () => {},
    },
  });
  return { db, store, handlers: programsApi._handlers() };
}

test('a non-EM caller is refused not_em (403) on every action, and writes nothing', async () => {
  const w = routeWorld();
  await withDoorToken(async () => {
    for (const action of ['add', 'settle', 'list']) {
      const res = routeRes();
      await w.handlers.handlePostFollowups(
        routeReq({ action, kind: 'implement', text: 'a non-EM caller must not be able to file this' }, LANE_SESSION), res);
      assert.equal(res.status, 403, `${action}: the lane caller is refused`);
      assert.equal(routeJson(res).code, 'not_em', `${action}: the refusal code is not_em`);
    }
    // A caller with no membership row at all is the same refusal.
    const stranger = routeRes();
    await w.handlers.handlePostFollowups(routeReq({ action: 'list' }, 'ctm-stranger'), stranger);
    assert.equal(stranger.status, 403);
    assert.equal(routeJson(stranger).code, 'not_em');
  });
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_followups').get().n, 0, 'a refused caller files nothing');
});

test('the EM files, lists and settles through the route (the core round-trip over HTTP)', async () => {
  const w = routeWorld();
  await withDoorToken(async () => {
    const add = routeRes();
    await w.handlers.handlePostFollowups(
      routeReq({ action: 'add', kind: 'implement', text: 'implement the successor lane next', ticket_id: 'lane-1' }, EM_SESSION), add);
    assert.equal(add.status, 200);
    const added = routeJson(add);
    assert.match(added.followup_id, /^fu_[0-9a-f]{16}$/);
    assert.equal(added.reused, false);
    assert.equal(added.owner_question_id, null);

    const list = routeRes();
    await w.handlers.handlePostFollowups(routeReq({ action: 'list' }, EM_SESSION), list);
    assert.equal(list.status, 200);
    assert.equal(routeJson(list).followups.length, 1, 'the open row is listed');

    const settle = routeRes();
    await w.handlers.handlePostFollowups(
      routeReq({ action: 'settle', followup_id: added.followup_id, state: 'started', successor_ticket_id: 'lane-next' }, EM_SESSION), settle);
    assert.equal(settle.status, 200);
    assert.equal(routeJson(settle).followup.state, 'started');

    // The open set is empty again.
    const after = routeRes();
    await w.handlers.handlePostFollowups(routeReq({ action: 'list' }, EM_SESSION), after);
    assert.equal(routeJson(after).followups.length, 0);
  });
});

test('route: an unknown action is 400 invalid_request; an EM owner-dismiss is 409 owner_dismiss_via_question', async () => {
  const w = routeWorld();
  await withDoorToken(async () => {
    const bad = routeRes();
    await w.handlers.handlePostFollowups(routeReq({ action: 'nope' }, EM_SESSION), bad);
    assert.equal(bad.status, 400);
    assert.equal(routeJson(bad).code, 'invalid_request');

    const add = routeRes();
    await w.handlers.handlePostFollowups(
      routeReq({ action: 'add', kind: 'push', text: 'push the branch once the owner says go' }, EM_SESSION), add);
    const id = routeJson(add).followup_id;
    const dismiss = routeRes();
    await w.handlers.handlePostFollowups(
      routeReq({ action: 'settle', followup_id: id, state: 'dismissed', owner_words: 'stop reminding me about this' }, EM_SESSION), dismiss);
    assert.equal(dismiss.status, 409, 'owns the dismiss path — this door refuses it');
    assert.equal(routeJson(dismiss).code, 'owner_dismiss_via_question');
    assert.equal((await w.store.mutate('programFollowupGet', { id })).state, 'open', 'the refused dismiss left the row open');
  });
});

test('the board shows an open follow-up after the lane that filed it ended', async () => {
  const { db, store } = openStore();
  db.exec(`CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY, title TEXT DEFAULT '', updated_at TEXT DEFAULT (datetime('now')))`);
  store.mutate('programCreate', {
    id: PID, slug: 'follow', title: 'follow', emCtmSessionId: EM_SESSION, charter: {}, createdAt: AT_MS,
  });
  store.mutate('programMemberUpsert', {
    ctmSessionId: EM_SESSION, programId: PID, role: 'em', ticketId: null, joinedAt: new Date(AT_MS).toISOString(),
  });
  const TICKET = 'lane-filed';
  store.mutate('programLaneCreate', {
    ticketId: TICKET, programId: PID, slug: 'filed', title: 'filed lane', laneClass: 'implementation',
    whySession: 'multi_wp', scopeMd: 's', sourceMd: 'src', repoRoot: '/repo', createdAt: AT_MS,
  });
  // The lane filed a follow-up, then ENDED — the row is program-scoped and outlives the lane.
  store.mutate('programFollowupAdd', {
    id: 'fu_abcdef0123456789', programId: PID, sourceKind: 'lane_end', sourceTicketId: TICKET,
    kind: 'push', text: 'push the filed lane branch once the owner says go', needsOwner: true, clockBaseMs: AT_MS, createdAt: AT_MS,
  });
  store.mutate('programLaneUpdate', {
    ticketId: TICKET, endedJson: JSON.stringify({ outcome: 'completed', at: new Date(AT_MS).toISOString() }), updatedAt: AT_MS,
  });

  const board = buildBoard(db, PID, {});
  assert.equal(board.followups_open, 1, 'the open follow-up is counted');
  assert.equal(board.followups.length, 1);
  assert.deepEqual(Object.keys(board.followups[0]).sort(),
    ['created_at', 'id', 'kind', 'needs_owner', 'owner_question_id', 'push_count', 'source_ticket_id', 'text']);
  assert.equal(board.followups[0].id, 'fu_abcdef0123456789');
  assert.equal(board.followups[0].kind, 'push');
  assert.equal(board.followups[0].needs_owner, 1);
  assert.equal(board.followups[0].source_ticket_id, TICKET, 'the ended lane still names the source');
  assert.equal(board.followups[0].push_count, 0);

  // The compact one-liner rides the same count; a program with none carries no line at all.
  assert.equal(compactBoard(board, new Map()).followups_line, 'followups: 1 open');
  assert.equal('followups_line' in compactBoard({ lanes: [] }, new Map()), false, 'no open rows → no line');
});
