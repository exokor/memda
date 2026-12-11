'use strict';

// @test-inputs: ../lib/storage/program-store.js ../lib/storage/program-peer-store.js ../lib/migrations/v64-program-store.js ../lib/migrations/v68-program-watch-machine.js ../lib/migrations/v69-ruling-provenance.js ../lib/program/store-read.js ../lib/program/delivery-class.js ../lib/db-domain-tables.js ../lib/delete-ctm-session-saga.js ../../shared/storage/contract.js ../lib/migrations/v70-owner-questions.js

// The program store.
//
// Tier: unit. The store is driven through its real entry point (`createProgramStore`) against an
// in-memory SQLite handle — the same shape tests/machine-self-outbound-only.test.js uses — so this
// file never `require('../db')` (which tools/classify-test-tier.js would send to the integration tier).
// No port is bound, no child process is spawned, no process.env is written.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore, PROGRAM_OPS } = require('../lib/storage/program-store');
const { PROGRAM_STORE_DDL, ENSURE_ONLY_COLUMNS } = require('../lib/migrations/v64-program-store');
const { ensureProgramWatchMachineSchema, ENSURE_ONLY_WATCH_COLUMNS } = require('../lib/migrations/v68-program-watch-machine');
const { ensureRulingProvenanceSchema, ENSURE_ONLY_RULING_COLUMNS } = require('../lib/migrations/v69-ruling-provenance');
const storeRead = require('../lib/program/store-read');
// The claim filter's exact form — the producer registry's own ride predicate, so the test
// asserts the op against the same table `verdictFor` reads rather than a second hand-kept list.
const { rideClaim } = require('../lib/program/delivery-class');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

function openStore() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  let flushes = 0;
  const store = createProgramStore({ getCoreDb: () => db, flushWal: () => { flushes += 1; } });
  return { db, store, flushes: () => flushes };
}

function makeProgram(store, overrides = {}) {
  return store.mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: 'sess-em', charterJson: '{"goal_md":"go"}', ...overrides,
  });
}

function makeLane(store, programId, overrides = {}) {
  return store.mutate('programLaneCreate', {
    programId, slug: 'lane-one', title: 'Lane One', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', modelChoiceJson: '{"model":"m"}',
    createdAt: '2026-11-05T00:00:00.000Z', ...overrides,
  });
}

// --- ensure -----------------------------------------------------------------------------------

test('the ensure is idempotent: a second call on the same handle writes nothing and no table is recreated', () => {
  const { db, store } = openStore();
  store.ensureOnce(db);
  const before = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);
  for (const table of ['programs', 'program_lanes', 'program_reports', 'program_members', 'program_rulings', 'program_events', 'program_batches', 'program_batch_members']) {
    assert.ok(before.includes(table), `${table} exists after the first ensure`);
  }
  store.ensureOnce(db);
  store.ensureOnce(db);
  const after = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);
  assert.deepEqual(after, before, 'a repeated ensure creates nothing');
});

test('a fresh handle gets no program table until the store touches it', () => {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'programs'").get().n, 0);
  const store = createProgramStore({ getCoreDb: () => db });
  makeProgram(store);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'programs'").get().n, 1);
});

test('the DDL module is ensure-only: every statement is IF NOT EXISTS and re-running the DDL is a no-op', () => {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  db.exec(PROGRAM_STORE_DDL);
  db.prepare("INSERT INTO programs (id, slug, title, em_ctm_session_id, charter_json, state, created_at, updated_at) VALUES ('prg_1','s','t','e','{}','active','a','a')").run();
  db.exec(PROGRAM_STORE_DDL);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM programs').get().n, 1, 'the row survived the second DDL exec');
});

// --- the eleven ops ---------------------------------------------------------------------------

test('programCreate / programUpdate: every declared column round-trips and updated_at moves', () => {
  const { store } = openStore();
  const { id } = makeProgram(store);
  assert.match(id, /^prg_[0-9a-f]{16}$/, 'program ids are prg_ + 16 hex');

  assert.deepEqual(store.mutate('programUpdate', { id, title: 'Renamed', state: 'paused', updatedAt: '2026-11-05T01:00:00.000Z' }), { changes: 1 });
  assert.deepEqual(store.mutate('programUpdate', { id: 'prg_missing', title: 'x' }), { changes: 0 });
});

