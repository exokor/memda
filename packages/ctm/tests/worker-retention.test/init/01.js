'use strict';
const S = require('../state');
const bindCold = require('../parts/01-bind-cold');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');


// @test-inputs: ../../../server.js ../../../lib/session-create/delegate-worker.js ../../../lib/session-create/worker-notices.js ../../../lib/session-create/delegate-worker/

// Lifecycle:
// "retain, then hide, never delete."
//
// Pure unit test against delegate-worker.js's injected deps (same makeDeps-mock idiom as
// tests/delegate-worker-status-truth.test.js) -- no real sqlite handle is needed, so this
// stays in the fast `tests/` unit tier rather than tests-integration/. A tiny in-memory fake
// stands in for db.js's worker_sessions table (insertWorkerSession/getWorkerSession/
// updateWorkerSession/listLiveWorkerSessions -- the exact surface delegate-worker.js's
// retention functions call), and node:test's built-in `t.mock.timers` drives the actual
// setTimeout retireWorkerLater() arms, so every "+60s" / "+4h" assertion below is a real
// (mocked) timer firing, never a real sleep.








S.delegateWorker = require('../../../lib/session-create/delegate-worker');
S.admission = require('../../../lib/worker-admission');
{ const __split_t = require('../../../lib/worker-turn-counter'); S.WorkerStreamObserver = __split_t.WorkerStreamObserver; }
{ const __split_t = require('../../../lib/resume-cwd'); S.deriveClaudeTranscriptPath = __split_t.deriveClaudeTranscriptPath; }
{ const __split_t = require('../../../lib/transcript-link'); S.verifyClaudeTranscriptAt = __split_t.verifyClaudeTranscriptAt; }

test('terminal stream metadata and successful final text survive removal of the live session', async () => {
  await bindCold.withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth' });
    const sessions = new Map();
    const session = bindCold.makeWorkerSession();
    session.id = id;
    session._workerTurnCounter.feed(JSON.stringify({ type: 'assistant', message: { id: 'm1', usage: { input_tokens: 100 } } }) + '\n');
    session._workerTurnCounter.feed(JSON.stringify({ type: 'result', subtype: 'success', result: 'finished work' }) + '\n');
    sessions.set(id, session);
    S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls: [] }));
    S.delegateWorker.retireWorkerOnExit(session);
    sessions.delete(id);
    const status = S.delegateWorker.getWorkerStatus(id);
    assert.equal(status.status, 'exited');
    assert.equal(status.turns, 1);
    assert.equal(status.exitCode, 0);
    assert.equal(status.context_tokens, 100);
    assert.equal(status.report_source, 'final_result');
    assert.equal(status.report_text, 'finished work');
    assert.equal(status.generation, 1);
  });
});

test('worker exit handling tolerates a DB read failure after status has supplied the generation', async () => {
  await bindCold.withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    db.insertWorkerSession({ ctm_session_id: id, generation: 4 });
    const getWorkerSession = db.getWorkerSession;
    let reads = 0;
    db.getWorkerSession = (workerId) => {
      reads += 1;
      if (reads === 2) throw new Error('db closing');
      return getWorkerSession.call(db, workerId);
    };
    const session = bindCold.makeWorkerSession();
    session.id = id;
    const sessions = new Map([[id, session]]);
    S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls: [] }));
    assert.doesNotThrow(() => S.delegateWorker.retireWorkerOnExit(session));
    assert.equal(reads, 2, 'exit handling must not make a separate generation lookup');
  });
});

test('worker budget status reports failed persistence and never kills the worker (the progress guard is the one kill site)', async () => {
  await bindCold.withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    db.insertWorkerSession({
      ctm_session_id: id, generation: 2,
      runtime_json: JSON.stringify({ generation: 2, requestBudget: { generation: 2, requestCount: 3, knownOutputTokens: 12, reservedOutputTokens: 40, terminalCode: 'route_contract_failed' } }),
    });
    db.updateWorkerSession = () => { throw new Error('fixture database write failure'); };
    let kills = 0;
    const session = { id, agentRole: 'worker', ptyProcess: { kill() { kills += 1; throw new Error('fixture PTY stop failure'); } } };
    S.delegateWorker.configure({
      ...bindCold.makeDeps({ dataDir, db, sessions: new Map([[id, session]]), destroyCalls: [] }),
      oauthProxySupervisor: { getWorkerBudget: async () => ({ budget: { generation: 2, requestCount: 3, knownOutputTokens: 12, reservedOutputTokens: 40, terminalCode: 'route_contract_failed' } }) },
    });
    const status = await S.delegateWorker.getWorkerStatusWithProgress(id);
    assert.equal(status.request_budget_diagnostic, 'worker_budget_persist_failed');
    assert.equal(status.request_budget_stop_error, undefined, 'the removed status-path kill reports no stop error');
    assert.equal(kills, 0, 'the status read never kills the PTY');
    assert.equal(session._killReason, undefined);
    assert.equal(status._workerBudgetStopRequested, undefined);
    assert.equal(session._workerBudgetStopRequested, undefined);
    assert.equal(status.status, 'failed');
  });
});

test('worker budget status: a proxy snapshot stopped at the request limit is a failed, resumable budget stop with limit and used', async () => {
  await bindCold.withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    const snapshot = { generation: 2, requestCount: 60, knownOutputTokens: 12, reservedOutputTokens: 0, limits: { maxProviderRequests: 60 }, terminalCode: 'provider_request_budget' };
    db.insertWorkerSession({ ctm_session_id: id, generation: 2, runtime_json: JSON.stringify({ generation: 2 }) });
    const session = { id, agentRole: 'worker', ptyProcess: { kill() {} } };
    S.delegateWorker.configure({
      ...bindCold.makeDeps({ dataDir, db, sessions: new Map([[id, session]]), destroyCalls: [] }),
      oauthProxySupervisor: { getWorkerBudget: async () => ({ budget: snapshot }) },
    });
    const status = await S.delegateWorker.getWorkerStatusWithProgress(id);
    assert.equal(status.status, 'failed');
    assert.equal(status.failure.class, 'budget');
    assert.equal(status.failure.resumable, true);
    assert.deepEqual(status.failure.budget, { kind: 'provider_request_budget', limit: 60, used: 60, unit: null, lease: null, lease_ceiling: null, reason: null });
  });
});

test('worker budget status: a snapshot carrying the proxy stop record is failed/budget with its lease evidence and never kills', async () => {
  await bindCold.withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    const stop = { v: 1, type: 'stop', generation: 2, kind: 'provider_request_budget', unit: 'request', limit: 128, used: 128, lease: 1, leaseCeiling: 4, unknownUsageRequests: 0, at: 5 };
    const snapshot = { generation: 2, requestCount: 128, limits: { maxProviderRequests: 128 }, terminalCode: 'provider_request_budget', stop };
    db.insertWorkerSession({ ctm_session_id: id, generation: 2, runtime_json: JSON.stringify({ generation: 2 }) });
    let kills = 0;
    const session = { id, agentRole: 'worker', ptyProcess: { kill() { kills += 1; } } };
    S.delegateWorker.configure({
      ...bindCold.makeDeps({ dataDir, db, sessions: new Map([[id, session]]), destroyCalls: [] }),
      oauthProxySupervisor: { getWorkerBudget: async () => ({ budget: snapshot }) },
    });
    const status = await S.delegateWorker.getWorkerStatusWithProgress(id);
    assert.equal(status.status, 'failed');
    assert.equal(status.failure.class, 'budget');
    assert.deepEqual(status.failure.budget, { kind: 'provider_request_budget', limit: 128, used: 128, unit: 'request', lease: 1, lease_ceiling: 4, reason: 'no_progress' });
    assert.equal(kills, 0);
  });
});

