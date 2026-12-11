'use strict';

// @test-inputs: ../../shared/sqlite-write-lock.js ../lib/program/store-read-refusal.js ../lib/program/board.js ../lib/program/lane-orphans.js ../lib/program/em-lane-work.js ../lib/program/stage.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/migrations/v68-program-watch-machine.js ../lib/migrations/v68-program-questions.js ../lib/migrations/v73-program-lane-brief.js ../lib/program/lane-brief-ack.js ../lib/db-domain-tables.js ../lib/program/watch.js ../lib/program/session-asks.js ../lib/program/events.js ../lib/program/grants.js ../lib/program/payload-program.js ../lib/program/lane-approvals.js ../lib/api/session-asks.js ../lib/program/message-readability.js ../lib/program/events/ ../public/js/core/program-group-render.js ../workers/db-owner-worker/parts/03-row-cursor.js

// The board's `watched` block — the sessions the owner handed to the program, shown with the STATUS LEDGER's
// verdict (never a lane stage) and the open/unanswered asks this program's EM sent them.
//
// Tier: unit. No port, no child process, no process.env write: the store is an in-memory handle and
// the status verdict is the injected `sessionStatusFor` reader the lanes already use.
//
// FOLDED: tests/program-watch.test.js (the watch list + the two
// route rows) now lives here, verbatim, inside the `describe('program-watch.test.js')` at the bottom
// of this file -- only its `require`s were hoisted to the top and deduped, and its env hooks moved
// into that suite. No test or assertion changed.

const assert = require('node:assert/strict');
const { test, describe, before, after } = require('node:test');
const { Readable } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const Database = require('better-sqlite3');
// The cooperative cross-process core write lock — the module the regression is about (a read must
// never need it). Held from a REAL other thread below; released/drained in the test's own finally.
const { installSqliteWriteLock, closeSqliteWriteLocksForTests } = require('@memda/shared/sqlite-write-lock');
// The other half of the same fix: the schema ensure the read path gave up is now the core-owning
// worker's boot warm, on its OWN core handle (workers/db-owner-worker/parts/03-row-cursor.js). Both
// helpers are injectable, so the boot contract is unit-testable in-process — no live worker, no boot
// sequence, no data dir.
const { _workerOwnsCoreTables, _ensureProgramStoreSchemaAtBoot } = require('../workers/db-owner-worker/parts/03-row-cursor');

const { createProgramStore } = require('../lib/storage/program-store');
const { buildBoard } = require('../lib/program/board');
const { laneLiveness } = require('../lib/program/lane-liveness');
const { watchSession, unwatchSession, namesSession } = require('../lib/program/watch');
const { watchNoticeText } = require('../lib/program/events');
const { getMember, getLane } = require('../lib/program/store-read');
const pushGuard = require('../lib/program/push-guard');
const sessionAsksApi = require('../lib/api/session-asks');
// The shared lane-chip renderer, so the board view-model half of the delivery-blocked
// pin reads the same module every owner surface draws from (public/js/core/program-group-render.js).
const { laneApprovalChip, laneChipsHtml, LANE_CHIP_TITLE } = require('../public/js/core/program-group-render.js');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const EM = 'sess-em';
const WATCHED = '11111111-2222-3333-4444-555555555555';
const URL = `https://box.example.com/#session=${WATCHED}`;
const T0 = Date.parse('2026-11-07T10:00:00.000Z');

function world({ statuses = {}, dbPath = null } = {}) {
  const db = dbPath ? new Database(dbPath) : new Database(':memory:');
  OPEN_DBS.push(db);
  // The durable session half the board reads the title/activity from (lib/migrations/v1-schema-split.js).
  db.exec(`CREATE TABLE IF NOT EXISTS ctm_sessions (
    id TEXT PRIMARY KEY, title TEXT DEFAULT '', updated_at TEXT DEFAULT (datetime('now')))`);
  db.prepare('INSERT INTO ctm_sessions (id, title, updated_at) VALUES (?, ?, ?)')
    .run(WATCHED, 'wt-sample-1', '2026-11-07T09:58:00.000Z');
  db.prepare('INSERT INTO ctm_sessions (id, title, updated_at) VALUES (?, ?, ?)')
    .run(EM, 'prog-watch', '2026-11-07T09:59:00.000Z');
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const programId = 'prg_board_test';
  store.mutate('programCreate', {
    id: programId, slug: 'prog-watch', title: 'prog-watch', emCtmSessionId: EM, charter: {}, createdAt: T0,
  });
  store.mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: new Date(T0).toISOString() });
  const facts = { [EM]: { title: 'prog-watch' }, [WATCHED]: { title: 'wt-sample-1' } };
  const deps = {
    db,
    mutate: store.mutate,
    now: () => T0,
    sessionExists: (id) => Object.prototype.hasOwnProperty.call(facts, String(id)),
    sessionTitle: (id) => facts[String(id)].title,
    sessionsByTitle: () => [],
    ownerEvidence: () => ({ transcriptRows: [{ text: `watch ${URL}`, provenance: 'human', row_ref: 'r1', at: '2026-11-07T09:59:00.000Z' }], programmaticSubmissions: [] }),
  };
  return { db, store, deps, programId, statuses };
}

test('the board lists a watched session with the ledger status and its open/unanswered asks', async () => {
  const w = world({ statuses: { [WATCHED]: 'idle' } });
  await watchSession({ callerSessionId: EM, session: URL }, w.deps);

  // One OPEN ask EM → watched (so the board shows the outstanding question)...
  const open = w.store.mutate('sessionAskCreate', {
    fromCtmSessionId: EM, toCtmSessionId: WATCHED, question: 'did the transform land?', createdAtMs: T0, expiresAtMs: T0 + 60_000,
  });
  // ...and one ANSWERED ask, which is the last_reply the EM reads at a glance.
  const settled = w.store.mutate('sessionAskCreate', {
    fromCtmSessionId: EM, toCtmSessionId: WATCHED, question: 'is the gate green?', createdAtMs: T0 - 5_000, expiresAtMs: T0 + 60_000,
  });
  w.store.mutate('sessionAskSettle', { id: settled.id, state: 'answered', answer: 'green', settledAtMs: T0 - 1_000 });
  assert.ok(open.id && settled.id);

  const board = buildBoard(w.db, w.programId, { sessionStatusFor: (id) => w.statuses[String(id)] || null });
  assert.equal(board.watched.length, 1);
  assert.deepEqual(board.watched[0], {
    ctm_session_id: WATCHED,
    title: 'wt-sample-1',
    status: 'idle',
    last_activity_at: '2026-11-07T09:58:00.000Z',
    open_asks: 1,
    last_reply: { ask_id: settled.id, state: 'answered', answer: 'green', at: T0 - 1_000 },
  });
  // Status is the LEDGER's verdict, not a lane stage — and a watch is not a lane.
  assert.equal(board.lanes.length, 0, 'a watch never appears as a lane');
});

test('an unwatched (or removed) session is not on the board, and no status reader still answers', async () => {
  const w = world();
  await watchSession({ callerSessionId: EM, session: URL }, w.deps);
  w.store.mutate('programWatchRemove', { programId: w.programId, ctmSessionId: WATCHED, removedAt: new Date(T0).toISOString() });

  const board = buildBoard(w.db, w.programId, {});
  assert.deepEqual(board.watched, [], 'a removed watch is simply not watched any more');
});

// The board
// publishes the program's hold so the EM and the owner can read it at a glance.
test('publication hold: the board publishes program.publication_hold', () => {
  const w = world();
  const before = buildBoard(w.db, w.programId, {});
  assert.deepEqual(before.program.publication_hold, { held: false, at: null, by_session: null, reason: '' }, 'not held by default');
  w.store.mutate('programPublicationHoldSet', { programId: w.programId, held: true, bySession: EM, reason: 'freeze', now: () => T0 });
  const held = buildBoard(w.db, w.programId, {});
  assert.equal(held.program.publication_hold.held, true);
  assert.equal(held.program.publication_hold.reason, 'freeze');
});

// =============================================================================================
// Remote watch
// =============================================================================================
//
// WATCHING A SESSION ON ANOTHER MACHINE. `resolveTarget` misses locally, the owner resolver
// (lib/program/session-owner.js, injected as `deps.resolveSessionOwner`) answers `{owner:'machine'}`,
// and the watch row is bound to that machine. The notice then travels as the EXISTING
// `program.notice` op — routed by `payload.machineInstanceId`, no membership on the target machine —
// carrying the very sentence a local `program.watch` renders. A title never reaches the hub, and a
// hub that cannot be asked is `machine_unreachable`, never `target_not_found`.
//
// Tier: unit — in-memory handle, injected readers, no port, no child process, no process.env write.

const REMOTE = '33333333-4444-5555-6666-777777777777';
const REMOTE_URL = `http://localhost:3456/index.html#session=${REMOTE}`;

/**
 * The remote world: the EM's program, the injected platform facts, and a resolver stub. `owner` is the
 * resolver's answer; `ownerCalls` counts how often it was asked (it stays 0 for titles and
 * for local ids). The evidence reader names `REMOTE_URL`, so consent is the owner's own words.
 */
function remoteWorld({ owner = { owner: 'machine', machineInstanceId: 'm-sib', machineName: 'Sib', status: 'live', via: 'hub' } } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  db.exec(`CREATE TABLE IF NOT EXISTS ctm_sessions (
    id TEXT PRIMARY KEY, title TEXT DEFAULT '', updated_at TEXT DEFAULT (datetime('now')))`);
  db.prepare('INSERT INTO ctm_sessions (id, title, updated_at) VALUES (?, ?, ?)').run(EM, 'prog-remote', '2026-11-07T09:59:00.000Z');
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const programId = 'prg_remote_watch';
  store.mutate('programCreate', {
    id: programId, slug: 'prog-remote', title: 'prog-remote', emCtmSessionId: EM, charter: {}, createdAt: T0,
  });
  store.mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: new Date(T0).toISOString() });
  const facts = { [EM]: { title: 'prog-remote' } };
  const ownerCalls = { n: 0 };
  const deps = {
    db,
    mutate: store.mutate,
    now: () => T0,
    sessionExists: (id) => Object.prototype.hasOwnProperty.call(facts, String(id)),
    sessionTitle: (id) => (facts[String(id)] && facts[String(id)].title) || '',
    sessionsByTitle: () => [],
    ownerEvidence: () => ({
      transcriptRows: [{
        text: `here, watch this one ${REMOTE_URL} for me`, provenance: 'human', row_ref: 'r1', at: '2026-11-07T09:59:00.000Z',
      }],
      programmaticSubmissions: [],
    }),
    resolveSessionOwner: async () => { ownerCalls.n += 1; return owner; },
  };
  const eventRows = () => db.prepare('SELECT * FROM program_events ORDER BY id ASC').all()
    .map((row) => ({ ...row, payload: JSON.parse(row.payload_json) }));
  const watchRows = () => db.prepare('SELECT * FROM program_watches ORDER BY rowid ASC').all();
  return { db, store, deps, programId, facts, ownerCalls, eventRows, watchRows };
}

