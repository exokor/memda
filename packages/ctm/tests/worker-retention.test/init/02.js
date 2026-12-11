'use strict';
const S = require('../state');
const bindCold = require('../parts/01-bind-cold');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
// @test-inputs: ../../../server.js

// The boot census no longer
// decides from `session._workerToken` alone -- it asks the model proxy whether a token entry for
// this (session, generation) is live. The boot-survivor cases below pin the RETIRE branch, so
// they inject a probe double that answers "no live token": the same verdict a dead or refused
// proxy gives (fail closed), and the verdict every one of these rows got before this change.
const NO_LIVE_PROXY = { getWorkerBudget: async () => ({ live: false }) };



// The negative half of the retry rule: only TRANSIENT lock errors are retried. A non-transient
// persistence failure (SQLITE_CORRUPT) must not arm a timer -- it reports once and stops.
test('a non-transient persistence error (SQLITE_CORRUPT) is reported once and never retried', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const id = crypto.randomUUID();
      const db = bindCold.makeFakeDb();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth', report_path: path.join(dataDir, 'worker-reports', `${id}.md`) });
      let attempts = 0, armed = 0;
      const realSetTimeout = globalThis.setTimeout;
      t.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
        armed += 1;
        return realSetTimeout(fn, delay, ...rest);
      });
      db.updateWorkerSession = () => {
        attempts += 1;
        throw Object.assign(new Error('corrupt'), { code: 'SQLITE_CORRUPT' });
      };
      S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions: new Map([[id, { agentRole: 'worker', id }]]), destroyCalls: [] }));
      S.delegateWorker.markWorkerTerminal(id, { terminalStatus: 'failed', now: () => 1_700_000_000_000 });
      assert.equal(attempts, 1, 'exactly one write attempt -- the non-transient error is not retried');
      t.mock.timers.tick(10_000);
      await bindCold.flushMicrotasks();
      assert.equal(attempts, 1, 'still exactly one write attempt after any would-be timer window');
      assert.equal(armed, 0, 'no retry timer was armed for a non-transient error');
      assert.equal(db.getWorkerSession(id).terminal_at, '', 'nothing was ever stamped');
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

test('durable stamp: a lock held past 6 attempts keeps retrying (5 s cap) until the stamp lands', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { warns, logs } = bindCold.captureTerminalStampLogs(t);
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const id = crypto.randomUUID();
      const db = bindCold.makeFakeDb();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth', report_path: path.join(dataDir, 'worker-reports', `${id}.md`) });
      const writer = bindCold.busyStampWriter(db, { failures: 12 });
      S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions: new Map([[id, { agentRole: 'worker', id }]]), destroyCalls: [] }));
      const nowMs = 1_700_000_000_000;
      S.delegateWorker.markWorkerTerminal(id, { terminalStatus: 'report_ready', now: () => nowMs });
      let row = db.getWorkerSession(id);
      assert.equal(row.terminal_at, '', 'nothing is stamped while the write lock is busy');
      assert.equal(writer.attempts, 1, 'the exit path made the first stamp attempt');
      // The old budget stopped after 6 attempts (100+200+300+400+500 ms); the new chain keeps
      // the geometric backoff up to the 5 s cap and rides long lock holds out past it.
      for (const delay of [100, 200, 300, 400, 500, 5000, 5000, 5000, 5000, 5000, 5000, 5000]) {
        t.mock.timers.tick(delay);
        await bindCold.flushMicrotasks();
      }
      row = db.getWorkerSession(id);
      assert.equal(row.terminal_at, new Date(nowMs).toISOString(), 'the terminal stamp is never dropped -- the 13th attempt lands the terminal_at it was asked with');
      assert.equal(row.terminal_status, 'report_ready');
      assert.equal(writer.attempts, 13, '12 busy stamps, then the 13th lands');
      await S.delegateWorker._terminalJournalSettled();
      assert.equal(fs.existsSync(path.join(dataDir, 'worker-reports', `${id}.terminal.json`)), true, 'the terminal sentinel exists after the 13th attempt lands');
      assert.equal(warns.filter((w) => w.includes('terminal stamp failed')).length, 0, 'a transient lock error is never reported as a failed stamp');
      assert.equal(warns.filter((w) => w.includes('still busy after 6 attempts')).length, 1, 'the 6th consecutive busy attempt logs exactly once');
      assert.equal(logs.filter((l) => l.includes(`landed for ${id} after 13 attempts in`)).length, 1, 'landing after a retry logs exactly once');
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

test('durable stamp: a row stamped by another path ends the retry chain (no further attempt, no new retry timer)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delays = bindCold.trackSetTimeoutDelays(t);
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const id = crypto.randomUUID();
      const db = bindCold.makeFakeDb();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth', report_path: path.join(dataDir, 'worker-reports', `${id}.md`) });
      const { writer, nowMs } = await bindCold.driveThreeBusyAttempts(t, db, id, dataDir, delays);
      // Another path (a racing exit, a status read) stamps the row before the parked retry fires.
      const otherStamp = new Date(nowMs - 60_000).toISOString();
      Object.assign(db.rows.get(id), { terminal_at: otherStamp, terminal_status: 'exited' });
      t.mock.timers.tick(400);
      await bindCold.flushMicrotasks();
      assert.equal(writer.attempts, 3, 'the parked retry re-read the row, found terminal_at, and wrote nothing');
      assert.equal(db.getWorkerSession(id).terminal_at, otherStamp, 'the other path\'s stamp is untouched');
      assert.deepEqual(delays.filter((d) => d <= 5000), [100, 200, 300], 'no further retry timer was armed after the tick');
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

test('durable stamp: a hidden row ends the retry chain (no further attempt, no timer at all)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delays = bindCold.trackSetTimeoutDelays(t);
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const id = crypto.randomUUID();
      const db = bindCold.makeFakeDb();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth', report_path: path.join(dataDir, 'worker-reports', `${id}.md`) });
      const { writer } = await bindCold.driveThreeBusyAttempts(t, db, id, dataDir, delays);
      // The retirement path hid the row while the retry was parked.
      db.rows.get(id).hidden_at = '2026-10-26T00:00:00.000Z';
      t.mock.timers.tick(400);
      await bindCold.flushMicrotasks();
      assert.equal(writer.attempts, 3, 'a hidden row is never stamped: the retry returns before writing');
      assert.equal(db.getWorkerSession(id).terminal_at, '', 'nothing was ever stamped');
      assert.deepEqual(delays, [100, 200, 300], 'no timer at all was armed after the tick');
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

// Meta: the whole point of the durable stamp is that no attempt budget can be outlived, and that
// the chain NEVER stacks -- exactly one timer is ever pending, however long the lock is held.
test('durable stamp: 200 busy attempts then success, never more than one pending timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const realSetTimeout = globalThis.setTimeout;
  let armed = 0, fired = 0, maxPending = 0;
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
    armed += 1;
    return realSetTimeout(() => { fired += 1; return fn(); }, delay, ...rest);
  });
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const id = crypto.randomUUID();
      const db = bindCold.makeFakeDb();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth', report_path: path.join(dataDir, 'worker-reports', `${id}.md`) });
      const writer = bindCold.busyStampWriter(db, { failures: 200 });
      S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions: new Map([[id, { agentRole: 'worker', id }]]), destroyCalls: [] }));
      const nowMs = 1_700_000_000_000;
      S.delegateWorker.markWorkerTerminal(id, { terminalStatus: 'report_ready', now: () => nowMs });
      // A mocked 5 s tick fires the one pending timer (whose delay is capped at 5 s), however
      // far into the chain it is; the loop is bounded well past the 200 failures it must cross.
      for (let i = 0; i < 1000 && writer.attempts < 201; i++) {
        t.mock.timers.tick(5000);
        await bindCold.flushMicrotasks();
        maxPending = Math.max(maxPending, armed - fired);
      }
      assert.equal(writer.attempts, 201, 'no attempt ceiling: 200 busy stamps then the 201st lands');
      assert.equal(db.getWorkerSession(id).terminal_status, 'report_ready');
      assert.equal(db.getWorkerSession(id).terminal_at, new Date(nowMs).toISOString());
      assert.equal(maxPending, 1, 'the chain never stacks: at most one timer pending at any measured moment');
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

