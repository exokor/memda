'use strict';
// @test-inputs: ../lib/owner-asks.js ../lib/peer-link-frame-policy.js

//
// The PRODUCER: a whole-set snapshot of every open owner ask, sent to every hub CONTROL socket on a
// debounced change, on link open, and every 30 s. Everything is injected (clock, timers, sockets, the
// five sources), so the whole contract is driven with fake timers and fake sockets — no server, no
// port, no wall clock, no real WebSocket.
//

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ownerAsks = require('../lib/owner-asks');
const { peerLinkDropsFrame } = require('../lib/peer-link-frame-policy');
const { PEER_CONTROL_SCOPE } = require('../lib/auth-rules');
// The REAL CARD fan-out ORDER router. lib/owner-asks.js no longer requires it
// (DI — see its header), so this file injects it into the outbox exactly as the boot wiring does.
const { ownerRouteTargets } = require('../lib/owner-route');
// The pure ref rule and the ask ledger.
const { ownerAskShortRef, isShortRefQuery, SHORT_REF_LEN } = require('../lib/owner-ask-ref');
const {
  createOwnerAskLedger,
  LEDGER_FILE,
  LEDGER_MAX_ENTRIES,
  OWNER_ASK_UNSEEN_ALARM_MS,
} = require('../lib/owner-ask-ledger');

// ---------------------------------------------------------------------------------------------
// Harness: a fake clock whose setTimeout/setInterval the outbox drives directly.
// ---------------------------------------------------------------------------------------------

function makeTimers() {
  let nowMs = 1000;
  let nextId = 1;
  const timers = new Map(); // id -> { id, fn, at, interval }
  return {
    now: () => nowMs,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { id, fn, at: nowMs + Number(ms || 0), interval: 0 });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
    setInterval: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { id, fn, at: nowMs + Number(ms || 0), interval: Math.max(1, Number(ms || 0)) });
      return id;
    },
    clearInterval: (id) => { timers.delete(id); },
    /** Run every timer due within `ms`, in due order (an interval re-arms), then land exactly on target. */
    advance(ms) {
      const target = nowMs + ms;
      for (let guard = 0; guard < 10000; guard += 1) {
        let earliest = null;
        for (const timer of timers.values()) if (!earliest || timer.at < earliest.at) earliest = timer;
        if (!earliest || earliest.at > target) break;
        nowMs = earliest.at;
        if (earliest.interval) earliest.at = nowMs + earliest.interval;
        else timers.delete(earliest.id);
        earliest.fn();
      }
      nowMs = target;
    },
    pendingCount: () => timers.size,
  };
}

/** The peer-control principal `server/init/08.js` resolves onto a hub's CONTROL socket (`ws.auth`).
 * a control socket is only a control socket once `server/init/08.js` has resolved a peer-control
 * principal onto it — the advisory `x-ctm-peer-link` header alone no longer admits a frame, so every
 * fixture that must RECEIVE one carries the authenticated principal too.*/
function controlAuth(over = {}) {
  return { authenticated: true, isLoopback: false, scopes: new Set(['sync', PEER_CONTROL_SCOPE]), source: 'machine-pool', ...over };
}

/** A socket as `server/init/08.js` leaves one: the advisory peer link, then the resolved principal. */
function fakeSocket(peerLink, readyState = 1) {
  return { peerLink, readyState, auth: peerLink === 'control' ? controlAuth() : null, sent: [] };
}

function makeOutbox(overrides = {}) {
  const timers = makeTimers();
  const control = fakeSocket('control');
  const viewer = fakeSocket('viewer');
  const browser = fakeSocket(undefined);
  const deps = {
    selfInstanceId: () => 'inst-A',
    selfName: () => 'Machine A',
    sources: {},
    controlSockets: () => [control, viewer, browser],
    send: (ws, json) => ws.sent.push(JSON.parse(json)),
    now: timers.now,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    randomUUID: () => 'boot-1',
    log: () => {},
    ...overrides,
  };
  const outbox = ownerAsks.createOwnerAskOutbox(deps);
  return { outbox, timers, control, viewer, browser };
}

// ---------------------------------------------------------------------------------------------
// Debounce, no-change, control-only
// ---------------------------------------------------------------------------------------------

test('three markDirty calls inside one debounce window send exactly one frame per control socket, seq +1', () => {
  const { outbox, timers, control, viewer, browser } = makeOutbox({
    sources: { approval: () => [{ id: 'approval:a1', kind: 'approval', machine: 'inst-A', createdAt: 5, actions: ['open'], ref: {} }] },
  });
  outbox.markDirty('attention');
  outbox.markDirty('attention');
  outbox.markDirty('wait');
  assert.equal(control.sent.length, 0, 'nothing is sent before the debounce elapses');
  timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  assert.equal(control.sent.length, 1, 'exactly one frame per control socket');
  assert.equal(control.sent[0].type, 'owner-asks');
  assert.equal(control.sent[0].seq, 1, 'the first real snapshot is seq 1 (0 = never framed)');
  assert.equal(control.sent[0].bootId, 'boot-1');
  assert.equal(control.sent[0].machine, 'inst-A');
  assert.equal(control.sent[0].asks.length, 1);
  assert.equal(control.sent[0].truncated, false);
});

test('an unchanged recompute sends nothing and keeps seq; the 30 s keepalive re-sends the same seq', () => {
  let items = [{ id: 'approval:a1', kind: 'approval', machine: 'inst-A', createdAt: 5, actions: ['open'], ref: {} }];
  const { outbox, timers, control } = makeOutbox({ sources: { approval: () => items } });
  outbox.markDirty('attention');
  timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  assert.equal(control.sent.length, 1);
  const first = control.sent[0];

  // Same content, new markDirty: no frame at all.
  outbox.markDirty('wait');
  timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  assert.equal(control.sent.length, 1, 'an identical recompute is silent');
  assert.equal(outbox.snapshot().seq, first.seq, 'seq is kept');

  // The keepalive re-sends the SAME seq, so a hub that missed the debounce still converges.
  timers.advance(ownerAsks.OWNER_ASKS_KEEPALIVE_MS);
  assert.equal(control.sent.length, 2, 'the keepalive re-sends');
  assert.equal(control.sent[1].seq, first.seq, 'the keepalive carries the unchanged seq');

  // And a real change bumps it.
  items = [];
  outbox.markDirty('attention');
  timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  assert.equal(control.sent.length, 3);
  assert.equal(control.sent[2].seq, first.seq + 1);
});

test('only peerLink==="control" open sockets receive a frame — browser and viewer sockets never do', () => {
  const { outbox, timers, control, viewer, browser } = makeOutbox({ sources: {} });
  outbox.markDirty('wait');
  timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  assert.equal(control.sent.length, 1);
  assert.equal(viewer.sent.length, 0, 'a viewer link is not a hub control link');
  assert.equal(browser.sent.length, 0, 'a browser socket has no peer link at all');

  // A closed control socket is skipped too.
  const closed = fakeSocket('control', 0);
  const second = makeOutbox({ controlSockets: () => [closed], sources: {} });
  second.outbox.markDirty('wait');
  second.timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  assert.equal(closed.sent.length, 0);

  // The frame is also not dropped by the box's own peer diet (it is one of the session-less types
  // lib/peer-link-frame-policy.js names), so it actually reaches a hub.
  assert.equal(peerLinkDropsFrame('control', 'owner-asks', ''), false);
});

test('sendTo(ws) sends the current snapshot immediately, with no debounce', () => {
  const { outbox, timers, control } = makeOutbox({
    sources: { choice: () => [{ id: 'choice:s1', kind: 'choice', machine: 'inst-A', createdAt: 7, actions: ['open'], ref: {} }] },
  });
  outbox.sendTo(control);
  assert.equal(control.sent.length, 1, 'sent synchronously on link open');
  assert.equal(control.sent[0].type, 'owner-asks');
  assert.equal(control.sent[0].asks[0].id, 'choice:s1');
  assert.equal(control.sent[0].seq, 1, 'the repair flush inside sendTo IS the first snapshot (seq 0 = never framed)');
  // ...and a debounced flush of the SAME content now sends nothing (it was already delivered, and the
  // content has not moved), which is the whole point.
  outbox.markDirty('wait');
  timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  assert.equal(control.sent.length, 1, 'an unchanged recompute is silent');
});

// ---------------------------------------------------------------------------------------------
// A throwing source
// ---------------------------------------------------------------------------------------------

test('a throwing source contributes [] and logs at most once per 60 s', () => {
  const logs = [];
  let nowMs = 1000;
  let boom = true;
  const { outbox } = makeOutbox({
    log: (message) => logs.push(String(message)),
    now: () => nowMs,
    sources: {
      approval: () => { if (boom) throw new Error('source exploded'); return []; },
      choice: () => [{ id: 'choice:s1', kind: 'choice', machine: 'inst-A', createdAt: 1, actions: ['open'], ref: {} }],
    },
  });
  // Three flushes inside the window: one log line, and the other source still contributes.
  for (let i = 0; i < 3; i += 1) {
    outbox.markDirty('approval');
    assert.equal(typeof outbox.snapshot, 'function');
    nowMs += 1000;
    // Drive the flush synchronously through sendTo (which recomputes) rather than waiting on timers.
    outbox.sendTo({ peerLink: 'control', readyState: 1, auth: controlAuth(), sent: [] });
  }
  assert.equal(logs.filter((line) => line.includes('approval')).length, 1, 'logged once inside the 60 s window');
  const frame = outbox.snapshot();
  assert.equal(frame.asks.length, 1, 'the healthy source still contributed');
  assert.equal(frame.asks[0].kind, 'choice');

  // Past the window a second failure logs again.
  nowMs += ownerAsks.SOURCE_ERROR_LOG_INTERVAL_MS + 1;
  outbox.sendTo({ peerLink: 'control', readyState: 1, auth: controlAuth(), sent: [] });
  assert.equal(logs.filter((line) => line.includes('approval')).length, 2, 'logged again after the window');

  // A recovered source stops logging at all.
  boom = false;
  nowMs += ownerAsks.SOURCE_ERROR_LOG_INTERVAL_MS + 1;
  outbox.sendTo({ peerLink: 'control', readyState: 1, auth: controlAuth(), sent: [] });
  assert.equal(logs.filter((line) => line.includes('approval')).length, 2, 'a healthy source never logs');
});