test('a target on ANOTHER machine is bound to it, and the notice is ONE program.notice with the watch sentence', async () => {
  const w = remoteWorld();
  const result = await watchSession({ callerSessionId: EM, session: REMOTE_URL }, w.deps);

  // A remote watch answers with the machine it bound (and no local title).
  assert.deepEqual(result, { ctm_session_id: REMOTE, title: '', machine: 'Sib' });
  assert.equal(w.ownerCalls.n, 1, 'exactly one hub question for one watch');

  const rows = w.watchRows();
  assert.equal(rows.length, 1, 'exactly one watch row');
  assert.equal(rows[0].ctm_session_id, REMOTE);
  assert.equal(rows[0].machine_id, 'm-sib', 'the machine is bound at the point of use');
  assert.equal(rows[0].removed_at, null);

  const events = w.eventRows();
  assert.equal(events.length, 1, 'exactly ONE notice — never a local event beside it');
  assert.equal(events[0].kind, 'program.notice', 'a remote watch is a notice, not a local program.watch');
  assert.equal(events[0].target_ctm_session_id, REMOTE);
  assert.equal(events[0].program_id, w.programId);
  assert.equal(events[0].payload.machineInstanceId, 'm-sib', 'the delivery route is the payload machine');
  assert.equal(events[0].payload.program_id, w.programId);
  assert.match(String(events[0].payload.text), /now watches this session/);
  // The text IS the sentence the local renderer draws for the same payload — one writer, no drift.
  assert.equal(events[0].payload.text,
    watchNoticeText('program.watch', { program_id: w.programId, program_label: events[0].payload.program_label }));
  // Re-watching the same remote session is already_watched, with no second notice.
  await assert.rejects(
    () => watchSession({ callerSessionId: EM, session: REMOTE_URL }, w.deps),
    (error) => error.code === 'already_watched',
  );
  assert.equal(w.eventRows().length, 1);
});

test('unwatching a remote row notices its machine and NEVER calls the resolver', async () => {
  const w = remoteWorld();
  await watchSession({ callerSessionId: EM, session: REMOTE_URL }, w.deps);
  // The row says where the session is, so unwatch must not re-resolve. A resolver
  // that throws is the assertion — production may be unreachable by now and the unwatch still lands.
  w.deps.resolveSessionOwner = () => { throw new Error('unwatch must not re-resolve the target'); };

  assert.deepEqual(await unwatchSession({ callerSessionId: EM, session: REMOTE }, w.deps), { removed: true });

  const events = w.eventRows();
  assert.deepEqual(events.map((event) => event.kind), ['program.notice', 'program.notice'], 'one notice each way');
  const unwatch = events[1];
  assert.equal(unwatch.target_ctm_session_id, REMOTE);
  assert.equal(unwatch.payload.machineInstanceId, 'm-sib');
  assert.match(String(unwatch.payload.text), /no longer watches this session/);
  assert.equal(unwatch.payload.text,
    watchNoticeText('program.unwatch', { program_id: w.programId, program_label: unwatch.payload.program_label }));
  // The row is soft-deleted, so the machine is gone with it and a second unwatch is not_watched.
  assert.equal(w.watchRows()[0].machine_id, 'm-sib');
  assert.ok(w.watchRows()[0].removed_at);
  await assert.rejects(
    () => unwatchSession({ callerSessionId: EM, session: REMOTE }, w.deps),
    (error) => error.code === 'not_watched',
  );
});

test('the board shows a remote row with its machine and remote:true, skipping the local ctm_sessions read', async () => {
  const w = remoteWorld();
  await watchSession({ callerSessionId: EM, session: REMOTE_URL }, w.deps);
  // A decoy `ctm_sessions` row under the SAME id: if `readWatched` read the local table for a remote
  // row, this title/activity would appear. It must not.
  w.db.prepare('INSERT INTO ctm_sessions (id, title, updated_at) VALUES (?, ?, ?)')
    .run(REMOTE, 'decoy-title', '2020-01-01T00:00:00.000Z');

  const board = buildBoard(w.db, w.programId, { sessionStatusFor: () => null });
  assert.equal(board.watched.length, 1);
  assert.deepEqual(board.watched[0], {
    ctm_session_id: REMOTE,
    title: '',
    status: null,
    last_activity_at: null,
    open_asks: 0,
    last_reply: null,
    remote: true,
    machine: 'm-sib',
  });

  // A LOCAL row beside it renders exactly the object it always did — no `remote`/`machine` keys.
  w.db.prepare('INSERT INTO ctm_sessions (id, title, updated_at) VALUES (?, ?, ?)')
    .run('sess-local', 'local-title', '2026-11-07T09:00:00.000Z');
  w.store.mutate('programWatchAdd', {
    programId: w.programId, ctmSessionId: 'sess-local', ownerQuote: 'q', addedAt: new Date(T0).toISOString(),
  });
  const mixed = buildBoard(w.db, w.programId, { sessionStatusFor: (id) => (String(id) === 'sess-local' ? 'idle' : null) });
  const local = mixed.watched.find((row) => row.ctm_session_id === 'sess-local');
  assert.deepEqual(local, {
    ctm_session_id: 'sess-local',
    title: 'local-title',
    status: 'idle',
    last_activity_at: '2026-11-07T09:00:00.000Z',
    open_asks: 0,
    last_reply: null,
  });
  assert.equal(Object.prototype.hasOwnProperty.call(local, 'remote'), false, 'a local row gains no remote flag');
  assert.equal(mixed.watched.find((row) => row.ctm_session_id === REMOTE).remote, true);
});

test('a title never reaches the hub, and an unanswerable hub is machine_unreachable with its reason', async () => {
  const w = remoteWorld();
  // `wt-sample-1`-style titles are local-only — the local refusal stands, and the hub is not asked.
  await assert.rejects(
    () => watchSession({ callerSessionId: EM, session: 'no-such-title' }, w.deps),
    (error) => error.code === 'target_not_found',
  );
  // A LOCAL id (here the EM's own session) resolves locally, so the hub is never dialled either.
  await assert.rejects(
    () => watchSession({ callerSessionId: EM, session: EM }, w.deps),
    (error) => error.code === 'watch_self',
  );
  assert.equal(w.ownerCalls.n, 0, 'neither a title nor a local id is sent to the hub');
  assert.equal(w.watchRows().length, 0);
  assert.equal(w.eventRows().length, 0);

  // The hub could not be ASKED — its own reason rides the refusal, and nothing is written.
  const u = remoteWorld({ owner: { owner: 'unreachable', reason: 'hub_unreachable' } });
  await assert.rejects(
    () => watchSession({ callerSessionId: EM, session: REMOTE_URL }, u.deps),
    (error) => error.code === 'machine_unreachable' && error.reason === 'hub_unreachable'
      && /hub_unreachable/.test(error.message),
  );
  assert.equal(u.watchRows().length, 0, 'a hub that could not be asked writes nothing');
  assert.equal(u.eventRows().length, 0);

  // "Unknown is not gone": a hub that ANSWERED "not found" keeps the original target_not_found.
  const k = remoteWorld({ owner: { owner: 'unknown', reason: 'hub_not_found' } });
  await assert.rejects(
    () => watchSession({ callerSessionId: EM, session: REMOTE_URL }, k.deps),
    (error) => error.code === 'target_not_found',
  );
  assert.equal(k.watchRows().length, 0);
});

// --- parked lanes -----------------------
//
// The board tells the truth: a PARKED lane's row carries its `liveness` and its stage is `parked` —
// not the idle/working fall-through that had the EM watching three asleep lanes for 40 minutes. A
// lane whose session is live, and every board read with no liveness reader wired, are unchanged.

test('a parked lane row carries liveness and stage parked, and a live lane is unchanged', () => {
  const w = world();
  const parkedLane = w.store.mutate('programLaneCreate', {
    programId: w.programId, slug: 'lane-parked', title: 'prog-watch/lane-parked', laneClass: 'implementation',
    whySession: 'multi_wp', ctmSessionId: 'sess-parked', createdAt: new Date(T0).toISOString(),
  });
  const liveLane = w.store.mutate('programLaneCreate', {
    programId: w.programId, slug: 'lane-live', title: 'prog-watch/lane-live', laneClass: 'implementation',
    whySession: 'multi_wp', ctmSessionId: 'sess-live', createdAt: new Date(T0).toISOString(),
  });
  const sessions = {
    'sess-parked': { _restoreDeferred: true, _lifecycleState: 'parked', _parkedAt: T0, _parkReason: 'rss-budget' },
    'sess-live': { ptyProcess: {} },
  };

  const board = buildBoard(w.db, w.programId, { laneLiveness: (id) => laneLiveness(sessions[String(id)]) });
  const parked = board.lanes.find((lane) => lane.ticket_id === parkedLane.ticket_id);
  const live = board.lanes.find((lane) => lane.ticket_id === liveLane.ticket_id);

  assert.equal(parked.liveness.state, 'parked', 'the row carries the liveness the reader gave');
  assert.equal(parked.liveness.park_reason, 'rss-budget');
  assert.deepEqual(parked.stage, { stage: 'parked' }, 'a parked lane is not working');
  assert.equal(live.liveness.state, 'live');
  assert.deepEqual(live.stage, { stage: 'working' }, 'a live lane keeps the stage it always had');

  // No reader wired → `liveness: null` and today's stage: the dep is optional, never assumed.
  const plain = buildBoard(w.db, w.programId, {});
  const plainParked = plain.lanes.find((lane) => lane.ticket_id === parkedLane.ticket_id);
  assert.equal(plainParked.liveness, null);
  assert.deepEqual(plainParked.stage, { stage: 'working' });
});

// --- routed-lead-token-replay (stranded-credential leads): a STRANDED lead lane row ------------------------------------
//
// A lead whose adopted proxy owner was refused at restore keeps a LIVE process that 401s on every model
// request, while its ledger verdict still says `running`. The board must NOT draw that lane as
// `working`/`idle`: its row's stage is the ONE word `credential_lost`, carrying the flag's bounded
// `reason`/`at` (session._leadRouteAdoptFailed). The fact rides both readers the board already holds —
// `liveness.credential_lost` and the status word — and a lane WITHOUT the flag keeps the stage it always
// had, byte for byte. The compact line renders the same word the EM has to act on.