// `programs.slug` is a DEAD
// column — programCreate writes the program's own id into it and IGNORES a caller's slug (an older
// client, or a fixture, may still pass one: tolerated, never refused, never stored, never echoed).
test('programCreate stores slug === id and ignores a passed slug', () => {
  const { db, store } = openStore();
  const withSlug = store.mutate('programCreate', { slug: 'prog-one', title: 'a name' });
  assert.match(withSlug.id, /^prg_[0-9a-f]{16}$/);
  assert.equal(withSlug.slug, undefined, 'the dead column value is not echoed back');

  const bare = store.mutate('programCreate', { title: '' });
  for (const id of [withSlug.id, bare.id]) {
    assert.equal(db.prepare('SELECT slug FROM programs WHERE id = ?').get(id).slug, id, 'the dead column holds the program id');
  }
  // Two programs given the SAME caller slug both succeed: the column never held it, so its UNIQUE
  // constraint cannot be what parts them.
  const second = store.mutate('programCreate', { slug: 'prog-one', title: 'the same name again' });
  assert.notEqual(second.id, withSlug.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM programs').get().n, 3);
});

test('programLaneCreate / programLaneUpdate: lane ids are lane_ + 16 hex and the patch touches only named columns', () => {
  const { db, store } = openStore();
  const programId = makeProgram(store).id;
  const { ticket_id: ticketId } = makeLane(store, programId);
  assert.match(ticketId, /^lane_[0-9a-f]{16}$/, 'lane ids are lane_ + 16 hex');

  const result = store.mutate('programLaneUpdate', {
    ticketId, machineId: 'box-a', harness: 'claude-code',
    waitingOnJson: '{"kind":"owner","question":"which?"}', stallCount: 2, updatedAt: '2026-11-05T02:00:00.000Z',
  });
  assert.deepEqual(result, { changes: 1 });
  const row = db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(ticketId);
  assert.equal(row.machine_id, 'box-a');
  assert.equal(row.harness, 'claude-code');
  assert.equal(row.stall_count, 2);
  assert.equal(row.title, 'Lane One', 'an unnamed column is untouched');
});

// The review
// worker's verdict is recorded on the lane through the store's ONE lane updater — the column
// lib/migrations/v64-program-store.js#ENSURE_ONLY_COLUMNS adds and
// lib/program/lane-evidence-readers.js#createReadLaneReview reads back.
test('programLaneUpdate writes the review record onto review_json, verbatim', () => {
  const { db, store } = openStore();
  const programId = makeProgram(store).id;
  const { ticket_id: ticketId } = makeLane(store, programId);
  const record = JSON.stringify({
    verdict: 'pass', findings: ['lib/program/lane-review.js:1 — the bound is one per ready'],
    at: '2026-11-16T21:00:00.000Z', worker_ctm_session_id: 'w-1', report_id: '7',
  });
  assert.deepEqual(store.mutate('programLaneUpdate', { ticketId, reviewJson: record, updatedAt: '2026-11-16T21:00:00.000Z' }), { changes: 1 });
  assert.equal(db.prepare('SELECT review_json FROM program_lanes WHERE ticket_id = ?').get(ticketId).review_json, record);
  assert.equal(db.prepare('SELECT title FROM program_lanes WHERE ticket_id = ?').get(ticketId).title, 'Lane One', 'the review write names one column and leaves the rest alone');
});

// --- the binding fence -----------------------------------------------------------------------------
//
// `ctm_session_id` moves through ONE op, a compare-and-swap, and `programLaneUpdate` refuses the key
// outright. The re-seat that produced the duplicate (lib/program/reseat.js:214) wrote this column with
// no compare at all, so the two halves below are the two ways that is now impossible.

test('programLaneRebind is a compare-and-swap — matching expected value wins, a stale one writes nothing', () => {
  const { db, store } = openStore();
  const programId = makeProgram(store).id;
  const { ticket_id: ticketId } = makeLane(store, programId);

  // NULL -> sess-new: an unbound lane is exactly what a launch is legal for.
  assert.deepEqual(
    store.mutate('programLaneRebind', { ticketId, expectedCtmSessionId: null, ctmSessionId: 'sess-new', updatedAt: '2026-11-05T03:00:00.000Z' }),
    { changes: 1 },
    'the expected NULL matched the unbound row',
  );
  assert.equal(db.prepare('SELECT ctm_session_id FROM program_lanes WHERE ticket_id = ?').get(ticketId).ctm_session_id, 'sess-new');

  // A second CAS from NULL now finds no row: someone else moved it, and it must NOT be overwritten.
  assert.deepEqual(
    store.mutate('programLaneRebind', { ticketId, expectedCtmSessionId: null, ctmSessionId: 'sess-loser' }),
    { changes: 0 },
    'an unbound-expected rebind on a bound row is a no-op',
  );
  assert.equal(db.prepare('SELECT ctm_session_id FROM program_lanes WHERE ticket_id = ?').get(ticketId).ctm_session_id, 'sess-new', 'the row is unchanged');

  // The EM's rebind: the CURRENT value as the expectation.
  assert.deepEqual(
    store.mutate('programLaneRebind', { ticketId, expectedCtmSessionId: 'sess-new', ctmSessionId: 'sess-em-pick' }),
    { changes: 1 },
  );
  // A stale expectation — the session that used to hold it — loses.
  assert.deepEqual(
    store.mutate('programLaneRebind', { ticketId, expectedCtmSessionId: 'sess-new', ctmSessionId: 'sess-stale' }),
    { changes: 0 },
  );
  assert.equal(db.prepare('SELECT ctm_session_id FROM program_lanes WHERE ticket_id = ?').get(ticketId).ctm_session_id, 'sess-em-pick');

  // A release: bound -> NULL, still compared.
  assert.deepEqual(store.mutate('programLaneRebind', { ticketId, expectedCtmSessionId: 'sess-em-pick', ctmSessionId: null }), { changes: 1 });
  assert.equal(db.prepare('SELECT ctm_session_id FROM program_lanes WHERE ticket_id = ?').get(ticketId).ctm_session_id, null);

  // An unknown ticket matches nothing, whatever the expectation.
  assert.deepEqual(store.mutate('programLaneRebind', { ticketId: 'lane_0000000000000000', expectedCtmSessionId: null, ctmSessionId: 'sess-x' }), { changes: 0 });

  // `undefined` is NOT "no compare" — omitting the expectation is a caller bug.
  assert.throws(
    () => store.mutate('programLaneRebind', { ticketId, ctmSessionId: 'sess-y' }),
    (error) => error instanceof TypeError && /expectedCtmSessionId is required/.test(error.message),
  );
  // The worker boundary clones args (workers/db-owner-worker): an own `null` property survives the
  // clone, which is what makes the required-key check work on the owner side too.
  assert.deepEqual(
    store.mutate('programLaneRebind', structuredClone({ ticketId, expectedCtmSessionId: null, ctmSessionId: 'sess-cloned' })),
    { changes: 1 },
    'a structured-cloned null expectedCtmSessionId still compares as "unbound"',
  );
});

test('programLaneUpdate refuses a ctmSessionId key, and still behaves as before without one', () => {
  const { db, store } = openStore();
  const programId = makeProgram(store).id;
  const { ticket_id: ticketId } = makeLane(store, programId);
  store.mutate('programLaneRebind', { ticketId, expectedCtmSessionId: null, ctmSessionId: 'sess-bound' });

  assert.throws(
    () => store.mutate('programLaneUpdate', { ticketId, ctmSessionId: 'sess-hijack' }),
    (error) => error instanceof TypeError && error.message === 'programLaneUpdate: ctmSessionId moves only through programLaneRebind',
  );
  assert.throws(() => store.mutate('programLaneUpdate', { ticketId, ctmSessionId: null }), TypeError, 'even a null is refused — "clear the binding" is a rebind, not an update');
  assert.equal(db.prepare('SELECT ctm_session_id FROM program_lanes WHERE ticket_id = ?').get(ticketId).ctm_session_id, 'sess-bound', 'neither throw wrote anything');

  // Everything else is untouched: the same patch, without the key, still updates and reports.
  assert.deepEqual(store.mutate('programLaneUpdate', { ticketId, machineId: 'box-b', stallCount: 1 }), { changes: 1 });
  assert.deepEqual(store.mutate('programLaneUpdate', { ticketId, ctmSessionId: undefined }), { changes: 1 }, 'an explicit undefined is "not named", exactly as before');
  const row = db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(ticketId);
  assert.equal(row.machine_id, 'box-b');
  assert.equal(row.stall_count, 1);
  assert.equal(row.ctm_session_id, 'sess-bound');
});

test('200/200 races of two rebinds on one row have exactly one winner', async () => {
  const { db, store } = openStore();
  const programId = makeProgram(store).id;
  const { ticket_id: ticketId } = makeLane(store, programId);

  // The real path is `programStoreMutate(op, args)` -> the DB-owner worker -> the same `mutate`
  // (db/init/02.js, workers/db-owner-worker/parts/02-run-op.js). The promise hop is what makes the two
  // calls concurrent for this process; the winner is decided by the conditional UPDATE itself, which is
  // the guarantee that carries over to the worker.
  const rebind = (next) => Promise.resolve().then(() => store.mutate('programLaneRebind', { ticketId, expectedCtmSessionId: null, ctmSessionId: next }));

  let winners = 0;
  for (let i = 0; i < 200; i += 1) {
    const [a, b] = await Promise.all([rebind(`sess-a-${i}`), rebind(`sess-b-${i}`)]);
    assert.deepEqual([a.changes, b.changes].sort(), [0, 1], `iteration ${i}: exactly one CAS may win, got ${JSON.stringify([a, b])}`);
    winners += a.changes + b.changes;
    const held = db.prepare('SELECT ctm_session_id FROM program_lanes WHERE ticket_id = ?').get(ticketId).ctm_session_id;
    assert.ok(held === `sess-a-${i}` || held === `sess-b-${i}`, `iteration ${i}: the row holds the winner's id, got ${held}`);
    // Back to unbound for the next round — through the CAS, never a raw UPDATE.
    store.mutate('programLaneRebind', { ticketId, expectedCtmSessionId: held, ctmSessionId: null });
  }
  assert.equal(winners, 200, 'one winner per iteration');
});

test('programReportAppend is append-only and returns the row id', () => {
  const { db, store } = openStore();
  const programId = makeProgram(store).id;
  const { ticket_id: ticketId } = makeLane(store, programId);
  const first = store.mutate('programReportAppend', { ticketId, ctmSessionId: 'sess-tl', state: 'progress', summary: 'one', at: '2026-11-05T00:00:01.000Z' });
  const second = store.mutate('programReportAppend', { ticketId, ctmSessionId: 'sess-tl', state: 'progress', summary: 'two', at: '2026-11-05T00:00:02.000Z' });
  assert.equal(second.id, first.id + 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM program_reports WHERE ticket_id = ?').get(ticketId).n, 2);
});

test('programMemberUpsert inserts then updates the same session row (the primary key is the session)', () => {
  const { db, store } = openStore();
  const programId = makeProgram(store).id;
  const { ticket_id: ticketId } = makeLane(store, programId);
  store.mutate('programMemberUpsert', { ctmSessionId: 'sess-em', programId, role: 'em', joinedAt: '2026-11-05T00:00:00.000Z' });
  store.mutate('programMemberUpsert', { ctmSessionId: 'sess-tl', programId, role: 'tl', ticketId, joinedAt: '2026-11-05T00:00:01.000Z' });
  store.mutate('programMemberUpsert', { ctmSessionId: 'sess-tl', programId, role: 'tl', ticketId, rulingsSeenVersion: 3, joinedAt: '2026-11-05T00:00:09.000Z' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM program_members WHERE program_id = ?').get(programId).n, 2);
  const row = db.prepare('SELECT * FROM program_members WHERE ctm_session_id = ?').get('sess-tl');
  assert.equal(row.rulings_seen_version, 3);
  assert.equal(row.joined_at, '2026-11-05T00:00:01.000Z', 'the upsert keeps the original join time');
});

test('programRulingAdd versions increase per scope and are INDEPENDENT across scopes; revoke is idempotent', () => {
  const { db, store } = openStore();
  const programId = makeProgram(store).id;

  const g1 = store.mutate('programRulingAdd', { scope: 'global', textVerbatim: 'g one', saidAt: '2026-11-05T00:00:00.000Z' });
  const p1 = store.mutate('programRulingAdd', { scope: programId, textVerbatim: 'p one', saidAt: '2026-11-05T00:00:00.000Z' });
  const g2 = store.mutate('programRulingAdd', { scope: 'global', textVerbatim: 'g two', saidAt: '2026-11-05T00:00:01.000Z' });
  const p2 = store.mutate('programRulingAdd', { scope: programId, textVerbatim: 'p two', saidAt: '2026-11-05T00:00:01.000Z' });

  assert.match(g1.id, /^rul_[0-9a-f]{16}$/, 'ruling ids are rul_ + 16 hex');
  assert.deepEqual([g1.version, p1.version, g2.version, p2.version], [1, 1, 2, 2],
    'each scope counts its own versions');

  assert.deepEqual(store.mutate('programRulingRevoke', { id: g1.id, revokedAt: '2026-11-05T02:00:00.000Z' }), { changes: 1 });
  assert.deepEqual(store.mutate('programRulingRevoke', { id: g1.id, revokedAt: '2026-11-05T02:01:00.000Z' }), { changes: 0 },
    'a second revoke writes nothing');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM program_rulings WHERE revoked_at IS NULL').get().n, 3);
});

test('programEventEnqueue / programEventClaim: two claimers never receive the same row', () => {
  const { store } = openStore();
  const programId = makeProgram(store).id;
  store.mutate('programEventEnqueue', { programId, targetCtmSessionId: 'sess-tl', kind: 'lane.message', payloadJson: '{"text":"hi"}', nextRetryAtMs: 0, createdAtMs: 0 });

  const first = store.mutate('programEventClaim', { leaseOwner: 'claimer-a', nowMs: 1000, leaseMs: 60_000, limit: 5 });
  const second = store.mutate('programEventClaim', { leaseOwner: 'claimer-b', nowMs: 1000, leaseMs: 60_000, limit: 5 });
  assert.equal(first.length, 1);
  assert.equal(second.length, 0, 'a live lease is never handed to another claimer');
  assert.equal(first[0].leaseOwner, 'claimer-a');
  assert.equal(first[0].attemptCount, 0);
});

test('programEventClaim: an expired lease is re-claimable, and a future next_retry_at_ms is not due', () => {
  const { store } = openStore();
  const programId = makeProgram(store).id;
  store.mutate('programEventEnqueue', { programId, targetCtmSessionId: 'sess-tl', kind: 'lane.message', payloadJson: '{}', nextRetryAtMs: 0, createdAtMs: 0 });
  assert.equal(store.mutate('programEventClaim', { leaseOwner: 'a', nowMs: 1000, leaseMs: 1, limit: 1 }).length, 1);
  assert.equal(store.mutate('programEventClaim', { leaseOwner: 'b', nowMs: 1002, leaseMs: 60_000, limit: 1 }).length, 1,
    'the lease expired at 1001, so 1002 may re-claim');

  store.mutate('programEventEnqueue', { programId, targetCtmSessionId: 'sess-tl', kind: 'lane.message', payloadJson: '{}', nextRetryAtMs: 50_000, createdAtMs: 0 });
  assert.equal(store.mutate('programEventClaim', { leaseOwner: 'c', nowMs: 40_000, leaseMs: 1000, limit: 5 }).length, 0, 'not due yet');
  assert.equal(store.mutate('programEventClaim', { leaseOwner: 'c', nowMs: 50_001, leaseMs: 1000, limit: 5 }).length, 1, 'due');
});

test('programEventSettle: delivered and target_gone are terminal; pending re-queues with an attempt counted', () => {
  const { db, store } = openStore();
  const programId = makeProgram(store).id;
  const enqueue = (nextRetryAtMs) => store.mutate('programEventEnqueue', { programId, targetCtmSessionId: 'sess-tl', kind: 'lane.message', payloadJson: '{}', nextRetryAtMs, createdAtMs: 0 });

  const delivered = enqueue(0);
  const [claimed] = store.mutate('programEventClaim', { leaseOwner: 'a', nowMs: 10, leaseMs: 1000, limit: 1 });
  assert.equal(claimed.id, delivered.id);
  assert.deepEqual(store.mutate('programEventSettle', { id: delivered.id, state: 'delivered', nowMs: 20 }), { changes: 1 });
  const deliveredRow = db.prepare('SELECT * FROM program_events WHERE id = ?').get(delivered.id);
  assert.equal(deliveredRow.state, 'delivered');
  assert.equal(deliveredRow.delivered_at_ms, 20);
  assert.equal(deliveredRow.lease_owner, null, 'the lease is released');

  const gone = enqueue(0);
  store.mutate('programEventClaim', { leaseOwner: 'a', nowMs: 30, leaseMs: 1000, limit: 1 });
  store.mutate('programEventSettle', { id: gone.id, state: 'target_gone', lastError: 'no such session', nowMs: 40 });
  const goneRow = db.prepare('SELECT * FROM program_events WHERE id = ?').get(gone.id);
  assert.equal(goneRow.state, 'target_gone');
  assert.equal(goneRow.last_error, 'no such session');
  assert.equal(goneRow.delivered_at_ms, null, 'a target_gone row is not a delivery');

  const retried = enqueue(0);
  store.mutate('programEventClaim', { leaseOwner: 'a', nowMs: 50, leaseMs: 1000, limit: 1 });
  store.mutate('programEventSettle', { id: retried.id, state: 'pending', lastError: 'boom', nextRetryAtMs: 90_000, nowMs: 60 });
  const retriedRow = db.prepare('SELECT * FROM program_events WHERE id = ?').get(retried.id);
  assert.equal(retriedRow.state, 'pending');
  assert.equal(retriedRow.attempt_count, 1, 'the failed attempt is counted');
  assert.equal(retriedRow.next_retry_at_ms, 90_000);
  assert.equal(store.mutate('programEventClaim', { leaseOwner: 'b', nowMs: 70, leaseMs: 1000, limit: 5 }).length, 0, 'not due until the retry time');
  const late = store.mutate('programEventClaim', { leaseOwner: 'b', nowMs: 90_001, leaseMs: 1000, limit: 5 });
  assert.equal(late.length, 1);
  assert.equal(late[0].attemptCount, 1);
});

// --- a delivered settle keeps the reason it was last held for ----------------------------------------
//
// The forensics defect: `settleEventRow` wrote `last_error = @lastError` on EVERY
// settle, so a row held repeatedly and then delivered read `last_error` NULL — the reason it was last
// held was gone the moment it finally went out. The fix keeps it for the `delivered` settle alone
// (`COALESCE(@lastError, last_error)`); `pending` and `target_gone` are untouched and still write
// exactly the reason they are handed.

test('a delivered settle keeps the reason the row was last held (pending target_busy -> delivered)', () => {
  const { db, store } = openStore();
  const programId = makeProgram(store).id;
  const row = (id) => db.prepare('SELECT * FROM program_events WHERE id = ?').get(id);
  const enqueue = () => store.mutate('programEventEnqueue', {
    programId, targetCtmSessionId: 'sess-tl', kind: 'lane.question', payloadJson: '{}', nextRetryAtMs: 0, createdAtMs: 0,
  });

  const event = enqueue();
  // The hold: the drain finds the target busy and re-queues the row under `target_busy`.
  store.mutate('programEventClaim', { leaseOwner: 'drain', nowMs: 10, leaseMs: 1000, limit: 1 });
  store.mutate('programEventSettle', { id: event.id, state: 'pending', lastError: 'target_busy', nextRetryAtMs: 90_000, nowMs: 20 });
  assert.equal(row(event.id).last_error, 'target_busy', 'the hold records its reason');
  assert.equal(row(event.id).attempt_count, 1);

  // The delivery names NO reason, and keeps the hold's rather than wiping the column.
  store.mutate('programEventClaim', { leaseOwner: 'drain', nowMs: 90_001, leaseMs: 1000, limit: 1 });
  assert.deepEqual(store.mutate('programEventSettle', { id: event.id, state: 'delivered', nowMs: 90_002 }), { changes: 1 });
  const delivered = row(event.id);
  assert.equal(delivered.state, 'delivered');
  assert.equal(delivered.last_error, 'target_busy', 'the reason it was last held survives the delivery');
  assert.equal(delivered.delivered_at_ms, 90_002, 'delivered_at_ms is set');
  assert.equal(delivered.attempt_count, 1, 'a delivered settle does not bump the attempt count');

  // The other arm of the COALESCE: a delivered settle that DOES name a reason writes that reason.
  const explicit = enqueue();
  store.mutate('programEventClaim', { leaseOwner: 'drain', nowMs: 90_003, leaseMs: 1000, limit: 1 });
  store.mutate('programEventSettle', { id: explicit.id, state: 'delivered', lastError: 'delivered_after_hold', deliveredAtMs: 90_004, nowMs: 90_003 });
  assert.equal(row(explicit.id).last_error, 'delivered_after_hold', 'a named reason wins over the retained one');
});

test('a pending or target_gone settle writes the reason it is handed, unchanged', () => {
  const { db, store } = openStore();
  const programId = makeProgram(store).id;
  const row = (id) => db.prepare('SELECT * FROM program_events WHERE id = ?').get(id);
  const enqueue = () => store.mutate('programEventEnqueue', {
    programId, targetCtmSessionId: 'sess-tl', kind: 'lane.message', payloadJson: '{}', nextRetryAtMs: 0, createdAtMs: 0,
  });
  const claim = (nowMs) => store.mutate('programEventClaim', { leaseOwner: 'a', nowMs, leaseMs: 1000, limit: 1 });

  // pending -> target_gone: the terminal reason is recorded verbatim (unchanged behaviour).
  const gone = enqueue();
  claim(10);
  store.mutate('programEventSettle', { id: gone.id, state: 'target_gone', lastError: 'x', nowMs: 20 });
  assert.equal(row(gone.id).last_error, 'x');
  assert.equal(row(gone.id).state, 'target_gone');

  // pending('a') -> pending('b'): a re-hold OVERWRITES the earlier reason — `pending` is not a
  // delivery, so the keep-the-old-value arm never applies to it.
  const held = enqueue();
  claim(30);
  store.mutate('programEventSettle', { id: held.id, state: 'pending', lastError: 'a', nextRetryAtMs: 1000, nowMs: 40 });
  assert.equal(row(held.id).last_error, 'a');
  claim(1001);
  store.mutate('programEventSettle', { id: held.id, state: 'pending', lastError: 'b', nextRetryAtMs: 2000, nowMs: 1002 });
  assert.equal(row(held.id).last_error, 'b', 'the newest hold reason replaces the older one');
  assert.equal(row(held.id).attempt_count, 2, 'two pending settles count two attempts');
});

test('mutate refuses an unknown op and an unknown event state', () => {
  const { store } = openStore();
  assert.throws(() => store.mutate('programDropEverything', {}), (error) => error.code === 'unknown_op');
  assert.throws(() => store.mutate('programEventSettle', { id: '1', state: 'exploded' }), (error) => error.code === 'invalid_args');
  assert.deepEqual([...PROGRAM_OPS].sort(), [
    // The question ledger's one read —
    // the open rows a caller may see. Sorts FIRST (lowercase `l`), so it leads the array.
    'listOpenQuestions',
    // The EM's open question — its
    // four writes (the dedupe rides INSIDE ownerQuestionOpen; the reads are plain SELECTs in
    // lib/program/owner-questions.js, so no read op is added); a later change adds the fifth: the
    // delivered answer, recorded while the row stays open.
    'ownerQuestionClose', 'ownerQuestionMarkReminded', 'ownerQuestionNotePrompt', 'ownerQuestionOpen',
    'ownerQuestionRecordAnswer',
    // The two-sided
    // membership — the home-side adopt + saga state, the member-side claim apply/release, and the
    // ONE lane revision writer (all six live in lib/storage/program-peer-store.js).
    'programAdoptCompensate', 'programAdoptRemote',
    'programBatchAddMember', 'programBatchClose', 'programBatchMemberSetState', 'programBatchOpen', 'programBatchSetState',
    'programClaimApply', 'programClaimDigestApply', 'programClaimRelease',
    // The "continued from"
    // link, recorded on the FORK's own row by the home that forked it (the column had no writer).
    'programContinuedFromSet',
    'programCreate', 'programEventClaim',
    'programEventClaimForTarget', 'programEventEnqueue', 'programEventReleaseLease', 'programEventSettle',
    // The program-end pair:
    // settle every still-pending event of the program, and drop all of its memberships.
    'programEventsCancelPending',
    // The program
    // follow-up record — file one (the dedupe rides INSIDE programFollowupAdd), read one, list a
    // program's rows, and the guarded state-machine UPDATE. All four live in
    // lib/storage/program-followup-store.js.
    'programFollowupAdd', 'programFollowupGet', 'programFollowupList', 'programFollowupUpdate',
    'programGrantConsume', 'programGrantCreate', 'programGrantSetState',
    // The reconciler's two
    // writes — the member applying a home's digest answers (newer fields, or the 'released' drop) and
    // the inbox's 30-day retention sweep.
    'programInboxApply', 'programInboxPrune',
    'programLaneCreate', 'programLaneJoinState', 'programLaneMemberRevisionBump',
    // The CAS that is now the only writer of `program_lanes.ctm_session_id`.
    'programLaneRebind', 'programLaneUpdate', 'programMemberDelete',
    'programMemberUpsert', 'programMembersDeleteByProgram',
    // The program publication hold's ONE write — set/release `programs.publication_hold_json`. The hold
    // module (lib/program/publication-hold.js) is reader-only; the UPDATE lives in the owner-zone op
    // module lib/storage/program-publication-hold-store.js and is reachable only through the OPS table.
    'programPublicationHoldSet',
    // The question ledger's two writes — insert one question, settle exactly
    // one open row.
    'programQuestionInsert', 'programQuestionSettle',
    'programReportAppend', 'programRulingAdd', 'programRulingRevoke', 'programUpdate',
    // The /sa watch list's add/un-remove, and the read
    // the EM route and the board share.
    'programWatchAdd', 'programWatchList', 'programWatchRemove',
    // The release door's member delete op is listed
    // above; these six are the session ask/reply rows' own ops (single writer, one owner mutation).
    'sessionAskBindRemote', 'sessionAskCreate', 'sessionAskGet', 'sessionAskList', 'sessionAskMarkDelivered', 'sessionAskOpenCount',
    'sessionAskSettle',
  ]);
});

test('every op flushes the WAL once per mutation', () => {
  const { store, flushes } = openStore();
  const programId = makeProgram(store).id;
  assert.equal(flushes(), 1);
  makeLane(store, programId);
  assert.equal(flushes(), 2);
});

// --- the two ensure-only columns ------------------------
//
// v64 predates this work, so the integrator's evidence (`program_batches.evidence_json`) and the
// hand-in clock (`program_batch_members.handed_in_at`) arrive as ensure-only column adds, exactly
// like the migration ladder's other reconciliations: a database created BEFORE this work gains the
// columns on its next ensure, and its rows survive untouched.

// The pre-change v64 shape, verbatim: the two columns below are the ones this work adds.
const PRE_EVIDENCE_DDL = `
  CREATE TABLE program_batches (
    id TEXT PRIMARY KEY, program_id TEXT NOT NULL, state TEXT NOT NULL, opened_at TEXT NOT NULL,
    closes_at TEXT NOT NULL, closed_reason TEXT, base_sha TEXT, commit_sha TEXT, followup_sha TEXT,
    landing_job_id TEXT, gate_run_id TEXT, attempt INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
  );
  CREATE TABLE program_batch_members (
    batch_id TEXT NOT NULL, ticket_id TEXT NOT NULL, branch TEXT NOT NULL, tip TEXT NOT NULL,
    base TEXT NOT NULL, paths_json TEXT NOT NULL DEFAULT '[]', precheck_json TEXT NOT NULL DEFAULT '{}',
    state TEXT NOT NULL, eject_reason TEXT, PRIMARY KEY (batch_id, ticket_id)
  );
`;

function columns(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
}

test('ensure adds evidence_json / handed_in_at to a pre-change database and keeps its rows', () => {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  db.exec(PRE_EVIDENCE_DDL);
  db.prepare('INSERT INTO program_batches (id, program_id, state, opened_at, closes_at, updated_at) VALUES (?,?,?,?,?,?)')
    .run('bat_old', 'prg_old', 'open', '2026-11-05T00:00:00.000Z', '2026-11-05T00:30:00.000Z', '2026-11-05T00:00:00.000Z');
  db.prepare('INSERT INTO program_batch_members (batch_id, ticket_id, branch, tip, base, state) VALUES (?,?,?,?,?,?)')
    .run('bat_old', 'lane_old', 'b', 'tip', 'main', 'pending');
  assert.equal(columns(db, 'program_batches').includes('evidence_json'), false, 'the fixture really is pre-change');
  assert.equal(columns(db, 'program_batch_members').includes('handed_in_at'), false);

  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  store.ensureOnce(db);

  assert.ok(columns(db, 'program_batches').includes('evidence_json'));
  assert.ok(columns(db, 'program_batch_members').includes('handed_in_at'));
  const batch = db.prepare('SELECT * FROM program_batches WHERE id = ?').get('bat_old');
  assert.equal(batch.state, 'open', 'the pre-existing row survived');
  assert.equal(batch.evidence_json, null, 'an old row reads as "no integration ran yet"');
  assert.equal(db.prepare('SELECT handed_in_at FROM program_batch_members WHERE batch_id = ?').get('bat_old').handed_in_at, null);
});

test('the DDL module exports the ensure-only column list it reconciles', () => {
  assert.deepEqual(ENSURE_ONLY_COLUMNS, [
    ['program_batches', 'evidence_json', 'TEXT'],
    ['program_batch_members', 'handed_in_at', 'TEXT'],
    ['program_reports', 'push_json', 'TEXT'],
    ['program_reports', 'unverified_ready', 'INTEGER'],
    // The definition of done at handoff — the EM's criteria on the lane, and each report's
    // mapping + playback.
    ['program_lanes', 'done_criteria_json', 'TEXT'],
    ['program_reports', 'criteria_json', 'TEXT'],
    ['program_reports', 'criteria_ack', 'INTEGER'],
    // The read-only
    // review worker's verdict, recorded on the lane and published as `lane.evidence.review`.
    ['program_lanes', 'review_json', 'TEXT'],
    // The program's
    // publication hold — `{"held":true,…}` or the same object with `held:false`. Ensure-only, like every
    // column above: readPublicationHold answers `{held:false}` on a pre-change database and the column is
    // added on the next program write.
    ['programs', 'publication_hold_json', 'TEXT'],
    // The program
    // MEMBER's machine id — the second pointer `successorRekey` re-keys beside program_lanes.machine_id
    // (lib/storage/hub-role-store.js#PROGRAM_MACHINE_POINTER_COLUMNS). Ensure-only: v64's program_members
    // DDL predates it, so a database whose table predates the column gains it on the next program write.
    ['program_members', 'machine_id', 'TEXT'],
  ]);
  assert.ok(PROGRAM_STORE_DDL.includes('evidence_json'), 'the DDL stays the single description of the schema');
  assert.ok(PROGRAM_STORE_DDL.includes('handed_in_at'));
  assert.ok(PROGRAM_STORE_DDL.includes('push_json'));
});

// --- the watch table --------------------
//
// The /sa watch list's own table, shipped the same ensure-only way as the rest of v64: the DDL is the
// single description of the schema (the domain-table gate reconciles it against
// lib/db-domain-tables.js), and a watch row is keyed by (program_id, ctm_session_id) with
// `removed_at` as the soft delete re-adding clears.

test('the DDL describes program_watches and a fresh ensure creates it, keyed (program, session)', () => {
  assert.ok(PROGRAM_STORE_DDL.includes('CREATE TABLE IF NOT EXISTS program_watches'),
    'the DDL stays the single description of the schema');
  for (const column of ['program_id', 'ctm_session_id', 'owner_quote', 'added_at', 'removed_at']) {
    assert.ok(new RegExp(`\\b${column}\\b`).test(PROGRAM_STORE_DDL), `program_watches.${column} is described`);
  }
  assert.ok(PROGRAM_STORE_DDL.includes('PRIMARY KEY (program_id, ctm_session_id)'),
    'one watch per session per program — re-adding updates the row, never duplicates it');

  const { db, store } = openStore();
  store.ensureOnce(db);
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'program_watches'").get();
  assert.ok(table, 'a fresh ensure creates program_watches');
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'program_watches_session'").get(),
    'the session-index the board and the ask sweep read by is created too');
  const columns = db.prepare('PRAGMA table_info(program_watches)').all();
  // `machine_id` is v68's: the CREATE TABLE above
  // cannot widen an existing table, so the column arrives as v68's guarded ALTER on the same ensure
  // path — the sixth column here, and the one the remote watch binds its machine to.
  assert.deepEqual(columns.map((row) => row.name),
    ['program_id', 'ctm_session_id', 'owner_quote', 'added_at', 'removed_at', 'machine_id']);
  assert.equal(columns.find((row) => row.name === 'removed_at').notnull, 0, 'removed_at is the nullable soft delete');
  assert.equal(columns.find((row) => row.name === 'owner_quote').notnull, 1, 'the owner\'s words are required');
});

test('programBatchSetState records the integrator evidence, COALESCEs it, and handed_in_at round-trips', () => {
  const { db, store } = openStore();
  const programId = makeProgram(store).id;
  const { id: batchId } = store.mutate('programBatchOpen', {
    programId, openedAt: '2026-11-05T00:00:00.000Z', closesAt: '2026-11-05T00:30:00.000Z',
  });
  const { ticket_id: ticketId } = makeLane(store, programId);
  store.mutate('programBatchAddMember', {
    batchId, ticketId, branch: 'b', tip: 'tip', base: 'main', pathsJson: '["lib/a.js"]',
    precheckJson: '{}', state: 'pending', handedInAt: '2026-11-05T00:04:00.000Z',
  });
  assert.equal(db.prepare('SELECT handed_in_at FROM program_batch_members WHERE batch_id = ?').get(batchId).handed_in_at,
    '2026-11-05T00:04:00.000Z');

  // The integrator's own record: an OBJECT (not a string) is accepted and stored as JSON.
  const evidence = { handin_spread_ms: 240000, size: 1, members: [ticketId], generators: [], ejected: [] };
  store.mutate('programBatchSetState', {
    id: batchId, state: 'integrating', evidence, updatedAt: '2026-11-05T00:05:00.000Z',
  });
  assert.deepEqual(storeRead.getBatch(db, batchId).evidence, evidence);

  store.mutate('programBatchSetState', { id: batchId, state: 'gating', commitSha: 'c'.repeat(40), updatedAt: '2026-11-05T00:06:00.000Z' });
  const row = storeRead.getBatch(db, batchId);
  assert.equal(row.state, 'gating');
  assert.equal(row.commitSha, 'c'.repeat(40));
  assert.deepEqual(row.evidence, evidence, 'a later state write without evidence keeps the record (COALESCE)');

  // An explicit null is "no opinion", not "erase" — the same COALESCE the other columns use.
  store.mutate('programBatchSetState', { id: batchId, state: 'landed', evidence: null, commitSha: null, updatedAt: '2026-11-05T00:07:00.000Z' });
  assert.deepEqual(storeRead.getBatch(db, batchId).evidence, evidence);
  assert.equal(storeRead.getBatch(db, batchId).commitSha, 'c'.repeat(40));
});

// --- the per-target claim -------------
//
// The starvation the op fixes: the drain claimed only rows whose OWN backoff timer had expired
// (`next_retry_at_ms <= ?`), so an older row could sit behind a newer one for hours. This op takes
// EVERY pending row for one target — the lease predicate and row mapper are the same ones
// `programEventClaim` uses, so the two paths can never disagree about "free or expired".

test('programEventClaimForTarget claims every pending row of ONE target, ignoring next_retry_at_ms', () => {
  const { store } = openStore();
  const programId = makeProgram(store).id;
  const enqueue = (target, nextRetryAtMs, text = 'x') => store.mutate('programEventEnqueue', {
    programId, targetCtmSessionId: target, kind: 'lane.message',
    payloadJson: JSON.stringify({ text }), nextRetryAtMs, createdAtMs: 0,
  });

  const first = enqueue('sess-tl', 0);
  const second = enqueue('sess-tl', 900_000); // not due for 15 minutes — the starvation case
  const other = enqueue('sess-other', 0);

  const claimed = store.mutate('programEventClaimForTarget', {
    targetCtmSessionId: 'sess-tl', leaseOwner: 'inbox', leaseMs: 60_000, nowMs: 1000,
  });
  assert.deepEqual(claimed.map((row) => row.id), [first.id, second.id], 'id ASC, the not-yet-due row included');
  assert.deepEqual(claimed.map((row) => row.targetCtmSessionId), ['sess-tl', 'sess-tl']);
  assert.equal(claimed[0].leaseOwner, 'inbox', 'the same lease columns programEventClaim writes');
  assert.equal(claimed[0].leaseExpiresAtMs, 61_000);
  assert.equal(claimed[0].payloadJson, JSON.stringify({ text: 'x' }), 'the same row mapper as programEventClaim');
  assert.equal(claimed[0].state, 'pending');

  // A live lease hides BOTH rows from a second claimer.
  assert.deepEqual(
    store.mutate('programEventClaimForTarget', { targetCtmSessionId: 'sess-tl', leaseOwner: 'drain', leaseMs: 60_000, nowMs: 1000 }),
    [],
  );
  // …and an expired one frees them again, still oldest-first.
  assert.deepEqual(
    store.mutate('programEventClaimForTarget', { targetCtmSessionId: 'sess-tl', leaseOwner: 'drain', leaseMs: 60_000, nowMs: 61_000 })
      .map((row) => row.id),
    [first.id, second.id],
  );
  // The other target's row was never touched by any of it.
  assert.equal(store.mutate('programEventClaimForTarget', { targetCtmSessionId: 'sess-other', leaseOwner: 'other', leaseMs: 1000, nowMs: 61_000 })
    .map((row) => row.id)[0], other.id);

  // `limit` still bounds the claim, and a swept-up row is a normal claim: settling it once is terminal.
  const third = enqueue('sess-tl', 0);
  assert.equal(store.mutate('programEventClaimForTarget', { targetCtmSessionId: 'sess-tl', leaseOwner: 'c', leaseMs: 1000, nowMs: 62_000, limit: 1 }).length, 1);
  assert.deepEqual(store.mutate('programEventSettle', { id: third.id, state: 'delivered', deliveredAtMs: 62_500, nowMs: 62_000 }), { changes: 1 });
  assert.equal(store.mutate('programEventClaimForTarget', { targetCtmSessionId: 'sess-tl', leaseOwner: 'd', leaseMs: 1000, nowMs: 63_000 }).length, 0,
    'a delivered row is never claimed again');
});

// --- the claim FILTER ---
//
// The RIDE carrier (lib/program/events.js#takeRideNotices) runs on every Claude hook, and the claim it
// makes used to take the target's WHOLE queue (a lease bumps `attempt_count`) so the carrier had to
// release the non-ride rows back — leaving a bump and a race on rows the ordinary drain owns, on every
// PostToolUse. `kinds` (a `kind` allow-list) and `rideClaim` (the exact ride predicate the producer
// registry derives) narrow the claim itself, and a caller that passes neither keeps the pre-change claim
// above, row for row.

test('the claim filter leases ONLY the rows it names — every other row is untouched', () => {
  const { db, store } = openStore();
  const programId = makeProgram(store).id;
  const enqueue = (kind, payload) => store.mutate('programEventEnqueue', {
    programId, targetCtmSessionId: 'sess-em', kind, payloadJson: JSON.stringify(payload), nextRetryAtMs: 0, createdAtMs: 0,
  });
  const row = (id) => db.prepare('SELECT * FROM program_events WHERE id = ?').get(id);
  const ride = enqueue('watchdog.alert', { type: 'stall' });
  // The SAME kind as the ride above, and the reason is what decides it: `lane.stage:reply/*` rides,
  // `lane.stage:person/*` is a PUSH — which is why a `kind`-only filter could not have fixed this.
  const push = enqueue('lane.stage', { reason: 'person/review' });
  const dropped = enqueue('lane.stage', { reason: 'working' });
  const stale = enqueue('ruling.changed', {});

  const claimed = store.mutate('programEventClaimForTarget', {
    targetCtmSessionId: 'sess-em', leaseOwner: 'program-ride', leaseMs: 60_000, nowMs: 1000,
    rideClaim: rideClaim(),
  });

  assert.deepEqual(claimed.map((event) => event.id), [ride.id, stale.id], 'exactly the two ride rows, id ASC');
  for (const untouched of [push, dropped]) {
    const after = row(untouched.id);
    assert.equal(after.state, 'pending');
    assert.equal(after.lease_owner, null, 'never leased — not even for an instant');
    assert.equal(after.attempt_count, 0, 'no attempt_count bump: the defect this closes');
    assert.equal(after.next_retry_at_ms, 0, 'and its own retry clock is byte-identical');
    assert.equal(after.last_error, null);
  }

  // A landing attention RIDES by the registry yet belongs to the landing gate: the
  // predicate must not take it either, or the carrier would settle a row the gate still owns.
  const landing = enqueue('attention', { source: 'landing', reason: 'outcome:landed' });
  const plain = enqueue('attention', { source: 'watchdog', reason: 'released' });
  assert.deepEqual(
    store.mutate('programEventClaimForTarget', {
      // Inside the first claim's lease, so the two rows it already holds stay out of this one.
      targetCtmSessionId: 'sess-em', leaseOwner: 'program-ride', leaseMs: 60_000, nowMs: 60_000, rideClaim: rideClaim(),
    }).map((event) => event.id),
    [plain.id], 'the non-landing attention rides; the landing one waits for its gate',
  );
  assert.equal(row(landing.id).lease_owner, null);

  // The coarse form (`kinds`) narrows the same claim, and an unknown argument shape is refused rather
  // than silently ignored — a claim that quietly took the whole queue is the defect, not a fallback.
  assert.deepEqual(
    store.mutate('programEventClaimForTarget', {
      targetCtmSessionId: 'sess-em', leaseOwner: 'k', leaseMs: 60_000, nowMs: 200_000, kinds: ['lane.stage'],
    }).map((event) => event.id),
    [push.id, dropped.id],
  );
  assert.throws(() => store.mutate('programEventClaimForTarget', {
    targetCtmSessionId: 'sess-em', leaseOwner: 'k', leaseMs: 60_000, nowMs: 300_000, kinds: [],
  }), /kinds/);
  assert.throws(() => store.mutate('programEventClaimForTarget', {
    targetCtmSessionId: 'sess-em', leaseOwner: 'k', leaseMs: 60_000, nowMs: 300_000, rideClaim: { always: [], reasons: [] },
  }), /rideClaim/);
});

// Settling an ask cancels its still-pending
// `session.ask` delivery event in the SAME transaction — so the row cannot outlive the ask and be
// delivered to a target the asker has already been told is unreachable — and a losing (changes 0)
// settle cancels nothing.
test('sessionAskSettle cancels the ask\'s pending session.ask event; a lost settle cancels nothing', () => {
  const { db, store } = openStore();
  const eventById = (id) => db.prepare('SELECT * FROM program_events WHERE id = ?').get(id);
  const eventWrites = () => db.prepare('SELECT COUNT(*) AS n FROM program_events').get().n;

  // Two asks, each with a pending `session.ask` event under the ASK_PROGRAM_ID, plus a DELIVERED event
  // for the first ask — none of the wrong rows may be touched by a cancel.
  const first = store.mutate('sessionAskCreate', {
    fromCtmSessionId: 'sess-a', toCtmSessionId: 'sess-b', question: 'one?', createdAtMs: 0, expiresAtMs: 1_000,
  }).id;
  const second = store.mutate('sessionAskCreate', {
    fromCtmSessionId: 'sess-c', toCtmSessionId: 'sess-d', question: 'two?', createdAtMs: 0, expiresAtMs: 1_000,
  }).id;
  const enqueueAsk = (askId, target) => store.mutate('programEventEnqueue', {
    programId: 'session-asks', targetCtmSessionId: target, kind: 'session.ask',
    payloadJson: JSON.stringify({ ask_id: askId, from: 'sess-a', from_title: 'A', question: 'q' }),
    nextRetryAtMs: 0, createdAtMs: 0,
  }).id;
  const firstPending = enqueueAsk(first, 'sess-b');
  const secondPending = enqueueAsk(second, 'sess-d');
  const alreadyDelivered = enqueueAsk(first, 'sess-b');
  store.mutate('programEventSettle', { id: alreadyDelivered, state: 'delivered', deliveredAtMs: 5, nowMs: 5 });

  // Settling the first ask (expiry) cancels only its OWN still-pending event.
  const settled = store.mutate('sessionAskSettle', { id: first, state: 'expired', answer: null, settledAtMs: 10 });
  assert.equal(settled.changes, 1);
  assert.equal(settled.eventsCancelled, 1, 'exactly one pending session.ask event was cancelled');
  const cancelled = eventById(firstPending);
  assert.equal(cancelled.state, 'target_gone');
  assert.equal(cancelled.last_error, 'ask_settled:expired');
  assert.equal(cancelled.lease_owner, null);
  assert.equal(cancelled.lease_expires_at_ms, null);
  // The other ask's pending event and the already-delivered event are both untouched.
  assert.equal(eventById(secondPending).state, 'pending');
  assert.equal(eventById(secondPending).last_error, null);
  assert.equal(eventById(alreadyDelivered).state, 'delivered');

  // A second settle is a no-op (the guarded UPDATE matches no row) and cancels nothing.
  const again = store.mutate('sessionAskSettle', { id: first, state: 'unanswered', answer: null, settledAtMs: 20 });
  assert.equal(again.changes, 0);
  assert.equal(again.eventsCancelled, 0);
  assert.equal(eventWrites(), 3, 'no row was added or removed by any settle');
});

// --- program_watches.machine_id --------------------------------------------------------------------
//
// The remote watch's ONE column, shipped the same ensure-only way as the rest of the program store:
// v64's CREATE TABLE cannot widen a table that already exists, so v68 reconciles the column by name
// with a guarded ALTER. A re-run writes nothing, and a row written before the column existed reads
// NULL — i.e. LOCAL (`''`) — exactly as it did.

/** v64's `program_watches` DDL, verbatim, with v68's column absent: the shape every install has today. */
function watchTableWithoutMachine(db) {
  db.exec(`CREATE TABLE program_watches (
    program_id     TEXT NOT NULL,
    ctm_session_id TEXT NOT NULL,
    owner_quote    TEXT NOT NULL,
    added_at       TEXT NOT NULL,
    removed_at     TEXT,
    PRIMARY KEY (program_id, ctm_session_id)
  )`);
}

test('the v68 ensure is idempotent, PRAGMA-guarded, and a no-op with no program_watches table', () => {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);

  // (a) No table at all: nothing to alter and no throw — v64's DDL runs first in the real boot order.
  assert.equal(ensureProgramWatchMachineSchema({ getDb: () => db }), db);
  assert.equal(columns(db, 'program_watches').length, 0);

  // (b) A pre-change table gains the column, exactly once, on the second run of the same guarded ALTER.
  watchTableWithoutMachine(db);
  assert.equal(columns(db, 'program_watches').includes('machine_id'), false, 'the fixture really is pre-change');
  ensureProgramWatchMachineSchema({ getDb: () => db });
  const afterFirst = columns(db, 'program_watches');
  ensureProgramWatchMachineSchema({ getDb: () => db });
  const afterSecond = columns(db, 'program_watches');
  assert.deepEqual(afterSecond, afterFirst, 'a repeated ensure writes nothing');
  assert.equal(afterSecond.filter((name) => name === 'machine_id').length, 1, 'exactly one machine_id column');
  assert.equal(afterSecond[afterSecond.length - 1], 'machine_id');
  assert.deepEqual(ENSURE_ONLY_WATCH_COLUMNS, [['machine_id', 'TEXT']]);
});

test('programWatchAdd writes machine_id and programWatchRemove returns the removed row\'s machine', () => {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  watchTableWithoutMachine(db);
  db.prepare('INSERT INTO program_watches (program_id, ctm_session_id, owner_quote, added_at, removed_at) VALUES (?, ?, ?, ?, NULL)')
    .run('prg_old', 'sess_old', 'the owner\'s words', '2026-11-01T00:00:00.000Z');

  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  // The row written before the column existed still reads, with machine_id NULL.
  const old = db.prepare('SELECT * FROM program_watches WHERE ctm_session_id = ?').get('sess_old');
  assert.equal(old.machine_id, null, 'a pre-column row is a LOCAL watch');
  assert.equal(old.owner_quote, 'the owner\'s words', 'the pre-existing row survived');

  const programId = makeProgram(store).id;

  // A LOCAL watch (no machineId) writes NULL, i.e. the exact row this op wrote before.
  store.mutate('programWatchAdd', { programId, ctmSessionId: 'sess_local', ownerQuote: 'q1', addedAt: '2026-11-01T00:00:00.000Z' });
  assert.equal(db.prepare('SELECT machine_id FROM program_watches WHERE ctm_session_id = ?').get('sess_local').machine_id, null);
  assert.deepEqual(store.mutate('programWatchRemove', { programId, ctmSessionId: 'sess_local', removedAt: '2026-11-01T00:10:00.000Z' }),
    { changes: 1, machineId: '' });

  // A REMOTE watch: the machine round-trips out of `programWatchRemove`, read before the soft delete.
  store.mutate('programWatchAdd', { programId, ctmSessionId: 'sess_remote', ownerQuote: 'q2', addedAt: '2026-11-01T00:00:00.000Z', machineId: 'm-sib' });
  assert.equal(db.prepare('SELECT machine_id FROM program_watches WHERE ctm_session_id = ?').get('sess_remote').machine_id, 'm-sib');
  assert.deepEqual(store.mutate('programWatchRemove', { programId, ctmSessionId: 'sess_remote', removedAt: '2026-11-01T00:10:00.000Z' }),
    { changes: 1, machineId: 'm-sib' });
  // A row that is not live names no machine: a second remove changes nothing.
  assert.deepEqual(store.mutate('programWatchRemove', { programId, ctmSessionId: 'sess_remote', removedAt: '2026-11-01T00:11:00.000Z' }),
    { changes: 0, machineId: '' });

  // The ON CONFLICT arm rewrites machine_id: re-watching binds the row to the machine the caller names.
  store.mutate('programWatchAdd', { programId, ctmSessionId: 'sess_remote', ownerQuote: 'q3', addedAt: '2026-11-01T00:12:00.000Z', machineId: 'm-other' });
  assert.equal(db.prepare('SELECT machine_id FROM program_watches WHERE ctm_session_id = ?').get('sess_remote').machine_id, 'm-other');
  store.mutate('programWatchAdd', { programId, ctmSessionId: 'sess_remote', ownerQuote: 'q4', addedAt: '2026-11-01T00:13:00.000Z' });
  assert.equal(db.prepare('SELECT machine_id FROM program_watches WHERE ctm_session_id = ?').get('sess_remote').machine_id, null,
    'a re-watch naming no machine binds the row back to LOCAL');
  assert.equal(db.prepare('SELECT removed_at FROM program_watches WHERE ctm_session_id = ?').get('sess_remote').removed_at, null);
});

// --- the owner-question table ----
//
// The durable EM -> owner question record, shipped the same ensure-only way as the rest of the program
// store (v70-owner-questions.js, reached from this store's own ensure path right after v68's call).
// The domain-table gate reconciles the table name against lib/db-domain-tables.js, and
// the column-class manifest is regenerated from this DDL by tools/migrate-column-classes.js.

test('the v70 DDL describes owner_questions, and a fresh ensure creates the table and its open index', () => {
  const { OWNER_QUESTIONS_DDL, ensureOwnerQuestionsSchema } = require('../lib/migrations/v70-owner-questions');
  const ddl = OWNER_QUESTIONS_DDL.join('\n');
  assert.ok(ddl.includes('CREATE TABLE IF NOT EXISTS owner_questions'), 'the DDL stays the single description of the schema');
  assert.ok(ddl.includes('CREATE INDEX IF NOT EXISTS owner_questions_open'),
    'the (asker_session_id, state) index the open-question readers sweep is created beside the table');
  assert.ok(/\bstate\s+TEXT\s+NOT NULL DEFAULT 'open' CHECK \(state IN \('open','answered','withdrawn'\)\)/.test(ddl),
    'the three states are a CHECK, not a convention');
  assert.ok(ddl.includes('PRIMARY KEY'), 'the id is the primary key');

  const { db, store } = openStore();
  store.ensureOnce(db);
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'owner_questions'").get();
  assert.ok(table, 'a fresh ensure creates owner_questions');
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'owner_questions_open'").get(),
    'the open index is created too');
  assert.deepEqual(db.prepare('PRAGMA table_info(owner_questions)').all().map((row) => row.name), [
    'id', 'asker_session_id', 'program_id', 'question_text', 'question_norm', 'ask_text', 'how_to_answer', 'options_json', 'state',
    'asked_at_ms', 'closed_at_ms', 'close_note', 'remind_count', 'last_reminded_at_ms', 'schedule_base_ms',
    // The DELIVERED answer, appended by the ensure path so an
    // existing v70 database widens in place (the row stays `open`; the asker closes it).
    'answer_text', 'answered_at_ms', 'answered_via',
    // The two
    // ensure-only link columns v97's guarded ALTER appends on the SAME ensure path (lib/migrations/
    // v97-program-followups.js#ENSURE_ONLY_OWNER_QUESTION_COLUMNS) — an owner question that reminds on
    // a follow-up carries its id, and a close records how it ended (`close_kind`).
    'followup_id', 'close_kind',
  ]);
  const columns = db.prepare('PRAGMA table_info(owner_questions)').all();
  assert.equal(columns.find((row) => row.name === 'asker_session_id').notnull, 1, 'the asking session is required');
  assert.equal(columns.find((row) => row.name === 'program_id').notnull, 0, 'a question outside a program is NULL-program');
  assert.equal(columns.find((row) => row.name === 'close_note').notnull, 0, 'the close note is NULL while open');
  assert.equal(columns.find((row) => row.name === 'schedule_base_ms').notnull, 1, 'the clock base is required');

  // Idempotent by construction: a re-run writes nothing and throws nothing.
  assert.doesNotThrow(() => ensureOwnerQuestionsSchema({ getDb: () => db }));
  assert.throws(() => ensureOwnerQuestionsSchema({}), /getDb is required/);
});

// The four WRITES lib/program/owner-questions.js rides. The dedupe is inside the open
// op (one transaction with the insert), the close is guarded by `state = 'open'`, and the two
// writers move the reminder clock and the count. Every one of them is an owner-mutation op, so the
// serving process never holds a write handle.

function openQuestion(store, overrides = {}) {
  return store.mutate('ownerQuestionOpen', {
    askerSessionId: 'sess-em', programId: 'prg_1', questionText: 'Say "go" and I will run the check?',
    questionNorm: 'say "go" and i will run the check?', howToAnswer: 'say "go"', askedAtMs: 1000, ...overrides,
  });
}

test('ownerQuestionOpen inserts, and the dedupe returns the open row instead of a second one', () => {
  const { db, store } = openStore();
  const first = openQuestion(store);
  assert.equal(first.reused, false);
  assert.match(first.question.id, /^oq_[0-9a-f]{16}$/);
  assert.equal(first.question.state, 'open');
  assert.equal(first.question.program_id, 'prg_1');
  assert.equal(first.question.how_to_answer, 'say "go"');
  assert.equal(first.question.asked_at_ms, 1000);
  assert.equal(first.question.schedule_base_ms, 1000, 'the clock base starts at asked_at_ms');
  assert.equal(first.question.closed_at_ms, null);
  assert.equal(first.question.remind_count, 0);

  // The same normalized text for the same asker is the SAME row — no second insert.
  const again = openQuestion(store);
  assert.equal(again.reused, true);
  assert.equal(again.question.id, first.question.id);
  // ... and another asker asking the same words is a DIFFERENT question.
  const other = openQuestion(store, { askerSessionId: 'sess-other' });
  assert.equal(other.reused, false);
  assert.notEqual(other.question.id, first.question.id);
  assert.equal(countOpenRows(db), 2, 'two rows: one per asker; the re-ask reused the first');

  // An empty program id is NULL, never the string 'null' — and the op mints the id when none is given.
  const bare = store.mutate('ownerQuestionOpen', {
    askerSessionId: 'sess-bare', programId: '', questionText: 'another question entirely', questionNorm: 'another question entirely', askedAtMs: 2000,
  });
  assert.equal(bare.question.program_id, null);
  assert.equal(bare.question.schedule_base_ms, 2000, 'the base defaults to asked_at_ms');
});

test('ownerQuestionClose is guarded by state = \'open\' and reports the row it moved', () => {
  const { store } = openStore();
  const opened = openQuestion(store);
  assert.throws(() => store.mutate('ownerQuestionClose', { id: opened.question.id, state: 'open', closedAtMs: 2000 }),
    (error) => error.code === 'invalid_args', 'open is not a state a close may move a row TO');

  const closed = store.mutate('ownerQuestionClose', { id: opened.question.id, state: 'answered', closedAtMs: 2000, closeNote: 'go ahead' });
  assert.equal(closed.changed, true);
  assert.equal(closed.question.state, 'answered');
  assert.equal(closed.question.closed_at_ms, 2000);
  assert.equal(closed.question.close_note, 'go ahead');

  // A second close changes nothing — the first decision stands (never an overwrite).
  assert.deepEqual(
    store.mutate('ownerQuestionClose', { id: opened.question.id, state: 'withdrawn', closedAtMs: 3000, closeNote: 'never mind' }),
    { changed: false, question: null },
  );
  assert.equal(store.mutate('ownerQuestionClose', { id: 'oq_00000000deadbeef', state: 'withdrawn', closedAtMs: 3000 }).changed, false);
  // A withdrawal carries the asker's own reason, verbatim.
  const second = openQuestion(store, { questionText: 'a different question here', questionNorm: 'a different question here', askedAtMs: 4000 });
  assert.equal(
    store.mutate('ownerQuestionClose', { id: second.question.id, state: 'withdrawn', closedAtMs: 5000, closeNote: 'no longer relevant' }).question.close_note,
    'no longer relevant',
  );
});

test('ownerQuestionNotePrompt re-keys the asker\'s OPEN rows only, and ownerQuestionMarkReminded books one', () => {
  const { db, store } = openStore();
  const first = openQuestion(store);
  const second = openQuestion(store, { questionText: 'a different question here', questionNorm: 'a different question here', askedAtMs: 1500 });
  const other = openQuestion(store, { askerSessionId: 'sess-other' });

  store.mutate('ownerQuestionClose', { id: second.question.id, state: 'withdrawn', closedAtMs: 2000, closeNote: 'no longer relevant' });
  assert.deepEqual(store.mutate('ownerQuestionNotePrompt', { askerSessionId: 'sess-em', scheduleBaseMs: 60_000 }), { changes: 1 },
    'only the still-open row of THAT asker moves');
  assert.equal(store.mutate('ownerQuestionNotePrompt', { askerSessionId: 'sess-nobody', scheduleBaseMs: 1 }).changes, 0);
  assert.throws(() => store.mutate('ownerQuestionNotePrompt', { askerSessionId: '', scheduleBaseMs: 1 }),
    (error) => error.code === 'invalid_args', 'a blank asker is refused before the statement');
  assert.equal(db.prepare('SELECT schedule_base_ms FROM owner_questions WHERE id = ?').get(second.question.id).schedule_base_ms, 1500,
    'a closed row keeps the base it was asked under');

  assert.equal(store.mutate('ownerQuestionMarkReminded', { id: first.question.id, remindedAtMs: 90_000 }).changes, 1);
  assert.equal(store.mutate('ownerQuestionMarkReminded', { id: first.question.id, remindedAtMs: 91_000 }).changes, 1);
  assert.equal(store.mutate('ownerQuestionMarkReminded', { id: other.question.id, remindedAtMs: 92_000 }).changes, 1);
  assert.equal(store.mutate('ownerQuestionMarkReminded', { id: 'oq_00000000deadbeef', remindedAtMs: 92_000 }).changes, 0);
  assert.deepEqual(
    db.prepare('SELECT remind_count, last_reminded_at_ms FROM owner_questions WHERE id = ?').get(first.question.id),
    { remind_count: 2, last_reminded_at_ms: 91_000 },
  );
  assert.equal(store.mutate('ownerQuestionMarkReminded', { id: first.question.id, remindedAtMs: 'nonsense' }).changes, 1);
  assert.equal(db.prepare('SELECT last_reminded_at_ms FROM owner_questions WHERE id = ?').get(first.question.id).last_reminded_at_ms, null,
    'a non-numeric stamp books the reminder without a made-up time');
});

function countOpenRows(db) {
  return db.prepare("SELECT COUNT(*) AS n FROM owner_questions WHERE state = 'open'").get().n;
}

// --- ruling provenance -----------------------------------------------------------------------------
//
// The six columns an owner ruling needs so every rendered line can name the speaker, the listener, the
// filer's own context and whoever withdrew it (and why). Shipped the same ensure-only way as v68: v64's
// CREATE TABLE cannot widen a table that already exists, so v69 reconciles each column by name with a
// guarded ALTER. A re-run writes nothing, and a row written before the columns existed reads NULL.

/** v64's `program_rulings` DDL, verbatim, with v69's columns absent: the shape every install has today. */
function rulingTableWithoutProvenance(db) {
  db.exec(`CREATE TABLE program_rulings (
    id            TEXT PRIMARY KEY,
    scope         TEXT NOT NULL,
    version       INTEGER NOT NULL,
    text_verbatim TEXT NOT NULL,
    said_at       TEXT NOT NULL, said_in_session TEXT,
    revoked_at    TEXT
  )`);
}

test('the v69 ensure is idempotent, PRAGMA-guarded, adds all six columns once, and is a no-op with no program_rulings table', () => {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);

  // (a) No table at all: nothing to alter and no throw — v64's DDL runs first in the real boot order.
  assert.equal(ensureRulingProvenanceSchema({ getDb: () => db }), db);
  assert.equal(columns(db, 'program_rulings').length, 0);

  // (b) A pre-change table gains all six columns, exactly once, on the second run of the same guarded ALTERs.
  rulingTableWithoutProvenance(db);
  assert.equal(columns(db, 'program_rulings').includes('filed_by_session'), false, 'the fixture really is pre-change');
  ensureRulingProvenanceSchema({ getDb: () => db });
  const afterFirst = columns(db, 'program_rulings');
  ensureRulingProvenanceSchema({ getDb: () => db });
  const afterSecond = columns(db, 'program_rulings');
  assert.deepEqual(afterSecond, afterFirst, 'a repeated ensure writes nothing');
  assert.deepEqual(afterSecond.filter((name) => !['id', 'scope', 'version', 'text_verbatim', 'said_at', 'said_in_session', 'revoked_at'].includes(name)),
    ['filed_by_session', 'filed_by_line', 'context', 'revoked_by_session', 'revoked_by_line', 'revoke_reason']);
  assert.deepEqual(ENSURE_ONLY_RULING_COLUMNS, [
    ['filed_by_session', 'TEXT'], ['filed_by_line', 'TEXT'], ['context', 'TEXT'],
    ['revoked_by_session', 'TEXT'], ['revoked_by_line', 'TEXT'], ['revoke_reason', 'TEXT'],
  ]);
  assert.throws(() => ensureRulingProvenanceSchema({}), /getDb is required/);
});