// A destroySession that throws must not stamp hidden_at -- the session is still
// in the live map. It warns and re-arms the hide 60 s later; the retry then succeeds.
test('a throwing destroySession leaves hidden_at empty, warns, and the hide is retried at +60s', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => { warnings.push(args.join(' ')); });
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const id = crypto.randomUUID();
      const db = bindCold.makeFakeDb();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth' });
      const sessions = new Map();
      const session = bindCold.makeWorkerSession();
      session.id = id;
      sessions.set(id, session);
      let attempts = 0;
      const deps = bindCold.makeDeps({ dataDir, db, sessions, destroyCalls: [] });
      deps.destroySession = async (sid) => {
        attempts += 1;
        if (attempts === 1) throw new Error('boom-destroy');
        sessions.delete(sid);
        return true;
      };
      S.delegateWorker.configure(deps);
      const fakeNow = 1_700_000_000_000;
      const now = () => fakeNow;

      S.delegateWorker.retireWorkerLater(id, { hideAtMs: fakeNow + 1000, now });
      t.mock.timers.tick(1000);
      await bindCold.flushMicrotasks();
      assert.equal(attempts, 1);
      assert.equal(db.getWorkerSession(id).hidden_at, '', 'a failed destroy never stamps hidden_at');
      assert.deepEqual(db.events, [], 'a failed destroy broadcasts nothing');
      assert.ok(warnings.some((w) => /destroySession failed/.test(w) && /boom-destroy/.test(w)), 'warns with the error');
      assert.equal(Date.parse(db.getWorkerSession(id).hide_at), fakeNow + 60_000, 're-armed 60 s later');

      t.mock.timers.tick(60_000);
      await bindCold.flushMicrotasks();
      assert.equal(attempts, 2, 'the hide is attempted again');
      assert.notEqual(db.getWorkerSession(id).hidden_at, '', 'stamped once the destroy succeeded');
      bindCold.assertHideBroadcastOnce(db);
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

// A worker whose process survived a CTM restart cannot reach the model again (its
// proxy session died with the restart), so the boot reload retires it -- stamps the row
// terminal `failed` (transient / ctm_restarted), ends the process as an intentional close, and
// never counts an admission slot. Idempotent per session object.
test('retireSurvivingWorker ends each live survivor once (terminal failed/ctm_restarted, intentional kill, no slot), skips exited ones', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const db = bindCold.makeFakeDb();
    const sessions = new Map();
    S.delegateWorker.configure({ ...bindCold.makeDeps({ dataDir, db, sessions, destroyCalls: [] }), oauthProxySupervisor: NO_LIVE_PROXY });
    const mk = () => {
      const id = crypto.randomUUID();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'route-restore' });
      const kills = [];
      const session = { id, agentRole: 'worker', _workerAlias: 'route-restore', _exitCode: null, ptyProcess: { kill: () => kills.push(id) } };
      sessions.set(id, session);
      return { id, session, kills };
    };
    const a = mk();
    const exited = mk();
    exited.session._exitCode = 0;
    for (const w of [a, exited]) await S.delegateWorker.retireSurvivingWorker(w.session, db.getWorkerSession(w.id));
    await S.delegateWorker.retireSurvivingWorker(a.session, db.getWorkerSession(a.id)); // second boot reload
    const row = db.getWorkerSession(a.id);
    assert.equal(row.terminal_status, 'failed');
    assert.ok(row.terminal_at, 'terminal_at stamped');
    const failure = JSON.parse(row.failure_json);
    assert.equal(failure.class, 'transient');
    assert.equal(failure.code, 'ctm_restarted');
    assert.match(failure.message, /CTM restarted and the model proxy no longer holds the worker's token/);
    assert.equal(a.session._intentionalKill, true, 'ended as an intentional close so nothing relaunches it');
    assert.deepEqual(a.kills, [a.id], 'killed exactly once across two reloads');
    assert.equal(db.getWorkerSession(exited.id).terminal_at, '', 'an already-exited worker is left to its own exit path');
    assert.equal(exited.kills.length, 0);
    assert.equal(S.admission.snapshot()['route-restore'], undefined, 'no admission slot is restored for a survivor');
    // The adopted exit hook that follows the kill must not overwrite the ctm_restarted failure.
    a.session._exitCode = 143;
    S.delegateWorker.retireWorkerOnExit(a.session);
    assert.equal(JSON.parse(db.getWorkerSession(a.id).failure_json).code, 'ctm_restarted');
    // A survivor whose report file exists is stamped report_ready BEFORE the
    // process is killed -- the stamp must land while the kill can still observe it -- and the
    // exit hook that follows the kill keeps the report_ready verdict.
    const finished = mk();
    db.updateWorkerSession(finished.id, { report_path: bindCold.writeReport(dataDir, finished.id) });
    const killOrder = [];
    const realKill = finished.session.ptyProcess.kill.bind(finished.session.ptyProcess);
    finished.session.ptyProcess.kill = () => { killOrder.push({ terminal: db.getWorkerSession(finished.id).terminal_status, stamped: !!db.getWorkerSession(finished.id).terminal_at }); realKill(); };
    assert.equal(await S.delegateWorker.retireSurvivingWorker(finished.session, db.getWorkerSession(finished.id)), 'retired');
    assert.deepEqual(killOrder, [{ terminal: 'report_ready', stamped: true }], 'the row was already report_ready when killSessionProcess ran');
    assert.equal(finished.session._intentionalKill, true);
    assert.equal(finished.kills.length, 1);
    const finishedRow = db.getWorkerSession(finished.id);
    assert.equal(finishedRow.terminal_status, 'report_ready');
    assert.equal(finishedRow.failure_json, '', 'a finished survivor carries no failure');
    finished.session._exitCode = 143;
    S.delegateWorker.retireWorkerOnExit(finished.session);
    assert.equal(db.getWorkerSession(finished.id).terminal_status, 'report_ready', 'the exit hook does not overwrite the report_ready stamp');
    assert.equal(db.getWorkerSession(finished.id).failure_json, '');
  });
  S.delegateWorker._resetRetentionTimersForTest();
  S.admission._reset();
});