test('a stranded-lead lane reads stage credential_lost with the flag reason/at, never working', () => {
  const w = world();
  const strandedLane = w.store.mutate('programLaneCreate', {
    programId: w.programId, slug: 'lane-stranded', title: 'prog-watch/lane-stranded', laneClass: 'implementation',
    whySession: 'multi_wp', ctmSessionId: 'sess-stranded', createdAt: new Date(T0).toISOString(),
  });
  const sessions = {
    'sess-stranded': { ptyProcess: {}, _leadRouteAdoptFailed: { at: 1234, stage: 'proxy', reason: 'admin_rejected', cause: 'lead_token_revoked' } },
  };
  const board = buildBoard(w.db, w.programId, { laneLiveness: (id) => laneLiveness(sessions[String(id)]) });
  const row = board.lanes.find((lane) => lane.ticket_id === strandedLane.ticket_id);

  assert.deepEqual(row.stage, { stage: 'credential_lost', reason: 'admin_rejected', at: 1234 },
    'the row reads credential_lost, never working/idle');
  assert.equal(row.liveness.state, 'live', 'the process is still up — only the credential is gone');
  assert.deepEqual(row.liveness.credential_lost, { reason: 'admin_rejected', at: 1234 });
  // The compact EM-facing line carries the same word.
  assert.match(require('../lib/program/board-compact').laneLine(row, null), /credential_lost/);
});

test('the status-word reader alone is enough to strand the row, and an unflagged lane is unchanged', () => {
  const w = world();
  const flagged = w.store.mutate('programLaneCreate', {
    programId: w.programId, slug: 'lane-w', title: 'prog-watch/lane-w', laneClass: 'implementation',
    whySession: 'multi_wp', ctmSessionId: 'sess-w', createdAt: new Date(T0).toISOString(),
  });
  const plain = w.store.mutate('programLaneCreate', {
    programId: w.programId, slug: 'lane-p', title: 'prog-watch/lane-p', laneClass: 'implementation',
    whySession: 'multi_wp', ctmSessionId: 'sess-p', createdAt: new Date(T0).toISOString(),
  });
  // Only the status reader flags it (the board's `sessionStatusFor` dep); no liveness reader wired.
  const board = buildBoard(w.db, w.programId, {
    sessionStatusFor: (id) => (String(id) === 'sess-w' ? 'credential_lost' : 'running'),
  });
  const row = board.lanes.find((lane) => lane.ticket_id === flagged.ticket_id);
  const other = board.lanes.find((lane) => lane.ticket_id === plain.ticket_id);

  assert.deepEqual(row.stage, { stage: 'credential_lost', reason: null, at: null },
    'the status word alone strands the row, with the reason/at null-normalized');
  assert.equal(other.liveness, null);
  assert.notEqual(other.stage.stage, 'credential_lost', 'a lane without the flag keeps its own stage');
});

// --- launch-failure (board): a lead that never produced a turn -----------
// A lane whose LEAD filed no report reads `blocked`/`launch_failed` with its reason, so the EM sees its
// one fix (relaunch); a lane whose lead DID report keeps the stage it always had, and the board's OWN
// clock bounds the 20-min window.

const launchLaneTicket = (w, slug, session) => w.store.mutate('programLaneCreate', {
  programId: w.programId, slug, title: `prog-watch/${slug}`, laneClass: 'implementation',
  whySession: 'multi_wp', ctmSessionId: session, createdAt: new Date(T0).toISOString(),
}).ticket_id;

test('a lane whose lead exited before its first report reads blocked/launch_failed with the reason', () => {
  const w = world();
  const dead = launchLaneTicket(w, 'lane-dead', 'sess-dead');
  const spoke = launchLaneTicket(w, 'lane-spoke', 'sess-spoke');
  w.store.mutate('programReportAppend', {
    ticketId: spoke, ctmSessionId: 'sess-spoke', state: 'progress', summary: 'started', at: new Date(T0).toISOString(),
  });

  const board = buildBoard(w.db, w.programId, { sessionStatusFor: (id) => (String(id) === 'sess-dead' ? 'exited' : null) });
  const deadRow = board.lanes.find((lane) => lane.ticket_id === dead);
  const spokeRow = board.lanes.find((lane) => lane.ticket_id === spoke);

  assert.equal(deadRow.stage.stage, 'blocked');
  assert.equal(deadRow.stage.block_code, 'launch_failed');
  assert.deepEqual(deadRow.launch_failure,
    { reason: 'lead_exited', detail: 'The lead session exited before its first report.', at: null });
  assert.deepEqual(spokeRow.stage, { stage: 'working' }, 'a lane with a report keeps the stage it always had');
  assert.equal(Object.prototype.hasOwnProperty.call(spokeRow, 'launch_failure'), false,
    'a lane that spoke carries no launch_failure key at all');
});

test('a delivered brief with no report reads no_first_report off the BOARD clock', () => {
  const w = world();
  const at = (ms) => new Date(ms).toISOString();
  const stale = launchLaneTicket(w, 'lane-stale', 'sess-stale');
  const fresh = launchLaneTicket(w, 'lane-fresh', 'sess-fresh');
  // Delivered 21 min / 5 min before the board's OWN clock (deps.now -> T0).
  w.store.mutate('programLaneUpdate', { ticketId: stale, briefJson: JSON.stringify({ state: 'delivered', at: at(T0 - 21 * 60 * 1000) }) });
  w.store.mutate('programLaneUpdate', { ticketId: fresh, briefJson: JSON.stringify({ state: 'delivered', at: at(T0 - 5 * 60 * 1000) }) });

  const board = buildBoard(w.db, w.programId, { sessionStatusFor: () => 'running', now: () => T0 });
  const staleRow = board.lanes.find((lane) => lane.ticket_id === stale);
  const freshRow = board.lanes.find((lane) => lane.ticket_id === fresh);
  assert.equal(staleRow.stage.block_code, 'launch_failed');
  assert.equal(staleRow.launch_failure.reason, 'no_first_report');
  assert.equal(staleRow.launch_failure.at, at(T0 - 21 * 60 * 1000));
  assert.deepEqual(freshRow.stage, { stage: 'working' }, 'inside the 20-min window the lane is still working');
});

// =============================================================================================
// Orphaned lanes
// =============================================================================================
//
// ORPHANED LANE SESSIONS ON THE BOARD. CTM used to start a SECOND session for a live lane and move the
// binding (`program_lanes.ctm_session_id`) to it, leaving the first one running as a ticketless TL of
// the same program — invisible until an EM went looking. The board now carries one
// `lane_duplicate` alert per such lane, naming the orphans and the EM's fix; a board with no duplicate
// keeps `alerts: []`, byte-for-byte what it was.
//
// The fixture binds the lane with `programLaneRebind` (the ONE binding writer) and leaves
// A's member row in the shape the re-seat produced: role 'tl', ticket_id NULL.
//
// Tier: unit — in-memory handle, injected readers, no port, no child process, no process.env write.

const DUP_A = 'sess-a';
const DUP_B = 'sess-b';
const AT5 = '2026-11-15T10:00:00.000Z';

/** The EM's program, one lane bound to B, a report from A on it, and A left as a ticketless TL. */
function duplicateWorld() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const programId = store.mutate('programCreate', {
    slug: 'sa-dup', title: 'sa-dup', emCtmSessionId: EM, charter: {}, createdAt: T0,
  }).id;
  store.mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: AT5 });
  const ticketId = store.mutate('programLaneCreate', {
    programId, slug: 'lane-dup', title: 'sa-dup/lane-dup', laneClass: 'implementation', whySession: 'multi_wp',
    ctmSessionId: null, createdAt: AT5,
  }).ticket_id;
  store.mutate('programLaneRebind', { ticketId, expectedCtmSessionId: null, ctmSessionId: DUP_B, updatedAt: AT5 });
  store.mutate('programReportAppend', {
    ticketId, ctmSessionId: DUP_A, state: 'progress', summary: 'A was here', at: '2026-11-15T10:01:00.000Z',
  });
  store.mutate('programMemberUpsert', { ctmSessionId: DUP_A, programId, role: 'tl', ticketId: null, joinedAt: AT5 });
  const lane = () => getLane(db, ticketId);
  return { db, store, programId, ticketId, lane };
}

/** A `laneLiveness` reader over a plain id -> runtime-record map (an id outside it is 'absent'). */
function livenessOf(map) {
  return { laneLiveness: (id) => laneLiveness(map[String(id)]) };
}

test('a lane whose session was stolen carries one lane_duplicate alert naming the orphan and the fix', () => {
  const w = duplicateWorld();
  const board = buildBoard(w.db, w.programId, livenessOf({ [DUP_A]: { ptyProcess: {} } }));

  assert.deepEqual(board.alerts, [{
    kind: 'lane_duplicate',
    ticket_id: w.ticketId,
    slug: 'lane-dup',
    bound_ctm_session_id: DUP_B,
    orphans: [{ ctm_session_id: DUP_A, liveness: 'live', last_report_at: '2026-11-15T10:01:00.000Z' }],
    next: `memda_program_adopt { program_id: "${w.programId}", ticket_id: "${w.ticketId}", ctm_session_id: <the session to keep>, reason }`,
  }], 'the alert names the lane, the bound session, the orphan and the call that fixes it');
  assert.equal(board.lanes.length, 1, 'the alert rides beside the lane, it does not replace it');
});

test('a parked orphan is still listed, with its own liveness', () => {
  const w = duplicateWorld();
  const board = buildBoard(w.db, w.programId, livenessOf({
    [DUP_A]: { _restoreDeferred: true, _lifecycleState: 'parked' },
  }));
  assert.equal(board.alerts.length, 1);
  assert.deepEqual(board.alerts[0].orphans, [{
    ctm_session_id: DUP_A, liveness: 'parked', last_report_at: '2026-11-15T10:01:00.000Z',
  }], 'a parked session is asleep, not gone: the duplicate is still the EM\'s to repair');
});

test('an absent, exited or closed orphan — and every no-reading case — leaves alerts empty', () => {
  const w = duplicateWorld();
  const cases = [
    ['absent', livenessOf({ [DUP_B]: { ptyProcess: {} } })],
    ['no reader at all', {}],
    ['exited', { ...livenessOf({ [DUP_A]: { ptyProcess: {} } }), sessionStatusFor: () => 'exited' }],
    ['closed', { ...livenessOf({ [DUP_A]: { ptyProcess: {} } }), sessionStatusFor: () => 'closed' }],
  ];
  for (const [label, deps] of cases) {
    assert.deepEqual(buildBoard(w.db, w.programId, deps).alerts, [], `an ${label} orphan is not an alert`);
  }
  // ...and an idle session is not a veto: the orphan is still there.
  assert.equal(
    buildBoard(w.db, w.programId, { ...livenessOf({ [DUP_A]: { ptyProcess: {} } }), sessionStatusFor: () => 'idle' }).alerts.length,
    1,
  );
});

