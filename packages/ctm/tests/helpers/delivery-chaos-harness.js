'use strict';
// The delivery-path reset judge: a
// deterministic chaos harness. Drives ANY (emitter, client-apply) PAIR through a seeded fault
// schedule over a VIRTUAL clock (no real timers, no real sleeps, no network) and asserts the
// client's rendered screen converges to a scripted ground-truth mirror once faults stop.
//
// This is the judge for the delivery-path reset: the fix replaces the emitter/client tiers one at a
// time, and each replacement must not grow the checked-in failure set in
// tests/fixtures/delivery-chaos-today.json (tests/state-sync-delivery-chaos.test.js enforces).
//
// Adapter interface (so a future tier can be swapped in without touching this file):
//   emitterAdapter = {
//     attach(opts) -> boolean
//     detach(opts) -> boolean
//     mirrorUpdated(ctx) -> boolean
//     ack(seq, ctx) -> boolean
//     nack(seq, ctx) -> boolean
//     keyframeReq(ctx) -> boolean
//     skipNext() -> void            // arms a one-shot "the next emit is undeliverable" fault
//     sweep(nowMs, opts) -> number
//   }
//   clientAdapter = {
//     receive(frame) -> void         // applies one frame; internally calls world.enqueueClientToServer
//     delayNextWrite(ms) -> void     // arms a one-shot delayed term.write() callback
//     screen() -> string[]           // rendered rows, plain text (no ANSI/SGR)
//     cursor() -> {row, col, visible}
//     dims() -> {cols, rows}
//     resize(cols, rows) -> void
//     resetBaseline(reason) -> void  // simulates what a real reconnect does client-side
//   }
//
// Channel model: server->client, client->server and the terminal write queue are ORDERED (a late item
// holds back everything behind it, nothing overtakes) -- a WebSocket and xterm's write queue cannot
// reorder, so a harness that did would report failures no delivery design can fix. A component that
// needs a timer (the server layer's keyframe-floor trailing edge) uses world.setTimer(atMs, run);
// the clock fires it at its own time. The keyframe deadline is measured from the request REACHING
// the SERVER LAYER (createServerLayer, below) -- the real 250ms trailing floor
// (lib/state-sync/keyframe-floor.js) sits between the client's request and the emitter, exactly as
// server.js's _requestKeyframeGrant does in production.
//
// `todayEmitterAdapter(world)` / `todayClientAdapter(world)` wrap the REAL
// lib/state-sync/frame-emitter.js (createFrameEmitter) and the REAL public/js/state-sync-client.js
// (applyFrame) respectively.

const { createFrameEmitter } = require('../../lib/state-sync/frame-emitter');
const StateSyncClient = require('../../public/js/state-sync-client');
// (delivery-path reset): the server layer sitting between the emitter and client adapters
// uses the REAL production decision functions, not a fixture stand-in -- planFrameFanout for
// subscription eligibility and decideKeyframeFloor for the 250ms trailing-relay keyframe-req
// rule (server.js's _requestKeyframeGrant), so the chaos judge exercises the actual server
// rules, not a harness approximation of them.
const { planFrameFanout } = require('../../lib/state-sync/frame-fanout');
const { decideKeyframeFloor } = require('../../lib/state-sync/keyframe-floor');

// -------------------------------------------------------------------------------------------------
// Deterministic PRNG (mulberry32). No Math.random anywhere in this file.
function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function pick(rand, arr) { return arr[Math.min(arr.length - 1, Math.floor(rand() * arr.length))]; }
function randInt(rand, lo, hi) { return lo + Math.floor(rand() * (hi - lo + 1)); }

// -------------------------------------------------------------------------------------------------
// Mini ANSI screen model. Handles exactly what cell-diff.js (server patch author) and
// state-sync-client.js (cursor-placement/cursor-visibility suffix) emit: CUP (ESC[r;cH, default
// 1;1), EL (ESC[K / ESC[1K / ESC[2K), ED (ESC[2J full clear; ESC[3J is a scrollback-only clear and a
// no-op on the visible grid), SGR (ignored -- the mirror never emits color), CR/LF (LF scrolls the
// buffer when the cursor already sits on the last row, like a real terminal's default scroll
// region), plain text, and the two DEC private modes this path uses (?2026 synchronized-output,
// ?25 cursor visibility). Throws loudly on anything it does not recognize -- the model must never
// silently diverge from what it did not understand.
class MiniScreen {
  constructor(cols, rows) {
    this.cols = cols;
    this.rows = rows;
    this.grid = Array.from({ length: rows }, () => ' '.repeat(cols));
    this.cursorRow = 1;
    this.cursorCol = 1;
    this.cursorVisible = true;
    this.pendingWrap = false; // xterm-style DEFERRED autowrap -- see putChar()
  }

