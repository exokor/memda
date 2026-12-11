'use strict';

// The hub relay's RELAYED-SUBMIT EXIT CONTRACT for the acceptance rows a-g.
//
// Every exit of lib/remote-machine-link.js's `forward` / `interceptRelay` for a `submit-prompt`
// must answer the ORIGINATING hub socket with exactly one typed `submit-prompt-status`, and log
// exactly one `[relay-submit]` line. Before the change, seven exits lost the frame silently.
//
// Hermetic by construction, the same harness shape as tests/remote-machine-link-submit-route.test.js
// an injected WebSocket, an injected timer harness (NO real sleep) and an injected mirror lookup, so
// this file never loads db.js / server.js and never opens a socket. The clock is injected, so the
// rate limit is deterministic and there is NO wall-clock assert anywhere here.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const link = require('../lib/remote-machine-link');
const relaySubmit = require('../lib/relay-submit-outcome');

const BOX = 'box-instance-wp1-submit-settle';
const BOX_DOWN = 'box-instance-wp1-no-row';
const BOX_URL = 'http://127.0.0.1:9';
const HUB_PEER = { Authorization: 'Bearer peer-token', 'X-CTM-Sync-Peer': 'ctm-hub' };

// ---------------------------------------------------------------------------------------------
// Harness (the minimal subset of tests/remote-machine-link.test.js this file needs)
// ---------------------------------------------------------------------------------------------

class FakeBoxSocket extends EventEmitter {
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.sent = [];
    this.closed = false;
    FakeBoxSocket.instances.push(this);
  }
  send(raw) { this.sent.push(JSON.parse(raw)); }
  ping() {}
  close() { this.closed = true; this.emit('close'); }
  terminate() {}
  hello(terminalProtocol = 7, assetEpoch = 'epoch-1') {
    this.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol, appVersion: { assetEpoch } })));
  }
  frame(frame) { this.emit('message', Buffer.from(JSON.stringify(frame))); }
  sentOfType(type) { return this.sent.filter((f) => f.type === type); }
}
FakeBoxSocket.instances = [];
FakeBoxSocket.reset = () => { FakeBoxSocket.instances = []; };
FakeBoxSocket.last = () => FakeBoxSocket.instances[FakeBoxSocket.instances.length - 1];

/** No real timer is ever armed: every delay is an id the test never fires. */
function timerHarness() {
  let seq = 0;
  return {
    setTimeoutFn: () => { seq += 1; return seq; },
    clearTimeoutFn: () => {},
    setIntervalFn: () => { seq += 1; return seq; },
    clearIntervalFn: () => {},
  };
}

/** `h.lines` collects EVERY log line; `relayLines`/`warnLines` split them by prefix/method. */
function makeDeps(overrides = {}) {
  const mirrors = new Map();
  const lines = [];
  const warns = [];
  return {
    mirrors,
    lines,
    warns,
    deps: {
      env: { CTM_INSTANCE_TAG: 'ctm-hub' },
      random: () => 0.5,
      WebSocket: FakeBoxSocket,
      authHeaders: () => HUB_PEER,
      machineRow: (id) => (id === BOX ? { instanceId: BOX, displayName: 'Box Alpha', url: BOX_URL, enabled: true, health: 'reachable' } : null),
      mirrorFor: (id) => mirrors.get(id) || null,
      log: { log: (m) => lines.push(m), warn: (m) => warns.push(m) },
      ...timerHarness(),
      ...overrides,
    },
  };
}

function fakeCtx(id = 'tab-1') {
  const frames = [];
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.clientId = `client-${id}`;
  ws.socketGeneration = 1;
  ws.send = (payload) => { frames.push(JSON.parse(payload)); };
  const ctx = { ws, send: (payload) => frames.push(JSON.parse(payload)) };
  return { id, frames, ctx, ws };
}

/** A controllable clock, injected as `d.now` (the module's ONE clock — no second clock is added). */
function clockHarness(start = 1000000) {
  const state = { t: start };
  return { now: () => state.t, at: () => state.t, advance: (ms) => { state.t += ms; } };
}

const SUB = (id, clientMessageId, extra = {}) => ({ type: 'submit-prompt', id, clientMessageId, source: 'web', data: { text: 'relay me' }, ...extra });

/** The `submit-prompt-status` frames one hub ctx received, in order. */
const statusesOf = (ctx) => ctx.frames.filter((f) => f.type === 'submit-prompt-status');
const relayLines = (h) => h.lines.filter((l) => String(l).startsWith('[relay-submit] '));

/** Open `ctx`'s viewer link for `sessionId` and make it READY (hello). */
function readyLink(h, ctx, sessionId = 's1') {
  h.mirrors.set(sessionId, { machineInstanceId: BOX, machineName: 'Box Alpha' });
  assert.equal(link.interceptRelay(ctx, { type: 'view', ids: [sessionId] }, h.deps), true, 'the view relayed');
  const l = link.linkFor(BOX, ctx);
  FakeBoxSocket.last().hello();
  assert.equal(l.ready, true);
  return { l, socket: FakeBoxSocket.last() };
}