test('retireWorkerOnExit for a PROXIED worker reads the journaled stop record, then stamps failure_json as budget with the record evidence', async () => {
  await bindCold.withTempDataDir(async (dataDir) => bindCold.withBudgetDataDir(dataDir, async () => {
    const { createRequestBudgetStore } = require('../../../lib/model-proxy/request-budget-store');
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    db.insertWorkerSession({
      ctm_session_id: id, generation: 1, route_alias: 'glm-route',
      launch_json: JSON.stringify({ route: 'glm-route', requestPolicy: { maxProviderRequests: 128 } }),
      runtime_json: JSON.stringify({ generation: 1, requestBudget: { generation: 1, requestCount: 128 } }),
    });
    const stop = { type: 'stop', generation: 1, kind: 'provider_request_budget', unit: 'request', limit: 128, used: 128, lease: 1, leaseCeiling: 4, unknownUsageRequests: 0, at: 7 };
    await createRequestBudgetStore({ identity: { ctmSessionId: id, generation: 1, modelId: 'm', routeId: 'glm-route' }, dataDir }).append(stop);
    const session = bindCold.makeWorkerSession({ agent: 'codex', exitCode: 1, terminalOk: false });
    session.id = id;
    session._workerTurnCounter.feed(JSON.stringify({ type: 'turn.failed', error: { message: 'unexpected status 403 Forbidden: provider_request_budget, url: http://127.0.0.1:3459/r/x/v1/responses' } }) + '\n');
    S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions: new Map([[id, session]]), destroyCalls: [] }));
    const pending = S.delegateWorker.retireWorkerOnExit(session);
    assert.ok(pending && typeof pending.then === 'function', 'a proxied worker retires after one async read');
    assert.equal(db.getWorkerSession(id).terminal_status, '', 'not stamped before the stop record is read');
    await pending;
    const row = db.getWorkerSession(id);
    assert.equal(row.terminal_status, 'failed');
    const failure = JSON.parse(row.failure_json);
    assert.equal(failure.class, 'budget');
    assert.deepEqual(failure.budget, { kind: 'provider_request_budget', limit: 128, used: 128, unit: 'request', lease: 1, lease_ceiling: 4, reason: 'no_progress' });
    const runtime = JSON.parse(row.runtime_json);
    assert.equal(runtime.requestBudget.stop.kind, 'provider_request_budget');
    assert.equal(runtime.requestBudget.terminalCode, 'provider_request_budget');
    assert.equal(runtime.requestBudget.requestCount, 128, 'existing requestBudget fields are kept');
  }));
});

test('a generation-1 exit\'s deferred stop-record read leaves a still-live generation-2 successor untouched', async (t) => bindCold.assertGen1ExitLeavesSuccessorUntouched(t, { successorExitCode: null, successorExited: false }));

test('a generation-1 exit\'s deferred stop-record read leaves an already-exited generation-2 successor untouched', async (t) => bindCold.assertGen1ExitLeavesSuccessorUntouched(t, { successorExitCode: 7, successorExited: true }));

// The exit's status read captures its
// worker row and session BEFORE the injected clock is consulted, so a successor installed during that read is
// invisible to the status returned. The retirement must still refuse to stamp it. This body injects the swap
// on the FIRST now() call inside the real status/mark path -- a controlled late transition across real temp
// journal/sentinel IO, never an actual resume, SQL or PTY run.
test('a generation-2 successor installed during the generation-1 exit\'s status read is never stamped by that exit', async (t) => {
  await bindCold.withTempDataDir(async (dataDir) => bindCold.withBudgetDataDir(dataDir, async () => {
    const { createRequestBudgetStore } = require('../../../lib/model-proxy/request-budget-store');
    const id = crypto.randomUUID();
    const journalRecords = (generation) => {
      const file = path.join(dataDir, 'worker-request-budgets', `${id}.${generation}.jsonl`);
      if (!fs.existsSync(file)) return [];
      return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    };
    const db = bindCold.makeFakeDb();
    // Generation 1: the fixture exactly -- a proxied recipe with a 128-request policy, its
    // journaled stop record, and a 128/128 runtime.
    db.insertWorkerSession({
      ctm_session_id: id, generation: 1, route_alias: 'glm-route',
      launch_json: JSON.stringify({ route: 'glm-route', requestPolicy: { maxProviderRequests: 128 } }),
      runtime_json: JSON.stringify({ generation: 1, requestBudget: { generation: 1, requestCount: 128 } }),
    });
    const stop = { type: 'stop', generation: 1, kind: 'provider_request_budget', unit: 'request', limit: 128, used: 128, lease: 1, leaseCeiling: 4, unknownUsageRequests: 0, at: 7 };
    await createRequestBudgetStore({ identity: { ctmSessionId: id, generation: 1, modelId: 'm', routeId: 'glm-route' }, dataDir }).append(stop);
    const gen1StopJournalBeforeExit = journalRecords(1);
    assert.ok(gen1StopJournalBeforeExit.some((record) => record.type === 'stop'), 'fixture: the generation-1 stop record is journaled before the exit');
    const oldSession = bindCold.makeWorkerSession({ agent: 'codex', exitCode: 1, terminalOk: false });
    oldSession.id = id;
    oldSession._workerGeneration = 1;
    oldSession._exited = true;
    oldSession._workerTurnCounter.feed(JSON.stringify({ type: 'turn.failed', error: { message: 'unexpected status 403 Forbidden: provider_request_budget, url: http://127.0.0.1:3459/r/x/v1/responses' } }) + '\n');

    // The same guard-aware storage surface as above: the optional third options argument is checked against
    // the CURRENT row, refused with `false` on mismatch, otherwise handed to the unchanged fake. Attempts are
    // recorded for the failure message only; the invariant below is the successor's own state and artifacts.
    const attempts = [];
    const baseUpdateWorkerSession = db.updateWorkerSession;
    db.updateWorkerSession = function (workerId, patch = {}, options) {
      const expectedGeneration = options && Number.isSafeInteger(options.expectedGeneration) ? options.expectedGeneration : null;
      const current = this.rows.get(workerId);
      const rowGeneration = current ? Number(current.generation || 1) : null;
      const refused = expectedGeneration != null && rowGeneration !== expectedGeneration;
      attempts.push({ keys: Object.keys(patch), expectedGeneration, rowGeneration, refused });
      if (refused) return false;
      return baseUpdateWorkerSession.call(this, workerId, patch);
    };

    const sessions = new Map([[id, oldSession]]);
    S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls: [] }));

    // The late injected transition: the first now() call happens inside getWorkerStatus's file probe, AFTER
    // that read captured its worker row and session from the generation-1 row (delegate-worker.js:727-732 ->
    // worker-observability.js:26) and after the stop record was copied onto that generation-1 row. The status
    // returned is therefore still the generation-1 view, while the row the terminal stamp re-reads is already
    // generation 2.
    let nowCalls = 0;
    let successorSnapshot = null;
    const now = () => {
      nowCalls += 1;
      if (nowCalls === 1) {
        db.rows.set(id, {
          ...db.getWorkerSession(id), generation: 2, runtime_json: JSON.stringify({ generation: 2 }),
          terminal_at: '', terminal_status: '', failure_json: '', hide_at: '',
        });
        const successorSession = bindCold.makeWorkerSession({ agent: 'codex', exitCode: null, terminalOk: false });
        successorSession.id = id;
        successorSession._workerGeneration = 2;
        successorSession._exited = false;
        sessions.set(id, successorSession);
        successorSnapshot = db.getWorkerSession(id);
      }
      return 1_700_000_000_000;
    };

    // setTimeout is mocked for this body's whole life, so no real 4h retention timer can stay armed.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const pending = S.delegateWorker.retireWorkerOnExit(oldSession, { now });
      assert.ok(pending && typeof pending.then === 'function', 'a proxied generation-1 exit retires behind one async stop-record read');
      assert.equal(nowCalls, 0, 'precondition: the transition is injected late, never in the exit\'s synchronous turn');

      await pending;
      await S.delegateWorker._terminalJournalSettled();

      assert.ok(nowCalls >= 1 && successorSnapshot !== null, 'the injected clock transition ran inside the real status/mark path');

      // ONE observation, collected before the first invariant assert: the successor snapshot taken inside the
      // transition, its own generation-2 journal records, the sentinel, and the intact generation-1 journal.
      const sentinelPath = path.join(dataDir, 'worker-reports', `${id}.terminal.json`);
      const observation = {
        successorRow: db.getWorkerSession(id),
        gen2JournalRecords: journalRecords(2),
        sentinel: fs.existsSync(sentinelPath) ? JSON.parse(fs.readFileSync(sentinelPath, 'utf8')) : null,
        gen1StopJournal: journalRecords(1),
      };
      assert.deepEqual(observation, {
        successorRow: successorSnapshot,
        gen2JournalRecords: [],
        sentinel: null,
        gen1StopJournal: gen1StopJournalBeforeExit,
      }, `successor state/artifacts changed across the generation-1 exit's stale status read; writes attempted: ${JSON.stringify(attempts)}`);
    } finally {
      await S.delegateWorker._terminalJournalSettled();
      S.delegateWorker._resetRetentionTimersForTest();
      t.mock.timers.reset();
    }
  }));
});

