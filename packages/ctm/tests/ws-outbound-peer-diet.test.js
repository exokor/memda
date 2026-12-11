'use strict';
// @test-inputs: ../server.js ../server/

//
// The peer diet at the box's outbound choke point. `_wsSend` is driven for
// REAL -- server.js cannot be required from a test (it boots the server and would bind/migrate), so
// the function is sliced out of the logical source with the shared brace-balanced slicer and run in
// a vm sandbox over the real admission primitives (lib/ws-send-admission.js), the real protocol
// module and a fake socket that records what it received. tests/ws-outbound-counters.test.js uses
// the same pattern for the same choke point's counters.
//
// A note on spelling: the logical-source reader undoes the split's `S.<name>` rewrites, so the
// sliced `_wsSend` reads the plan's state names BARE (`normalizeWsPayload(payload)`,
// `_wsOutbound`, `ADMISSION_RESULTS`). The sandbox below therefore supplies them as vm globals.
//
// The contract under test: a socket that declared a peer role (`ws.peerLink`, stamped at the
// upgrade by server/parts/27-state-sync.js) gets no session-less frame outside
// lib/peer-link-frame-policy.js's set; a browser socket (no peer link) is unchanged.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');
const { ADMISSION_RESULTS, classifyWsPayload, normalizePayload, wsSend } = require('../lib/ws-send-admission');
const { PEER_SESSIONLESS_CONSUMED, peerLinkDropsFrame } = require('../lib/peer-link-frame-policy');
const protocol = require('../protocol/messages');
const { projectDirs } = require('../../../tools/lib-repo-layout');

// The layout, never a spelling of it (tools/layout-literal-lint.js): the project directory comes from
// the one layout table -- the tools checkout's spelling here, `packages/ctm` in the OSS export.
const CTM_DIR = projectDirs(path.resolve(__dirname, '..', '..', '..')).ctm;

const serverSource = readLogicalSource(path.join(CTM_DIR, 'server.js'));

function extractFunction(name) {
  return extractFunctionSource(serverSource, name, { kind: 'function' }).text;
}

// The session-less broadcast types measured crossing the tunnel for nothing. The peer-wire work
// took `review-projects-updated`
// OUT of this list: the box now sends it to a peer socket SLIM ({type, generatedAt, count} -- no
// paths), and the hub routes it per machine, so it is covered below instead.
const DROPPED_TYPES = ['session-activity', 'files-changed'];

// Every free name the sliced `_wsSend` reads, with the real implementation where one exists. Nothing
// here re-implements the diet: `_wsSend`, `_recordPeerDietDrop` and `peerLinkDropsFrame` are real.
function serverGlobals() {
  return {
    ADMISSION_RESULTS,
    normalizeWsPayload: normalizePayload,
    classifyWsPayload,
    admittedWsSend: wsSend,
    _protocolMessages: protocol,
    devFaultApi: { shouldWithholdInputReady: () => false },
    _tunnelLaneGovernor: { isMobileDroppedChannel: () => false, admit: () => 'admit' },
    CTM_FLOW_SEED_EXEMPT_ENABLED: false,
    CTM_WS_SEND_ADMISSION_ENABLED: true,
    CTM_WS_BACKPRESSURE_SUSTAINED_MS: 120_000,
    _WS_ADMISSION_COUNTER_KEY: {
      [ADMISSION_RESULTS.SENT]: 'sent',
      [ADMISSION_RESULTS.DROPPED_BACKPRESSURE]: 'droppedBackpressure',
      [ADMISSION_RESULTS.CLOSED_BACKPRESSURE]: 'closedBackpressure',
    },
    _wsAdmissionCounters: { sent: 0, droppedBackpressure: 0, closedBackpressure: 0 },
    _wsAdmissionByClass: {
      interactive: { sent: 0, droppedBackpressure: 0, closedBackpressure: 0 },
      stream: { sent: 0, droppedBackpressure: 0, closedBackpressure: 0 },
      bulk: { sent: 0, droppedBackpressure: 0, closedBackpressure: 0 },
      frame: { sent: 0, droppedBackpressure: 0, closedBackpressure: 0 },
    },
    _memdaAdmissionBySession: new Map(),
    // Real policy module; terminalTail is the sibling part binding _wsSend reads only on a
    // backpressure drop, which none of these cases reaches.
    peerLinkDropsFrame,
    terminalTail: { _markStreamBehind() {} },
  };
}