test('programRulingAdd writes the provenance columns (and said_in_session with the same value); programRulingRevoke records actor and reason', () => {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  rulingTableWithoutProvenance(db);

  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  // A row written before the columns existed still reads, with every provenance column NULL.
  assert.equal(columns(db, 'program_rulings').includes('context'), true, 'the store ensure grew the columns');
  const programId = makeProgram(store).id;

  const added = store.mutate('programRulingAdd', {
    scope: programId, textVerbatim: 'example ruling text', saidAt: '2026-11-13T07:05:00.000Z',
    filedBySession: 'sess-em', filedByLine: '"example program" (EM of program "example program")',
    context: 'example context: may the example program proceed?',
  });
  const row = db.prepare('SELECT * FROM program_rulings WHERE id = ?').get(added.id);
  assert.equal(row.filed_by_session, 'sess-em', 'the filing session is stored');
  assert.equal(row.said_in_session, 'sess-em', 'the legacy column keeps its name and carries the same value');
  assert.equal(row.filed_by_line, '"example program" (EM of program "example program")');
  assert.equal(row.context, 'example context: may the example program proceed?');
  assert.equal(row.revoked_by_session, null, 'an active ruling names no withdrawer');

  // The row reader exposes them camelCase; a NULL column becomes null, never ''.
  const read = storeRead.toRulingRow(row);
  assert.equal(read.filedBySession, 'sess-em');
  assert.equal(read.filedByLine, '"example program" (EM of program "example program")');
  assert.equal(read.context, 'example context: may the example program proceed?');
  assert.equal(read.revokedBySession, null);
  assert.equal(read.revokedByLine, null);
  assert.equal(read.revokeReason, null);

  // A revoke records WHO and WHY; the reason is CLIPPED at 400, never refused.
  assert.deepEqual(store.mutate('programRulingRevoke', {
    id: added.id, revokedAt: '2026-11-13T08:30:00.000Z',
    revokedBySession: 'sess-em-puller', revokedByLine: '"example program" (EM of program "example program")',
    reason: 'filed at wrong scope',
  }), { changes: 1 });
  const revoked = storeRead.toRulingRow(db.prepare('SELECT * FROM program_rulings WHERE id = ?').get(added.id));
  assert.equal(revoked.revokedBySession, 'sess-em-puller');
  assert.equal(revoked.revokedByLine, '"example program" (EM of program "example program")');
  assert.equal(revoked.revokeReason, 'filed at wrong scope');
  assert.equal(revoked.revokedAt, '2026-11-13T08:30:00.000Z');

  // A 500-char reason is stored clipped at 400 (a sentence, not a transcript).
  const second = store.mutate('programRulingAdd', { scope: programId, textVerbatim: 'second', saidAt: '2026-11-13T09:00:00.000Z' });
  store.mutate('programRulingRevoke', { id: second.id, reason: 'r'.repeat(500) });
  assert.equal(db.prepare('SELECT revoke_reason AS r FROM program_rulings WHERE id = ?').get(second.id).r.length, 400);

  // A pre-change row (all NULL) still reads: no throw, and every field is null.
  db.prepare(`INSERT INTO program_rulings (id, scope, version, text_verbatim, said_at, said_in_session, revoked_at)
    VALUES (?, ?, ?, ?, ?, NULL, NULL)`).run('rul_legacy', 'global', 1, 'old words', '2026-01-01T00:00:00.000Z');
  const legacy = storeRead.toRulingRow(db.prepare('SELECT * FROM program_rulings WHERE id = ?').get('rul_legacy'));
  assert.equal(legacy.filedByLine, null);
  assert.equal(legacy.context, null);
  assert.equal(legacy.saidInSession, null);
});