test('an exited proxied worker whose CLI printed the 403 text is failed/budget from the persisted stop record; with no record and kill reason worker_budget_stop it is terminal worker_budget_storage_error', async () => {
  await bindCold.withTempDataDir(async (dataDir) => {
    const text = JSON.stringify({ type: 'turn.failed', error: { message: 'unexpected status 403 Forbidden: provider_request_budget, url: http://127.0.0.1:3459/r/x/v1/responses' } }) + '\n';
    const build = (runtimeBudget, killReason) => {
      const id = crypto.randomUUID();
      const db = bindCold.makeFakeDb();
      db.insertWorkerSession({ ctm_session_id: id, generation: 1, launch_json: JSON.stringify({ route: 'glm-route', requestPolicy: { maxProviderRequests: 128 } }), runtime_json: JSON.stringify({ generation: 1, ...(runtimeBudget ? { requestBudget: runtimeBudget } : {}) }) });
      const session = bindCold.makeWorkerSession({ agent: 'codex', exitCode: 1, terminalOk: false });
      session.id = id; session._killReason = killReason;
      session._workerTurnCounter.feed(text);
      S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions: new Map([[id, session]]), destroyCalls: [] }));
      return S.delegateWorker.getWorkerStatus(id);
    };
    const withStop = build({ generation: 1, terminalCode: 'provider_request_budget', stop: { generation: 1, kind: 'provider_request_budget', unit: 'request', limit: 128, used: 128, lease: 1, leaseCeiling: 4 } }, 'worker_budget_stop');
    assert.equal(withStop.status, 'failed');
    assert.equal(withStop.failure.class, 'budget');
    assert.deepEqual(withStop.failure.budget, { kind: 'provider_request_budget', limit: 128, used: 128, unit: 'request', lease: 1, lease_ceiling: 4, reason: 'no_progress' });
    const noRecord = build(null, 'worker_budget_stop');
    assert.equal(noRecord.status, 'failed');
    assert.equal(noRecord.failure.class, 'terminal');
    assert.equal(noRecord.failure.code, 'worker_budget_storage_error');
    const textOnly = build(null, null);
    assert.equal(textOnly.failure.class, 'terminal', 'the CLI text alone is never a budget source');
  });
});

test('a PROXYLESS worker is still stamped synchronously by retireWorkerOnExit', async () => {
  await bindCold.withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    db.insertWorkerSession({ ctm_session_id: id, generation: 1, launch_json: JSON.stringify({ route: 'anthropic-oauth', requestPolicy: { maxProviderRequests: 128 } }) });
    const session = bindCold.makeWorkerSession({ exitCode: 0 });
    session.id = id;
    S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions: new Map([[id, session]]), destroyCalls: [] }));
    S.delegateWorker.retireWorkerOnExit(session);
    assert.notEqual(db.getWorkerSession(id).terminal_status, '', 'stamped before retireWorkerOnExit returned');
  });
});

// createWorkerSession replays an exit that arrived
// before the deferred row insert with an UN-awaited retireWorkerOnExit(session). For a proxied
// worker that stamp runs only after the async stop-record read, so its sentinel/journal writes start
// later -- the settle must already cover that gap, or a fixture's rmSync races them (ENOTEMPTY).
test('_terminalJournalSettled covers the un-awaited proxied early-exit replay until the sentinel and journal exist', async () => {
  await bindCold.withTempDataDir(async (dataDir) => bindCold.withBudgetDataDir(dataDir, async () => {
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    db.insertWorkerSession({ ctm_session_id: id, generation: 1, route_alias: 'glm-route', launch_json: JSON.stringify({ route: 'glm-route', requestPolicy: { maxProviderRequests: 128 } }) });
    const session = bindCold.makeWorkerSession({ exitCode: 0 });
    session.id = id;
    S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions: new Map([[id, session]]), destroyCalls: [] }));
    S.delegateWorker.retireWorkerOnExit(session); // not awaited, exactly like the replay in createWorkerSession
    assert.equal(db.getWorkerSession(id).terminal_status, '', 'precondition: the proxied stamp is deferred behind the stop-record read');
    await S.delegateWorker._terminalJournalSettled();
    assert.equal(db.getWorkerSession(id).terminal_status, 'exited');
    assert.ok(fs.existsSync(path.join(dataDir, 'worker-reports', `${id}.terminal.json`)), 'the terminal sentinel landed before the settle resolved');
    const journal = fs.readFileSync(path.join(dataDir, 'worker-request-budgets', `${id}.1.jsonl`), 'utf8');
    assert.ok(journal.split('\n').some((line) => line && JSON.parse(line).type === 'terminal'), 'the terminal journal record landed before the settle resolved');
  }));
});

test('_terminalJournalSettled covers a busy-lock retried stamp, whose writes start only when the retry fires', async () => {
  await bindCold.withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    db.insertWorkerSession({ ctm_session_id: id, generation: 1 });
    const update = db.updateWorkerSession;
    let busy = 1;
    db.updateWorkerSession = function (...args) {
      if (busy > 0) { busy -= 1; throw Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' }); }
      return update.apply(this, args);
    };
    S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions: new Map(), destroyCalls: [] }));
    test.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      S.delegateWorker.markWorkerTerminal(id, { terminalStatus: 'exited', now: () => 1_700_000_000_000 });
      assert.equal(db.getWorkerSession(id).terminal_status, '', 'precondition: the busy stamp is deferred to the retry timer');
      const settled = S.delegateWorker._terminalJournalSettled();
      test.mock.timers.tick(100);
      await settled;
    } finally {
      test.mock.timers.reset();
      S.delegateWorker._resetRetentionTimersForTest();
    }
    assert.equal(db.getWorkerSession(id).terminal_status, 'exited');
    assert.ok(fs.existsSync(path.join(dataDir, 'worker-reports', `${id}.terminal.json`)), 'the retried stamp\'s sentinel landed before the settle resolved');
  });
});

test('retireLostWorker stamps ctm_restarted as a transient, resumable failure that says to resume', async () => {
  await bindCold.withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    db.insertWorkerSession({ ctm_session_id: id, generation: 1 });
    S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions: new Map(), destroyCalls: [] }));
    assert.equal(S.delegateWorker.retireLostWorker({ ctm_session_id: id }), true);
    const failure = JSON.parse(db.getWorkerSession(id).failure_json);
    assert.equal(failure.class, 'transient');
    assert.equal(failure.resumable, true);
    assert.match(failure.message, /resume the worker/);
    assert.doesNotMatch(failure.message, /delegate again/);
  });
});