// CTM starts
// listening BEFORE boot restore finishes, so a worker delegated in that window has a live pty
// and looks exactly like a restart survivor. The discriminator is the model-proxy token: it is
// minted by THIS process (delegate-worker.js:556, worker-continuation.js:715), never persisted
// and never restored, so a token holder is not a survivor.
test('retireSurvivingWorker spares a session holding a token minted by this process (row stays non-terminal, no kill)', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const db = bindCold.makeFakeDb();
    const sessions = new Map();
    S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls: [] }));
    const id = crypto.randomUUID();
    db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'route-fresh' });
    const kills = [];
    const session = {
      id, agentRole: 'worker', _workerAlias: 'route-fresh', _workerToken: 'tok-minted-here',
      _exitCode: null, ptyProcess: { kill: () => kills.push(id) },
    };
    sessions.set(id, session);
    assert.equal(await S.delegateWorker.retireSurvivingWorker(session, db.getWorkerSession(id)), 'skipped', 'a token holder is not a restart survivor');
    assert.equal(kills.length, 0, 'nothing is killed');
    assert.equal(session._intentionalKill, undefined, 'no intentional-close stamp');
    assert.equal(session._survivorRetired, undefined, 'the survivor latch is untouched');
    const row = db.getWorkerSession(id);
    assert.equal(row.terminal_at, '', 'the row is left non-terminal');
    assert.equal(row.terminal_status, '', 'no terminal verdict is stamped');
  });
  S.delegateWorker._resetRetentionTimersForTest();
  S.admission._reset();
});

test('meta: 20 interleaved boot rows -> exactly the 10 tokenless survivors are retired once and 0 token holders are killed', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const db = bindCold.makeFakeDb();
    const sessions = new Map();
    S.delegateWorker.configure({ ...bindCold.makeDeps({ dataDir, db, sessions, destroyCalls: [] }), oauthProxySupervisor: NO_LIVE_PROXY });
    const kills = [];
    const holders = new Set();
    for (let i = 0; i < 20; i += 1) {
      const id = crypto.randomUUID();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: `route-${i}` });
      const session = { id, agentRole: 'worker', _workerAlias: `route-${i}`, _exitCode: null, ptyProcess: { kill: () => kills.push(id) } };
      if (i % 2 === 1) { session._workerToken = `tok-${i}`; holders.add(id); }
      sessions.set(id, session);
    }
    // The server loop's own order: dbModule.listLiveWorkerSessions(), then retire each row.
    const runBootReload = async () => {
      for (const row of db.listLiveWorkerSessions()) {
        const session = sessions.get(row.ctm_session_id);
        await S.delegateWorker.retireSurvivingWorker(session, row);
      }
    };
    await runBootReload();
    assert.equal(kills.length, 10, 'exactly one kill per tokenless survivor');
    assert.equal(kills.filter((id) => holders.has(id)).length, 0, 'no token holder is ever killed');
    const terminal = db.listLiveWorkerSessions().filter((r) => r.terminal_at).map((r) => r.ctm_session_id);
    assert.equal(terminal.length, 10, 'exactly ten rows go terminal');
    assert.equal(terminal.filter((id) => holders.has(id)).length, 0, 'no token holder row is stamped terminal');
    await runBootReload(); // a second boot reload over the same objects changes nothing
    assert.equal(kills.length, 10, 'the survivor latch makes the second pass a no-op');
    assert.equal(db.listLiveWorkerSessions().filter((r) => r.terminal_at).length, 10);
  });
  S.delegateWorker._resetRetentionTimersForTest();
  S.admission._reset();
});

// A worker THIS process delegated between listen and the startup-task snapshot is
// live (token) but was never "adopted" because it was never a survivor -- its startup task must
// be kept, not purged by the boot reconcile.
test('retireUnadoptedWorkerTasks spares a worker the isLiveHere predicate claims, retiring the rest', async () => {
  const { retireUnadoptedWorkerTasks } = require('../../../lib/session-create/hidden-worker-reconcile');
  const tasks = ['w1', 'w2', 'h1'].map((session_id) => ({ session_id }));
  const retired = [];
  const out = await retireUnadoptedWorkerTasks({
    tasks, adoptedIds: new Set(), listWorkerIds: () => ['w1', 'w2'],
    isLiveHere: (id) => id === 'w2',
    retire: async (id, label) => { retired.push([id, label]); return { retired: true }; },
    log: () => {},
  });
  assert.deepEqual(out.map((t) => t.session_id), ['w2', 'h1'], 'the live-here worker keeps its startup task');
  assert.deepEqual(retired, [['w1', 'worker-not-relaunched']], 'retire was never called for the live-here worker');
});

// The Memda backfill re-read replaces the filtered list, so a task created after
// the snapshot (and therefore after the isLiveHere filter) would re-enter the restore loop. Keep only
// ids already in the pre-re-read list, preserving `next`'s order.
test('keepKnownStartupTasks drops an id created after the snapshot and preserves the re-read order', () => {
  const { keepKnownStartupTasks } = require('../../../lib/session-create/hidden-worker-reconcile');
  const prev = [{ session_id: 'a' }, { session_id: 'b' }];
  const next = [{ session_id: 'b' }, { session_id: 'Y' }, { session_id: 'a' }, { session_id: 'Z' }];
  assert.deepEqual(keepKnownStartupTasks(prev, next).map((t) => t.session_id), ['b', 'a'], 'Y/Z never re-enter restore; next order is kept');
  assert.deepEqual(keepKnownStartupTasks([], next), [], 'an empty snapshot keeps nothing');
  assert.deepEqual(keepKnownStartupTasks(null, null), [], 'missing lists are safe');
});

test('a lost row with a report file is stamped report_ready at boot (row, sentinel, event), never ctm_restarted', async () => {
  await bindCold.withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'route-boot', report_path: bindCold.writeReport(dataDir, id) });
    const published = [];
    S.delegateWorker.configure(bindCold.makeBootDeps({ dataDir, db, sessions: new Map(), published }));
    assert.equal(S.delegateWorker.retireLostWorker(db.getWorkerSession(id)), true);
    const row = db.getWorkerSession(id);
    assert.equal(row.terminal_status, 'report_ready', 'the worker finished before the restart; the row says so');
    assert.equal(row.failure_json, '', 'a finished worker carries no failure');
    assert.ok(row.terminal_at, 'terminal_at stamped');
    await S.delegateWorker._terminalJournalSettled();
    const sentinel = bindCold.readSentinel(dataDir, id);
    assert.ok(sentinel, 'the terminal sentinel was written');
    assert.equal(sentinel.status, 'report_ready');
    assert.equal(sentinel.report_present, true);
    const terminal = published.find((event) => event.kind === 'terminal');
    assert.ok(terminal, 'a terminal event was published');
    assert.equal(terminal.evidence.status, 'report_ready');
    assert.equal(terminal.evidence.failure_class, '', 'no failure_class on a finished worker');
  });
  S.delegateWorker._resetRetentionTimersForTest();
});