// ---------------------------------------------------------------------------------------------
// The five kinds map to the record
// ---------------------------------------------------------------------------------------------

test('each kind maps to the record (ids, actions, ref, truncation)', () => {
  // The four session-scoped adapters answer `{items, observedSessionIds}`; `access` does not.
  // approval
  const { items: approvals, observedSessionIds: approvalSessions } = ownerAsks.approvalAsks({
    machine: 'inst-A',
    machineName: 'Machine A',
    sessions: [{ id: 's1', name: 'Lead session', _waitingForInputAt: 42 }],
    attentionFrame: () => ({
      seq: 3,
      state: { state: 'waiting', requestId: 'ap-9', kind: 'hook_park', label: 'Bash', command: 'x'.repeat(900), actionable: true, expiresAt: 12345 },
    }),
  });
  assert.deepEqual(approvalSessions, ['s1'], 'the session that was read is reported as observed');
  assert.equal(approvals.length, 1);
  assert.deepEqual(approvals[0], {
    id: 'approval:ap-9',
    kind: 'approval',
    machine: 'inst-A',
    machineName: 'Machine A',
    sessionId: 's1',
    sessionLabel: 'Lead session',
    title: 'Bash',
    detail: 'x'.repeat(399) + '…',
    createdAt: 42,
    expiresAt: 12345,
    // A hook park's answer is NOT shown in place, so it is not dismissible.
    dismissible: false,
    actions: ['allow', 'deny', 'open'],
    ref: { approvalId: 'ap-9', attentionKind: 'hook_park' },
  });
  // A non-actionable attention is open-only, and a state that is not `waiting` is not an ask at all.
  const notActionable = ownerAsks.approvalAsks({
    machine: 'm', machineName: 'n', sessions: [{ id: 's1' }],
    attentionFrame: () => ({ seq: 1, state: { state: 'waiting', requestId: 'ap-1', actionable: false, expiresAt: null } }),
  }).items;
  assert.deepEqual(notActionable[0].actions, ['open']);
  // A hook park is decidable from a hub even though the chip marks it non-actionable.
  const hookPark = ownerAsks.approvalAsks({
    machine: 'm', machineName: 'n', sessions: [{ id: 's1' }],
    attentionFrame: () => ({ seq: 1, state: { kind: 'hook_park', state: 'waiting', requestId: 'hook:r1', actionable: false } }),
  }).items;
  assert.deepEqual(hookPark[0].actions, ['allow', 'deny', 'open']);
  assert.equal(notActionable[0].expiresAt, null);
  const resolved = ownerAsks.approvalAsks({
    machine: 'm', machineName: 'n', sessions: [{ id: 's1' }],
    attentionFrame: () => ({ seq: 1, state: { state: 'resolved', requestId: 'ap-1' } }),
  }).items;
  assert.deepEqual(resolved, []);

  // grant
  const { items: grants, observedSessionIds: grantSessions } = ownerAsks.grantAsks({
    machine: 'inst-A', machineName: 'Machine A', sessions: [{ id: 's1', name: 'EM' }],
    pendingGrantSummary: { summary: () => [{ id: 'g1', action: 'git_push', target: { remote: 'origin', branch: 'main' }, created_at: '2026-11-16T00:00:00.000Z', expires_at: '2026-11-16T01:00:00.000Z' }] },
  });
  assert.deepEqual(grantSessions, ['s1']);
  assert.equal(grants.length, 1);
  assert.equal(grants[0].id, 'grant:g1');
  assert.equal(grants[0].kind, 'grant');
  assert.equal(grants[0].title, 'Approve push to origin from EM?'); // Never "push grant"
  assert.equal(grants[0].detail, 'remote=origin branch=main');
  assert.deepEqual(grants[0].actions, ['open']);
  assert.deepEqual(grants[0].ref, { grantId: 'g1' });
  assert.equal(grants[0].createdAt, Date.parse('2026-11-16T00:00:00.000Z'));
  assert.equal(grants[0].expiresAt, Date.parse('2026-11-16T01:00:00.000Z'));

  // question
  const { items: questions, observedSessionIds: questionSessions } = ownerAsks.questionAsks({
    machine: 'inst-A', machineName: 'Machine A', sessions: [{ id: 's1', name: 'EM' }],
    ownerQuestions: { openSummary: () => [{ id: 'oq_1', question: 'Deploy now?', asked_at_ms: 11 }] },
  });
  assert.deepEqual(questionSessions, ['s1']);
  assert.equal(questions.length, 1);
  assert.equal(questions[0].id, 'question:oq_1');
  assert.equal(questions[0].kind, 'question');
  assert.equal(questions[0].title, 'Deploy now?');
  assert.equal(questions[0].createdAt, 11);
  // A question card offers Reply as well as
  // Open. The decide route still refuses a question with `not_decidable` — Reply never rides it.
  assert.deepEqual(questions[0].actions, ['reply', 'open']);
  assert.deepEqual(questions[0].ref, { questionId: 'oq_1' });

  // access — session-less and caller-named.
  const access = ownerAsks.accessAsks({
    machine: 'inst-A', machineName: 'Machine A',
    listPending: () => [{ id: 'p1', machineId: 'inst-B', callerSessionId: 'cs-1', tier: 'exec', op: 'exec', summary: 'git status', at: 99 }],
  });
  assert.equal(access.length, 1);
  assert.deepEqual(access[0], {
    id: 'access:p1',
    kind: 'access',
    machine: 'inst-A',
    machineName: 'Machine A',
    sessionId: '',
    sessionLabel: '',
    title: 'A session wants to run commands on Machine A',
    detail: 'git status', scopeNotice: 'Full host access — reads any file and runs any command as the CTM user on this computer',
    createdAt: 99,
    expiresAt: null,
    actions: ['allow', 'deny', 'open'],
    ref: {
      pendingId: 'p1', tier: 'exec', callerMachine: 'inst-B', callerSessionId: 'cs-1',
      openSessionId: 'cs-1', source: '', lane: '', doorAsk: false,
    },
  });

  // choice
  const { items: choices, observedSessionIds: choiceSessions } = ownerAsks.choiceAsks({
    machine: 'inst-A', machineName: 'Machine A',
    sessions: [
      { id: 's2', name: 'Lead', _waitingForInput: true, _waitingForInputReason: 'choice', _waitingForInputAt: 5, _waitingForInputMessage: 'Pick one' },
      { id: 's3', _waitingForInput: true, _waitingForInputReason: 'approval' },
      { id: 's4' },
    ],
  });
  assert.deepEqual(choiceSessions, ['s2', 's3', 's4'], 'every LISTED session is observed, ask or not');
  assert.equal(choices.length, 1, 'only the choice wait is a choice ask');
  assert.equal(choices[0].id, 'choice:s2');
  assert.equal(choices[0].title, 'Pick one');
  assert.equal(choices[0].createdAt, 5);
  assert.deepEqual(choices[0].ref, {});
});

test('approvalAsks marks a hook park non-dismissible and every other kind dismissible', () => {
  // A hook park: Claude Code is blocked inside the CTM hook and draws nothing, so the owner ask is the
  // ONLY place with Allow/Deny — it must never be hidden by "open the session".
  const park = ownerAsks.approvalAsks({
    machine: 'm', machineName: 'n', sessions: [{ id: 's1' }],
    attentionFrame: () => ({ seq: 1, state: { kind: 'hook_park', state: 'waiting', requestId: 'hook:r1', actionable: false } }),
  }).items;
  assert.equal(park[0].dismissible, false, 'a hook park is not dismissible');

  // A shadow/screen approval (`pending_review`) — and any attention with no kind — draws its native prompt
  // in the terminal, so it is "shown in place" and stays dismissible. The field is ALWAYS present.
  const review = ownerAsks.approvalAsks({
    machine: 'm', machineName: 'n', sessions: [{ id: 's1' }],
    attentionFrame: () => ({ seq: 1, state: { kind: 'pending_review', state: 'waiting', requestId: 'ap-r', actionable: true } }),
  }).items;
  assert.equal(review[0].dismissible, true, 'a pending_review approval is dismissible');

  const native = ownerAsks.approvalAsks({
    machine: 'm', machineName: 'n', sessions: [{ id: 's1' }],
    attentionFrame: () => ({ seq: 1, state: { state: 'waiting', requestId: 'ap-n', actionable: true } }),
  }).items;
  assert.equal(native[0].dismissible, true, 'an ask with no kind is dismissible (today\'s behaviour)');
});

test('250 items yield 200 with truncated:true (oldest first), and fields are bounded', () => {
  const items = Array.from({ length: 250 }, (_, index) => ({
    id: `approval:a${String(index).padStart(3, '0')}`,
    kind: 'approval',
    machine: 'inst-A',
    machineName: 'Machine A',
    createdAt: 1000 + index,
    actions: ['open'],
    ref: {},
    sessionLabel: 'L'.repeat(200),
    title: 'T'.repeat(400),
    detail: 'D'.repeat(900),
  }));
  const { outbox, timers, control } = makeOutbox({ sources: { approval: () => items } });
  outbox.markDirty('attention');
  timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  const frame = control.sent[0];
  assert.equal(frame.asks.length, 200);
  assert.equal(frame.truncated, true);
  assert.equal(frame.asks[0].id, 'approval:a000', 'oldest first');
  assert.equal(frame.asks[199].id, 'approval:a199');
  // The adapters are what bound the text (the outbox passes items through untouched).
  const bounded = ownerAsks.approvalAsks({
    machine: 'm', machineName: 'n',
    sessions: [{ id: 's1', name: 'L'.repeat(200) }],
    attentionFrame: () => ({ seq: 1, state: { state: 'waiting', requestId: 'r', label: 'T'.repeat(400), command: 'D'.repeat(900), actionable: true } }),
  }).items;
  assert.equal(bounded[0].sessionLabel.length, 80);
  assert.equal(bounded[0].title.length, 160);
  assert.equal(bounded[0].detail.length, 400);
});