test('an ended lane, a remote lane and a non-orphan member row all keep alerts empty', () => {
  const w = duplicateWorld();
  const live = livenessOf({ [DUP_A]: { ptyProcess: {} }, [DUP_B]: { ptyProcess: {} } });

  // B is the bound session: even after B reports on the lane it is the lane, never its own orphan.
  w.store.mutate('programReportAppend', {
    ticketId: w.ticketId, ctmSessionId: DUP_B, state: 'progress', summary: 'B here', at: '2026-11-15T10:04:00.000Z',
  });
  w.store.mutate('programMemberUpsert', { ctmSessionId: DUP_B, programId: w.programId, role: 'tl', ticketId: w.ticketId, joinedAt: AT5 });
  assert.deepEqual(buildBoard(w.db, w.programId, live).alerts[0].orphans.map((o) => o.ctm_session_id), [DUP_A]);

  // A holds a ticket again: no longer an orphan.
  w.store.mutate('programMemberUpsert', { ctmSessionId: DUP_A, programId: w.programId, role: 'tl', ticketId: 'lane_somewhere', joinedAt: AT5 });
  assert.deepEqual(buildBoard(w.db, w.programId, live).alerts, [], 'a member that holds a ticket is not an orphan');
  w.store.mutate('programMemberUpsert', { ctmSessionId: DUP_A, programId: w.programId, role: 'tl', ticketId: null, joinedAt: AT5 });

  // A lane that ENDED is not the EM's repair.
  w.store.mutate('programLaneUpdate', {
    ticketId: w.ticketId, endedJson: JSON.stringify({ at: AT5, by: 'tl', outcome: 'dropped' }), updatedAt: AT5,
  });
  assert.deepEqual(buildBoard(w.db, w.programId, live).alerts, [], 'an ended lane alerts nobody');
});

test('a board with no duplicate is unchanged — alerts stays []', () => {
  const w = world();
  const withReader = buildBoard(w.db, w.programId, { laneLiveness: () => ({ state: 'live' }) });
  const without = buildBoard(w.db, w.programId, {});
  assert.deepEqual(withReader.alerts, []);
  assert.deepEqual(without.alerts, []);
  assert.deepEqual(Object.keys(without).includes('alerts'), true, 'the key is still there, still an array');
});

// =============================================================================================
// Folded from tests/program-watch.test.js (verbatim; only the wrapper is new)
// =============================================================================================

// The /sa WATCH LIST, driven through its real entry point (lib/program/watch.js) over a real in-memory
// SQLite handle — and, in the last section, through the two real ROUTE HANDLERS
// (lib/api/session-asks.js#handlePostWatch/handleDeleteWatch) with the runtime bearer and the flag.
//
// Tier: unit. No port, no child process. The owner's words are injected through the SAME dep shape the
// grants use (`ownerEvidence(emSessionId, sinceIso)` → `{ transcriptRows, programmaticSubmissions }`),
// so this file proves the consent rule, not a reader; the bearer and the two flags are the only env,
// set in `before` and restored in `after`.

describe('program-watch.test.js', () => {
const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const EM = 'sess-em';
const WATCHED = '11111111-2222-3333-4444-555555555555';
const URL = `https://box.example.com/#session=${WATCHED}`;
const T0 = Date.parse('2026-11-07T10:00:00.000Z');

/**
 * A program whose caller is the EM, plus the injected platform. `sessions` maps an id to its facts,
 * `ownerRows`/`programmatic` are the evidence the consent rule reads, and `clock` is the only clock.
 */
function world({ sessions = {}, ownerRows = [], programmatic = [], withLane = null } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const programId = 'prg_watch_test';
  store.mutate('programCreate', {
    id: programId, slug: 'prog-watch', title: 'prog-watch', emCtmSessionId: EM, charter: { goal_md: 'watch things' }, createdAt: T0,
  });
  store.mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: new Date(T0).toISOString() });
  if (withLane) {
    store.mutate('programMemberUpsert', { ctmSessionId: withLane, programId, role: 'tl', ticketId: 'lane-1', joinedAt: new Date(T0).toISOString() });
  }
  const facts = {
    [EM]: { title: 'prog-watch' }, [WATCHED]: { title: 'wt-sample-1' },
    ...(withLane ? { [withLane]: { title: 'lane-one' } } : {}), ...sessions,
  };
  const clock = { ms: T0 };
  const deps = {
    db,
    mutate: store.mutate,
    now: () => clock.ms,
    sessionExists: (id) => Object.prototype.hasOwnProperty.call(facts, String(id)),
    sessionTitle: (id) => (facts[String(id)] && facts[String(id)].title) || `${id}-title`,
    sessionsByTitle: (title) => Object.entries(facts)
      .filter(([, entry]) => entry && entry.title === title)
      .map(([id, entry]) => ({ ctmSessionId: id, title: entry.title })),
    ownerEvidence: () => ({ transcriptRows: ownerRows, programmaticSubmissions: programmatic }),
  };
  const eventRows = () => db.prepare('SELECT * FROM program_events ORDER BY id ASC').all()
    .map((row) => ({ ...row, payload: JSON.parse(row.payload_json) }));
  const watchRows = () => db.prepare('SELECT * FROM program_watches ORDER BY rowid ASC').all();
  return { db, store, deps, clock, eventRows, watchRows, programId, facts };
}

const human = (text, extra = {}) => ({ text, provenance: 'human', row_ref: 'row-1', at: '2026-11-07T09:59:00.000Z', ...extra });

test('the owner pasted the session URL in the EM transcript → the watch succeeds and the target gets ONE program.watch notice', async () => {
  const w = world({ ownerRows: [human(`here, watch this one ${URL} for me`)] });
  const result = await watchSession({ callerSessionId: EM, session: URL }, w.deps);

  assert.deepEqual(result, { ctm_session_id: WATCHED, title: 'wt-sample-1' });

  const rows = w.watchRows();
  assert.equal(rows.length, 1, 'exactly one watch row');
  assert.equal(rows[0].program_id, w.programId);
  assert.equal(rows[0].ctm_session_id, WATCHED);
  assert.equal(rows[0].removed_at, null);
  assert.match(String(rows[0].owner_quote), /watch this one/, 'the matching owner words are stored');
  assert.match(String(rows[0].owner_quote), new RegExp(WATCHED));

  const events = w.eventRows();
  assert.equal(events.length, 1, 'exactly ONE notice, never one per read');
  assert.equal(events[0].kind, 'program.watch');
  assert.equal(events[0].target_ctm_session_id, WATCHED);
  assert.equal(events[0].program_id, w.programId);
  // The notice names the program by its LABEL (the EM session's title, which
  // is 'prog-watch' here) and carries the program id beside it.
  assert.deepEqual(events[0].payload, { program_id: w.programId, program_label: 'prog-watch' });
});

test('the URL only in a programmatic submission, or only in non-human text, or absent → owner_words_missing and nothing written', async () => {
  // (a) the id appears in a NON-delivery programmatic submission (a composer `web.submit_prompt` line,
  //     not a CTM delivery) that could have produced the human row — the programmatic_match rule refuses
  //     it, exactly as it does for a grant. A CTM
  //     DELIVERED `[program …] N updates …` notice is excluded and does NOT refuse (it yields a `peer`
  //     row), so this case must use a non-delivery entry — the delivery-accepted half is pinned in
  //     tests/program-grants-owner-spellings.test.js.
  const submissionText = `relay this for me: watch ${URL}`;
  const a = world({
    ownerRows: [human(submissionText)],
    programmatic: [{ text: submissionText, at: T0 }],
  });
  await assert.rejects(
    () => watchSession({ callerSessionId: EM, session: URL }, a.deps),
    (error) => error.code === 'owner_words_missing',
  );
  assert.equal(a.watchRows().length, 0, 'no row is written');
  assert.equal(a.eventRows().length, 0, 'no notice is sent');

  // (b) a model-authored row: the session is named, but not by the owner.
  const b = world({ ownerRows: [{ text: `I will watch ${URL}`, provenance: 'programmatic' }] });
  await assert.rejects(
    () => watchSession({ callerSessionId: EM, session: URL }, b.deps),
    (error) => error.code === 'owner_words_missing',
  );
  assert.equal(b.watchRows().length, 0);

  // (c) the owner never named it at all.
  const c = world({ ownerRows: [human('go build the thing')] });
  await assert.rejects(
    () => watchSession({ callerSessionId: EM, session: WATCHED }, c.deps),
    (error) => error.code === 'owner_words_missing',
  );
  assert.equal(c.watchRows().length, 0);

  // (d) the message the model reads names the ONE fix that works.
  await assert.rejects(
    () => watchSession({ callerSessionId: EM, session: WATCHED }, c.deps),
    (error) => /Paste the session's URL in this session yourself; sa adds it then\./.test(error.message),
  );
});

test('a watch writes NO program_members row, so the push-guard never sees the watched session', async () => {
  const w = world({ ownerRows: [human(`watch ${URL}`)] });
  const membersBefore = w.db.prepare('SELECT COUNT(*) AS n FROM program_members').get().n;
  await watchSession({ callerSessionId: EM, session: URL }, w.deps);

  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_members').get().n, membersBefore, 'membership is untouched');
  // lib/api/permissions.js#programGuardDeny reads exactly this row (`programLane` → program_members) to
  // decide that a session is a program session; no row means no SendMessage deny and no push gate.
  assert.equal(getMember(w.db, WATCHED), null);
  assert.equal(pushGuard.isCrossSessionMessageCall('SendMessage'), true, 'the predicate is unchanged; only the membership read decides');
});

test('unwatch sets removed_at and sends ONE program.unwatch, and a re-watch clears it', async () => {
  const w = world({ ownerRows: [human(`watch ${URL}`)] });
  await watchSession({ callerSessionId: EM, session: URL }, w.deps);
  const removed = await unwatchSession({ callerSessionId: EM, session: WATCHED }, w.deps);
  assert.deepEqual(removed, { removed: true });

  const [row] = w.watchRows();
  assert.ok(row.removed_at, 'removed_at is set');
  const kinds = w.eventRows().map((event) => event.kind);
  assert.deepEqual(kinds, ['program.watch', 'program.unwatch'], 'one notice each way, in order');
  assert.equal(w.eventRows()[1].target_ctm_session_id, WATCHED);

  // The row is soft-deleted, so the owner's word is still on record — and re-watching works.
  const again = await watchSession({ callerSessionId: EM, session: URL }, w.deps);
  assert.equal(again.ctm_session_id, WATCHED);
  const rows = w.watchRows();
  assert.equal(rows.length, 1, 'still one row — the PK is (program, session)');
  assert.equal(rows[0].removed_at, null, 're-adding a removed row clears removed_at');

  // A second unwatch of a row that is not watched is a typed refusal, never a silent success.
  await assert.rejects(
    () => unwatchSession({ callerSessionId: EM, session: WATCHED }, w.deps).then(() => unwatchSession({ callerSessionId: EM, session: WATCHED }, w.deps)),
    (error) => error.code === 'not_watched',
  );
});