  resize(cols, rows) {
    this.cols = cols;
    this.rows = rows;
    this.grid = Array.from({ length: rows }, () => ' '.repeat(cols));
    this.cursorRow = Math.min(this.cursorRow, rows) || 1;
    this.cursorCol = Math.min(this.cursorCol, cols) || 1;
    this.pendingWrap = false;
  }

  screen() { return this.grid.slice(); }

  cup(row, col) {
    this.cursorRow = Math.max(1, Math.min(this.rows, row || 1));
    this.cursorCol = Math.max(1, Math.min(this.cols, col || 1));
    this.pendingWrap = false;
  }

  el(mode) {
    const row = this.grid[this.cursorRow - 1] || ' '.repeat(this.cols);
    const idx = this.cursorCol - 1;
    let next;
    if (mode === 1) next = ' '.repeat(idx + 1) + row.slice(idx + 1);
    else if (mode === 0) next = row.slice(0, idx) + ' '.repeat(Math.max(0, this.cols - idx));
    else next = ' '.repeat(this.cols);
    this.grid[this.cursorRow - 1] = next.slice(0, this.cols).padEnd(this.cols, ' ');
  }

  ed(mode) {
    if (mode === 3) return; // scrollback-only clear -- nothing on the visible grid to do
    if (mode === 0 || mode === 1 || mode === 2) {
      this.grid = Array.from({ length: this.rows }, () => ' '.repeat(this.cols));
      return;
    }
    throw new Error(`MiniScreen: unsupported ED mode ${mode}`);
  }

  lf() {
    this.pendingWrap = false;
    if (this.cursorRow < this.rows) { this.cursorRow += 1; return; }
    this.grid.shift();
    this.grid.push(' '.repeat(this.cols));
  }

  cr() { this.cursorCol = 1; this.pendingWrap = false; }

  // xterm (and every real terminal) defers autowrap: writing the LAST column does not move the
  // cursor past the edge -- it sets a "pending wrap" flag and leaves the cursor sitting on the last
  // column. The wrap (cursor to col 1, line-feed/scroll) only happens lazily, on the NEXT character
  // written. A row that is repainted with content EXACTLY `cols` wide (the common case here -- every
  // row string is padded to the full width) must therefore NOT scroll the screen just because it
  // filled the last cell; only an explicit `\n` (LF, handled by cell-diff's own scroll patches)
  // scrolls. Every CUP/CR clears the pending flag (a fresh cursor placement is never "mid-wrap").
  putChar(ch) {
    if (this.pendingWrap) {
      this.pendingWrap = false;
      this.cursorCol = 1;
      this.lf();
    }
    const row = this.grid[this.cursorRow - 1];
    const idx = this.cursorCol - 1;
    this.grid[this.cursorRow - 1] = (row.slice(0, idx) + ch + row.slice(idx + 1)).slice(0, this.cols).padEnd(this.cols, ' ');
    if (this.cursorCol >= this.cols) this.pendingWrap = true;
    else this.cursorCol += 1;
  }

  write(data) {
    const s = String(data == null ? '' : data);
    let i = 0;
    const n = s.length;
    while (i < n) {
      const ch = s[i];
      if (ch === '\x1b') {
        if (s[i + 1] !== '[') throw new Error(`MiniScreen: unsupported escape ${JSON.stringify(s.slice(i, i + 8))}`);
        let j = i + 2;
        let params = '';
        while (j < n && !/[a-zA-Z]/.test(s[j])) { params += s[j]; j += 1; }
        if (j >= n) throw new Error('MiniScreen: unterminated CSI sequence');
        const final = s[j];
        this._csi(params, final);
        i = j + 1;
        continue;
      }
      if (ch === '\n') { this.lf(); i += 1; continue; }
      if (ch === '\r') { this.cr(); i += 1; continue; }
      if (ch === '\x07' || ch === '\x00') { i += 1; continue; } // BEL/NUL: harmless
      this.putChar(ch);
      i += 1;
    }
  }

  _csi(params, final) {
    if (params.startsWith('?')) {
      const mode = params.slice(1);
      if (final === 'h' || final === 'l') {
        if (mode === '2026') return; // synchronized-output envelope: no visible effect on a screen model
        if (mode === '25') { this.cursorVisible = final === 'h'; return; }
        throw new Error(`MiniScreen: unsupported private mode ?${mode}${final}`);
      }
      throw new Error(`MiniScreen: unsupported CSI ?${params}${final}`);
    }
    if (final === 'H' || final === 'f') {
      const [r, c] = params.split(';');
      this.cup(r ? parseInt(r, 10) : 1, c ? parseInt(c, 10) : 1);
      return;
    }
    if (final === 'K') { this.el(params ? parseInt(params, 10) : 0); return; }
    if (final === 'J') { this.ed(params ? parseInt(params, 10) : 0); return; }
    if (final === 'm') return; // SGR: the mirror never emits color
    throw new Error(`MiniScreen: unsupported CSI ${params}${final}`);
  }
}