// A `report_ready` worker whose
// PROCESS is still alive (report file landed, CLI still running) must never be destroyed,
// and an include_report=1 read of it must record nothing -- consumption is a PROCESS-view
// concept (terminal_at unset here: retireWorkerOnExit/markWorkerTerminal never ran).
test('a live report_ready worker polled with include_report=1 is not destroyed at +60s and is not stamped', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const id = crypto.randomUUID();
      const reportPath = bindCold.writeReport(dataDir, id); // report lands while the process is still alive
      const db = bindCold.makeFakeDb();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth', report_path: reportPath });
      const sessions = new Map();
      const session = bindCold.makeWorkerSession(); // exitCode: 0 by default in makeWorkerSession -- override below
      session._exitCode = null; // ALIVE: no PTY exit has happened
      session.id = id;
      sessions.set(id, session);
      const destroyCalls = [];
      S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls }));

      let fakeNow = 1_700_000_000_000;
      const now = () => fakeNow;

      // The lead's first MCP poll (memda_worker_status always sends include_report=1) hits
      // markConsumed directly -- exactly what handleWorkerStatus (lib/api/sessions.js) calls
      // on a report_ready + include_report=1 read.
      S.delegateWorker.markConsumed(id, { now });
      let row = db.getWorkerSession(id);
      assert.equal(row.consumed_at, '', 'consumption records nothing while the process is still alive (no terminal_at)');
      assert.equal(row.hide_at, '', 'no retirement timer is armed for a live worker');

      // Even a generous wait past the old (buggy) 60s window must never destroy it.
      t.mock.timers.tick(5 * 60_000);
      await bindCold.flushMicrotasks();
      assert.equal(destroyCalls.length, 0, 'a live report_ready worker must never be destroyed');
      assert.ok(sessions.has(id), 'still present');

      // Belt-and-suspenders: even if something armed a hide timer directly against a still-
      // alive session, _hideWorker itself refuses to destroy it and re-arms +60s instead.
      S.delegateWorker.retireWorkerLater(id, { hideAtMs: fakeNow + 1000, now });
      t.mock.timers.tick(1000);
      await bindCold.flushMicrotasks();
      assert.equal(destroyCalls.length, 0, '_hideWorker refuses to act while the process is alive');
      assert.ok(sessions.has(id), 'still present after the refused hide');
      row = db.getWorkerSession(id);
      assert.equal(row.hidden_at, '', 'hidden_at is never stamped for a refused hide');
      assert.ok(row.hide_at, 're-armed for another +60s rather than dropped');
      assert.deepEqual(db.events, [], 'a refused hide broadcasts nothing');
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

// A finished
// worker only clears an hour after a LEAD READ, never merely an hour after it finished. The read
// is the durable ledger (runtime.lead_seen) -- consumed_at/acknowledged_at are notice
// bookkeeping and are NOT read signals. hide_at = max(terminal_at + 1h, readAt).
test('report_ready, unread -> nothing scheduled; read at +5 min -> hidden at terminal_at + 1h', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const id = crypto.randomUUID();
      const reportPath = bindCold.writeReport(dataDir, id);
      const db = bindCold.makeFakeDb();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth', report_path: reportPath });
      const sessions = new Map();
      const session = bindCold.makeWorkerSession();
      session.id = id;
      sessions.set(id, session);
      const destroyCalls = [];
      S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls }));

      let fakeNow = 1_700_000_000_000;
      const now = () => fakeNow;

      S.delegateWorker.retireWorkerOnExit(session, { now });
      let row = db.getWorkerSession(id);
      assert.equal(row.terminal_status, 'report_ready');
      assert.ok(row.terminal_at);
      const terminalAtMs = Date.parse(row.terminal_at);
      assert.equal(row.hide_at, '', 'unread -> no timer, no hide_at');

      // The lead reads the report 5 min later (the see-ledger path writes runtime.lead_seen).
      fakeNow += 5 * 60_000;
      bindCold.markLeadSeen(db, id, { atMs: fakeNow });
      S.delegateWorker.rearmRetention(id, { now });
      row = db.getWorkerSession(id);
      assert.equal(Date.parse(row.hide_at), terminalAtMs + S.delegateWorker.AUTO_CLEAR_AFTER_MS, 'hide_at = terminal_at + 1h (a read inside the window does not extend it)');

      assert.ok(sessions.has(id), 'still present just after the read');
      // 1 h window minus the 5 min already elapsed, minus one minute.
      t.mock.timers.tick(S.delegateWorker.AUTO_CLEAR_AFTER_MS - 6 * 60_000);
      assert.ok(sessions.has(id), 'still present at terminal + 59 min');
      t.mock.timers.tick(60_000);
      await bindCold.flushMicrotasks();
      assert.equal(sessions.has(id), false, 'gone from the map at terminal + 1h');

      assert.equal(destroyCalls.length, 1);
      assert.equal(destroyCalls[0].id, id);
      assert.equal(destroyCalls[0].reason, 'worker-retired');
      assert.deepEqual(destroyCalls[0].opts, { deleteSession: true });
      bindCold.assertHideBroadcastOnce(db);

      // Hide never touches the worker_sessions row or the report file on disk.
      assert.ok(fs.existsSync(reportPath), 'the report file must survive the hide');
      assert.ok(db.rows.has(id), 'the worker_sessions row must survive the hide');
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

test('a worker read at +2 h is hidden at the read, not an hour after it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const id = crypto.randomUUID();
      const db = bindCold.makeFakeDb();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth', report_path: bindCold.writeReport(dataDir, id) });
      const sessions = new Map();
      const session = bindCold.makeWorkerSession();
      session.id = id;
      sessions.set(id, session);
      const destroyCalls = [];
      S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls }));

      let fakeNow = 1_700_000_000_000;
      const now = () => fakeNow;

      S.delegateWorker.retireWorkerOnExit(session, { now });
      assert.equal(db.getWorkerSession(id).hide_at, '', 'unread: nothing scheduled');

      // The read comes 2 h after the window would have closed -- it must not hide before.
      fakeNow += 2 * 60 * 60_000;
      bindCold.markLeadSeen(db, id, { atMs: fakeNow });
      S.delegateWorker.rearmRetention(id, { now });
      const row = db.getWorkerSession(id);
      assert.equal(Date.parse(row.hide_at), Date.parse(row.terminal_at) + 2 * 60 * 60_000, 'max(terminal_at + 1h, readAt) = readAt');
      assert.ok(sessions.has(id), 'never hidden before the read');

      t.mock.timers.tick(0);
      await bindCold.flushMicrotasks();
      assert.equal(sessions.has(id), false, 'hidden the moment the late read lands');
      assert.equal(destroyCalls.length, 1);
      assert.equal(destroyCalls[0].reason, 'worker-retired');
      bindCold.assertHideBroadcastOnce(db);
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

// Nothing is scheduled for an unread worker -- the old 4 h deadline-fallback is gone, so an
// unnoticed report stays until the lead reads it (a boot re-arm or a later read is what clears it).
test('a terminal worker never read has no hide_at and is still present at +24 h', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const id = crypto.randomUUID();
      const db = bindCold.makeFakeDb();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth', report_path: path.join(dataDir, 'worker-reports', `${id}.md`) });
      const sessions = new Map();
      const session = bindCold.makeWorkerSession({ exitCode: 1, terminalOk: false });
      session.id = id;
      sessions.set(id, session);
      const destroyCalls = [];
      S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls }));

      const now = () => 1_700_000_000_000;
      S.delegateWorker.retireWorkerOnExit(session, { now });
      const row = db.getWorkerSession(id);
      assert.equal(row.terminal_status, 'failed');
      assert.equal(row.hide_at, '', 'no read, no owner-open -> nothing scheduled');

      // Notice bookkeeping (acknowledged_at) is not a read either.
      S.delegateWorker.markAcknowledged(id, { now });
      assert.equal(db.getWorkerSession(id).hide_at, '', 'acknowledged_at is not a read signal');

      t.mock.timers.tick(24 * 60 * 60_000);
      await bindCold.flushMicrotasks();
      assert.ok(sessions.has(id), 'still present at +24 h');
      assert.equal(destroyCalls.length, 0, 'no hide ever fired');
      assert.equal(db.getWorkerSession(id).hidden_at, '', 'the row was never hidden');
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

