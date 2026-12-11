'use strict';

// The hub-replica READ-ONLY fallback a refused
// mirror-session transcript read is answered with, unit half.
//
// The defect: a box (box-alpha) was asleep/off-LAN and the hub refused its mirrored session read with a
// bare 503 `machine_unreachable`; the page showed a red banner over an EMPTY transcript, saying nothing
// about when the box last answered, which path the hub looked on, or that the hub holds a saved copy.
//
// The change: the SAME 503 body gains the reach facts (`since`/`last_error`/`path`/`hint`) on every
// refusal, and `cached` — the hub's last copy, marked `served_from:'hub_replica'` with an `as_of` — on
// a cached-read route when the hub actually holds rows. A WRITE route keeps today's refusal byte-for-byte
// (`cached` absent). The replica read is INJECTED, so this file binds no port, opens no db and reads no
// wall clock — the same hermetic shape as tests/remote-session-messages-forward.test.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Writable, Readable } = require('node:stream');

const forward = require('../lib/remote-session-forward');
const cachedRead = require('../lib/remote-session-cached-read');

const SESSION_ID = 'box-session-boxalpha';
const BOX_ID = 'box-instance-boxalpha';
const BOX_NAME = 'box-alpha';
const BOX_URL = 'http://127.0.0.1:9';
const PEER_HEADERS = Object.freeze({ Authorization: 'Bearer peer-token', 'X-CTM-Sync-Peer': 'ctm-hub' });
const SINCE_MS = Date.UTC(2026, 10, 24, 18, 8, 0); // the last transition of the interval under test
const MIRROR = Object.freeze({ machineInstanceId: BOX_ID, machineName: BOX_NAME, health: 'unreachable', source: 'catalog', at: 0 });

// ---------------------------------------------------------------------------------------------
// Harness — no sockets, no timers, no wall clock
// ---------------------------------------------------------------------------------------------

class CaptureResponse extends Writable {
  constructor() {
    super();
    this.status = null;
    this.headers = null;
    this.chunks = [];
  }
  writeHead(status, headers) {
    this.status = status;
    this.headers = headers || {};
    this.headersSent = true;
    return this;
  }
  _write(chunk, _encoding, callback) {
    this.chunks.push(Buffer.from(chunk));
    callback();
  }
  get body() {
    return Buffer.concat(this.chunks);
  }
  json() {
    return JSON.parse(this.body.toString('utf8'));
  }
}

function fakeRequest(method = 'GET', headers = {}) {
  const req = new Readable({ read() {} });
  req.method = method;
  req.headers = headers;
  req.complete = true;
  return req;
}

function timerHarness() {
  let seq = 0;
  const timers = new Map();
  return {
    setTimeoutFn: (fn, ms) => { const id = ++seq; timers.set(id, { fn, ms }); return id; },
    clearTimeoutFn: (id) => { timers.delete(id); },
    pending: () => [...timers.values()].map((t) => t.ms),
    fireAll: () => { for (const [id, timer] of [...timers.entries()]) { timers.delete(id); timer.fn(); } },
  };
}

/** The registry view row the hub holds for the down box: it already said `unreachable`, so the hub dialled NOTHING. */
function downMachine() {
  return {
    instanceId: BOX_ID,
    displayName: BOX_NAME,
    url: BOX_URL,
    health: 'unreachable',
    enabled: true,
    lastAttemptAt: SINCE_MS,
    lastProbeCode: 'machine_tls_handshake_timeout',
    lastProbePath: { kind: 'local_network', url: BOX_URL, checkedAt: SINCE_MS },
  };
}

/** The hub's own saved copy: two rows with their own timestamps. */
function replicaReader() {
  return () => ({
    as_of_ms: Date.UTC(2026, 10, 24, 17, 58, 0),
    messages: [
      { role: 'user', text: 'run the tests', created_at_ms: Date.UTC(2026, 10, 24, 17, 50, 0) },
      { role: 'assistant', text: 'all green', created_at_ms: Date.UTC(2026, 10, 24, 17, 58, 0) },
    ],
  });
}

