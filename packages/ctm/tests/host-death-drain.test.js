'use strict';

// A dead adopted host is never silent. The grouping/drain logic lives in server.js's
// `createHostDeathDrain` factory; this test extracts that factory out of the live source (the repo's
// house idiom for a 64k-line server.js) and drives it with a mocked sessions map, a recording
// `startDeferredRestore`, a captured broadcast/log and a FAKE per-host timer -- no server process,
// no PTY, no DB.
//
//   13 adopted exits sharing one hostId inside the coalesce window -> exactly ONE log line
//          and ONE broadcast frame (never 13).
//   The frame carries the boot selector's cap worth of `resumed` ids, in BOOT order, and the
//          rest stay deferred placeholders.
//   50 host deaths in a loop -> 50 events, 0 duplicate ids, launches == selected (never
//          x sessions), and no timer is left pending.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { describe } = test;

const { orderAutoResumeDeferredIds, selectAutoResumeDeferredIds } = require('../lib/resume-admission');

const SERVER_SOURCE = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

// Brace-matching extractor, same shape as tests/restart-banner.test.js's functionSource.
function functionSource(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist in server.js`);
  const paramsOpen = source.indexOf('(', start);
  let paramsDepth = 0;
  let paramsClose = -1;
  for (let index = paramsOpen; index < source.length; index += 1) {
    if (source[index] === '(') paramsDepth += 1;
    else if (source[index] === ')' && --paramsDepth === 0) { paramsClose = index; break; }
  }
  assert.ok(paramsClose >= 0, `${name} parameter list must be terminated`);
  const brace = source.indexOf('{', paramsClose);
  let depth = 0;
  for (let index = brace; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

const createHostDeathDrain = new Function(
  `return (${functionSource(SERVER_SOURCE, 'createHostDeathDrain')});`
)();

const HOST_A = 'pool-41001';
const HOST_B = 'pool-42002';

function makeHarness({ limit = 3, coalesceMs = 2000, priorityIds = [] } = {}) {
  const sessions = new Map();
  const started = [];
  const logs = [];
  const frames = [];
  const timers = new Map();
  let timerSeq = 0;

  const drain = createHostDeathDrain({
    sessions,
    startDeferredRestore: async (session, opts) => {
      started.push({ id: String(session.id), opts });
      session._restoreDeferred = false; // production's _startDeferredRestoreSession clears the placeholder
      return true;
    },
    broadcast: (frame) => frames.push(frame),
    log: (line) => logs.push(line),
    orderIds: orderAutoResumeDeferredIds,
    selectIds: selectAutoResumeDeferredIds,
    priorityIds: () => priorityIds,
    bootPolicy: () => ({ enabled: true, mode: 'priority', limit }),
    coalesceMs,
    setTimer: (fn) => { const id = ++timerSeq; timers.set(id, fn); return { id, unref() {} }; },
    clearTimer: (handle) => { if (handle) timers.delete(handle.id); },
    now: () => 1700000000000,
  });

  // Fire every pending coalesce timer (the debounce) and await the drain it kicked off.
  async function flushTimers() {
    const pending = [...timers.values()];
    timers.clear();
    for (const fn of pending) await fn();
  }

  return { drain, sessions, started, logs, frames, timers, flushTimers };
}

// A deferred-restore placeholder shaped exactly as the adopted onPtyExit defer branch builds it.
function addDeferred(sessions, id, extra = {}) {
  const session = {
    id,
    _restoreDeferred: true,
    _restoreStarting: false,
    _exited: false,
    _restoreTask: { session_id: id },
    ...extra,
  };
  sessions.set(id, session);
  return session;
}

describe('host-death drain', () => {
  test('13 exits of one host inside the window produce exactly ONE line and ONE frame', async () => {
    const h = makeHarness({ limit: 3 });
    const ids = [];
    for (let i = 0; i < 13; i += 1) {
      const id = `s${String(i).padStart(2, '0')}`;
      ids.push(id);
      addDeferred(h.sessions, id);
      h.drain.noteExit({ hostId: HOST_A, sessionId: id, reason: 'adopted-redial-exhausted', spawnerPid: 39413 });
    }

    // One coalesce timer for the host, not one per exit.
    assert.equal(h.timers.size, 1, '13 exits of one host arm exactly one coalesce timer');
    assert.equal(h.logs.length, 0, 'nothing is emitted before the window closes');
    assert.equal(h.frames.length, 0, 'nothing is broadcast before the window closes');

    await h.flushTimers();

    assert.equal(h.logs.length, 1, 'exactly one log line for the host death');
    assert.equal(
      h.logs[0],
      `[adopted-host-dead] host=${HOST_A} sessions=13 reason=adopted-redial-exhausted spawner=39413`,
    );
    assert.equal(h.frames.length, 1, 'exactly one WS frame for the host death');
    const frame = h.frames[0];
    assert.equal(frame.type, 'host-dead');
    assert.equal(frame.hostId, HOST_A);
    assert.equal(frame.sessionCount, 13);
    assert.equal(frame.reason, 'adopted-redial-exhausted');
    assert.deepEqual([...frame.sessionIds].sort(), [...ids].sort(), 'the frame carries every deferred id');
  });

  test('the drain starts the boot cap, in boot order, and leaves the rest deferred', async () => {
    const h = makeHarness({ limit: 3, priorityIds: ['s07'] });
    for (let i = 0; i < 13; i += 1) {
      const id = `s${String(i).padStart(2, '0')}`;
      addDeferred(h.sessions, id);
      h.drain.noteExit({ hostId: HOST_A, sessionId: id, reason: 'adopted-redial-exhausted', spawnerPid: null });
    }
    await h.flushTimers();

    const frame = h.frames[0];
    assert.equal(frame.resumed.length, 3, 'the boot cap bounds an automatic drain');
    // The visible/active tab (priority id) is resumed first: the boot selector's order.
    assert.equal(frame.resumed[0], 's07');
    assert.deepEqual(h.started.map((s) => s.id), frame.resumed, 'the recorder saw exactly the selected ids, in order');
    for (const call of h.started) assert.equal(call.opts.source, 'host-death');

    // The other ten are still deferred placeholders.
    const stillDeferred = [...h.sessions.values()].filter((s) => s._restoreDeferred).map((s) => s.id);
    assert.equal(stillDeferred.length, 10);

    // spawner pid absent -> the line says `unknown`, never a made-up pid.
    assert.match(h.logs[0], /spawner=unknown$/);
  });

  test('a second host dying 1 s later is a SECOND, separate event', async () => {
    const h = makeHarness({ limit: 1 });
    addDeferred(h.sessions, 'a1');
    addDeferred(h.sessions, 'b1');
    h.drain.noteExit({ hostId: HOST_A, sessionId: 'a1', reason: 'adopted-redial-exhausted' });
    // A different host gets its own group/timer; the first host's window is untouched by it.
    h.drain.noteExit({ hostId: HOST_B, sessionId: 'b1', reason: 'adopted-redial-exhausted' });
    assert.equal(h.timers.size, 2, 'one timer per dead host');

    await h.flushTimers();
    assert.equal(h.logs.length, 2, 'two hosts -> two lines');
    assert.equal(h.frames.length, 2, 'two hosts -> two frames');
    assert.deepEqual(h.frames.map((f) => f.hostId).sort(), [HOST_A, HOST_B].sort());
    for (const f of h.frames) assert.equal(f.sessionCount, 1);
  });

  test('resume-deferred (all:true) resumes the remainder that the cap left behind', async () => {
    const h = makeHarness({ limit: 2 });
    for (let i = 0; i < 5; i += 1) {
      addDeferred(h.sessions, `r${i}`);
      h.drain.noteExit({ hostId: HOST_A, sessionId: `r${i}`, reason: 'adopted-redial-exhausted' });
    }
    await h.flushTimers();

    assert.equal(h.frames[0].resumed.length, 2);
    assert.equal(h.frames.length, 1, 'the automatic drain broadcasts the death once');

    const result = await h.drain.resumeDeferred(HOST_A);
    assert.deepEqual(result.resumed.sort(), ['r2', 'r3', 'r4']);
    assert.deepEqual(result.remaining, []);
    assert.equal(h.started.length, 5, 'cap + manual drain == every session, exactly once');

    // Phone = desktop parity: the manual drain re-broadcasts the SAME death (same hostId|at) with
    // `resumed` = everything no longer deferred, so every viewer -- not only the tab that
    // clicked -- reads "5 resumed" and drops its Resume button.
    assert.equal(h.frames.length, 2, 'the manual drain re-broadcasts the death exactly once');
    assert.equal(h.frames[1].hostId, HOST_A);
    assert.equal(h.frames[1].at, h.frames[0].at, 'same fingerprint: a dismissal still holds');
    assert.equal(h.frames[1].sessionCount, 5);
    assert.deepEqual([...h.frames[1].resumed].sort(), ['r0', 'r1', 'r2', 'r3', 'r4']);

    // An unknown host is a benign no-op (the route answers {ok:true, resumed:[], remaining:[]}).
    const missing = await h.drain.resumeDeferred('pool-99999');
    assert.deepEqual(missing.resumed, []);
    assert.equal(h.started.length, 5);
    assert.equal(h.frames.length, 2, 'an unknown host broadcasts nothing');
  });

  test('50 host deaths -> 50 events, 0 duplicate ids, no pending timers, no relaunch storm', async () => {
    const h = makeHarness({ limit: 4 });
    const seen = new Map(); // sessionId -> launches
    for (let i = 0; i < 50; i += 1) {
      const hostId = `pool-${50000 + i}`;
      for (let j = 0; j < 6; j += 1) {
        const id = `h${i}-s${j}`;
        addDeferred(h.sessions, id);
        h.drain.noteExit({ hostId, sessionId: id });
      }
    }
    // 300 exits over 50 hosts: still exactly one timer per host.
    assert.equal(h.timers.size, 50);
    assert.equal(h.logs.length, 0);

    await h.flushTimers();

    assert.equal(h.logs.length, 50, 'one line per dead host');
    assert.equal(h.frames.length, 50, 'one frame per dead host');
    assert.equal(new Set(h.frames.map((f) => f.hostId)).size, 50, 'no host is reported twice');

    for (const call of h.started) seen.set(call.id, (seen.get(call.id) || 0) + 1);
    assert.equal(seen.size, h.started.length, 'no session id is started twice');
    assert.equal(h.started.length, 50 * 4, 'launches == selected, never x sessions');
    assert.equal(h.timers.size, 0, 'no coalesce timer is left pending');
  });
});