// A FAILED worker additionally requires the OWNER to have opened it. A lead read alone does
// not schedule the hide; the owner's open (runtime.owner_opened_at_ms, stamped by the view
// frame) does, and then the max() still applies.
test('failed + lead read -> no hide_at; failed + owner opened at +10 min -> hidden at terminal_at + 1h', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const id = crypto.randomUUID();
      const db = bindCold.makeFakeDb();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth', report_path: path.join(dataDir, 'worker-reports', `${id}.md`) });
      const sessions = new Map();
      const session = bindCold.makeWorkerSession({ exitCode: 1, terminalOk: false });
      session.id = id;
      sessions.set(id, session);
      const destroyCalls = [];
      S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls }));

      let fakeNow = 1_700_000_000_000;
      const now = () => fakeNow;

      S.delegateWorker.retireWorkerOnExit(session, { now });
      const terminalAtMs = Date.parse(db.getWorkerSession(id).terminal_at);
      assert.equal(db.getWorkerSession(id).hide_at, '', 'failed + unread + unopened -> nothing scheduled');

      fakeNow += 5 * 60_000;
      bindCold.markLeadSeen(db, id, { atMs: fakeNow });
      S.delegateWorker.rearmRetention(id, { now });
      assert.equal(db.getWorkerSession(id).hide_at, '', 'a failed worker is kept until the OWNER opens it');
      assert.ok(sessions.has(id));

      fakeNow += 5 * 60_000; // +10 min: the owner opens it in a viewer
      bindCold.markOwnerOpened(db, id, { atMs: fakeNow });
      S.delegateWorker.rearmRetention(id, { now });
      assert.equal(Date.parse(db.getWorkerSession(id).hide_at), terminalAtMs + S.delegateWorker.AUTO_CLEAR_AFTER_MS, 'then hide_at = max(terminal_at + 1h, openedAt)');

      // The mock clock is still at 0 while fakeNow is +10 min, so the armed delay is 50 min - 1 s.
      t.mock.timers.tick(S.delegateWorker.AUTO_CLEAR_AFTER_MS - 10 * 60_000 - 60_000);
      assert.ok(sessions.has(id), 'still present at terminal + 59 min');
      t.mock.timers.tick(60_000);
      await bindCold.flushMicrotasks();
      assert.equal(sessions.has(id), false, 'gone at terminal + 1h');
      assert.equal(destroyCalls.length, 1);
      bindCold.assertHideBroadcastOnce(db);
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

// A worker open in a viewer is never hidden out from under the reader. _hideWorker refuses
// and re-arms; once the viewer closes, the next re-arm hides it.
test('_hideWorker defers while a viewer has the worker open, and hides once it closes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const warns = [];
  t.mock.method(console, 'warn', (...args) => { warns.push(args.map((a) => String(a)).join(' ')); });
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const id = crypto.randomUUID();
      const db = bindCold.makeFakeDb();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth', report_path: bindCold.writeReport(dataDir, id) });
      const sessions = new Map();
      const session = bindCold.makeWorkerSession();
      session.id = id;
      sessions.set(id, session);
      const destroyCalls = [];
      let open = true;
      S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls, isOpenByOwner: () => open }));

      const nowMs = 1_700_000_000_000;
      const now = () => nowMs;
      S.delegateWorker.retireWorkerOnExit(session, { now });
      bindCold.markLeadSeen(db, id, { atMs: nowMs });
      S.delegateWorker.rearmRetention(id, { now });

      t.mock.timers.tick(S.delegateWorker.AUTO_CLEAR_AFTER_MS);
      await bindCold.flushMicrotasks();
      assert.equal(destroyCalls.length, 0, 'the hide is refused while the worker is open');
      assert.ok(sessions.has(id));
      assert.equal(db.getWorkerSession(id).hidden_at, '', 'no hidden_at stamp for a deferred hide');
      assert.equal(warns.filter((w) => /deferring hide of .*open in a viewer/.test(w)).length, 1, 'exactly one log line per deferral episode');
      const deferralHideAt = Date.parse(db.getWorkerSession(id).hide_at);
      assert.ok(deferralHideAt > nowMs && deferralHideAt <= nowMs + 5 * 60_000, `re-armed soon (${deferralHideAt - nowMs} ms out) rather than dropped`);

      // A second tick inside the same episode must not log again.
      t.mock.timers.tick(60_000);
      await bindCold.flushMicrotasks();
      assert.equal(destroyCalls.length, 0);
      assert.equal(warns.filter((w) => /deferring hide of .*open in a viewer/.test(w)).length, 1, 'still one line');

      // The reader closes the viewer: the next re-arm hides it.
      open = false;
      S.delegateWorker.rearmRetention(id, { now });
      t.mock.timers.tick(S.delegateWorker.AUTO_CLEAR_AFTER_MS);
      await bindCold.flushMicrotasks();
      assert.equal(destroyCalls.length, 1, 'hidden once nothing has it open');
      assert.ok(db.getWorkerSession(id).hidden_at);
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

test('a restart between terminal and hide re-arms from the ORIGINAL persisted hide_at, never re-based', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const id = crypto.randomUUID();
      const db = bindCold.makeFakeDb();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'codex', route_alias: 'anthropic-oauth', report_path: path.join(dataDir, 'worker-reports', `${id}.md`) });
      // Simulate a worker that went terminal and had its retirement timer armed in a PRIOR
      // process -- hide_at is what that process persisted; this fresh process never armed an
      // in-memory timer for it at all (a restart loses every in-memory timeout, the whole
      // premise). The value is a LITERAL deliberately EARLIER than
      // terminal_at + AUTO_CLEAR_AFTER_MS (it is what the retired 60s consume/ack grace would
      // have persisted), so this proves the boot re-arm honours it verbatim, never re-basing
      // to the new terminal_at + retainMs rule.
      const terminalAtMs = 1_700_000_000_000;
      const hideAtMs = terminalAtMs + 60_000;
      db.updateWorkerSession(id, {
        terminal_at: new Date(terminalAtMs).toISOString(),
        terminal_status: 'exited',
        hide_at: new Date(hideAtMs).toISOString(),
      });

      const sessions = new Map(); // the worker's live session object is gone too, post-restart
      const destroyCalls = [];
      S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls }));

      // Boot happens well after terminal_at but before the original hide_at.
      const bootNow = hideAtMs - 10_000;
      const rearmed = S.delegateWorker.reloadRetirementsAtBoot({ now: () => bootNow });
      assert.equal(rearmed, 1);

      t.mock.timers.tick(9_999);
      assert.equal(destroyCalls.length, 0, 'not yet -- still before the original hide_at');
      t.mock.timers.tick(1);
      await bindCold.flushMicrotasks();
      assert.equal(destroyCalls.length, 1, 'fires exactly at the original hide_at');
      bindCold.assertHideBroadcastOnce(db);

      assert.equal(db.getWorkerSession(id).hide_at, new Date(hideAtMs).toISOString(), 'hide_at itself was never rewritten/re-based');
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

// The user path ("Clear N finished") still hides a terminal worker immediately, even
// though the automatic rule would keep an unread worker listed indefinitely. Mirrors
// handleWorkersRetire (lib/api/sessions.js:1042): retireWorkerLater(id, { hideAtMs: now(),
// reason: 'user' }).
test('user "Clear N finished" hides a terminal, unread worker immediately', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const id = crypto.randomUUID();
      const reportPath = bindCold.writeReport(dataDir, id);
      const db = bindCold.makeFakeDb();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth', report_path: reportPath });
      const sessions = new Map();
      const session = bindCold.makeWorkerSession();
      session.id = id;
      sessions.set(id, session);
      const destroyCalls = [];
      S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls }));

      let fakeNow = 1_700_000_000_000;
      const now = () => fakeNow;

      S.delegateWorker.retireWorkerOnExit(session, { now });
      S.delegateWorker.markConsumed(id, { now });
      const row = db.getWorkerSession(id);
      assert.ok(row.consumed_at, 'consumed');
      assert.equal(row.hide_at, '', 'consumption is not a read, so nothing is scheduled');
      assert.ok(sessions.has(id), 'still listed before the user clears it');

      // The user clicks "Clear N finished" -- handleWorkersRetire calls retireWorkerLater with
      // hideAtMs = now and reason 'user'. The user path is never deferred by the guard.
      S.delegateWorker.retireWorkerLater(id, { hideAtMs: now(), now, reason: 'user' });
      t.mock.timers.tick(0);
      await bindCold.flushMicrotasks();
      assert.equal(sessions.has(id), false, 'gone the moment the user clears it');
      assert.equal(destroyCalls.length, 1);
      assert.equal(destroyCalls[0].id, id);
      assert.ok(db.getWorkerSession(id).hidden_at, 'hidden_at is stamped');
      bindCold.assertHideBroadcastOnce(db);
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