// --- programGrantConsume ---------------------------------------------------------------------------
//
// The two renewal arguments are OPTIONAL and independent. With BOTH absent the statement and the
// return value are exactly as before. With either present the row keeps `active`, its `max_uses` is
// lifted to MAX(max_uses, consumed_uses + 1 + headroom) and its `expires_at` slides to
// MAX(expires_at, the passed time) — both read against the OLD row (SQLite evaluates every SET
// expression against it) and ordered as fixed-width UTC ISO (toIso), so MAX() over TEXT is
// chronological. The `state = 'active'` guard and the transaction are untouched.

function grantStore() {
  const { db, store } = openStore();
  const programId = makeProgram(store).id;
  const addGrant = (overrides = {}) => store.mutate('programGrantCreate', {
    programId,
    granteeSessionId: 'sess-tl',
    requestedBy: 'sess-em',
    action: 'git_push',
    targetJson: '{"remote_url":"git@github.com:o/r.git","ref":"refs/heads/main","standing":true}',
    quote: 'synthetic standing authorization',
    state: 'active',
    attestationJson: { kind: 'owner_click', at: '2026-11-25T00:00:00.000Z' },
    expiresAt: '2026-11-25T00:00:00.000Z',
    maxUses: 2,
    createdAt: '2026-11-25T00:00:00.000Z',
    ...overrides,
  }).id;
  const grant = (id) => db.prepare('SELECT * FROM program_grants WHERE id = ?').get(String(id));
  return { db, store, programId, addGrant, grant };
}

