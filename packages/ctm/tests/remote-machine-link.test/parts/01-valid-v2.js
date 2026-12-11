'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const BOX6 = 'box-instance-wren';
const HUB = 'hub-instance-home';
const HUB_PRIOR = 'hub-instance-home-prior';
const BOX_GEN = 6123;



// Relay frame-v2 negotiation (box session mouse):
// once the hub declares `terminalCapabilities.frameContentV2` to the box, the box sends
// `frame-v2` — the frame that carries `surface.mouse`. Both content frame types take the SAME
// direct path (`sendFrame`/ctx.ws, no hub admission) on a viewer link, and a `frame-v2` is
// PROJECTED per receiving hub socket: verbatim to a V2 socket (the browser validates), through
// `projectFrameForProtocol(frame, FRAME_PROTOCOL_V1)` to anything else. A projection throw counts
// as ONE `relay-frame-undelivered` with reason `projection-error` and skips just that frame for
// that viewer — the link stays open (mirroring the box's own fan-out at server.js:28527-28555).
/** A VALID v2 content frame: the exact shape lib/state-sync/frame-protocol.js's validateV2Authority accepts. */
function validV2Frame(id = 's1') {
  return {
    type: 'frame-v2',
    id,
    protocolVersion: 2,
    kind: 'keyframe',
    seq: 1,
    baseSeq: 0,
    gridRevision: 1,
    baseGridRevision: 0,
    surface: { id: 'live', epoch: 1, top: 1, rows: 2, cols: 80, mouse: { tracking: 'any', encoding: 'sgr' } },
    changedRows: [1, 2],
    rowDigests: { algorithm: 'sha256-cell-v1', values: ['a'.repeat(64), 'b'.repeat(64)] },
    cursor: { row: 1, col: 1, visible: true },
  };
}

function boxMachine(overrides = {}) {
  return { instanceId: BOX6, displayName: 'Box Alpha', url: S.BOX_URL, enabled: true, health: 'reachable', ...overrides };
}

/** The real catalog + the real link module, with the registry/db/link/clock injected (hermetic). */
function makeCatalogHarness({ machines = [boxMachine()], syncMirrors = [], localMirrors = [] } = {}) {
  S.catalog._resetForTests();
  S.link._resetForTests();
  S.FakeBoxSocket.reset();
  let now = 1000;
  const h = S.makeDeps({ machineRow: (id) => machines.find((m) => m.instanceId === id) || null });
  // `link` is a PEER, not a production require: the catalog must not require the link (or anything
  // else that calls back into it), so every harness that dials injects the real link module here —
  // exactly what server.js's configureProduction() does in production.
  S.catalog.configure({
    link: S.link,
    registry: { listMachines: () => ({ machines, hubNetworkSuspect: false }) },
    db: { listStartupTasks: () => syncMirrors, getCtmSessionOwnerRow: () => ({ exists: false, currentOwner: '' }) },
    localMirror: (id) => localMirrors.find((row) => row.sessionId === id) || null,
    now: () => now,
  });
  return { ...h, machines, syncMirrors, setNow: (value) => { now = value; } };
}

/** The production wiring shape: each peer resolves to the lookup FUNCTION (see _peer/_localSessionLookup). */
function fenceDeps(overrides = {}) {
  return {
    localInstanceId: () => HUB,
    ownerLineage: (instanceId) => instanceId === HUB_PRIOR,
    localSession: () => false,
    // The durable-ledger read (db.js getCtmSessionOwnerRow's shape). Default: ledger empty.
    ledgerOwner: () => ({ exists: false, currentOwner: '' }),
    ...overrides,
  };
}

function fenceCounters() {
  return S.catalog.ingestFenceCounters();
}