test('a lost row whose journal carries a budget stop outranks its report: failed with that stop, never report_ready', async () => {
  await bindCold.withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    db.insertWorkerSession({
      ctm_session_id: id, agent: 'codex', generation: 1, route_alias: 'example-route',
      launch_json: JSON.stringify({ route: 'example-route', requestPolicy: { maxProviderRequests: 128 } }),
      runtime_json: JSON.stringify({ generation: 1, requestBudget: { generation: 1, requestCount: 128, stop: { generation: 1, kind: 'provider_request_budget', unit: 'request', limit: 128, used: 128, lease: 1, leaseCeiling: 4 } } }),
      report_path: bindCold.writeReport(dataDir, id),
    });
    const published = [];
    S.delegateWorker.configure(bindCold.makeBootDeps({ dataDir, db, sessions: new Map(), published }));
    assert.equal(S.delegateWorker.retireLostWorker(db.getWorkerSession(id)), true);
    const row = db.getWorkerSession(id);
    assert.equal(row.terminal_status, 'failed', 'the journaled stop is the outcome');
    const failure = JSON.parse(row.failure_json);
    assert.equal(failure.class, 'budget');
    assert.equal(failure.code, 'provider_request_budget');
    assert.deepEqual(failure.budget, { kind: 'provider_request_budget', limit: 128, used: 128, unit: 'request', lease: 1, lease_ceiling: 4, reason: 'no_progress' });
    const terminal = published.find((event) => event.kind === 'terminal');
    assert.ok(terminal, 'a terminal event was published');
    assert.equal(terminal.evidence.status, 'failed');
    assert.equal(terminal.evidence.failure_class, 'budget');
  });
  S.delegateWorker._resetRetentionTimersForTest();
});

test('getWorkerStatus throwing during the boot path still stamps ctm_restarted and warns once', async (t) => {
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => { warnings.push(args.join(' ')); });
  await bindCold.withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'route-boot' });
    const deps = bindCold.makeDeps({ dataDir, db, sessions: new Map(), destroyCalls: [] });
    deps.dbModule = { ...db, getAgentSessionByCtmId: () => { throw new Error('db closing'); } };
    S.delegateWorker.configure(deps);
    assert.equal(S.delegateWorker.retireLostWorker(db.getWorkerSession(id)), true);
    const row = db.getWorkerSession(id);
    assert.ok(row.terminal_at, 'never an unstamped row');
    assert.equal(row.terminal_status, 'failed');
    assert.equal(JSON.parse(row.failure_json).code, 'ctm_restarted');
    assert.equal(warnings.filter((w) => /boot terminal decision failed/.test(w)).length, 1, 'exactly one warn naming the session id');
    assert.ok(warnings.some((w) => w.includes(id)), 'the warn names the session id');
  });
  S.delegateWorker._resetRetentionTimersForTest();
});

// Abuse meta-test: boot retire is linear and total over a mixed 200-row batch.
test('meta: 200 lost rows -- 50 reports, 20 journaled budget stops, 130 neither -- all retired with the right verdicts and none unstamped', async () => {
  await bindCold.withTempDataDir(async (dataDir) => {
    const db = bindCold.makeFakeDb();
    const ids = { report: [], budget: [], neither: [] };
    for (let i = 0; i < 50; i += 1) {
      const id = crypto.randomUUID();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'route-boot', report_path: bindCold.writeReport(dataDir, id) });
      ids.report.push(id);
    }
    for (let i = 0; i < 20; i += 1) {
      const id = crypto.randomUUID();
      db.insertWorkerSession({
        ctm_session_id: id, agent: 'codex', generation: 1, route_alias: 'example-route',
        launch_json: JSON.stringify({ route: 'example-route', requestPolicy: { maxProviderRequests: 128 } }),
        runtime_json: JSON.stringify({ generation: 1, requestBudget: { generation: 1, requestCount: 128, stop: { generation: 1, kind: 'provider_request_budget', unit: 'request', limit: 128, used: 128, lease: 1, leaseCeiling: 4 } } }),
        report_path: bindCold.writeReport(dataDir, id),
      });
      ids.budget.push(id);
    }
    for (let i = 0; i < 130; i += 1) {
      const id = crypto.randomUUID();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'route-boot' });
      ids.neither.push(id);
    }
    const published = [];
    S.delegateWorker.configure(bindCold.makeBootDeps({ dataDir, db, sessions: new Map(), published }));
    const rows = db.listLiveWorkerSessions();
    assert.equal(rows.length, 200);
    let retired = 0;
    for (const row of rows) retired += S.delegateWorker.retireLostWorker(row, { bootStartedAtMs: 0 }) ? 1 : 0;
    assert.equal(retired, 200, 'every lost row is retired exactly once');
    const counts = { report_ready: 0, budget_failed: 0, ctm_restarted: 0, unstamped: 0, wrong: 0 };
    for (const id of [...ids.report, ...ids.budget, ...ids.neither]) {
      const row = db.getWorkerSession(id);
      if (!row.terminal_at) { counts.unstamped += 1; continue; }
      if (ids.report.includes(id) && row.terminal_status === 'report_ready' && row.failure_json === '') counts.report_ready += 1;
      else if (ids.budget.includes(id) && row.terminal_status === 'failed' && JSON.parse(row.failure_json).code === 'provider_request_budget') counts.budget_failed += 1;
      else if (ids.neither.includes(id) && row.terminal_status === 'failed' && JSON.parse(row.failure_json).code === 'ctm_restarted') counts.ctm_restarted += 1;
      else counts.wrong += 1;
    }
    assert.deepEqual({ report_ready: counts.report_ready, budget_failed: counts.budget_failed, ctm_restarted: counts.ctm_restarted, unstamped: counts.unstamped, wrong: counts.wrong },
      { report_ready: 50, budget_failed: 20, ctm_restarted: 130, unstamped: 0, wrong: 0 });
  });
  S.delegateWorker._resetRetentionTimersForTest();
});

test('a row with terminal_at set, or a session with no live process, is never retired at boot', async () => {
  const kills = [];
  const base = () => ({ id: crypto.randomUUID(), agentRole: 'worker', _workerAlias: 'route-boot-skip', _exitCode: null, ptyProcess: { kill: () => kills.push(1) } });
  const db = bindCold.makeFakeDb();
  S.delegateWorker.configure({ getDataDir: () => os.tmpdir(), getSession: () => null, dbModule: db, findProjectConfig: () => null, oauthProxySupervisor: NO_LIVE_PROXY });
  assert.equal(await S.delegateWorker.retireSurvivingWorker(base(), { terminal_at: '2026-09-28T00:00:00.000Z' }), 'skipped');
  assert.equal(await S.delegateWorker.retireSurvivingWorker({ ...base(), _restoreDeferred: true }, { terminal_at: '' }), 'skipped');
  assert.equal(await S.delegateWorker.retireSurvivingWorker({ ...base(), ptyProcess: null }, { terminal_at: '' }), 'skipped');
  assert.equal(await S.delegateWorker.retireSurvivingWorker({ ...base(), _exited: true }, { terminal_at: '' }), 'skipped');
  assert.equal(kills.length, 0, 'nothing killed');
});