// -------------------------------------------------------------------------------------------------
// The scripted ground truth. A 10x6 grid; the last row is the "composer" row. Plain text only (no
// ANSI) -- this keeps the emitted patches limited to the sequences MiniScreen understands, which is
// the point: the harness must be able to tell the difference between "today's delivery path lost a
// frame" and "our own toy renderer didn't understand a byte".
class Mirror {
  constructor(cols, rows) {
    this.cols = cols;
    this.rows = rows;
    this.rowAnsi = Array.from({ length: rows }, () => ' '.repeat(cols));
    this.cursor = { row: rows, col: 1, visible: true };
    this.revision = 0;
    this._alphabet = '0123456789abcdefghijklmnopqrstuvwxyz'.split('');
  }

  typeChar(rand) {
    const ch = pick(rand, this._alphabet);
    const r = this.rows;
    let col = this.cursor.col;
    if (col > this.cols) { this._scroll(); col = 1; }
    let row = this.rowAnsi[r - 1];
    row = (row.slice(0, col - 1) + ch + row.slice(col)).padEnd(this.cols, ' ').slice(0, this.cols);
    this.rowAnsi[r - 1] = row;
    this.cursor = { row: r, col: col + 1, visible: true };
    this.revision += 1;
  }

  scrollLine(rand) {
    this._scroll();
    const ch = pick(rand, this._alphabet);
    this.rowAnsi[this.rows - 1] = ch.repeat(Math.min(this.cols, 3)).padEnd(this.cols, ' ');
    this.cursor = { row: this.rows, col: 1, visible: true };
    this.revision += 1;
  }

  _scroll() {
    this.rowAnsi = this.rowAnsi.slice(1).concat([' '.repeat(this.cols)]);
  }

  clearScreen() {
    this.rowAnsi = Array.from({ length: this.rows }, () => ' '.repeat(this.cols));
    this.cursor = { row: 1, col: 1, visible: true };
    this.revision += 1;
  }

  resize(cols, rows) {
    this.cols = cols;
    this.rows = rows;
    this.rowAnsi = Array.from({ length: rows }, () => ' '.repeat(cols));
    this.cursor = { row: rows, col: 1, visible: true };
    this.revision += 1;
  }

  extractGrid() {
    // A fresh array/object EVERY call: the emitter keeps a reference to a past grid as its diff
    // base (delivery.state.ackedGrid), so returning the SAME array we mutate in place would make
    // every diff see "no change" the instant this method is called again.
    return { cols: this.cols, rows: this.rows, rowAnsi: this.rowAnsi.slice(), cursor: { ...this.cursor } };
  }
}

// -------------------------------------------------------------------------------------------------
// Real emitter, wrapped in the adapter interface. `world.enqueueFrame`/`world.armSkipNextFrame` are
// installed by createChaosWorld.
function todayEmitterAdapter(world) {
  const em = createFrameEmitter({
    send: (id, frame) => {
      world.stats.framesSent += 1;
      // The backpressure skip decision now belongs to the SERVER LAYER (server.js's
      // ws-send-admission 1 MiB check + _postFrameUndeliverable), not the emitter adapter --
      // this just asks it whether the frame it was about to hand off is admitted.
      if (world.serverLayer.consumeArmedBackpressureSkip()) {
        world.stats.framesSkipped += 1;
        // The emitter answered; the server layer's admission check ate it. The deadline judges
        // the emitter (it did its job; delivery was the server layer's call).
        if (frame.keyframe) world.keyframeDeliveries.push({ seq: frame.seq, atMs: world.clockMs, skipped: true });
        // Deferred: calling noteUndeliverable synchronously here would run BEFORE emit() finishes
        // stamping s.inFlightSeq/s.dirty for THIS frame (send() fires mid-emit()), so its effect
        // would be silently overwritten the instant emit() returns. Run it right after the current
        // top-level emitter call completes instead (see drainDeferred() in runSchedule).
        world.deferredUndeliverable.push({
          id,
          ctx: {
            clientId: world.clientId, socketGeneration: world.socketGeneration, seq: frame.seq,
            reason: 'backpressure', wasKeyframe: !!frame.keyframe,
          },
        });
        return;
      }
      if (frame.keyframe) world.keyframeDeliveries.push({ seq: frame.seq, atMs: world.clockMs });
      world.pendingServerToClient.push({ atMs: world.clockMs, frame });
    },
    extractGrid: () => world.mirror.extractGrid(),
    now: () => world.clockMs,
    frameOpts: { minIntervalMs: 16, maxIntervalMs: 50 },
  });
  return {
    raw: em,
    attach: (opts) => em.noteClientAttached(world.sessionId, world.clientId, { socketGeneration: world.socketGeneration, ...opts }),
    detach: (opts) => em.noteClientDetached(world.sessionId, world.clientId, { socketGeneration: world.socketGeneration, ...opts }),
    mirrorUpdated: (ctx) => em.onMirrorUpdated(world.sessionId, ctx || {}),
    ack: (seq, ctx) => em.onAck(world.sessionId, seq, { clientId: world.clientId, socketGeneration: world.socketGeneration, ...ctx }),
    // The emitter's onNack/
    // refuseKeyframe are deleted along with the content-fence mechanism they served. No real
    // caller sends a content NACK any more (the fix removed public/js/state-sync-client.js's
    // sendNack), so this is a no-op kept only so an accidental 'nack' fault schedule entry (there
    // is none in FAULT_KINDS today) degrades safely instead of throwing.
    nack: () => {},
    keyframeReq: (ctx) => em.onKeyframeReq(world.sessionId, { clientId: world.clientId, socketGeneration: world.socketGeneration, ...ctx }),
    skipNext: () => { world.serverLayer.armBackpressureSkip(); },
    sweep: (nowMs, opts) => em.sweepStalledInFlight(nowMs, opts),
  };
}

