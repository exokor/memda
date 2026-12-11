'use strict';
// stopWorkerSession cases,
// driven with injected deps (fake db, fake proxy supervisor, fake live session).
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { stopWorkerSession } = require('../lib/session-create/worker-stop');
const { NEXT_STEPS } = require('../lib/worker-failure-classify');

const WORKER = '5e55fb2c-5e55-4941-8953-1127d0010616';
const LEAD = '5e5528ac-5e55-4278-8bec-c23227d6a8cf';
const OTHER_LEAD = '5e55e3a7-5e55-4158-8d49-4f120360fef0';
const PROXIED_LAUNCH = JSON.stringify({ requestPolicy: { revision: 'p1' }, route: 'glm-route' });

// `repairExitedWorkerRow` is injectable
// so the verb's "a dead-but-unstamped worker is repaired before the verb answers" branch can be
// driven directly. Default: absent, so every existing test runs the verb exactly as before.
function makeWorld({ row, extraRows = {}, proxyResult, liveWorker = true, repairExitedWorkerRow, repairStamps = true } = {}) {
  const kills = [];
  const updates = [];
  const proxyCalls = [];
  const repairCalls = [];
  const workerRow = row === null ? null : { ctm_session_id: WORKER, parent_ctm_session_id: LEAD, generation: 2, terminal_at: '', terminal_status: '', launch_json: PROXIED_LAUNCH, runtime_json: JSON.stringify({ keep: 'me' }), ...row };
  const rows = { [WORKER]: workerRow, ...extraRows };
  const worker = { id: WORKER, agentRole: 'worker', _exitCode: null, ptyProcess: { kill: (...args) => kills.push(args) } };
  const lead = { id: LEAD, cwd: '/tmp', cmd: 'claude' };
  const deps = {
    dbModule: {
      getWorkerSession: (id) => rows[id] || null,
      updateWorkerSession: (id, patch) => { updates.push([id, patch]); return true; },
    },
    getSession: (id) => (id === LEAD || id === OTHER_LEAD ? { ...lead, id } : (id === WORKER && liveWorker ? worker : null)),
    oauthProxySupervisor: {
      stopWorkerBudget: async (id, record) => { proxyCalls.push([id, record]); return proxyResult || { accepted: true, stop: record }; },
    },
  };
  const helpers = { resolveParent: (_deps, input) => ({ parent_ctm_session_id: input, parent_resolution: 'live' }) };
  if (typeof repairExitedWorkerRow === 'function') {
    helpers.repairExitedWorkerRow = (id) => {
      repairCalls.push(id);
      const repaired = repairExitedWorkerRow(id, { row: rows[id], worker });
      // a real repair stamps the row it repaired; the fake mirrors that so the verb's re-read sees it
      if (repairStamps && repaired && rows[id]) rows[id] = { ...rows[id], terminal_at: '2026-10-26T00:00:00.000Z', terminal_status: repaired === 'lost' ? 'failed' : 'report_ready' };
      return repaired;
    };
  }
  const stop = (opts = {}) => stopWorkerSession(WORKER, { parentAgentSessionId: LEAD, ...opts }, deps, helpers);
  return { deps, helpers, worker, rows, kills, updates, proxyCalls, repairCalls, stop };
}

