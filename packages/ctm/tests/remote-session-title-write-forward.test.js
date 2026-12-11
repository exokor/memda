'use strict';

// The hub-side half of "a rename or star of a BOX-owned session is the
// BOX's write".
//
// Hermetic by construction: lib/remote-machine-catalog.js is driven with an injected machine
// registry, an injected mirror lookup and an injected proxy, so this file never loads db.js,
// server.js or a real socket, and never touches the network.
//
// What is pinned here:
//   * A mirror-claimed rename forwards ONCE to the box's own /api/sessions/rename, POST,
//            the caller's JSON body re-serialized, and `?token=` is NOT dialled to the box;
//   * The same for POST /api/session/star ({ id, starred });
//   * A local (hub Map) or unclaimed id returns false and makes NO proxy call — the caller
//            keeps its byte-identical local path;
//   * An unreachable box (or a missing peer proxy) writes the existing _forwardTarget 503
//            `machine_unreachable` and makes NO proxy call — never a local fallback;
//   * The three hub writers (apiRenameSession, apiSessionStar, WS handleRename) hand the
//            mirror-claimed id to the forwarder BEFORE any local write, and the WS rename returns
//            without a write, an echo or a broadcast.
//
// The last bullet is a SOURCE-ORDER assertion rather than a booted-server test: server.js is a boot script
// (nothing in this repo requires it), so the narrow seam the brief allows is the house idiom used by
// tests/session-title-mirror.test.js — read server.js and assert the guard's position inside the
// function body. Chosen deliberately; the acceptance criterion is a control-flow ORDER, and a
// source scan proves exactly that.
//
// Tier: UNIT, pure — no DB, no server boot, no port, no PTY.

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const catalog = require('../lib/remote-machine-catalog');

const BOX = 'ctm-box-check-1';
const BOX_NAME = 'Laptop A';
const BOX_URL = 'http://127.0.0.1:9';
const MIRROR_ID = '5e55e3fc-mirror-id';

// ---------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------

/** The smallest http.ServerResponse the forwarders touch (writeHead/end/headersSent). */
function fakeRes() {
  return {
    headersSent: false,
    status: null,
    headers: null,
    body: null,
    writeHead(status, headers) { this.status = status; this.headers = headers || {}; this.headersSent = true; return this; },
    end(body) { this.body = body; this.headersSent = true; return this; },
  };
}

/**
 * The injectable catalog surface every forwarder reads: the machine registry, the in-process
 * mirror lookup (lib/remote-machine-create.js's `_mirrorSessions`), and the HTTP proxy. Mirrors the
 * deps shape tests/remote-machine-link.test.js uses for the link's mirror lookup.
 */
function makeDeps(overrides = {}) {
  const calls = [];
  const deps = {
    env: {},
    now: () => 1_000_000,
    localSession: () => null,
    localMirror: null,
    registry: {
      registryRevision: () => 1,
      listMachines: () => ({
        machines: [{
          instanceId: BOX, displayName: BOX_NAME, url: BOX_URL, enabled: true, health: 'reachable',
        }],
      }),
    },
    create: { getLocalMirrorSession: (id) => (id === MIRROR_ID ? { machineInstanceId: BOX, at: 5 } : null) },
    proxy: {
      forwardMachineHttp: async (args) => {
        calls.push(args);
        return { ok: true, status: 200, text: JSON.stringify({ ok: true, forwarded: true }), contentType: 'application/json' };
      },
    },
    log: { warn() {} },
    ...overrides,
  };
  return { deps, calls };
}

before(() => catalog._resetForTests());
after(() => catalog._resetForTests());
beforeEach(() => catalog._resetForTests());

// ---------------------------------------------------------------------------------------------
// The rename forward
// ---------------------------------------------------------------------------------------------

