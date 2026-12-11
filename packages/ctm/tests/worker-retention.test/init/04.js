'use strict';
const S = require('../state');
const bindCold = require('../parts/01-bind-cold');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
// @test-inputs: ../../../server.js ../../../lib/session-create/delegate-worker.js ../../../lib/session-create/worker-notices.js ../../../lib/session-create/delegate-worker/



test('stampWorkerMarkersForId leaves a non-worker untouched and never throws', () => {
  const obs = require('../../../lib/session-create/worker-observability');
  const plain = { id: 'plain-1' };
  assert.equal(obs.stampWorkerMarkersForId(plain, { getWorkerSession: () => null }), false);
  assert.deepEqual(plain, { id: 'plain-1' });
  const boom = { id: 'boom-1' };
  assert.doesNotThrow(() => obs.stampWorkerMarkersForId(boom, { getWorkerSession: () => { throw new Error('db closing'); } }));
  assert.equal(obs.stampWorkerMarkersForId(boom, { getWorkerSession: () => { throw new Error('x'); } }), false);
  assert.deepEqual(boom, { id: 'boom-1' });
  assert.equal(obs.stampWorkerMarkersForId(null, {}), false);
  assert.equal(obs.stampWorkerMarkersForId({ id: 'a' }, {}), false);
});

test('copyWorkerMarkers copies in memory with no DB read; unmarked placeholder copies nothing', () => {
  const obs = require('../../../lib/session-create/worker-observability');
  let reads = 0;
  const placeholder = { id: 'w1', agentRole: 'worker', _parentAgentSessionId: 'lead-1', _workerAlias: 'glm', _workerAgent: 'claude', _workerHarness: 'claude-code', _workerProfile: 'legacy', model_selected: 'glm-5' };
  const woken = { id: 'w1' };
  assert.equal(obs.copyWorkerMarkers(placeholder, woken), true);
  assert.equal(woken.agentRole, 'worker');
  assert.equal(woken._parentAgentSessionId, 'lead-1');
  assert.equal(woken.model_selected, 'glm-5');
  assert.equal(woken._workerProfile, 'legacy');
  const plain = { id: 'p' };
  assert.equal(obs.copyWorkerMarkers({ id: 'p' }, plain), false);
  assert.deepEqual(plain, { id: 'p' });
  assert.equal(obs.copyWorkerMarkers(null, plain), false);
  assert.equal(reads, 0);
});

S.nextImmediate = () => new Promise((resolve) => setImmediate(resolve));