test('refusals: not_em, target_not_found, watch_self, watch_is_lane, already_watched', async () => {
  const w = world({ ownerRows: [human(`watch ${URL}`)], withLane: 'sess-lane' });

  await assert.rejects(
    () => watchSession({ callerSessionId: 'sess-stranger', session: URL }, w.deps),
    (error) => error.code === 'not_em',
  );
  await assert.rejects(
    () => watchSession({ callerSessionId: EM, session: 'no-such-session' }, w.deps),
    (error) => error.code === 'target_not_found',
  );
  await assert.rejects(
    () => watchSession({ callerSessionId: EM, session: EM }, w.deps),
    (error) => error.code === 'watch_self',
  );
  await assert.rejects(
    () => watchSession({ callerSessionId: EM, session: 'sess-lane' }, w.deps),
    (error) => error.code === 'watch_is_lane',
  );

  await watchSession({ callerSessionId: EM, session: URL }, w.deps);
  await assert.rejects(
    () => watchSession({ callerSessionId: EM, session: WATCHED }, w.deps),
    (error) => error.code === 'already_watched',
  );
  assert.equal(w.eventRows().length, 1, 'a refused watch never enqueues a second notice');
});

test('the id must be named as a whole token, and an exact title counts', async () => {
  assert.equal(namesSession(`see ${URL}`, WATCHED), true);
  assert.equal(namesSession('see 11111111-2222-3333-4444-55555555555', WATCHED), false, 'a prefix is not the id');
  assert.equal(namesSession(`see x${WATCHED}`, WATCHED), false, 'an id glued to another token is not the id');

  // The resolver: an EXACT unique title is a legal way to name the session (the ask tools' rule).
  const w = world({ ownerRows: [human(`watch ${URL}`)] });
  const byTitle = await watchSession({ callerSessionId: EM, session: 'wt-sample-1' }, w.deps);
  assert.equal(byTitle.ctm_session_id, WATCHED);
});

// --- the two ROUTE rows: the EM's own program, the runtime bearer, the flag ---------
//
// The same world, driven through lib/api/session-asks.js#handlePostWatch / #handleDeleteWatch — the
// handlers lib/api-router.js dispatches `POST /api/programs/mine/watches` and
// `DELETE /api/programs/mine/watches/:sessionId` to. What the core tests cannot show lives here: the
// caller identity comes from the `X-CTM-Session-Id` bearer header, the status codes are the usual ones
// (201 / 200 / 403 / 404), and CTM_PROGRAM_WATCH=0 answers 404 without writing anything.

const TOKEN = 'program-watch-route-token';
const savedEnv = {};

before(() => {
  for (const key of ['CTM_TOKEN', 'CTM_PROGRAM_WATCH']) savedEnv[key] = process.env[key];
  process.env.CTM_TOKEN = TOKEN;
});

after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function recorder() {
  return {
    status: 0,
    body: '',
    writeHead(status) { this.status = status; return this; },
    end(body) { this.body = String(body || ''); return this; },
  };
}

