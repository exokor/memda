'use strict';

// @test-inputs: ../lib/program/pending-grant-summary.js ../lib/program/grant-clocks.js ../lib/migrations/v64-program-store.js

// The in-memory
// pending-grant summary — the box's own answer to "does this EM have a grant the owner has not
// answered yet?", the value every row-carried grant surface reads.
//
// Tier: unit. One in-memory core handle over the REAL program DDL, so the statement under test is the
// production one; the clock is injected, so expiry is decided by the test and never by the wall clock.
// No port, no process, no timer, no writes inside the tree.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const Database = require('better-sqlite3');

const { createPendingGrantSummary, PENDING_GRANTS_SQL } = require('../lib/program/pending-grant-summary');
const { PROGRAM_STORE_DDL } = require('../lib/migrations/v64-program-store');
const { ensureProgramPeerSchema } = require('../lib/migrations/v66-program-peer');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

// Invented fixtures only.
const EM = 'abcdef01-0000-4000-8000-000000000001';
const LANE = 'abcdef01-0000-4000-8000-000000000002';
const PROGRAM = 'prg_00000000000000a1';
const GRANT_1 = 'g_0000000000000001';
const GRANT_2 = 'g_0000000000000002';
const T0 = 1_700_000_000_000;
const ISO = (ms) => new Date(ms).toISOString();

/** A fresh core handle with the real program DDL and one program row (the FKs are enforced by better-sqlite3). */
function coreDb() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  db.exec(PROGRAM_STORE_DDL);
  // v64's DDL predates ttl_ms/pending_until/pending_reason; the store's own reconcile adds them.
  ensureProgramPeerSchema({ getDb: () => db });
  db.prepare('INSERT INTO programs (id, slug, title, em_ctm_session_id, charter_json, state, created_at, updated_at)'
    + ' VALUES (?,?,?,?,?,?,?,?)')
    .run(PROGRAM, 'prog', 'Program', EM, '{"goal_md":"go"}', 'active', ISO(T0), ISO(T0));
  return db;
}