// One case = one fresh vm sandbox. The shipped `_wsOutbound` literal (read off server.js's own
// text, never re-typed) is declared inside the sandbox, so `this.api.store` is the real store the
// drops land in. `peerLink` is the ONLY difference from the browser control (two
// values in server/parts/27-state-sync.js).
function newCase() {
  const sandbox = { console, Buffer, Map, JSON, Date, ...serverGlobals() };
  // The box's registry broadcast is driven for REAL too (see
  // `_broadcastReviewProjectsUpdated` below), so the sandbox carries a `wss` the test fills.
  sandbox.wss = { clients: new Set() };
  vm.createContext(sandbox);
  const literal = /const _wsOutbound = \{[\s\S]*?\n\};/.exec(serverSource);
  assert.ok(literal, 'server.js must declare the _wsOutbound counter store');
  const links = /const WS_OUTBOUND_LINKS = Object\.freeze\(\[[^\]]*\]\);/.exec(serverSource);
  assert.ok(links, 'server.js must declare the outbound link buckets');
  vm.runInContext([
    literal[0],
    links[0],
    extractFunction('_envCtxForSession'),
    extractFunction('_seedFlowPausedFor'),
    extractFunction('_wsOutboundBytes'),
    extractFunction('_wsOutboundLinkKey'),
    extractFunction('_recordWsOutbound'),
    extractFunction('_recordPeerDietDrop'),
    extractFunction('_wsOutboundDiagnostics'),
    extractFunction('_wsSend'),
    extractFunction('_broadcastReviewProjectsUpdated'),
    'this.api = { _wsSend, _wsOutboundDiagnostics, store: _wsOutbound, broadcastReviewProjectsUpdated: _broadcastReviewProjectsUpdated };',
  ].join('\n'), sandbox);

  const received = [];
  const ws = {
    readyState: 1,
    bufferedAmount: 0,
    clientId: 'client-1',
    socketGeneration: 1,
    send: (payload) => { received.push(payload); },
  };
  return {
    _wsSend: sandbox.api._wsSend,
    _wsOutboundDiagnostics: sandbox.api._wsOutboundDiagnostics,
    broadcastReviewProjectsUpdated: sandbox.api.broadcastReviewProjectsUpdated,
    wss: sandbox.wss,
    store: sandbox.api.store,
    received,
    ws,
  };
}

const framesOf = (received) => received.map((raw) => JSON.parse(raw).type);

test('a peer-linked socket gets no session-activity / files-changed, and review-projects-updated only slim', () => {
  const box = newCase();
  box.ws.peerLink = 'control';
  for (const type of DROPPED_TYPES) {
    assert.equal(box._wsSend(box.ws, JSON.stringify({ type })), ADMISSION_RESULTS.DROPPED_DIET, `${type} must return DROPPED_DIET`);
  }
  assert.deepEqual(box.received, [], 'not one byte of a dropped session-less frame reaches the socket');
  assert.deepEqual({ ...box.store.peerDiet }, {
    'session-activity': 1, 'files-changed': 1,
  }, 'each drop is counted by type');
});

test('the drop calls the caller callback with no error (handled, not failed)', () => {
  const box = newCase();
  box.ws.peerLink = 'viewer';
  const calls = [];
  assert.equal(box._wsSend(box.ws, JSON.stringify({ type: 'session-activity' }), (error) => calls.push(error)),
    ADMISSION_RESULTS.DROPPED_DIET);
  assert.deepEqual(calls, [undefined], 'the callback runs exactly once, with no error argument');
});