describe('a rename of a BOX-owned session is forwarded to the box, never written here', () => {
  test('POST /api/sessions/rename forwards once with the caller body; ?token= is not dialled', async () => {
    const { deps, calls } = makeDeps();
    const req = { method: 'POST', url: '/api/sessions/rename?token=hub-device-token' };
    const res = fakeRes();

    const handled = await catalog.forwardSessionTitleWrite(req, res, { sessionId: MIRROR_ID, title: 'machine filter' }, deps);

    assert.equal(handled, true, 'the request was answered here (do NOT run the local handler)');
    assert.equal(calls.length, 1, 'exactly one box call per gesture');
    assert.equal(calls[0].pathname, '/api/sessions/rename', 'the box s own same route');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].search, '', 'never the hub s query string — the peer bearer is the auth');
    assert.equal(calls[0].body, JSON.stringify({ sessionId: MIRROR_ID, title: 'machine filter' }),
      'the caller s parsed body crosses byte-for-byte');
    assert.ok(!calls[0].body.includes('hub-device-token'), 'the hub s own ?token= must never reach the box');
    assert.equal(calls[0].machine.instanceId, BOX, 'dialled to the owning registry row');
    assert.equal(calls[0].machine.url, BOX_URL);
    // The box s own answer is relayed verbatim through _relayBoxAnswer.
    assert.equal(res.status, 200);
    assert.equal(res.body, JSON.stringify({ ok: true, forwarded: true }));
  });

  test('the box s non-200 answer is relayed verbatim (no local fallback, no re-write)', async () => {
    const { deps } = makeDeps({
      proxy: { forwardMachineHttp: async () => ({ ok: true, status: 403, text: '{"error":"insufficient_scope"}', contentType: 'application/json' }) },
    });
    const res = fakeRes();
    const handled = await catalog.forwardSessionTitleWrite(
      { method: 'POST', url: '/api/sessions/rename' }, res, { sessionId: MIRROR_ID, title: 'x' }, deps);

    assert.equal(handled, true);
    assert.equal(res.status, 403, 'the box s status crosses unchanged');
    assert.equal(res.body, '{"error":"insufficient_scope"}');
  });
});

// ---------------------------------------------------------------------------------------------
// The star forward
// ---------------------------------------------------------------------------------------------

describe('a star of a BOX-owned session is forwarded to the box, never written here', () => {
  test('POST /api/session/star forwards once with { id, starred }', async () => {
    const { deps, calls } = makeDeps();
    const res = fakeRes();

    const handled = await catalog.forwardSessionTitleWrite(
      { method: 'POST', url: '/api/session/star' }, res, { id: MIRROR_ID, starred: true }, deps);

    assert.equal(handled, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].pathname, '/api/session/star', 'the box s own same route');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].search, '');
    assert.equal(calls[0].body, JSON.stringify({ id: MIRROR_ID, starred: true }));
    assert.equal(res.status, 200);
  });
});

// ---------------------------------------------------------------------------------------------
// Local and unclaimed ids take the unchanged path
// ---------------------------------------------------------------------------------------------

describe('a local or unclaimed id is NOT forwarded (byte-identical existing path)', () => {
  test('a session this hub holds in its own Map returns false with no proxy call', async () => {
    const { deps, calls } = makeDeps({ localSession: (id) => (id === 'local-1' ? { id: 'local-1' } : null) });
    const res = fakeRes();

    const handled = await catalog.forwardSessionTitleWrite(
      { method: 'POST', url: '/api/sessions/rename' }, res, { sessionId: 'local-1', title: 'n' }, deps);

    assert.equal(handled, false, 'false = run the local handler unchanged');
    assert.equal(calls.length, 0, 'no box call for a local id');
    assert.equal(res.headersSent, false, 'nothing was written here');
  });

  test('an unclaimed id returns false with no proxy call', async () => {
    const { deps, calls } = makeDeps();
    const res = fakeRes();

    const handled = await catalog.forwardSessionTitleWrite(
      { method: 'POST', url: '/api/sessions/rename' }, res, { sessionId: 'nobody-owns-this', title: 'n' }, deps);

    assert.equal(handled, false);
    assert.equal(calls.length, 0);
    assert.equal(res.headersSent, false);
  });

  test('an empty/missing id returns false without consulting the mirror', async () => {
    const { deps, calls } = makeDeps();
    const res = fakeRes();

    assert.equal(await catalog.forwardSessionTitleWrite({ method: 'POST', url: '/api/session/star' }, res, { starred: true }, deps), false);
    assert.equal(calls.length, 0);
    assert.equal(res.headersSent, false);
  });
});