// -------------------------------------------------------------------------------------------------
// (delivery-path reset): the server layer sitting between the emitter adapter and the
// client adapter, modeling the three server.js rules a keyframe-req/frame/subscription passes
// through before reaching the emitter or the wire:
//   - subscription: an unsubscribe fault detaches (the emitter's noteClientDetached), then a
//     resubscribe re-attaches -- the same detach-notification-then-attach sequence
//     _notifyStateSyncClientDetached / _subscribeStateSyncClient drive in production, and the
//     input planFrameFanout's isSubscribed authority reads.
//   - backpressure skip: the server layer (not the emitter) decides a frame is undeliverable and
//     tells the emitter via noteUndeliverable({seq, reason:'backpressure', wasKeyframe}) -- see
//     ws-send-admission.js's 1 MiB check + server.js's _postFrameUndeliverable.
//   - keyframe requests: every request passes through the REAL decideKeyframeFloor (250ms
//     trailing floor) before reaching the emitter, with the trailing relay scheduled via
//     world.setTimer -- the same shape as server.js's _requestKeyframeGrant.
function createServerLayer(world) {
  return {
    // -- subscription (planFrameFanout eligibility) --------------------------------
    isSubscribed: (_client, _sessionId) => world.subscribed,
    unsubscribeThenSubscribe: () => {
      world.subscribed = false;
      world.emitterAdapter.detach({});
      world.subscribed = true;
      world.emitterAdapter.attach({});
    },
    // planFrameFanout eligibility check for the harness's single synthetic client -- exercises
    // the REAL production targeting/subscription decision (invalid-baseline is deleted,
    // targeting + subscription are the only eligibility tests left) even though this harness
    // only ever has one client to plan for.
    isEligible: () => {
      const client = { clientId: world.clientId, socketGeneration: world.socketGeneration, readyState: 1 };
      const plan = planFrameFanout([client], {
        isSubscribed: (c, sessionId) => world.serverLayer.isSubscribed(c, sessionId),
        sessionId: world.sessionId,
        frameKind: 'diff',
      });
      return plan.deliverTo.length > 0;
    },
    // -- backpressure skip (ws-send-admission's 1 MiB check, server-owned) -------------
    armBackpressureSkip: () => { world._backpressureSkipArmed = true; },
    consumeArmedBackpressureSkip: () => {
      const armed = world._backpressureSkipArmed;
      world._backpressureSkipArmed = false;
      return armed;
    },
    // -- keyframe-req (the 250ms trailing floor, server.js's _requestKeyframeGrant) ----
    requestKeyframe: (ctx) => {
      const now = world.clockMs;
      // The deadline clock starts when the request REACHES the server layer (the client's own
      // expectation), not when it eventually relays to the emitter -- exactly what a real
      // client waiting on server.js's _requestKeyframeGrant experiences.
      world.keyframeRequests.push({ atMs: now, reason: ctx.reason, requestToken: ctx.requestToken });
      const decision = decideKeyframeFloor(world._keyframeFloorAt, world.sessionId, now);
      if (decision.action === 'send') {
        if (world._keyframeFloorTimer) world._keyframeFloorTimer.cancelled = true;
        world._keyframeFloorTimer = null;
        world.emitterAdapter.keyframeReq(ctx);
        return;
      }
      // Inside the floor: one trailing timer per session, latest ctx wins (server.js: "a second
      // request arriving before it fires just updates the pending opts -- never a second timer").
      if (world._keyframeFloorTimer && !world._keyframeFloorTimer.cancelled) {
        world._keyframeFloorTimer.pendingCtx = ctx;
        return;
      }
      const timer = { cancelled: false, pendingCtx: ctx };
      world._keyframeFloorTimer = timer;
      world.setTimer(now + decision.dueInMs, () => {
        if (timer.cancelled) return;
        world._keyframeFloorTimer = null;
        world._keyframeFloorAt.set(world.sessionId, { lastSentAt: world.clockMs });
        world.emitterAdapter.keyframeReq(timer.pendingCtx);
      });
    },
  };
}