test('a delivered terminal notice for a report_ready worker stamps consumed_at; delivery alone does not schedule the hide', async (t) => {
  const workerNotices = require('../../../lib/session-create/worker-notices');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const f = bindCold.setupToldFixture(dataDir, { status: 'report_ready' });
      const now = () => 1_700_000_000_000;
      S.delegateWorker.retireWorkerOnExit(f.session, { now });
      workerNotices._resetForTest();
      workerNotices.enqueueNotice(f.receipt);
      const drained = workerNotices.drainNotices('lead-told', { now: f.receipt.at_ms + 1, dbModule: f.db, delegateWorker: S.delegateWorker });
      assert.equal(drained.notices.length, 1);
      assert.equal(f.db.getWorkerSession(f.id).consumed_at, '', 'nothing stamped before the response finished');
      drained.commit();
      await S.nextImmediate();
      const row = f.db.getWorkerSession(f.id);
      assert.equal(row.terminal_status, 'report_ready');
      assert.ok(row.consumed_at, 'consumed_at stamped once the notice was delivered');
      assert.equal(row.hide_at, '', 'a delivered notice is not a READ -- nothing is scheduled yet');
      assert.ok(f.sessions.has(f.id));
      // The lead actually reads the report: the read signal arms the hide.
      const terminalAtMs = Date.parse(row.terminal_at);
      bindCold.markLeadSeen(f.db, f.id, { atMs: terminalAtMs });
      S.delegateWorker.rearmRetention(f.id, { now: () => terminalAtMs });
      t.mock.timers.tick(S.delegateWorker.AUTO_CLEAR_AFTER_MS);
      await bindCold.flushMicrotasks();
      assert.equal(f.sessions.has(f.id), false, 'hidden once the read-armed retirement timer fires');
      workerNotices._resetForTest();
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

test('a delivered notice for a failed worker stamps acknowledged_at; an abandoned notice stamps nothing', async (t) => {
  const workerNotices = require('../../../lib/session-create/worker-notices');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const f = bindCold.setupToldFixture(dataDir, { status: 'failed' });
      f.session._exitCode = 1;
      S.delegateWorker.retireWorkerOnExit(f.session, { now: () => 1_700_000_000_000 });
      assert.notEqual(f.db.getWorkerSession(f.id).terminal_status, 'report_ready');
      workerNotices._resetForTest();
      workerNotices.enqueueNotice(f.receipt);
      const abandoned = workerNotices.drainNotices('lead-told', { now: f.receipt.at_ms + 1, dbModule: f.db, delegateWorker: S.delegateWorker });
      abandoned.abandon();
      abandoned.commit(); // settled: no-op
      await S.nextImmediate();
      let row = f.db.getWorkerSession(f.id);
      assert.equal(row.acknowledged_at, '');
      assert.equal(row.consumed_at, '');
      const again = workerNotices.drainNotices('lead-told', { now: f.receipt.at_ms + 2, dbModule: f.db, delegateWorker: S.delegateWorker });
      assert.equal(again.notices.length, 1, 'abandoned notice is re-offered');
      again.commit();
      await S.nextImmediate();
      row = f.db.getWorkerSession(f.id);
      assert.ok(row.acknowledged_at, 'acknowledged_at stamped');
      assert.equal(row.consumed_at, '');
      workerNotices._resetForTest();
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

test('the drain itself touches no DB; only the deferred commit does', async () => {
  const workerNotices = require('../../../lib/session-create/worker-notices');
  workerNotices._resetForTest();
  workerNotices.enqueueNotice({ receipt_id: 'r-spy', kind: 'terminal', worker_id: 'w-spy', parent_ctm_session_id: 'lead-spy', at_ms: Date.now(), evidence: { status: 'failed' } });
  let calls = 0;
  const spy = new Proxy({}, { get: () => () => { calls += 1; return null; } });
  const drained = workerNotices.drainNotices('lead-spy', { now: Date.now(), dbModule: spy });
  assert.equal(drained.notices.length, 1);
  assert.equal(calls, 0, 'no DB call on the request path');
  drained.abandon();
  workerNotices._resetForTest();
});

test('hideTerminalWorkersOfLead hides terminal workers of that lead at once; live workers, other leads, and a closing worker are untouched', async (t) => {
  const { hideTerminalWorkersOfLead } = require('../../../lib/session-create/worker-lead-close');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const db = bindCold.makeFakeDb();
      const sessions = new Map();
      const mk = (parent, terminal) => {
        const id = crypto.randomUUID();
        db.insertWorkerSession({ ctm_session_id: id, parent_ctm_session_id: parent });
        if (terminal) db.updateWorkerSession(id, { terminal_at: new Date().toISOString(), terminal_status: 'report_ready' });
        const s = bindCold.makeWorkerSession(); s.id = id; sessions.set(id, s);
        return id;
      };
      const doneA = mk('lead-1', true), doneB = mk('lead-1', true), live = mk('lead-1', false), other = mk('lead-2', true);
      const destroyCalls = [];
      S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls }));
      assert.equal(await hideTerminalWorkersOfLead(doneA, { dbModule: db, retireWorkerLater: S.delegateWorker.retireWorkerLater }), 0, 'closing a worker hides nothing');
      const n = await hideTerminalWorkersOfLead('lead-1', { dbModule: db, retireWorkerLater: S.delegateWorker.retireWorkerLater });
      assert.equal(n, 2);
      t.mock.timers.tick(1);
      await bindCold.flushMicrotasks();
      assert.deepEqual(destroyCalls.map((c) => c.id).sort(), [doneA, doneB].sort());
      assert.ok(db.getWorkerSession(doneA).hidden_at && db.getWorkerSession(doneB).hidden_at);
      assert.equal(db.getWorkerSession(live).hidden_at, '');
      assert.equal(db.getWorkerSession(live).parent_ctm_session_id, 'lead-1');
      assert.equal(db.getWorkerSession(other).hidden_at, '');
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

test('only the user-close handler calls the lead-close hide (restart/shutdown teardown never does)', () => {
  const src = require('../../helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const hits = [...src.matchAll(/scheduleHideTerminalWorkersOfLead\(/g)];
  assert.equal(hits.length, 1);
  const start = src.indexOf('async function handleKillAsync(');
  const end = src.indexOf('\nfunction ', start + 10);
  assert.ok(hits[0].index > start && hits[0].index < end, 'the single call sits inside handleKillAsync');
  for (const f of ['delegate-worker.js', 'worker-notices.js']) assert.ok(!fs.readFileSync(path.join(S.__dirname, '..', 'lib', 'session-create', f), 'utf8').includes('hideTerminalWorkersOfLead'), f);
});

// ---- The clamped, self-re-arming long-delay timer retireWorkerLater arms ----
// Node fires a setTimeout whose delay exceeds 2^31-1 after ~1 ms (TimeoutOverflowWarning),
// so a hide_at past ~24.8 days hid the worker immediately; the first fix's one-shot
// re-arm then hid at ~49.6 days for a 60-day target (hop 2's uncapped remainder
// overflowed to 1 ms). clamped-timer.js owns every hop; these drive the REAL
// t.mock.timers arms, so every "+60 days" below is a real (mocked) timer firing.
{ const __split_t = require('../../../lib/session-create/clamped-timer'); S.MAX_TIMER_MS = __split_t.MAX_TIMER_MS; S.armAt = __split_t.armAt; }
S.CLAMP_DAY_MS = 24 * 60 * 60 * 1000;

// A 30-day target arms with delay EXACTLY 2^31-1 (never the raw overflow-prone
// 30-day value Node would coerce to 1 ms) and does not fire at +1 s.
test('armAt(now + 30 days) arms with delay exactly 2^31-1 and does not fire at +1s', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const realSetTimeout = globalThis.setTimeout;
  const delays = [];
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
    delays.push(delay);
    return realSetTimeout(fn, delay, ...rest);
  });
  let fakeNow = 1_700_000_000_000;
  const fired = [];
  S.armAt(fakeNow + 30 * S.CLAMP_DAY_MS, {
    now: () => fakeNow,
    fire: () => { fired.push(fakeNow); },
    onArm: () => {},
  });
  assert.equal(delays.length, 1, 'exactly one underlying timer is armed synchronously');
  assert.equal(delays[0], S.MAX_TIMER_MS, 'the 30-day wait is clamped to 2^31-1, not overflowed to 1 ms');
  t.mock.timers.tick(1000);
  assert.equal(fired.length, 0, 'fire() is not called at +1 s');
  assert.equal(delays.length, 1, 'the clamped hop has not fired yet, so no re-arm exists');
});

// A 60-day target crosses three hops (24.8 d, 24.8 d, remainder), never fires
// before the full 60 days, and fires EXACTLY once.
test('a 60-day target fires exactly once, never early, with onArm called 3 times', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let fakeNow = 1_700_000_000_000;
  const fireCalls = [];
  const onArmCalls = [];
  const returned = S.armAt(fakeNow + 60 * S.CLAMP_DAY_MS, {
    now: () => fakeNow,
    fire: () => { fireCalls.push(fakeNow); },
    onArm: (timer) => { onArmCalls.push(timer); },
  });
  assert.equal(returned, null, 'the handle travels through onArm, not the return value');
  assert.equal(onArmCalls.length, 1, 'the first arm is reported synchronously');

  // Hop 1: 2^31-1 ~= 24.8 days -- still ~35 days short of the target.
  t.mock.timers.tick(S.MAX_TIMER_MS);
  assert.equal(fireCalls.length, 0, 'never fires at the first clamped hop (~24.8 d)');
  assert.equal(onArmCalls.length, 2, 'the first clamped hop re-arms');

  // Hop 2: another 2^31-1 -- lands at ~49.6 days; this is where the buggy one-shot
  // re-arm hid (its uncapped ~10.4-day remainder overflowed to 1 ms and fired early).
  t.mock.timers.tick(S.MAX_TIMER_MS);
  assert.equal(fireCalls.length, 0, 'never fires at ~49.6 days, where the one-shot re-arm did');
  assert.equal(onArmCalls.length, 3, 'the second clamped hop re-arms (60 d needs 3 hops)');

  // Everything before the exact 60-day mark: still nothing. After the two clamped hops
  // (2 * 2^31-1 ~= 49.6 d) the remaining wait is exactly 60 d - 2 * MAX_TIMER_MS.
  t.mock.timers.tick(60 * S.CLAMP_DAY_MS - 2 * S.MAX_TIMER_MS - 1);
  assert.equal(fireCalls.length, 0, 'never fires even 1 ms before the 60-day target');

  // The exact remainder: fires exactly once, and only now.
  t.mock.timers.tick(1);
  assert.equal(fireCalls.length, 1, 'fires exactly once, at/after the 60-day target');
  assert.equal(onArmCalls.length, 3, 'no fourth arm -- the target was reached');

  t.mock.timers.tick(5 * S.CLAMP_DAY_MS);
  assert.equal(fireCalls.length, 1, 'fire() is never re-fired after the target');
  assert.equal(onArmCalls.length, 3, 'onArm was called exactly 3 times: 24.8 d, 24.8 d, remainder');
});