// The ADOPTED-session PTY exit handler must retire a worker exactly like the
// create-path one. Runs the real onPtyExit head from server.js (never a copy) against the real
// delegate-worker.js, over a worker row + session standing in for a survivor of a restart.
test('an adopted worker\'s exit stamps terminal_at/terminal_status via the real adopted onPtyExit head', async () => {
  const serverSrc = require('../../helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  // The ADOPTED handler is declared `const onPtyExit = async (exitEvent) => {` and
  // destructures `{ exitCode, signal, exitSource }` on its own first line -- it no longer shares
  // the create-path handler's destructuring signature, so locate it by its own declaration (which
  // occurs exactly once) rather than by a `({ exitCode, signal, exitSource })` parameter list.
  const adoptedHead = serverSrc.indexOf('const onPtyExit = async (exitEvent) => {');
  // The worker branch now guards on BOTH bindings (`_workerToken` from this process, or
  // `_workerProxyHeld` when the boot census kept an adopted worker whose proxy token is live) and
  // routes both through delegateWorker.releaseWorkerCredential.
  const anchor = serverSrc.indexOf("if (session.agentRole === 'worker' && (session._workerToken || session._workerProxyHeld)) {", adoptedHead);
  const endMarker = '      delegateWorker.retireWorkerOnExit(session);\n      if (_isShuttingDown) return;';
  const endIdx = serverSrc.indexOf(endMarker, anchor);
  assert.ok(adoptedHead > 0 && anchor > adoptedHead && endIdx > anchor, 'adopted exit block not found in server.js -- source drifted, update the markers');
  const slice = serverSrc.slice(anchor, endIdx + endMarker.length - '\n      if (_isShuttingDown) return;'.length);
  // Prove the slice came from the ADOPTED handler, not the create-path twin (which also matches
  // the worker/non-worker anchor + retireWorkerOnExit end marker).
  assert.ok(slice.includes("reason: 'adopted-pty-exit'"), 'sliced block is not the adopted exit handler -- source drifted, update the markers');
  // The sliced head is the body of an `async` arrow (the non-worker branch awaits
  // runLeadRouteLifetimeCleanup), so it compiles only through the AsyncFunction constructor; a
  // plain `new Function` is a SyntaxError on that `await`. That branch is not taken for a worker
  // session, so the free identifiers it names (require/leadRouteCleanup/exitEvent/exitLeadOwner)
  // are never evaluated and need no stubs.
  // `signal` is bound because the sliced head really does read it (the head
  // stamps session._exitSignal alongside _exitCode), exactly like the onPtyExit closure it
  // was cut from; `exitEvent` likewise (the head stamps _exitHostClosed from it).
  const AsyncFunction = (async () => {}).constructor;
  const runHead = new AsyncFunction('session', 'exitCode', 'signal', 'exitEvent', 'oauthProxySupervisor', 'delegateWorker', slice);

  await bindCold.withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'route-adopted' });
    const session = { id, agentRole: 'worker', _workerAlias: 'route-adopted', _workerToken: 'tok', _exitCode: null };
    const sessions = new Map([[id, session]]);
    S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls: [] }));
    const revoked = [];
    const proxy = { revokeWorkerToken: (tok) => { revoked.push(tok); return Promise.resolve(); } };
    S.admission._reset();
    await runHead(session, 1, null, { code: 1, signal: null, hostClosed: true }, proxy, S.delegateWorker);
    assert.equal(session._exitHostClosed, true, 'the adopted exit head stamps a session-host loss');
    const row = db.getWorkerSession(id);
    assert.equal(row.terminal_status, 'failed');
    assert.ok(row.terminal_at, 'terminal_at stamped on the adopted exit path');
    assert.deepEqual(revoked, ['tok'], 'token revoked best-effort');
    assert.equal(S.admission.snapshot()['route-adopted'], undefined, 'no slot is touched -- a survivor never held one');
  });
  S.delegateWorker._resetRetentionTimersForTest();
});

// A destroySession that always throws is retried at most 5 times, then stops.
test('6 failing hide attempts produce exactly 5 re-arms and a final "retries stopped" warning; hidden_at stays empty', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => { warnings.push(args.join(' ')); });
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const id = crypto.randomUUID();
      const db = bindCold.makeFakeDb();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth' });
      const sessions = new Map();
      const session = bindCold.makeWorkerSession();
      session.id = id;
      sessions.set(id, session);
      let attempts = 0;
      const deps = bindCold.makeDeps({ dataDir, db, sessions, destroyCalls: [] });
      deps.destroySession = async () => { attempts += 1; throw new Error('always-fails'); };
      S.delegateWorker.configure(deps);
      const fakeNow = 1_700_000_000_000;
      const now = () => fakeNow;
      S.delegateWorker.retireWorkerLater(id, { hideAtMs: fakeNow + 1000, now });
      t.mock.timers.tick(1000);
      await bindCold.flushMicrotasks();
      for (let i = 0; i < 6; i++) { t.mock.timers.tick(60_000); await bindCold.flushMicrotasks(); }
      assert.equal(attempts, 5, 'no attempt after the fifth');
      assert.equal(warnings.filter((w) => /will retry hide/.test(w)).length, 4, 'four re-arms follow the first four failures');
      assert.equal(warnings.filter((w) => /retries stopped/.test(w)).length, 1);
      assert.equal(db.getWorkerSession(id).hidden_at, '');
      assert.deepEqual(db.events, [], 'retries that never succeed broadcast nothing');
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

test('profiled initial launch pins the exact route capability while explicit effort wins', async () => {
  S.admission._reset();
  const capability = { model_id: 'model-x', harness: 'claude-code', state: 'production', revision: 17, expires_at: '2099-01-01T00:00:00Z', generation_protocol: 'anthropic-messages', count_tokens_mode: 'unsupported', count_tokenizer: null, max_output_tokens: null, reasoning_field: null, reasoning_replay: null, effort_params: null, default_effort: 'low' };
  const details = await bindCold.createWithSession((id) => ({ id, ptyProcess: {}, _exitCode: null }), {
    captureDetails: true, workerProfile: 'implementation', route: 'route-x', model: 'model-x', effort: 'xhigh',
    providers: [{ id: 'route-x', enabled: true, routable: true, base_url: 'https://provider.test', upstream_apis: ['anthropic-messages'], worker_capabilities: [capability] }],
  });
  const recipe = JSON.parse(details.workerRow.launch_json);
  const runtime = JSON.parse(details.workerRow.runtime_json);
  assert.equal(recipe.capabilityRevision, '17');
  assert.equal(recipe.effort, 'xhigh');
  assert.equal(details.mintedOptions[0].capabilityRevision, '17');
  assert.equal(runtime.requestBudget.capabilityRevision, '17');
  S.admission._reset();
});