test('hide never deletes the worker_sessions row or the report file, and calls only the injected destroySession(deleteSession:true)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const id = crypto.randomUUID();
      const reportPath = bindCold.writeReport(dataDir, id);
      const db = bindCold.makeFakeDb();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth', report_path: reportPath });
      const sessions = new Map();
      const session = bindCold.makeWorkerSession();
      session.id = id;
      sessions.set(id, session);
      const destroyCalls = [];
      S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls }));

      const nowMs = 1_700_000_000_000;
      const now = () => nowMs;
      S.delegateWorker.retireWorkerOnExit(session, { now });
      S.delegateWorker.markConsumed(id, { now });
      // The read is what schedules the hide; the row/report survival assertions below are the
      // point of this test, not the delay.
      bindCold.markLeadSeen(db, id, { atMs: nowMs });
      S.delegateWorker.rearmRetention(id, { now });
      t.mock.timers.tick(S.delegateWorker.AUTO_CLEAR_AFTER_MS);
      await bindCold.flushMicrotasks();

      assert.equal(destroyCalls.length, 1);
      assert.deepEqual(destroyCalls[0].opts, { deleteSession: true }, 'never a DELETE /api/session-shaped call, and never deleteSession:false');
      assert.equal(destroyCalls[0].reason, 'worker-retired');

      // The retired worker is still a row in worker_sessions (Recent Sessions/history reads
      // continue to see it) -- hidden_at is stamped, the row itself is never removed.
      const row = db.getWorkerSession(id);
      assert.ok(row, 'worker_sessions row must still exist after hide');
      assert.ok(row.hidden_at, 'hidden_at must be stamped once hide fires');
      assert.ok(fs.existsSync(reportPath), 'the report file must never be unlinked');
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

// A worker session destroyed by any path OTHER than
// the retirement timer itself (a user's ✕ / killSession, a restart teardown, a forced
// _destroySession) must not leave the retirement timer armed -- server.js's
// _destroySession calls delegateWorker.cancelRetirement(id) for a worker session, before the
// map removal, whenever reason !== 'worker-retired'. This test stands in for that call (the
// module under test has no server.js dependency of its own) and proves the timer never fires.
test('destroying a worker via a non-retirement path cancels the pending timer -- no late hide, no hidden_at stamp', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const id = crypto.randomUUID();
      const db = bindCold.makeFakeDb();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth', report_path: path.join(dataDir, 'worker-reports', `${id}.md`) });
      const sessions = new Map();
      const session = bindCold.makeWorkerSession({ exitCode: 1, terminalOk: false });
      session.id = id;
      sessions.set(id, session);
      const destroyCalls = [];
      S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls }));

      const nowMs = 1_700_000_000_000;
      const now = () => nowMs;

      // The worker goes terminal (FAILED) and the owner opens its review tab -- the hide is armed.
      S.delegateWorker.retireWorkerOnExit(session, { now });
      bindCold.markOwnerOpened(db, id, { atMs: nowMs });
      S.delegateWorker.rearmRetention(id, { now });
      assert.ok(db.getWorkerSession(id).hide_at, 'a retirement timer was armed');

      // Simulate server.js's _destroySession for a user-initiated kill: cancelRetirement
      // runs BEFORE the map removal, then the map removal itself happens.
      S.delegateWorker.cancelRetirement(id);
      sessions.delete(id);

      t.mock.timers.tick(S.delegateWorker.AUTO_CLEAR_AFTER_MS);
      await bindCold.flushMicrotasks();

      assert.equal(destroyCalls.length, 0, 'the cancelled timer must never call destroySession');
      assert.equal(db.getWorkerSession(id).hidden_at, '', 'hidden_at must never be stamped for a cancelled retirement');
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

// The guard (`reason !== 'worker-retired'`) must never make the retirement
// path cancel its OWN timer -- when nothing else tears the worker down first, hide still
// fires normally and stamps hidden_at exactly once.
test('the retirement path itself is unaffected by the cancel guard -- hidden_at is stamped exactly once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const id = crypto.randomUUID();
      const db = bindCold.makeFakeDb();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth', report_path: path.join(dataDir, 'worker-reports', `${id}.md`) });
      const sessions = new Map();
      const session = bindCold.makeWorkerSession();
      session.id = id;
      sessions.set(id, session);
      const destroyCalls = [];
      S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls }));

      const nowMs = 1_700_000_000_000;
      const now = () => nowMs;

      S.delegateWorker.retireWorkerOnExit(session, { now });
      bindCold.markLeadSeen(db, id, { atMs: nowMs });
      S.delegateWorker.rearmRetention(id, { now });
      t.mock.timers.tick(S.delegateWorker.AUTO_CLEAR_AFTER_MS);
      await bindCold.flushMicrotasks();

      assert.equal(destroyCalls.length, 1, 'the retirement timer fires exactly once');
      assert.equal(destroyCalls[0].reason, 'worker-retired');
      assert.ok(db.getWorkerSession(id).hidden_at, 'hidden_at is stamped exactly once');
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

// server.js's _sessionPayload cold-reads worker_failure
// off the worker_sessions row exactly once per session (s._workerFailureLoaded), the same
// way it already caches surfacePreference. Runs the ACTUAL sliced source of that caching
// block from server.js (never a reimplementation, so this fails if either side of the
// contract -- field names, invalidation site -- drifts), against delegate-worker.js's real
// markWorkerTerminal/retireWorkerOnExit.
// A worker opens in Term like every other session. Runs the real
// sliced server.js caching block; only an explicit stored preference row changes the surface.
test('a worker with no preference row gets surfacePreference "", and a stored preference still wins', () => {
  const serverSrc = require('../../helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const startMarker = '  if (s._surfacePreferenceLoaded !== true && allowColdRead) {';
  const endMarker = '  const workerFailure = s._workerFailure || null;';
  const startIdx = serverSrc.indexOf(startMarker);
  const endIdx = serverSrc.indexOf(endMarker, startIdx);
  assert.ok(startIdx >= 0 && endIdx > startIdx, 'surface/worker_failure block not found in server.js -- update the markers');
  const compute = bindCold.bindColdMarkers(new Function('s', 'allowColdRead', 'dbModule', 'loadWorkerColdMarkers', '_stampWorkerRouteDecision', `${serverSrc.slice(startIdx, endIdx + endMarker.length)}\nreturn { surfacePreference };`), serverSrc);
  const dbModule = (row) => ({ getSessionSurfacePreference() { return row; }, getWorkerSession() { return null; } });
  assert.equal(compute({ agentRole: 'worker', id: 'w1' }, true, dbModule(null)).surfacePreference, '');
  assert.equal(compute({ agentRole: 'worker', id: 'w2' }, true, dbModule({ surface: 'conv' })).surfacePreference, 'conv');
  assert.equal(compute({ agentRole: 'worker', id: 'w3' }, true, dbModule({ surface: 'cli' })).surfacePreference, 'cli');
});

test('a worker\'s classified failure reaches the NEXT session-list payload, and the payload cold-read is cached again after that', async () => {
  const serverSrc = require('../../helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const startMarker = '  if (s._surfacePreferenceLoaded !== true && allowColdRead) {';
  const endMarker = '  const workerFailure = s._workerFailure || null;';
  const startIdx = serverSrc.indexOf(startMarker);
  const endIdx = serverSrc.indexOf(endMarker, startIdx);
  assert.ok(startIdx >= 0 && endIdx > startIdx, 'worker_failure caching block not found in server.js -- source drifted, update the markers');
  const slice = serverSrc.slice(startIdx, endIdx + endMarker.length);
  // eslint-disable-next-line no-new-func -- executes the real server.js text, not a copy.
  const computePayloadFields = bindCold.bindColdMarkers(new Function('s', 'allowColdRead', 'dbModule', 'loadWorkerColdMarkers', '_stampWorkerRouteDecision',
    `${slice}\nreturn { surfacePreference, workerFailure };`), serverSrc);

  await bindCold.withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth', report_path: path.join(dataDir, 'worker-reports', `${id}.md`) });
    let dbReads = 0;
    const dbModule = {
      getSessionSurfacePreference() { return null; },
      getWorkerSession(workerId) { dbReads++; return db.getWorkerSession(workerId); },
    };
    const session = { agentRole: 'worker', id };
    const sessions = new Map([[id, session]]);
    S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls: [] }));

    // Payload before any failure: worker_failure is null, and the DB got read exactly once.
    let fields = computePayloadFields(session, true, dbModule);
    assert.equal(fields.workerFailure, null);
    assert.equal(dbReads, 1);

    // A second payload built off the SAME (still-cached) session must NOT re-read the DB.
    fields = computePayloadFields(session, true, dbModule);
    assert.equal(fields.workerFailure, null);
    assert.equal(dbReads, 1, 'cache hit -- no second DB read before anything changed');

    // The worker fails. This is delegate-worker.js's REAL markWorkerTerminal, called the
    // way retireWorkerOnExit calls it.
    const failure = { source: 'stream', class: 'transient', http_status: 429, code: '1301', message: 'rate limited', retry_after_ms: 2000 };
    S.delegateWorker.markWorkerTerminal(id, { terminalStatus: 'failed', failure, now: () => 1_700_000_000_000 });
    assert.equal(session._workerFailureLoaded, false, 'markWorkerTerminal must invalidate the payload cache on the live session');

    // The NEXT payload after the failure cold-reads the row and carries the classified
    // failure object -- and the DB read count actually incremented (proves it re-read).
    fields = computePayloadFields(session, true, dbModule);
    assert.equal(dbReads, 2, 'the cache was invalidated, so this payload re-reads the row');
    assert.deepEqual(fields.workerFailure, failure);

    // Cache re-armed: a further payload does not re-read again.
    fields = computePayloadFields(session, true, dbModule);
    assert.equal(dbReads, 2, 'cache re-armed -- no third DB read');
    assert.deepEqual(fields.workerFailure, failure);
  });
});