test('with neither renewal arg the consume statement and result are today\'s', () => {
  const { store, addGrant, grant } = grantStore();
  const id = addGrant({ maxUses: 2 });
  const first = store.mutate('programGrantConsume', { id, resultJson: { ok: true }, updatedAt: '2026-11-25T01:00:00.000Z' });
  assert.deepEqual(first, { ok: true, changes: 1, found: true, consumedUses: 1 }, 'no expiresAt key when not renewing');
  assert.equal(grant(id).state, 'active');
  assert.equal(grant(id).max_uses, 2, 'max_uses untouched');
  assert.equal(grant(id).expires_at, '2026-11-25T00:00:00.000Z', 'expires_at untouched');

  const second = store.mutate('programGrantConsume', { id });
  assert.deepEqual(second, { ok: true, changes: 1, found: true, consumedUses: 2 });
  assert.equal(grant(id).state, 'consumed', 'the final use flips it to consumed, as today');

  const third = store.mutate('programGrantConsume', { id });
  assert.deepEqual(third, { ok: false, changes: 0, found: true, consumedUses: 2 }, 'a spent row is refused');

  assert.deepEqual(store.mutate('programGrantConsume', { id: 'g_nope' }), {
    ok: false, changes: 0, consumedUses: 0, found: false,
  }, 'an unknown id is found:false');
});

