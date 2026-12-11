'use strict';

// (frame-v2 negotiation for box sessions)
// A hub's peer socket on a box always received frame protocol V1: the negotiation lived ONLY
// inside handleClientInfo, and a peer `client-info` is refused by auth (lib/auth-rules.js keeps
// `client-info` at `rule('read', false, 'never')`, so the peer bearer — scopes {sync, peer-control}
// — never reaches that handler). `ws.frameProtocol` therefore stayed null, and the fan-out
// (server.js, `client.frameProtocol === FRAME_PROTOCOL_V2 ? V2 : V1`) treated null as V1. The V1
// projection deletes `surface`, and `surface.mouse` with it (lib/state-sync/frame-protocol.js:193),
// which is the "Scrolling is off until this app reports its mouse mode" incident.
//
// The negotiation moves into _applyClientBuildCompatibility, the one place EVERY client-info
// passes pre-dispatch (server.js:27210). auth-rules.js stayed untouched at the time;
// a later round admitted the peer
// client-info, and the pre-dispatch negotiation is unchanged by that.
//
// This file drives a REAL server (the shared fixture, its own temp data dir) and asserts:
//   A peer socket gets frame-v2, with surface.mouse (its client-info was refused until a later
//          round made it a peerControl row; the negotiation never depended on admission);
//   After the app enables 1003+1006, a later frame-v2 on that socket carries
//               {tracking:'any', encoding:'sgr'};
//   A browser-style socket is unchanged: v2 with the capability, V1 ('frame') without it;
//   A second client-info on an established socket never changes its protocol.

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const WebSocket = require('ws');

const { startServer } = require('../tests/helpers/server-fixture');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');

// The peer credential the box authorises its hub with (the same env map the two-instance fixtures
// use): one token per host, no new secret. The hub signs with its own tag, which is the key here.
const PEER_ID = 'ctm-hub';
const PEER_TOKEN = 'hub-peer-token';
const PEER_TOKENS = `${PEER_ID}=${PEER_TOKEN}`;

let server = null;
let DATA_DIR = '';
let WS_URL = '';

before(async () => {
  DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-peer-frame-protocol-'));
  // The real server, on the port the scheduler leased for this file, with its own temp data dir.
  // The peer token map is passed to the CHILD only — never set on process.env at module scope.
  server = await startServer({
    dataDir: DATA_DIR,
    env: { CTM_SYNC_PEER_TOKENS: PEER_TOKENS },
    readyTimeoutMs: hangGuardMsFor(),
  });
  WS_URL = `ws://127.0.0.1:${server.port}`;
});