// companion: a target INSIDE the clamp range needs one arm, no re-arm.
test('a target inside the clamp range fires once with a single arm and no re-arm', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let fakeNow = 1_700_000_000_000;
  const fireCalls = [];
  const onArmCalls = [];
  S.armAt(fakeNow + 60_000, {
    now: () => fakeNow,
    fire: () => { fireCalls.push(fakeNow); },
    onArm: (timer) => { onArmCalls.push(timer); },
  });
  assert.equal(onArmCalls.length, 1);
  t.mock.timers.tick(59_999);
  assert.equal(fireCalls.length, 0);
  t.mock.timers.tick(1);
  assert.equal(fireCalls.length, 1);
  assert.equal(onArmCalls.length, 1, 'no clamp, no re-arm');
});

// End-to-end through the production caller: retireWorkerLater persists hide_at once and
// arms through armAt, so a 30-day retention hides the worker at the 30-day mark (never
// at the ~1 ms the raw 30-day delay would have coerced to).
test('retireWorkerLater hides a 30-day retention at the 30-day mark, not immediately', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const id = crypto.randomUUID();
      const db = bindCold.makeFakeDb();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth' });
      const sessions = new Map([[id, Object.assign(bindCold.makeWorkerSession(), { id })]]);
      const destroyCalls = [];
      S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls }));
      const fakeNow = 1_700_000_000_000;
      const now = () => fakeNow;
      S.delegateWorker.retireWorkerLater(id, { hideAtMs: fakeNow + 30 * S.CLAMP_DAY_MS, now });
      const row = db.getWorkerSession(id);
      assert.equal(Date.parse(row.hide_at), fakeNow + 30 * S.CLAMP_DAY_MS, 'hide_at is persisted exactly once, at the target');

      t.mock.timers.tick(1000);
      assert.equal(destroyCalls.length, 0, 'the 30-day wait does not hide at +1 s (the overflow bug)');
      await bindCold.flushMicrotasks();
      assert.equal(sessions.has(id), true, 'the worker is still live at +1 s');

      // Cross every clamped hop; nothing may hide before the full 30 days. 30 d needs
      // two hops: 2^31-1 (~24.8 d) then the exact ~5.15-day remainder.
      t.mock.timers.tick(S.MAX_TIMER_MS);
      await bindCold.flushMicrotasks();
      assert.equal(destroyCalls.length, 0, 'no hide at the first clamped hop');
      t.mock.timers.tick(30 * S.CLAMP_DAY_MS - S.MAX_TIMER_MS - 1);
      await bindCold.flushMicrotasks();
      assert.equal(destroyCalls.length, 0, 'no hide 1 ms before the 30-day mark');

      t.mock.timers.tick(1);
      await bindCold.flushMicrotasks();
      assert.equal(destroyCalls.length, 1, 'hides exactly once at the 30-day mark');
      assert.equal(destroyCalls[0].reason, 'worker-retired');
      assert.ok(db.getWorkerSession(id).hidden_at, 'hidden_at stamped once the hide fired');
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

// The exact mechanism of the OLD bug, pinned against armAt: the buggy one-shot re-arm's
// second hop carried the uncapped ~10.4-day remainder (5,184,000,000 - 2,147,483,647 ms),
// which Node overflowed to 1 ms and fired. armAt clamps every hop, including that one.
test('every hop of a 60-day target is clamped, never overflowed to 1 ms', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const realSetTimeout = globalThis.setTimeout;
  const delays = [];
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
    delays.push(delay);
    return realSetTimeout(fn, delay, ...rest);
  });
  const fakeNow = 1_700_000_000_000;
  const fired = [];
  S.armAt(fakeNow + 60 * S.CLAMP_DAY_MS, {
    now: () => fakeNow,
    fire: () => { fired.push(fakeNow); },
    onArm: () => {},
  });
  assert.equal(delays[0], S.MAX_TIMER_MS, 'hop 1 is clamped');
  t.mock.timers.tick(S.MAX_TIMER_MS); // hop 1 fires, hop 2 arms
  assert.equal(delays.length, 2, 'the second hop arms');
  assert.equal(delays[1], S.MAX_TIMER_MS, 'hop 2 is clamped too (the remainder still exceeds it)');
  t.mock.timers.tick(S.MAX_TIMER_MS); // hop 2 fires, hop 3 arms
  assert.equal(delays.length, 3, 'the third hop arms');
  // 60 d - 2 * (2^31-1): the final ~10.3-day remainder, armed exactly and inside range.
  assert.equal(delays[2], 60 * S.CLAMP_DAY_MS - 2 * S.MAX_TIMER_MS, 'the remainder is armed exactly, never overflowed to 1 ms');
  assert.ok(delays[2] < S.MAX_TIMER_MS, 'the remainder hop is inside the clamp range');
  assert.equal(fired.length, 0, 'nothing fires while arming');
  t.mock.timers.tick(60 * S.CLAMP_DAY_MS - 2 * S.MAX_TIMER_MS);
  assert.equal(fired.length, 1, 'fires exactly at the 60-day mark');
});

