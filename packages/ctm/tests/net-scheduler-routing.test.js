'use strict';

// Route every bulk fan-out through CTMNet (the client network scheduler).
//
// With 120 sessions, refreshSessionPrompts never has more than 3 /api/session-prompts
//        reads in flight (a counting fetch behind a REAL createNetScheduler).
// _fetchConversationPage uses CTMNet.bulk, 20 000 ms from DISPATCH; a queued call that
//        waits longer than 20 s and then answers still succeeds; a dispatched call that exceeds
//        20 s yields the same code today's call-time timer produced.
// history-page-fetch and the Memda history lane route through CTMNet.bulk at 15 000 ms.
// With no CTMNet global every routed caller uses plain fetch exactly as before.
//
// Every timing assertion runs on an injected fake clock — no real sleep, no measured
// wall-clock budget, and no assertion on how long anything took.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { createNetScheduler } = require('../public/js/net-scheduler');
const { extractFunctionSource } = require('./helpers/source-slice');

const ROOT = path.join(__dirname, '..');

// A deterministic clock: `now()` is a counter, timers live in a map and only run when
// `advance()` reaches them, lowest deadline first. `armed` records every delay a scheduler
// registered, which is how a test proves WHERE a deadline came from without reading wall time.
function makeClock() {
  let t = 0;
  let nextId = 1;
  const timers = new Map();
  const armed = [];
  return {
    now: () => t,
    armed: armed,
    setTimeoutImpl: (fn, ms) => {
      const delay = Number(ms) || 0;
      armed.push(delay);
      const id = nextId;
      nextId += 1;
      timers.set(id, { at: t + delay, fn });
      return id;
    },
    clearTimeoutImpl: (id) => { timers.delete(id); },
    pending: () => timers.size,
    advance: (ms) => {
      const target = t + ms;
      for (;;) {
        let dueId = null;
        let dueAt = Infinity;
        for (const [id, timer] of timers) {
          if (timer.at <= target && timer.at < dueAt) { dueAt = timer.at; dueId = id; }
        }
        if (dueId === null) break;
        const timer = timers.get(dueId);
        timers.delete(dueId);
        t = dueAt;
        timer.fn();
      }
      t = target;
    },
  };
}