test('the counter is capped like byType and surfaced on the diagnostics view', () => {
  const box = newCase();
  box.ws.peerLink = 'control';
  box._wsSend(box.ws, JSON.stringify({ type: 'session-activity' }));
  box._wsSend(box.ws, JSON.stringify({ type: 'session-activity' }));
  for (let index = 0; index < 80; index += 1) box._wsSend(box.ws, JSON.stringify({ type: `type-${index}` }));
  const view = box._wsOutboundDiagnostics(box.store);
  assert.equal(view.peerDiet['session-activity'], 2);
  const named = Object.keys(view.peerDiet).filter((key) => key !== 'other');
  assert.equal(named.length, 64, 'the cap is 64 NAMED types, counted the same way byType is');
  assert.equal(view.peerDiet.other, 17, '...and the rest land in one terminal other bucket');
  // A store assembled before the field existed reports the counter as empty, never undefined.
  const bare = box._wsOutboundDiagnostics({ startedAt: Date.now(), byType: new Map(), byClass: {} });
  assert.deepEqual({ ...bare.peerDiet }, {});
});

test('every type in PEER_SESSIONLESS_CONSUMED still reaches a peer-linked socket', () => {
  const box = newCase();
  box.ws.peerLink = 'control';
  const types = [...PEER_SESSIONLESS_CONSUMED];
  assert.equal(types.length, 11, 'the hub routes exactly eleven session-less types');
  for (const type of types) {
    assert.equal(box._wsSend(box.ws, JSON.stringify({ type })), ADMISSION_RESULTS.SENT, type);
  }
  assert.deepEqual(framesOf(box.received), types);
});

test('every frame that NAMES a session is delivered whatever its type', () => {
  const box = newCase();
  box.ws.peerLink = 'viewer';
  assert.equal(box._wsSend(box.ws, JSON.stringify({ type: 'sessions-delta', baseSeq: 7 })), ADMISSION_RESULTS.SENT);
  assert.equal(box._wsSend(box.ws, JSON.stringify({ type: 'hello' })), ADMISSION_RESULTS.SENT);
  assert.equal(box._wsSend(box.ws, JSON.stringify({ type: 'frame-v2', id: 'session-1' })), ADMISSION_RESULTS.SENT);
  assert.equal(box._wsSend(box.ws, JSON.stringify({ type: 'snapshot', sessionId: 'session-1' })), ADMISSION_RESULTS.SENT);
  assert.equal(box._wsSend(box.ws, JSON.stringify({ type: 'conversation-updated', ctmSessionId: 'session-1' })), ADMISSION_RESULTS.SENT);
  assert.equal(box._wsSend(box.ws, JSON.stringify({ type: 'session-activity', id: 'session-1' })), ADMISSION_RESULTS.SENT);
  assert.deepEqual(framesOf(box.received),
    ['sessions-delta', 'hello', 'frame-v2', 'snapshot', 'conversation-updated', 'session-activity']);
});

test('a browser socket (no peer link) is unchanged -- every type is delivered', () => {
  const box = newCase();
  const types = [...DROPPED_TYPES, ...PEER_SESSIONLESS_CONSUMED];
  for (const type of types) {
    assert.equal(box._wsSend(box.ws, JSON.stringify({ type })), ADMISSION_RESULTS.SENT, type);
  }
  assert.deepEqual(framesOf(box.received), types);
  assert.equal(box.store.peerDiet, undefined, 'a browser socket never touches the peer-diet counter');
});

test('an empty or absent peer role is a browser, not a peer', () => {
  // lib/tunnel-ws-compression.js `peerLinkOf` stamps only 'control' | 'viewer' | '' and is the
  // one writer of ws.peerLink, so '' (and an absent property) is every browser tab and every
  // non-peer socket. The predicate is a truthiness test: any other value is a role that was
  // declared, and erring toward the diet only costs a peer its own frames.
  for (const peerLink of ['', undefined, null, false]) {
    const box = newCase();
    box.ws.peerLink = peerLink;
    assert.equal(box._wsSend(box.ws, JSON.stringify({ type: 'session-activity' })), ADMISSION_RESULTS.SENT, String(peerLink));
    assert.equal(box.received.length, 1, String(peerLink));
  }
  const declared = newCase();
  declared.ws.peerLink = 'peer-control';
  assert.equal(declared._wsSend(declared.ws, JSON.stringify({ type: 'session-activity' })), ADMISSION_RESULTS.DROPPED_DIET);
});