test('delegate start receipt is parent-linked when resolved and contains only bounded evidence', async () => {
  S.admission._reset();
  const { events, result, renderedBriefText, status } = await bindCold.createWithSession((id) => ({ id, _exitCode: null }), {
    captureDetails: true,
    // Caller door: an unresolved caller is refused at the door, so the receipt test
    // resolves its caller to the fixture's LIVE lead (parent_resolution 'live').
    parentAgentSessionId: 'lead-ctm-id',
    workerProfile: 'implementation',
    route: 'route-x',
    model: 'model-x',
    providers: [{ id: 'route-x', enabled: true, routable: true, base_url: 'https://provider.test', upstream_apis: ['anthropic-messages'], worker_capabilities: [{ model_id: 'model-x', harness: 'claude-code', state: 'production', revision: 1, expires_at: '2099-01-01T00:00:00Z', generation_protocol: 'anthropic-messages', count_tokens_mode: 'unsupported', count_tokenizer: null, max_output_tokens: null, reasoning_field: null, reasoning_replay: null, effort_params: null }] }],
    captureWorkerProgress: async () => ({ scope: 'workspace', atMs: 10, filesChanged: 1, linesAdded: null, linesRemoved: null, untrackedFiles: 1, fingerprint: 'start-hash' }),
  });
  const started = events.find((event) => event.kind === 'started');
  assert.ok(started);
  assert.equal(started.ctm_session_id, result.ctm_session_id);
  assert.equal(started.worker_id, result.ctm_session_id);
  assert.equal(started.parent_ctm_session_id, 'lead-ctm-id');
  assert.equal(started.parent_resolution, 'live');
  assert.equal(started.harness, 'claude-code');
  assert.equal(started.worker_profile, 'implementation');
  assert.equal(started.evidence.fingerprint, 'start-hash');
  assert.equal(result.harness, 'claude-code');
  assert.equal(result.worker_profile, 'implementation');
  assert.match(result.original_brief_sha256, /^[0-9a-f]{64}$/);
  assert.match(result.rendered_brief_sha256, /^[0-9a-f]{64}$/);
  assert.ok(result.rendered_brief_path);
  assert.ok(renderedBriefText.includes(result.report_path)); assert.equal(result.brief_chars, renderedBriefText.length); assert.equal(status.brief_chars, renderedBriefText.length);
  for (const forbidden of ['prompt', 'patch', 'report_text', 'env', 'auth', 'command', 'arguments']) {
    assert.equal(Object.hasOwn(started, forbidden), false, forbidden);
  }
  S.admission._reset();
});

test('delegate start receipt is reconciled after deferred worker-row insertion without republishing', async () => {
  S.admission._reset();
  const { events, result, status, deferredRowInserted } = await bindCold.createWithSession((id) => ({ id, _exitCode: null }), {
    captureDetails: true,
    deferWorkerRow: true,
    beforeDeferredInsert: (row) => {
      const runtime = JSON.parse(row.runtime_json);
      runtime.event_receipts = [{ receipt_id: 'worker:g1:terminal', kind: 'terminal', generation: 1, at_ms: 20 }];
      return { ...row, terminal_at: new Date(20).toISOString(), terminal_status: 'exited', runtime_json: JSON.stringify(runtime) };
    },
    captureWorkerProgress: async () => ({ scope: 'workspace', atMs: 25, filesChanged: 0, linesAdded: 0, linesRemoved: 0, untrackedFiles: 0, fingerprint: 'deferred-start-hash' }),
  });
  assert.equal(deferredRowInserted, true);
  const emittedStarts = events.filter((event) => event.kind === 'started');
  assert.equal(emittedStarts.length, 1, 'reconciliation persists the original event without a second publish');
  const persistedStarts = status.event_receipts.filter((event) => event.kind === 'started');
  assert.equal(persistedStarts.length, 1);
  assert.equal(persistedStarts[0].at_ms, emittedStarts[0].at_ms, 'the process-start observation time survives delayed row insertion');
  assert.ok(status.event_receipts.some((event) => event.receipt_id === 'worker:g1:terminal'), 'a terminal receipt inserted while startup is pending is preserved');
  assert.equal(status.receipt_state, 'terminal');
  assert.equal(result.identity, 'marked');
  S.admission._reset();
});

test('an exit before deferred worker-row insertion is durably stamped after startup persistence settles', async () => {
  S.admission._reset();
  const { events, result, sessions, workerRow } = await bindCold.createWithSession((id) => ({ ...bindCold.makeWorkerSession({ exitCode: null }), id }), {
    captureDetails: true,
    deferWorkerRow: true,
    beforeDeferredInsert: (row, session) => {
      session._exitCode = 0;
      session._workerTurnCounter.feed(`${JSON.stringify({ type: 'assistant', message: { id: 'm1', usage: { input_tokens: 100 } } })}\n`);
      session._workerTurnCounter.feed(`${JSON.stringify({ type: 'result', subtype: 'success', result: 'finished before row insert' })}\n`);
      S.delegateWorker.retireWorkerOnExit(session); // normal early callback has no row to stamp
      return row;
    },
    captureWorkerProgress: async () => ({ scope: 'workspace', atMs: 25, filesChanged: 0, linesAdded: 0, linesRemoved: 0, untrackedFiles: 0, fingerprint: 'early-exit-hash' }),
  });
  assert.ok(workerRow.terminal_at);
  assert.equal(workerRow.terminal_status, 'exited');
  const runtime = JSON.parse(workerRow.runtime_json);
  assert.equal(runtime.exitCode, 0);
  assert.equal(runtime.turns, 1);
  assert.equal(runtime.finalText, 'finished before row insert');
  assert.ok(runtime.event_receipts.some((event) => event.kind === 'started'));
  assert.ok(runtime.event_receipts.some((event) => event.kind === 'terminal'));
  assert.equal(runtime.event_receipts.find((event) => event.kind === 'terminal').evidence.request_duration_p50_ms, null); // No request completed
  assert.equal(events.filter((event) => event.kind === 'started').length, 1);

  sessions.delete(result.ctm_session_id);
  const hiddenStatus = S.delegateWorker.getWorkerStatus(result.ctm_session_id);
  assert.equal(hiddenStatus.status, 'exited');
  assert.equal(hiddenStatus.turns, 1);
  assert.equal(hiddenStatus.exitCode, 0);
  assert.equal(hiddenStatus.final_result, 'finished before row insert');
  assert.equal(hiddenStatus.receipt_state, 'terminal');
  S.admission._reset();
});

test('delegate create rejects unsupported profile and conflicting harness before route, token, or session side effects', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-create-preflight-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const cwd = path.join(dataDir, 'workspace');
  fs.mkdirSync(cwd);
  const briefPath = path.join(cwd, 'brief.md');
  fs.writeFileSync(briefPath, '# implement safely\n');
  const calls = { routes: 0, tokens: 0, creates: 0 };
  const db = bindCold.makeFakeDb();
  S.delegateWorker.configure({
    getDataDir: () => dataDir,
    oauthProxyPort: () => 3459,
    findProjectConfig: () => ({ data: {} }),
    listProviders: async () => { calls.routes += 1; return []; },
    oauthProxySupervisor: {
      isRunning: () => true,
      start: () => ({ ok: true }),
      waitForHealth: async () => true,
      pushRoutesNow: async () => {},
      probeRoute: async () => ({ reachable: true }),
      mintWorkerToken: async () => { calls.tokens += 1; return 'fresh-token'; },
      revokeWorkerToken: async () => {},
    },
    createSession: async () => { calls.creates += 1; return { id: 'unexpected' }; },
    // Caller door: supply the LIVE lead these creates resolve from.
    getSession: (id) => (id === 'lead-ctm-id' ? { id: 'lead-ctm-id', cwd } : null),
    dbModule: db,
  });
  await assert.rejects(
    S.delegateWorker.createWorkerSession({ cwd, briefPath, workerProfile: 'experimental', parentAgentSessionId: 'lead-ctm-id' }),
    (err) => err.code === 'worker_profile_invalid',
  );
  await assert.rejects(
    S.delegateWorker.createWorkerSession({ cwd, briefPath, agent: 'claude', harness: 'codex-cli', parentAgentSessionId: 'lead-ctm-id' }),
    (err) => err.code === 'harness_conflict',
  );
  assert.deepEqual(calls, { routes: 0, tokens: 0, creates: 0 });
});