// ---------------------------------------------------------------------------------------------
// The eight scenarios. Each opens its own fresh state (callers run `link._resetForTests`), drives
// ONE exit, and returns the reasons it produced on the origin ctx — enumerates them.
// ---------------------------------------------------------------------------------------------

const SCENARIOS = {
  /** row a — the link is already closed. */
  relay_link_closed(h) {
    const a = fakeCtx('a');
    const closed = { machineInstanceId: BOX, closed: true, ready: false, generation: 4, pending: new Map(), pendingSends: [], pendingSeq: 0 };
    const ret = link.forward(closed, SUB('s1', 'cm-a'), a.ctx, h.deps);
    return { a, ret, reasons: statusesOf(a).map((f) => f.reason) };
  },

  /** row c — `pendingSends` is full while the link dials. */
  relay_queue_full(h) {
    h.mirrors.set('s1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
    const a = fakeCtx('a');
    link.interceptRelay(a.ctx, SUB('s1', 'cm-0'), h.deps); // dials; queued
    const l = link.linkFor(BOX, a.ctx);
    for (let i = 1; i <= 64; i += 1) link.forward(l, SUB('s1', `cm-${i}`), a.ctx, h.deps); // the 65th hits the cap
    return { a, l, socket: FakeBoxSocket.last(), reasons: statusesOf(a).map((f) => f.reason) };
  },

  /** row d — `_sendUpstream` did not reach the box. */
  relay_send_failed(h) {
    const a = fakeCtx('a');
    const { l, socket } = readyLink(h, a.ctx);
    socket.send = () => { throw new Error('boom'); };
    const ret = link.forward(l, SUB('s1', 'cm-d'), a.ctx, h.deps);
    return { a, l, ret, reasons: statusesOf(a).map((f) => f.reason) };
  },

  /** row f — no viewer link resolves (the machine has no row). */
  relay_no_link(h) {
    h.mirrors.set('s-down', { machineInstanceId: BOX_DOWN, machineName: 'Down Box' });
    const c = fakeCtx('c');
    const handled = link.interceptRelay(c.ctx, SUB('s-down', 'cm-f'), h.deps);
    return { c, handled, reasons: statusesOf(c).map((f) => f.reason) };
  },

  /** row b — queued while dialing, then the link closes before hello. */
  relay_link_closed_unsent(h) {
    h.mirrors.set('s1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
    const a = fakeCtx('a');
    link.interceptRelay(a.ctx, SUB('s1', 'cm-b'), h.deps);
    const l = link.linkFor(BOX, a.ctx);
    link.closeLink(l, h.deps);
    return { a, l, reasons: statusesOf(a).map((f) => f.reason) };
  },

  /** row e — forwarded, no terminal status, then the link closes. */
  relay_link_closed_inflight(h) {
    const a = fakeCtx('a');
    const b = fakeCtx('b');
    const { l, socket } = readyLink(h, a.ctx);
    link.forward(l, SUB('s1', 'cm-e'), a.ctx, h.deps);
    h.mirrors.set('s1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
    link.interceptRelay(b.ctx, { type: 'view', ids: ['s1'] }, h.deps); // a CO-VIEWER on its own link
    FakeBoxSocket.last().hello();
    const lb = link.linkFor(BOX, b.ctx);
    link.closeLink(l, h.deps);
    return { a, b, l, lb, socket, reasons: statusesOf(a).map((f) => f.reason) };
  },

  /** A pending submit route ages past PENDING_TTL_MS. */
  relay_route_expired(h) {
    const clock = clockHarness();
    h.deps.now = clock.now;
    h.mirrors.set('s1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
    const a = fakeCtx('a');
    link.interceptRelay(a.ctx, SUB('s1', 'cm-old'), h.deps);
    const l = link.linkFor(BOX, a.ctx);
    clock.advance(61000); // > PENDING_TTL_MS (60000)
    link.forward(l, SUB('s1', 'cm-new'), a.ctx, h.deps); // the NEXT remember prunes the stale route
    return { a, l, reasons: statusesOf(a).map((f) => f.reason) };
  },

  /** row g — the box refuses the relayed frame. */
  relay_refused(h) {
    const a = fakeCtx('a');
    const { l, socket } = readyLink(h, a.ctx);
    link.forward(l, SUB('s1', 'cm-g'), a.ctx, h.deps);
    socket.frame({ type: 'auth-error', messageType: 'submit-prompt', code: 'X' });
    return { a, l, socket, reasons: statusesOf(a).map((f) => f.reason) };
  },
};

function runScenario(name, deps) {
  FakeBoxSocket.reset();
  link._resetForTests();
  return SCENARIOS[name](deps);
}

// ---------------------------------------------------------------------------------------------

test('a closed link answers relay_link_closed SYNCHRONOUSLY to the origin ctx, retryable, signal=relay', () => {
  const h = makeDeps();
  const { a, ret } = runScenario('relay_link_closed', h);
  assert.equal(ret, false, 'forward() reports the frame was not carried');
  const statuses = statusesOf(a);
  assert.equal(statuses.length, 1, 'exactly one status — no frame is dropped silently');
  assert.deepEqual(statuses[0], {
    type: 'submit-prompt-status',
    id: 's1',
    clientMessageId: 'cm-a',
    status: 'needs_attention',
    signal: 'relay',
    reason: 'relay_link_closed',
    code: '',
    retryable: true,
    recoveryAction: 'retry',
    source: 'web',
    message: relaySubmit.RELAY_SUBMIT_MESSAGES.relay_link_closed,
  });
  const all = [...h.lines, ...h.warns]; // `dropped` is a warn line
  assert.equal(all.filter((l) => l.includes('outcome=dropped reason=relay_link_closed')).length, 1, 'one coalesced line');
  link._resetForTests();
});

test('dialing link, closeLink before hello → ONE relay_link_closed_unsent and pendingSends empty', () => {
  const h = makeDeps();
  const { a, l } = runScenario('relay_link_closed_unsent', h);
  assert.equal(link.linkFor(BOX, a.ctx), null, 'closeLink removed the link from the map');
  assert.equal(l.pendingSends.length, 0, 'the queue is emptied');
  assert.equal(l.pending.size, 0, 'and the settled route is gone');
  const statuses = statusesOf(a);
  assert.equal(statuses.length, 1);
  assert.equal(statuses[0].reason, 'relay_link_closed_unsent');
  assert.equal(statuses[0].clientMessageId, 'cm-b');
  assert.equal(statuses[0].recoveryAction, 'retry');
  link._resetForTests();
});

test('the 65th queued submit answers relay_queue_full; the first 64 stay queued and flush on hello', () => {
  const h = makeDeps();
  const { a, l, socket } = runScenario('relay_queue_full', h);
  const statuses = statusesOf(a);
  assert.equal(statuses.length, 1, 'only the overflow frame was answered');
  assert.equal(statuses[0].reason, 'relay_queue_full');
  assert.equal(statuses[0].clientMessageId, 'cm-64', 'the 65th frame (index 64) is the one refused');
  assert.equal(l.pendingSends.length, 64, 'the first 64 stay queued');

  socket.hello();
  assert.equal(socket.sentOfType('submit-prompt').length, 64, 'all 64 queued submits flushed on hello');
  assert.equal(statusesOf(a).length, 1, 'and the flush answers nobody again');
  // The log throttle collapses the PRINTED lines for one (outcome, reason) inside a second; the COUNTER is the
  // unthrottled truth, so 64 queued/flushed frames must read 64 each.
  assert.equal(link.relaySubmitCounters()['queued:-'], 64, '64 queued outcomes were recorded');
  assert.equal(link.relaySubmitCounters()['flushed:-'], 64, '64 flushed outcomes were recorded');
  link._resetForTests();
});

test('a throwing upstream send answers relay_send_failed and drops the route', () => {
  const h = makeDeps();
  const { a, l, ret } = runScenario('relay_send_failed', h);
  assert.equal(ret, false);
  const statuses = statusesOf(a);
  assert.equal(statuses.length, 1);
  assert.equal(statuses[0].reason, 'relay_send_failed');
  assert.equal(statuses[0].retryable, true);
  assert.equal(l.pending.size, 0, 'the failed route is deleted — a later close cannot answer it twice');
  link._resetForTests();
});

test('a forwarded submit then closeLink answers relay_link_closed_inflight to the ORIGIN ctx only', () => {
  const h = makeDeps();
  const { a, b, lb } = runScenario('relay_link_closed_inflight', h);
  const statuses = statusesOf(a);
  assert.equal(statuses.length, 1);
  assert.equal(statuses[0].reason, 'relay_link_closed_inflight');
  assert.equal(statuses[0].clientMessageId, 'cm-e');
  assert.equal(statuses[0].recoveryAction, 'retry');
  assert.equal(statusesOf(b).length, 0, 'the CO-VIEWER on its own link received nothing');
  assert.equal(lb.pending.size, 0, 'and its own routes are untouched');
  link._resetForTests();
});

test('no link (row f) answers relay_no_link and does NOT fall through to the local handler', () => {
  const h = makeDeps();
  const { c, handled } = runScenario('relay_no_link', h);
  assert.equal(handled, true, 'interceptRelay claims the frame — the hub-local submit handler must not run');
  const statuses = statusesOf(c);
  assert.equal(statuses.length, 1);
  assert.equal(statuses[0].reason, 'relay_no_link');
  assert.equal(statuses[0].clientMessageId, 'cm-f');
  link._resetForTests();
});

test('a box auth-error for submit-prompt becomes relay_refused (code X, review, not retryable); the raw frame is NOT sent', () => {
  const h = makeDeps();
  const { a } = runScenario('relay_refused', h);
  const statuses = statusesOf(a);
  assert.equal(statuses.length, 1, 'exactly one status for the refusal');
  assert.equal(statuses[0].reason, 'relay_refused');
  assert.equal(statuses[0].code, 'X');
  assert.equal(statuses[0].retryable, false);
  assert.equal(statuses[0].recoveryAction, 'review');
  assert.equal(a.frames.some((f) => f.type === 'auth-error'), false, 'the raw auth-error frame never reaches the browser');
  link._resetForTests();
});

test('a terminal `sent` status before close releases the route — closeLink adds nothing', () => {
  const h = makeDeps();
  FakeBoxSocket.reset();
  link._resetForTests();
  const a = fakeCtx('a');
  const { l, socket } = readyLink(h, a.ctx);
  link.forward(l, SUB('s1', 'cm-h'), a.ctx, h.deps);
  socket.frame({ type: 'submit-prompt-status', id: 's1', clientMessageId: 'cm-h', status: 'sent' });
  assert.equal(statusesOf(a).length, 1, 'the box\'s own terminal status was routed to the origin');
  assert.equal(l.pending.size, 0, 'the route is released on the terminal status');

  link.closeLink(l, h.deps);
  assert.equal(statusesOf(a).length, 1, 'a settled route produces NO extra answer on close');
  assert.equal(relayLines(h).filter((x) => x.includes('outcome=settled')).length, 0, 'and no settled line');
  link._resetForTests();
});

test('a TTL-expired submit route answers relay_route_expired for the EXPIRED frame', () => {
  const h = makeDeps();
  const { a, l } = runScenario('relay_route_expired', h);
  const statuses = statusesOf(a);
  assert.equal(statuses.length, 1);
  assert.equal(statuses[0].reason, 'relay_route_expired');
  assert.equal(statuses[0].clientMessageId, 'cm-old', 'the EXPIRED route is the one answered');
  assert.equal(l.pending.size, 1, 'only the fresh cm-new route is left');
  link._resetForTests();
});

test('(PENDING_MAX eviction): an evicted submit route gets the same relay_route_expired answer', () => {
  const h = makeDeps();
  FakeBoxSocket.reset();
  link._resetForTests();
  h.mirrors.set('s1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
  const a = fakeCtx('a');
  link.interceptRelay(a.ctx, { type: 'view', ids: ['s1'] }, h.deps);
  const l = link.linkFor(BOX, a.ctx);
  assert.equal(l.ready, false, 'still dialing — every forward below is queued/remembered');

  link.forward(l, SUB('s1', 'cm-oldest'), a.ctx, h.deps);
  const oldestKey = 's1\u0000cm:cm-oldest';
  // Pad to the PENDING_MAX ceiling with non-submit routes, so the NEXT remember must evict.
  for (let i = 0; i < 511; i += 1) {
    l.pending.set(`s1\u0000seq:pad-${i}`, { ctx: a.ctx, replyType: '', requestType: 'park', clientMessageId: '', requestId: '', at: Date.now(), sessionId: 's1' });
  }
  assert.equal(l.pending.size, 512);
  link.forward(l, SUB('s1', 'cm-trigger'), a.ctx, h.deps);

  const expired = statusesOf(a).filter((f) => f.reason === 'relay_route_expired');
  assert.equal(expired.length, 1, 'the evicted submit route was answered');
  assert.equal(expired[0].clientMessageId, 'cm-oldest', '…and it is the EVICTED one');
  assert.equal(l.pending.has(oldestKey), false, 'the evicted route is gone');
  link._resetForTests();
});

test('every member of RELAY_SUBMIT_REASONS is produced by a scenario in this file', () => {
  const produced = new Set();
  for (const name of Object.keys(SCENARIOS)) {
    const result = runScenario(name, makeDeps());
    assert.ok(result.reasons.length > 0, `${name} produced at least one status`);
    for (const reason of result.reasons) produced.add(reason);
  }
  assert.deepEqual([...produced].sort(), [...link.RELAY_SUBMIT_REASONS].sort(),
    'the closed vocabulary and the reachable exits are the same set — a new reason without a scenario fails here');
  link._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// log lines: the shape, from the relay itself.
// ---------------------------------------------------------------------------------------------

test('a forwarded submit logs exactly one `[relay-submit] outcome=forwarded` line with a 12-hex cmid and no raw id/text', () => {
  const h = makeDeps();
  FakeBoxSocket.reset();
  link._resetForTests();
  const a = fakeCtx('a');
  const { l } = readyLink(h, a.ctx);
  const clientMessageId = 'cm-0f8c2a11-1111-2222-3333-444455556666';
  assert.equal(link.forward(l, SUB('s1', clientMessageId, { data: { text: 'TOP SECRET PROMPT' } }), a.ctx, h.deps), true);

  const lines = relayLines(h);
  assert.equal(lines.length, 1, 'exactly one relay-submit line for one forwarded submit');
  assert.match(lines[0], /^\[relay-submit\] outcome=forwarded reason=- machine=/);
  assert.match(lines[0], / cmid=[0-9a-f]{12} /, 'the cmid is a 12-char sha256 hex prefix');
  assert.match(lines[0], / ready=1 gen=\d+$/);
  assert.equal(lines[0].includes(clientMessageId), false, 'the raw clientMessageId is never logged');
  assert.equal(lines[0].includes('TOP SECRET PROMPT'), false, 'the prompt text is never logged');
  link._resetForTests();
});

test('a queued-then-flushed submit logs `queued` and then `flushed`', () => {
  const h = makeDeps();
  FakeBoxSocket.reset();
  link._resetForTests();
  h.mirrors.set('s1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
  const a = fakeCtx('a');
  link.interceptRelay(a.ctx, SUB('s1', 'cm-q'), h.deps); // dialing → queued
  const l = link.linkFor(BOX, a.ctx);
  assert.equal(l.pendingSends.length, 1);

  assert.deepEqual(relayLines(h).map((x) => x.match(/outcome=(\w+)/)[1]), ['queued']);
  FakeBoxSocket.last().hello();
  assert.deepEqual(relayLines(h).map((x) => x.match(/outcome=(\w+)/)[1]), ['queued', 'flushed']);
  link._resetForTests();
});

test('100 identical failures in one window print at most two lines, and the module counter reads 100', () => {
  const h = makeDeps();
  FakeBoxSocket.reset();
  link._resetForTests();
  const clock = clockHarness();
  h.deps.now = clock.now;
  h.mirrors.set('s1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
  const a = fakeCtx('a');
  link.interceptRelay(a.ctx, { type: 'view', ids: ['s1'] }, h.deps);
  const l = link.linkFor(BOX, a.ctx);
  FakeBoxSocket.last().hello();

  // 100 forwards that all fail to reach the box, inside one 1 s window of the injected clock.
  const socket = FakeBoxSocket.last();
  socket.send = () => { throw new Error('down'); };
  for (let i = 0; i < 100; i += 1) {
    link.forward(l, SUB('s1', `cm-fail-${i}`), a.ctx, h.deps);
    clock.advance(1); // 100 ms total — inside the 1 s rate window
  }
  const lines = relayLines(h).filter((x) => x.includes('outcome=dropped reason=relay_send_failed'));
  assert.ok(lines.length <= 2, `at most two lines for 100 identical failures (got ${lines.length})`);
  assert.equal(link.relaySubmitCounters()['dropped:relay_send_failed'], 100, 'the counter is unthrottled');
  assert.equal(statusesOf(a).length, 100, 'and every one of the 100 still answered its origin socket');
  link._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// Non-submit types must be byte-identical (the existing suites pin this too).
// ---------------------------------------------------------------------------------------------

test('a closed-link non-submit frame is still answered with nothing (behaviour unchanged)', () => {
  const h = makeDeps();
  FakeBoxSocket.reset();
  link._resetForTests();
  const a = fakeCtx('a');
  const closed = { machineInstanceId: BOX, closed: true, ready: false, generation: 0, pending: new Map(), pendingSends: [], pendingSeq: 0 };
  assert.equal(link.forward(closed, { type: 'keyframe-req', id: 's1' }, a.ctx, h.deps), false);
  assert.equal(link.forward(closed, { type: 'park', id: 's1' }, a.ctx, h.deps), false);
  assert.equal(a.frames.length, 0, 'no frame is synthesized for a non-submit type');
  link._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// The BOX half (lib/ws/input.js handleSubmitPrompt has "no receipt
// trace"). Driven through a VM with the same require stub tests/prompt-submission-surfaces.test.js
// uses, so nothing here boots a server or a DB.
// ---------------------------------------------------------------------------------------------

test('box half: `relayed-submit-received` is recorded for a peer-relayed submit only, cmid hashed, dup + reason carried', async () => {
  const handlers = {};
  const diagnostics = [];
  const humanSubmits = [];
  const isolated = { exports: {} };
  const vm = require('node:vm');
  const source = fs.readFileSync(path.resolve(__dirname, '..', 'lib', 'ws', 'input.js'), 'utf8');
  const realRequire = require;
  const context = {
    module: isolated,
    exports: isolated.exports,
    require: (specifier) => {
      if (specifier === '../ws-router') return { registerWsHandlers: (group, map) => Object.assign(handlers, map) };
      if (specifier === '../session-create/human-input-events') return { emitHumanSubmit: (id) => humanSubmits.push(id) };
      // The module requires node:crypto lazily, INSIDE the guard, precisely so this stub never sees it on a
      // socket without a relayed peer; if the guard ever regresses, this assertion says so loudly.
      assert.equal(specifier, 'node:crypto');
      return realRequire('node:crypto');
    },
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'lib/ws/input.js' });
  isolated.exports.configure({
    submitPromptToSession: async () => ({ ok: true }),
    recordSessionDiagnostic: (sessionId, event, details) => diagnostics.push({ sessionId, event, details }),
  });
  isolated.exports.register();

  const relayed = { ws: { readyState: 1, auth: { peerInstanceId: 'hub-instance-1' } }, send() {} };
  await handlers['submit-prompt'](relayed, { type: 'submit-prompt', id: 's1', clientMessageId: 'cm-abc', source: 'web' });
  assert.deepEqual(diagnostics.map((r) => [r.sessionId, r.event]), [['s1', 'relayed-submit-received']],
    'the relayed submit left exactly one box-side receipt');
  assert.equal(diagnostics[0].details.cmid, crypto.createHash('sha256').update('cm-abc').digest('hex').slice(0, 12),
    'the receipt carries the same 12-hex cmid the hub logs — the two hops correlate');
  assert.equal(diagnostics[0].details.dup, false);
  assert.equal(diagnostics[0].details.reason, '');
  assert.equal(JSON.stringify(diagnostics).includes('cm-abc'), false, 'the raw clientMessageId is never recorded');
  assert.deepEqual(humanSubmits, ['s1'], 'the trace changes no delivery behaviour');

  // A LOCAL browser socket (authenticated, but no peer instance id) is never traced.
  const local = { ws: { readyState: 1, auth: { authenticated: true, source: 'browser' } }, send() {} };
  await handlers['submit-prompt'](local, { type: 'submit-prompt', id: 's2', clientMessageId: 'cm-local' });
  assert.equal(diagnostics.length, 1, 'a local submit is not a relayed-submit receipt');

  // A re-transmit is recorded as dup:true with its reason. (Read field-by-field: the details
  // object is built inside the VM realm, so its prototype is not this realm's Object.prototype.)
  await handlers['submit-prompt'](relayed, {
    type: 'submit-prompt', id: 's1', clientMessageId: 'cm-abc', dup: true, retransmitReason: 'silence',
  });
  assert.equal(diagnostics[1].sessionId, 's1');
  assert.equal(diagnostics[1].details.cmid, diagnostics[0].details.cmid, 'the re-transmit correlates to the same cmid');
  assert.equal(diagnostics[1].details.dup, true);
  assert.equal(diagnostics[1].details.reason, 'silence');
});

// ---------------------------------------------------------------------------------------------
// The pure outcome module, folded in from its own file (test-file-count ceiling). Block-scoped so
// its helpers keep their names without colliding with the link-level helpers above.
// The PURE half of the hub relay's relayed-submit answer: the status builder, the closed
// reason vocabulary, the one log line per outcome, and the outcome counters.
//
// Hermetic by construction: this file requires ONE module (lib/relay-submit-outcome.js), which
// itself only requires `node:crypto`. No db, no server, no socket, no wall clock — every `now` is
// injected, so the 1/s log rate limit is asserted deterministically.
{
  const relay = relaySubmit;

  /** A log sink that records every line, whichever method is used. */
  function logHarness() {
    const lines = [];
    return {
      lines,
      log: { log: (m) => lines.push(m), warn: (m) => lines.push(m) },
    };
  }

  const relayLines = (lines) => lines.filter((l) => String(l).startsWith('[relay-submit] '));

  test('RELAY_SUBMIT_REASONS is frozen and holds EXACTLY the eight relay exits', () => {
    assert.equal(Object.isFrozen(relay.RELAY_SUBMIT_REASONS), true, 'the vocabulary is frozen');
    assert.deepEqual([...relay.RELAY_SUBMIT_REASONS], [
      'relay_link_closed', 'relay_queue_full', 'relay_send_failed', 'relay_no_link',
      'relay_link_closed_unsent', 'relay_link_closed_inflight', 'relay_route_expired', 'relay_refused',
    ], 'the eight reasons, in order');
    assert.equal(new Set(relay.RELAY_SUBMIT_REASONS).size, relay.RELAY_SUBMIT_REASONS.length, 'no duplicates');
  });

  test('RELAY_SUBMIT_MESSAGES is frozen and carries a non-empty string for every reason', () => {
    assert.equal(Object.isFrozen(relay.RELAY_SUBMIT_MESSAGES), true);
    assert.deepEqual(Object.keys(relay.RELAY_SUBMIT_MESSAGES).sort(), [...relay.RELAY_SUBMIT_REASONS].sort(),
      'one message per reason — a missing row would hand the browser `undefined`');
    for (const reason of relay.RELAY_SUBMIT_REASONS) {
      assert.equal(typeof relay.RELAY_SUBMIT_MESSAGES[reason], 'string');
      assert.ok(relay.RELAY_SUBMIT_MESSAGES[reason].length > 0, `${reason} has text`);
    }
  });

  test('relaySubmitStatus builds the hub status — id from id||sessionId, defaults, bounded strings', () => {
    const status = relay.relaySubmitStatus(
      { id: 'sess-1', clientMessageId: 'cm-1', source: 'web', data: { text: 'never copied' } },
      'relay_link_closed',
    );
    assert.deepEqual(status, {
      type: 'submit-prompt-status',
      id: 'sess-1',
      clientMessageId: 'cm-1',
      status: 'needs_attention',
      signal: 'relay',
      reason: 'relay_link_closed',
      code: '',
      retryable: true,
      recoveryAction: 'retry',
      source: 'web',
      message: relay.RELAY_SUBMIT_MESSAGES.relay_link_closed,
    }, 'the exact shape, and `data` never crosses into the status');

    // `sessionId` is the fallback spelling; `source` defaults to 'web' and is bounded at 40.
    const fallback = relay.relaySubmitStatus({ sessionId: 'sess-2', source: 'x'.repeat(80) }, 'relay_no_link');
    assert.equal(fallback.id, 'sess-2');
    assert.equal(fallback.source.length, 40, 'source is bounded at 40');
    assert.equal(relay.relaySubmitStatus({}, 'relay_refused').source, 'web');

    // A 300-char id is bounded at 200 (same bound as the relay's own _string).
    const long = relay.relaySubmitStatus({ id: 'i'.repeat(300) }, 'relay_send_failed');
    assert.equal(long.id.length, 200);

    // relay_refused is the ONE non-retry exit: review, not retry.
    const refused = relay.relaySubmitStatus({ id: 's' }, 'relay_refused', { code: 'X', retryable: false, recoveryAction: 'review' });
    assert.equal(refused.code, 'X');
    assert.equal(refused.retryable, false);
    assert.equal(refused.recoveryAction, 'review');
  });

  test('a forwarded outcome logs exactly ONE line, with a 12-hex cmid and neither the raw id nor the text', () => {
    relay._resetForTests();
    const h = logHarness();
    const clientMessageId = 'cm-5e55cb4f-5e55-4156-825e-377ce036947e';
    const msg = { id: 'sess-abcdef0123456789', clientMessageId, source: 'web', data: { text: 'SECRET PROMPT TEXT' } };
    const link = { machineInstanceId: 'box-1', ready: true, generation: 7 };

    relay.logRelaySubmit(h.log, { outcome: 'forwarded', reason: '', msg, link, now: 1000 });

    const lines = relayLines(h.lines);
    assert.equal(lines.length, 1, 'exactly one relay-submit line');
    assert.match(lines[0], /^\[relay-submit\] outcome=forwarded reason=- machine=box-1 /);
    const expected = crypto.createHash('sha256').update(clientMessageId).digest('hex').slice(0, 12);
    assert.equal(expected.length, 12);
    assert.match(lines[0], new RegExp(`cmid=${expected} `), 'the cmid is sha256(clientMessageId)[0:12]');
    assert.match(lines[0], / ready=1 gen=7$/);
    assert.equal(lines[0].includes(clientMessageId), false, 'the RAW clientMessageId is never logged');
    assert.equal(lines[0].includes('SECRET PROMPT TEXT'), false, 'the prompt text is never logged');
    assert.equal(relay.relaySubmitCounters()['forwarded:-'], 1);
  });

  test('100 identical failures inside one second print at most two lines and count 100', () => {
    relay._resetForTests();
    const h = logHarness();
    const msg = { id: 'sess-1', clientMessageId: 'cm-same', source: 'web' };
    const link = { machineInstanceId: 'box-1', ready: false, generation: 0 };

    // 100 failures inside ONE window: the first prints, the other 99 are suppressed — one line.
    for (let i = 0; i < 100; i += 1) {
      relay.logRelaySubmit(h.log, { outcome: 'dropped', reason: 'relay_send_failed', msg, link, now: 5000 });
    }
    let lines = relayLines(h.lines);
    assert.ok(lines.length <= 2, `at most two lines for 100 identical failures in 1 s (got ${lines.length})`);
    assert.equal(lines.length, 1, 'the whole burst collapses to the first line');
    assert.match(lines[0], /^\[relay-submit\] outcome=dropped reason=relay_send_failed /);
    assert.equal(relay.relaySubmitCounters()['dropped:relay_send_failed'], 100, 'the counter is unthrottled');

    // The FIRST event after the window is the key's next printed line: it carries `suppressed=99`.
    relay.logRelaySubmit(h.log, { outcome: 'dropped', reason: 'relay_send_failed', msg, link, now: 5000 + 1001 });
    lines = relayLines(h.lines);
    assert.equal(lines.length, 2, 'the window boundary prints the second line');
    assert.match(lines[1], / suppressed=99$/, 'the next printed line of that key reports the suppressed count');
    assert.equal(relay.relaySubmitCounters()['dropped:relay_send_failed'], 101);
  });

  test('forwarded/queued/flushed use log.log; settled/refused/dropped use log.warn', () => {
    relay._resetForTests();
    const quiet = [];
    const loud = [];
    const log = { log: (m) => quiet.push(m), warn: (m) => loud.push(m) };
    const msg = { id: 's', clientMessageId: 'cm' };
    const link = { machineInstanceId: 'b', ready: true, generation: 1 };

    for (const outcome of ['forwarded', 'queued', 'flushed']) {
      relay.logRelaySubmit(log, { outcome, reason: '', msg, link, now: 1000 });
    }
    for (const outcome of ['settled', 'refused', 'dropped']) {
      relay.logRelaySubmit(log, { outcome, reason: '', msg, link, now: 1000 });
    }
    assert.deepEqual(quiet.map((l) => l.match(/outcome=(\w+)/)[1]), ['forwarded', 'queued', 'flushed']);
    assert.deepEqual(loud.map((l) => l.match(/outcome=(\w+)/)[1]), ['settled', 'refused', 'dropped']);
  });

  test('a missing log sink, or one that throws, is swallowed — the counters still move', () => {
    relay._resetForTests();
    assert.doesNotThrow(() => relay.logRelaySubmit(null, { outcome: 'dropped', reason: 'relay_no_link', msg: { id: 's' } }));
    assert.doesNotThrow(() => relay.logRelaySubmit({}, { outcome: 'dropped', reason: 'relay_no_link', msg: { id: 's' } }));
    assert.doesNotThrow(() => relay.logRelaySubmit(
      { warn: () => { throw new Error('sink down'); } },
      { outcome: 'dropped', reason: 'relay_no_link', msg: { id: 's' }, now: 1 },
    ));
    assert.equal(relay.relaySubmitCounters()['dropped:relay_no_link'], 3);
  });

  test('counters are keyed `<outcome>:<reason>`, with a bare outcome keyed `-`, and reset cleanly', () => {
    relay._resetForTests();
    const msg = { id: 's' };
    relay.logRelaySubmit(null, { outcome: 'flushed', reason: '', msg });
    relay.logRelaySubmit(null, { outcome: 'dropped', reason: 'relay_queue_full', msg });
    assert.deepEqual(relay.relaySubmitCounters(), { 'flushed:-': 1, 'dropped:relay_queue_full': 1 });
    relay._resetForTests();
    assert.deepEqual(relay.relaySubmitCounters(), {});
  });

  test('settleSubmitRoute answers the ENTRY\'s own ctx with a typed status and never throws', () => {
    relay._resetForTests();
    const h = logHarness();
    const sent = [];
    const entry = { ctx: { tag: 'origin' }, sessionId: 's1', clientMessageId: 'cm-1', msg: { type: 'submit-prompt', id: 's1', clientMessageId: 'cm-1' } };
    relay.settleSubmitRoute(entry, 'relay_link_closed_inflight', { sendFrame: (ctx, f) => sent.push({ ctx, f }), log: h.log, now: 7, link: null });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].ctx, entry.ctx, 'the frame went to the entry\'s OWN ctx');
    assert.equal(sent[0].f.reason, 'relay_link_closed_inflight');
    assert.equal(sent[0].f.message, relay.RELAY_SUBMIT_MESSAGES.relay_link_closed_inflight);
    assert.equal(relay.relaySubmitCounters()['settled:relay_link_closed_inflight'], 1);
    relay.settleSubmitRoute(null, 'relay_link_closed_inflight', { sendFrame: () => { throw new Error('never'); } });
  });

  test('settleSubmitRoutes answers queued (unsent) then still-pending (inflight) and empties the queue', () => {
    relay._resetForTests();
    const h = logHarness();
    const sent = [];
    const ctxA = { tag: 'a' };
    const ctxB = { tag: 'b' };
    const link = {
      pendingSends: [
        { type: 'submit-prompt', id: 's1', clientMessageId: 'cm-a' },
        { type: 'park', id: 's1' },
      ],
      pending: new Map([
        ['s1\u0000cm:cm-a', { ctx: ctxA, requestType: 'submit-prompt', sessionId: 's1', clientMessageId: 'cm-a', msg: { type: 'submit-prompt', id: 's1', clientMessageId: 'cm-a' } }],
        ['s1\u0000cm:cm-b', { ctx: ctxB, requestType: 'submit-prompt', sessionId: 's1', clientMessageId: 'cm-b', msg: { type: 'submit-prompt', id: 's1', clientMessageId: 'cm-b' } }],
        ['s2\u0000cm:cm-c', { ctx: ctxA, requestType: 'wake', sessionId: 's2', clientMessageId: 'cm-c' }],
      ]),
    };
    relay.settleSubmitRoutes(link, {
      pendingKey: (sessionId, frame) => (frame.clientMessageId ? `${sessionId}\u0000cm:${frame.clientMessageId}` : ''),
      sessionIdsOf: (m) => [m.id],
      sendFrame: (ctx, f) => sent.push({ ctx, f }),
      log: h.log,
      now: 9,
    });
    assert.deepEqual(sent.map((x) => [x.ctx.tag, x.f.reason]), [
      ['a', 'relay_link_closed_unsent'],
      ['b', 'relay_link_closed_inflight'],
    ], 'the queued frame settles UNSENT; the un-terminated route settles INFLIGHT; `wake` is untouched');
    assert.equal(link.pendingSends.length, 0, 'the queue is emptied');
    assert.deepEqual([...link.pending.keys()], ['s2\u0000cm:cm-c'], 'only the non-submit route survives');
    assert.equal(relay.relaySubmitCounters()['settled:relay_link_closed_unsent'], 1);
    assert.equal(relay.relaySubmitCounters()['settled:relay_link_closed_inflight'], 1);
  });

  test('answerSubmitRelayFailure is a no-op for every non-submit type and true for a submit', () => {
    relay._resetForTests();
    const sent = [];
    const io = { sendFrame: (ctx, f) => sent.push(f), log: null, now: 1, link: null };
    assert.equal(relay.answerSubmitRelayFailure({}, { type: 'park', id: 's' }, 'relay_no_link', io), false);
    assert.equal(relay.answerSubmitRelayFailure({}, { type: 'kill', id: 's' }, 'relay_no_link', io), false);
    assert.equal(sent.length, 0, 'nothing is sent for a non-submit type');
    assert.equal(relay.answerSubmitRelayFailure({}, { type: 'submit-prompt', id: 's' }, 'relay_no_link', io), true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].reason, 'relay_no_link');
  });
}