function postReq(payload, sessionId) {
  const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` };
  if (sessionId) req.headers['x-ctm-session-id'] = sessionId;
  return req;
}

function deleteReq(sessionId) {
  return { method: 'DELETE', url: `/api/programs/mine/watches/${sessionId}`, headers: { authorization: `Bearer ${TOKEN}`, 'x-ctm-session-id': EM } };
}

/** The world's deps, adapted to the route module's `configure()` shape (the production wiring's). */
function routeWorld(extra = {}) {
  const w = world({ ownerRows: [human(`watch ${URL}`)], ...extra });
  sessionAsksApi.configure({
    dbModule: {
      dbFor: () => w.db,
      getDomainDb: () => w.db,
      programStoreMutate: (op, args) => w.store.mutate(op, args),
    },
    sessions: {
      exists: w.deps.sessionExists,
      title: w.deps.sessionTitle,
      byTitle: w.deps.sessionsByTitle,
      isRemote: () => false,
      isWorker: () => false,
      idleSince: null,
    },
    router: w.deps.router || null,
    now: w.deps.now,
    ownerEvidence: w.deps.ownerEvidence,
  });
  return w;
}

test('the route rows answer 201 then 200, with the caller read from X-CTM-Session-Id', async () => {
  const w = routeWorld();
  const { handlePostWatch, handleDeleteWatch } = sessionAsksApi._handlers();

  const posted = recorder();
  await handlePostWatch(postReq({ session: URL }, EM), posted);
  assert.equal(posted.status, 201, posted.body);
  assert.deepEqual(JSON.parse(posted.body), { ok: true, ctm_session_id: WATCHED, title: 'wt-sample-1' });
  assert.deepEqual(w.eventRows().map((event) => event.kind), ['program.watch']);

  // The SAME session, watched again: CTM's typed refusal, on its own status code.
  const again = recorder();
  await handlePostWatch(postReq({ session: URL }, EM), again);
  assert.equal(again.status, 409, again.body);
  assert.equal(JSON.parse(again.body).code, 'already_watched');

  // No identity at all: CTM cannot tell which program the caller speaks for, so it refuses — the
  // Memda proxy is what injects X-CTM-Session-Id, and nothing else may stand in for it.
  const anonymous = recorder();
  await handlePostWatch(postReq({ session: URL }), anonymous);
  assert.equal(anonymous.status, 400, anonymous.body);
  assert.equal(JSON.parse(anonymous.body).code, 'caller_unresolved');
  assert.deepEqual(w.eventRows().map((event) => event.kind), ['program.watch'], 'a refused watch writes no second notice');

  const deleted = recorder();
  await handleDeleteWatch(deleteReq(WATCHED), deleted, encodeURIComponent(WATCHED));
  assert.equal(deleted.status, 200, deleted.body);
  assert.deepEqual(JSON.parse(deleted.body), { ok: true, removed: true });
  assert.deepEqual(w.eventRows().map((event) => event.kind), ['program.watch', 'program.unwatch']);

  const twice = recorder();
  await handleDeleteWatch(deleteReq(WATCHED), twice, WATCHED);
  assert.equal(twice.status, 404);
  assert.equal(JSON.parse(twice.body).code, 'not_watched');
});

test('owner_words_missing is 403 over the route, and the flag OFF is a 404 that writes nothing', async () => {
  const w = routeWorld({ ownerRows: [human('go build the thing')] });
  const { handlePostWatch } = sessionAsksApi._handlers();

  const refused = recorder();
  await handlePostWatch(postReq({ session: URL }, EM), refused);
  assert.equal(refused.status, 403, refused.body);
  assert.equal(JSON.parse(refused.body).code, 'owner_words_missing');
  assert.match(JSON.parse(refused.body).message, /Paste the session's URL in this session yourself; sa adds it then\./);
  assert.equal(w.watchRows().length, 0);

  process.env.CTM_PROGRAM_WATCH = '0';
  try {
    const off = recorder();
    await handlePostWatch(postReq({ session: URL }, EM), off);
    assert.equal(off.status, 404, 'CTM_PROGRAM_WATCH=0 answers not_found');
    assert.deepEqual(JSON.parse(off.body), { ok: false, code: 'not_found' });
    assert.equal(sessionAsksApi.programWatchEnabled(), false);
    assert.equal(w.watchRows().length, 0, 'a disabled surface writes nothing');
  } finally {
    if (savedEnv.CTM_PROGRAM_WATCH === undefined) delete process.env.CTM_PROGRAM_WATCH;
    else process.env.CTM_PROGRAM_WATCH = savedEnv.CTM_PROGRAM_WATCH;
  }
  assert.equal(sessionAsksApi.programWatchEnabled(), true);

  // A non-EM caller: the EM check is CTM's, on the caller identity (403 not_em).
  const stranger = recorder();
  await handlePostWatch(postReq({ session: URL }, 'sess-stranger'), stranger);
  assert.equal(stranger.status, 403, stranger.body);
  assert.equal(JSON.parse(stranger.body).code, 'not_em');
});
});

// ── EM lane-work signal ─────────────
// The board's half of the soft EM-drift signal: `em_lane_work` is the in-memory counter
// lib/program/em-lane-work.js keeps for the program's EM — null until that EM does lane-sized work in
// its own session. `em_edits_today` is deliberately NOT touched.
test('the board carries em_lane_work for the program EM (null when there is none), em_edits_today unchanged', () => {
  const { noteEmLaneWork, _resetForTests } = require('../lib/program/em-lane-work');
  _resetForTests();
  try {
    const w = world();

    const idle = buildBoard(w.db, w.programId, {});
    assert.ok('em_lane_work' in idle, 'the key is always present on the board');
    assert.equal(idle.em_lane_work, null, 'an EM that has done no lane work yet reads null');
    assert.equal(idle.em_edits_today, null, 'that surface is untouched');

    noteEmLaneWork(EM, 'delegation', T0);
    noteEmLaneWork(EM, 'landing', T0 + 1000);
    const board = buildBoard(w.db, w.programId, {});
    assert.deepEqual(board.em_lane_work, {
      delegations: 1, landings: 1, last_at: new Date(T0 + 1000).toISOString(),
    }, 'the counts and the last bump, keyed by the program EM session id');
    assert.equal(board.em_edits_today, null);
  } finally {
    _resetForTests();
  }
});

// ── Readability signal ──────────────────
// The board's half of the advisory readability signal: `messages_flagged_24h` is the in-memory tally of
// pidgin messages the program's OWN sessions sent in the last 24 h, keyed by session title — null until
// one of them does. Never a refusal and never a change to any other field.
test('the board carries messages_flagged_24h for a session that sent a flagged message, null otherwise', () => {
  const { noteFlaggedMessage, _resetForTests } = require('../lib/program/message-readability');
  _resetForTests();
  try {
    const w = world();
    const idle = buildBoard(w.db, w.programId, {});
    assert.ok('messages_flagged_24h' in idle, 'the key is always present on the board');
    assert.equal(idle.messages_flagged_24h, null, 'no flagged message yet reads null');

    noteFlaggedMessage(EM, 'prog-watch', Date.now());
    noteFlaggedMessage(EM, 'prog-watch', Date.now());
    // A session that is NOT this program's: its wording never appears on this board.
    noteFlaggedMessage('sess-someone-else', 'other-program', Date.now());
    const board = buildBoard(w.db, w.programId, {});
    assert.deepEqual(board.messages_flagged_24h, { 'prog-watch': 2 }, 'the program EM\'s tally, by title');

    // The lane sessions count too — the board passes the program's member sessions, EM and lanes.
    w.store.mutate('programLaneCreate', {
      programId: w.programId, slug: 'lane-one', title: 'prog-watch/lane-one', laneClass: 'implementation',
      whySession: 'multi_wp', scopeMd: 's', sourceMd: 'src', repoRoot: '/repo', ctmSessionId: 'sess-tl',
      createdAt: new Date(T0).toISOString(),
    });
    noteFlaggedMessage('sess-tl', 'lane-bravo', Date.now());
    const withLane = buildBoard(w.db, w.programId, {});
    assert.deepEqual(withLane.messages_flagged_24h, { 'prog-watch': 2, 'lane-bravo': 1 });
  } finally {
    _resetForTests();
  }
});

// --- the LANE CHIP FIELDS a session payload row carries --------------
//
// The sidebar draws a lane's chip from `row.program` alone (public/js/core/program-group-render.js
// #laneChipsHtml), so the two fields have to be ON the value the payload already stamps:
// `question` (the lane's most urgent OPEN or ESCALATED ledger row) and `approval` (its pending tier,
// lib/program/lane-approvals.js). Both are proven below against a REAL store — the statement that
// answers is the payload's own — and both are ABSENT (never null) on a row with nothing pending, so
// every value that carried neither stays byte-for-byte what it was.

const { annotateProgramRows } = require('../lib/program/payload-program.js');
const laneApprovals = require('../lib/program/lane-approvals');

const CHIP_TL = 'sess-chip-tl';
const CHIP_PROGRAM = 'prg_chip_test';

/** A program with ONE TL lane member (`CHIP_TL`) and whatever ledger rows a case needs. */
function chipWorld(questions = []) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  // The core handle the payload's query LEFT JOINs for the program label.
  db.exec('CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY, title TEXT)');
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const at = new Date(T0).toISOString();
  store.mutate('programCreate', { id: CHIP_PROGRAM, slug: 'chips', title: 'Chips', emCtmSessionId: 'sess-chip-em', charter: {}, createdAt: T0 });
  store.mutate('programMemberUpsert', { ctmSessionId: 'sess-chip-em', programId: CHIP_PROGRAM, role: 'em', ticketId: null, joinedAt: at });
  // The lane mints its own ticket id (v64 owns both rows); the member and the ledger key on it.
  const ticketId = store.mutate('programLaneCreate', { programId: CHIP_PROGRAM, slug: 'lane-chips', title: 'Chips/lane-chips', laneClass: 'implementation', whySession: 'multi_wp', ctmSessionId: CHIP_TL, createdAt: at }).ticket_id;
  store.mutate('programMemberUpsert', { ctmSessionId: CHIP_TL, programId: CHIP_PROGRAM, role: 'tl', ticketId, joinedAt: at });
  for (const q of questions) {
    store.mutate('programQuestionInsert', { id: q.id, ticketId, question: q.question || 'proceed?', defaultChoice: q.defaultChoice || 'proceed', blocking: q.blocking === true, askedAt: q.askedAt || at, dueAt: q.dueAt || at });
    if (q.settle) store.mutate('programQuestionSettle', { id: q.id, state: q.settle, settledAt: at });
  }
  return { db, store, ticketId };
}

/** What the payload stamps on one session row. */
function programOf(db, sessionId) {
  const rows = [{ id: sessionId }];
  annotateProgramRows(rows, { db });
  return rows[0].program;
}

/** CTM_PROGRAM_TL_DECISIONS, scoped to one call (never an env write at module level). */
function withTlDecisions(value, fn) {
  const saved = process.env.CTM_PROGRAM_TL_DECISIONS;
  process.env.CTM_PROGRAM_TL_DECISIONS = value;
  try { return fn(); } finally {
    if (saved === undefined) delete process.env.CTM_PROGRAM_TL_DECISIONS;
    else process.env.CTM_PROGRAM_TL_DECISIONS = saved;
  }
}

test('a lane with an open NON-blocking question carries question {state:"open", blocking:false}', () => {
  const w = chipWorld([{ id: 'q_open', blocking: false }]);
  assert.deepEqual(programOf(w.db, CHIP_TL), {
    id: CHIP_PROGRAM, label: 'Chips', role: 'tl', ticketId: w.ticketId, lane: 'lane-chips',
    emSessionId: 'sess-chip-em', // The stamp names the program's EM session
    question: { state: 'open', blocking: false },
  });
});

test('a blocking question reports blocking:true; the most urgent row wins', () => {
  const w = chipWorld([
    { id: 'q_open', blocking: false },
    { id: 'q_block', blocking: true },
  ]);
  assert.deepEqual(programOf(w.db, CHIP_TL).question, { state: 'open', blocking: true }, 'blocking outranks non-blocking');

  // An escalated row outranks both, and a SETTLED row never draws a chip (the ledger's own terminal states).
  const esc = chipWorld([{ id: 'q_block', blocking: true }, { id: 'q_esc', blocking: false, settle: 'escalated' }]);
  assert.deepEqual(programOf(esc.db, CHIP_TL).question, { state: 'escalated', blocking: false });

  const answered = chipWorld([{ id: 'q_done', blocking: true, settle: 'answered' }]);
  assert.ok(!Object.prototype.hasOwnProperty.call(programOf(answered.db, CHIP_TL), 'question'), 'a settled row is nobody\'s chip');
});

test('the EM row and a lane with nothing pending carry NEITHER field', () => {
  const w = chipWorld();
  const em = programOf(w.db, 'sess-chip-em');
  assert.deepEqual(em, { id: CHIP_PROGRAM, label: 'Chips', role: 'em', ticketId: null, lane: null, emSessionId: 'sess-chip-em', emPinned: false });
  assert.ok(!Object.prototype.hasOwnProperty.call(em, 'question') && !Object.prototype.hasOwnProperty.call(em, 'approval'), 'a non-lane value never grows a chip field');
  // "Absent" also means the value is the very object the cache holds — an idle lane is byte-for-byte
  // what it was before this field existed (two reads, one object).
  assert.equal(programOf(w.db, CHIP_TL), programOf(w.db, CHIP_TL), 'no chip, no copy');
});

test('the pending approval tier comes from the lane-approvals registry, and the flag gates it', () => {
  const w = chipWorld([{ id: 'q_open', blocking: false }]);
  try {
    laneApprovals.noteLaneApproval(w.ticketId, { tier: 'owner', approvalId: 'a_chip' });
    assert.deepEqual(programOf(w.db, CHIP_TL).approval, { tier: 'owner', approval_id: 'a_chip' });
    // The approval registry is LIVE state, not a cached read: clearing it clears the chip.
    laneApprovals.clearLaneApproval('a_chip');
    assert.ok(!Object.prototype.hasOwnProperty.call(programOf(w.db, CHIP_TL), 'approval'));
    // ... and with CTM_PROGRAM_TL_DECISIONS=0 no lane approval is routed, so no chip is drawn (the
    // same gate lib/program/board.js puts on its own `approval` field).
    laneApprovals.noteLaneApproval(w.ticketId, { tier: 'em', approvalId: 'a_chip_off' });
    assert.ok(!Object.prototype.hasOwnProperty.call(withTlDecisions('0', () => programOf(w.db, CHIP_TL)), 'approval'));
    assert.deepEqual(withTlDecisions('1', () => programOf(w.db, CHIP_TL)).approval, { tier: 'em', approval_id: 'a_chip_off' });
    assert.deepEqual(programOf(w.db, CHIP_TL).question, { state: 'open', blocking: false }, 'the flag never hides the question chip');
  } finally {
    laneApprovals.clearLaneApproval('a_chip');
    laneApprovals.clearLaneApproval('a_chip_off');
  }
});

// A lane waiting on
// approval with NO card raised is noted with the tier ALONE (lib/program/events-wiring.js:687), so
// its payload row carries an empty `approval_id` — the field the client chip reads to render
// `delivery_blocked`, never an owner/EM approval.
test('a lane noted with no approval id surfaces approval_id:"" on the payload row', () => {
  const w = chipWorld([{ id: 'q_open', blocking: false }]);
  laneApprovals.noteLaneApproval(w.ticketId, { tier: 'owner' });
  assert.deepEqual(programOf(w.db, CHIP_TL).approval, { tier: 'owner', approval_id: '' });
});

// The BOARD
// VIEW-MODEL half — the chip the client draws from a lane's `approval` object. A lane approval row
// whose `approval_id` is empty has no card ANY owner surface can show, so the shared renderer
// (public/js/core/program-group-render.js#laneApprovalChip) must draw `delivery_blocked` — "no card
// was raised — the lane must re-request" — and never the owner/EM "awaiting approval" chip. This is
// the pin that fails on the pre-change renderer (which drew `approval · you` for the empty id).
test('an empty approval_id renders the delivery_blocked chip, never an owner/EM approval', () => {
  const lane = (approval) => ({ ticket_id: 'tk1', slug: 'lane-a', stage: { stage: 'working' }, approval });
  for (const tier of ['owner', 'em']) {
    const chip = laneApprovalChip(lane({ tier, approval_id: '' }));
    assert.strictEqual(chip.state, 'delivery_blocked', `${tier}: an empty approval id is a delivery block`);
    assert.strictEqual(chip.text, 'no card was raised — the lane must re-request');
    assert.strictEqual(chip.title, LANE_CHIP_TITLE.deliveryBlocked);
    assert.notStrictEqual(chip.text, 'approval · you');
    assert.notStrictEqual(chip.text, 'approval · EM');
    // The markup half renders the same sentence, and the camelCase alias reads the empty id the same way.
    assert.match(laneChipsHtml(lane({ tier, approval_id: '' })), /no card was raised — the lane must re-request/);
    assert.strictEqual(laneApprovalChip(lane({ tier, approvalId: '' })).state, 'delivery_blocked');
  }
  // A ticket with a REAL card id keeps the ordinary tier chip: the block is the empty id, not the tier.
  assert.strictEqual(laneApprovalChip(lane({ tier: 'owner', approval_id: 'a_real' })).text, 'approval · you');
  assert.strictEqual(laneApprovalChip(lane({ tier: 'em', approval_id: 'a_real' })).text, 'approval · EM');
});

test('a store that predates the question ledger loses only the chips, never the program stamp', () => {
  const w = chipWorld([{ id: 'q_open', blocking: false }]);
  w.db.exec('DROP TABLE program_questions');
  assert.deepEqual(programOf(w.db, CHIP_TL), {
    id: CHIP_PROGRAM, label: 'Chips', role: 'tl', ticketId: w.ticketId, lane: 'lane-chips',
    emSessionId: 'sess-chip-em', // The fallback rung stamps the EM id too, only the chips are lost
  });
});

// --- the tier in WORDS --------------
//
// The stored token stays `economy` (every existing row and test), but the board — the surface the EM
// reads — must say what it means, and must never name a vendor. `model_tier_label` is that word; the
// raw `model_choice` stays beside it for machine readers.

test('the board labels the tier in words, and never names a vendor', async () => {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  db.exec(`CREATE TABLE IF NOT EXISTS ctm_sessions (
    id TEXT PRIMARY KEY, title TEXT DEFAULT '', updated_at TEXT DEFAULT (datetime('now')))`);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const programId = 'prg_tier_label';
  store.mutate('programCreate', { id: programId, slug: 'sa-tiers', title: 'sa-tiers', emCtmSessionId: EM, charter: {}, createdAt: T0 });
  store.mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: new Date(T0).toISOString() });
  store.mutate('programLaneCreate', {
    programId, slug: 'lane-cheap', title: 'lane-cheap', laneClass: 'fanout', whySession: 'multi_wp',
    scopeMd: 's', sourceMd: 'src', repoRoot: '/repo/prog', ctmSessionId: null, machineId: '', harness: 'claude-code',
    modelChoice: { tier: 'economy', model: 'a-model', route: 'a-route', effort: null, reason: 'lane_class_economy_eligible', source: 'rule', signal: { q1: true, q2: true, q3: true, q4: true, q5: true }, refusals: [], delegate_default: { model: 'a-model', lane: 'routed', route: 'a-route' } },
    createdAt: T0,
  });
  store.mutate('programLaneCreate', {
    programId, slug: 'lane-expensive', title: 'lane-expensive', laneClass: 'risky', whySession: 'multi_wp',
    scopeMd: 's', sourceMd: 'src', repoRoot: '/repo/prog', ctmSessionId: null, machineId: '', harness: 'claude-code',
    modelChoice: { tier: 'default', model: 'claude-opus-4-5', route: null, effort: 'high', reason: 'tl_staffing_default', source: 'rule', signal: { q1: false, q2: false, q3: false, q4: false, q5: false }, refusals: ['lane_class_not_eligible'], delegate_default: null },
    createdAt: T0,
  });
  store.mutate('programLaneCreate', {
    programId, slug: 'lane-adopted', title: 'lane-adopted', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 's', sourceMd: 'src', repoRoot: '/repo/prog', ctmSessionId: null, machineId: '', harness: 'claude-code',
    modelChoiceJson: '{}', createdAt: T0,
  });

  const board = buildBoard(db, programId, {});
  const bySlug = Object.fromEntries(board.lanes.map((lane) => [lane.slug, lane]));
  assert.equal(bySlug['lane-cheap'].model_tier_label, 'delegate default');
  assert.equal(bySlug['lane-expensive'].model_tier_label, 'TL default');
  assert.equal(bySlug['lane-adopted'].model_tier_label, null, 'a lane with no recorded choice has no label');
  // The raw choice is untouched beside the label.
  assert.equal(bySlug['lane-cheap'].model_choice.tier, 'economy');
  assert.deepEqual(bySlug['lane-cheap'].model_choice.refusals, []);
  // No vendor string anywhere on the rendered rows (the board never names one).
  assert.ok(!/deepseek|gpt-|openai|anthropic/i.test(JSON.stringify(board.lanes.map((lane) => lane.model_tier_label))));
});

// --- the board says WHY ----------------------------
//
// "Why is this lane on the expensive model?" is the owner's actual question. The board answers
// it with the TYPED reason the rule recorded — never a bare string the EM has to interpret — and only
// when the lane is not on the delegate default (a lane that WAS refused has one; a lane on the
// delegate default has nothing to explain).

test('the board shows a lane\'s refusal when it is on the TL default for a typed reason', async () => {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  db.exec(`CREATE TABLE IF NOT EXISTS ctm_sessions (
    id TEXT PRIMARY KEY, title TEXT DEFAULT '', updated_at TEXT DEFAULT (datetime('now')))`);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const programId = 'prg_tier_refusal';
  store.mutate('programCreate', { id: programId, slug: 'sa-refusal', title: 'sa-refusal', emCtmSessionId: EM, charter: {}, createdAt: T0 });
  store.mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: new Date(T0).toISOString() });
  const laneOf = (slug, modelChoice) => store.mutate('programLaneCreate', {
    programId, slug, title: slug, laneClass: 'mechanical', whySession: 'multi_wp',
    scopeMd: 's', sourceMd: 'src', repoRoot: '/repo/prog', ctmSessionId: null, machineId: '', harness: 'claude-code',
    modelChoiceJson: JSON.stringify(modelChoice), createdAt: T0,
  });
  // A native delegate pick: the rule refuses economy, so the lane is on the TL default FOR A REASON.
  laneOf('lane-native-pick', {
    tier: 'default', model: 'model-tl-default', route: null, effort: 'high', reason: 'tl_staffing_default', source: 'rule',
    signal: { q1: true, q2: true, q3: true, q4: false, q5: false }, refusals: ['economy_route_native'], delegate_default: null,
  });
  // An adopted session nobody could read: its own typed reason.
  laneOf('lane-unread', {
    tier: 'default', model: null, route: null, effort: null, reason: 'adopted_session', source: 'adopted',
    signal: { q1: true, q2: true, q3: true, q4: false, q5: false }, refusals: ['model_unknown'], delegate_default: null,
  });
  // A lane ON the delegate default: nothing was refused, so there is nothing to explain.
  laneOf('lane-cheap', {
    tier: 'economy', model: 'model-alpha', route: 'portkey-example-route', effort: null, reason: 'lane_class_economy_eligible', source: 'rule',
    signal: { q1: true, q2: true, q3: true, q4: true, q5: true }, refusals: [], delegate_default: { model: 'model-alpha', lane: 'routed', route: 'portkey-example-route' },
  });
  laneOf('lane-empty', {});

  const board = buildBoard(db, programId, {});
  const bySlug = Object.fromEntries(board.lanes.map((lane) => [lane.slug, lane]));
  assert.equal(bySlug['lane-native-pick'].model_tier_label, 'TL default');
  assert.equal(bySlug['lane-native-pick'].model_refusal, 'economy_route_native');
  assert.equal(bySlug['lane-unread'].model_refusal, 'model_unknown');
  assert.equal(bySlug['lane-cheap'].model_refusal, null, 'a lane on the delegate default has no refusal');
  assert.equal(bySlug['lane-empty'].model_refusal, null, 'and neither has a lane with no recorded choice');
  // No vendor string reaches the label or the refusal on any row.
  const rendered = board.lanes.map((lane) => `${lane.model_tier_label} ${lane.model_refusal}`);
  assert.ok(!/deepseek|gpt-|openai|anthropic|sonnet|opus/i.test(JSON.stringify(rendered)));
});

// A lane whose recorded choice's switch did NOT take surfaces
// `model_switch_failed {reason, at, attempts}` beside `model_refusal`, so the EM reads that the lane
// records a model its process is not (yet) running. `null` for a lane whose switch took.
test('the board surfaces model_switch_failed {reason, at, attempts} on the lane row', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE IF NOT EXISTS ctm_sessions (
    id TEXT PRIMARY KEY, title TEXT DEFAULT '', updated_at TEXT DEFAULT (datetime('now')))`);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const programId = 'prg_switch_failed';
  const T0 = Date.parse('2026-11-24T00:00:00.000Z');
  store.mutate('programCreate', { id: programId, slug: 'sa-switch-failed', title: 'sa-switch-failed', emCtmSessionId: EM, charter: {}, createdAt: T0 });
  store.mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: new Date(T0).toISOString() });
  const laneOf = (slug, modelChoice) => store.mutate('programLaneCreate', {
    programId, slug, title: slug, laneClass: 'mechanical', whySession: 'multi_wp',
    scopeMd: 's', sourceMd: 'src', repoRoot: '/repo/prog', ctmSessionId: null, machineId: '', harness: 'claude-code',
    modelChoiceJson: JSON.stringify(modelChoice), createdAt: T0,
  });
  laneOf('lane-stuck', {
    tier: 'default', model: 'model-tl-default', route: null, effort: 'high', reason: 'T1', source: 'escalation',
    model_switch_failed: { reason: 'model_owner_not_ready', at: '2026-11-24T01:00:00.000Z', attempts: 2 },
  });
  laneOf('lane-ok', {
    tier: 'default', model: 'model-tl-default', route: null, effort: 'high', reason: 'T1', source: 'escalation',
  });

  const board = buildBoard(db, programId, {});
  const bySlug = Object.fromEntries(board.lanes.map((lane) => [lane.slug, lane]));
  assert.deepEqual(bySlug['lane-stuck'].model_switch_failed, {
    reason: 'model_owner_not_ready', at: '2026-11-24T01:00:00.000Z', attempts: 2,
  }, 'the failed switch is visible on the row, why + when + how many attempts');
  assert.equal(bySlug['lane-ok'].model_switch_failed, null, 'a lane whose switch took carries no failure');
  db.close();
});