// ---------------------------------------------------------------------------------------------
// Unreachable box / missing peer credential
// ---------------------------------------------------------------------------------------------

describe('the box cannot be reached -> the existing 503 refusal, never a local write', () => {
  test('machine health unreachable writes 503 machine_unreachable and makes no proxy call', async () => {
    const { deps, calls } = makeDeps();
    deps.registry.listMachines = () => ({
      machines: [{ instanceId: BOX, displayName: BOX_NAME, url: BOX_URL, enabled: true, health: 'unreachable' }],
    });
    const res = fakeRes();

    const handled = await catalog.forwardSessionTitleWrite(
      { method: 'POST', url: '/api/sessions/rename' }, res, { sessionId: MIRROR_ID, title: 'n' }, deps);

    assert.equal(handled, true, 'the refusal was written here');
    assert.equal(calls.length, 0, 'never dialled');
    assert.equal(res.status, 503);
    const payload = JSON.parse(res.body);
    assert.equal(payload.code, 'machine_unreachable');
    assert.equal(payload.machine, BOX);
  });

  test('a missing peer proxy (no credential to present) writes 503 machine_unreachable, no local write', async () => {
    const { deps } = makeDeps({ proxy: null });
    const res = fakeRes();

    const handled = await catalog.forwardSessionTitleWrite(
      { method: 'POST', url: '/api/sessions/rename' }, res, { sessionId: MIRROR_ID, title: 'n' }, deps);

    assert.equal(handled, true);
    assert.equal(res.status, 503);
    assert.equal(JSON.parse(res.body).code, 'machine_unreachable');
  });

  test('a failed dial (proxy ok:false) writes 503 and does not re-write locally', async () => {
    const { deps } = makeDeps({
      proxy: { forwardMachineHttp: async () => ({ ok: false, code: 'peer_credential_missing', error: 'no peer token' }) },
    });
    const res = fakeRes();

    const handled = await catalog.forwardSessionTitleWrite(
      { method: 'POST', url: '/api/session/star' }, res, { id: MIRROR_ID, starred: false }, deps);

    assert.equal(handled, true);
    assert.equal(res.status, 503);
    const payload = JSON.parse(res.body);
    assert.equal(payload.code, 'peer_credential_missing');
    assert.equal(payload.machine, BOX);
    // The shared 503 tail also carries a plain-words `message`, naming the machine.
    assert.equal(typeof payload.message, 'string');
    assert.ok(payload.message.includes(BOX_NAME), 'the message names the machine');
    assert.ok(!/\(\d{3}\)|\b5\d\d\b/.test(payload.message), 'never a status code');
  });
});

// ---------------------------------------------------------------------------------------------
// server.js control flow (source-order assertion — see the file header)
// ---------------------------------------------------------------------------------------------

