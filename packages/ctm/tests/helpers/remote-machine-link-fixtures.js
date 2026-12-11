'use strict';

// Harness fixtures for tests/remote-machine-link.test.js — moved here VERBATIM (a follow-up under the
// freeze rule: a frozen test file offsets in place by moving a self-contained fixture block out to a
// helper). Nothing here touches the wall clock, the network or the filesystem: the fake box socket
// records what the link sends, the timer harness owns every timer, and makeDeps assembles the whole
// injected dependency object the link reads.

const { EventEmitter } = require('node:events');
const assert = require('node:assert/strict');

const link = require('../../lib/remote-machine-link');

const BOX = 'box-instance-west';
const BOX_URL = 'http://127.0.0.1:9';
const HUB_PEER = { Authorization: 'Bearer peer-token', 'X-CTM-Sync-Peer': 'ctm-hub' };

// ---------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------

class FakeBoxSocket extends EventEmitter {
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.sent = [];
    this.pings = 0;
    this.closed = false;
    this.terminated = false;
    FakeBoxSocket.instances.push(this);
  }
  send(raw) { this.sent.push(JSON.parse(raw)); }
  ping() { this.pings += 1; }
  close() { this.closed = true; this.emit('close'); }
  terminate() { this.terminated = true; }
  /** Drive the box's own handshake the way a real box does. */
  hello(terminalProtocol = 7, assetEpoch = 'epoch-1') {
    this.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol, appVersion: { assetEpoch } })));
  }
  frame(frame) { this.emit('message', Buffer.from(JSON.stringify(frame))); }
  sentTypes() { return this.sent.map((f) => f.type); }
}
FakeBoxSocket.instances = [];
FakeBoxSocket.reset = () => { FakeBoxSocket.instances = []; };
FakeBoxSocket.last = () => FakeBoxSocket.instances[FakeBoxSocket.instances.length - 1];

function timerHarness() {
  let seq = 0;
  const timeouts = new Map();
  const intervals = new Map();
  return {
    setTimeoutFn: (fn, ms) => { const id = ++seq; timeouts.set(id, { fn, ms }); return id; },
    clearTimeoutFn: (id) => { timeouts.delete(id); },
    setIntervalFn: (fn, ms) => { const id = ++seq; intervals.set(id, { fn, ms }); return id; },
    clearIntervalFn: (id) => { intervals.delete(id); },
    pendingTimeoutDelays: () => [...timeouts.values()].map((t) => t.ms),
    fireNextTimeout: () => {
      const entry = [...timeouts.entries()][0];
      if (!entry) return false;
      timeouts.delete(entry[0]);
      entry[1].fn();
      return true;
    },
    intervalCount: () => intervals.size,
    tickIntervals: () => { for (const t of [...intervals.values()]) t.fn(); },
  };
}

function makeDeps(overrides = {}) {
  const timers = timerHarness();
  const mirrors = new Map();
  return {
    timers,
    mirrors,
    deps: {
      env: { CTM_INSTANCE_TAG: 'ctm-hub', CTM_RELAY_DELIVERY_PROBE: '0' }, // the fake box never pongs, so the relay delivery probe is off here; tests/relay-upstream-health-stall.test.js covers it on a real ws pair
      random: () => 0.5,
      WebSocket: FakeBoxSocket,
      authHeaders: () => HUB_PEER,
      machineRow: (id) => (id === BOX ? { instanceId: BOX, displayName: 'Box A', url: BOX_URL, enabled: true, health: 'reachable' } : null),
      mirrorFor: (id) => mirrors.get(id) || null,
      // Hermetic default: a control hello's reachability note never reaches the production registry/db client.
      noteLinkHello: () => Promise.resolve({ changed: false, from: null, to: null }),
      log: { warn() {} },
      ...timers,
      ...overrides,
    },
  };
}

// A hub socket's identity is its (clientId, socketGeneration) pair — the relay keys one
// upstream link per pair, so every ctx gets DISTINCT values by default (two tabs = two links = two
// box deliveries). Overridable per call when a test wants a specific pair.
let _ctxSeq = 0;
function fakeCtx(id = 'tab-1', opts = {}) {
  _ctxSeq += 1;
  const frames = [];
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.clientId = opts.clientId !== undefined ? opts.clientId : `client-${id}`;
  ws.socketGeneration = opts.socketGeneration !== undefined ? opts.socketGeneration : _ctxSeq;
  // A real hub socket writes a LOCAL frame with `ws.send(raw)` (the relayed `frame` path)
  // and everything else with `ctx.send(payload)` = `_wsSend(ws, payload)` (admission). Both record
  // what the viewer received, so a test can assert either path.
  ws.send = (payload) => { frames.push(JSON.parse(payload)); };
  const ctx = { ws, send: (payload) => frames.push(JSON.parse(payload)) };
  return { id, frames, ctx, ws };
}

/** Open a link and complete the box handshake. */
function readyLink(machineDeps) {
  const l = link.openLink(BOX, machineDeps.deps);
  assert.ok(l, 'openLink returns a link for a reachable registered machine');
  const socket = FakeBoxSocket.last();
  socket.hello();
  return { link: l, socket };
}

/** A minimal ServerResponse double: records the status/headers the forwarders wrote and the body. */
function fakeRes() {
  return {
    status: 0, headers: null, body: '', headersSent: false, writableEnded: false, destroyed: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true; },
    end(body) { this.body = body || ''; this.writableEnded = true; },
  };
}

module.exports = {
  BOX,
  BOX_URL,
  HUB_PEER,
  FakeBoxSocket,
  timerHarness,
  makeDeps,
  fakeCtx,
  readyLink,
  fakeRes,
};