// --- brief-ack ----------------
//
// The EM's own "did my TL get the brief" reading, on the lane row it already reads: `brief_state`
// (`pending` | `delivered` | `unconfirmed`, or null when nobody ever watched) plus `brief_state_at`.
// Written by lib/program/lane-brief-ack.js through `programLaneUpdate`'s `briefJson`, whose column
// (lib/migrations/v73-program-lane-brief.js) is ensure-only — so this test also proves the column
// really is reconciled onto `program_lanes` by the store's own ensure path: without it the UPDATE
// below would throw `no such column: brief_json`.

test('a lane row carries brief_state / brief_state_at, and states nothing when nobody watched', () => {
  const w = world();
  const lane = w.store.mutate('programLaneCreate', {
    programId: w.programId, slug: 'lane-briefed', title: 'prog-watch/lane-briefed', laneClass: 'implementation',
    whySession: 'multi_wp', ctmSessionId: 'sess-briefed', createdAt: new Date(T0).toISOString(),
  });
  const laneRow = () => buildBoard(w.db, w.programId, {}).lanes.find((row) => row.ticket_id === lane.ticket_id);

  // No watch ever recorded one: the row says nothing rather than inventing `pending`.
  assert.equal(laneRow().brief_state, null);
  assert.equal(laneRow().brief_state_at, null);

  // The watch's timeout verdict, as lib/program/lane-brief-ack.js writes it.
  w.store.mutate('programLaneUpdate', {
    ticketId: lane.ticket_id,
    briefJson: JSON.stringify({ state: 'unconfirmed', at: '2026-11-16T21:39:02.000Z', session_id: 'sess-briefed' }),
  });
  assert.equal(laneRow().brief_state, 'unconfirmed');
  assert.equal(laneRow().brief_state_at, '2026-11-16T21:39:02.000Z');

  // …and the delivered verdict that supersedes it.
  w.store.mutate('programLaneUpdate', {
    ticketId: lane.ticket_id,
    briefJson: JSON.stringify({ state: 'delivered', at: '2026-11-16T21:48:00.000Z', session_id: 'sess-briefed' }),
  });
  assert.equal(laneRow().brief_state, 'delivered');

  // Only the three known states are published: a hand-edited column cannot put an unknown word on the
  // board the EM acts on (the same defensive rule modelTierLabel follows).
  w.store.mutate('programLaneUpdate', { ticketId: lane.ticket_id, briefJson: JSON.stringify({ state: 'nonsense', at: 'x' }) });
  assert.equal(laneRow().brief_state, null);
});