describe('stopWorkerSession', () => {
  it('a terminal row answers already_terminal with http_status 200 and touches nothing', async () => {
    // Moved the live-process lookup INTO this branch:
    // a terminal row whose process is gone still answers exactly this (process_stopped:false); the same
    // row with the process still alive now ends it (tests/worker-stop-lingering.test.js).
    for (const row of [{ terminal_at: '2026-10-11T00:00:00Z' }, { terminal_status: 'report_ready' }, { terminal_status: 'failed' }, { terminal_status: 'exited' }]) {
      const w = makeWorld({ row, liveWorker: false });
      const result = await w.stop({ mode: 'now' });
      assert.equal(result.accepted, false);
      assert.equal(result.code, 'already_terminal');
      assert.equal(result.http_status, 200);
      assert.equal(result.terminal_status, row.terminal_status || '');
      assert.equal(result.process_stopped, false);
      assert.equal(w.kills.length, 0);
      assert.equal(w.proxyCalls.length, 0);
      assert.equal(w.updates.length, 0);
    }
  });

  it('another lead gets 403 worker_not_owned; no record, no signal', async () => {
    const w = makeWorld({ row: { parent_ctm_session_id: OTHER_LEAD } });
    const result = await w.stop({ mode: 'now' });
    assert.equal(result.code, 'worker_not_owned');
    assert.equal(result.http_status, 403);
    assert.equal(result.next_step, require('../lib/worker-failure-classify').nextStepFor({ code: 'worker_not_owned' }));
    assert.equal(w.kills.length + w.proxyCalls.length + w.updates.length, 0);
  });

  it('a worker caller gets 403 worker_nesting_refused relayed from checkCallerAuthority', async () => {
    const w = makeWorld({ extraRows: { [OTHER_LEAD]: { ctm_session_id: OTHER_LEAD } } });
    const result = await stopWorkerSession(WORKER, { parentAgentSessionId: OTHER_LEAD }, w.deps, w.helpers);
    assert.equal(result.accepted, false);
    assert.equal(result.code, 'worker_nesting_refused');
    assert.equal(result.http_status, 403);
    assert.equal(w.kills.length + w.proxyCalls.length, 0);
  });

  it('an unresolved caller is 403 caller_unresolved', async () => {
    const w = makeWorld({});
    const result = await stopWorkerSession(WORKER, {}, w.deps, w.helpers);
    assert.equal(result.code, 'caller_unresolved');
    assert.equal(result.http_status, 403);
  });

  it('mode "later" is 400 mode_invalid; a grace outside 15000..600000 (or non-integer) is 400 grace_ms_invalid', async () => {
    const w = makeWorld({});
    const bad = await w.stop({ mode: 'later' });
    assert.equal(bad.code, 'mode_invalid');
    assert.equal(bad.http_status, 400);
    for (const graceMs of [14999, 600001, 1.5, '120000', null]) {
      const result = await w.stop({ graceMs });
      assert.equal(result.code, 'grace_ms_invalid', String(graceMs));
      assert.equal(result.http_status, 400);
    }
    assert.equal((await stopWorkerSession('not-a-session', {}, w.deps, w.helpers)).http_status, 400);
    assert.equal(w.kills.length + w.proxyCalls.length + w.updates.length, 0);
  });

  it('a missing row is 404 worker_not_found', async () => {
    const w = makeWorld({ row: null });
    const result = await w.stop({});
    assert.equal(result.code, 'worker_not_found');
    assert.equal(result.http_status, 404);
  });

  it('mode now: journals the record through the proxy, then SIGTERMs the live process with reason worker_lead_stop', async () => {
    const w = makeWorld({});
    const result = await w.stop({ mode: 'now', reason: 'off scope' });
    assert.equal(result.accepted, true);
    assert.equal(result.status, 'stopping');
    assert.equal(result.mode, 'now');
    assert.equal(result.generation, 2);
    assert.equal(result.ctm_session_id, WORKER);
    assert.equal(result.next_step, NEXT_STEPS.worker_lead_stop);
    assert.equal(w.proxyCalls.length, 1);
    const [id, record] = w.proxyCalls[0];
    assert.equal(id, WORKER);
    assert.deepEqual({ ...record, at: 0 }, { type: 'stop', kind: 'worker_lead_stop', generation: 2, mode: 'now', reason: 'off scope', requestedBy: LEAD, at: 0 });
    assert.equal(result.stop_record_at_ms, record.at);
    assert.deepEqual(w.kills, [['SIGTERM']]);
    assert.equal(w.worker._killReason, 'worker_lead_stop');
    assert.equal(w.updates.length, 0, 'a journaled stop does not also write the row');
  });

  it('mode now on an already-exited process sends no signal', async () => {
    const w = makeWorld({});
    w.worker._exitCode = 0;
    assert.equal((await w.stop({ mode: 'now' })).accepted, true);
    assert.equal(w.kills.length, 0);
  });

  it('the reason is bounded to 512 chars', async () => {
    const w = makeWorld({});
    await w.stop({ reason: 'x'.repeat(900) });
    assert.equal(w.proxyCalls[0][1].reason.length, 512);
  });

  it('after_turn: no immediate signal; one unref\'d grace timer SIGTERMs a still-live session at graceMs', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = makeWorld({});
    const result = await w.stop({ mode: 'after_turn', graceMs: 20000 });
    assert.equal(result.accepted, true);
    assert.equal(result.mode, 'after_turn');
    assert.ok(w.worker._leadStopTimer, 'the timer is stored on the session');
    assert.equal(w.kills.length, 0);
    t.mock.timers.tick(19999);
    assert.equal(w.kills.length, 0);
    t.mock.timers.tick(1);
    assert.deepEqual(w.kills, [['SIGTERM']]);
    assert.equal(w.worker._killReason, 'worker_lead_stop');
    assert.equal(w.worker._leadStopTimer, null);
  });

  it('after_turn: the grace timer is a no-op when the session already exited', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = makeWorld({});
    await w.stop({ graceMs: 15000 });
    w.worker._exitCode = 0;
    t.mock.timers.tick(15000);
    assert.equal(w.kills.length, 0);
    assert.equal(w.worker._killReason, undefined);
  });

  describe('proxyless after_turn: first new turn ends the worker', () => {
    function fakeObserver() {
      const listeners = new Set();
      return {
        listeners,
        onEvent: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
        emit: (event) => { for (const fn of [...listeners]) fn(event); },
      };
    }
    const PROXYLESS = { launch_json: '{}' };

    it('no kill before a turn; one SIGTERM on the first turn event; the grace timer is cleared', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const w = makeWorld({ row: PROXYLESS });
      const obs = fakeObserver();
      w.worker._workerTurnCounter = obs;
      await w.stop({ mode: 'after_turn', graceMs: 20000 });
      assert.equal(obs.listeners.size, 1);
      obs.emit({ type: 'tool' });
      obs.emit({ type: 'tool_result' });
      assert.equal(w.kills.length, 0);
      obs.emit({ type: 'turn' });
      assert.deepEqual(w.kills, [['SIGTERM']]);
      assert.equal(w.worker._killReason, 'worker_lead_stop');
      assert.equal(w.worker._leadStopTimer, null);
      assert.equal(obs.listeners.size, 0);
      obs.emit({ type: 'turn' });
      t.mock.timers.tick(20000);
      assert.equal(w.kills.length, 1);
    });

    it('a terminal event before any turn unsubscribes without a kill', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const w = makeWorld({ row: PROXYLESS });
      const obs = fakeObserver();
      w.worker._workerTurnCounter = obs;
      await w.stop({ mode: 'after_turn', graceMs: 20000 });
      obs.emit({ type: 'terminal' });
      assert.equal(obs.listeners.size, 0);
      obs.emit({ type: 'turn' });
      assert.equal(w.kills.length, 0);
    });

    it('a second after_turn stop replaces the subscription: one kill on the next turn', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const w = makeWorld({ row: PROXYLESS });
      const obs = fakeObserver();
      w.worker._workerTurnCounter = obs;
      await w.stop({ mode: 'after_turn', graceMs: 20000 });
      await w.stop({ mode: 'after_turn', graceMs: 30000 });
      assert.equal(obs.listeners.size, 1);
      obs.emit({ type: 'turn' });
      assert.equal(w.kills.length, 1);
      assert.equal(obs.listeners.size, 0);
    });

    it('the grace timer firing unsubscribes the observer', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const w = makeWorld({ row: PROXYLESS });
      const obs = fakeObserver();
      w.worker._workerTurnCounter = obs;
      await w.stop({ mode: 'after_turn', graceMs: 15000 });
      t.mock.timers.tick(15000);
      assert.equal(w.kills.length, 1);
      assert.equal(obs.listeners.size, 0);
    });

    it('a proxied (journaled) after_turn does not subscribe', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const w = makeWorld({});
      const obs = fakeObserver();
      w.worker._workerTurnCounter = obs;
      await w.stop({ mode: 'after_turn', graceMs: 20000 });
      assert.equal(obs.listeners.size, 0);
      assert.equal(w.worker._leadStopUnsubscribe == null, true);
      obs.emit({ type: 'turn' });
      assert.equal(w.kills.length, 0);
    });

    it('no observer: grace timer only', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const w = makeWorld({ row: PROXYLESS });
      await w.stop({ mode: 'after_turn', graceMs: 15000 });
      assert.ok(w.worker._leadStopTimer);
      t.mock.timers.tick(15000);
      assert.deepEqual(w.kills, [['SIGTERM']]);
    });

    it('Read repair: a repair whose stamp is still riding the retry (row unstamped) is already_terminal, never stopping', async () => {
      // The real repair calls retireWorkerOnExit, whose write can be busy -- the chain lands it later. The
      // process is dead either way, so the verb answers terminal from the repair verdict, not from the row.
      const w = makeWorld({ repairExitedWorkerRow: () => 'retired', repairStamps: false });
      w.worker._exitCode = 0;
      const result = await w.stop({ mode: 'now' });
      assert.equal(result.accepted, false);
      assert.equal(result.code, 'already_terminal');
      assert.equal(result.status, 'terminal');
      assert.equal(result.repaired, 'retired');
      assert.equal(result.terminal_status, '', 'the row is not stamped yet; the verdict still names the process terminal');
      assert.equal(w.kills.length, 0);
      assert.equal(w.proxyCalls.length, 0);
      assert.equal(w.updates.length, 0);
    });
  });

  it('a proxyless row stores runtime_json.leadStop without clobbering other runtime keys, and never calls the proxy', async () => {
    const w = makeWorld({ row: { launch_json: '{}' } });
    const result = await w.stop({ mode: 'now', reason: 'r' });
    assert.equal(result.accepted, true);
    assert.equal(w.proxyCalls.length, 0);
    assert.equal(w.updates.length, 1);
    const runtime = JSON.parse(w.updates[0][1].runtime_json);
    assert.equal(runtime.keep, 'me');
    assert.equal(runtime.leadStop.kind, 'worker_lead_stop');
    assert.equal(runtime.leadStop.requestedBy, LEAD);
    assert.equal(runtime.leadStop.at, result.stop_record_at_ms);
    assert.deepEqual(w.kills, [['SIGTERM']]);
  });

  it('a proxied worker with no live budget (404) or an existing stop (409) falls through: row record + still signals', async () => {
    for (const proxyResult of [{ accepted: false, code: 'worker_budget_not_found' }, { accepted: false, code: 'budget_stopped' }]) {
      const w = makeWorld({ proxyResult });
      const result = await w.stop({ mode: 'now' });
      assert.equal(result.accepted, true);
      assert.equal(w.proxyCalls.length, 1);
      assert.equal(JSON.parse(w.updates[0][1].runtime_json).leadStop.kind, 'worker_lead_stop');
      assert.deepEqual(w.kills, [['SIGTERM']]);
    }
  });

  it('a worker with no live session still records the stop and answers stopping', async () => {
    const w = makeWorld({ liveWorker: false });
    const result = await w.stop({ mode: 'now' });
    assert.equal(result.accepted, true);
    assert.equal(w.proxyCalls.length, 1);
    assert.equal(w.kills.length, 0);
  });

  // A dead process whose row lost its
  // exit-time stamp must be repaired BEFORE the verb decides, so the answer is the truth
  // (`already_terminal`) and never `stopping` on a process that no longer exists.
  describe('Read repair: a dead-but-unstamped worker is repaired before the verb answers', () => {
    it('Read repair: an exited worker with an unstamped row is repaired, then refused already_terminal with repaired', async () => {
      const w = makeWorld({ repairExitedWorkerRow: () => 'retired' });
      w.worker._exitCode = 0; // a real exited session keeps its ptyProcess object
      const result = await w.stop({ mode: 'now' });
      assert.deepEqual(result, {
        accepted: false, code: 'already_terminal', ctm_session_id: WORKER, http_status: 200,
        terminal_status: 'report_ready', generation: 2, status: 'terminal', repaired: 'retired',
        process_stopped: false, // The repaired process is dead, so there is nothing left to end
      });
      assert.deepEqual(w.repairCalls, [WORKER]);
      assert.equal(w.kills.length, 0);
      assert.equal(w.proxyCalls.length, 0);
      assert.equal(w.updates.length, 0, 'the stop record is never written for a terminal row');
    });

    it('Read repair: a repair answering lost stamps failed and the verb refuses already_terminal with repaired', async () => {
      const w = makeWorld({ liveWorker: false, repairExitedWorkerRow: () => 'lost' });
      const result = await w.stop({ mode: 'now' });
      assert.equal(result.accepted, false);
      assert.equal(result.code, 'already_terminal');
      assert.equal(result.http_status, 200);
      assert.equal(result.status, 'terminal');
      assert.equal(result.repaired, 'lost');
      assert.equal(result.terminal_status, 'failed');
      assert.deepEqual(w.repairCalls, [WORKER]);
      assert.equal(w.kills.length, 0);
      assert.equal(w.proxyCalls.length, 0);
      assert.equal(w.updates.length, 0);
    });

    it('Read repair: a repair that answers null leaves the live process path exactly as before', async () => {
      const w = makeWorld({ repairExitedWorkerRow: () => null });
      const result = await w.stop({ mode: 'now' });
      assert.equal(result.accepted, true);
      assert.equal(result.status, 'stopping');
      assert.ok(result.repaired == null, 'a null repair is never surfaced as a repair result');
      assert.deepEqual(w.repairCalls, [WORKER]);
      assert.equal(w.proxyCalls.length, 1);
      assert.deepEqual(w.kills, [['SIGTERM']]);
    });

    it('Read repair: a repair that throws leaves the row as read and the verb still answers stopping', async () => {
      const w = makeWorld({ repairExitedWorkerRow: () => { throw new Error('db busy'); } });
      const result = await w.stop({ mode: 'now' });
      assert.equal(result.accepted, true);
      assert.equal(result.status, 'stopping');
      assert.deepEqual(w.repairCalls, [WORKER]);
      assert.deepEqual(w.kills, [['SIGTERM']]);
    });
  });

  it('transcript safety: the module never requires the transcript trash module, _hideWorker or DELETE /api/session, and never unlinks or renames', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-create', 'worker-stop.js'), 'utf8');
    const code = source.split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n');
    assert.ok(!/session-transcript-trash|_hideWorker|hideWorker|transcript/i.test(code));
    assert.ok(!/\bunlink|\brename|\brmSync|\bunlinkSync|require\(['"]fs['"]\)|require\(['"]node:fs['"]\)/.test(code));
    assert.ok(!/DELETE|api\/session\b/.test(code));
  });
});