describe('the hub writers hand a mirror id to the forwarder before any local write', () => {
  const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

  function sliceJsFunctionBody(source, signature, label) {
    const start = source.indexOf(signature);
    assert.ok(start >= 0, `${signature} not found in ${label}`);
    const rest = source.slice(start + signature.length);
    const relative = rest.search(/\n(?:async )?function /);
    const end = relative >= 0 ? start + signature.length + relative : start + 4000;
    return source.slice(start, end);
  }

  test('apiRenameSession forwards BEFORE findLiveSessionByAnyId and _persistSessionRenameOnDbOwner', () => {
    const body = sliceJsFunctionBody(serverSource, 'function apiRenameSession(req, res) {', 'server.js');
    const forward = body.indexOf('remoteMachineCatalog.forwardSessionTitleWrite(req, res, { sessionId, title: trimmed })');
    const find = body.indexOf('findLiveSessionByAnyId(sessionId)');
    const persist = body.indexOf('_persistSessionRenameOnDbOwner(sessionId');

    assert.ok(forward >= 0, 'apiRenameSession calls forwardSessionTitleWrite');
    assert.ok(find > forward, 'the forward guard precedes the local Map lookup');
    assert.ok(persist > forward, 'no local title write can run for a mirror id');
    assert.match(body, /if \(await remoteMachineCatalog\.forwardSessionTitleWrite\([^)]*\)\) return;/,
      'it must RETURN on a handled (box-owned) id');
    // A local/unclaimed id falls through to the byte-identical existing path.
    assert.match(body, /res\.end\(JSON\.stringify\(\{ ok: true, title: trimmed \}\)\)/);
  });

  test('apiSessionStar forwards BEFORE dbModule.setSessionStar', () => {
    const body = sliceJsFunctionBody(serverSource, 'function apiSessionStar(req, res) {', 'server.js');
    const forward = body.indexOf('remoteMachineCatalog.forwardSessionTitleWrite(req, res, { id, starred: !!starred })');
    const write = body.indexOf('await dbModule.setSessionStar(id, !!starred)');

    assert.ok(forward >= 0, 'apiSessionStar calls forwardSessionTitleWrite');
    assert.ok(write > forward, 'setSessionStar cannot run for a mirror id');
    assert.match(body, /if \(await remoteMachineCatalog\.forwardSessionTitleWrite\([^)]*\)\) return;/);
  });

  test('WS handleRename returns for a mirror id before any write, echo or broadcast', () => {
    const body = sliceJsFunctionBody(serverSource, 'function handleRename(ws, msg) {', 'server.js');
    const guard = body.indexOf('if (remoteMachineCatalog.getMirrorSessionMachine(id)) return;');
    const find = body.indexOf('findLiveSessionByAnyId(id)');
    const persist = body.indexOf('_persistSessionRenameOnDbOwner(id');
    const echo = body.indexOf("type: 'renamed'");
    const emit = body.indexOf("sessionEvents.emit('session:renamed'");
    const broadcast = body.indexOf('broadcastSessionList(false, { reason: ');

    assert.ok(guard >= 0, 'the mirror guard is present');
    assert.ok(find > guard, 'the guard precedes the local Map lookup');
    assert.ok(persist > guard, 'the guard precedes the local title write');
    assert.ok(echo > guard, 'the guard precedes the `renamed` echo (no reply for a mirror id)');
    assert.ok(emit > guard, 'the guard precedes the sessionEvents emit');
    assert.ok(broadcast > guard, 'the guard precedes the broadcast');
    // A LOCAL id still does all of the above, unchanged.
    assert.match(body, /_wsSend\(ws, JSON\.stringify\(\{ type: 'renamed', id, title: trimmed, label: trimmed \}\)\)/);
  });
});