// Same fix, exercised through retireWorkerOnExit (the actual PTY-exit call site) instead of
// calling markWorkerTerminal directly -- covers the unconditional invalidation added there
// for a racing/duplicate exit-path call on an already-terminal row.
test('retireWorkerOnExit also invalidates the payload cache, even for an already-terminal row', async () => {
  await bindCold.withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth', report_path: path.join(dataDir, 'worker-reports', `${id}.md`) });
    const session = bindCold.makeWorkerSession({ exitCode: 1, terminalOk: false });
    session.id = id;
    const sessions = new Map([[id, session]]);
    S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls: [] }));

    S.delegateWorker.retireWorkerOnExit(session, { now: () => 1_700_000_000_000 });
    assert.equal(session._workerFailureLoaded, false, 'first exit call invalidates');

    // Simulate a payload having re-cached in between (as it would in production).
    session._workerFailureLoaded = true;
    session._workerFailure = { stale: true };

    // A second, racing/duplicate exit-path call for the SAME already-terminal row.
    S.delegateWorker.retireWorkerOnExit(session, { now: () => 1_700_000_000_000 });
    assert.equal(session._workerFailureLoaded, false, 'a duplicate exit call must still invalidate, even though the row was already terminal');
    assert.equal(session._workerFailure, null);
  });
});

// Live finding: a resumed GLM worker (generation 2) reached report_ready while the
// main-thread write lock failed FAST (SQLITE_WRITE_LOCK_BUSY at updateWorkerSession), and the
// old catch's early `return` also skipped publishWorkerEvent (the wait wake) and the terminal
// sentinel -- a lead's whole-set wait then slept its full 240s to woke_on:"timeout". The fix
// retries the WHOLE markWorkerTerminal call on a transient lock error; these two tests pin it.
test('a SQLITE_WRITE_LOCK_BUSY on the terminal stamp is retried, then stamps the row and writes the terminal sentinel', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const id = crypto.randomUUID();
      const db = bindCold.makeFakeDb();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth', report_path: path.join(dataDir, 'worker-reports', `${id}.md`) });
      const realUpdate = db.updateWorkerSession.bind(db);
      let attempts = 0, stampAttempts = 0;
      db.updateWorkerSession = (workerId, patch) => {
        attempts += 1;
        if (patch && 'terminal_at' in patch) stampAttempts += 1; // the stamp write under test (event-receipt/hide_at writes are other callers)
        if (attempts === 1) throw Object.assign(new Error('busy'), { code: 'SQLITE_WRITE_LOCK_BUSY' });
        return realUpdate(workerId, patch);
      };
      S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions: new Map([[id, { agentRole: 'worker', id }]]), destroyCalls: [] }));
      const nowMs = 1_700_000_000_000;
      S.delegateWorker.markWorkerTerminal(id, { terminalStatus: 'report_ready', now: () => nowMs });
      let row = db.getWorkerSession(id);
      assert.equal(row.terminal_at, '', 'nothing is stamped while the write lock is busy');
      assert.equal(row.terminal_status, '');
      assert.equal(fs.existsSync(path.join(dataDir, 'worker-reports', `${id}.terminal.json`)), false, 'no sentinel before the retry lands');
      // The first retry is armed at 100 * (retry + 1) = 100ms; the mocked
      // timer fires it and the retry does the stamp + publish + sentinel itself.
      t.mock.timers.tick(100);
      await bindCold.flushMicrotasks();
      row = db.getWorkerSession(id);
      assert.equal(stampAttempts, 2, 'the first stamp threw busy; exactly one retry re-ran the stamp');
      assert.equal(row.terminal_status, 'report_ready');
      assert.equal(row.terminal_at, new Date(nowMs).toISOString(), 'the retry stamps the terminal_at it was asked with');
      await S.delegateWorker._terminalJournalSettled();
      assert.equal(fs.existsSync(path.join(dataDir, 'worker-reports', `${id}.terminal.json`)), true, 'the terminal sentinel exists after the retry');
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

// The whole hide-rule truth table, driven through the ONE public entry (rearmRetention), so
// each row pins both the computed instant AND the persisted hide_at ('' = nothing scheduled). A
// reintroduced 4 h fallback or a failure-blind rule fails this table. `HOUR`/`T0` are literal so
// the expected values are readable in the diff.
const HOUR = 60 * 60 * 1000;
const T0 = Date.parse('2026-11-29T00:00:00.000Z');
const at = (ms) => new Date(T0 + ms).toISOString();