// ---------------------------------------------------------------------------------------------
// The flag
// ---------------------------------------------------------------------------------------------

test('CTM_OWNER_ASKS=0 means no outbox is constructed and no frame is ever sent', () => {
  assert.equal(ownerAsks.ownerAsksEnabled({ CTM_OWNER_ASKS: '0' }), false);
  assert.equal(ownerAsks.ownerAsksEnabled({ CTM_OWNER_ASKS: '1' }), true);
  assert.equal(ownerAsks.ownerAsksEnabled({}), true, 'default ON');
  assert.equal(ownerAsks.ownerAsksEnabled({ CTM_OWNER_ASKS: 'false' }), true, "the !== '0' rule: only '0' is off");

  const timers = makeTimers();
  const sent = [];
  const outbox = ownerAsks.createOwnerAskOutboxIfEnabled({
    selfInstanceId: () => 'inst-A',
    selfName: () => 'Machine A',
    sources: { approval: () => [{ id: 'approval:a1' }] },
    controlSockets: () => [{ peerLink: 'control', readyState: 1, auth: controlAuth() }],
    send: (ws, json) => sent.push(json),
    now: timers.now,
    setTimeout: timers.setTimeout,
    setInterval: timers.setInterval,
    clearTimeout: timers.clearTimeout,
    clearInterval: timers.clearInterval,
  }, { CTM_OWNER_ASKS: '0' });
  assert.equal(outbox, null, 'no outbox object at all');
  timers.advance(ownerAsks.OWNER_ASKS_KEEPALIVE_MS * 3);
  assert.equal(sent.length, 0, 'nothing was ever armed, so nothing can be sent');
  assert.equal(timers.pendingCount(), 0, 'no timer was armed either');

  // The real (process.env) path goes through the env-flags seam and agrees.
  const previous = process.env.CTM_OWNER_ASKS;
  try {
    process.env.CTM_OWNER_ASKS = '0';
    assert.equal(ownerAsks.ownerAsksEnabled(), false);
    assert.equal(ownerAsks.createOwnerAskOutboxIfEnabled({ sources: {} }), null);
    process.env.CTM_OWNER_ASKS = '1';
    assert.equal(ownerAsks.ownerAsksEnabled(), true);
  } finally {
    if (previous === undefined) delete process.env.CTM_OWNER_ASKS;
    else process.env.CTM_OWNER_ASKS = previous;
  }
});

test('stop() clears both timers so nothing fires afterwards', () => {
  const { outbox, timers, control } = makeOutbox({ sources: {} });
  outbox.stop();
  outbox.markDirty('wait');
  timers.advance(ownerAsks.OWNER_ASKS_KEEPALIVE_MS * 2);
  assert.equal(control.sent.length, 0);
  assert.equal(timers.pendingCount(), 0);
});

test('the process outbox holder is the seam the non-adjacent producer hooks read', () => {
  const { outbox } = makeOutbox({ sources: {} });
  try {
    assert.equal(ownerAsks.activeOutbox(), null, 'nothing published yet');
    ownerAsks.setActiveOutbox(outbox);
    assert.equal(ownerAsks.activeOutbox(), outbox);
    // Anything that is not an outbox clears the holder rather than arming a broken hook.
    ownerAsks.setActiveOutbox({ markDirty: 'not-a-function' });
    assert.equal(ownerAsks.activeOutbox(), null);
    ownerAsks.setActiveOutbox(undefined);
    assert.equal(ownerAsks.activeOutbox(), null);
  } finally {
    ownerAsks.setActiveOutbox(null);
    outbox.stop();
  }
});

// ---------------------------------------------------------------------------------------------
// Correction — the keepalive and the link-open snapshot must REPAIR, not repeat a stale seq
// ---------------------------------------------------------------------------------------------

test('the keepalive repairs a content change no producer hook announced (seq+1, not a stale re-send)', () => {
  let items = [];
  const { outbox, timers, control } = makeOutbox({ sources: { approval: () => items } });
  outbox.markDirty('attention');
  timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  assert.equal(control.sent.length, 1);
  assert.equal(control.sent[0].seq, 1);
  assert.deepEqual(control.sent[0].asks, []);

  // A producer changes but NEVER calls markDirty — a missed hook, the case the keepalive exists for.
  items = [{ id: 'approval:late', kind: 'approval', machine: 'inst-A', createdAt: 3, actions: ['open'], ref: {} }];
  timers.advance(ownerAsks.OWNER_ASKS_KEEPALIVE_MS);
  assert.equal(control.sent.length, 2, 'the heartbeat itself delivered the change');
  assert.equal(control.sent[1].seq, 2, 'the seq was BUMPED — a hub would have dropped a repeat of seq 1');
  assert.deepEqual(control.sent[1].asks.map((entry) => entry.id), ['approval:late']);

  // With nothing changed, the next keepalive is the plain heartbeat: same seq, resent.
  timers.advance(ownerAsks.OWNER_ASKS_KEEPALIVE_MS);
  assert.equal(control.sent.length, 3);
  assert.equal(control.sent[2].seq, 2, 'an unchanged set re-sends the same seq');
  assert.deepEqual(control.sent[2].asks.map((entry) => entry.id), ['approval:late']);
});

test('sendTo(ws) repairs first too — a missed hook becomes a seq+1 frame, then it is silent', () => {
  let items = [];
  const { outbox, timers, control } = makeOutbox({ sources: { approval: () => items } });
  outbox.markDirty('attention');
  timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  assert.equal(control.sent.length, 1);
  const firstSeq = control.sent[0].seq;

  // A change with no markDirty: the link-open snapshot must carry it at a NEW seq.
  items = [{ id: 'approval:x', kind: 'approval', machine: 'inst-A', createdAt: 1, actions: ['open'], ref: {} }];
  outbox.sendTo(control);
  assert.equal(control.sent.length, 2);
  assert.equal(control.sent[1].seq, firstSeq + 1);
  assert.deepEqual(control.sent[1].asks.map((entry) => entry.id), ['approval:x']);

  // Nothing changed, so a second open just gets the current frame (one send, same seq —).
  outbox.sendTo(control);
  assert.equal(control.sent.length, 3);
  assert.equal(control.sent[2].seq, firstSeq + 1);
});

// ---------------------------------------------------------------------------------------------
// "Go to session" DISMISSES: hide the item, never answer it
// ---------------------------------------------------------------------------------------------

function questionAsk(id, createdAt = 1) {
  return { id, kind: 'question', machine: 'inst-A', createdAt, actions: ['open'], ref: {} };
}

function choiceAskItem(fingerprint, createdAt = 1) {
  return {
    id: 'choice:s1',
    kind: 'choice',
    machine: 'inst-A',
    createdAt,
    actions: ['open'],
    ref: {},
    choice: { fingerprint, title: 'Pick one', options: [{ value: '1', label: 'One' }] },
  };
}

test('dismiss(id) removes that ask from every snapshot and pushes a debounced frame', () => {
  const items = [questionAsk('question:q1', 1), questionAsk('question:q2', 2)];
  const { outbox, timers, control } = makeOutbox({ sources: { question: () => items } });
  outbox.markDirty('wait');
  timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  assert.deepEqual(control.sent[0].asks.map((entry) => entry.id), ['question:q1', 'question:q2']);

  outbox.dismiss('question:q1', '');
  assert.deepEqual(outbox.snapshot().asks.map((entry) => entry.id), ['question:q2'], 'the dismissed id is gone');
  assert.equal(outbox.snapshot().asks.length, 1, 'the other ask is untouched');

  timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  assert.equal(control.sent.length, 2, 'a dismiss pushes a frame like any producer change');
  assert.deepEqual(control.sent[1].asks.map((entry) => entry.id), ['question:q2']);
  assert.equal(control.sent[1].seq, control.sent[0].seq + 1, 'and it is a NEW seq, so a hub keeps it');
});

test('a choice is dismissed per MENU fingerprint — the same session with a new menu shows again', () => {
  let fingerprint = 'menu-F';
  const { outbox } = makeOutbox({ sources: { choice: () => [choiceAskItem(fingerprint)] } });
  outbox.dismiss('choice:s1', 'menu-F');
  assert.deepEqual(outbox.snapshot().asks, [], 'the menu the owner dismissed is hidden');

  fingerprint = 'menu-G';
  assert.deepEqual(outbox.snapshot().asks.map((entry) => entry.id), ['choice:s1'],
    'a NEW menu of the same session is a new question, so it shows again');

  // ...and dismissing THAT menu hides it in turn: the key is the menu, not the session.
  outbox.dismiss('choice:s1', 'menu-G');
  assert.deepEqual(outbox.snapshot().asks, []);
});

test('a dismissal is pruned once its id leaves every source, so a later ask is never hidden', () => {
  let items = [questionAsk('question:q1', 1)];
  const saves = [];
  const { outbox } = makeOutbox({
    sources: { question: () => items },
    dismissStore: { load: () => [], save: (list) => saves.push(list.map((entry) => entry.id)) },
  });
  outbox.dismiss('question:q1', '');
  assert.deepEqual(saves.at(-1), ['question:q1'], 'the dismissal was persisted when it was made');

  items = [];
  assert.deepEqual(outbox.snapshot().asks, []);
  assert.deepEqual(saves.at(-1), [], 'the id is gone from every source, so its dismissal was dropped');

  items = [questionAsk('question:q1', 2)];
  assert.deepEqual(outbox.snapshot().asks.map((entry) => entry.id), ['question:q1'],
    'a later ask with the same id is SHOWN — an old dismissal cannot hide it');
});

