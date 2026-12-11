'use strict';

// The box's report-delivery buffer for remote-lane placement — the thin store over
// `program_forward_outbox`, and the tl-forward gate that decides WHICH failed forwards are buffered.
//
// UNIT tier: pure store/DML over an in-memory SQLite handle and the tl-forward route wrapper over a
// fake transport. No port is opened and no `claude`/`codex`/`gh`/`gemini` process is ever spawned.

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const store = require('../lib/storage/program-forward-outbox-store');
const { ensureProgramForwardOutboxSchema } = require('../lib/migrations/v105-program-forward-outbox');
const tl = require('../lib/program/tl-forward');

const TL = 'sess-tl';
const HOME = 'ctm-home-1';

/** A handle whose program_member_claims holds ONE claim with the given origin. */
function claimDb(origin = 'launched') {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE program_member_claims (
    ctm_session_id TEXT, home_instance_id TEXT, program_id TEXT, ticket_id TEXT, label TEXT,
    lane_slug TEXT, member_revision INTEGER, state TEXT, origin TEXT)`);
  db.prepare('INSERT INTO program_member_claims VALUES (?,?,?,?,?,?,?,?,?)')
    .run(TL, HOME, 'prog-1', 'tkt-1', 'lbl', 'lane-x', 1, 'active', origin);
  return db;
}

/** A tl-forward deps object whose transport fails or answers, and records what it was asked to send. */
function forwardDeps(db, { fail = true, sent = [] } = {}) {
  return {
    sent,
    deps: {
      enabled: () => true,
      db: () => db,
      readBody: async () => ({ summary: 'progress' }),
      respond: (res, status, payload) => { res.status = status; res.payload = payload; return res; },
      selfInstanceId: () => 'box-self',
      sendToMachine: async (req) => {
        sent.push(req);
        if (fail) return { ok: false, code: 'machine_unreachable', message: 'down' };
        return { ok: true, result: { status: 200, payload: { ok: true } } };
      },
    },
  };
}

/** Run one wrapped route request through the real tl-forward hook. */
async function hit(deps, method, path) {
  const routes = tl.wrapRoutes([{ method, path, handler: (req, res) => { res.status = 200; res.payload = { ok: true, local: true }; return res; } }], deps);
  const res = {};
  await routes[0].handler({ method, headers: { 'x-ctm-session-id': TL } }, res, new URL(`http://x${path}`), {});
  return res;
}

test('v105: the ensure is idempotent, creates the one table, and refuses a handle-less call', () => {
  const db = new Database(':memory:');
  ensureProgramForwardOutboxSchema({ getDb: () => db });
  ensureProgramForwardOutboxSchema({ getDb: () => db });
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='program_forward_outbox'").all();
  assert.equal(names.length, 1);
  assert.throws(() => ensureProgramForwardOutboxSchema({}), (e) => e instanceof TypeError);
});

test('store: a delivery_id is a PRIMARY KEY, so a re-enqueue writes nothing new', () => {
  const db = claimDb();
  store.ensureForwardOutboxStore(db);
  const first = store.enqueueForwardOutbox(db, { deliveryId: 'd1', homeInstanceId: HOME, method: 'POST', path: '/p', body: { a: 1 }, callerSessionId: TL, nextRetryAtMs: 0, createdAtMs: 10 });
  const second = store.enqueueForwardOutbox(db, { deliveryId: 'd1', homeInstanceId: HOME, method: 'POST', path: '/p', body: { a: 2 }, callerSessionId: TL, nextRetryAtMs: 0, createdAtMs: 11 });
  assert.equal(first.queued, true);
  assert.equal(second.queued, false);
  assert.equal(store.countForwardOutbox(db), 1);
  // The FIRST body survives: a re-enqueue never rewrites a buffered request.
  assert.deepEqual(store.listForwardOutbox(db, { nowMs: 100 })[0].body, { a: 1 });
});

test('store: list is due-only, oldest-first, and a bump moves the retry clock', () => {
  const db = claimDb();
  store.ensureForwardOutboxStore(db);
  store.enqueueForwardOutbox(db, { deliveryId: 'late', homeInstanceId: HOME, method: 'POST', path: '/p', body: {}, callerSessionId: TL, nextRetryAtMs: 5000, createdAtMs: 1 });
  store.enqueueForwardOutbox(db, { deliveryId: 'early', homeInstanceId: HOME, method: 'POST', path: '/p', body: {}, callerSessionId: TL, nextRetryAtMs: 0, createdAtMs: 20 });
  assert.deepEqual(store.listForwardOutbox(db, { nowMs: 100 }).map((r) => r.delivery_id), ['early']);
  store.bumpForwardOutboxAttempt(db, { deliveryId: 'early', nextRetryAtMs: 9000 });
  assert.deepEqual(store.listForwardOutbox(db, { nowMs: 8000 }).map((r) => r.delivery_id), ['late']);
  store.deleteForwardOutbox(db, 'early');
  assert.equal(store.countForwardOutbox(db), 1);
});

test('store: every reader degrades to empty/0 on a handle with no table, never a throw', () => {
  const bare = new Database(':memory:');
  assert.deepEqual(store.listForwardOutbox(bare), []);
  assert.equal(store.countForwardOutbox(bare), 0);
  assert.equal(store.bumpForwardOutboxAttempt(bare, { deliveryId: 'x' }).ok, false);
  assert.equal(store.deleteForwardOutbox(bare, 'x').ok, false);
  assert.equal(store.toOutboxRow(null), null);
});

test('a LAUNCHED lane report whose home is unreachable is buffered and answered queued:true', async () => {
  const db = claimDb('launched');
  const { deps } = forwardDeps(db, { fail: true });
  const res = await hit(deps, 'POST', '/api/programs/lanes/report');
  assert.equal(res.status, 200);
  assert.deepEqual(res.payload, { ok: true, queued: true });
  assert.equal(store.countForwardOutbox(db), 1);
});

test('an ADOPTED (origin=joined) lane keeps the machine_unreachable refusal — no buffer', async () => {
  const db = claimDb('joined');
  const { deps } = forwardDeps(db, { fail: true });
  const res = await hit(deps, 'POST', '/api/programs/lanes/report');
  assert.equal(res.status, 503);
  assert.equal(res.payload.code, 'machine_unreachable');
  assert.equal(store.countForwardOutbox(db), 0);
});

test('a non-report route is never buffered — it fails closed even for a launched lane', async () => {
  const db = claimDb('launched');
  const { deps } = forwardDeps(db, { fail: true });
  const res = await hit(deps, 'POST', '/api/programs/grants/g1/consume');
  assert.equal(res.status, 503);
  assert.equal(res.payload.code, 'machine_unreachable');
  assert.equal(store.countForwardOutbox(db), 0);
});

test('a report the home ACCEPTS answers its payload and buffers nothing', async () => {
  const db = claimDb('launched');
  const { deps, sent } = forwardDeps(db, { fail: false });
  const res = await hit(deps, 'POST', '/api/programs/lanes/report');
  assert.equal(res.status, 200);
  assert.deepEqual(res.payload, { ok: true });
  assert.equal(sent.length, 1);
  assert.equal(store.countForwardOutbox(db), 0);
});