test('rearmRetention truth table (read+1h, failed needs an owner open, unread stays)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const db = bindCold.makeFakeDb();
      const sessions = new Map();
      S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls: [] }));
      const runtime = (fields) => JSON.stringify({ generation: 1, ...fields });
      // [name, rowPatch, runtimeJson, expected hide_at offset in ms | null]
      const rows = [
        ['no terminal_at at all', { terminal_at: '' }, runtime({}), null],
        ['unparseable terminal_at', { terminal_at: 'not-a-date' }, runtime({}), null],
        ['report_ready, never read', { terminal_at: at(0), terminal_status: 'report_ready' }, runtime({}), null],
        ['exit-code failure with no read and no open', { terminal_at: at(0), terminal_status: 'failed' }, runtime({}), null],
        ['read inside the window -> terminal_at + 1h', { terminal_at: at(0), terminal_status: 'report_ready' }, runtime({ lead_seen: { generation: 1, at_ms: T0 + 5 * 60_000 } }), HOUR],
        ['read after the window -> the read', { terminal_at: at(0), terminal_status: 'report_ready' }, runtime({ lead_seen: { generation: 1, at_ms: T0 + 2 * HOUR } }), 2 * HOUR],
        ['delivered-report read is a read source', { terminal_at: at(0), terminal_status: 'report_ready' }, runtime({ report_delivered_generation: 1, report_delivered_at_ms: T0 + 10 * HOUR }), 10 * HOUR],
        ['earliest of the two sources wins', { terminal_at: at(0), terminal_status: 'report_ready' }, runtime({ lead_seen: { generation: 1, at_ms: T0 + 2 * HOUR }, report_delivered_generation: 1, report_delivered_at_ms: T0 + 3 * HOUR }), 2 * HOUR],
        ['another generation\'s lead_seen is ignored', { terminal_at: at(0), terminal_status: 'report_ready' }, runtime({ lead_seen: { generation: 2, at_ms: T0 + 5 * HOUR } }), null],
        ['another generation\'s delivered stamp is ignored', { terminal_at: at(0), terminal_status: 'report_ready' }, runtime({ report_delivered_generation: 2, report_delivered_at_ms: T0 + 5 * HOUR }), null],
        ['failed + lead read only -> still nothing', { terminal_at: at(0), terminal_status: 'failed' }, runtime({ lead_seen: { generation: 1, at_ms: T0 + 5 * 60_000 } }), null],
        ['failed + owner opened at +10 min -> terminal_at + 1h', { terminal_at: at(0), terminal_status: 'failed' }, runtime({ owner_opened_at_ms: { generation: 1, at_ms: T0 + 10 * 60_000 } }), HOUR],
        ['failed + owner opened at +2 h -> the open', { terminal_at: at(0), terminal_status: 'failed' }, runtime({ owner_opened_at_ms: { generation: 1, at_ms: T0 + 2 * HOUR } }), 2 * HOUR],
        ["another generation's owner open is ignored", { terminal_at: at(0), terminal_status: 'failed' }, runtime({ owner_opened_at_ms: { generation: 3, at_ms: T0 + 2 * HOUR } }), null],
        ['failure_json is a failure signal too', { terminal_at: at(0), terminal_status: 'exited', failure_json: '{"class":"boom"}' }, runtime({ lead_seen: { generation: 1, at_ms: T0 + 5 * HOUR } }), null],
        ['an empty failure_json is not a failure', { terminal_at: at(0), terminal_status: 'exited', failure_json: '{}' }, runtime({ lead_seen: { generation: 1, at_ms: T0 + 5 * HOUR } }), 5 * HOUR],
      ];
      for (const [name, patch, runtimeJson, expectedOffset] of rows) {
        const id = crypto.randomUUID();
        db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', runtime_json: runtimeJson });
        db.updateWorkerSession(id, patch);
        S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions: new Map([[id, { agentRole: 'worker', id }]]), destroyCalls: [] }));
        const armed = S.delegateWorker.rearmRetention(id, { now: () => T0 });
        const row = db.getWorkerSession(id);
        if (expectedOffset == null) {
          assert.equal(armed, null, `${name}: rearmRetention returns null`);
          assert.equal(row.hide_at, '', `${name}: hide_at is cleared`);
        } else {
          assert.equal(armed, T0 + expectedOffset, `${name}: the computed instant`);
          assert.equal(row.hide_at, at(expectedOffset), `${name}: the persisted hide_at`);
        }
        S.delegateWorker._resetRetentionTimersForTest();
      }
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

// Every input change re-arms through the one rule: the rule stays one
// timer per worker id at scale, and a boot reload re-arms exactly the rows that have a hide_at
// (never an unread one, never a hidden one).
test('200 finished workers keep exactly one timer each; boot re-arms only the persisted hide_at rows', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const db = bindCold.makeFakeDb();
      const sessions = new Map();
      const ids = [];
      for (let i = 0; i < 200; i++) {
        const id = crypto.randomUUID();
        ids.push(id);
        db.insertWorkerSession({ ctm_session_id: id, agent: 'claude' });
        db.updateWorkerSession(id, { terminal_at: new Date(T0).toISOString(), terminal_status: 'report_ready' });
        const session = bindCold.makeWorkerSession();
        session.id = id;
        sessions.set(id, session);
      }
      const destroyCalls = [];
      S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls }));
      const now = () => T0;
      for (const id of ids) {
        bindCold.markLeadSeen(db, id, { atMs: T0 });
        S.delegateWorker.rearmRetention(id, { now });
        // Re-arming twice must replace, never stack.
        S.delegateWorker.rearmRetention(id, { now });
      }
      const pendings = S.delegateWorker.listPendingRetirements();
      assert.equal(pendings.length, 200, '200 terminal, live rows');
      assert.equal(new Set(pendings.map((p) => p.ctm_session_id)).size, 200, 'one row per id');
      t.mock.timers.tick(HOUR);
      await bindCold.flushMicrotasks(300);
      // Exactly one hide per worker: a stacked (double-armed) timer would call destroySession a
      // second time for the same id, so this count is the anti-stacking proof.
      assert.equal(destroyCalls.length, 200, 'every read worker hides exactly once at terminal_at + 1h');
      assert.equal(new Set(destroyCalls.map((c) => c.id)).size, 200, 'no id is hidden twice');
      assert.equal(db.getWorkerSession(ids[0]).hidden_at !== '', true, 'hidden_at stamped');
      t.mock.timers.tick(2 * HOUR);
      await bindCold.flushMicrotasks(20);
      assert.equal(destroyCalls.length, 200, 'nothing re-fires later');
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

test('boot reload re-arms only rows that already carry a hide_at (an unread row is left alone)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const db = bindCold.makeFakeDb();
      const readId = crypto.randomUUID();
      const unreadId = crypto.randomUUID();
      const hiddenId = crypto.randomUUID();
      for (const id of [readId, unreadId, hiddenId]) {
        db.insertWorkerSession({ ctm_session_id: id, agent: 'claude' });
        db.updateWorkerSession(id, { terminal_at: new Date(T0).toISOString(), terminal_status: 'report_ready', hide_at: new Date(T0 + HOUR).toISOString() });
      }
      db.updateWorkerSession(hiddenId, { hidden_at: new Date(T0 + 1000).toISOString() });
      db.updateWorkerSession(unreadId, { hide_at: '' });
      const destroyCalls = [];
      S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions: new Map(), destroyCalls }));
      const rearmed = S.delegateWorker.reloadRetirementsAtBoot({ now: () => T0 });
      assert.equal(rearmed, 1, 'only the row with a persisted hide_at is re-armed (the hidden and the unread row are not)');
      t.mock.timers.tick(2 * HOUR);
      await bindCold.flushMicrotasks();
      assert.deepEqual(destroyCalls.map((c) => c.id), [readId], 'only that row fires');
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

// Read signal: the two read sources are generation-fenced and the predicate
// itself never mistakes notice bookkeeping for a read.
test('leadReadAtMs takes the earlier generation-matched source, else null', () => {
  const row = (runtime, generation = 1) => ({ generation, terminal_at: at(0), runtime_json: JSON.stringify(runtime) });
  assert.equal(S.delegateWorker.leadReadAtMs(row({})), null, 'neither source -> null');
  assert.equal(S.delegateWorker.leadReadAtMs(row({ lead_seen: { generation: 1, at_ms: T0 + 5 } })), T0 + 5);
  assert.equal(S.delegateWorker.leadReadAtMs(row({ report_delivered_generation: 1, report_delivered_at_ms: T0 + 9 })), T0 + 9);
  assert.equal(S.delegateWorker.leadReadAtMs(row({ lead_seen: { generation: 1, at_ms: T0 + 9 }, report_delivered_generation: 1, report_delivered_at_ms: T0 + 5 })), T0 + 5, 'the earlier of the two');
  assert.equal(S.delegateWorker.leadReadAtMs(row({ lead_seen: { generation: 2, at_ms: T0 + 5 }, report_delivered_generation: 1, report_delivered_at_ms: T0 + 9 })), T0 + 9, 'a stale generation is skipped, not fatal');
  assert.equal(S.delegateWorker.leadReadAtMs(row({ lead_seen: { generation: 2, at_ms: T0 + 5 } })), null, 'another generation alone -> null');
  assert.equal(S.delegateWorker.leadReadAtMs({ generation: 1, runtime_json: 'not json' }), null, 'an unreadable runtime is a null read, never a throw');
  // isFailedRow: the terminal_status flag or a non-trivial failure_json.
  assert.equal(S.delegateWorker.isFailedRow({ terminal_status: 'failed' }), true);
  assert.equal(S.delegateWorker.isFailedRow({ terminal_status: 'exited', failure_json: '{"class":"x"}' }), true);
  assert.equal(S.delegateWorker.isFailedRow({ terminal_status: 'exited', failure_json: '{}' }), false);
  assert.equal(S.delegateWorker.isFailedRow({ terminal_status: 'report_ready', failure_json: '' }), false);
  assert.equal(S.delegateWorker.isFailedRow(null), false);
});