function hubDeps({ machine, mirror = MIRROR, readReplicaTranscript } = {}) {
  return {
    catalog: {
      getMirrorSessionMachine: (sessionId) => (sessionId === SESSION_ID ? mirror : null),
      machineRowForMirror: () => machine,
    },
    buildPeerControlHeaders: () => PEER_HEADERS,
    fetchImpl: () => Promise.reject(new Error('a refused read must never dial')),
    env: {},
    readReplicaTranscript,
    setTimeoutFn: timerHarness().setTimeoutFn,
    clearTimeoutFn: () => {},
  };
}

async function read(pathname, deps, { method = 'GET', sessionId = SESSION_ID } = {}) {
  const res = new CaptureResponse();
  const req = fakeRequest(method, { Authorization: 'Bearer hub-device-token' });
  const url = new URL(pathname, 'http://hub.test');
  const handled = await forward.serveMirrorOrLocal(req, res, url, sessionId, () => 'local', deps);
  return { handled, res };
}

// ---------------------------------------------------------------------------------------------
// The pure predicate / facts
// ---------------------------------------------------------------------------------------------

test('the cached-read route set is exactly the two transcript reads', () => {
  assert.equal(cachedRead.isCachedReadRoute('GET', '/api/session/messages'), true);
  assert.equal(cachedRead.isCachedReadRoute('GET', '/api/session/prompts'), true);
  assert.equal(cachedRead.isCachedReadRoute('POST', '/api/session/messages'), false, 'a write never serves a cache');
  assert.equal(cachedRead.isCachedReadRoute('GET', '/api/sessions/m-1/image-drafts'), false);
  assert.equal(cachedRead.isCachedReadRoute('GET', '/api/sessions/m-1/images/a.png'), false);
});

test('reach facts are read off the machine row (registry verdict ⇒ health_probe path)', () => {
  const facts = cachedRead.reachFacts(downMachine());
  assert.equal(facts.path, 'health_probe', 'the registry said unreachable, so no dial path is invented');
  assert.equal(facts.last_error, 'machine_tls_handshake_timeout');
  assert.equal(facts.since, new Date(SINCE_MS).toISOString());
  assert.match(facts.hint, /box-alpha has not answered since .*TLS handshake timed out/);
});

test('a dialled failure reports the dial path, not health_probe', () => {
  const facts = cachedRead.reachFacts({ displayName: BOX_NAME, lastProbePath: { kind: 'reach' } }, { dialCode: 'timeout', dialled: true });
  assert.equal(facts.path, 'link');
  assert.equal(facts.last_error, 'timeout');
});

// ---------------------------------------------------------------------------------------------
// The refusal body the forwarder writes
// ---------------------------------------------------------------------------------------------

test('an unreachable box read carries the reach facts AND the hub-replica transcript', async () => {
  const deps = hubDeps({ machine: downMachine(), readReplicaTranscript: replicaReader() });
  const { res } = await read('/api/session/messages?id=' + SESSION_ID, deps);
  assert.equal(res.status, 503, 'the refusal is answered here (503), never by a local handler');
  const body = res.json();
  assert.equal(body.code, 'machine_unreachable');
  assert.equal(body.machineName, BOX_NAME);
  assert.equal(res.headers['Retry-After'], '2');
  // reach facts
  assert.equal(body.since, new Date(SINCE_MS).toISOString());
  assert.equal(body.last_error, 'machine_tls_handshake_timeout');
  assert.equal(body.path, 'health_probe');
  assert.ok(body.hint && typeof body.hint === 'string', 'a plain-words hint is present');
  // the cached copy is clearly marked
  assert.ok(body.cached, 'the hub-replica copy rides the refusal');
  assert.equal(body.cached.served_from, 'hub_replica');
  assert.equal(body.cached.machine, BOX_ID);
  assert.equal(body.cached.machineName, BOX_NAME);
  assert.equal(body.cached.as_of, new Date(Date.UTC(2026, 10, 24, 17, 58, 0)).toISOString());
  assert.deepEqual(body.cached.messages.map((m) => m.text), ['run the tests', 'all green']);
});