test('wiring: the diet branch asks the policy module and counts by type', () => {
  const wsSendSource = extractFunction('_wsSend');
  assert.match(wsSendSource, /peerLinkDropsFrame\(ws\?\.peerLink, opts\.channel \|\| decoded\?\.type, sessionId\)/,
    'the branch asks the policy module with the socket\'s own role and the derived session id');
  assert.match(wsSendSource, /_recordPeerDietDrop\(_wsOutbound, opts\.channel \|\| decoded\?\.type\)/);
  assert.match(wsSendSource, /return ADMISSION_RESULTS\.DROPPED_DIET;/);
  // It sits at the same choke point as the mobile diet, before the admission decision.
  assert.ok(wsSendSource.indexOf('peerLinkDropsFrame(') < wsSendSource.indexOf('isMobileDroppedChannel('),
    'the peer branch is the earlier of the two diets');
});

// ---------------------------------------------------------------------------------------------
// The box's registry broadcast -- the SLIM frame for a peer, today's payload for a tab
// ---------------------------------------------------------------------------------------------

/** A client double: records the raw strings `_wsSend` wrote. */
function recordingClient(peerLink) {
  const received = [];
  return { readyState: 1, bufferedAmount: 0, clientId: 'client-1', socketGeneration: 1, peerLink, received, send: (raw) => { received.push(raw); } };
}

test('50 changed paths reach a peer socket as ONE slim frame, and a desktop tab in full', () => {
  const box = newCase();
  const peer = recordingClient('control');
  const desktop = recordingClient(undefined);
  box.wss.clients.add(peer);
  box.wss.clients.add(desktop);
  const paths = Array.from({ length: 50 }, (_, index) => `packages/ctm/src/module-${index}.js`);
  const generatedAt = 1_760_000_000_000;
  box.broadcastReviewProjectsUpdated(paths, generatedAt, 'discover');

  assert.equal(peer.received.length, 1, 'exactly one frame crosses the peer link');
  const slim = JSON.parse(peer.received[0]);
  assert.equal(slim.type, 'review-projects-updated');
  assert.equal(slim.generatedAt, generatedAt);
  assert.equal(slim.count, 50);
  assert.equal('changed' in slim, false, 'not one path crosses the peer link');
  assert.equal('reason' in slim, false);
  assert.deepEqual(Object.keys(slim).sort(), ['count', 'env', 'generatedAt', 'type'],
    'the slim shape, plus the envelope _wsSend stamps at the choke point');
  assert.ok(Buffer.byteLength(peer.received[0], 'utf8') <= 200, `${Buffer.byteLength(peer.received[0], 'utf8')} bytes must stay under the 200-byte budget`);
  assert.equal(peer.received[0].includes('module-49'), false);

  assert.equal(desktop.received.length, 1, 'a non-peer client is unchanged: exactly one frame');
  const full = JSON.parse(desktop.received[0]);
  assert.equal(full.type, 'review-projects-updated');
  assert.equal(full.reason, 'discover');
  assert.equal(full.generatedAt, generatedAt);
  assert.equal(full.changed.length, 50, 'the tab still gets every changed path');
  assert.equal(full.machine, undefined, 'the box never names a machine -- that is the hub\'s push');
});

test('wiring: the peer payload is built from the tracked paths, the tab payload unchanged', () => {
  const source = extractFunction('_broadcastReviewProjectsUpdated');
  assert.match(source, /client\.peerLink \? peerPayload : payload/,
    'the ONE branch that picks the peer shape');
  assert.match(source, /const peerPayload = JSON\.stringify\(\{ type: 'review-projects-updated', generatedAt: at, count: changed\.length \}\)/);
});
