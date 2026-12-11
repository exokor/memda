'use strict';
const S = require('../state');



// A response double with the lifecycle a real ServerResponse has: an EventEmitter that records the
// write and flips `writableEnded`, so a delivery verdict derived from the lifecycle is exercised
// against a response that CAN report one — instead of a fake with no lifecycle at all. The lifecycle
// EVENTS are emitted by the test itself, never invented here: a recorder that silently finished on
// `end()` could not model "the socket died before the response was flushed", which is exactly the
// case the delivery ledger has to get right.
function responseRecorder() {
  let resolveEnded;
  const ended = new Promise((resolve) => { resolveEnded = resolve; });
  const res = new S.EventEmitter();
  res.status = 0;
  res.headers = null;
  res.body = '';
  res.ended = ended;
  res.writableEnded = false;
  res.destroyed = false;
  res.writeHead = function writeHead(status, headers) {
    this.status = status;
    this.headers = headers || null;
    return this;
  };
  res.end = function end(body) {
    this.body = String(body || '');
    this.writableEnded = true;
    resolveEnded();
    return this;
  };
  return res;
}

function request(method = 'POST') {
  const req = new S.EventEmitter();
  req.method = method;
  req.destroyed = false;
  req.destroy = () => { req.destroyed = true; };
  return req;
}

function baseDeps(overrides = {}) {
  return {
    sendLivez: (res) => res.writeHead(200).end('live'),
    sendReadyz: (res) => res.writeHead(200).end('ready'),
    isLocalhost: () => true,
    telemetryReceiver: {
      handleLogs: (req, res) => res.writeHead(202).end(JSON.stringify(req.body)),
      hookClaude: () => {},
      hookCodexStop: () => {},
      hookGemini: () => {},
      hookOpencode: () => {},
      hookCursor: () => {},
    },
    observeHookCwd: () => {},
    ...overrides,
  };
}

// ── memory broker ──────
// CTM's bounded memory broker, the two routes it feeds, and the hook notice they ride out on. Every
// test drives the clock by hand and injects its own recall/resolver: no sleeps, no timing
// thresholds, and no Memda process or MCP tool is required for any of it.

// A clock the test advances itself (no sleeps, no timing thresholds). `pending()` is what
// proves the broker cleaned up its own deadline timer instead of leaking one per turn.
function fakeClock(start = 1_000_000) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) { seq += 1; timers.set(seq, { fn, at: now + ms }); return seq; },
    clearTimeout(id) { timers.delete(id); },
    pending: () => timers.size,
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now) { timers.delete(id); timer.fn(); }
      }
    },
  };
}

// The claim a caller makes; the TRUSTED identity the broker resolves from CTM session state is
// `identity()`. They agree unless a test says otherwise.
function claim(overrides = {}) {
  return {
    ctm_session_id: 'sess-1',
    provider_session_id: 'prov-1',
    process_generation: 7,
    client: 'claude',
    prompt: 'what did we decide about the commit gate?',
    ...overrides,
  };
}

function identity(overrides = {}) {
  return {
    session_id: 'sess-1',
    provider_session_id: 'prov-1',
    repository_id: '/repo/ctm',
    process_generation: 7,
    client: 'claude',
    ...overrides,
  };
}

// A session object in the shape lib/api/agent-memory.js reads (lib/telemetry-receiver.js fields).
function claudeSession(overrides = {}) {
  return { id: 'sess-1', cmd: 'claude', sessionToken: 'prov-1', _modelProcessGeneration: 7, ...overrides };
}

// The runtime bearer is resolved from the ENV on every request, so one test owns the token for the
// duration of one call and restores every alias afterwards (hygiene: never leave process.env set).
async function withRuntimeToken(token, fn) {
  const keys = ['CTM_TOKEN', 'MEMDA_CTM_TOKEN', 'CTM_API_TOKEN'];
  const saved = keys.map((key) => [key, process.env[key]]);
  for (const key of keys) delete process.env[key];
  if (token) process.env.CTM_TOKEN = token;
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// A request whose body is delivered synchronously, in one chunk, by `send()` — the same shape
// collectJsonBody / readJsonBody see from a real client.
function jsonRequest(body, headers = {}) {
  const req = request();
  req.headers = headers;
  req.send = () => {
    if (body !== undefined) req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
    req.emit('end');
  };
  return req;
}

// A response that is BOTH the socket recorder and an EventEmitter, so a test can drive the exact
// `finish` / `close` / `error` ordering the delivery ledger is derived from.
function socketResponse() {
  return responseRecorder();
}
exports.responseRecorder = responseRecorder;
exports.request = request;
exports.baseDeps = baseDeps;
exports.fakeClock = fakeClock;
exports.claim = claim;
exports.identity = identity;
exports.claudeSession = claudeSession;
exports.withRuntimeToken = withRuntimeToken;
exports.jsonRequest = jsonRequest;
exports.socketResponse = socketResponse;