test('a THROWING source keeps its kind\'s dismissals — a transient fault cannot resurrect them', () => {
  let mode = 'ok';
  let items = [questionAsk('question:q1', 1)];
  const saves = [];
  const { outbox } = makeOutbox({
    sources: {
      // The owner-questions reader: throws for one collection, then answers again.
      question: () => {
        if (mode === 'throw') throw new Error('transient owner-questions fault');
        return items;
      },
      // A SECOND kind that keeps answering: pruning must be scoped to the kind that faulted.
      approval: () => [{ id: 'approval:a1', kind: 'approval', machine: 'inst-A', createdAt: 0, actions: ['open'], ref: {} }],
    },
    dismissStore: { load: () => [], save: (list) => saves.push(list.map((entry) => entry.id)) },
  });
  outbox.dismiss('question:q1', '');
  assert.deepEqual(saves.at(-1), ['question:q1'], 'the dismissal was persisted when it was made');

  // The questions source throws once: it contributes [], which looks exactly like "no
  // questions any more". Pruning on that frame would drop — and PERSIST the drop of — q1.
  const savesBeforeFault = saves.length;
  mode = 'throw';
  assert.deepEqual(outbox.snapshot().asks.map((entry) => entry.id), ['approval:a1'],
    'the faulting kind contributes nothing; the healthy kind is untouched');
  assert.equal(saves.length, savesBeforeFault, 'save() was NOT called: the fault did not prune q1 away');

  // The source recovers, still carrying q1: the dismissal survived the fault, so q1 stays hidden.
  mode = 'ok';
  assert.deepEqual(outbox.snapshot().asks.map((entry) => entry.id), ['approval:a1'],
    'q1 is still hidden after its source recovered — the fault could not resurrect it');

  // Control: a HEALTHY empty answer still prunes, so the fix did not turn pruning into a no-op.
  items = [];
  assert.deepEqual(outbox.snapshot().asks.map((entry) => entry.id), ['approval:a1']);
  assert.deepEqual(saves.at(-1), [], 'a healthy "no questions" answer prunes the dismissal as before');
});

test('an outbox whose store loads a dismissal hides that item from its FIRST snapshot', () => {
  const { outbox } = makeOutbox({
    sources: { question: () => [questionAsk('question:q1', 1), questionAsk('question:q2', 2)] },
    dismissStore: { load: () => [{ id: 'question:q1', fingerprint: '' }], save: () => {} },
  });
  assert.deepEqual(outbox.snapshot().asks.map((entry) => entry.id), ['question:q2'], 'loaded, then hidden');

  // A choice dismissal that loaded with its menu fingerprint hides exactly that menu.
  const withMenu = makeOutbox({
    sources: { choice: () => [choiceAskItem('menu-F')] },
    dismissStore: { load: () => [{ id: 'choice:s1', fingerprint: 'menu-F' }], save: () => {} },
  });
  assert.deepEqual(withMenu.outbox.snapshot().asks, []);
});

test('a store whose load() THROWS starts empty and reports once', () => {
  const logs = [];
  const { outbox } = makeOutbox({
    log: (message) => logs.push(String(message)),
    sources: { question: () => [questionAsk('question:q1', 1)] },
    dismissStore: { load: () => { throw new Error('corrupt store'); }, save: () => {} },
  });
  assert.deepEqual(outbox.snapshot().asks.map((entry) => entry.id), ['question:q1'],
    'an unreadable store hides nothing — an ask is shown again rather than hidden forever');
  assert.equal(logs.filter((line) => line.includes('dismissal store load failed')).length, 1, 'reported once');
  assert.equal(outbox.dismiss('question:q1', ''), true);
  assert.equal(outbox.dismiss('', ''), false, 'an empty id is not a dismissal');
});

test('an ASYNC store (the fs/promises boot store) merges on settle and pushes a frame', async () => {
  let resolveLoad;
  const pending = new Promise((resolve) => { resolveLoad = resolve; });
  const { outbox, timers, control } = makeOutbox({
    sources: { question: () => [questionAsk('question:q1', 1), questionAsk('question:q2', 2)] },
    dismissStore: { load: () => pending, save: () => {} },
  });
  // The async read has not settled yet: nothing is hidden (bin/main-thread-lint.js forbids a synchronous
  // read, so the boot store cannot answer before the event loop turns).
  assert.deepEqual(outbox.snapshot().asks.map((entry) => entry.id), ['question:q1', 'question:q2']);

  resolveLoad([{ id: 'question:q1', fingerprint: '' }]);
  await pending;
  assert.deepEqual(outbox.snapshot().asks.map((entry) => entry.id), ['question:q2'],
    'hidden once the store answers');
  timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  assert.equal(control.sent.length, 1, 'the restored set is pushed like any producer change');
  assert.deepEqual(control.sent[0].asks.map((entry) => entry.id), ['question:q2']);
});