/** One grant row, exactly the columns the statement reads (plus the NOT NULL ones it does not). */
function insertGrant(db, { id, requestedBy = EM, action = 'git_push', targetJson = '{"ref":"refs/heads/main"}', state = 'pending', createdAt = ISO(T0), expiresAt = ISO(T0 + 3_600_000), pendingUntil = null } = {}) {
  db.prepare('INSERT INTO program_grants (id, program_id, grantee_session_id, requested_by, action, target_json, quote,'
    + ' state, expires_at, created_at, updated_at, pending_until) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, PROGRAM, LANE, requestedBy, action, targetJson, '', state, expiresAt, createdAt, ISO(T0), pendingUntil);
}

const world = (options = {}) => createPendingGrantSummary({ db: coreDb(), now: () => T0, ...options });

test('summary lists one session\'s pending grants oldest first with parsed targets; count matches', () => {
  const db = coreDb();
  insertGrant(db, { id: GRANT_2, createdAt: ISO(T0 + 5_000) });
  insertGrant(db, { id: GRANT_1, createdAt: ISO(T0 + 1_000), action: 'npm_publish', targetJson: '{"package":"example-installer","version":"1.2.3"}' });
  const summary = createPendingGrantSummary({ db, now: () => T0 });

  const rows = summary.summary(EM);
  assert.deepEqual(rows.map((row) => row.id), [GRANT_1, GRANT_2], 'oldest first (created_at ASC)');
  assert.deepEqual(Object.keys(rows[0]).sort(), ['action', 'created_at', 'expires_at', 'id', 'target']);
  assert.equal(rows[0].action, 'npm_publish');
  assert.deepEqual(rows[0].target, { package: 'example-installer', version: '1.2.3' });
  assert.equal(rows[0].expires_at, ISO(T0 + 3_600_000));
  assert.equal(rows[0].created_at, ISO(T0 + 1_000));
  assert.equal(summary.count(EM), 2, 'count is the same map\'s length');

  // A LANE never requests, so a lane id is never a key — even in the same program.
  assert.deepEqual(summary.summary(LANE), []);
  assert.equal(summary.count(LANE), 0);
  // ... and an unknown or blank id is []/0, never a throw.
  assert.deepEqual(summary.summary('abcdef01-0000-4000-8000-0000000000ff'), []);
  assert.deepEqual(summary.summary(''), []);
  assert.deepEqual(summary.summary(undefined), []);
  assert.equal(summary.count('  '), 0);
});

test('only state=pending rows are in the map; a non-pending row never appears', () => {
  const db = coreDb();
  insertGrant(db, { id: GRANT_1 });
  insertGrant(db, { id: GRANT_2, state: 'active', createdAt: ISO(T0 + 1) });
  const summary = createPendingGrantSummary({ db, now: () => T0 });
  assert.deepEqual(summary.summary(EM).map((row) => row.id), [GRANT_1]);
});

test('an expired pending row is omitted; an unparseable expiry is NOT treated as expired', () => {
  const db = coreDb();
  insertGrant(db, { id: GRANT_1, expiresAt: ISO(T0) });            // exactly now → not pending
  insertGrant(db, { id: GRANT_2, expiresAt: ISO(T0 - 1), createdAt: ISO(T0 + 1) }); // already past
  insertGrant(db, { id: 'g_0000000000000003', expiresAt: 'not-a-date', createdAt: ISO(T0 + 2) });
  insertGrant(db, { id: 'g_0000000000000004', expiresAt: ISO(T0 + 1), createdAt: ISO(T0 + 3) });
  const summary = createPendingGrantSummary({ db, now: () => T0 });
  assert.deepEqual(summary.summary(EM).map((row) => row.id), ['g_0000000000000003', 'g_0000000000000004'],
    'an unreadable clock keeps the grant visible; a read clock at/past expiry does not');
});

test('a pending row past its own 24 h window is omitted, even when expires_at is still live', () => {
  const db = coreDb();
  // An explicit pending_until: past (omit) and future (keep).
  insertGrant(db, { id: GRANT_1, createdAt: ISO(T0), pendingUntil: ISO(T0 - 1) });
  insertGrant(db, { id: GRANT_2, createdAt: ISO(T0), pendingUntil: ISO(T0 + 1) });
  // A legacy row (pending_until NULL) falls back to created_at + 24 h: one just inside, one outside.
  insertGrant(db, { id: 'g_0000000000000003', createdAt: ISO(T0 - 23 * 3_600_000), expiresAt: ISO(T0 + 3_600_000) });
  insertGrant(db, { id: 'g_0000000000000004', createdAt: ISO(T0 - 25 * 3_600_000), expiresAt: ISO(T0 + 3_600_000) });
  const summary = createPendingGrantSummary({ db, now: () => T0 });
  assert.deepEqual(summary.summary(EM).map((row) => row.id), ['g_0000000000000003', GRANT_2],
    'a row past its pending window is not pending; a live expires_at does not save it');
});

test('target_json that is not a JSON object answers {} rather than a parse fault', () => {
  const db = coreDb();
  insertGrant(db, { id: GRANT_1, targetJson: '{not json' });
  insertGrant(db, { id: GRANT_2, targetJson: '"a string"', createdAt: ISO(T0 + 1) });
  insertGrant(db, { id: 'g_0000000000000003', targetJson: '', createdAt: ISO(T0 + 2) });
  const summary = createPendingGrantSummary({ db, now: () => T0 });
  assert.deepEqual(summary.summary(EM).map((row) => row.target), [{}, {}, {}]);
});

test('warm() builds the map once; a committed write SPLICES it in memory (no SQL after the build)', () => {
  const db = coreDb();
  insertGrant(db, { id: GRANT_1 });
  const reads = [];
  const realPrepare = db.prepare.bind(db);
  db.prepare = (sql) => { if (sql === PENDING_GRANTS_SQL) reads.push(sql); return realPrepare(sql); };
  const summary = createPendingGrantSummary({ db, now: () => T0 });

  // The boot build (lib/api/programs/parts/03-register.js#configure calls warm()): ONE read.
  summary.warm();
  assert.equal(summary.count(EM), 1);
  assert.equal(reads.length, 1, 'the boot build is the ONE statement');
  summary.warm();
  assert.equal(reads.length, 1, 'warm() is idempotent — the map is already built');

  // A committed transition is a splice, never a rebuild: the denied row leaves the map.
  summary.track({ op: 'programGrantSetState', args: { id: GRANT_1, state: 'denied' }, result: { changes: 1 } });
  assert.equal(summary.count(EM), 0, 'the denied row left the map in memory');
  assert.equal(reads.length, 1, 'no SQL read for the transition');

  // ... and a committed create is spliced IN, exactly as the write's own args describe it.
  summary.track({
    op: 'programGrantCreate',
    args: {
      requestedBy: EM, action: 'npm_publish', targetJson: '{"package":"example-installer"}',
      expiresAt: ISO(T0 + 9_000), createdAt: ISO(T0 + 8_000), pendingUntil: null, state: 'pending',
    },
    result: { id: GRANT_2 },
  });
  assert.deepEqual(summary.summary(EM).map((row) => row.id), [GRANT_2], 'the created row is spliced in');
  assert.equal(summary.count(EM), 1);
  assert.equal(reads.length, 1, 'still the ONE build read — writes cost no read at all');

  // A consume leaves the pending state too; an unknown op is ignored.
  summary.track({ op: 'programGrantConsume', args: { id: GRANT_2 }, result: { ok: true } });
  summary.track({ op: 'programBatchOpen', args: { id: 'bat_1' }, result: {} });
  assert.equal(summary.count(EM), 0);
  assert.equal(reads.length, 1);
});

test('wrapStore(): the seam hands the store result back untouched and splices in memory; a REJECTED write splices nothing', async () => {
  const db = coreDb();
  insertGrant(db, { id: GRANT_1 });
  const reads = [];
  const realPrepare = db.prepare.bind(db);
  db.prepare = (sql) => { if (sql === PENDING_GRANTS_SQL) reads.push(sql); return realPrepare(sql); };
  const summary = createPendingGrantSummary({ db, now: () => T0 });
  summary.warm();
  assert.equal(reads.length, 1, 'the boot build is the ONE read');

  // The seam lib/api/programs/parts/03-register.js#configure installs: the owner mutation's result is
  // handed back untouched, with the in-memory splice on the way back.
  const store = summary.wrapStore(async (op) => (op === 'programGrantCreate' ? { id: GRANT_2 } : { changes: 1 }));
  const created = await store('programGrantCreate', {
    requestedBy: EM, action: 'npm_publish', targetJson: '{"package":"example-installer"}',
    expiresAt: ISO(T0 + 9_000), createdAt: ISO(T0 + 8_000), state: 'pending',
  });
  assert.deepEqual(created, { id: GRANT_2 }, 'the mutation result passes through untouched');
  assert.deepEqual(summary.summary(EM).map((row) => row.id), [GRANT_1, GRANT_2], 'the created row is spliced in');
  await store('programGrantSetState', { id: GRANT_1, state: 'denied', fromStates: ['pending'] });
  assert.deepEqual(summary.summary(EM).map((row) => row.id), [GRANT_2], 'the denied row left the map');
  assert.equal(reads.length, 1, 'the seam itself never reads SQL');

  // Failure path: a mutation that throws propagates EXACTLY (nothing swallowed) and the map is untouched,
  // because track() never ran — a refused write must not change the visible count.
  const refusing = summary.wrapStore(async () => { throw new Error('write refused'); });
  const before = summary.summary(EM);
  await assert.rejects(() => refusing('programGrantSetState', { id: GRANT_2, state: 'denied' }), /write refused/);
  assert.deepEqual(summary.summary(EM), before, 'a rejected write splices nothing');
  assert.equal(reads.length, 1, 'still the ONE build read');
});

test('expiry is judged at READ time: a spliced row disappears once its clock passes, with no write', () => {
  const db = coreDb();
  let clock = T0;
  const summary = createPendingGrantSummary({ db, now: () => clock });

  summary.warm(); // the boot build — the table is empty at boot
  summary.track({
    op: 'programGrantCreate',
    args: {
      requestedBy: EM, action: 'git_push', targetJson: '{"ref":"refs/heads/main"}',
      expiresAt: ISO(T0 + 2_000), createdAt: ISO(T0), pendingUntil: ISO(T0 + 1_000), state: 'pending',
    },
    result: { id: GRANT_1 },
  });
  assert.equal(summary.count(EM), 1, 'live while both clocks are ahead');

  // Past its own pending window (pending_until), even though expires_at is still ahead.
  clock = T0 + 1_000;
  assert.equal(summary.count(EM), 0, 'a pending row past its window is not pending');
  clock = T0;
  assert.equal(summary.count(EM), 1, 'the map still holds it — only the read judges the clock');
});

test('invalidate() (legacy/repair only) drops the map: the next read rebuilds from SQL', () => {
  const db = coreDb();
  insertGrant(db, { id: GRANT_1 });
  const reads = [];
  const realPrepare = db.prepare.bind(db);
  db.prepare = (sql) => { if (sql === PENDING_GRANTS_SQL) reads.push(sql); return realPrepare(sql); };
  const summary = createPendingGrantSummary({ db, now: () => T0 });

  assert.equal(summary.count(EM), 1);
  assert.equal(reads.length, 1, 'the first read materializes the map');
  db.prepare('UPDATE program_grants SET state = ? WHERE id = ?').run('denied', GRANT_1);
  assert.equal(summary.count(EM), 1, 'the map is kept correct by track(), never by a re-read');
  summary.invalidate();
  assert.equal(summary.count(EM), 0, 'rebuilt from SQL after the repair hook');
  assert.equal(reads.length, 2, 'exactly one rebuild per invalidate()');
  // invalidate() is a DROP, not an immediate rebuild: two drops with one read between them cost one read.
  summary.invalidate();
  summary.invalidate();
  assert.equal(summary.count(EM), 0);
  assert.equal(reads.length, 3, 'two invalidates with one read between them cost one rebuild');
});

test('refresh() rebuilds through the injected outside-request-zone runner and re-reads SQL', () => {
  const db = coreDb();
  insertGrant(db, { id: GRANT_1 });
  const reads = [];
  const realPrepare = db.prepare.bind(db);
  db.prepare = (sql) => { if (sql === PENDING_GRANTS_SQL) reads.push(sql); return realPrepare(sql); };
  const zones = [];
  const summary = createPendingGrantSummary({
    db, now: () => T0,
    outsideRequestZone: (fn) => { zones.push('out'); return fn(); },
  });

  // The boot warm wiring (lib/api/programs/parts/03-register.js#warmPendingGrantSummary) calls refresh()
  // once; EVERY rebuild it runs goes through the injected runner, never the request zone.
  summary.refresh();
  assert.equal(summary.count(EM), 1, 'refresh() built the map from SQL');
  assert.equal(reads.length, 1, 'refresh() is one rebuild');
  assert.deepEqual(zones, ['out'], 'the rebuild ran through the outside-request-zone runner');
  // A write behind the module's back leaves the cached map alone — refresh() is the explicit re-read.
  db.prepare('UPDATE program_grants SET state = ? WHERE id = ?').run('denied', GRANT_1);
  assert.equal(summary.count(EM), 1, 'the cached map is unchanged until refresh()');
  summary.refresh();
  assert.equal(summary.count(EM), 0, 'refresh() re-read the table');
  assert.equal(reads.length, 2, 'exactly one read per refresh()');
  assert.deepEqual(zones, ['out', 'out'], 'and every rebuild went through the runner');
});

test('warm() also builds through the injected outside-request-zone runner when one is given', () => {
  const db = coreDb();
  insertGrant(db, { id: GRANT_1 });
  const zones = [];
  const summary = createPendingGrantSummary({
    db, now: () => T0,
    outsideRequestZone: (fn) => { zones.push('out'); return fn(); },
  });
  summary.warm();
  assert.equal(summary.count(EM), 1);
  assert.deepEqual(zones, ['out'], 'the boot build ran outside the request zone');
  summary.warm();
  assert.deepEqual(zones, ['out'], 'warm() is idempotent — a built map is a lookup, not a rebuild');
});

test('never throws: a missing table answers [] (no /api/programs has ever run here)', () => {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const errors = [];
  const realError = console.error;
  console.error = (...args) => errors.push(args);
  try {
    const summary = createPendingGrantSummary({ db, now: () => T0 });
    assert.deepEqual(summary.summary(EM), []);
    assert.equal(summary.count(EM), 0);
    assert.deepEqual(errors, [], 'a missing table is an expected state, not a REPORT');
  } finally { console.error = realError; }
});

test('never throws: an unreadable table answers [] and REPORTs once per build', () => {
  const errors = [];
  const realError = console.error;
  console.error = (...args) => errors.push(args);
  const failing = () => ({ prepare: () => { throw new Error('database is locked'); } });
  try {
    const first = createPendingGrantSummary({ db: failing, now: () => T0 });
    first.warm();
    assert.deepEqual(first.summary(EM), []);
    assert.equal(errors.length, 1, 'the read fault is REPORTed');
    assert.match(String(errors[0][0]), /pending-grant-summary/);
    assert.deepEqual(first.summary(EM), []);
    assert.equal(errors.length, 1, 'the map is built once — a later read never rebuilds or REPORTs again');
    // invalidate() drops the map, so the next read rebuilds and REPORTs again (per build, not per process).
    first.invalidate();
    assert.deepEqual(first.summary(EM), []);
    assert.equal(errors.length, 2, 'a rebuild that fails again REPORTs again');
    // A FRESH instance builds again, and reports again.
    const second = createPendingGrantSummary({ db: failing, now: () => T0 });
    assert.deepEqual(second.summary(EM), []);
    assert.equal(errors.length, 3, 'a fresh build that fails again REPORTs again');
  } finally { console.error = realError; }
});

test('a db getter that is absent/null/throws, and a handle without prepare, all answer []', () => {
  assert.deepEqual(createPendingGrantSummary({}).summary(EM), []);
  assert.deepEqual(createPendingGrantSummary({ db: () => null }).summary(EM), []);
  assert.deepEqual(createPendingGrantSummary({ db: {} }).summary(EM), []);
  assert.deepEqual(createPendingGrantSummary({ db: () => { throw new Error('no core handle yet'); } }).summary(EM), [],
    'a getter that throws is an expected pre-boot state, never a broadcast fault');
});

test('the map is cached per instance: 10 reads are one statement', () => {
  const db = coreDb();
  insertGrant(db, { id: GRANT_1 });
  let reads = 0;
  const realPrepare = db.prepare.bind(db);
  db.prepare = (sql) => { if (sql === PENDING_GRANTS_SQL) reads += 1; return realPrepare(sql); };
  const summary = createPendingGrantSummary({ db, now: () => T0 });
  for (let i = 0; i < 10; i += 1) assert.equal(summary.count(EM), 1);
  assert.equal(reads, 1);
});