// --- the board READ must never need the core write lock (no bare 500) -----------------------------
//
// Regression (the diagnosed root cause): `buildBoard` used to call `ensureProgramStore(db)` on EVERY
// read, so the first board read of a CTM process ran ~8 `CREATE TABLE IF NOT EXISTS` + guarded ALTERs
// through `db.exec` on the SERVING thread — and that thread's write-lock timeout is 0 (fail-fast,
// db/parts/03-write-lock.js#_openDomainHandle). Any concurrent writer holding the cooperative
// `<core.db>.write-lock` therefore turned a plain GET into `SQLITE_WRITE_LOCK_BUSY` and a bare 500.
// The read path now runs NO DDL (the writer's boot ensure owns it, workers/db-owner-worker/parts/
// 03-row-cursor.js#_ensureProgramStoreSchemaAtBoot), so the board answers while the lock is held.

const LOCK_MODULE_PATH = require.resolve('@memda/shared/sqlite-write-lock');
const DATABASE_MODULE_PATH = require.resolve('better-sqlite3');

// A REAL second thread holding the cooperative write lock. The lock is per (thread, lock path) —
// packages/shared/sqlite-write-lock.js keeps the held-entry map in a module global — so a holder on THIS thread
// would just be re-entrant (depth++) and prove nothing. The holder code is eval'd, so nothing is
// written into the tree, and the thread is terminated in the test's own finally.
function startWriteLockHolder(lockPath) {
  const code = `
    const { parentPort, workerData } = require('node:worker_threads');
    const { createSqliteWriteLock } = require(workerData.lockModule);
    const lock = createSqliteWriteLock(workerData.lockPath, {
      Database: require(workerData.databaseModule),
      label: 'board-read-lock-test', role: 'test', purpose: 'board-read-must-not-need-the-lock',
    });
    lock(() => {
      parentPort.postMessage('HELD');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
    }, 'board-read-lock-test');
  `;
  const worker = new Worker(code, {
    eval: true,
    workerData: { lockPath, lockModule: LOCK_MODULE_PATH, databaseModule: DATABASE_MODULE_PATH },
  });
  const held = new Promise((resolve, reject) => {
    worker.once('message', (message) => {
      if (message === 'HELD') resolve();
      else reject(new Error(`unexpected lock-holder message: ${String(message)}`));
    });
    worker.once('error', reject);
    worker.once('exit', (exitCode) => reject(new Error(`lock holder exited before reporting HELD (code ${exitCode})`)));
  });
  return { held, stop: () => worker.terminate() };
}

test('the board read runs no DDL and answers while another thread holds the core write lock', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-board-read-lock-'));
  const dbPath = path.join(dir, 'core.db');
  let holder = null;
  let writer = null;
  try {
    // The writer side: the program schema plus one program on a file-backed core db, then that handle
    // closes — the state a booted CTM leaves behind.
    const w = world({ dbPath });
    w.db.close();

    // The SERVING-thread shape: a FRESH handle `ensureProgramStore` has never seen, fail-fast (0 ms).
    const fresh = installSqliteWriteLock(new Database(dbPath), dbPath, { timeoutMs: 0 });
    OPEN_DBS.push(fresh);

    // A real SQLite write transaction on a SECOND connection, held across the read...
    writer = new Database(dbPath);
    writer.exec('BEGIN IMMEDIATE');

    // ...AND the cooperative lock, held by a real other thread for as long as this test runs.
    holder = startWriteLockHolder(`${dbPath}.write-lock`);
    await holder.held;

    const board = await buildBoard(fresh, w.programId, {});
    assert.ok(board, 'a board read must not be refused while a writer holds the core write lock');
    assert.equal(board.program.id, w.programId);
    assert.ok(Array.isArray(board.lanes), 'the board is the full read, not a truncated refusal');
  } finally {
    if (holder) await holder.stop();
    if (writer) {
      try { writer.exec('ROLLBACK'); } catch { /* expected: the transaction may already be gone if BEGIN IMMEDIATE never landed */ }
      writer.close();
    }
    closeSqliteWriteLocksForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- ...and the writer side owns that DDL: the core-owning worker's boot warm ----------------------
//
// The program tables are core-domain, and the store's own ensure runs schema DDL through `db.exec`,
// which takes the cooperative cross-process core write lock. Running it lazily is what made a program
// READ able to contend into a bare 500 on the serving thread (timeout 0), so the ensure now runs ONCE
// at boot, in the worker that OWNS the core tables, on the SAME handle the store later resolves
// (`S.db.dbFor('programs')` === `createProgramStore`'s `getCoreDb`) — and a failure is REPORTED through
// the worker's error sink, never fatal (the store's own lazy ensure on the write path stays the
// backstop). A telemetry worker must never open the core sibling just to warm it: that second writer is
// the very contention this avoids.

test('the boot warm runs only in the worker that owns core — a telemetry worker never opens the sibling', () => {
  const asked = [];
  const db = { dbFor: (domain) => { asked.push(domain); return { prepare() {} }; } };
  const noop = () => {};

  // A per-DOMAIN worker owns only its own sibling file, so it owns core iff its own dbPath IS core.db.
  assert.equal(_workerOwnsCoreTables({ baseDbPath: '/d/ctm.db', dbPath: '/d/core.db' }), true);
  assert.equal(_workerOwnsCoreTables({ baseDbPath: '/d/ctm.db', dbPath: '/d/telemetry.db' }), false);
  // The BASE worker owns core while the split has not moved it out, and stops once it has.
  assert.equal(_workerOwnsCoreTables({}, () => false), true);
  assert.equal(_workerOwnsCoreTables({}, () => true), false);

  assert.equal(_ensureProgramStoreSchemaAtBoot({ workerData: { baseDbPath: '/d/ctm.db', dbPath: '/d/core.db' }, db, ensure: noop, report: noop }), true);
  assert.deepEqual(asked, ['programs'], 'the core-owning worker warms the program store on its own core handle');
  asked.length = 0;
  assert.equal(_ensureProgramStoreSchemaAtBoot({ workerData: { baseDbPath: '/d/ctm.db', dbPath: '/d/telemetry.db' }, db, ensure: noop, report: noop }), false);
  assert.deepEqual(asked, [], 'a telemetry worker must not open the core sibling just to warm it');
});

test('the boot warm ensures on the store\'s OWN handle, and a failure is reported, never fatal', () => {
  const calls = [];
  const handle = { prepare() {} };
  const db = { dbFor: (domain) => { calls.push(`dbFor:${domain}`); return handle; } };
  const reports = [];
  const report = (label, error) => reports.push([label, error]);

  assert.equal(_ensureProgramStoreSchemaAtBoot({ workerData: {}, db, isDomainFlipped: () => false, ensure: (h) => calls.push(['ensure', h === handle]), report }), true);
  assert.deepEqual(calls, ['dbFor:programs', ['ensure', true]], 'ensured on the handle the program store itself resolves');
  assert.deepEqual(reports, [], 'nothing to report on the happy path');

  const boom = Object.assign(new Error('database is locked'), { code: 'SQLITE_WRITE_LOCK_BUSY' });
  assert.equal(_ensureProgramStoreSchemaAtBoot({ workerData: {}, db, isDomainFlipped: () => false, ensure: () => { throw boom; }, report }), false);
  assert.equal(reports.length, 1, 'a failed warm is REPORTED, not swallowed and not fatal');
  assert.equal(reports[0][0], 'boot:program-store-ensure');
  assert.equal(reports[0][1], boom);

  const unreadable = { dbFor: () => { throw boom; } };
  assert.equal(_ensureProgramStoreSchemaAtBoot({ workerData: {}, db: unreadable, isDomainFlipped: () => false, ensure: () => {}, report }), false);
  assert.equal(reports.length, 2, 'even resolving the core handle is inside the reported path');
});

test('the boot warm is the store\'s own ensure on the store\'s handle: the next program write pays no DDL', () => {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  let ddl = 0;
  const counting = new Proxy(db, {
    get(target, prop) {
      if (prop === 'exec') return (sql, ...rest) => { ddl += 1; return target.exec(sql, ...rest); };
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  assert.equal(_ensureProgramStoreSchemaAtBoot({ workerData: {}, db: { dbFor: () => counting }, isDomainFlipped: () => false, report: () => {} }), true);
  const afterWarm = ddl;
  assert.ok(afterWarm > 0, 'the boot warm ran the program DDL on this handle');
  // The store resolves the SAME handle object, so its process-wide ensure memory (a WeakSet keyed by the
  // handle, lib/storage/program-store.js#_ensured) makes its own first write free — the write still lands.
  createProgramStore({ getCoreDb: () => counting }).mutate('programCreate', {
    slug: 'warm', title: 'Warm', emCtmSessionId: EM, createdAt: new Date(T0).toISOString(),
  });
  assert.equal(ddl, afterWarm, 'no second DDL: the store\'s ensure is memoized on the handle the boot warm used');
  assert.equal(counting.prepare('SELECT COUNT(*) AS n FROM programs').get().n, 1);
});

// --- remote-lane placement: the board's own `remote` block -------------------
// The row carries the machine chip's truth ONLY for a lane LAUNCHED on another machine (from
// `placement_json.remote`): a local lane's row, and an ADOPTED one's, keeps today's keys byte for byte.
test('only a LAUNCHED remote lane row carries remote{origin,state,machine_name,last_contact_at}', () => {
  const w = world();
  const make = (slug, placementJson) => w.store.mutate('programLaneCreate', {
    programId: w.programId, slug, title: `prog-watch/${slug}`, laneClass: 'implementation', whySession: 'multi_wp',
    machineId: 'ctm-box-5678', placementJson, createdAt: new Date(T0).toISOString(),
  });
  const remote = { origin: 'launched', state: 'unknown', machine_name: 'other-box', last_contact_at: '2026-12-07T00:00:00.000Z' };
  const launched = make('lane-remote', { remote });
  const [local, adopted] = [make('lane-local', null), make('lane-adopted', { remote: { ...remote, origin: 'joined' } })];
  const rowOf = (ticketId) => buildBoard(w.db, w.programId, {}).lanes.find((row) => row.ticket_id === ticketId);
  assert.deepEqual(rowOf(launched.ticket_id).remote, remote);
  assert.equal(rowOf(launched.ticket_id).machine, 'ctm-box-5678', 'the machine id stays where it always was');
  assert.equal('remote' in rowOf(local.ticket_id), false, "a local lane row is byte-for-byte today's");
  assert.equal('remote' in rowOf(adopted.ticket_id), false, 'an ADOPTED lane is not a launch');
});