test('an ASYNC store whose load() REJECTS starts empty and reports once (never unhandled)', async () => {
  const logs = [];
  const { outbox } = makeOutbox({
    log: (message) => logs.push(String(message)),
    sources: { question: () => [questionAsk('question:q1', 1)] },
    dismissStore: { load: () => Promise.reject(new Error('corrupt store')), save: () => {} },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(outbox.snapshot().asks.map((entry) => entry.id), ['question:q1'],
    'an unreadable store hides nothing — an ask is shown again rather than hidden forever');
  assert.equal(logs.filter((line) => line.includes('dismissal store load failed')).length, 1, 'reported once');
});

test('an ASYNC store whose save() REJECTS is reported once (never an unhandled rejection)', async () => {
  const logs = [];
  const { outbox } = makeOutbox({
    log: (message) => logs.push(String(message)),
    sources: { question: () => [] },
    dismissStore: { load: () => [], save: () => Promise.reject(new Error('disk full')) },
  });
  assert.equal(outbox.dismiss('question:q1', ''), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(logs.filter((line) => line.includes('dismissal store save failed')).length, 1, 'reported once');
});

test('a dismissal survives a save/load round trip through the injected store', () => {
  let stored = [];
  const store = { load: () => stored, save: (list) => { stored = list.slice(); } };
  const first = makeOutbox({ sources: { question: () => [questionAsk('question:q1', 1)] }, dismissStore: store });
  first.outbox.dismiss('question:q1', '', 's1');
  // A persisted row carries the session it names and an `at` stamp; the `choice` key's
  // fingerprint is the third field, unchanged.
  assert.deepEqual(stored, [{ id: 'question:q1', fingerprint: '', sessionId: 's1', at: 1000 }]);

  // A "restart": a fresh outbox over the same file sees the same set.
  const second = makeOutbox({ sources: { question: () => [questionAsk('question:q1', 1)] }, dismissStore: store });
  assert.deepEqual(second.outbox.snapshot().asks, [], 'the dismissal outlived the process');
});

// ---------------------------------------------------------------------------------------------
// An access row
// opens the CALLING session and reads like a sentence rather than "read: mcp.list".
// ---------------------------------------------------------------------------------------------

test('an access row with a callerSessionId offers open and names it as the open target', () => {
  const [row] = ownerAsks.accessAsks({
    machine: 'inst-A', machineName: 'box-a',
    listPending: () => [{ id: 'p1', machineId: 'inst-B', callerSessionId: 'cs-9', tier: 'read', op: 'mcp.list', summary: 'mcp.list', at: 7 }],
  });
  assert.deepEqual(row.actions, ['allow', 'deny', 'open']);
  assert.equal(row.ref.openSessionId, 'cs-9', 'the open target is the caller session');
  assert.equal(row.sessionId, '', 'the ask still belongs to the serving machine');
});

test('an access row with no callerSessionId never offers open', () => {
  const [row] = ownerAsks.accessAsks({
    machine: 'inst-A', machineName: 'box-a',
    listPending: () => [{ id: 'p2', machineId: 'inst-B', tier: 'read', op: 'mcp.list', at: 8 }],
  });
  assert.deepEqual(row.actions, ['allow', 'deny']);
  assert.equal(row.ref.openSessionId, '');
});

test('the title names the caller session when the hub resolves it, and never "read: mcp.list"', () => {
  const [row] = ownerAsks.accessAsks({
    machine: 'inst-A', machineName: 'box-a',
    sessionLabelFor: (machineId, sessionId) => ({
      id: sessionId, title: machineId === 'inst-B' && sessionId === 'cs-9' ? 'Fix login test' : '', found: sessionId === 'cs-9',
    }),
    listPending: () => [{ id: 'p1', machineId: 'inst-B', callerSessionId: 'cs-9', tier: 'read', op: 'mcp.list', summary: 'mcp.list', at: 7 }],
  });
  assert.equal(row.sessionLabel, 'Fix login test');
  assert.equal(row.title, 'Fix login test wants to read files on box-a');
  assert.notEqual(row.title, 'read: mcp.list');
});

test('an unresolvable caller falls back to the caller machine name; a browser row keeps its sentence', () => {
  const rows = ownerAsks.accessAsks({
    machine: 'inst-A', machineName: 'box-a',
    sessionLabelFor: () => ({ id: '', title: '', found: false }),
    machineNameFor: (machineId) => (machineId === 'inst-B' ? 'box-beta' : ''),
    listPending: () => [
      { id: 'p1', machineId: 'inst-B', callerSessionId: 'cs-9', tier: 'read', op: 'mcp.list', summary: 'mcp.list', at: 7 },
      { id: 'p2', machineId: 'inst-C', callerSessionId: 'cs-8', tier: 'exec', op: 'exec', summary: 'git status', at: 7 },
    ],
  });
  assert.equal(rows[0].title, 'box-beta wants to read files on box-a');
  assert.equal(rows[0].sessionLabel, '');
  // A caller machine nothing can name still reads as a sentence rather than an empty title.
  assert.equal(rows[1].title, 'A session wants to run commands on box-a');

  // The BROWSER ask's own wording is untouched by the close path.
  const [browserRow] = ownerAsks.accessAsks({
    machine: 'inst-A', machineName: 'box-a',
    listPending: () => [{
      id: 'p3', machineId: 'inst-B', callerSessionId: 'cs-7', kind: 'browser', tier: 'browser',
      op: 'click', toolTier: 'act', origin: 'https://shop.example', summary: 'click', sessionTitle: 'Cart', at: 9,
    }],
  });
  assert.equal(browserRow.sessionLabel, 'Cart');
  assert.equal(browserRow.title, 'Cart wants to click and type on shop.example');
  assert.equal(browserRow.ref.openSessionId, 'cs-7', 'the browser row opens its caller too');
});

// lib/owner-ask-titles.js is the REQUESTER-side twin of the card title `accessAsks` renders — the gate refusal quotes the SAME
// string the owner reads on the card. Drift in either spelling fails here.
test('accessAskTitle is the byte-for-byte twin of the title accessAsks renders', () => {
  const { accessAskTitle } = require('../lib/owner-ask-titles');
  const rows = ownerAsks.accessAsks({
    machine: 'inst-A', machineName: 'box-a',
    sessionLabelFor: () => ({ id: '', title: '', found: false }),
    machineNameFor: (machineId) => (machineId === 'inst-B' ? 'box-beta' : ''),
    listPending: () => [
      // (1) the frame's own display-only caller session title wins.
      { id: 'pa', machineId: 'inst-B', callerSessionId: 'cs-1', callerSessionTitle: 'Fix login test', tier: 'read', op: 'mcp.list', summary: 'mcp.list', at: 7 },
      // (2) no session title -> the caller machine's display name.
      { id: 'pb', machineId: 'inst-B', callerSessionId: 'cs-2', tier: 'exec', op: 'exec', summary: 'git status', at: 7 },
      // (3) neither -> "A session".
      { id: 'pc', machineId: 'inst-C', callerSessionId: 'cs-3', tier: 'read', op: 'mcp.list', summary: 'mcp.list', at: 7 },
    ],
  });
  const titleFor = (id) => rows.find((r) => r.ref.pendingId === id).title;

  assert.equal(titleFor('pa'), 'Fix login test wants to read files on box-a');
  assert.equal(
    accessAskTitle({ callerSessionTitle: 'Fix login test', tier: 'read', machineName: 'box-a' }),
    titleFor('pa'),
    'the session-title branch agrees with the card',
  );

  assert.equal(titleFor('pb'), 'box-beta wants to run commands on box-a');
  assert.equal(
    accessAskTitle({ callerSessionTitle: '', callerMachineName: 'box-beta', tier: 'exec', machineName: 'box-a' }),
    titleFor('pb'),
    'the caller-machine branch agrees with the card (the refusal passes link.machineName here)',
  );

  assert.equal(titleFor('pc'), 'A session wants to read files on box-a');
  assert.equal(
    accessAskTitle({ tier: 'read', machineName: 'box-a' }),
    titleFor('pc'),
    'the bare fallback agrees with the card',
  );

  // The merged exec+read card — the helper's `mergedRead` flag is exactly the suffix accessAsks adds.
  const merged = ownerAsks.accessAsks({
    machine: 'inst-A', machineName: 'box-a',
    listPending: () => [
      { id: 'md-exec', machineId: 'inst-B', callerSessionId: 'cs-9', callerSessionTitle: 'Fix login test', tier: 'exec', op: 'exec', at: 7 },
      { id: 'md-read', machineId: 'inst-B', callerSessionId: 'cs-9', callerSessionTitle: 'Fix login test', tier: 'read', op: 'mcp.list', at: 7 },
    ],
  });
  assert.equal(merged.length, 1, 'one card per session per machine');
  assert.equal(merged[0].title, 'Fix login test wants to run commands and read files on box-a');
  assert.equal(
    accessAskTitle({ callerSessionTitle: 'Fix login test', tier: 'exec', machineName: 'box-a', mergedRead: true }),
    merged[0].title,
    'the merged-card branch agrees with the card',
  );
});

// ===========================================================================================
// The approval-reliability rule.
//
// Every owner ask carries an 8-hex `shortRef` (the pure rule in lib/owner-ask-ref.js), and the machine
// that OWNS the ask keeps a ledger (lib/owner-ask-ledger.js) of raised -> decided | ended, with one
// terminal event per ask — the record ledger-completeness is about.
// The ref is stamped by `_collect()` itself, so it is present in every frame whether or not a ledger
// is wired; the ledger observe is bookkeeping and never changes the frame's content.
// ===========================================================================================

test('the pure shortRef rule — strip the kind, strip the row prefix, take the leading hex', () => {
  const table = [
    ['access:0a1b2c3d-1111-4222-8333-000000000001', '0a1b2c3d'],
    ['grant:g_7f6e5d4c00000001', '7f6e5d4c'],
    ['question:oq_9c8b7a6900000002', '9c8b7a69'],
    ['choice:70ca2f2b-1d1f-4a5c', '70ca2f2b'],
    // A row prefix with NO kind prefix is stripped too (a bare `g_`/`oq_` id).
    ['g_7f6e5d4c00000001', '7f6e5d4c'],
    ['oq_9c8b7a6900000002', '9c8b7a69'],
  ];
  for (const [id, ref] of table) {
    assert.equal(ownerAskShortRef(id), ref, id);
    assert.equal(ref.length, SHORT_REF_LEN, `${id} is exactly ${SHORT_REF_LEN} chars`);
    assert.match(ref, /^[0-9a-f]{8}$/, `${id} is lowercase hex`);
  }

  // FEWER than 8 leading hex chars is not a ref: the WHOLE id is hashed (sha256, first 8) instead.
  const hashed = (id) => crypto.createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 8);
  for (const id of [
    'choice:s1', 'approval:req-1', 'grant:g1', 'question:oq_1', 'access:p1',
    'hook:approval-1',
    // `approval:` is stripped, then `hook:` — and `hookapproval-…` starts with a NON-hex `h`, so the
    // fallback is the hash. This is the id a hook park actually gets (lib/owner-asks.js approvalAsks).
    'approval:hook:hookapproval-1795137759288-hkq7kr',
  ]) {
    assert.equal(ownerAskShortRef(id), hashed(id), id);
  }
  assert.equal(ownerAskShortRef('approval:hook:hookapproval-1795137759288-hkq7kr'), '2bab0e97');
  // Defensive inputs never throw: an absent id still answers a stable ref.
  assert.equal(ownerAskShortRef(undefined), hashed(''));
  assert.equal(ownerAskShortRef(null), hashed(''));

  // `isShortRefQuery` is the route's cheap "does this look like a ref at all" gate.
  for (const good of ['0a1b2c3d', '0A1B2C3D', 'e'.repeat(64)]) assert.equal(isShortRefQuery(good), true, good);
  for (const bad of ['zz', 'edf85a8', 'e'.repeat(65), '', null, undefined, 8]) assert.equal(isShortRefQuery(bad), false, String(bad));
});

test('every ask in every frame carries its own shortRef — for every kind, with or without a ledger', () => {
  const items = {
    approval: { id: 'approval:req-1', kind: 'approval', machine: 'inst-A', createdAt: 1, actions: ['open'], ref: {} },
    grant: { id: 'grant:g_7f6e5d4c00000001', kind: 'grant', machine: 'inst-A', createdAt: 2, actions: ['open'], ref: {} },
    question: { id: 'question:oq_9c8b7a6900000002', kind: 'question', machine: 'inst-A', createdAt: 3, actions: ['open'], ref: {} },
    access: { id: 'access:0a1b2c3d-1111-4222-8333-000000000001', kind: 'access', machine: 'inst-A', createdAt: 4, actions: ['open'], ref: {} },
    choice: { id: 'choice:s2', kind: 'choice', machine: 'inst-A', createdAt: 5, actions: ['open'], ref: {} },
    // Permission + machine_join — the reverse-join card carries name/fingerprint/compare.
    permission: { id: 'permission:fda:f74c45ac', kind: 'permission', machine: 'inst-A', createdAt: 6, actions: ['open', 'check', 'dismiss'], ref: { rowId: 'fda', fingerprint: 'f74c45ac' } }, machine_join: { id: 'machine_join:mpair_7f6e5d4c00000009', kind: 'machine_join', machine: 'inst-A', createdAt: 7, actions: ['allow', 'deny'], ref: { requestId: 'mpair_7f6e5d4c00000009', name: 'box-alpha', keyFingerprint: 'f74c45ac', compare: '123456' } },
    // The relay-traffic card, mutated-ask id and all.
    traffic: { id: 'traffic:rise|box-replica|ctm-peer-a|2026-12-08T06', kind: 'traffic', machine: 'inst-A', createdAt: 8, actions: ['open', 'dismiss'], ref: {} },
  };
  const sources = {};
  for (const kind of ownerAsks.OWNER_ASK_KINDS) sources[kind] = () => [items[kind]];
  // Deliberately NO ledger: the ref is the pure rule, stamped by `_collect()` itself.
  const { outbox, timers, control } = makeOutbox({ sources });
  outbox.markDirty('wait');
  timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  const asks = control.sent[0].asks;
  assert.equal(asks.length, ownerAsks.OWNER_ASK_KINDS.length, 'one ask per kind');
  for (const ask of asks) {
    assert.match(ask.shortRef, /^[0-9a-f]{8}$/, `${ask.id} carries an 8-hex ref`);
    assert.equal(ask.shortRef, ownerAskShortRef(ask.id), ask.id);
  }
  assert.equal(asks.find((ask) => ask.kind === 'access').shortRef, '0a1b2c3d', 'the readable access id keeps its own hex');
  assert.equal(asks.find((ask) => ask.kind === 'choice').shortRef, ownerAskShortRef('choice:s2'), 'a bare session id is hashed');
});

test('an ask whose unseen alarm fired carries unseenSince', () => {
  let clock = 1000;
  const ledger = createOwnerAskLedger({
    dataDir: '', // no file: the injected sugar is not needed, nothing is written
    appendLine: () => {},
    readLines: () => [],
    now: () => clock,
    selfInstanceId: () => 'inst-A',
    log: () => {},
  });
  const ask = { id: 'access:p1', kind: 'access', machine: 'inst-A', createdAt: 1000, actions: ['open'], ref: {} };
  const { outbox, timers, control } = makeOutbox({ ledger, sources: { access: () => [ask] } });
  outbox.markDirty('wait');
  timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  assert.equal(control.sent[0].asks[0].unseenSince, undefined, 'nothing alarms before the window');

  clock = 1000 + OWNER_ASK_UNSEEN_ALARM_MS;
  assert.equal(ledger.sweepUnseen({ hubsConnected: 1 }).length, 1, 'the sweep crosses the alarm once');
  assert.equal(ledger.sweepUnseen({}).length, 0, 'and never twice');
  outbox.markDirty('wait');
  timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  assert.equal(control.sent[1].asks[0].unseenSince, clock, 'the frame names the moment the owner was not looking');
});

test('the frame carries push:{subscriptions:N} when the count reader is wired, and never a fabricated 0', () => {
  const approval = () => [{ id: 'approval:a1', kind: 'approval', machine: 'inst-A', createdAt: 5, actions: ['open'], ref: {} }];

  // Wired: the frame names this machine's own phone-push count.
  const wired = makeOutbox({ sources: { approval }, pushSubscriptions: () => 3 });
  wired.outbox.markDirty('wait');
  wired.timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  assert.deepEqual(wired.control.sent[0].push, { subscriptions: 3 }, 'the honest count rides the frame');

  // A negative or fractional count is clamped, never trusted as-is.
  const clamped = makeOutbox({ sources: { approval }, pushSubscriptions: () => -2.7 });
  clamped.outbox.markDirty('wait');
  clamped.timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  assert.deepEqual(clamped.control.sent[0].push, { subscriptions: 0 }, 'clamped to a whole, non-negative count');

  // The count is NOT part of the content key: a count change alone never bumps `seq` (the 30 s keepalive
  // re-sends the same seq with the fresh count, so a hub still converges without a spurious replace).
  const firstSeq = wired.control.sent[0].seq;
  wired.outbox.markDirty('wait');
  wired.timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  assert.equal(wired.control.sent.length, 1, 'an unchanged set re-sends nothing');
  assert.equal(wired.outbox.snapshot().seq, firstSeq, 'and the seq is unmoved');

  // No reader wired: the frame carries NO field (never a fabricated 0 — an older build must not claim silence).
  const none = makeOutbox({ sources: { approval } });
  none.outbox.markDirty('wait');
  none.timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  assert.equal(none.control.sent[0].push, undefined);
  assert.equal('push' in none.control.sent[0], false, 'the key is absent, not undefined');

  // An unreadable count (a throw) omits the field and REPORTs once — it never fails the frame.
  const logs = [];
  const throwing = makeOutbox({
    sources: { approval },
    pushSubscriptions: () => { throw new Error('push store down'); },
    log: (message) => logs.push(String(message)),
  });
  throwing.outbox.markDirty('wait');
  throwing.timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  assert.equal(throwing.control.sent[0].push, undefined, 'no field on a throwing reader');
  assert.equal(throwing.control.sent[0].asks.length, 1, 'the frame still went out');
  assert.equal(logs.length, 1, 'REPORTed exactly once');
  assert.match(logs[0], /push subscription count failed: push store down/);

  // A non-numeric answer is not a count either.
  const nonNumber = makeOutbox({ sources: { approval }, pushSubscriptions: () => 'many' });
  nonNumber.outbox.markDirty('wait');
  nonNumber.timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  assert.equal(nonNumber.control.sent[0].push, undefined, 'a non-number omits the field');
});

test('controlSocketCount counts only authenticated peer-control sockets', () => {
  const { outbox, control, viewer, browser } = makeOutbox({ sources: {} });
  assert.equal(outbox.controlSocketCount(), 1, 'one hub link');
  assert.equal(control.peerLink, 'control');
  assert.equal(viewer.sent.length + browser.sent.length, 0);

  const closed = fakeSocket('control', 0);
  const unauthenticated = { peerLink: 'control', readyState: 1, auth: null, sent: [] };
  const second = makeOutbox({ controlSockets: () => [closed, unauthenticated, control, viewer], sources: {} });
  assert.equal(second.outbox.controlSocketCount(), 1, 'a closed or unauthenticated socket is not a hub link');
  const none = makeOutbox({ controlSockets: () => [], sources: {} });
  assert.equal(none.outbox.controlSocketCount(), 0);
});

test('one terminal event per kind — the frame raises, the decision closes, the JSONL parses', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-ask-ledger-'));
  try {
    let clock = 5000;
    const ledger = createOwnerAskLedger({ dataDir: dir, now: () => clock, selfInstanceId: () => 'inst-A', log: () => {} });
    await ledger.ready;
    for (const kind of ownerAsks.OWNER_ASK_KINDS) {
      const id = `${kind}:${kind}-1`;
      const { outbox, timers, control } = makeOutbox({
        ledger,
        sources: { [kind]: () => [{ id, kind, machine: 'inst-A', title: `${kind} ask`, createdAt: 1, actions: ['open'], ref: {} }] },
      });
      outbox.markDirty(kind);
      timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
      assert.equal(control.sent[0].asks[0].shortRef, ownerAskShortRef(id), `${kind}: the frame carries the ref`);
      assert.equal(ledger.get(id).state, 'pending', `${kind}: a framed ask is pending`);

      clock += 1000;
      assert.equal(ledger.decided(id, { decision: 'allow', by: 'inbox', hub: 'hub-x', at: clock }), true, `${kind}: the decision records`);
      assert.equal(ledger.decided(id, { decision: 'deny', by: 'inbox', hub: 'hub-y', at: clock + 1 }), false, `${kind}: a second decision is a no-op`);

      // The ask leaves the set later (expired / session gone / pruned): a TERMINAL entry is untouched.
      const later = makeOutbox({ ledger, sources: { [kind]: () => [] } });
      later.outbox.markDirty(kind);
      later.timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
      assert.equal(ledger.get(id).state, 'decided', `${kind}: one ask, one terminal event`);
      assert.equal(ledger.get(id).outcome.decision, 'allow', `${kind}: the FIRST decision is the recorded one`);
    }
    await ledger.flush();

    const rows = fs.readFileSync(path.join(dir, LEDGER_FILE), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.ok(rows.length > 0, 'the ledger wrote rows');
    for (const kind of ownerAsks.OWNER_ASK_KINDS) {
      const id = `${kind}:${kind}-1`;
      const raised = rows.filter((row) => row.id === id && row.ev === 'raised');
      const terminal = rows.filter((row) => row.id === id && (row.ev === 'decided' || row.ev === 'ended'));
      assert.equal(raised.length, 1, `${kind}: raised exactly once`);
      assert.equal(terminal.length, 1, `${kind}: exactly one terminal row`);
      assert.equal(terminal[0].ev, 'decided', kind);
      assert.equal(terminal[0].ref, ownerAskShortRef(id), `${kind}: the row carries the ref`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a restart rebuilds decided/ended entries from BOTH JSONL generations', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-ask-ledger-reload-'));
  try {
    const first = createOwnerAskLedger({ dataDir: dir, now: () => 1000, selfInstanceId: () => 'inst-A', log: () => {} });
    await first.ready;
    first.observe([
      { id: 'approval:req-1', kind: 'approval', machine: 'inst-A', title: 'Bash', createdAt: 1 },
      { id: 'question:oq_9c8b7a6900000002', kind: 'question', machine: 'inst-A', title: 'Deploy?', createdAt: 2 },
    ]);
    assert.equal(first.decided('approval:req-1', { decision: 'allow', by: 'inbox', hub: 'hub-x', at: 10 }), true);
    // The question left the set without a decision -> `ended`.
    first.observe([{ id: 'approval:req-1', kind: 'approval', machine: 'inst-A', createdAt: 1 }]);
    assert.equal(first.get('question:oq_9c8b7a6900000002').state, 'ended');
    await first.flush();

    // Rotate the whole file into the `.1` generation, then boot a ledger over both files: the tail of
    // BOTH is read (lib/owner-ask-ledger.js `_defaultReadLines`), so the states survive.
    fs.renameSync(path.join(dir, LEDGER_FILE), path.join(dir, `${LEDGER_FILE}.1`));
    const second = createOwnerAskLedger({ dataDir: dir, now: () => 9000, selfInstanceId: () => 'inst-A', log: () => {} });
    await second.ready;
    assert.equal(second.size(), 2, 'both entries came back');
    const decided = second.get('approval:req-1');
    assert.equal(decided.state, 'decided', 'the decision survives a restart');
    assert.equal(decided.outcome.decision, 'allow');
    assert.equal(decided.outcome.by, 'inbox');
    assert.equal(decided.outcome.hub, 'hub-x');
    assert.equal(decided.outcome.at, 10);
    const ended = second.get('9c8b7a69');
    assert.equal(ended.state, 'ended', 'an ended ask survives too — and by its REF');
    assert.equal(ended.shortRef, '9c8b7a69');
    assert.equal(ended.title, 'Deploy?', 'the display fields came back');
    // A decided entry reloaded is FINAL: the next collect cannot add a second terminal event.
    second.observe([]);
    await second.flush();
    assert.equal(second.get('approval:req-1').state, 'decided');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('meta: 1,000 asks on a fake clock give exactly one terminal event each, and the map stays within the cap', async () => {
  const rows = [];
  let clock = 1;
  const ledger = createOwnerAskLedger({
    dataDir: '',
    appendLine: (line) => { rows.push(line); },
    readLines: () => [],
    now: () => clock,
    selfInstanceId: () => 'inst-A',
    log: () => {},
  });
  await ledger.ready;

  const asks = Array.from({ length: 1000 }, (_, index) => ({
    id: `approval:a${String(index).padStart(4, '0')}`,
    kind: 'approval',
    machine: 'inst-A',
    title: `ask ${index}`,
    createdAt: 1,
    actions: ['open'],
    ref: {},
  }));
  ledger.observe(asks);
  assert.equal(ledger.size(), 1000, 'every ask was raised');
  for (const ask of asks) {
    clock += 1;
    assert.equal(ledger.decided(ask.id, { decision: 'allow', by: 'inbox', hub: 'hub-x', at: clock }), true, ask.id);
  }
  await ledger.flush();
  assert.ok(ledger.size() <= LEDGER_MAX_ENTRIES, 'the map is bounded by the cap');

  const parsed = rows.map((line) => JSON.parse(line));
  assert.equal(parsed.length, 2000, '1,000 raised + 1,000 decided rows');
  for (const ask of asks) {
    const terminal = parsed.filter((row) => row.id === ask.id && (row.ev === 'decided' || row.ev === 'ended'));
    assert.equal(terminal.length, 1, `${ask.id}: exactly one terminal event`);
  }

  // Past the cap the OLDEST terminal entries go first, and a PENDING ask is never the first victim.
  const overflow = Array.from({ length: 3000 }, (_, index) => ({
    id: `question:oq_${String(index).padStart(4, '0')}`,
    kind: 'question',
    machine: 'inst-A',
    createdAt: 1,
    actions: ['open'],
    ref: {},
  }));
  clock += 1;
  ledger.observe(overflow);
  assert.equal(ledger.size(), LEDGER_MAX_ENTRIES, 'the eviction lands exactly on the cap');
  assert.ok(ledger.get('approval:a0000') === null, 'the oldest decided entry was evicted first');
  assert.equal(ledger.get('question:oq_2999').state, 'pending', 'the newest pending ask is still there');
});
// ---------------------------------------------------------------------------------------------
// ONE card per
// session per machine — an open exec row absorbs the open read row of the SAME machine × caller session —
// and the recall of the last Allow rides the card as ref.lastAllowedAt / lastAllowedTtlSec /
// lastAllowedAlways.
// ---------------------------------------------------------------------------------------------

test('an open exec row absorbs the open read row of the same machine × session into ONE card', () => {
  const rows = ownerAsks.accessAsks({
    machine: 'inst-A', machineName: 'box-a',
    sessionLabelFor: () => ({ id: 'cs-9', title: 'Fix login test', found: true }),
    listPending: () => [
      { id: 'p-other-session', machineId: 'inst-B', callerSessionId: 'cs-1', tier: 'read', op: 'mcp.list', summary: 'a', at: 1 },
      { id: 'p-read', machineId: 'inst-B', callerSessionId: 'cs-9', tier: 'read', op: 'mcp.list', summary: 'read /etc/hosts', at: 2 },
      { id: 'p-exec', machineId: 'inst-B', callerSessionId: 'cs-9', tier: 'exec', op: 'exec', summary: 'git status', at: 3 },
      { id: 'p-other-machine', machineId: 'inst-C', callerSessionId: 'cs-9', tier: 'read', op: 'mcp.list', summary: 'c', at: 4 },
    ],
  });
  // The merged pair yields ONE card (the exec row's), and both non-pairs stay their own card.
  assert.deepEqual(rows.map((row) => row.id), ['access:p-other-session', 'access:p-exec', 'access:p-other-machine'],
    'the read row of the merged pair is emitted by nobody; the merge is per machine AND per session');
  const merged = rows[1];
  assert.equal(merged.title, 'Fix login test wants to run commands and read files on box-a');
  assert.equal(merged.ref.tier, 'exec', 'the surviving card is the exec one');
  assert.deepEqual(merged.ref.mergedTiers, ['exec', 'read']);
  assert.equal(merged.ref.readPendingId, 'p-read', 'the card names the read row it stands for');
  assert.equal(merged.detail, 'git status', 'the op text is still on the card (the client moves it to line 2)');
  assert.equal(rows[0].ref.mergedTiers, undefined, 'a lone read row keeps the ref shape it always had');
  assert.equal(rows[2].ref.readPendingId, undefined);
});

test('rows with no caller session are never merged — no session, no partner', () => {
  const rows = ownerAsks.accessAsks({
    machine: 'inst-A', machineName: 'box-a',
    listPending: () => [
      { id: 'p-read', machineId: 'inst-B', tier: 'read', op: 'mcp.list', at: 1 },
      { id: 'p-exec', machineId: 'inst-B', tier: 'exec', op: 'exec', at: 2 },
    ],
  });
  assert.deepEqual(rows.map((row) => row.id), ['access:p-read', 'access:p-exec'],
    'two unrelated session-less asks are never one card');
  assert.equal(rows[1].ref.mergedTiers, undefined);
});

test('a read/exec card carries the recall of its own tier; a browser card never does', () => {
  const asked = [];
  const rows = ownerAsks.accessAsks({
    machine: 'inst-A', machineName: 'box-a',
    lastAllowedFor: (machineId, callerSessionId, tier) => {
      asked.push([machineId, callerSessionId, tier]);
      if (tier === 'read') return { at: 1_700_000_000_000, ttlSec: 3600, always: false };
      if (tier === 'exec') return { at: 1_700_000_050_000, ttlSec: null, always: true };
      return null;
    },
    listPending: () => [
      { id: 'p-read', machineId: 'inst-B', callerSessionId: 'cs-9', tier: 'read', op: 'mcp.list', at: 1 },
      { id: 'p-exec', machineId: 'inst-B', callerSessionId: 'cs-1', tier: 'exec', op: 'exec', at: 2 },
      { id: 'p-browser', machineId: 'inst-B', callerSessionId: 'cs-2', kind: 'browser', tier: 'browser', op: 'click', at: 3 },
    ],
  });
  assert.equal(rows.length, 3);
  assert.deepEqual(
    [rows[0].ref.lastAllowedAt, rows[0].ref.lastAllowedTtlSec, rows[0].ref.lastAllowedAlways],
    [1_700_000_000_000, 3600, false],
  );
  assert.deepEqual(
    [rows[1].ref.lastAllowedAt, rows[1].ref.lastAllowedTtlSec, rows[1].ref.lastAllowedAlways],
    [1_700_000_050_000, null, true],
    'a durable recall carries `always` and no TTL',
  );
  assert.equal(rows[2].ref.lastAllowedAt, undefined, 'a browser card has no recall');
  assert.deepEqual(asked, [['inst-B', 'cs-9', 'read'], ['inst-B', 'cs-1', 'exec']],
    'the reader is asked once per read/exec row, never for a browser row');

  // Nothing to recall, an absent reader, or a THROWING reader: the card keeps the ref it always had.
  const plain = (overrides) => ownerAsks.accessAsks({
    machine: 'inst-A', machineName: 'box-a',
    listPending: () => [{ id: 'p1', machineId: 'inst-B', callerSessionId: 'cs-9', tier: 'read', op: 'mcp.list', at: 1 }],
    ...overrides,
  })[0];
  for (const row of [
    plain({ lastAllowedFor: () => null }),
    plain({}),
    plain({ lastAllowedFor: () => { throw new Error('made-up recall failure'); } }),
  ]) {
    assert.equal('lastAllowedAt' in row.ref, false);
    assert.equal('lastAllowedTtlSec' in row.ref, false);
    assert.equal('lastAllowedAlways' in row.ref, false);
  }
});

// ---------------------------------------------------------------------------------------------
// The CARD fan-out ORDER.
// Presence may only REORDER: the hub whose machine hosts the owner's active surface is served FIRST,
// every other hub still gets the frame, and stale / absent / disabled / unknown presence leaves
// today's order EXACTLY as it is. No wall clock — the fake timers above drive every frame.
// ---------------------------------------------------------------------------------------------

/** A presence view as lib/owner-presence.js#view() shapes one (only the fields the router reads). */
function presenceViewFor({ instanceId, kind = 'web', state = 'active', confidence = 'local', inputAgeMs = 1000, at = 5000 } = {}) {
  return {
    at,
    self: { instanceId: 'box-c3', displayName: null },
    active: instanceId
      ? {
        machine: { instanceId, displayName: instanceId },
        surface: { surfaceId: 'surface-1', kind, door: 'loopback' },
        state,
        inputAgeMs,
        confidence,
      }
      : null,
    surfaces: [],
  };
}

/** One control socket whose frames are captured, plus the label the shared ORDER list records. */
function orderedHub(label, instanceId) {
  return { peerLink: 'control', readyState: 1, auth: controlAuth({ peerInstanceId: instanceId }), sent: [], label };
}

/** An outbox over `hubs` with the REAL routing seam (`routeTargets`) + a `presenceView`, recording the
 *  ORDER frames reach the sockets. This is the pair the boot wiring (lib/api/owner-asks.js) joins. */
function orderedOutbox(hubs, presenceView) {
  const timers = makeTimers();
  const order = [];
  const outbox = ownerAsks.createOwnerAskOutbox({
    selfInstanceId: () => 'box-c3',
    selfName: () => 'Box C',
    sources: { approval: () => [{ id: 'approval:a1', kind: 'approval', machine: 'box-c3', createdAt: 5, actions: ['open'], ref: {} }] },
    controlSockets: () => hubs,
    send: (ws, json) => { order.push(ws.label); ws.sent.push(JSON.parse(json)); },
    now: timers.now,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    randomUUID: () => 'boot-1',
    log: () => {},
    routeTargets: ownerRouteTargets,
    ...(presenceView === undefined ? {} : { presenceView }),
  });
  return { outbox, timers, order };
}

/** The frame ORDER of the outbox's next debounced flush, for two hubs [hub-a1, hub-b2]. */
function nextFrameOrder(presenceView) {
  const hubA = orderedHub('hub-a1', 'hub-a1');
  const hubB = orderedHub('hub-b2', 'hub-b2');
  const { outbox, timers, order } = orderedOutbox([hubA, hubB], presenceView);
  try {
    outbox.markDirty();
    timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
    return { order: [...order], hubA, hubB };
  } finally {
    outbox.stop();
  }
}

test('with the owner active on the SECOND hub the frame is ordered to it first — both hubs still receive it', () => {
  const { order, hubA, hubB } = nextFrameOrder(() => presenceViewFor({ instanceId: 'hub-b2' }));
  assert.deepEqual(order, ['hub-b2', 'hub-a1'], 'the hub the owner is on is served first');
  assert.equal(hubA.sent.length, 1, 'hub A still received the frame');
  assert.equal(hubB.sent.length, 1, 'hub B received the frame');
  assert.equal(hubA.sent[0].seq, hubB.sent[0].seq, 'both hubs got the SAME frame (same seq) — nothing was split');
  assert.equal(hubA.sent[0].asks.length, 1, 'and the ask rides it unchanged');
});

test('presence active on the hub already first leaves today\'s order unchanged', () => {
  const { order } = nextFrameOrder(() => presenceViewFor({ instanceId: 'hub-a1' }));
  assert.deepEqual(order, ['hub-a1', 'hub-b2']);
});

test('an unknown-instanceId socket keeps its relative place (never promoted, never dropped)', () => {
  const hubA = orderedHub('hub-a1', 'hub-a1');
  const hubX = orderedHub('hub-x', ''); // no authenticated peer instance id
  const hubB = orderedHub('hub-b2', 'hub-b2');
  const { outbox, timers, order } = orderedOutbox([hubA, hubX, hubB], () => presenceViewFor({ instanceId: 'hub-b2' }));
  try {
    outbox.markDirty();
    timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  } finally {
    outbox.stop();
  }
  assert.deepEqual(order, ['hub-b2', 'hub-a1', 'hub-x'], 'hub-b2 first; the unknown-id socket keeps its place after hub-a1');
  for (const hub of [hubA, hubX, hubB]) assert.equal(hub.sent.length, 1, 'every hub received the frame');
});

test('for every presence failure shape, every hub still receives the frame in today\'s order', () => {
  const cases = {
    'no view (seam returns null)': () => null,
    'no view (literal null)': null,
    'disabled (CTM_OWNER_PRESENCE off)': () => ({ disabled: true }),
    'stale confidence': () => presenceViewFor({ instanceId: 'hub-b2', confidence: 'stale' }),
    'unknown surface kind': () => presenceViewFor({ instanceId: 'hub-b2', kind: 'watch' }),
    'a throwing seam': () => { throw new Error('presence runtime down'); },
  };
  for (const [name, presenceView] of Object.entries(cases)) {
    const { order, hubA, hubB } = nextFrameOrder(presenceView);
    assert.deepEqual(order, ['hub-a1', 'hub-b2'], `${name}: today's order, exactly`);
    assert.equal(hubA.sent.length, 1, `${name}: hub A still received the frame`);
    assert.equal(hubB.sent.length, 1, `${name}: hub B still received the frame`);
  }
});

test('with NO routeTargets seam wired the fan-out keeps today\'s order exactly (DI fallback)', () => {
  // The owner IS active on hub-b2 and a presence view is present — but no router was injected, so
  // nothing may reorder. This is the lib/owner-asks.js DI contract: the module never loads the router,
  // and an unwired fan-out is byte-identical to the pre-change order.
  const timers = makeTimers();
  const order = [];
  const hubs = [orderedHub('hub-a1', 'hub-a1'), orderedHub('hub-b2', 'hub-b2')];
  const outbox = ownerAsks.createOwnerAskOutbox({
    selfInstanceId: () => 'box-c3',
    selfName: () => 'Box C',
    sources: { approval: () => [{ id: 'approval:a1', kind: 'approval', machine: 'box-c3', createdAt: 5, actions: ['open'], ref: {} }] },
    controlSockets: () => hubs,
    send: (ws, json) => { order.push(ws.label); ws.sent.push(JSON.parse(json)); },
    now: timers.now,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    randomUUID: () => 'boot-1',
    log: () => {},
    presenceView: () => presenceViewFor({ instanceId: 'hub-b2' }),
    // no `routeTargets`
  });
  try {
    outbox.markDirty();
    timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  } finally {
    outbox.stop();
  }
  assert.deepEqual(order, ['hub-a1', 'hub-b2'], 'no router wired: today\'s order, exactly');
  for (const hub of hubs) assert.equal(hub.sent.length, 1, 'every hub still received the frame');
});

// ---------------------------------------------------------------------------------------------
// An ask id the ledger never learned.
//
// An open EXEC card ABSORBS the open READ row of the same machine × caller session, so the
// read row's ask id is emitted by nobody: the ledger never raises it, and a refusal naming its ref — the
// agent's ONLY cue, quoted from `_gateRefusal`/`_relayRefusal` — answered `ask_not_found` while the card
// was on screen. The card carries the absorbed row's id (`ref.readPendingId`), and `_collect()` hands
// that to the ledger as an ALIAS, so the ref resolves to the merged card and reports ITS state.
//
// Driven through the REAL `_collect()` (a synchronous `snapshot()` round): no timer, no wall clock.
// ---------------------------------------------------------------------------------------------

/** The `access` source the boot wiring passes: the card list `accessAsks` builds from the pending rows. */
function accessSource(pending, overrides = {}) {
  return () => ownerAsks.accessAsks({
    machine: 'inst-A',
    machineName: 'box-a',
    listPending: () => pending(),
    ...overrides,
  });
}

function mergeRow(id, tier, machineId, sessionId, at) {
  return { id, machineId, callerSessionId: sessionId, tier, op: tier === 'read' ? 'mcp.list' : 'exec', summary: tier, at };
}

test('the ref of a read row an exec card ABSORBED resolves to the merged card (read first)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-ask-alias-'));
  try {
    const ledger = createOwnerAskLedger({ dataDir: dir, now: () => 5000, selfInstanceId: () => 'inst-A', log: () => {} });
    await ledger.ready;
    const readRow = mergeRow('p-read', 'read', 'inst-B', 'cs-9', 1);
    const execRow = mergeRow('p-exec', 'exec', 'inst-B', 'cs-9', 2);
    const readRef = ownerAskShortRef('access:p-read');
    let pending = [readRow];
    const { outbox, control } = makeOutbox({ ledger, sources: { access: accessSource(() => pending) } });
    try {
      // The read ask alone IS its own card, so its ref is raised the ordinary way.
      outbox.snapshot();
      assert.equal(ledger.get('access:p-read').state, 'pending', 'the lone read card is a raised ask');

      // The exec ask arrives and ABSORBS the read half: the read row is emitted by nobody.
      pending = [readRow, execRow];
      outbox.snapshot();
      assert.equal(control.sent.length, 0, 'snapshot() does not fan out; only the ledger round matters');
      const frame = outbox.snapshot();
      assert.equal(frame.asks.length, 1, 'one card for the pair');
      assert.equal(frame.asks[0].id, 'access:p-exec');
      assert.equal(frame.asks[0].ref.readPendingId, 'p-read', 'the card names the half it absorbed');

      const byId = ledger.get('access:p-read');
      assert.ok(byId, 'the absorbed read id still resolves');
      assert.equal(byId.id, 'access:p-exec', 'to the merged card, not to a stale row of its own');
      assert.equal(byId.state, 'pending', 'reporting the CARD\'s state');
      const byRef = ledger.get(readRef);
      assert.ok(byRef, 'and it resolves by the 8-hex ref the refusal quotes');
      assert.equal(byRef.id, 'access:p-exec');

      // The card leaving the set ends ONE ask: the alias is never a second, dangling terminal row.
      assert.equal(ledger.size(), 1, 'the read half owns no entry of its own');
      pending = [];
      outbox.snapshot();
      assert.equal(ledger.get(readRef).state, 'ended', 'the merged ask ends, and the ref reports that');
    } finally {
      outbox.stop();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the same holds in the REVERSE order (exec first, the read twin later) and for a RELAY pair key', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-ask-alias-rev-'));
  try {
    const ledger = createOwnerAskLedger({ dataDir: dir, now: () => 6000, selfInstanceId: () => 'inst-A', log: () => {} });
    await ledger.ready;
    // A relay ask is keyed by the PAIR (`lib/hub-bridge-access.js` relayKey), so its rows carry
    // `<actorId>-><targetId>` — the merge and the alias both work on the pair, not on a machine id.
    const pair = 'ctm-box-a->ctm-box-b';
    const readRow = mergeRow('r-read', 'read', pair, 'cs-1', 1);
    const execRow = mergeRow('r-exec', 'exec', pair, 'cs-1', 2);
    let pending = [execRow];
    const { outbox } = makeOutbox({ ledger, sources: { access: accessSource(() => pending) } });
    try {
      // The exec ask alone: the read twin does not exist yet, so nothing is absorbed.
      outbox.snapshot();
      assert.equal(ledger.get('access:r-exec').state, 'pending');
      assert.equal(ledger.get('access:r-read'), null, 'an id that was never raised resolves to nothing');

      // The read twin appears and is absorbed by the exec card that already exists.
      pending = [readRow, execRow];
      const frame = outbox.snapshot();
      assert.equal(frame.asks.length, 1, 'the relay pair merges too');
      assert.equal(frame.asks[0].ref.readPendingId, 'r-read');
      assert.equal(ledger.get('access:r-read').id, 'access:r-exec', 'the late read ref resolves to the card');
      assert.equal(ledger.get(ownerAskShortRef('access:r-read')).id, 'access:r-exec', 'by ref as well as by id');
      assert.equal(ledger.get('access:r-exec').state, 'pending', 'the card is still the one ask');
    } finally {
      outbox.stop();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