/** A box handshake that carries the box-side connection identity the relay must echo upstream. */
function helloWithGeneration(generation) {
  return { type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' }, socketGeneration: generation };
}

/** A v2 geometry claim as the hub browser mints it (its OWN hub generation, never the box's). */
function hubClaim(id, hubGeneration, overrides = {}) {
  return {
    type: 'terminal-geometry-claim-v2',
    id,
    socketGeneration: hubGeneration,
    intent: 'activation',
    expectedOwnerGeneration: 0,
    measurement: {
      schemaVersion: 2, measurementId: 4, socketGeneration: hubGeneration,
      layoutEpoch: 3, visibilityEpoch: 2, cols: 196, rows: 43, source: 'fit',
    },
    ...overrides,
  };
}

/** A v2 resize as the hub browser mints it. */
function hubResizeV2(id, hubGeneration) {
  return {
    type: 'resize', geometryProtocolVersion: 2, id, socketGeneration: hubGeneration,
    ownerGeneration: 1, measurementId: 4, layoutEpoch: 3, cols: 120, rows: 30, emitSite: 'fit',
  };
}

/**
 * Register a mirror and open that hub ctx's VIEWER link (one link per hub socket), then
 * complete the box handshake with a KNOWN box generation. Returns the socket THAT ctx relays on.
 */
function viewerLinkWithGeneration(h, mirrorId, ctx, generation = BOX_GEN) {
  h.mirrors.set(mirrorId, { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  assert.equal(S.link.interceptRelay(ctx, { type: 'attach', id: mirrorId }, h.deps), true,
    'the viewer\'s attach opens its own link');
  const socket = S.FakeBoxSocket.last();
  socket.frame(helloWithGeneration(generation));
  return { link: S.link.linkFor(S.BOX, ctx), socket };
}

// ---------------------------------------------------------------------------------------------
// Relay per-viewer delivery contract:
// the per-session relay UNDELIVERED counter.
//
// A relayed frame whose downstream send is not 'sent' (an ADMISSION_RESULTS value), throws, or finds
// a socket that is no longer open reached NOBODY — yet the box believes the delivery happened,
// because any viewer's ack spends the one upstream credit. That silent loss is exactly what the
// fan-out incident taught ("a frame that reached nobody must be counted",
// lib/state-sync/frame-fanout.js:6-8) and what the local contract avoids by bypassing send
// Per-viewer update: a relayed `type:'frame'` now takes the LOCAL path (`ctx.ws.send`, no hub
// admission), so its only possible undelivered reasons are `send-error` / `socket-not-open`. The
// ADMISSION-verdict reasons (`dropped-backpressure` / `coalesced` / `dropped-diet`) now ride on every
// NON-frame type, which still goes through `ctx.send` = `_wsSend`. These tests pin the counting, the
// 10 s report throttle, and the no-sink fallback, driving the admission reasons with a non-frame
// carrier (the box's broadcast `exit`, which fans out through `ctx.send`). The FRAME path's
// send-error / socket-not-open behavior is pinned by the per-viewer write-failure test.
// ---------------------------------------------------------------------------------------------

/** A controllable clock, injected as `d.now` (the module's ONE clock — no second clock is added). */
function clockHarness(start = 1_000_000) {
  const state = { t: start };
  return { now: () => state.t, at: () => state.t, advance: (ms) => { state.t += ms; } };
}

/** A hub ctx whose `send` reports an ADMISSION_RESULTS value while still recording what it received. */
function reportingCtx(id, result) {
  const f = S.fakeCtx(id);
  f.ctx.send = (payload) => { f.frames.push(JSON.parse(payload)); return result; };
  return f;
}

/** A hub ctx whose `send` throws — a hub browser socket that died mid-write. */
function throwingCtx(id) {
  const f = S.fakeCtx(id);
  f.ctx.send = () => { throw new Error('ws write failed'); };
  return f;
}

/** The default deps with an injected clock, plus the mirror row for `s1` on the box. */
function undeliveredHarness(clock) {
  const h = S.makeDeps({ now: clock.now });
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  return h;
}

// ---------------------------------------------------------------------------------------------
// Hub-viewed box conversation freshness and paste render.
//
// The hub relay reads a box frame's session as `id || sessionId || ctmSessionId` and fans
// the frame out to THAT session's viewers only; a frame that still names no session is dropped and
// reported ONCE per (link, type) instead of silently vanishing.
//
// The fixture below puts TWO hub ctxs on ONE upstream link (identical hub-socket identity), so a
// mis-route — a frame handed to a viewer of a DIFFERENT session — is observable in a single
// fan-out. The failure this guards: a box commits a conversation row and the hub page receives
// no `conversation-updated` frame, because the frame is named only by `ctmSessionId`.
// ---------------------------------------------------------------------------------------------

/** Two ctxs viewing `s1` and `s2` on ONE viewer link (same clientId+socketGeneration), handshaked. */
function twoSessionViewers(h) {
  const a = S.fakeCtx('a', { clientId: 'client-shared', socketGeneration: 7 });
  const b = S.fakeCtx('b', { clientId: 'client-shared', socketGeneration: 7 });
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  h.mirrors.set('s2', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  assert.equal(S.link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps), true);
  assert.equal(S.link.interceptRelay(b.ctx, { type: 'attach', id: 's2' }, h.deps), true);
  assert.equal(S.FakeBoxSocket.instances.length, 1, 'both ctxs share ONE upstream link (one hub-socket identity)');
  const socket = S.FakeBoxSocket.last();
  socket.hello();
  return { a, b, socket };
}
exports.validV2Frame = validV2Frame;
exports.boxMachine = boxMachine;
exports.makeCatalogHarness = makeCatalogHarness;
exports.fenceDeps = fenceDeps;
exports.fenceCounters = fenceCounters;
exports.helloWithGeneration = helloWithGeneration;
exports.hubClaim = hubClaim;
exports.hubResizeV2 = hubResizeV2;
exports.viewerLinkWithGeneration = viewerLinkWithGeneration;
exports.clockHarness = clockHarness;
exports.reportingCtx = reportingCtx;
exports.throwingCtx = throwingCtx;
exports.undeliveredHarness = undeliveredHarness;
exports.twoSessionViewers = twoSessionViewers;