// Real client applier, wrapped in the adapter interface.
function todayClientAdapter(world) {
  const screen = new MiniScreen(world.mirror.cols, world.mirror.rows);
  const session = {};
  const term = {
    get cols() { return screen.cols; },
    get rows() { return screen.rows; },
    write(data, cb) {
      const run = () => { screen.write(data); if (typeof cb === 'function') cb(); };
      // xterm's write queue is FIFO: a slow write holds back every write behind it.
      const delay = world._delayNextWriteMs;
      world._delayNextWriteMs = 0;
      const tail = world.pendingWriteCallbacks[world.pendingWriteCallbacks.length - 1];
      const atMs = Math.max(world.clockMs + delay, tail ? tail.atMs : 0);
      if (tail || atMs > world.clockMs) world.pendingWriteCallbacks.push({ atMs, run });
      else run();
    },
  };
  const deps = {
    sendAck: (seq, proof) => {
      world.stats.acksSent += 1;
      world.enqueueClientToServer({ type: 'ack', seq, proof });
      return true;
    },
    sendNack: (payload) => {
      world.stats.nacksSent += 1;
      world.enqueueClientToServer({ type: 'nack', seq: payload.seq, proof: payload });
    },
    requestKeyframe: (reason) => {
      world.stats.keyframeReqsSent += 1;
      const requestToken = `req-${world.clockMs}-${world.stats.keyframeReqsSent}`;
      world.enqueueClientToServer({ type: 'keyframe-req', requestToken, reason });
    },
    // The real deadline watchdog uses a REAL setTimeout internally (public/js/state-sync-client.js
    // _writeFrameChunk); this harness never lets a write callback go unresolved (runSchedule always
    // drains pendingWriteCallbacks before asserting), so a very large value here is a safety margin,
    // never a real sleep -- it is cleared synchronously the moment our own virtual-clock queue fires
    // the callback, never by elapsed wall time.
    writeCallbackTimeoutMs: 2_000_000_000,
    reportError: (scope, error) => {
      world.violations.push({ kind: 'client-error', atStep: world.stepIndex, detail: `${scope}: ${error && error.message}` });
    },
  };
  return {
    receive(frame) { StateSyncClient.applyFrame(session, term, frame, deps); },
    delayNextWrite(ms) { world._delayNextWriteMs = ms; },
    screen: () => screen.screen(),
    cursor: () => ({ row: screen.cursorRow, col: screen.cursorCol, visible: screen.cursorVisible }),
    dims: () => ({ cols: screen.cols, rows: screen.rows }),
    resize(cols, rows) { screen.resize(cols, rows); },
    resetBaseline(reason) { StateSyncClient.resetFrameApplyState(session, reason); },
  };
}