test('with NO replica on the hub the refusal still carries the facts and says nothing was saved', async () => {
  const deps = hubDeps({ machine: downMachine(), readReplicaTranscript: () => null });
  const { res } = await read('/api/session/messages?id=' + SESSION_ID, deps);
  const body = res.json();
  assert.equal(body.code, 'machine_unreachable');
  assert.equal(body.since, new Date(SINCE_MS).toISOString());
  assert.equal(body.last_error, 'machine_tls_handshake_timeout');
  assert.equal(body.path, 'health_probe');
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'cached'), false, 'no saved copy ⇒ no cached field at all');
});

test('a RESTARTING box is refused with its own code and still serves the cached copy', async () => {
  const machine = { ...downMachine(), health: 'restarting' };
  const deps = hubDeps({ machine, readReplicaTranscript: replicaReader() });
  const { res } = await read('/api/session/messages?id=' + SESSION_ID, deps);
  const body = res.json();
  assert.equal(body.code, 'machine_restarting');
  assert.ok(body.cached, 'a restarting box is coming back — showing the saved copy is still the honest answer');
});

test('a WRITE route keeps today\'s refusal — no cached field, ever', async () => {
  const deps = hubDeps({ machine: downMachine(), readReplicaTranscript: () => { throw new Error('must not be read for a write'); } });
  const { res } = await read('/api/sessions/' + SESSION_ID + '/image-refs', deps, { method: 'POST' });
  assert.equal(res.status, 503);
  const body = res.json();
  assert.equal(body.code, 'machine_unreachable');
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'cached'), false);
  // the reach facts are still there — a write refusal is just as honest about why.
  assert.equal(body.path, 'health_probe');
  assert.equal(body.last_error, 'machine_tls_handshake_timeout');
});

test('the phone History read is a cached-read route too (its id rides ?id=)', async () => {
  const deps = hubDeps({ machine: downMachine(), readReplicaTranscript: replicaReader() });
  const { res } = await read('/api/session/prompts?id=' + SESSION_ID, deps);
  const body = res.json();
  assert.ok(body.cached, 'the ?id= sibling read serves the same copy');
  assert.equal(body.cached.messages.length, 2);
});

test('a non-transcript forwarded read (an image) is refused with facts but no transcript block', async () => {
  const deps = hubDeps({ machine: downMachine(), readReplicaTranscript: () => { throw new Error('not a transcript route'); } });
  const { res } = await read('/api/sessions/' + SESSION_ID + '/images/a.png', deps);
  const body = res.json();
  assert.equal(body.code, 'machine_unreachable');
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'cached'), false);
});

test('readCachedTranscript never throws — a faulting reader is no cache', () => {
  const result = cachedRead.readCachedTranscript({ sessionId: SESSION_ID, mirror: MIRROR, deps: { readReplicaTranscript: () => { throw new Error('boom'); } } });
  assert.equal(result, null);
});

// ---------------------------------------------------------------------------------------------
// `as_of` is computed off the REAL row shape (ISO `timestamp`, no `created_at_ms`)
// ---------------------------------------------------------------------------------------------

/** Rows exactly as lib/session-messages-page.js `_v2RowToMessage` publishes them: an ISO
 *  `timestamp`, NO numeric `created_at_ms`. The old inline reduce read only the numeric fields and
 *  therefore produced `as_of = ''` in production (the observed bug). */
function realV2Row(iso, extra = {}) {
  return {
    historyIndex: 0,
    messageIndex: 0,
    role: 'user',
    kind: 'user_prompt',
    provenance: 'human',
    text: 'x',
    timestamp: iso,
    stableKey: 'sk-' + iso,
    recordKey: 'conversation-v2:sk-' + iso,
    turnId: 'turn-1',
    durableV2: true,
    metadata: { turnId: 'turn-1' },
    ...extra,
  };
}