// Boundary + contract guards: already-due targets fire immediately without arming; bad
// inputs arm nothing and never throw.
test('armAt boundary and contract guards', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const realSetTimeout = globalThis.setTimeout;
  const arms = [];
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
    arms.push(delay);
    return realSetTimeout(fn, delay, ...rest);
  });
  const fakeNow = 1_700_000_000_000;
  const fired = [];
  const onArms = [];
  const opts = () => ({ now: () => fakeNow, fire: () => { fired.push(1); }, onArm: (tm) => { onArms.push(tm); } });
  S.armAt(fakeNow, opts()); // exactly now
  S.armAt(fakeNow - 5000, opts()); // already past
  assert.equal(fired.length, 0, 'an already-due target never fires synchronously');
  assert.equal(onArms.length, 2, 'an already-due target still arms one timer, so the caller map entry exists');
  assert.deepEqual(arms, [0, 0], 'the already-due timers are 0 ms');
  t.mock.timers.tick(0);
  assert.equal(fired.length, 2, 'both already-due targets fire on the next tick');
  for (const target of [Number.NaN, Number.POSITIVE_INFINITY, 'not-a-number', null, undefined]) {
    assert.doesNotThrow(() => S.armAt(target, opts()));
  }
  assert.doesNotThrow(() => S.armAt(fakeNow + 1000, { now: () => fakeNow }), 'a missing fire callback arms nothing');
  t.mock.timers.tick(10 * S.CLAMP_DAY_MS);
  assert.equal(fired.length, 2, 'nothing else fired');
  assert.equal(onArms.length, 2, 'nothing was armed for any rejected input');
  assert.deepEqual(arms, [0, 0], 'no underlying setTimeout was ever created for a rejected input');
});

// The unref contract: every underlying timer is unref'd so an armed-but-pending
// retirement never keeps the process alive (the old code unref'd each timer by hand).
// armAt unrefs the handle synchronously, BEFORE onArm sees it, so the count is asserted
// through a wrapper installed on the timer globals before arming (a t.mock.method on the
// already-created handle would only see calls made after it was installed).
test('every underlying timer handle is unref-ed', async (t) => {
  const realSetTimeout = globalThis.setTimeout;
  const unrefSpies = [];
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
    const handle = realSetTimeout(fn, delay, ...rest);
    if (handle && typeof handle.unref === 'function') {
      const spy = t.mock.method(handle, 'unref', () => {});
      unrefSpies.push(spy);
    }
    return handle;
  });
  const fakeNow = 1_700_000_000_000;
  const handles = [];
  S.armAt(fakeNow + 200, {
    now: () => fakeNow,
    fire: () => {},
    onArm: (timer) => { handles.push(timer); },
  });
  assert.equal(unrefSpies.length, 1, 'exactly one underlying timer was created');
  assert.equal(unrefSpies[0].mock.callCount(), 1, 'the first arm was unref-ed exactly once');
  await new Promise((resolve) => realSetTimeout(resolve, 250));
  assert.equal(handles.length, 1, 'no re-arm was needed for a short target');
});

test('retireLostWorker never stamps a row born or continued in this process (race with createSession registration)', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const db = bindCold.makeFakeDb();
    S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions: new Map(), destroyCalls: [] }));
    const boot = Date.parse('2026-10-09T12:00:00.000Z');
    const mk = (extra) => { const id = crypto.randomUUID(); db.insertWorkerSession({ ctm_session_id: id, route_alias: 'route-race', ...extra }); return id; };
    const born = mk({ created_at: '2026-10-09T12:00:05.000Z' });
    const continued = mk({ created_at: '2026-10-09T11:00:00.000Z', generation: 2, runtime_json: JSON.stringify({ continuations: [{ generation: 1, receivedAt: '2026-10-09T11:05:00.000Z' }, { generation: 2, receivedAt: '2026-10-09T12:00:07.000Z' }] }) });
    const stale = mk({ created_at: '2026-10-09T11:00:00.000Z', generation: 2, runtime_json: JSON.stringify({ continuations: [{ generation: 2, receivedAt: '2026-10-09T11:30:00.000Z' }] }) });
    const junk = mk({ created_at: '2026-10-09T11:00:00.000Z', runtime_json: '{not json' });
    assert.equal(S.delegateWorker.retireLostWorker(db.getWorkerSession(born), { bootStartedAtMs: boot }), false);
    assert.equal(S.delegateWorker.retireLostWorker(db.getWorkerSession(continued), { bootStartedAtMs: boot }), false);
    assert.equal(db.getWorkerSession(born).terminal_at, '');
    assert.equal(db.getWorkerSession(continued).terminal_at, '');
    assert.equal(S.delegateWorker.retireLostWorker(db.getWorkerSession(stale), { bootStartedAtMs: boot }), true);
    assert.equal(JSON.parse(db.getWorkerSession(stale).failure_json).code, 'ctm_restarted');
    assert.equal(S.delegateWorker.retireLostWorker(db.getWorkerSession(junk), { bootStartedAtMs: boot }), true, 'invalid runtime_json tolerated');
  });
  S.delegateWorker._resetRetentionTimersForTest();
  S.admission._reset();
});

for (const [label, extra, reason, expected] of [
  ['consumed', { consumed_at: '2023-11-14T22:14:00.000Z' }, '', 'consumed'],
  ['acknowledged', { acknowledged_at: '2023-11-14T22:14:00.000Z' }, '', 'acknowledged'],
  ['fallback', {}, '', 'fallback'],
  ['user', { consumed_at: '2023-11-14T22:14:00.000Z' }, 'user', 'user'],
]) {
  test(`hide logs told=${expected} (${label}) with latencyMs from the injected clock`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const cap = bindCold.captureLogs(t);
    try {
      await bindCold.withTempDataDir(async (dataDir) => {
        const terminalAtMs = 1_700_000_000_000;
        const { id, db } = bindCold.setupTerminalWorker(dataDir, { terminalAtMs, status: label === 'fallback' ? 'failed' : 'report_ready', extra });
        const now = () => terminalAtMs + 12_345;
        S.delegateWorker.retireWorkerLater(id, { hideAtMs: terminalAtMs + 12_345, now, reason });
        t.mock.timers.tick(12_345);
        await bindCold.flushMicrotasks();
        assert.equal(cap.retention().length, 1, 'exactly one retention line per hide');
        const line = cap.retention()[0];
        assert.ok(line.includes(`id=${id.slice(0, 8)} `), line);
        assert.ok(line.includes('lead=leadlead '), line);
        assert.ok(line.includes(`status=${label === 'fallback' ? 'failed' : 'report_ready'} `), line);
        assert.ok(line.includes(` told=${expected} `), line);
        assert.ok(line.endsWith(' latencyMs=12345'), line);
        bindCold.assertHideBroadcastOnce(db);
      });
    } finally {
      S.delegateWorker._resetRetentionTimersForTest();
    }
  });
}