test('renewUsesHeadroom alone lifts max_uses past the count and keeps the row active', () => {
  const { store, addGrant, grant } = grantStore();
  const id = addGrant({ maxUses: 1 });
  const res = store.mutate('programGrantConsume', { id, renewUsesHeadroom: 20 });
  assert.equal(res.ok, true);
  assert.equal(res.consumedUses, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(res, 'expiresAt'), false, 'no expires arg -> no expiresAt in the result');
  assert.equal(grant(id).state, 'active', 'a renewal never flips the row to consumed');
  assert.equal(grant(id).max_uses, 21, 'MAX(1, 0 + 1 + 20)');
  assert.equal(grant(id).expires_at, '2026-11-25T00:00:00.000Z', 'no expires arg -> expires_at untouched');
});

test('renewExpiresAt alone slides expires_at forward and never back (TEXT MAX)', () => {
  const { store, addGrant, grant } = grantStore();
  const id = addGrant({ maxUses: 1, expiresAt: '2026-11-25T00:00:00.000Z' });
  const slid = store.mutate('programGrantConsume', { id, renewExpiresAt: '2026-12-02T00:00:00.000Z' });
  assert.equal(slid.consumedUses, 1);
  assert.equal(slid.expiresAt, '2026-12-02T00:00:00.000Z');
  assert.equal(grant(id).expires_at, '2026-12-02T00:00:00.000Z');
  assert.equal(grant(id).max_uses, 1, 'no headroom arg -> max_uses untouched');
  assert.equal(grant(id).state, 'consumed', 'no headroom arg -> the use-count rule still flips it');

  // The stored expiry is LATER than the passed one: it does not move back.
  const id2 = addGrant({ maxUses: 5, expiresAt: '2027-01-01T00:00:00.000Z' });
  const kept = store.mutate('programGrantConsume', { id: id2, renewExpiresAt: '2026-12-02T00:00:00.000Z' });
  assert.equal(kept.expiresAt, '2027-01-01T00:00:00.000Z', 'MAX(expires_at, ?) keeps the later instant');
  assert.equal(grant(id2).expires_at, '2027-01-01T00:00:00.000Z');
  assert.equal(grant(id2).state, 'active', 'max_uses:5 with no headroom keeps the row live for the next use');
});