// ── Lingering terminal worker — folded in an IIFE so its
// helpers cannot collide with this file's own names; the test-file-count ceiling has no headroom.
(() => {
  'use strict';
  // A worker row can read
  // terminal while its process is still alive (the report landed, the CLI has not exited). The stop verb
  // ends that process per the requested mode -- exactly the ending step 6 performs -- and answers
  // already_terminal with process_stopped; resume names memda_stop_worker instead of leaving the lead
  // with "busy" here and "terminal" there. Driven with injected deps (fake db, fake live session), the
  // same shape tests/worker-stop.test.js uses.
  const { describe, it } = require('node:test');
  const assert = require('node:assert/strict');

  const { stopWorkerSession } = require('../lib/session-create/worker-stop');
  const { createWorkerContinuation } = require('../lib/session-create/worker-continuation');

  const WORKER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const LEAD = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  function makeWorld({ row = {}, liveWorker = true, exited = false } = {}) {
    const kills = [];
    const updates = [];
    const proxyCalls = [];
    const workerRow = {
      ctm_session_id: WORKER, parent_ctm_session_id: LEAD, generation: 2,
      terminal_at: '', terminal_status: '', launch_json: '{}', runtime_json: JSON.stringify({ keep: 'me' }), ...row,
    };
    // (`exited: true`): the incident shape -- a handed-off PTY reported
    // `{exitCode:null, exitSource:'eof'}`, so the writer stamped _processExited and left the code
    // null. The session object stays in the live map with its (already dead) ptyProcess handle.
    const worker = { id: WORKER, agentRole: 'worker', _exitCode: null, ptyProcess: { kill: (...args) => kills.push(args) } };
    if (exited) { worker._processExited = true; worker._exitSource = 'eof'; }
    const deps = {
      dbModule: {
        getWorkerSession: (id) => (id === WORKER ? workerRow : null),
        updateWorkerSession: (id, patch) => { updates.push([id, patch]); return true; },
      },
      getSession: (id) => (id === LEAD
        ? { id: LEAD, cwd: '/tmp', cmd: 'claude' }
        : (id === WORKER && liveWorker ? worker : null)),
      oauthProxySupervisor: {
        stopWorkerBudget: async (id, record) => { proxyCalls.push([id, record]); return { accepted: true }; },
      },
    };
    const helpers = { resolveParent: (_deps, input) => ({ parent_ctm_session_id: input, parent_resolution: 'live' }) };
    return {
      deps, helpers, worker, kills, updates, proxyCalls,
      stop: (opts = {}) => stopWorkerSession(WORKER, { parentAgentSessionId: LEAD, ...opts }, deps, helpers),
    };
  }

  // The resume side of the same incident: one worker row (a worker_sessions row survives a hidden
  // session) + one live-map session, driven through the real createWorkerContinuation factory.
  function makeContinuationWorld({ row = {}, liveSession = null } = {}) {
    const workerRow = {
      ctm_session_id: WORKER, parent_ctm_session_id: LEAD, generation: 1,
      launch_json: '{}', runtime_json: '{}', terminal_at: '', terminal_status: '', ...row,
    };
    const sessions = new Map([[LEAD, { id: LEAD, cwd: '/tmp', cmd: 'claude' }]]);
    if (liveSession) sessions.set(WORKER, liveSession);
    const deps = {
      dbModule: { getWorkerSession: (id) => (id === WORKER ? workerRow : null) },
      getSession: (id) => sessions.get(id) || null,
    };
    const helpers = { resolveParent: (_deps, input) => ({ parent_ctm_session_id: input, parent_resolution: 'live' }) };
    const continuation = createWorkerContinuation({ getDeps: () => deps, helpers });
    return {
      deps, helpers,
      resume: (opts = {}) => continuation.resumeWorkerSession(WORKER, { message: 'carry on', clientMessageId: 'client-lingering-1', parentAgentSessionId: LEAD, ...opts }),
    };
  }

  describe('the stop verb ends a lingering terminal worker', () => {
    it('terminal row + live process, mode now -> one SIGTERM, already_terminal with process_stopped:true', async (t) => {
      t.mock.method(console, 'warn', () => {});
      const w = makeWorld({ row: { terminal_status: 'report_ready', terminal_at: '2026-11-18T21:54:00.000Z' } });
      const result = await w.stop({ mode: 'now' });
      assert.equal(result.accepted, false);
      assert.equal(result.code, 'already_terminal');
      assert.equal(result.http_status, 200);
      assert.equal(result.status, 'terminal');
      assert.equal(result.terminal_status, 'report_ready');
      assert.equal(result.generation, 2);
      assert.equal(result.process_stopped, true);
      assert.deepEqual(w.kills, [['SIGTERM']]);
      assert.equal(w.worker._killReason, 'worker_lead_stop');
      assert.equal(w.worker._leadStopTimer, undefined, 'mode now arms no timer');
      assert.equal(w.proxyCalls.length, 0, 'a terminal row writes no stop record through the proxy');
      assert.equal(w.updates.length, 0, 'the terminal stamp is not rewritten');
    });

    it('terminal row + no live process -> unchanged answer with process_stopped:false, nothing signalled', async () => {
      const w = makeWorld({ row: { terminal_at: '2026-11-18T21:54:00.000Z' }, liveWorker: false });
      const result = await w.stop({ mode: 'now' });
      assert.equal(result.accepted, false);
      assert.equal(result.code, 'already_terminal');
      assert.equal(result.http_status, 200);
      assert.equal(result.status, 'terminal');
      assert.equal(result.process_stopped, false);
      assert.equal(w.kills.length, 0);
      assert.equal(w.proxyCalls.length + w.updates.length, 0);
    });

    it('a live-but-exited session behind a terminal row is not signalled either', async () => {
      const w = makeWorld({ row: { terminal_status: 'exited' } });
      w.worker._exitCode = 0;
      const result = await w.stop({ mode: 'now' });
      assert.equal(result.code, 'already_terminal');
      assert.equal(result.process_stopped, false);
      assert.equal(w.kills.length, 0);
    });

    it('mode after_turn on a terminal row arms the step-6 grace timer and SIGTERMs at graceMs', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      t.mock.method(console, 'warn', () => {});
      const w = makeWorld({ row: { terminal_status: 'report_ready' } });
      const result = await w.stop({ mode: 'after_turn', graceMs: 20000 });
      assert.equal(result.code, 'already_terminal');
      assert.equal(result.process_stopped, true);
      assert.equal(w.kills.length, 0, 'after_turn never signals immediately');
      assert.ok(w.worker._leadStopTimer, 'the grace timer is armed on the session');
      t.mock.timers.tick(19999);
      assert.equal(w.kills.length, 0);
      t.mock.timers.tick(1);
      assert.deepEqual(w.kills, [['SIGTERM']]);
      assert.equal(w.worker._killReason, 'worker_lead_stop');
    });
  });

  describe('the resume refusal names the verb that ends a lingering terminal worker', () => {    it('terminal proof + live process -> worker_busy whose message names memda_stop_worker', async () => {
      const w = makeContinuationWorld({ row: { terminal_at: '2026-11-18T21:54:00.000Z' }, liveSession: { id: WORKER, agentRole: 'worker', _exitCode: null } });
      const result = await w.resume();
      assert.equal(result.accepted, false);
      assert.equal(result.code, 'worker_busy');
      assert.equal(result.retryable, true);
      assert.equal(result.generation, 1);
      assert.match(result.message, /memda_stop_worker/);
      assert.match(result.message, /terminal report/);
    });

    it('a terminal_status stamp is terminal proof too', async () => {
      const w = makeContinuationWorld({ row: { terminal_status: 'report_ready' }, liveSession: { id: WORKER, agentRole: 'worker', _exitCode: null } });
      const result = await w.resume({ clientMessageId: 'client-lingering-2' });
      assert.equal(result.code, 'worker_busy');
      assert.match(result.message, /memda_stop_worker/);
    });

    it('a live worker with no terminal proof keeps the plain busy message', async () => {
      const w = makeContinuationWorld({ liveSession: { id: WORKER, agentRole: 'worker', _exitCode: null } });
      const result = await w.resume({ clientMessageId: 'client-lingering-3' });
      assert.equal(result.code, 'worker_busy');
      assert.equal(result.message, 'The worker process is still running.');
    });
  });

  // ── The
  // incident replayed. An adopted worker's PTY was handed off; the next exit arrived as
  // `{exitCode:null, signal:null, exitSource:'eof'}`, so `_exitCode` stayed null and every reader
  // called it "running" for the rest of the boot -- resume answered worker_busy ("call
  // memda_stop_worker, mode now"), stop answered already_terminal, and the next resume answered
  // worker_busy again. With one process-exit truth the session carries `_processExited: true` and
  // both verbs read the same fact.
  describe('incident replay on a null-code exited worker', () => {
    it('resume does not answer worker_busy, and never reuses the "still running" text', async () => {
      const w = makeContinuationWorld({
        row: { terminal_at: '2026-11-19T17:58:00.000Z', terminal_status: 'report_ready' },
        liveSession: { id: WORKER, agentRole: 'worker', _exitCode: null, _processExited: true, _exitSource: 'eof', ptyProcess: {} },
      });
      const result = await w.resume();
      assert.notEqual(result.code, 'worker_busy', 'the liveness gate must let a null-code exit through');
      assert.doesNotMatch(String(result.message || ''), /still running/, 'the busy text must not be reused');
    });

    it('without the exit stamp the same session still answers worker_busy (live means live)', async () => {
      const w = makeContinuationWorld({
        row: { terminal_at: '2026-11-19T17:58:00.000Z', terminal_status: 'report_ready' },
        liveSession: { id: WORKER, agentRole: 'worker', _exitCode: null },
      });
      const result = await w.resume({ clientMessageId: 'client-lingering-4' });
      assert.equal(result.code, 'worker_busy');
    });

    it('stop answers already_terminal with process_stopped:false and sends no signal', async () => {
      const w = makeWorld({ row: { terminal_at: '2026-11-19T17:58:00.000Z', terminal_status: 'report_ready' }, exited: true });
      const result = await w.stop({ mode: 'now' });
      assert.equal(result.accepted, false);
      assert.equal(result.code, 'already_terminal');
      assert.equal(result.http_status, 200);
      assert.equal(result.status, 'terminal');
      assert.equal(result.terminal_status, 'report_ready');
      assert.equal(result.process_stopped, false, 'the process already exited; nothing was signalled');
      assert.equal(w.kills.length, 0, 'ptyProcess.kill must never be called for an exited process');
      assert.equal(w.worker._killReason, undefined);
      assert.equal(w.proxyCalls.length + w.updates.length, 0);
    });

    it('after_turn on the same session arms nothing that can kill it', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      t.mock.method(console, 'warn', () => {});
      const w = makeWorld({ row: { terminal_at: '2026-11-19T17:58:00.000Z' }, exited: true });
      const result = await w.stop({ mode: 'after_turn', graceMs: 20000 });
      assert.equal(result.code, 'already_terminal');
      assert.equal(result.process_stopped, false);
      t.mock.timers.tick(60000);
      assert.equal(w.kills.length, 0, 'the grace timer finds an exited session and never signals');
    });

    it('the verb still ends a genuinely live process (no regression)', async (t) => {
      t.mock.method(console, 'warn', () => {});
      const w = makeWorld({ row: { terminal_at: '2026-11-19T17:58:00.000Z' } });
      const result = await w.stop({ mode: 'now' });
      assert.equal(result.code, 'already_terminal');
      assert.equal(result.process_stopped, true);
      assert.deepEqual(w.kills, [['SIGTERM']]);
    });

    it('a null-code exit never makes the verb signal, even when the row is not yet terminal', async () => {
      // No terminal stamp and no injected repair helper: the verb cannot invent a terminal verdict,
      // so it records the stop as usual -- but the exited session means nothing is ever signalled.
      const w = makeWorld({ exited: true });
      const result = await w.stop({ mode: 'now' });
      assert.equal(result.accepted, true);
      assert.equal(result.status, 'stopping');
      assert.equal(w.kills.length, 0, 'an exited process is never signalled');
      assert.equal(w.worker._killReason, undefined);
    });
  });
})();