test('hideTerminalWorkersOfLead logs told=lead-close', async (t) => {
  const { hideTerminalWorkersOfLead } = require('../../../lib/session-create/worker-lead-close');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cap = bindCold.captureLogs(t);
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const { db } = bindCold.setupTerminalWorker(dataDir, { terminalAtMs: Date.now() - 1000, parent: 'lead-9' });
      assert.equal(await hideTerminalWorkersOfLead('lead-9', { dbModule: db, retireWorkerLater: S.delegateWorker.retireWorkerLater }), 1);
      t.mock.timers.tick(1);
      await bindCold.flushMicrotasks();
      assert.equal(cap.retention().length, 1);
      assert.ok(cap.retention()[0].includes(' told=lead-close '), cap.retention()[0]);
      bindCold.assertHideBroadcastOnce(db);
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

test('a hidden_at stamp that throws once is retried at +60s: one hidden line, one broadcast after the stamp, original reason kept', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cap = bindCold.captureLogs(t);
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const terminalAtMs = 1_700_000_000_000;
      const { id, db } = bindCold.setupTerminalWorker(dataDir, { terminalAtMs });
      db.failHiddenStamp = 1;
      const now = () => terminalAtMs + 1000;
      S.delegateWorker.retireWorkerLater(id, { hideAtMs: terminalAtMs + 1000, now, reason: 'user' });
      t.mock.timers.tick(1000);
      await bindCold.flushMicrotasks();
      assert.equal(cap.warns.filter((w) => /hidden_at stamp: boom-stamp/.test(w) && /will retry hide in 60s/.test(w)).length, 1);
      assert.equal(db.getWorkerSession(id).hidden_at, '');
      assert.deepEqual(db.events, [], 'no broadcast for the failed attempt');
      assert.equal(cap.retention().length, 0);
      t.mock.timers.tick(60_000);
      await bindCold.flushMicrotasks();
      assert.notEqual(db.getWorkerSession(id).hidden_at, '', 'stamped on the retry');
      bindCold.assertHideBroadcastOnce(db);
      assert.equal(cap.retention().length, 1);
      assert.ok(cap.retention()[0].includes(' told=user '), cap.retention()[0]);
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

test('a hidden_at stamp that always throws stops after MAX_HIDE_ATTEMPTS: no more timers, hidden_at empty, zero broadcasts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cap = bindCold.captureLogs(t);
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const terminalAtMs = 1_700_000_000_000;
      const { id, db } = bindCold.setupTerminalWorker(dataDir, { terminalAtMs });
      db.failHiddenStamp = true;
      const now = () => terminalAtMs + 1000;
      S.delegateWorker.retireWorkerLater(id, { hideAtMs: terminalAtMs + 1000, now });
      t.mock.timers.tick(1000);
      await bindCold.flushMicrotasks();
      for (let i = 0; i < 8; i++) { t.mock.timers.tick(60_000); await bindCold.flushMicrotasks(); }
      assert.equal(cap.warns.filter((w) => /will retry hide in 60s/.test(w)).length, 4);
      assert.equal(cap.warns.filter((w) => /retries stopped/.test(w)).length, 1);
      assert.equal(db.getWorkerSession(id).hidden_at, '');
      assert.deepEqual(db.events, []);
      assert.equal(cap.retention().length, 0);
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

// The project knob still overrides the read rule's window -- a read at
// terminal_at schedules hide_at = terminal_at + retainMs (default AUTO_CLEAR_AFTER_MS = 1 h).
test('worker.retainMs from .ctm.json sets a read worker\'s window; absent key keeps the 1 h default', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { findProjectConfig } = require('../../../lib/project-config');
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-retainms-'));
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      for (const [cfg, expectMs] of [[{ worker: { retainMs: 120000 } }, 120000], [{ worker: {} }, S.delegateWorker.AUTO_CLEAR_AFTER_MS]]) {
        fs.writeFileSync(path.join(projDir, '.ctm.json'), JSON.stringify(cfg));
        assert.equal(findProjectConfig(projDir).data.worker?.retainMs, cfg.worker.retainMs);
        const id = crypto.randomUUID();
        const db = bindCold.makeFakeDb();
        db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', launch_json: JSON.stringify({ cwd: projDir }) });
        const sessions = new Map();
        const session = bindCold.makeWorkerSession(); session.id = id; session.cwd = projDir; sessions.set(id, session);
        const destroyCalls = [];
        const deps = bindCold.makeDeps({ dataDir, db, sessions, destroyCalls });
        deps.findProjectConfig = findProjectConfig;
        S.delegateWorker.configure(deps);
        const fakeNow = 1_700_000_000_000;
        const now = () => fakeNow;
        S.delegateWorker.retireWorkerOnExit(session, { now });
        const row = db.getWorkerSession(id);
        assert.equal(row.hide_at, '', 'unread -> nothing scheduled yet');
        bindCold.markLeadSeen(db, id, { atMs: fakeNow });
        S.delegateWorker.rearmRetention(id, { now });
        assert.equal(Date.parse(db.getWorkerSession(id).hide_at) - Date.parse(row.terminal_at), expectMs, 'the read arms hide_at = terminal_at + retainMs');
        t.mock.timers.tick(expectMs - 1);
        await bindCold.flushMicrotasks();
        assert.equal(destroyCalls.length, 0);
        t.mock.timers.tick(1);
        await bindCold.flushMicrotasks();
        assert.equal(destroyCalls.length, 1, `hidden at terminal + ${expectMs}`);
        S.delegateWorker._resetRetentionTimersForTest();
      }
      // `S.delegateWorker._retainMsForSession` is the ONE pure reader the native sub-agent
      // runtime resolves per lead (server/init/14.js), so both retention paths cannot drift. Purely
      // here (no DB/timer), covering the same knob plus the fallbacks the native resolver relies on.
      const resolveFor = (config) => S.delegateWorker._retainMsForSession({
        getSession: () => ({ cwd: projDir }),
        findProjectConfig: (dir) => (dir === projDir && config ? { data: config } : null),
      }, 'unused');
      const defaultMs = S.delegateWorker.AUTO_CLEAR_AFTER_MS;
      assert.equal(resolveFor({ worker: { retainMs: 120000 } }), 120000, 'the shared resolver reads worker.retainMs');
      assert.equal(resolveFor({ worker: {} }), defaultMs, 'no override -> the 1 h default');
      assert.equal(resolveFor(null), defaultMs, 'no project config -> the 1 h default');
      assert.equal(resolveFor({ worker: { retainMs: -5 } }), defaultMs, 'a non-positive value is ignored');
    });
  } finally {
    fs.rmSync(projDir, { recursive: true, force: true });
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

// The payload carries `workerTerminal` for workers only, from the real
// server.js cold-read block + the real markWorkerTerminal; no _sessionPayload harness exists
// in this tier, so the object-literal spread is pinned by source text.
test('workerTerminal is false before markWorkerTerminal, true after, true for a terminal-row cold read, absent for non-workers', async () => {
  const serverSrc = require('../../helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const startMarker = '  if (s._surfacePreferenceLoaded !== true && allowColdRead) {';
  const endMarker = '  const workerFailure = s._workerFailure || null;';
  const startIdx = serverSrc.indexOf(startMarker);
  const endIdx = serverSrc.indexOf(endMarker, startIdx);
  assert.ok(startIdx >= 0 && endIdx > startIdx);
  const spread = "...(s.agentRole === 'worker' ? { workerTerminal: !!s._workerTerminalAt, worker_route_decision: s._workerRouteDecision || null } : {}),";
  assert.equal(serverSrc.split(spread).length, 2, 'payload object carries the workerTerminal spread exactly once');
  // eslint-disable-next-line no-new-func -- executes the real server.js text, not a copy.
  const compute = bindCold.bindColdMarkers(new Function('s', 'allowColdRead', 'dbModule', 'loadWorkerColdMarkers', '_stampWorkerRouteDecision',
    `${serverSrc.slice(startIdx, endIdx + endMarker.length)}\nreturn { ${spread} };`), serverSrc);
  await bindCold.withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth' });
    const dbModule = { getSessionSurfacePreference() { return null; }, getWorkerSession: (w) => db.getWorkerSession(w) };
    const session = { agentRole: 'worker', id };
    S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions: new Map([[id, session]]), destroyCalls: [] }));
    assert.equal(compute(session, true, dbModule).workerTerminal, false);
    S.delegateWorker.markWorkerTerminal(id, { terminalStatus: 'failed', failure: null, now: () => 1_700_000_000_000 });
    assert.equal(session._workerTerminalAt, db.getWorkerSession(id).terminal_at);
    assert.equal(compute(session, true, dbModule).workerTerminal, true);
    // A cold placeholder with no stamped marker reads the terminal row.
    const cold = { agentRole: 'worker', id };
    assert.equal(compute(cold, true, dbModule).workerTerminal, true);
    assert.equal(cold._workerTerminalAt, db.getWorkerSession(id).terminal_at);
    assert.equal('workerTerminal' in compute({ id: 'plain' }, true, dbModule), false, 'non-worker payloads carry no key');
  });
});