// -------------------------------------------------------------------------------------------------
function createChaosWorld({ seed, emitterFactory = todayEmitterAdapter, clientFactory = todayClientAdapter }) {
  const world = {
    seed: seed >>> 0,
    rand: mulberry32(seed >>> 0),
    clockMs: 1000,
    stepIndex: 0,
    sessionId: 's1',
    clientId: 'viewer-a',
    socketGeneration: 1,
    mirror: new Mirror(10, 6),
    violations: [],
    stats: {
      framesSent: 0, framesSkipped: 0, keyframeRefusals: 0,
      acksSent: 0, acksDropped: 0, acksDelayed: 0,
      nacksSent: 0, keyframeReqsSent: 0,
    },
    pendingServerToClient: [],
    pendingClientToServer: [],
    pendingWriteCallbacks: [],
    keyframeRequests: [],
    keyframeDeliveries: [],
    deferredUndeliverable: [],
    _delayNextWriteMs: 0,
    _dropNextAck: false,
    _delayNextAckMs: 0,
    // -- Server layer state --
    subscribed: true,
    _backpressureSkipArmed: false,
    _keyframeFloorAt: new Map(),
    _keyframeFloorTimer: null,
  };
  world.enqueueClientToServer = (msg) => {
    if (msg.type === 'ack' && world._dropNextAck) {
      world._dropNextAck = false;
      world.stats.acksDropped += 1;
      return;
    }
    let delay = 0;
    if (msg.type === 'ack' && world._delayNextAckMs > 0) {
      delay = world._delayNextAckMs;
      world._delayNextAckMs = 0;
      world.stats.acksDelayed += 1;
    }
    // Ordered channel: a delayed message holds back everything sent after it.
    const tail = world.pendingClientToServer[world.pendingClientToServer.length - 1];
    world.pendingClientToServer.push({ atMs: Math.max(world.clockMs + delay, tail ? tail.atMs : 0), msg });
  };
  // Virtual timers for adapters (e.g. a keyframe floor's trailing edge). advanceClock fires each one
  // AT its own time, never at the end of the jump, so a deadline measured in virtual ms stays honest.
  world.timers = [];
  world.setTimer = (atMs, run) => {
    world.timers.push({ atMs: Math.max(atMs, world.clockMs), run });
    world.timers.sort((a, b) => a.atMs - b.atMs);
  };
  // The server layer must exist before the emitter adapter is built -- its `send` callback
  // consults world.serverLayer.consumeArmedBackpressureSkip() synchronously.
  world.serverLayer = createServerLayer(world);
  world.emitterAdapter = emitterFactory(world);
  world.clientAdapter = clientFactory(world);
  return world;
}

// -------------------------------------------------------------------------------------------------
function drainDeferred(world) {
  while (world.deferredUndeliverable.length) {
    const { id, ctx } = world.deferredUndeliverable.shift();
    world.emitterAdapter.raw.noteUndeliverable(id, ctx);
  }
}

// Every queue models an ORDERED channel (a WebSocket, xterm's write queue): an item can be late, it
// can never overtake the one enqueued before it. takeDue returns the due prefix in enqueue order and
// stops at the first item that is not due yet.
function takeDue(queue, nowMs) {
  let n = 0;
  while (n < queue.length && queue[n].atMs <= nowMs) n += 1;
  return queue.splice(0, n);
}

function deliverDueMessages(world) {
  drainDeferred(world);
  for (const item of takeDue(world.pendingServerToClient, world.clockMs)) {
    world.clientAdapter.receive(item.frame);
  }
  for (const item of takeDue(world.pendingClientToServer, world.clockMs)) {
    const { msg } = item;
    // v1 (today's) frames call deps.sendAck(seq, undefined) -- msg.proof is undefined and the
    // ack ctx below must carry NO gridRevision/surfaceEpoch/contentVerified keys at all (an
    // unverified v1 ack), matching v2ProofMatches' "no proof offered" acceptance path exactly
    // the way the real server-side ws handler does for a v1 client.
    if (msg.type === 'ack') world.emitterAdapter.ack(msg.seq, { ...msg.proof });
    else if (msg.type === 'nack') world.emitterAdapter.nack(msg.seq, msg.proof);
    else if (msg.type === 'keyframe-req') {
      // Every keyframe-req now passes through the server layer's real 250ms trailing
      // floor (decideKeyframeFloor) before it ever reaches the emitter -- see
      // serverLayer.requestKeyframe, which records world.keyframeRequests itself (the deadline
      // clock starts when the request REACHES the server layer, not the emitter: time spent
      // behind a delayed ack on the ordered channel is network delay, which no delivery design
      // can remove; time spent behind the floor is the mechanism under test).
      world.serverLayer.requestKeyframe({ requestToken: msg.requestToken, reason: msg.reason });
    }
    drainDeferred(world);
  }
  for (const item of takeDue(world.pendingWriteCallbacks, world.clockMs)) item.run();
  drainDeferred(world);
}

function advanceClock(world, ms) {
  const target = world.clockMs + ms;
  while (world.timers.length && world.timers[0].atMs <= target) {
    const timer = world.timers.shift();
    world.clockMs = Math.max(world.clockMs, timer.atMs);
    deliverDueMessages(world);
    timer.run();
    deliverDueMessages(world);
  }
  world.clockMs = target;
}

const FAULT_KINDS = [
  'drop-ack', 'delay-ack', 'skip-frame-backpressure', 'replace-socket',
  'resize-grid', 'unsubscribe-subscribe', 'keyframe-burst', 'delay-write-callback',
];