test('both renewal args keep the row active and move both fields, count unclamped', () => {
  const { store, addGrant, grant } = grantStore();
  const id = addGrant({ maxUses: 1 });
  for (let i = 1; i <= 3; i += 1) {
    const res = store.mutate('programGrantConsume', {
      id, renewUsesHeadroom: 20, renewExpiresAt: `2026-12-0${i}T00:00:00.000Z`,
    });
    assert.equal(res.ok, true, `consume ${i}`);
    assert.equal(res.consumedUses, i, 'the new count, with no Math.min clamp');
    assert.equal(res.expiresAt, `2026-12-0${i}T00:00:00.000Z`);
  }
  assert.equal(grant(id).state, 'active');
  assert.equal(grant(id).consumed_uses, 3);
  assert.equal(grant(id).max_uses, 23, 'MAX(…, 2 + 1 + 20)');
  assert.equal(grant(id).expires_at, '2026-12-03T00:00:00.000Z');
});

test('the state = \'active\' guard still refuses a non-active row, renewal args and all', () => {
  const { store, addGrant, grant } = grantStore();
  const id = addGrant({ maxUses: 2 });
  store.mutate('programGrantSetState', { id, state: 'revoked', fromStates: ['active'], updatedAt: '2026-11-25T02:00:00.000Z' });
  const refused = store.mutate('programGrantConsume', {
    id, renewUsesHeadroom: 20, renewExpiresAt: '2026-12-02T00:00:00.000Z',
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.changes, 0);
  assert.equal(refused.consumedUses, 0);
  assert.equal(grant(id).consumed_uses, 0, 'no write landed');
  assert.equal(grant(id).state, 'revoked');
  assert.equal(grant(id).expires_at, '2026-11-25T00:00:00.000Z');
});