// ---------------------------------------------------------------------------------------------
// Folded in to keep the test-file count under its ceiling; block-scoped so its names stay its own.
{

// Every dial refusal says why in plain words.
//
//   * `dialFailureMessage(code, machineName, { action })` (lib/remote-machine-catalog-forward.js)
//     is the ONE code -> sentence table. It covers EVERY code lib/dial-outcome.js lists, plus a
//     default, and its text names the machine, says nothing changed and what to try next — with no
//     status code and no transport jargon ("origin", "demoted", "tunnel"). A new dial code fails the
//     coverage test until it gets words.
//   * `_relayBoxAnswer` (the shared 503 tail of every hub->box forward) and the session forwarder's
//     `_refuse` carry that sentence as `message`; `code`/`error`/`machine`/`machineName` are unchanged.
//   * A forward whose dial fails (injected proxy returning { ok:false, code:'machine_origin_demoted' })
//     answers 503 with a message naming the machine.
//
// Hermetic by construction: the catalog is driven with an injected machine registry, mirror lookup
// and proxy, so this file never loads db.js, server.js or a real socket, and never touches the network.
//
// Tier: UNIT, pure — no DB, no server boot, no port, no PTY.

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const catalog = require('../lib/remote-machine-catalog');
const { dialFailureMessage } = require('../lib/remote-machine-catalog-forward');
const { PRE_WIRE_CODES } = require('../lib/dial-outcome');

// A status code leaks in as "(503)" or a bare "5xx" run of digits — neither may ever appear.
const STATUS_LIKE = /\(\d{3}\)|\b5\d\d\b/;
// Jargon the owner must never read.
const JARGON = /\b(origin|demoted|demote|tunnel|socket)\b/i;

const BOX = 'ctm-box-check-1';
const BOX_NAME = 'Laptop A';
const BOX_URL = 'http://127.0.0.1:9';
const MIRROR_LEAD = 'lead-on-box';

// ---------------------------------------------------------------------------------------------
// dialFailureMessage — the code -> words table
// ---------------------------------------------------------------------------------------------

describe('dialFailureMessage: plain words for every dial code', () => {
  test('every lib/dial-outcome code, machine_unreachable, machine_restarting and an unknown code all read well', () => {
    const codes = [...PRE_WIRE_CODES, 'machine_unreachable', 'machine_restarting', 'a_code_from_the_future'];
    assert.ok(codes.length >= 16, 'the dial-outcome table is non-trivial');
    for (const code of codes) {
      const message = dialFailureMessage(code, BOX_NAME);
      assert.equal(typeof message, 'string', `${code}: a sentence`);
      assert.ok(message.trim().length > 0, `${code}: non-empty`);
      assert.ok(message.includes(BOX_NAME), `${code}: names the machine`);
      assert.ok(!STATUS_LIKE.test(message), `${code}: never a status code: ${message}`);
      assert.ok(!JARGON.test(message), `${code}: never transport jargon: ${message}`);
    }
  });

  test('the demoted-direct refusal is its own sentence, not the generic one', () => {
    const demoted = dialFailureMessage('machine_origin_demoted', BOX_NAME);
    const generic = dialFailureMessage('machine_unreachable', BOX_NAME);
    assert.notEqual(demoted, generic, 'a demoted direct attempt reads differently from an unreachable box');
    assert.match(demoted, /direct connection/, 'the sentence names the direct-connection refusal in plain words');
  });

  test('an unknown code falls back to the default sentence', () => {
    assert.equal(dialFailureMessage('nope_not_a_code', BOX_NAME), dialFailureMessage('machine_unreachable', BOX_NAME));
    assert.equal(dialFailureMessage(undefined, BOX_NAME), dialFailureMessage('machine_unreachable', BOX_NAME));
  });

  test('the action verb is threaded through the sentence ("cleared" vs the default "changed")', () => {
    const cleared = dialFailureMessage('machine_unreachable', BOX_NAME, { action: 'cleared' });
    const changed = dialFailureMessage('machine_unreachable', BOX_NAME);
    assert.match(cleared, /Nothing was cleared\./);
    assert.match(changed, /Nothing was changed\./);
    // Defensive: a blank/odd action falls back to "changed" rather than an empty verb.
    assert.match(dialFailureMessage('machine_unreachable', BOX_NAME, { action: '   ' }), /Nothing was changed\./);
  });

  test('an empty machine name still yields a well-formed sentence', () => {
    const message = dialFailureMessage('machine_unreachable', '');
    assert.ok(message.trim().length > 0);
    assert.ok(!STATUS_LIKE.test(message));
    assert.ok(/Nothing was changed\./.test(message));
  });
});

// ---------------------------------------------------------------------------------------------
// The 503 bodies carry the sentence
// ---------------------------------------------------------------------------------------------

/** The smallest http.ServerResponse the forwarders touch (writeHead/end/headersSent). */
function fakeRes() {
  return {
    headersSent: false,
    status: null,
    headers: null,
    body: null,
    writeHead(status, headers) { this.status = status; this.headers = headers || {}; this.headersSent = true; return this; },
    end(body) { this.body = body; this.headersSent = true; return this; },
  };
}

function makeDeps(overrides = {}) {
  const calls = [];
  const deps = {
    env: {},
    now: () => 1_000_000,
    localSession: () => null,
    localMirror: (id) => (id === MIRROR_LEAD ? { machineInstanceId: BOX } : null),
    registry: {
      registryRevision: () => 1,
      listMachines: () => ({ machines: [{ instanceId: BOX, displayName: BOX_NAME, url: BOX_URL, enabled: true, health: 'reachable' }] }),
    },
    proxy: {
      forwardMachineHttp: async (args) => {
        calls.push(args);
        return { ok: false, code: 'machine_origin_demoted' };
      },
    },
    ...overrides,
  };
  return { deps, calls };
}

describe('the hub->box forward writes a plain-words `message` into its 503 body', () => {
  beforeEach(() => catalog._resetForTests());

  test('a failed retire dial (machine_origin_demoted) answers 503, the message names the machine, nothing changed', async () => {
    const { deps, calls } = makeDeps();
    const res = fakeRes();

    const handled = await catalog.forwardWorkersRetireRequest(
      { method: 'POST', url: '/api/sessions/workers/retire' }, res, { lead: MIRROR_LEAD }, deps);

    assert.equal(handled, true, 'the refusal was written here, not run locally');
    assert.equal(calls.length, 1, 'the box was dialled once');
    assert.equal(res.status, 503);
    const payload = JSON.parse(res.body);
    assert.equal(typeof payload.message, 'string');
    assert.ok(payload.message.includes(BOX_NAME), 'the message names the machine');
    assert.ok(!STATUS_LIKE.test(payload.message), `no status code in the message: ${payload.message}`);
    assert.match(payload.message, /Nothing was cleared\./, 'the retire verb is threaded through');
    // The machine-readable fields are unchanged.
    assert.deepEqual(
      { ok: payload.ok, code: payload.code, error: payload.error, machine: payload.machine, machineName: payload.machineName },
      { ok: false, code: 'machine_origin_demoted', error: 'Machine Laptop A is unreachable', machine: BOX, machineName: BOX_NAME },
    );
  });

  test('a failed retire forward logs one operator line naming the route, machine and code', async () => {
    const { deps } = makeDeps();
    const res = fakeRes();
    const warnings = [];
    const original = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      await catalog.forwardWorkersRetireRequest({ method: 'POST', url: '/api/sessions/workers/retire' }, res, { lead: MIRROR_LEAD }, deps);
    } finally {
      console.warn = original;
    }
    assert.deepEqual(warnings, [`[catalog-forward] route=workers-retire machine=${BOX} code=machine_origin_demoted`]);
  });

  test('a dial failure the proxy reports as machine_unreachable also carries a message', async () => {
    const { deps } = makeDeps({
      proxy: { forwardMachineHttp: async () => ({ ok: false, code: 'machine_unreachable', error: 'no peer token' }) },
    });
    const res = fakeRes();
    const handled = await catalog.forwardWorkersRetireRequest(
      { method: 'POST', url: '/api/sessions/workers/retire' }, res, { lead: MIRROR_LEAD }, deps);
    assert.equal(handled, true);
    assert.equal(res.status, 503);
    const payload = JSON.parse(res.body);
    assert.equal(payload.code, 'machine_unreachable');
    assert.ok(payload.message.includes(BOX_NAME));
    assert.ok(!STATUS_LIKE.test(payload.message));
  });

  test('a box-owned rename forward carries a message too, and its machine fields are unchanged', async () => {
    const { deps } = makeDeps();
    const res = fakeRes();
    const handled = await catalog.forwardSessionTitleWrite(
      { method: 'POST', url: '/api/sessions/rename' }, res, { sessionId: MIRROR_LEAD, title: 'x' }, deps);
    assert.equal(handled, true);
    assert.equal(res.status, 503);
    const payload = JSON.parse(res.body);
    assert.equal(payload.code, 'machine_origin_demoted');
    assert.equal(payload.machine, BOX);
    assert.equal(payload.machineName, BOX_NAME);
    assert.ok(payload.message.includes(BOX_NAME));
  });
});
}