test('delegate create report preflight rejects escaping symlinks and report conflicts before route/token effects', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-brief-preflight-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const cwd = path.join(dataDir, 'workspace');
  fs.mkdirSync(cwd);
  const outsideBrief = path.join(dataDir, 'outside.md');
  fs.writeFileSync(outsideBrief, '# outside\n');
  const escapingBrief = path.join(cwd, 'escaping.md');
  fs.symlinkSync(outsideBrief, escapingBrief);
  const conflictBrief = path.join(cwd, 'conflict.md');
  fs.writeFileSync(conflictBrief, '## Report path\nWrite the report to `/scratch/other.md`:\n');
  const calls = { routes: 0, tokens: 0, creates: 0 };
  S.delegateWorker.configure({
    getDataDir: () => dataDir,
    oauthProxyPort: () => 3459,
    findProjectConfig: () => ({ data: {} }),
    listProviders: async () => { calls.routes += 1; return []; },
    oauthProxySupervisor: {
      isRunning: () => true,
      start: () => ({ ok: true }),
      waitForHealth: async () => true,
      pushRoutesNow: async () => {},
      probeRoute: async () => ({ reachable: true }),
      mintWorkerToken: async () => { calls.tokens += 1; return 'fresh-token'; },
      revokeWorkerToken: async () => {},
    },
    createSession: async () => { calls.creates += 1; return { id: 'unexpected' }; },
    // Caller door: supply the LIVE lead these creates resolve from.
    getSession: (id) => (id === 'lead-ctm-id' ? { id: 'lead-ctm-id', cwd } : null),
    dbModule: bindCold.makeFakeDb(),
  });
  await assert.rejects(
    S.delegateWorker.createWorkerSession({ cwd, briefPath: escapingBrief, parentAgentSessionId: 'lead-ctm-id' }),
    (err) => err.code === 'brief_path_outside_cwd',
  );
  await assert.rejects(
    S.delegateWorker.createWorkerSession({ cwd, briefPath: conflictBrief, parentAgentSessionId: 'lead-ctm-id' }),
    (err) => err.code === 'brief_report_path_conflict',
  );
  assert.deepEqual(calls, { routes: 0, tokens: 0, creates: 0 });
});

test('delegate create rejects escaping brief symlinks and report-path conflicts before minting a token', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-create-brief-preflight-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const cwd = path.join(dataDir, 'workspace');
  fs.mkdirSync(cwd);
  const outsideBrief = path.join(dataDir, 'outside.md');
  fs.writeFileSync(outsideBrief, '# outside\n');
  const escapingBrief = path.join(cwd, 'escaping.md');
  fs.symlinkSync(outsideBrief, escapingBrief);
  const conflictBrief = path.join(cwd, 'conflict.md');
  fs.writeFileSync(conflictBrief, '## Report path\nWrite the report to `/scratch/other.md`:\n');
  const calls = { routes: 0, tokens: 0, creates: 0 };
  const db = bindCold.makeFakeDb();
  S.delegateWorker.configure({
    getDataDir: () => dataDir,
    oauthProxyPort: () => 3459,
    findProjectConfig: () => ({ data: {} }),
    listProviders: async () => { calls.routes += 1; return []; },
    oauthProxySupervisor: {
      isRunning: () => true,
      start: () => ({ ok: true }),
      waitForHealth: async () => true,
      pushRoutesNow: async () => {},
      probeRoute: async () => ({ reachable: true }),
      mintWorkerToken: async () => { calls.tokens += 1; return 'fresh-token'; },
      revokeWorkerToken: async () => {},
    },
    createSession: async () => { calls.creates += 1; return { id: 'unexpected' }; },
    // Caller door: supply the LIVE lead these creates resolve from.
    getSession: (id) => (id === 'lead-ctm-id' ? { id: 'lead-ctm-id', cwd } : null),
    dbModule: db,
  });
  await assert.rejects(
    S.delegateWorker.createWorkerSession({ cwd, briefPath: escapingBrief, parentAgentSessionId: 'lead-ctm-id' }),
    (err) => err.code === 'brief_path_outside_cwd',
  );
  await assert.rejects(
    S.delegateWorker.createWorkerSession({ cwd, briefPath: conflictBrief, parentAgentSessionId: 'lead-ctm-id' }),
    (err) => err.code === 'brief_report_path_conflict',
  );
  assert.deepEqual(calls, { routes: 0, tokens: 0, creates: 0 });
});

test('worker continuation resumes a retained exited worker in the same CTM identity and archives generation output', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir, { live: true });
    const initialInvocation = { delegationInvocationId: 'initial-launch-invocation', workerSessionId: fixture.id,
      workerGeneration: 1, callerToolUseId: null, clientMessageId: null, workerProviderTurnId: null,
      acceptedAt: '2026-09-28T12:00:00.000Z' };
    const initialRuntime = JSON.parse(fixture.db.getWorkerSession(fixture.id).runtime_json);
    initialRuntime.delegationInvocations = [initialInvocation];
    fixture.db.updateWorkerSession(fixture.id, { runtime_json: JSON.stringify(initialRuntime) });
    S.delegateWorker.configure(fixture.deps);
    const sentinel = path.join(path.dirname(fixture.reportPath), `${fixture.id}.terminal.json`);
    fs.writeFileSync(sentinel, '{"v":1}');
    const result = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'fix the remaining lint', clientMessageId: 'mcp-client-1', parentAgentSessionId: 'lead-ctm-id' });
    assert.equal(result.accepted, true);
    assert.equal(fs.existsSync(sentinel), false, 'a resume removes the previous generation sentinel');
    assert.equal(result.status, 'starting');
    assert.equal(result.generation, 2);
    assert.equal(result.harness, 'claude-code');
    assert.equal(result.worker_profile, 'legacy');
    assert.equal(fixture.created.length, 1);
    assert.equal(fixture.created[0].id, fixture.id);
    assert.equal(fixture.created[0]._isRestore, true);
    assert.equal(fixture.created[0].workerRow, undefined, 'continuation must not create another worker identity row');
    assert.ok(fixture.created[0].args.includes('--resume'));
    assert.ok(fixture.created[0].args.includes('provider-session-1'));
    assert.ok(fixture.created[0].args.at(-1).includes('/tmp/brief.md'));
    assert.ok(fixture.created[0].args.at(-1).includes('Apply this correction: fix the remaining lint'));
    assert.match(fixture.created[0].args.at(-1), /Budget: 8 turns\. Write your report by turn 7; your lead can resume you\./);
    assert.equal(fixture.created[0].args[fixture.created[0].args.indexOf('--settings') + 1], '{"cleanupPeriodDays":14}');
    assert.equal(fixture.created[0].args[fixture.created[0].args.indexOf('--setting-sources') + 1], 'project,local');
    assert.deepEqual(fixture.destroyed[0].options, { deleteSession: true });
    assert.equal(fs.existsSync(fixture.reportPath), false);
    assert.equal(fs.existsSync(path.join(path.dirname(fixture.reportPath), `${fixture.id}.g1.md`)), true);
    assert.equal(fs.existsSync(path.join(path.dirname(fixture.reportPath), `${fixture.id}.g1.last.md`)), true);
    const row = fixture.db.getWorkerSession(fixture.id);
    assert.equal(row.generation, 2);
    assert.equal(row.parent_ctm_session_id, 'lead-ctm-id');
    const runtime = JSON.parse(row.runtime_json);
    assert.equal(runtime.generation, 2);
    assert.equal(runtime.continuations[0].messageSha256.length, 64);
    assert.deepEqual(runtime.delegationInvocations, [initialInvocation], 'successful resume preserves the accepted generation 1 launch proof');
    assert.equal(runtime.continuations[0].delegationInvocationId, result.delegation_invocation_id,
      'the accepted generation 2 continuation remains separately recorded');
    assert.equal(fixture.revoked.includes('fresh-token-1'), false);
  });
  S.admission._reset();
});