test('releaseAdmissionOnExit feeds the polled proxy Retry-After into the route hold', () => {
  S.admission._reset();
  const realNow = Date.now;
  const t0 = realNow();
  Date.now = () => t0;
  try {
    const session = {
      agentRole: 'worker', _workerAlias: 'route-ra',
      _workerTurnCounter: { terminal: { ok: false, http_status: 429, subtype: 'api_retry', message: 'rate limited', code: '' } },
      _workerLastThrottle: { at: t0 - 5000, retryAfterMs: 20000 },
    };
    S.delegateWorker.releaseAdmissionOnExit(session, 1);
    const decision = S.admission.admit('route-ra', { now: () => t0 });
    assert.equal(decision.ok, false);
    assert.equal(decision.reason, 'provider_retry_after');
    assert.equal(decision.retry_after_ms, 15000);
  } finally {
    Date.now = realNow;
    S.admission._reset();
  }
});

test('a 429 ending with no polled throttle reads the proxy budget once, bounded, and the Retry-After reaches the hold', async () => {
  const realNow = Date.now;
  const t0 = realNow();
  Date.now = () => t0;
  const mk = (alias, getWorkerBudget) => ({
    agentRole: 'worker', _workerAlias: alias, id: `id-${alias}`, _workerGeneration: 2,
    _workerTurnCounter: { terminal: { ok: false, http_status: 429, subtype: 'api_retry', message: 'rate limited', code: '' } },
    _workerLastThrottle: null, getWorkerBudget,
  });
  try {
    // 1. the snapshot carries the Retry-After
    S.admission._reset();
    let calls = 0; let seen = null;
    S.delegateWorker.configure({ oauthProxySupervisor: { getWorkerBudget: async (id, gen) => { calls += 1; seen = [id, gen]; return { budget: { lastThrottle: { at: t0 - 3000, retryAfterMs: 20000 } } }; } } });
    const s1 = mk('f2-a');
    await S.delegateWorker.releaseAdmissionOnExit(s1, 1);
    await S.delegateWorker.releaseAdmissionOnExit(s1, 1); // idempotent: second call is a no-op
    assert.equal(calls, 1);
    assert.deepEqual(seen, ['id-f2-a', 2]);
    const d = S.admission.admit('f2-a', { now: () => t0 });
    assert.equal(d.ok, false);
    assert.equal(d.reason, 'provider_retry_after');
    assert.ok(Math.abs(d.retry_after_ms - 17000) <= 100, String(d.retry_after_ms));
    assert.equal(S.admission.snapshot({ now: () => t0 })['f2-a'].recent_throttles, 1, 'onWorkerEnd ran exactly once');
    // 2. a read that never resolves times out and the cached (null) horizon is used
    S.admission._reset();
    S.delegateWorker.configure({ oauthProxySupervisor: { getWorkerBudget: () => new Promise(() => {}) } });
    await S.delegateWorker.releaseAdmissionOnExit(mk('f2-b'), 1, { budgetTimeoutMs: 20 });
    await S.delegateWorker.releaseAdmissionOnExit(mk('f2-b'), 1, { budgetTimeoutMs: 20 });
    const d2 = S.admission.admit('f2-b', { now: () => t0 });
    assert.equal(d2.ok, false);
    assert.equal(d2.reason, 'recent_429s');
  } finally {
    Date.now = realNow;
    S.delegateWorker.configure({});
    S.admission._reset();
  }
});