function injectFault(world) {
  const kind = pick(world.rand, FAULT_KINDS);
  const emitterAdapter = world.emitterAdapter;
  const clientAdapter = world.clientAdapter;
  switch (kind) {
    case 'drop-ack':
      world._dropNextAck = true;
      break;
    case 'delay-ack':
      world._delayNextAckMs = randInt(world.rand, 1, 5000);
      break;
    case 'skip-frame-backpressure':
      // The skip decision belongs to the server layer now (ws-send-admission's 1 MiB
      // check), not the emitter -- arm it there; the emitter adapter's send() callback consults
      // it via consumeArmedBackpressureSkip().
      world.serverLayer.armBackpressureSkip();
      emitterAdapter.mirrorUpdated({});
      break;
    case 'replace-socket': {
      emitterAdapter.detach({});
      world.socketGeneration += 1;
      clientAdapter.resetBaseline('socket-generation-change');
      emitterAdapter.attach({});
      break;
    }
    case 'resize-grid': {
      const cols = randInt(world.rand, 6, 14);
      const rows = randInt(world.rand, 4, 8);
      world.mirror.resize(cols, rows);
      clientAdapter.resize(cols, rows);
      break;
    }
    case 'unsubscribe-subscribe':
      // Modeled through the server layer -- the detach notification, then attach, the
      // same sequence _notifyStateSyncClientDetached / _subscribeStateSyncClient drive in
      // production, and the input planFrameFanout's isSubscribed authority reads.
      world.serverLayer.unsubscribeThenSubscribe();
      break;
    case 'keyframe-burst':
      // Every request in the burst passes through the same server-layer floor a single
      // request would -- the real behavior (server.js's _requestKeyframeGrant) collapses a burst
      // arriving inside the floor into ONE trailing relay (latest requestToken wins), not 200.
      for (let i = 0; i < 200; i += 1) {
        world.serverLayer.requestKeyframe({ requestToken: `burst-${world.clockMs}-${i}`, reason: 'burst' });
      }
      break;
    case 'delay-write-callback':
      clientAdapter.delayNextWrite(randInt(world.rand, 1, 5000));
      break;
    default:
      break;
  }
  return kind;
}

const MUTATE_KINDS = ['type', 'scroll', 'clear'];

function mutateMirror(world) {
  const kind = pick(world.rand, MUTATE_KINDS);
  if (kind === 'type') world.mirror.typeChar(world.rand);
  else if (kind === 'scroll') world.mirror.scrollLine(world.rand);
  else world.mirror.clearScreen();
  return kind;
}

function screensEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