after(async () => {
  if (server) {
    await server.stop();
    server = null;
  }
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------------------------

/**
 * A socket that records every JSON message it receives. `peer` presents the sync-peer bearer the
 * way the hub's peer link does: the token as a query credential plus the X-CTM-Sync-Peer header,
 * which is what makes lib/auth-context.js resolve it as the peer control identity instead of
 * taking the loopback blanket (lib/auth-context.js:275-285).
 */
function openClient(t, { peer = false } = {}) {
  const ws = peer
    ? new WebSocket(`${WS_URL}/?token=${PEER_TOKEN}`, { headers: { 'X-CTM-Sync-Peer': PEER_ID } })
    : new WebSocket(WS_URL);
  ws.received = [];
  ws.on('message', (raw) => {
    let message = null;
    try { message = JSON.parse(raw.toString()); } catch { return; /* expected: binary/non-JSON lane */ }
    ws.received.push(message);
  });
  // A teardown-time socket error must never surface as an unhandled 'error' event.
  ws.on('error', () => {});
  t.after(() => { try { ws.close(); } catch { /* expected: already closed */ } });
  return ws;
}

function typesOf(ws) {
  return ws.received.map((message) => `${message.type}${message.id ? `:${String(message.id).slice(0, 8)}` : ''}`);
}

// Bounded per-wait so a wrong protocol reports itself in seconds instead of spending the whole
// file budget (the tier hang guard is minutes long) on one missing frame.
const WAIT_MS = 20_000;

function awaitReceived(ws, predicate, what, timeoutMs = WAIT_MS) {
  return waitFor(() => ws.received.find(predicate) || false, {
    intervalMs: 5,
    timeoutMs,
    label: `${what} — received ${JSON.stringify(typesOf(ws))}`,
  });
}

/**
 * Complete the handshake the way tests/ws-terminal-handshake.js does, but with an explicit
 * capability set (and, for the peer, the sync-peer identity the hub's link presents).
 */
async function sendClientInfo(ws, { surface = 'test', frameContentV2 } = {}) {
  const hello = await awaitReceived(ws, (message) => message.type === 'hello', 'the server hello');
  const appVersion = hello.appVersion || {};
  const message = {
    type: 'client-info',
    // The compatibility gate is keyed on the server's own epoch, taken from its hello.
    terminalProtocol: Number(hello.terminalProtocol || appVersion.terminalProtocol || 0),
    assetEpoch: String(appVersion.assetEpoch || ''),
    surface,
  };
  if (frameContentV2 !== undefined) message.terminalCapabilities = { frameContentV2 };
  ws.send(JSON.stringify(message));
  return hello;
}

// Retire each in-flight frame the way a browser client does; otherwise the emitter's
// one-frame-in-flight-per-delivery rule stops the stream after the first frame.
function autoAck(ws) {
  const onMessage = (raw) => {
    let message = null;
    try { message = JSON.parse(raw.toString()); } catch { return; /* expected: non-JSON lane */ }
    if ((message.type === 'frame' || message.type === 'frame-v2') && ws.readyState === 1) {
      ws.send(JSON.stringify({
        type: 'ack', id: message.id, seq: message.seq, gridRevision: message.gridRevision || 0,
      }));
    }
  };
  ws.on('message', onMessage);
  return () => ws.off('message', onMessage);
}

// A plain interactive shell: it reads stdin, so an `input` produces real PTY output and therefore
// frames, on every attached viewer's own protocol.
async function createShell(ws, label) {
  ws.send(JSON.stringify({
    type: 'create', label, cmd: '/bin/sh', args: [], cwd: '/tmp', cols: 80, rows: 24,
  }));
  return awaitReceived(ws, (message) => message.type === 'created' && message.label === label, `created for ${label}`);
}

function input(ws, id, data, created) {
  ws.send(JSON.stringify({
    type: 'input',
    id,
    data,
    inputChannel: 'terminal',
    resumeGeneration: created ? created.resumeGeneration : undefined,
    processGeneration: created ? created.processGeneration : undefined,
    clientMessageId: `peer-frame-protocol-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  }));
}

function contentFrames(ws, id, type) {
  return ws.received.filter((message) => message.type === type && message.id === id);
}

// ---------------------------------------------------------------------------------------------
// The peer socket (its client-info is REFUSED) still negotiates frame-v2
// ---------------------------------------------------------------------------------------------

test('a peer client-info negotiates frame-v2 on its own socket', async (t) => {
  const driver = openClient(t);
  await sendClientInfo(driver, { frameContentV2: false });
  const created = await createShell(driver, `peer-frame-v2-${Date.now()}`);
  const id = created.id;

  const peer = openClient(t, { peer: true });
  autoAck(peer);
  await sendClientInfo(peer, { surface: 'machine-hub', frameContentV2: true });

  // A later round made
  // `client-info` a peerControl row, so the peer's client-info is now ADMITTED (it carries the
  // hub's socket-supersede list). The negotiation still lives in the pre-dispatch hook, so frame-v2
  // must hold either way; the no-refusal assertion is made at the end, once the socket has carried
  // frames (messages on one socket are handled in order).

  peer.send(JSON.stringify({ type: 'attach', id, cols: 80, rows: 24 }));

  // The app enables any-motion (1003) + SGR (1006) exactly like Claude Code's fullscreen
  // renderer, AFTER the peer attached — the late-change race.
  input(peer, id, "printf '\\033[?1003h\\033[?1006h'\n", created);
  await awaitReceived(driver, (message) => message.type === 'tui-mode' && message.id === id,
    'the mode-enable byte scan');

  // One more write so a frame is emitted strictly after the mode landed.
  input(peer, id, 'echo LATE_FRAME\n', created);

  const frame = await awaitReceived(
    peer,
    (message) => message.type === 'frame-v2' && message.id === id && message.surface,
    'a frame-v2 carrying surface on the peer socket',
  );
  assert.equal(frame.protocolVersion, 2);
  assert.equal(frame.surface.id, 'live');
  assert.equal(contentFrames(peer, id, 'frame').length, 0,
    'the peer socket is v2 for its whole generation — no v1 frame may reach it');

  // A later frame-v2 on the peer socket carries the app's mouse mode as surface state.
  const withMouse = await awaitReceived(
    peer,
    (message) => message.type === 'frame-v2' && message.id === id
      && message.surface && message.surface.mouse
      && message.surface.mouse.tracking === 'any' && message.surface.mouse.encoding === 'sgr',
    'a later frame-v2 carrying surface.mouse {tracking:any, encoding:sgr}',
  );
  assert.ok(Number(withMouse.seq) >= Number(frame.seq), 'the mouse-bearing frame is this socket\'s own timeline');
  assert.equal(
    peer.received.filter((message) => message.type === 'auth-error' && message.messageType === 'client-info').length,
    0,
    'a peer client-info is peer-admitted since that round — no auth-error may answer it',
  );
});

// ---------------------------------------------------------------------------------------------
// A second client-info on an established socket never changes its protocol
// ---------------------------------------------------------------------------------------------

test('a second client-info never changes an established socket\'s protocol (both directions)', async (t) => {
  const driver = openClient(t);
  await sendClientInfo(driver, { frameContentV2: false });
  const created = await createShell(driver, `peer-frame-sticky-${Date.now()}`);
  const id = created.id;

  // Direction 1: v2 first, then a client-info WITHOUT the capability.
  const v2 = openClient(t);
  autoAck(v2);
  await sendClientInfo(v2, { frameContentV2: true });
  v2.send(JSON.stringify({ type: 'attach', id, cols: 80, rows: 24 }));
  await sendClientInfo(v2, { frameContentV2: false }); // would flip a re-negotiating server to V1
  input(v2, id, 'echo STICKY_V2\n', created);
  const v2Frame = await awaitReceived(v2, (message) => message.type === 'frame-v2' && message.id === id,
    'a frame-v2 after the second client-info dropped the capability');
  assert.equal(v2Frame.protocolVersion, 2);
  assert.equal(contentFrames(v2, id, 'frame').length, 0,
    'a later client-info must not be able to alternate a live surface to v1 frames');

  // Direction 2: V1 first, then a client-info WITH the capability.
  const v1 = openClient(t);
  autoAck(v1);
  await sendClientInfo(v1, { frameContentV2: false });
  v1.send(JSON.stringify({ type: 'attach', id, cols: 80, rows: 24 }));
  await sendClientInfo(v1, { frameContentV2: true }); // would flip a re-negotiating server to V2
  input(v1, id, 'echo STICKY_V1\n', created);
  const v1Frame = await awaitReceived(v1, (message) => message.type === 'frame' && message.id === id,
    'a v1 frame after the second client-info added the capability');
  assert.equal(Object.hasOwn(v1Frame, 'surface'), false, 'a v1 frame carries no surface');
  assert.equal(contentFrames(v1, id, 'frame-v2').length, 0,
    'the protocol is fixed per socket generation, in both directions');
});

// ---------------------------------------------------------------------------------------------
// The browser lane is unchanged: capability => frame-v2, no capability => frame
// ---------------------------------------------------------------------------------------------

test('a browser socket keeps its declared protocol (v2 with the capability, v1 without)', async (t) => {
  const driver = openClient(t);
  await sendClientInfo(driver, { frameContentV2: false });
  const created = await createShell(driver, `peer-frame-browser-${Date.now()}`);
  const id = created.id;

  const browserV2 = openClient(t);
  autoAck(browserV2);
  await sendClientInfo(browserV2, { surface: 'test', frameContentV2: true });
  browserV2.send(JSON.stringify({ type: 'attach', id, cols: 80, rows: 24 }));

  const browserV1 = openClient(t);
  autoAck(browserV1);
  await sendClientInfo(browserV1, { surface: 'test', frameContentV2: false });
  browserV1.send(JSON.stringify({ type: 'attach', id, cols: 80, rows: 24 }));

  // Each observer types its own line: a frame that carries a socket's own input echo is TARGETED
  // at that socket (planFrameFanout's targetClientId), so an observer only ever sees its own.
  input(browserV2, id, 'echo BROWSER_V2\n', created);
  input(browserV1, id, 'echo BROWSER_V1\n', created);

  const v2Frame = await awaitReceived(browserV2, (message) => message.type === 'frame-v2' && message.id === id,
    'the capability-declaring browser socket');
  assert.equal(v2Frame.protocolVersion, 2);
  assert.ok(v2Frame.surface && v2Frame.surface.id === 'live', 'v2 keeps surface');

  const v1Frame = await awaitReceived(browserV1, (message) => message.type === 'frame' && message.id === id,
    'the browser socket that declared no capability (mobile)');
  assert.equal(Object.hasOwn(v1Frame, 'surface'), false, 'v1 strips surface');
  assert.equal(contentFrames(browserV2, id, 'frame').length, 0);
  assert.equal(contentFrames(browserV1, id, 'frame-v2').length, 0);
});