// ---- Retry-After/route-waiter tests, folded in here rather than a new tests/ file (test-file-count ceiling) ----
{
const { describe, it } = require('node:test');





const { parseRetryAfterMs } = require('../../../lib/model-proxy/retry-after');
const { createRequestBudget } = require('../../../lib/model-proxy/request-budget');
const { createRequestBudgetStore } = require('../../../lib/model-proxy/request-budget-store');
const { computeExitFailure } = require('../../../lib/session-create/worker-observability');


describe('parseRetryAfterMs', () => {
  const now = Date.UTC(2026, 9, 10, 12, 0, 0);
  it('delay-seconds', () => {
    assert.equal(parseRetryAfterMs('20', now), 20000);
    assert.equal(parseRetryAfterMs(' 7 ', now), 7000);
    assert.equal(parseRetryAfterMs('0', now), 0);
  });
  it('absent, negative, and garbage read as null', () => {
    for (const v of ['-3', 'abc', undefined, null, '', '   ', 5, {}]) assert.equal(parseRetryAfterMs(v, now), null, String(v));
  });
  it('arrays take the first element', () => {
    assert.equal(parseRetryAfterMs(['20', '30'], now), 20000);
  });
  it('HTTP-date is relative to now; a past date is 0', () => {
    assert.equal(parseRetryAfterMs(new Date(now + 90000).toUTCString(), now), 90000);
    assert.equal(parseRetryAfterMs(new Date(now - 90000).toUTCString(), now), 0);
  });
});

describe('the budget journals and snapshots the 429 Retry-After', () => {
  const identity = { ctmSessionId: '5e556462-5e55-450f-890c-118d9d25a8af', generation: 1, modelId: 'vendor/model-x', routeId: 'route-x', policyRevision: 'exec-profile-v1' };
  const policy = { maxProviderRequests: 8, maxOutputTokensTotal: 32768, maxConsecutiveTruncationsNoAction: 2, maxOutputTokensPerRequest: 16384, deadlineMs: 60000 };
  async function durable(store) {
    return createRequestBudget({ identity, policy, store, records: await store.read(), storageError: false });
  }
  const gen = { ...identity, endpoint: 'generation', requestedMaxOutput: 100, routeMaxOutput: 100 };

  it('appends retryAfterMs, snapshots lastThrottle, restores it on replay; an older record without the field stays valid', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retry-after-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = createRequestBudgetStore({ identity, dataDir: dir });
    const budget = await durable(store);
    assert.equal(budget.snapshot().lastThrottle, null);
    const a = await budget.admit(gen);
    await budget.complete(a.requestId, { status: 429, stop: 'unknown', streamIntegrity: 'complete', retryAfterMs: 20000 });
    const lines = fs.readFileSync(store.filePath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const rec = lines.find((r) => r.type === 'complete');
    assert.equal(rec.retryAfterMs, 20000);
    const snap = budget.snapshot();
    assert.deepEqual(snap.lastThrottle, { at: rec.at, retryAfterMs: 20000 });
    assert.equal(snap.lastRequest.retryAfterMs, 20000);

    const replayed = await durable(createRequestBudgetStore({ identity, dataDir: dir }));
    assert.deepEqual(replayed.snapshot().lastThrottle, { at: rec.at, retryAfterMs: 20000 });

    // A 429 without the header: null; and a journal line from before the field existed still validates.
    const b = await budget.admit(gen);
    await budget.complete(b.requestId, { status: 429, stop: 'unknown', streamIntegrity: 'complete' });
    assert.equal(budget.snapshot().lastThrottle.retryAfterMs, null);
    const stripped = fs.readFileSync(store.filePath, 'utf8').trim().split('\n').map((l) => { const r = JSON.parse(l); delete r.retryAfterMs; return JSON.stringify(r); });
    fs.writeFileSync(store.filePath, stripped.join('\n') + '\n');
    const legacy = await createRequestBudgetStore({ identity, dataDir: dir }).read();
    assert.equal(legacy.filter((r) => r.type === 'complete').length, 2);
  });

  it('a 200 completion never sets lastThrottle; an invalid retryAfterMs is journaled as null', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retry-after-ok-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = createRequestBudgetStore({ identity, dataDir: dir });
    const budget = await durable(store);
    const a = await budget.admit(gen);
    await budget.complete(a.requestId, { status: 200, stop: 'end_turn', streamIntegrity: 'complete', usage: { output_tokens: 1 }, retryAfterMs: -5 });
    assert.equal(budget.snapshot().lastThrottle, null);
    const rec = fs.readFileSync(store.filePath, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((r) => r.type === 'complete');
    assert.equal(rec.retryAfterMs, null);
  });
});

describe('computeExitFailure carries the remaining Retry-After into the admission hold', () => {
  const now = 1_000_000_000;
  const terminal = { ok: false, http_status: 429, subtype: 'api_retry', message: 'rate limited', code: '' };
  it('subtracts elapsed time; ignores a stale throttle', () => {
    const f = computeExitFailure({ terminal, exitCode: 1, lastThrottle: { at: now - 5000, retryAfterMs: 20000 }, now: () => now });
    assert.equal(f.class, 'transient');
    assert.equal(f.http_status, 429);
    assert.equal(f.retry_after_ms, 15000);
    const stale = computeExitFailure({ terminal, exitCode: 1, lastThrottle: { at: now - 130000, retryAfterMs: 20000 }, now: () => now });
    assert.equal(stale.retry_after_ms, null);
    const none = computeExitFailure({ terminal, exitCode: 1, now: () => now });
    assert.equal(none.retry_after_ms, null);
  });
  it('non-429 terminals ignore the throttle', () => {
    const f = computeExitFailure({ terminal: { ...terminal, http_status: 500 }, exitCode: 1, lastThrottle: { at: now - 1000, retryAfterMs: 20000 }, now: () => now });
    assert.equal(f.retry_after_ms, null);
  });
  it('onWorkerEnd then admit refuses with provider_retry_after near the carried horizon', () => {
    S.admission._reset();
    const failure = computeExitFailure({ terminal, exitCode: 1, lastThrottle: { at: now - 5000, retryAfterMs: 20000 }, now: () => now });
    S.admission.onWorkerEnd('a', failure, { now: () => now });
    const decision = S.admission.admit('a', { now: () => now });
    assert.equal(decision.ok, false);
    assert.equal(decision.reason, 'provider_retry_after');
    assert.equal(decision.retry_after_ms, 15000);
    S.admission._reset();
  });
});
}