// A fetch that records each call, honours the abort signal the way real fetch does, and only
// settles when the test says so; `peak` is the most requests ever in flight at once.
function recordingFetch() {
  const calls = [];
  let inFlight = 0;
  const peak = { value: 0 };
  function fetchImpl(url, init) {
    const call = { url: url, init: init, resolve: null, reject: null, settled: false };
    calls.push(call);
    inFlight += 1;
    if (inFlight > peak.value) peak.value = inFlight;
    const promise = new Promise((resolve, reject) => {
      call.resolve = (value) => { if (call.settled) return; call.settled = true; inFlight -= 1; resolve(value); };
      call.reject = (error) => { if (call.settled) return; call.settled = true; inFlight -= 1; reject(error); };
      if (init && init.signal) {
        init.signal.addEventListener('abort', () => {
          const reason = init.signal.reason;
          call.reject(reason instanceof Error ? reason : Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      }
    });
    return promise;
  }
  return { fetchImpl: fetchImpl, calls: calls, peak: peak, inFlight: () => inFlight };
}

function scheduler(clock, fetchImpl) {
  return createNetScheduler({
    fetchImpl: fetchImpl,
    now: clock.now,
    setTimeoutImpl: clock.setTimeoutImpl,
    clearTimeoutImpl: clock.clearTimeoutImpl,
  });
}

function jsonResponse(status, body, headers) {
  return {
    ok: status >= 200 && status < 300,
    status: status,
    headers: { get: (name) => (headers && headers[name]) ?? null },
    json: async () => body,
  };
}

function tick() { return new Promise((resolve) => setImmediate(resolve)); }

// Answer every dispatched request until `expected` of them have been served and nothing is in
// flight. Requests only appear as earlier ones free a slot, so this must await a turn between
// passes — a single pass would leave the queued tail unresolved (and the test would hang).
async function settleThrough(server, expected, body) {
  for (let guard = 0; guard < 5000; guard += 1) {
    for (const call of server.calls) if (!call.settled) call.resolve(jsonResponse(200, body || {}));
    await tick();
    if (server.calls.length >= expected && server.inFlight() === 0) return;
  }
  throw new Error(`settleThrough: only ${server.calls.length}/${expected} requests were dispatched`);
}

// ---------------------------------------------------------------------------
// index.html's per-session prompt read
// ---------------------------------------------------------------------------

const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const INDEX_SOURCE_PATH = path.join(ROOT, 'public', 'index.html');
const LOAD_SESSION_PROMPTS = extractFunctionSource(INDEX_HTML, 'loadSessionPrompts',
  { kind: 'function', sourcePath: INDEX_SOURCE_PATH }).text;
const REFRESH_SESSION_PROMPTS = extractFunctionSource(INDEX_HTML, 'refreshSessionPrompts',
  { kind: 'function', sourcePath: INDEX_SOURCE_PATH }).text;

// The page's prompt-read functions, executed for real with the page's bindings stubbed
// (The REAL source text runs; nothing is re-implemented here).
function promptReadSandbox({ sessions, fetchImpl, pageFetch, clock }) {
  const state = { sessions: new Map(), activeTab: 's0', token: 'tok' };
  for (const id of sessions) state.sessions.set(id, { id: id, meta: { type: 'codex' } });
  const sandbox = {
    state: state,
    performance: { now: () => clock.now() },
    WAKE_IDLE_SLICE_MS: 8,
    scheduleInputSafeSessionListRender() {},
    _requestWakeIdleCallback: (cb) => cb(),
    encodeURIComponent: encodeURIComponent,
    fetch: pageFetch,
    console: console,
  };
  sandbox.window = { CTMNet: fetchImpl ? scheduler(clock, fetchImpl) : undefined };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`${LOAD_SESSION_PROMPTS}\n${REFRESH_SESSION_PROMPTS}\n`, sandbox);
  return sandbox;
}

test('120 sessions: refreshSessionPrompts reads every prompt through CTMNet and never exceeds 3 in flight', async () => {
  const clock = makeClock();
  const server = recordingFetch();
  const sessions = [];
  for (let i = 0; i < 120; i += 1) sessions.push(`s${i}`);
  let pageFetches = 0;
  const sandbox = promptReadSandbox({
    sessions: sessions,
    clock: clock,
    fetchImpl: server.fetchImpl,
    pageFetch: () => { pageFetches += 1; return Promise.resolve(jsonResponse(200, {})); },
  });

  const run = vm.runInContext('refreshSessionPrompts({ render: false })', sandbox);
  // Every read is answered as soon as it is dispatched, so the fan-out can finish.
  await settleThrough(server, 120, { prompts: [] });
  await run;

  assert.equal(server.calls.length, 120, 'one /api/session-prompts read per session');
  assert.equal(server.calls.every((call) => String(call.url).includes('/api/session-prompts')), true,
    'every read is the prompt endpoint');
  assert.equal(server.peak.value <= 3, true,
    `never more than 3 /api/session-prompts in flight (peak ${server.peak.value})`);
  assert.equal(pageFetches, 0, 'the routed read never falls back to the page fetch');
  const stats = sandbox.window.CTMNet.stats();
  assert.equal(stats['http://localhost'].served, 120, 'all 120 reads were served by the scheduler');
  assert.equal(stats['http://localhost'].inflight, 0, 'nothing is left in flight');
});

test('loadSessionPrompts fans out through the scheduler 3-at-a-time and queues the rest', async () => {
  const clock = makeClock();
  const server = recordingFetch();
  const sandbox = promptReadSandbox({
    sessions: ['s0'], clock: clock, fetchImpl: server.fetchImpl, pageFetch: () => {
      throw new Error('the routed read must not use the page fetch');
    },
  });
  const promises = [];
  for (let i = 0; i < 20; i += 1) promises.push(vm.runInContext(`loadSessionPrompts('s${i}')`, sandbox));

  assert.equal(server.calls.length, 3, 'exactly 3 reads are dispatched');
  const stats = sandbox.window.CTMNet.stats()['http://localhost'];
  assert.equal(stats.inflight, 3);
  assert.equal(stats.queued, 17);

  server.calls[0].resolve(jsonResponse(200, { prompts: [] }));
  await promises[0];
  await tick();
  assert.equal(server.calls.length, 4, 'the freed slot dispatches the 4th');
  await settleThrough(server, 20, { prompts: [] });
  await Promise.all(promises);
});

// ---------------------------------------------------------------------------
// stream-view.js _fetchConversationPage
// ---------------------------------------------------------------------------

const StreamView = require('../public/js/stream-view');

const V4_PAGE = {
  contractVersion: 4,
  status: 'ready',
  generation: '2',
  turns: [{
    turnId: 'turn-1', kind: 'human', ordinal: 0, cursor: '000001|turn-1|2',
    rowCount: 1, byteCount: 2, prompt: { stableKey: 'p1', text: 'hi', provenance: 'human' }, entries: [],
  }],
  hasOlder: false, hasNewer: false, turnCount: 1, rowHwm: { maxRowId: 1 },
};

function withGlobalNet(clock, fetchImpl) {
  const previous = globalThis.CTMNet;
  globalThis.CTMNet = fetchImpl ? scheduler(clock, fetchImpl) : undefined;
  return () => { globalThis.CTMNet = previous; };
}

test('a queued _fetchConversationPage waits past 20 000 ms and then succeeds (deadline armed at dispatch)', async () => {
  const clock = makeClock();
  const server = recordingFetch();
  const restore = withGlobalNet(clock, server.fetchImpl);
  try {
    // Three fillers hold every bulk slot on the page's origin (a relative URL resolves against
    // the scheduler's base, so they share one origin bucket).
    for (let i = 0; i < 3; i += 1) globalThis.CTMNet.bulk(`/api/hold?i=${i}`, {}, { timeoutMs: 600000 });
    assert.equal(server.calls.length, 3);

    let settled = null;
    const page = StreamView._fetchConversationPage('sess-queued', {})
      .then((value) => { settled = { value: value }; }, (error) => { settled = { error: error }; });
    await tick();
    assert.equal(server.calls.length, 3, 'the page read waits for a bulk slot');

    clock.advance(30000);
    await tick();
    assert.equal(settled, null, 'the 20 s deadline did not run while the read was queued');

    server.calls[0].resolve(jsonResponse(200, {}));
    await tick();
    assert.equal(server.calls.length, 4, 'the freed slot dispatches the page read');
    assert.equal(server.calls[3].url.startsWith('/api/session/messages?'), true);

    clock.advance(19999);
    await tick();
    assert.equal(settled, null, 'the read is still inside its dispatch-armed deadline');
    server.calls[3].resolve(jsonResponse(200, V4_PAGE));
    await page;
    assert.equal(settled.error, undefined, 'the queued read that answered inside its deadline succeeds');
    assert.equal(settled.value.turns.length, 1);
  } finally {
    restore();
  }
});

test('a dispatched _fetchConversationPage past 20 000 ms yields CTM_CONVERSATION_HISTORY_TIMEOUT', async () => {
  const clock = makeClock();
  const server = recordingFetch();
  const restore = withGlobalNet(clock, server.fetchImpl);
  try {
    const page = StreamView._fetchConversationPage('sess-timeout', {});
    let failure = null;
    page.catch((error) => { failure = error; });
    await tick();
    assert.equal(server.calls.length, 1, 'the read is dispatched immediately');
    assert.ok(clock.armed.includes(20000), 'the bulk deadline is the 20 000 ms default');

    clock.advance(19999);
    await tick();
    assert.equal(failure, null, 'not yet timed out 19 999 ms after dispatch');
    clock.advance(1);
    await page.catch(() => {});
    assert.ok(failure, 'the deadline fires');
    assert.equal(failure.code, 'CTM_CONVERSATION_HISTORY_TIMEOUT',
      'a bulk TimeoutError keeps the code today\'s call-time timer produced');
  } finally {
    restore();
  }
});

// ---------------------------------------------------------------------------
// history-page-fetch and the Memda history lane
// ---------------------------------------------------------------------------

const HistoryPageFetch = require('../public/js/history-page-fetch');

function transcriptController() {
  return {
    active: true,
    requestCount: 0,
    cfg: { pageRows: 60 },
    _transcriptAborters: new Map(),
    _aborters: new Set(),
    _transcriptUrl: () => '/api/history-window?session_id=s1&maxRows=60&direction=older',
    sendDiag() {},
  };
}

test('fetchTranscriptPage routes through CTMNet.bulk at 15 000 ms (dispatch-armed, no call-time timer)', async () => {
  const clock = makeClock();
  const server = recordingFetch();
  const previousSeam = globalThis.HistoryAppSeam;
  globalThis.HistoryAppSeam = { applyTranscriptWindowBody: () => ({ ok: true, rows: 5, bytes: 42 }) };
  const restore = withGlobalNet(clock, server.fetchImpl);
  try {
    const c = transcriptController();
    const promise = HistoryPageFetch.fetchTranscriptPage(c, 0, null, 'older', {});
    assert.equal(server.calls.length, 1, 'the page read is dispatched');
    assert.equal(server.calls[0].url, '/api/history-window?session_id=s1&maxRows=60&direction=older');
    assert.deepEqual(clock.armed, [15000],
      'exactly one 15 000 ms deadline: the scheduler\'s dispatch-armed timer, never a call-time one');
    server.calls[0].resolve(jsonResponse(200, { ok: true }));
    const outcome = await promise;
    assert.equal(outcome.ok, true);
    assert.equal(outcome.rows, 5);
  } finally {
    restore();
    if (previousSeam === undefined) delete globalThis.HistoryAppSeam;
    else globalThis.HistoryAppSeam = previousSeam;
  }
});

// The Memda history lane's HTTP fallback is an internal closure, so it is driven through the
// module's own public wire path: a dropped websocket send falls through to the HTTP fetch.
function loadMemdaClient(options) {
  const files = [
    '../public/js/memda-history-request-registry.js',
    '../public/js/memda-history-operation-controller.js',
    '../public/js/memda-session-runtime-helpers.js',
    '../public/js/memda-session.js',
  ];
  const codes = files.map((file) => fs.readFileSync(path.join(__dirname, file), 'utf8'));
  const state = { sessions: new Map(), activeTab: null };
  const listeners = new Map();
  const timers = new Map();
  const fetched = [];
  let nextTimerId = 1;
  const sandbox = {
    window: {
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      addEventListener(type, handler) { listeners.set(type, handler); },
      confirm: () => true,
      CTM_MEMDA_HISTORY_HTTP_FALLBACK: true,
      CTMPromptOutbox: null,
    },
    document: {
      visibilityState: 'visible',
      addEventListener(type, handler) { listeners.set(type, handler); },
      getElementById: () => null,
    },
    navigator: { clipboard: {}, platform: 'MacIntel' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout(callback, delay) { const id = nextTimerId; nextTimerId += 1; timers.set(id, { callback, delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    fetch: (url, init) => { fetched.push({ url: url, init: init }); return new Promise(() => {}); },
    send() { return false; },
    toast() {},
    state: state,
    escHtml: (value) => value,
    DOMPurify: { sanitize: (value) => value },
    console: console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  sandbox.Date = class FixtureDate extends Date {
    constructor(...args) { super(...(args.length ? args : [1700000000000])); }
    static now() { return 1700000000000; }
  };
  vm.createContext(sandbox);
  for (const code of codes) vm.runInContext(code, sandbox);
  return { api: sandbox.window.MemdaSession, window: sandbox.window, sandbox: sandbox, fetched: fetched };
}

// `send()` returning false makes requestHistory fail its websocket operation synchronously and
// fall through to the history HTTP fallback — the lane under test.
function driveMemdaHistoryFallback(client) {
  const id = 'memda-history-lane';
  client.sandbox.state.sessions.set(id, { id: id, meta: { type: 'memda' } });
  const sent = client.api.requestHistory(id, 'wp5-lane', { force: true, watermark: false });
  assert.equal(sent, false, 'the dropped websocket send reaches the HTTP fallback');
}

test('the Memda history lane routes through CTMNet.bulk at 15 000 ms', () => {
  const clock = makeClock();
  const server = recordingFetch();
  const client = loadMemdaClient();
  client.window.CTMNet = scheduler(clock, server.fetchImpl);
  driveMemdaHistoryFallback(client);

  assert.equal(client.fetched.length, 0, 'the plain page fetch was not used');
  assert.equal(server.calls.length, 1, 'the history read went through the scheduler');
  assert.equal(String(server.calls[0].url).startsWith('/api/session/messages?'), true);
  assert.deepEqual(clock.armed, [15000], 'the scheduler armed the history lane deadline at 15 000 ms');
});

// ---------------------------------------------------------------------------
// No CTMNet global: every routed caller is the plain fetch it always was
// ---------------------------------------------------------------------------

test('index.html loadSessionPrompts uses the plain page fetch when no CTMNet is installed', async () => {
  const clock = makeClock();
  const urls = [];
  const sandbox = promptReadSandbox({
    sessions: ['s0'], clock: clock, fetchImpl: null,
    pageFetch: (url) => { urls.push(url); return Promise.resolve(jsonResponse(200, [{ id: 'p' }])); },
  });
  const prompts = await vm.runInContext(`loadSessionPrompts('s0')`, sandbox);
  assert.equal(urls.length, 1, 'the read used the page fetch');
  assert.equal(urls[0], '/api/session-prompts?session_id=s0&token=tok', 'the request is byte-identical');
  assert.equal(prompts.length, 1, 'the response body is returned unchanged');
  assert.equal(clock.armed.length, 0, 'the fallback arms no scheduler deadline');
});

test('_fetchConversationPage keeps its call-time timer and timeout code with no CTMNet', async () => {
  const clock = makeClock();
  const previousSetTimeout = globalThis.setTimeout;
  const previousFetch = globalThis.fetch;
  const restore = withGlobalNet(clock, null);
  globalThis.setTimeout = clock.setTimeoutImpl;
  globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
    if (init && init.signal) {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }
  });
  try {
    const page = StreamView._fetchConversationPage('sess-fallback', { timeoutMs: 40 });
    let failure = null;
    page.catch((error) => { failure = error; });
    await tick();
    assert.deepEqual(clock.armed, [40], 'the fallback arms its own call-time deadline');
    clock.advance(40);
    await page.catch(() => {});
    assert.ok(failure);
    assert.equal(failure.code, 'CTM_CONVERSATION_HISTORY_TIMEOUT');
  } finally {
    globalThis.setTimeout = previousSetTimeout;
    globalThis.fetch = previousFetch;
    restore();
  }
});

test('fetchTranscriptPage keeps its call-time timer and plain fetch with no CTMNet', async () => {
  const clock = makeClock();
  const previousSetTimeout = globalThis.setTimeout;
  const previousFetch = globalThis.fetch;
  const previousSeam = globalThis.HistoryAppSeam;
  globalThis.HistoryAppSeam = { applyTranscriptWindowBody: () => ({ ok: true, rows: 1, bytes: 2 }) };
  const restore = withGlobalNet(clock, null);
  globalThis.setTimeout = clock.setTimeoutImpl;
  const fetches = [];
  globalThis.fetch = (url, init) => {
    fetches.push({ url: url, init: init });
    return Promise.resolve(jsonResponse(200, { ok: true }));
  };
  try {
    const c = transcriptController();
    const outcome = await HistoryPageFetch.fetchTranscriptPage(c, 0, null, 'older', {});
    assert.equal(fetches.length, 1, 'the page fetch is used');
    assert.equal(fetches[0].url, '/api/history-window?session_id=s1&maxRows=60&direction=older');
    assert.equal(fetches[0].init.credentials, 'same-origin');
    assert.ok(fetches[0].init.signal, 'the caller abort signal still rides the request');
    assert.equal(outcome.ok, true);
    assert.equal(clock.armed.filter((delay) => delay === 15000).length, 1,
      'exactly one 15 000 ms timer: the fallback\'s own call-time deadline');
  } finally {
    globalThis.setTimeout = previousSetTimeout;
    globalThis.fetch = previousFetch;
    if (previousSeam === undefined) delete globalThis.HistoryAppSeam;
    else globalThis.HistoryAppSeam = previousSeam;
    restore();
  }
});

test('the Memda history lane uses the plain page fetch when no CTMNet is installed', () => {
  const client = loadMemdaClient();
  driveMemdaHistoryFallback(client);
  assert.equal(client.fetched.length, 1, 'the history read used the plain page fetch');
  assert.equal(String(client.fetched[0].url).startsWith('/api/session/messages?'), true);
  assert.equal(client.window.CTMNet, undefined, 'no scheduler was installed');
});

// The identity read, prompt submit and owner actions are the CRITICAL class: they stay on
// the raw fetch. This pins the boundary that must not be crossed.
test('the identity-read module is not routed through CTMNet', () => {
  const source = fs.readFileSync(path.join(ROOT, 'public', 'js', 'private-state-scope.js'), 'utf8');
  assert.equal(/CTMNet/.test(source), false, 'identity reads stay on the raw fetch');
});