// ── Resume busy-write retry: a resume row write that loses the SQLite write lock WAITS it
// out instead of refusing at once, and a refusal that still happens names the real cause. The
// whole block is one IIFE so its helper names cannot collide with this file's own.
(() => {
  'use strict';
  const { describe, it } = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  const {
    createWorkerContinuation, _createBusyWriteRetry, RESUME_WRITE_BUSY_BUDGET_MS,
  } = require('../lib/session-create/worker-continuation');

  const WORKER = 'c1c1c1c1-1111-4111-8111-c1c1c1c1c1c1';
  const LEAD = 'd2d2d2d2-2222-4222-8222-d2d2d2d2d2d2';
  const BUSY_MESSAGE = 'The CTM database was busy for 6 s and the resume was not recorded. Nothing changed: the worker is still finished and can be resumed. Try again.';

  function busyError(code) {
    const error = new Error('database is locked');
    error.code = code;
    return error;
  }

  // A retry harness with an injected clock/sleep: `sleep` records the delay and advances the FAKE
  // clock; `now` reads it. No real timer, no real waiting.
  function retryHarness() {
    const delays = [];
    const state = { nowMs: 0 };
    const retry = _createBusyWriteRetry({
      sleep: async (ms) => { delays.push(ms); state.nowMs += ms; },
      now: () => state.nowMs,
    });
    return { retry, delays, state };
  }

  // The resume side of the same failure, driven through the real createWorkerContinuation factory.
  // `busyFirst` writes fail with a busy code before the fake accepts one; `alwaysBusy` never
  // recovers; `errorCode` names the failure. The fake counts row writes and process starts.
  function makeBusyResumeWorld(t, { busyFirst = 0, alwaysBusy = false, errorCode = 'SQLITE_WRITE_LOCK_BUSY' } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-busy-resume-'));
    t.after(() => { const s = session; if (s && s._progressGuard) s._progressGuard.stop(); });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const transcript = path.join(dir, 'provider.jsonl');
    fs.writeFileSync(transcript, '{}\n');
    let session = { _exitCode: 1, _exited: true };
    const reportPath = path.join(dir, 'worker-reports', `${WORKER}.md`);
    let row = {
      ctm_session_id: WORKER, parent_ctm_session_id: LEAD, generation: 1,
      agent: 'claude', route_alias: 'glm-route', model: 'glm-model',
      terminal_at: '2026-11-22T00:00:00.000Z', terminal_status: 'report_ready',
      report_path: reportPath,
      launch_json: JSON.stringify({
        cwd: dir, agent: 'claude', harness: 'claude-code', workerProfile: 'legacy',
        route: 'glm-route', model: 'glm-model',
        briefPath: path.join(dir, 'brief.md'), renderedBriefPath: path.join(dir, 'brief.md'),
      }),
      runtime_json: JSON.stringify({ generation: 1 }),
    };
    const writes = [];
    const delays = [];
    const clock = { nowMs: 0 };
    const createCalls = [];
    let writeAttempts = 0;
    const dbModule = {
      getWorkerSession: (id) => (id === WORKER ? row : null),
      getAgentSessionByCtmId: () => ({ jsonl_path: transcript, agent_session_id: 'provider-session', provider: 'claude', title: 'worker title' }),
      updateWorkerSession: (_id, patch) => {
        writeAttempts += 1;
        if (alwaysBusy || writeAttempts <= busyFirst) throw busyError(errorCode);
        writes.push(patch);
        row = { ...row, ...patch };
        return true;
      },
    };
    const deps = {
      dbModule,
      getSession: (id) => (id === WORKER ? session : id === LEAD ? { id: LEAD, cwd: dir } : null),
      oauthProxySupervisor: {
        isRunning: () => true,
        mintWorkerToken: async () => 'fresh-token',
        revokeWorkerToken: async () => {},
      },
      oauthProxyPort: () => 3999,
      resolveTranscriptSource: async () => ({ state: 'plain' }),
      readTranscriptHead: async () => '{}',
      createSession: async (options) => { createCalls.push(options); session = { id: WORKER, ...options }; return session; },
      busyRetrySleep: async (ms) => { delays.push(ms); clock.nowMs += ms; },
      busyRetryNow: () => clock.nowMs,
    };
    const helpers = {
      resolveParent: (_deps, input) => ({ parent_ctm_session_id: input, parent_resolution: 'live' }),
      resolveRoute: async ({ route, model }) => ({ alias: route, model, baseUrl: 'http://proxy.invalid', workerCapabilities: [] }),
      waitForProxyHealth: async () => true, pushRoutesIfNeeded: async () => {}, probeUpstream: async () => {},
      reportPathForSession: () => reportPath,
      lastMessagePathForSession: () => path.join(dir, 'worker-reports', `${WORKER}.last.md`),
      resolveWorkerLaunchParams: () => ({ cmd: 'claude', args: [], env: {} }),
      tokenTtlMs: 60000,
    };
    const continuation = createWorkerContinuation({ getDeps: () => deps, admission: { admit: () => ({ ok: true }) }, helpers });
    return {
      dir, deps, helpers, writes, delays, clock, createCalls,
      getRow: () => row,
      resume: (opts = {}) => continuation.resumeWorkerSession(WORKER, { message: 'carry on', clientMessageId: 'client-busy-1', parentAgentSessionId: LEAD, ...opts }),
    };
  }

  describe('_createBusyWriteRetry waits out a busy write lock', () => {
    it('two busy errors then success -> the value, three calls, delays [50, 100]', async () => {
      const { retry, delays } = retryHarness();
      let calls = 0;
      const result = await retry(() => {
        calls += 1;
        if (calls <= 2) throw busyError('SQLITE_WRITE_LOCK_BUSY');
        return true;
      });
      assert.equal(result, true);
      assert.equal(calls, 3);
      assert.deepEqual(delays, [50, 100]);
    });

    it('an always-busy write rejects with the SAME error after exactly the budget, last delay clipped', async () => {
      const { retry, delays, state } = retryHarness();
      const err = busyError('SQLITE_BUSY');
      const callTimes = [];
      await assert.rejects(
        () => retry(() => { callTimes.push(state.nowMs); throw err; }),
        (thrown) => thrown === err,
      );
      assert.equal(delays.reduce((sum, ms) => sum + ms, 0), RESUME_WRITE_BUSY_BUDGET_MS, 'total sleep equals the budget');
      assert.deepEqual(delays.slice(0, 4), [50, 100, 200, 400]);
      assert.equal(delays[delays.length - 1], 450, 'the final delay is clipped to the remaining budget');
      assert.equal(state.nowMs, RESUME_WRITE_BUSY_BUDGET_MS);
      assert.ok(callTimes.every((ms) => ms <= RESUME_WRITE_BUSY_BUDGET_MS), 'no write is attempted after the budget');
      assert.equal(callTimes[callTimes.length - 1], RESUME_WRITE_BUSY_BUDGET_MS);
    });

    it('a non-busy code is rethrown at once, no sleep', async () => {
      const { retry, delays } = retryHarness();
      const err = busyError('SQLITE_CONSTRAINT');
      let calls = 0;
      await assert.rejects(() => retry(() => { calls += 1; throw err; }), (thrown) => thrown === err);
      assert.equal(calls, 1);
      assert.deepEqual(delays, []);
    });

    it('a false return value is returned as is, never retried', async () => {
      const { retry, delays } = retryHarness();
      let calls = 0;
      const result = await retry(() => { calls += 1; return false; });
      assert.equal(result, false);
      assert.equal(calls, 1);
      assert.deepEqual(delays, []);
    });

    it('two writes through ONE instance share the budget', async () => {
      const { retry, delays, state } = retryHarness();
      let firstCalls = 0;
      const first = await retry(() => {
        firstCalls += 1;
        if (firstCalls <= 9) throw busyError('SQLITE_LOCKED');
        state.nowMs = 5000; // this write consumed 5000 ms of the shared budget
        return true;
      });
      assert.equal(first, true);
      assert.equal(state.nowMs, 5000);
      const firstDelayCount = delays.length;
      let secondCalls = 0;
      await assert.rejects(() => retry(() => { secondCalls += 1; throw busyError('SQLITE_LOCKED'); }), (e) => e.code === 'SQLITE_LOCKED');
      assert.ok(secondCalls >= 1);
      assert.deepEqual(delays.slice(firstDelayCount), [800, 200], 'the second write spends only the remaining 1000 ms');
      assert.equal(state.nowMs, 6000);
    });
  });

  describe('a resume survives a busy write lock and names the cause when it cannot', () => {
    it('a resume whose first two row writes lose the lock is accepted with the new generation', async (t) => {
      t.mock.method(console, 'warn', () => {});
      const w = makeBusyResumeWorld(t, { busyFirst: 2 });
      const result = await w.resume();
      assert.equal(result.accepted, true, JSON.stringify(result));
      assert.equal(result.code, '');
      assert.equal(result.status, 'starting');
      assert.equal(result.ctm_session_id, WORKER);
      assert.equal(result.generation, 2);
      assert.ok(result.delegation_invocation_id, 'the launch receipt id is echoed');
      assert.equal(result.client_message_id, 'client-busy-1');
      assert.equal(result.worker_profile, 'legacy');
      assert.equal(w.getRow().generation, 2);
      assert.equal(w.getRow().terminal_at, '');
      assert.deepEqual(w.delays, [50, 100], 'the two lost locks were waited out');
      assert.equal(w.createCalls.length, 1, 'the process started once');
    });

    it('an always-busy first write refuses with the busy cause; the row is unchanged and nothing started', async (t) => {
      const warn = t.mock.method(console, 'warn', () => {});
      const w = makeBusyResumeWorld(t, { alwaysBusy: true });
      const before = { ...w.getRow() };
      const result = await w.resume();
      assert.equal(result.accepted, false);
      assert.equal(result.code, 'worker_state_unavailable');
      assert.equal(result.retryable, true);
      assert.equal(result.cause, 'SQLITE_WRITE_LOCK_BUSY');
      assert.equal(result.retry_after_ms, 5000);
      assert.equal(result.message, BUSY_MESSAGE);
      assert.equal(w.getRow().generation, before.generation);
      assert.equal(w.getRow().terminal_at, before.terminal_at);
      assert.equal(w.getRow().terminal_status, before.terminal_status);
      assert.equal(w.writes.length, 0, 'no row write was committed');
      assert.equal(w.createCalls.length, 0, 'no process was started');
      assert.ok(w.delays.length > 0, 'the write waited out its budget');
      assert.ok(warn.mock.calls.some((call) => String(call.arguments[0]).includes('SQLITE_WRITE_LOCK_BUSY')), 'the cause is logged');
    });

    it('a non-busy first write failure is refused at once with its own code and no sleep', async (t) => {
      const warn = t.mock.method(console, 'warn', () => {});
      const w = makeBusyResumeWorld(t, { alwaysBusy: true, errorCode: 'SQLITE_CONSTRAINT' });
      const result = await w.resume();
      assert.equal(result.accepted, false);
      assert.equal(result.code, 'worker_state_unavailable');
      assert.equal(result.retryable, true);
      assert.equal(result.cause, 'SQLITE_CONSTRAINT');
      assert.equal(result.message, 'Could not persist the continuation receipt.');
      assert.equal(result.retry_after_ms, undefined);
      assert.deepEqual(w.delays, [], 'a non-busy failure never sleeps');
      assert.equal(w.createCalls.length, 0);
      assert.ok(warn.mock.calls.some((call) => String(call.arguments[0]).includes('SQLITE_CONSTRAINT')), 'the cause is logged');
    });
  });
})();