// ---- Route-waiter tests, folded in here (test-file-count ceiling) ----
{
const { describe, it, afterEach } = require('node:test');
describe('waitForRouteClear', () => {
  const obs = require('../../../lib/session-create/worker-observability');
  const { emitHumanSubmit } = require('../../../lib/session-create/human-input-events');
  afterEach(() => { S.admission._reset(); obs._resetRouteSubscriptionsForTest(); });
  const capturedTimerDelays = () => {
    const real = global.setTimeout;
    const delays = [];
    global.setTimeout = (fn, ms, ...rest) => { delays.push(ms); return real(fn, ms, ...rest); };
    return { delays, restore: () => { global.setTimeout = real; } };
  };

  it('an unheld route resolves at once with route_clear and registers nothing', async () => {
    const before = obs.waiterCount();
    const handle = obs.waitForRouteClear({ alias: 'A', leadId: 'lead-1', waitMs: 5000, admission: S.admission });
    assert.deepEqual(await handle.promise, { why: 'route_clear', workerId: null });
    assert.equal(obs.waiterCount(), before);
    assert.equal(S.admission.snapshot().A, undefined, 'a wait never creates or counts a refusal');
  });

  it('a held route parks with timer min(wait_ms, remaining hold) and wakes on onChange after the hold clears', async () => {
    S.admission.onWorkerEnd('A', { class: 'transient', http_status: 429, retry_after_ms: 60000 });
    const cap = capturedTimerDelays();
    let handle;
    try { handle = obs.waitForRouteClear({ alias: 'A', leadId: 'lead-1', waitMs: 600000, admission: S.admission }); } finally { cap.restore(); }
    assert.equal(cap.delays.length, 1);
    assert.ok(cap.delays[0] > 0 && cap.delays[0] <= 60001, `timer is bounded by the remaining hold (+1 ms boundary margin), got ${cap.delays[0]}`);
    assert.equal(obs.waiterCount(), 1);
    assert.equal(S.admission.snapshot().A.refusals, 0, 'parking does not count as a refusal');
    S.admission.onUpstreamReady('A'); // a probe does not clear a 429 hold: the waiter stays parked
    assert.equal(obs.waiterCount(), 1);
    handle.release();
    await handle.promise;
    assert.equal(obs.waiterCount(), 0);
  });

  it('stub admission -- timer is waitMs without a horizon, onChange after clearing wakes route_clear', async () => {
    const rows = { A: { reason: 'quota_held', throttled_until: null } };
    const listeners = new Set();
    const stub = { snapshot: () => rows, onChange: (l) => { listeners.add(l); return () => listeners.delete(l); } };
    const cap = capturedTimerDelays();
    let handle;
    try { handle = obs.waitForRouteClear({ alias: 'A', leadId: null, waitMs: 7000, admission: stub }); } finally { cap.restore(); }
    assert.deepEqual(cap.delays, [7000], 'no horizon: the timer is wait_ms');
    obs.waitForRouteClear({ alias: 'A', leadId: null, waitMs: 1, admission: stub }).release();
    assert.equal(listeners.size, 1, 'one subscription per admission module, never duplicated');
    for (const l of listeners) l('B'); // another alias: no wake
    assert.equal(obs.waiterCount(), 1);
    rows.A = { reason: null, throttled_until: null };
    for (const l of listeners) l('A');
    assert.equal((await handle.promise).why, 'route_clear');
    assert.equal(obs.waiterCount(), 0);
  });

  it('real admission and real clock -- a 40 ms Retry-After hold wakes the waiter with route_clear from its own timer', async () => {
    S.admission._reset();
    S.admission.onWorkerEnd('tA', { class: 'transient', http_status: 429, retry_after_ms: 40 });
    const handle = obs.waitForRouteClear({ alias: 'tA', leadId: 'lead', waitMs: 5000, admission: S.admission });
    assert.equal((await handle.promise).why, 'route_clear');
    assert.equal(obs.waiterCount(), 0);
  });

  it('a quota hold with no reset returns timeout at wait_ms when nothing clears it', async () => {
    const rows = { A: { reason: 'quota_held', throttled_until: null } };
    const stub = { snapshot: () => rows, onChange: () => () => {} };
    const handle = obs.waitForRouteClear({ alias: 'A', leadId: null, waitMs: 5, admission: stub });
    assert.equal((await handle.promise).why, 'timeout');
    // the real timer path decides route_clear when the hold ended without a notice
    const rows2 = { A: { reason: 'quota_held', throttled_until: null } };
    const stub2 = { snapshot: () => rows2, onChange: () => () => {} };
    const h2 = obs.waitForRouteClear({ alias: 'A', leadId: null, waitMs: 5, admission: stub2 });
    rows2.A.reason = null;
    assert.equal((await h2.promise).why, 'route_clear');
    assert.equal(obs.waiterCount(), 0);
  });

  it('real admission -- onUpstreamReady clears a quota hold and wakes the waiter', async () => {
    S.admission.onWorkerEnd('Q', { class: 'quota' });
    const handle = obs.waitForRouteClear({ alias: 'Q', leadId: null, waitMs: 600000 });
    assert.equal(obs.waiterCount(), 1);
    S.admission.onUpstreamReady('Q');
    assert.equal((await handle.promise).why, 'route_clear');
    assert.equal(obs.waiterCount(), 0);
  });

  it('a humanSubmit for the lead wakes the route waiter with user_input', async () => {
    const stub = { snapshot: () => ({ A: { reason: 'quota_held' } }), onChange: () => () => {} };
    const handle = obs.waitForRouteClear({ alias: 'A', leadId: 'lead-9', waitMs: 600000, admission: stub });
    emitHumanSubmit('someone-else');
    assert.equal(obs.waiterCount(), 1);
    emitHumanSubmit('lead-9');
    assert.equal((await handle.promise).why, 'user_input');
    assert.equal(obs.waiterCount(), 0);
  });

  it('200 waits across 20 aliases clear in random order, each resolves once, nothing remains registered', async () => {
    const rows = {};
    const listeners = new Set();
    const stub = { snapshot: () => rows, onChange: (l) => { listeners.add(l); return () => listeners.delete(l); } };
    const aliases = Array.from({ length: 20 }, (_, i) => `r${i}`);
    for (const a of aliases) rows[a] = { reason: 'provider_retry_after', throttled_until: null };
    const settled = new Map();
    const handles = [];
    for (let i = 0; i < 200; i++) {
      const alias = aliases[i % 20];
      const h = obs.waitForRouteClear({ alias, leadId: null, waitMs: 600000, admission: stub });
      h.promise.then((r) => settled.set(i, [...(settled.get(i) || []), r.why]));
      handles.push(h);
    }
    assert.equal(obs.waiterCount(), 200);
    let seed = 7;
    const order = [...aliases].sort(() => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) - 0.5);
    for (const alias of order) { rows[alias] = { reason: null }; for (const l of listeners) l(alias); }
    await new Promise((r) => setImmediate(r));
    assert.equal(settled.size, 200);
    for (const v of settled.values()) assert.deepEqual(v, ['route_clear']);
    for (const h of handles) h.release(); // idempotent after resolution
    assert.equal(obs.waiterCount(), 0);
  });
});
}