// -------------------------------------------------------------------------------------------------
// runSchedule(world, steps, opts): PRNG-driven schedule. Each step is a mirror mutation, a message
// delivery, a fault injection (opts.faultRate, default ~10%), or a clock advance; faults stop after
// the last scheduled step, then 5,000 more virtual ms of fault-free draining runs before the
// convergence assertion. `opts.faultRate: 0` drives a fault-free schedule (used to pin that the
// harness's OWN plumbing converges with nothing injected -- tests/state-sync-delivery-chaos.test.js).
function runSchedule(world, steps = 400, opts = {}) {
  const faultRate = Number.isFinite(opts.faultRate) ? opts.faultRate : 0.1;
  if (!world.emitterAdapter.attach({})) {
    world.violations.push({ kind: 'attach-refused', atStep: 0, detail: 'initial attach was refused' });
  }
  deliverDueMessages(world);
  let lastSweepAt = world.clockMs;

  for (let step = 0; step < steps; step += 1) {
    world.stepIndex = step;
    const r = world.rand();
    if (r < faultRate) {
      const kind = injectFault(world);
      world.stats[`fault_${kind}`] = (world.stats[`fault_${kind}`] || 0) + 1;
    } else if (r < faultRate + 0.45) {
      mutateMirror(world);
      world.emitterAdapter.mirrorUpdated({});
    } else {
      deliverDueMessages(world);
    }
    const advanceMs = randInt(world.rand, 5, 200);
    advanceClock(world, advanceMs);
    deliverDueMessages(world);
    if (world.clockMs - lastSweepAt >= 1000) {
      world.emitterAdapter.sweep(world.clockMs, { stallMs: 3000 });
      lastSweepAt = world.clockMs;
      deliverDueMessages(world);
    }
  }

  // Faults stop. Drain 5,000 more virtual ms so any recoverable state gets a chance to settle.
  // Run the full fixed window (not just "while something is pending"): onMirrorUpdated's OWN emit
  // attempt is refused (not queued) by the plain frame-rate gate with no `dirty` latch to remember
  // it (lib/state-sync/frame-emitter.js emit()'s `onRefused(id, 'rate', ...)` branch), so a mirror
  // mutation immediately followed by nothing else offers no second chance to flush without a further
  // onMirrorUpdated call -- exactly what a live PTY continuously provides in production and what
  // this drain window must model, or the harness would flag its OWN schedule tail (mutation right
  // before faults stop) as a "today's path lost a frame" violation that isn't one.
  // Recovery bound = lost-ack stall (3000) + sweep period (1000) + one frame's flight; 3500 was shorter
  // than the path's own designed recovery time.
  const drainDeadline = world.clockMs + (Number(opts.drainMs) || 5000);
  while (world.clockMs < drainDeadline) {
    advanceClock(world, 50);
    world.emitterAdapter.mirrorUpdated({});
    deliverDueMessages(world);
    if (world.clockMs - lastSweepAt >= 1000) {
      world.emitterAdapter.sweep(world.clockMs, { stallMs: 3000 });
      lastSweepAt = world.clockMs;
      deliverDueMessages(world);
    }
  }
  // Final unconditional flush: the bounded loop above only delivers messages whose scheduled time
  // has arrived. A delay-ack/delay-write-callback fault arms a flag consumed by the NEXT ack/write,
  // whenever that happens -- if the frame carrying it is only delivered THIS late (e.g. inside this
  // very flush), the newly scheduled item's atMs can land past whatever fixed margin we jump to.
  // Keep jumping the clock forward and re-draining (bounded iterations, still all virtual time --
  // never a real sleep) until every queue is empty. Every real-but-huge internal write-callback-
  // timeout setTimeout in state-sync-client.js is cleared the instant its callback runs, so an
  // un-drained queue here is exactly the dangling-handle bug the "no real timers" rule exists to
  // prevent -- it wouldn't show up as a JS hang, only as a process that never exits.
  for (let guard = 0; guard < 64; guard += 1) {
    if (!world.pendingServerToClient.length && !world.pendingClientToServer.length
      && !world.pendingWriteCallbacks.length && !world.deferredUndeliverable.length
      && !world.timers.length) break;
    advanceClock(world, 6000);
    world.emitterAdapter.mirrorUpdated({});
    deliverDueMessages(world);
    world.emitterAdapter.sweep(world.clockMs, { stallMs: 3000 });
    deliverDueMessages(world);
  }
  if (world.pendingServerToClient.length || world.pendingClientToServer.length
    || world.pendingWriteCallbacks.length || world.deferredUndeliverable.length) {
    world.violations.push({
      kind: 'undrained-queue',
      atStep: world.stepIndex,
      detail: `pendingServerToClient=${world.pendingServerToClient.length} pendingClientToServer=${world.pendingClientToServer.length} pendingWriteCallbacks=${world.pendingWriteCallbacks.length} deferredUndeliverable=${world.deferredUndeliverable.length}`,
    });
  }

  // Every keyframe request issued while attached should be answered by a keyframe delivery within
  // 250+50 virtual ms. Today's path is known to violate this in places -- record, never crash.
  const KEYFRAME_DEADLINE_MS = 250 + 50;
  for (const request of world.keyframeRequests) {
    const answered = world.keyframeDeliveries.some((d) => d.atMs >= request.atMs && d.atMs - request.atMs <= KEYFRAME_DEADLINE_MS);
    if (!answered) {
      world.violations.push({
        kind: 'keyframe-req-deadline',
        atStep: world.stepIndex,
        detail: `request @${request.atMs} (${request.reason}) not answered by a keyframe within ${KEYFRAME_DEADLINE_MS}ms`,
      });
    }
  }

  const clientScreen = world.clientAdapter.screen();
  const clientCursor = world.clientAdapter.cursor();
  const mirrorRows = world.mirror.rowAnsi;
  const rowsMatch = screensEqual(clientScreen, mirrorRows);
  const cursorMatch = clientCursor.row === world.mirror.cursor.row && clientCursor.col === world.mirror.cursor.col;
  if (!rowsMatch || !cursorMatch) {
    world.violations.push({
      kind: 'non-convergent',
      atStep: world.stepIndex,
      detail: `rowsMatch=${rowsMatch} cursorMatch=${cursorMatch} client=${JSON.stringify(clientScreen)} mirror=${JSON.stringify(mirrorRows)}`,
    });
  }
  const converged = world.violations.length === 0;
  if (!converged) {
    // eslint-disable-next-line no-console
    console.error(`[delivery-chaos] seed=${world.seed} FAILED: ${world.violations.map((v) => v.kind).join(',')}`);
  }
  return { converged, violations: world.violations, stats: world.stats, seed: world.seed };
}

module.exports = {
  mulberry32,
  MiniScreen,
  Mirror,
  createChaosWorld,
  todayEmitterAdapter,
  todayClientAdapter,
  runSchedule,
};