// Hide is a LISTING concern, never a tombstone. A row hidden by the
// automatic rule (or by the user's "Clear N finished") still resumes: accepted, hidden_at cleared,
// generation n+1.
test('resume accepts a hidden terminal row, clears hidden_at and starts generation n+1', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir);
    S.delegateWorker.configure(fixture.deps);
    fixture.db.updateWorkerSession(fixture.id, { hidden_at: '2026-09-30T12:00:00.000Z', hide_at: '' });
    assert.equal(fixture.db.getWorkerSession(fixture.id).hidden_at, '2026-09-30T12:00:00.000Z', 'fixture: the row is hidden');
    const result = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'one more pass', clientMessageId: 'resume-hidden-1', parentAgentSessionId: 'lead-ctm-id' });
    assert.equal(result.accepted, true, 'a hidden row is resumable');
    assert.equal(result.generation, 2);
    assert.equal(fixture.created.length, 1);
    const row = fixture.db.getWorkerSession(fixture.id);
    assert.equal(row.generation, 2, 'generation n+1');
    assert.equal(row.hidden_at, '', 'the resume clears hidden_at -- the new generation is live again');
    assert.equal(row.hide_at, '', 'and no stale hide_at survives');
  });
  S.admission._reset();
});

test('worker continuation drops a generation with conflicting launch receipts instead of selecting one', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir, { live: true });
    const launchReceipt = (delegationInvocationId) => ({ delegationInvocationId, workerSessionId: fixture.id,
      workerGeneration: 1, callerToolUseId: null, clientMessageId: null, workerProviderTurnId: null,
      acceptedAt: '2026-09-28T12:00:00.000Z' });
    const initialRuntime = JSON.parse(fixture.db.getWorkerSession(fixture.id).runtime_json);
    initialRuntime.delegationInvocations = [launchReceipt('same-invocation'), launchReceipt('same-invocation'), launchReceipt('conflicting-invocation')];
    fixture.db.updateWorkerSession(fixture.id, { runtime_json: JSON.stringify(initialRuntime) });
    S.delegateWorker.configure(fixture.deps);
    const result = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'repair history', clientMessageId: 'ambiguous-launch-history', parentAgentSessionId: 'lead-ctm-id' });
    assert.equal(result.accepted, true);
    const runtime = JSON.parse(fixture.db.getWorkerSession(fixture.id).runtime_json);
    assert.deepEqual(runtime.delegationInvocations, [], 'conflicting IDs remove that generation from trusted invocation coverage');
    assert.equal(runtime.continuations.some((receipt) => receipt.workerGeneration === 2
      && receipt.delegationInvocationId === result.delegation_invocation_id), true, 'the new continuation receipt is still retained');
  });
  S.admission._reset();
});

test('worker continuation restores an archived linked transcript before native CLI resume', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir);
    const restoreCalls = [];
    let resolutions = 0;
    fixture.deps.resolveTranscriptSource = async (sourcePath) => {
      assert.equal(sourcePath, fixture.transcriptPath);
      resolutions++;
      return resolutions === 1 ? { state: 'archived' } : { state: 'plain' };
    };
    fixture.deps.restoreTranscript = async (input) => {
      restoreCalls.push(input);
      fs.writeFileSync(fixture.transcriptPath, '{"provider":"restored"}\n');
      return { restored: [{ path: fixture.transcriptPath }], plain: [fixture.transcriptPath], failed: [] };
    };
    fixture.deps.readTranscriptHead = async (sourcePath) => {
      assert.equal(sourcePath, fixture.transcriptPath);
      return Buffer.from('{');
    };
    S.delegateWorker.configure(fixture.deps);
    const result = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'resume archived worker', clientMessageId: 'archived-resume-client', parentAgentSessionId: 'lead-ctm-id' });
    assert.equal(result.accepted, true);
    assert.deepEqual(restoreCalls, [{ ctmSessionId: fixture.id, provider: 'claude', sourcePath: fixture.transcriptPath }]);
    assert.equal(resolutions, 2, 'restore is followed by a fresh resolution of the same logical path');
    assert.equal(fixture.created.length, 1, 'the worker launches once after the transcript is plain');
    assert.ok(fixture.created[0].args.includes('provider-session-1'));
  });
  S.admission._reset();
});

test('worker continuation blocks archived transcripts when restore is unavailable, fails, or does not restore the linked path', async () => {
  S.admission._reset();
  const cases = [
    {
      name: 'restore callback absent',
      configure: () => {},
      code: 'worker_transcript_restore_unavailable',
      calls: 0,
    },
    {
      name: 'restore callback throws',
      configure: (fixture, calls) => { fixture.deps.restoreTranscript = async (input) => { calls.push(input); throw new Error('restore unavailable'); }; },
      code: 'worker_transcript_restore_failed',
      calls: 1,
    },
    {
      name: 'restore API returns a failure',
      configure: (fixture, calls) => { fixture.deps.restoreTranscript = async (input) => { calls.push(input); return { restored: [], plain: [], failed: [{ path: input.sourcePath, code: 'archive_missing' }] }; }; },
      code: 'worker_transcript_restore_failed',
      calls: 1,
    },
    {
      name: 'restore reports success but resolver still sees archived source',
      configure: (fixture, calls) => { fixture.deps.restoreTranscript = async (input) => { calls.push(input); return { restored: [{ path: input.sourcePath }], plain: [], failed: [] }; }; },
      code: 'worker_transcript_missing',
      calls: 1,
    },
  ];
  for (const [index, scenario] of cases.entries()) {
    S.admission._reset();
    await bindCold.withTempDataDir(async (dataDir) => {
      const fixture = bindCold.makeContinuationFixture(dataDir);
      const restoreCalls = [];
      fixture.deps.resolveTranscriptSource = async () => ({ state: 'archived' });
      scenario.configure(fixture, restoreCalls);
      S.delegateWorker.configure(fixture.deps);
      const result = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'resume archived worker', clientMessageId: `archived-restore-fail-${index}`, parentAgentSessionId: 'lead-ctm-id' });
      assert.equal(result.accepted, false, scenario.name);
      assert.equal(result.code, scenario.code, scenario.name);
      assert.equal(fixture.created.length, 0, `${scenario.name}: no provider process starts`);
      assert.equal(fixture.mintedCount(), 0, `${scenario.name}: no worker token is minted`);
      assert.equal(restoreCalls.length, scenario.calls, `${scenario.name}: restore callback count`);
      assert.equal(fixture.db.getWorkerSession(fixture.id).generation, 1, `${scenario.name}: generation remains unchanged`);
    });
  }
  S.admission._reset();
});