test('asOfMs reads the ISO `timestamp` of a real _v2RowToMessage row (no created_at_ms)', () => {
  const newest = Date.UTC(2026, 10, 24, 17, 58, 0);
  const messages = [
    realV2Row('2026-11-24T17:50:00.000Z'),
    realV2Row('2026-11-24T17:58:00.000Z', { role: 'assistant', kind: 'assistant_message' }),
  ];
  assert.equal(cachedRead.asOfMs(messages), newest, 'the NEWEST ISO stamp is returned, in ms');
  // The old inline reduce read created_at_ms|createdAtMs|ts only — this shape has none, so it gave 0.
  assert.notEqual(cachedRead.asOfMs(messages), 0, 'before the fix this was 0 and `as_of` was empty');
});

test('asOfMs still prefers the numeric fields, and is total on missing/garbage input', () => {
  assert.equal(cachedRead.asOfMs([]), 0, 'no rows ⇒ 0');
  assert.equal(cachedRead.asOfMs(null), 0, 'a non-array ⇒ 0');
  assert.equal(cachedRead.asOfMs([realV2Row('not-a-date')]), 0, 'a garbage timestamp ⇒ 0');
  assert.equal(cachedRead.asOfMs([realV2Row('')]), 0, 'an empty timestamp ⇒ 0');
  assert.equal(cachedRead.asOfMs([{ timestamp: '2026-11-24T17:58:00.000Z' }, { created_at_ms: 1 }, null]), Date.parse('2026-11-24T17:58:00.000Z'), 'never throws on a null row; picks the newest parseable stamp');
  assert.equal(cachedRead.asOfMs([{ created_at_ms: Date.UTC(2026, 10, 24, 18, 0, 0) }]), Date.UTC(2026, 10, 24, 18, 0, 0), 'a numeric row is still read');
});

test('getMessagesRecent maps real v2 rows, and asOfMs of that output is non-zero', () => {
  // _useV2History(d) === _hasV2Table(d): it is "SELECT 1 FROM sqlite_master …".get() being truthy.
  // A tiny fake `d` (same `prepare()` for both queries) proves the shape the production read path
  // actually returns, with no live DB and no port.
  const rows = [
    { stable_key: 's1', turn_id: 't1', kind: 'user_prompt', provenance: 'human', text: 'run the tests', provider: 'anthropic', model: 'm', created_at_ms: Date.UTC(2026, 10, 24, 17, 50, 0), position_key: 'a' },
    { stable_key: 's2', turn_id: 't1', kind: 'assistant_message', provenance: 'agent', text: 'all green', provider: 'anthropic', model: 'm', created_at_ms: Date.UTC(2026, 10, 24, 17, 58, 0), position_key: 'b' },
  ];
  const fakeD = { prepare: () => ({ get: () => ({ n: 1 }), all: () => rows }) };
  const page = require('../lib/session-messages-page').getMessagesRecent(fakeD, { sessionId: SESSION_ID, limit: 50 });
  assert.equal(page.messages.length, 2);
  assert.equal(page.messages[0].created_at_ms, undefined, 'the mapped row carries NO created_at_ms');
  assert.equal(cachedRead.asOfMs(page.messages), Date.UTC(2026, 10, 24, 17, 58, 0), 'asOfMs reads the mapped ISO timestamps');
});

// ---------------------------------------------------------------------------------------------
// reachPath never invents a path it did not dial
// ---------------------------------------------------------------------------------------------

test('reachPath is `unknown` for other/unknown/missing/garbage kinds when dialled', () => {
  for (const kind of ['other', 'unknown', undefined, '', 'a-nonsense-kind']) {
    const machine = kind === undefined ? {} : { lastProbePath: { kind } };
    assert.equal(cachedRead.reachPath(machine, { dialCode: 'timeout', dialled: true }), 'unknown', `kind=${JSON.stringify(kind)} is not a path we know`);
  }
  // The known kinds still map.
  assert.equal(cachedRead.reachPath({ lastProbePath: { kind: 'local_network' } }, { dialCode: 'timeout', dialled: true }), 'lan');
  // No dial AND no code ⇒ the registry's standing verdict, never a fabricated dial path.
  assert.equal(cachedRead.reachPath({ lastProbePath: { kind: 'local_network' } }), 'health_probe');
});
