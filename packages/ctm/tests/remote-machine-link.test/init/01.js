'use strict';
const S = require('../state');
const validV2 = require('../parts/01-valid-v2');
const assert = require('node:assert/strict');
const path = require('node:path');



// Remote machine hub sessions — the hub-side live-plane relay, unit half.
//
// Hermetic by construction: lib/remote-machine-link.js is driven with an injected WebSocket, an
// injected timer harness (H-hygiene: NO real sleep for backoff, heartbeat OR the 60 s idle close)
// and an injected mirror-session lookup, so this file never loads db.js / server.js and never opens
// a socket. It pins the module contracts that have no HTTP surface:
//
//   * full-jitter backoff schedule, capped, and reset on a successful handshake;
//   * two missed WS pings -> reconnect (and one pong -> not a reconnect);
//   * one upstream link per machine no matter how many sessions/sockets view it;
//   * viewer refcounting and the 60 s idle close after the LAST viewer leaves;
//   * verbatim forwarding — the ORIGINAL clientMessageId crosses, never a re-minted one;
//   * reply frames routed to the ORIGINATING hub socket only, normal frames fanned out;
//   * `image-deliver-now` (remote session image upload forwarding)
//     crosses for a MIRROR id and takes the local handler for a local one;
//   * a LOCAL session's message is untouched by the intercept (returns false, opens nothing).
//
// The live two-host path (real box PTY echo, prompt relay, link-kill convergence, burst rate) is
// tests-integration/remote-machine-create.test.js.

{ const __split_t = require('node:test'); S.test = __split_t.test; S.describe = __split_t.describe; S.before = __split_t.before; S.after = __split_t.after; }


S.link = require('../../../lib/remote-machine-link');

{ const __split_t = require('../../helpers/remote-machine-link-fixtures'); S.BOX = __split_t.BOX; S.BOX_URL = __split_t.BOX_URL; S.FakeBoxSocket = __split_t.FakeBoxSocket; S.makeDeps = __split_t.makeDeps; S.fakeCtx = __split_t.fakeCtx; S.readyLink = __split_t.readyLink; S.fakeRes = __split_t.fakeRes; }

// ---------------------------------------------------------------------------------------------

S.test('dial: the link opens ONE peer socket with the peer bearer and answers hello with client-info before anything else', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  const l = S.link.openLink(S.BOX, h.deps);

  assert.equal(S.FakeBoxSocket.instances.length, 1, 'exactly one upstream socket');
  const socket = S.FakeBoxSocket.last();
  assert.equal(socket.url, 'ws://127.0.0.1:9/ws', 'the machine url is upgraded to ws and /ws');
  assert.equal(socket.options.headers.Authorization, 'Bearer peer-token', 'the peer bearer authenticates the link');
  assert.equal(socket.options.headers['X-CTM-Sync-Peer'], 'ctm-hub');
  assert.deepEqual(socket.sent, [], 'nothing may be sent before the box says hello');

  socket.hello();
  assert.deepEqual(socket.sent, [{
    type: 'client-info', terminalProtocol: 7, assetEpoch: 'epoch-1', surface: 'machine-hub',
    // Relay frame-v2 negotiation (box session mouse): the peer
    // handshake declares frameContentV2 so the box sends `frame-v2` (which carries surface.mouse).
    terminalCapabilities: { frameContentV2: true },
  }], 'the handshake is the browser-faithful client-info, and it goes first');
  assert.equal(l.ready, true);
  assert.equal(h.timers.intervalCount(), 1, 'the liveness interval starts on a successful handshake');
  S.link._resetForTests();
});

S.test('backoff: full-jitter, capped at 30 s, and reset by a successful handshake', (t) => {
  // Pins today's reset-on-handshake = the CTM_LINK_QUALITY_ADAPT=0 path; with the flag on the reset
  // waits for 10 s of stable link (link quality, tests/remote-machine-link-resume.test.js).
  const prevAdapt = process.env.CTM_LINK_QUALITY_ADAPT;
  process.env.CTM_LINK_QUALITY_ADAPT = '0';
  t.after(() => { if (prevAdapt === undefined) delete process.env.CTM_LINK_QUALITY_ADAPT; else process.env.CTM_LINK_QUALITY_ADAPT = prevAdapt; });
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps({ random: () => 1 });

  // Full jitter: random() * min(cap, base * 2^attempt). With random === 1 the delay is the ceiling.
  assert.equal(S.link.backoffDelayMs(0, h.deps), 500, 'attempt 0 ceiling is the 500 ms base');
  assert.equal(S.link.backoffDelayMs(1, h.deps), 1000);
  assert.equal(S.link.backoffDelayMs(2, h.deps), 2000);
  assert.equal(S.link.backoffDelayMs(10, h.deps), 30000, 'the ceiling never exceeds the 30 s cap');
  assert.equal(S.link.backoffDelayMs(50, h.deps), 30000);
  const zero = S.makeDeps({ random: () => 0 });
  assert.equal(S.link.backoffDelayMs(3, zero.deps), 0, 'full jitter can land anywhere in [0, ceiling)');

  // A failed dial schedules exactly one reconnect.
  const l = S.link.openLink(S.BOX, h.deps);
  const first = S.FakeBoxSocket.last();
  first.emit('close');
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [500], 'a dead socket arms one reconnect timer at attempt 0');
  assert.equal(l.ready, false);
  assert.equal(l.attempts, 1, 'the attempt counter advanced');

  // Success resets the counter: after a handshake the next failure starts at the 500 ms ceiling
  // again instead of doubling.
  h.timers.fireNextTimeout(); // reconnect -> dial #2
  const second = S.FakeBoxSocket.last();
  assert.notEqual(second, first, 'the reconnect dials a NEW socket');
  second.hello();
  assert.equal(l.attempts, 0, 'a successful handshake resets the backoff attempt counter');
  second.emit('close');
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [500], 'attempt 0 again -> the base of the schedule, not 1 s');

  // Consecutive failures double (and stay capped): the schedule a caller can rely on.
  S.link._resetForTests();
  const tail = S.makeDeps({ random: () => 1 });
  S.link.openLink(S.BOX, tail.deps);
  const delays = [];
  for (let i = 0; i < 4; i += 1) {
    S.FakeBoxSocket.last().emit('close');
    delays.push(tail.timers.pendingTimeoutDelays()[0]);
    tail.timers.fireNextTimeout();
  }
  S.FakeBoxSocket.last().emit('close');
  delays.push(tail.timers.pendingTimeoutDelays()[0]);
  assert.deepEqual(delays, [500, 1000, 2000, 4000, 8000], 'each consecutive failed dial doubles the ceiling');
  S.link._resetForTests();
});

S.test('a missing peer credential is terminal (one report, NO reconnect timer) and the next acquire dials', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const warnings = [];
  const noCred = S.makeDeps({ authHeaders: () => null, log: { warn: (message) => warnings.push(message) } });

  const l = S.link.openLink(S.BOX, noCred.deps);
  assert.ok(l, 'the link object still exists — the caller degrades, this is not a throw');
  assert.equal(S.FakeBoxSocket.instances.length, 0, 'no socket is opened without a credential');
  assert.equal(noCred.timers.pendingTimeoutDelays().length, 0, 'NO reconnect timer is armed (env only changes on restart)');
  assert.equal(l.state, 'credential_missing', 'the link parks in a terminal state instead of dialling forever');
  assert.equal(warnings.length, 1, 'reported exactly once');
  assert.match(warnings[0], /CTM_SYNC_PEER_TOKEN/, 'the report names the env var the operator has to set');
  assert.match(warnings[0], /Box Alpha/, 'and the machine');

  // A second acquire while the credential is still missing stays quiet: the state is terminal, so
  // neither a report nor a timer may accumulate per attempt.
  S.link.openLink(S.BOX, noCred.deps);
  assert.equal(warnings.length, 1, 'the terminal state is reported once, never once per acquire');
  assert.equal(noCred.timers.pendingTimeoutDelays().length, 0, 'still no timer');

  // The hub restarted with CTM_SYNC_PEER_TOKEN set: the next explicit acquire dials normally.
  const withCred = S.makeDeps();
  const again = S.link.openLink(S.BOX, withCred.deps);
  assert.equal(again, l, 'the same link is reused');
  assert.equal(S.FakeBoxSocket.instances.length, 1, 'an acquire after the credential appears dials');
  const socket = S.FakeBoxSocket.last();
  assert.equal(socket.options.headers.Authorization, 'Bearer peer-token', 'with the peer bearer');
  socket.hello();
  assert.equal(l.ready, true, 'and the link comes up normally');
  assert.equal(l.state, 'idle', 'the terminal state is cleared by a successful dial');
  S.link._resetForTests();
});

S.test('liveness: two missed WS pings force a reconnect, and a pong in between does not', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  const { link: l, socket } = S.readyLink(h);

  S.link.heartbeatTick(l, h.deps);
  assert.equal(socket.pings, 1, 'the tick pings the box');
  assert.equal(l.pingMisses, 1);
  socket.emit('pong');
  assert.equal(l.pingMisses, 0, 'a pong clears the miss count');
  S.link.heartbeatTick(l, h.deps);
  assert.equal(l.pingMisses, 1);
  assert.equal(socket.terminated, false, 'one miss is not a reconnect');

  S.link.heartbeatTick(l, h.deps); // miss #2
  assert.equal(l.pingMisses, 2);
  assert.equal(socket.terminated, false, 'still not a reconnect at 2 misses — the NEXT tick reconnects');
  S.link.heartbeatTick(l, h.deps); // 2 misses -> reconnect
  assert.equal(socket.terminated, true, 'two missed pings reconnect the link');
  assert.equal(l.ready, false);
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [250], 'the reconnect is scheduled (attempt 0, jittered)');
  S.link._resetForTests();
});

// Rewrite of the old "one link per machine" pin: the invariant is now
// "≤ 1 VIEWER link per (machine, hub socket) + ≤ 1 control link", so two hub sockets on one machine
// get two links (and therefore two box deliveries), while one socket viewing several sessions keeps
// exactly one link.
S.test('one VIEWER link per (machine, hub socket) — ctx a views s1+s2 on one socket, ctx b views s3 on another', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  h.mirrors.set('s2', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  h.mirrors.set('s3', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });

  const a = S.fakeCtx('a');
  const b = S.fakeCtx('b');
  assert.equal(S.link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps), true);
  assert.equal(S.link.interceptRelay(a.ctx, { type: 'attach', id: 's2' }, h.deps), true);
  assert.equal(S.link.interceptRelay(b.ctx, { type: 'attach', id: 's3' }, h.deps), true);

  assert.equal(S.FakeBoxSocket.instances.length, 2, 'one box socket per hub socket: ctx a keeps ONE link for two sessions, ctx b gets its own');
  assert.equal(S.link.listLinks().length, 2, 'link count is bounded by (machine, hub socket), not by sessions');
  assert.deepEqual(S.link.listLinks().map((l) => l.kind), ['viewer', 'viewer'],
    'both are viewer links — no catalog call was made, so there is no control link');
  assert.equal(S.link.listLinks().some((l) => l.kind === 'control'), false);

  const [socketA, socketB] = S.FakeBoxSocket.instances;
  socketA.hello();
  socketB.hello();
  assert.deepEqual(socketA.sentTypes(), ['client-info', 'attach', 'keyframe-req', 'wake', 'attach', 'keyframe-req', 'wake'],
    'ctx a\'s link attaches BOTH sessions it views (and keyframe-requests + wakes each) exactly once');
  assert.deepEqual(socketA.sent.filter((f) => f.type === 'attach').map((f) => f.id), ['s1', 's2']);
  assert.deepEqual(socketB.sentTypes(), ['client-info', 'attach', 'keyframe-req', 'wake'],
    'ctx b\'s link carries ONLY s3 — it never reuses ctx a\'s link');
  assert.deepEqual(socketB.sent.filter((f) => f.type === 'attach').map((f) => f.id), ['s3']);
  S.link._resetForTests();
});

S.test('a second hub socket viewing the same session gets its OWN link, and each link arms its own idle close (hub desktop parity: the 15 min warm hold)', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const a = S.fakeCtx('a');
  const b = S.fakeCtx('b');

  S.link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps);
  const socketA = S.FakeBoxSocket.last();
  socketA.hello();
  const afterA = socketA.sent.length;

  S.link.interceptRelay(b.ctx, { type: 'attach', id: 's1' }, h.deps);
  const socketB = S.FakeBoxSocket.last();
  assert.notEqual(socketB, socketA, 'a second hub socket dials its OWN box socket');
  assert.equal(socketA.sent.length, afterA, 'and adds no upstream traffic to ctx a\'s link');
  socketB.hello();

  // Per-viewer delivery: a box frame on ctx a's link reaches ONLY ctx a.
  socketA.frame({ type: 'frame', id: 's1', seq: 1, data: 'a' });
  assert.equal(a.frames.length, 1, 'ctx a received its own link\'s frame');
  assert.equal(b.frames.length, 0, 'ctx b\'s link never carries ctx a\'s delivery');

  // The idle close is PER LINK: releasing a's viewer arms a's link only, and b's stays open.
  S.link.releaseViewer(S.link.linkFor(S.BOX, a.ctx), 's1', a.ctx, h.deps);
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [900000], 'ctx a\'s link arms its own 15 min warm hold (hub desktop parity; was the 60 s idle close)');
  assert.equal(socketA.closed, false, 'still open during the window');
  assert.equal(socketB.closed, false, 'ctx b\'s link and viewer are untouched');

  // A viewer returning inside the window cancels a's close.
  S.link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps);
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [], 'a returning viewer cancels the idle close');
  S.link.releaseViewer(S.link.linkFor(S.BOX, a.ctx), 's1', a.ctx, h.deps);
  h.timers.fireNextTimeout();
  assert.equal(socketA.closed, true, 'after the window ctx a\'s upstream socket is closed');
  assert.equal(S.link.linkFor(S.BOX, a.ctx), null, 'the closed viewer link is forgotten (rebuilt lazily next time)');
  assert.equal(S.link.linkFor(S.BOX, b.ctx).closed, false, 'ctx b\'s link is still open');
  S.link._resetForTests();
});

S.test('a hub socket closing closes ITS viewer link immediately (no idle timer); a ctx that merely detaches keeps its idle close (hub desktop parity: the 15 min warm hold)', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const a = S.fakeCtx('a');
  S.link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps);
  const socket = S.FakeBoxSocket.last();
  socket.hello();

  a.ctx.ws.emit('close');
  assert.equal(socket.closed, true, 'the hub socket going away closes ITS OWN upstream link');
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [], 'immediately — no 60 s idle timer is armed for it');
  assert.equal(S.link.linkFor(S.BOX, a.ctx), null, 'and the link is forgotten');
  assert.equal(S.link.listLinks().length, 0);

  // The 60 s idle close still applies when a LIVE socket merely stops viewing (detach).
  const b = S.fakeCtx('b');
  S.link.interceptRelay(b.ctx, { type: 'attach', id: 's1' }, h.deps);
  const socketB = S.FakeBoxSocket.last();
  socketB.hello();
  S.link.interceptRelay(b.ctx, { type: 'detach', id: 's1' }, h.deps);
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [900000],
    'a detach (socket still live) holds the link warm for 15 min (hub desktop parity; was the 60 s idle close)');
  assert.equal(socketB.closed, false);
  S.link._resetForTests();
});

S.test('relay-per-viewer: two hub ctxs on one mirror dial TWO box sockets, each handshakes client-info/attach/keyframe-req/wake, and both links are VIEWER links with no control link', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const a = S.fakeCtx('a', { clientId: 'client-a', socketGeneration: 101 });
  const b = S.fakeCtx('b', { clientId: 'client-b', socketGeneration: 202 });

  assert.equal(S.link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps), true);
  assert.equal(S.link.interceptRelay(b.ctx, { type: 'attach', id: 's1' }, h.deps), true);

  assert.equal(S.FakeBoxSocket.instances.length, 2, 'one upstream socket per hub socket');
  const [socketA, socketB] = S.FakeBoxSocket.instances;
  assert.notEqual(socketA, socketB, 'two DIFFERENT box sockets — never one shared machine link');
  socketA.hello();
  socketB.hello();
  assert.deepEqual(socketA.sentTypes(), ['client-info', 'attach', 'keyframe-req', 'wake'],
    'socket A handshakes and then attaches the session it views');
  assert.deepEqual(socketB.sentTypes(), ['client-info', 'attach', 'keyframe-req', 'wake'],
    'socket B does the same on its OWN link — the box sees two independent viewers');

  assert.equal(S.link.listLinks().length, 2);
  assert.ok(S.link.listLinks().every((l) => l.kind === 'viewer'), 'both links are VIEWER links');
  assert.equal(S.link.listLinks().some((l) => l.kind === 'control'), false, 'no catalog call ⇒ no control link was made');
  assert.equal(S.link.linkFor(S.BOX), null, 'and `linkFor` with no ctx finds no control link at all');
  assert.notEqual(S.link.linkFor(S.BOX, a.ctx), S.link.linkFor(S.BOX, b.ctx), 'each ctx resolves to its own viewer link');
  S.link._resetForTests();
});

S.test('relay-per-viewer, frame path: a box `frame` reaches ONLY its own viewer via ctx.ws.send (ctx.send is NEVER called); a non-frame box frame still rides ctx.send', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const a = S.fakeCtx('a');
  const b = S.fakeCtx('b');
  // Spy both paths apart: `ws.send` is the LOCAL direct write, `send` is hub admission.
  const directA = [];
  const admittedA = [];
  const directB = [];
  const admittedB = [];
  a.ctx.ws.send = (raw) => directA.push(JSON.parse(raw));
  a.ctx.send = (raw) => { admittedA.push(JSON.parse(raw)); return 'sent'; };
  b.ctx.ws.send = (raw) => directB.push(JSON.parse(raw));
  b.ctx.send = (raw) => { admittedB.push(JSON.parse(raw)); return 'sent'; };

  S.link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps);
  S.link.interceptRelay(b.ctx, { type: 'attach', id: 's1' }, h.deps);
  const [socketA, socketB] = S.FakeBoxSocket.instances;
  socketA.hello();
  socketB.hello();

  // A relayed state-sync frame: straight to the socket, NO hub admission (matches the local path).
  const frame = { type: 'frame', id: 's1', seq: 3, data: 'payload' };
  socketA.frame(frame);
  assert.equal(directA.length, 1, 'A received the frame via ws.send');
  assert.deepEqual(directA[0], frame, 'byte-for-byte, verbatim');
  assert.equal(admittedA.length, 0, 'the frame NEVER touched ctx.send — the relayed frame bypasses admission');
  assert.equal(directB.length, 0, 'and B never sees A\'s frame');
  assert.equal(admittedB.length, 0, 'nor a copy through B\'s admission path');

  // Every other box frame type keeps the existing admitted path.
  socketA.frame({ type: 'exit', id: 's1', reason: 'killed' });
  assert.equal(admittedA.length, 1, 'a non-frame box frame goes through ctx.send as before');
  assert.equal(admittedA[0].type, 'exit');
  assert.equal(directA.length, 1, 'and NOT through ws.send');
  assert.equal(directB.length + admittedB.length, 0, 'B\'s link still carries nothing from A\'s box session');
  S.link._resetForTests();
});

S.test('relay-frame-v2, V2 viewer: a box `frame-v2` reaches a V2 viewer VERBATIM through ctx.ws.send (never ctx.send)', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const a = S.fakeCtx('a');
  // Spy both paths apart: `ws.send` is the LOCAL direct write, `send` is hub admission.
  const direct = [];
  const admitted = [];
  a.ctx.ws.send = (raw) => direct.push(JSON.parse(raw));
  a.ctx.send = (raw) => { admitted.push(JSON.parse(raw)); return 'sent'; };
  a.ctx.ws.frameProtocol = 2;
  S.link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps);
  const socket = S.FakeBoxSocket.last();
  socket.hello();

  const frame = validV2.validV2Frame();
  socket.frame(frame);
  assert.equal(direct.length, 1, 'the frame-v2 reached the socket via ws.send');
  assert.deepEqual(direct[0], frame, 'verbatim — surface.mouse included, which is the whole point of v2');
  assert.equal(admitted.length, 0, 'a frame-v2 NEVER rides the admitted path');
  assert.equal(S.link.listLinks().length, 1, 'the viewer link stays open');
  assert.equal(S.link.linkFor(S.BOX, a.ctx).closed, false, 'and is not closed by a clean delivery');
  S.link._resetForTests();
});

S.test('relay-frame-v2, V1 viewer: the same frame-v2 reaches a V1 (or undefined) viewer as `type:\'frame\'` with no surface/rowDigests/changedRows/kind', () => {
  for (const protocol of [1, undefined]) {
    S.FakeBoxSocket.reset();
    S.link._resetForTests();
    const h = S.makeDeps();
    h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
    const a = S.fakeCtx('a');
    const direct = [];
    const admitted = [];
    a.ctx.ws.send = (raw) => direct.push(JSON.parse(raw));
    a.ctx.send = (raw) => { admitted.push(JSON.parse(raw)); return 'sent'; };
    a.ctx.ws.frameProtocol = protocol;
    S.link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps);
    const socket = S.FakeBoxSocket.last();
    socket.hello();

    socket.frame(validV2.validV2Frame());
    assert.equal(direct.length, 1, `a V1 viewer still gets one frame (frameProtocol=${protocol})`);
    const delivered = direct[0];
    assert.equal(delivered.type, 'frame', 'the v2 frame is projected down to v1 for this socket');
    assert.equal('surface' in delivered, false, 'a v1 frame carries NO surface (so no mouse)');
    assert.equal('rowDigests' in delivered, false);
    assert.equal('changedRows' in delivered, false);
    assert.equal('kind' in delivered, false);
    assert.equal('protocolVersion' in delivered, false);
    assert.equal(admitted.length, 0, 'the projected frame still bypasses hub admission');
    assert.equal(S.link.linkFor(S.BOX, a.ctx).closed, false, 'a clean projection does not close the link');
    S.link._resetForTests();
  }
});

S.test('relay-frame-v2, invalid frame: an INVALID frame-v2 is SKIPPED for a V1 viewer (one projection-error diagnostic, link stays OPEN) and delivered verbatim to a V2 viewer', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const reports = [];
  S.link.setDiagnosticsSink((sessionId, event, details) => reports.push({ sessionId, event, details }));
  const v1 = S.fakeCtx('v1');
  const v2 = S.fakeCtx('v2');
  const v1Frames = [];
  const v2Frames = [];
  v1.ctx.ws.send = (raw) => v1Frames.push(JSON.parse(raw));
  v2.ctx.ws.send = (raw) => v2Frames.push(JSON.parse(raw));
  v1.ctx.ws.frameProtocol = 1;
  v2.ctx.ws.frameProtocol = 2;
  try {
    S.link.interceptRelay(v1.ctx, { type: 'attach', id: 's1' }, h.deps);
    const socketV1 = S.FakeBoxSocket.last();
    socketV1.hello();
    S.link.interceptRelay(v2.ctx, { type: 'attach', id: 's1' }, h.deps);
    const socketV2 = S.FakeBoxSocket.last();
    socketV2.hello();

    // rowDigests values are not lowercase SHA-256 hex, so validateV2Authority refuses it.
    const bad = validV2.validV2Frame();
    bad.rowDigests = { algorithm: 'sha256-cell-v1', values: ['not-hex', 'not-hex'] };

    socketV1.frame(bad);
    assert.equal(v1Frames.length, 0, 'the invalid frame-v2 was NOT delivered to the V1 viewer');
    assert.equal(S.link.linkFor(S.BOX, v1.ctx).closed, false, 'the link stays OPEN — only this frame is skipped');
    assert.equal(reports.length, 1, 'exactly one diagnostic for the skipped frame');
    assert.equal(reports[0].event, 'relay-frame-undelivered');
    assert.equal(reports[0].details.reason, 'projection-error');
    assert.equal(reports[0].details.type, 'frame-v2', 'the diagnostic names the frame type that was dropped');
    assert.deepEqual(
      Object.fromEntries(S.link.undeliveredCounters().map((r) => [r.reason, r.total])),
      { 'projection-error': 1 },
      'the drop is counted under projection-error',
    );

    // The V2 viewer is untouched by the same invalid frame: the hub does not validate on its behalf.
    socketV2.frame(bad);
    assert.equal(v2Frames.length, 1, 'a V2 viewer gets the invalid frame verbatim — the browser validates');
    assert.deepEqual(v2Frames[0], bad, 'byte-for-byte');
    assert.equal(reports.length, 1, 'no diagnostic for a V2 viewer');
    assert.equal(S.link.linkFor(S.BOX, v2.ctx).closed, false, 'and its link is open too');
  } finally {
    S.link.setDiagnosticsSink(null);
    S.link._resetForTests();
  }
});

S.test('relay-per-viewer, acks: ctx B\'s `ack` travels up B\'s OWN socket — A\'s socket never carries it (no aggregation across viewers)', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const a = S.fakeCtx('a');
  const b = S.fakeCtx('b');
  S.link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps);
  S.link.interceptRelay(b.ctx, { type: 'attach', id: 's1' }, h.deps);
  const [socketA, socketB] = S.FakeBoxSocket.instances;
  socketA.hello();
  socketB.hello();
  const aBefore = socketA.sent.length;

  assert.equal(S.link.interceptRelay(b.ctx, { type: 'ack', id: 's1', deliveryKey: 'd-1', seq: 4 }, h.deps), true,
    'an ack naming a mirror session is relayed upstream');
  const acksB = socketB.sent.filter((f) => f.type === 'ack');
  assert.equal(acksB.length, 1, 'the ack crossed B\'s own link');
  assert.equal(acksB[0].deliveryKey, 'd-1', 'verbatim — the relay never re-keys an ack');
  assert.equal(socketA.sent.length, aBefore, 'A\'s upstream socket is byte-identical after B\'s ack');
  assert.equal(socketA.sent.some((f) => f.type === 'ack'), false, 'A\'s socket never carries another viewer\'s ack');
  S.link._resetForTests();
});

S.test('relay-per-viewer, write failures: a throwing frame write (send-error) or a closed socket (socket-not-open) closes ONLY that viewer\'s link and counts it — the other viewer is untouched', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const reports = [];
  S.link.setDiagnosticsSink((sessionId, event, details) => reports.push({ sessionId, event, details }));
  const a = S.fakeCtx('a');
  const b = S.fakeCtx('b');
  let aThrows = true;
  a.ctx.ws.send = () => { if (aThrows) throw new Error('ws write failed'); };
  try {
    S.link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps);
    S.link.interceptRelay(b.ctx, { type: 'attach', id: 's1' }, h.deps);
    const [socketA, socketB] = S.FakeBoxSocket.instances;
    socketA.hello();
    socketB.hello();

    // send-error: A's own write throws.
    socketA.frame({ type: 'frame', id: 's1', seq: 1, data: 'x' });
    assert.equal(socketA.closed, true, 'A\'s link is closed on a send error');
    assert.equal(S.link.linkFor(S.BOX, a.ctx), null, 'and forgotten — it rebuilds lazily on reconnect');
    assert.equal(socketB.closed, false, 'B\'s link is untouched');
    assert.equal(S.link.linkFor(S.BOX, b.ctx).closed, false, 'B\'s viewer link is still open');
    assert.equal(reports.length, 1, 'the failure is reported');
    assert.equal(reports[0].details.reason, 'send-error');

    // socket-not-open: B's socket goes away mid-stream (its own link is independent of A's).
    b.ctx.ws.readyState = 3; // CLOSED
    socketB.frame({ type: 'frame', id: 's1', seq: 2, data: 'y' });
    assert.equal(socketB.closed, true, 'B\'s link is closed on a not-open socket');
    assert.equal(S.link.linkFor(S.BOX, b.ctx), null, 'and forgotten too');
    assert.deepEqual(
      Object.fromEntries(S.link.undeliveredCounters().map((r) => [r.reason, r.total])),
      { 'send-error': 1, 'socket-not-open': 1 },
      'each viewer\'s drop is counted under its own reason, per session',
    );
    assert.deepEqual(S.link.listLinks(), [], 'both viewer links are gone — nothing else was disturbed');
  } finally {
    S.link.setDiagnosticsSink(null);
    S.link._resetForTests();
  }
});

S.test('relay-per-viewer, control link: the CONTROL link (openLink + requestSessionList) owns the catalog lane — it carries `list` and fires onLinkReady, never `attach`; a viewer link never fires onLinkReady', async () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const ready = [];
  const h = S.makeDeps({ onLinkReady: (l) => ready.push(l) });
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const a = S.fakeCtx('a');
  S.link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps);
  const socketViewer = S.FakeBoxSocket.last();
  socketViewer.hello();
  assert.equal(ready.length, 0, 'a VIEWER link NEVER fires onLinkReady (the control link owns the catalog lane)');

  // The catalog opens the CONTROL link — a THIRD socket, keyed by machine id.
  const control = S.link.openLink(S.BOX, h.deps);
  assert.equal(control.kind, 'control');
  const socketControl = S.FakeBoxSocket.last();
  assert.notEqual(socketControl, socketViewer, 'the control link dials its own socket');
  socketControl.hello();
  assert.equal(ready.length, 1, 'the control link fires onLinkReady on its hello');
  assert.equal(ready[0], control);
  assert.equal(S.link.listLinks().length, 2, 'one viewer link + one control link, on distinct keys');
  assert.equal(S.link.linkFor(S.BOX), control, '`linkFor(machineId)` resolves the control link');
  assert.equal(S.link.linkFor(S.BOX, a.ctx), S.link.listLinks().find((l) => l.kind === 'viewer'), '`linkFor(machineId, ctx)` resolves the viewer link');

  const pending = S.link.requestSessionList(control, h.deps);
  assert.equal(socketControl.sent.filter((f) => f.type === 'list').length, 1, 'the catalog `list` goes out on the control link');
  assert.equal(socketViewer.sent.filter((f) => f.type === 'list').length, 0, 'and NEVER on a viewer link');

  socketControl.frame({ type: 'sessions', sessions: [{ id: 's1', title: 'x' }] });
  const result = await pending;
  assert.equal(result.ok, true, 'the box\'s sessions reply settles the catalog waiter');
  assert.equal(result.rows.length, 1);

  assert.equal(socketControl.sent.some((f) => f.type === 'attach'), false, 'the control link NEVER carries a viewer attach');
  assert.equal(socketViewer.sent.filter((f) => f.type === 'attach').length, 1, 'the attach rode the viewer link instead');
  assert.equal(ready.length, 1, 'and no further onLinkReady fired');
  S.link._resetForTests();
});

S.test('relay-per-viewer, local session: a message for a LOCAL (non-mirror) session returns false and opens NO link of any kind', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  const a = S.fakeCtx('a');
  assert.equal(S.link.interceptRelay(a.ctx, { type: 'attach', id: 'local-session' }, h.deps), false,
    'a local session falls through to the local handler');
  assert.equal(S.link.listLinks().length, 0, 'no link is created');
  assert.equal(S.FakeBoxSocket.instances.length, 0, 'no upstream socket is dialed');
  assert.equal(a.frames.length, 0, 'nothing is delivered downstream');
  S.link._resetForTests();
});

S.test('leak: a FORWARD-ONLY relay (a `kill` for a mirror this hub socket never viewed) opens a viewer link, arms its idle close (hub desktop parity: the 15 min warm hold), and firing it closes the link', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const a = S.fakeCtx('a');

  assert.equal(S.link.interceptRelay(a.ctx, { type: 'kill', id: 's1' }, h.deps), true,
    'a lifecycle frame for a mirror never viewed is still relayed');
  const viewer = S.link.linkFor(S.BOX, a.ctx);
  assert.ok(viewer, 'the forward opened a viewer link for this hub socket');
  assert.equal(viewer.kind, 'viewer');
  assert.equal(viewer.viewers.size, 0, 'it registered NO viewer (this socket never viewed the session)');
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [900000],
    'a forward-only viewer link must arm its own close timer (the 15 min warm hold, hub desktop parity) — otherwise it is one open upstream socket per hub socket, forever');

  const socket = S.FakeBoxSocket.last();
  assert.equal(socket.closed, false, 'still open during the window');
  h.timers.fireNextTimeout();
  assert.equal(socket.closed, true, 'after the window the forward-only link closes');
  assert.equal(S.link.linkFor(S.BOX, a.ctx), null, 'and is forgotten');
  S.link._resetForTests();
});

S.test('leak: the close hook is installed on the FORWARD-ONLY path too — a hub socket that only relayed a lifecycle frame closes its viewer link the instant it goes away', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const a = S.fakeCtx('a');

  assert.equal(S.link.interceptRelay(a.ctx, { type: 'park', id: 's1' }, h.deps), true);
  const socket = S.FakeBoxSocket.last();
  assert.ok(S.link.linkFor(S.BOX, a.ctx), 'the forward-only park opened a viewer link');
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [900000], 'its warm hold is armed (hub desktop parity)');

  a.ctx.ws.emit('close');
  assert.equal(socket.closed, true, 'the socket close hook closes its viewer link immediately (no waiting out the idle)');
  assert.equal(S.link.linkFor(S.BOX, a.ctx), null, 'and the link is forgotten');
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [], 'the armed idle close was cleared with it');
  S.link._resetForTests();
});

S.test('forwarded frames cross VERBATIM — the original clientMessageId and ids are never re-minted', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const a = S.fakeCtx('a');
  S.link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps);
  const socket = S.FakeBoxSocket.last();
  socket.hello();
  const base = socket.sent.length;

  const prompt = {
    type: 'submit-prompt',
    id: 's1',
    clientMessageId: 'cm-original-123',
    data: { text: 'hello box' },
    source: 'composer',
  };
  assert.equal(S.link.interceptRelay(a.ctx, prompt, h.deps), true);
  assert.deepEqual(socket.sent[base], prompt, 'the hub browser\'s frame reaches the box byte-for-byte');

  const approval = { type: 'approval-resolve', id: 's1', approvalId: 'ap-7', decision: 'allow', clientMessageId: 'cm-approval-9' };
  S.link.interceptRelay(a.ctx, approval, h.deps);
  assert.deepEqual(socket.sent[base + 1], approval);

  const model = { type: 'model-change', id: 's1', model_id: 'opus-4', clientMessageId: 'cm-model-1' };
  S.link.interceptRelay(a.ctx, model, h.deps);
  assert.deepEqual(socket.sent[base + 2], model);
  S.link._resetForTests();
});

S.test('`image-deliver-now` for a MIRROR id is relayed upstream verbatim; for a LOCAL id it takes the local handler', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const a = S.fakeCtx('a');
  S.link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps);
  const socket = S.FakeBoxSocket.last();
  socket.hello();
  const base = socket.sent.length;

  // Remote session image upload forwarding: the viewer's "Deliver
  // now" for a MIRROR session must reach the BOX, because only the box owns the draft and the PTY
  // host that the draft is pasted into. The frame crosses VERBATIM (same id, same attachmentId).
  const deliver = { type: 'image-deliver-now', id: 's1', attachmentId: 'att-mirror-1' };
  const before = JSON.stringify(deliver);
  assert.equal(S.link.interceptRelay(a.ctx, deliver, h.deps), true,
    'a mirror session\'s `image-deliver-now` is relayed, not answered locally');
  assert.deepEqual(socket.sent[base], deliver, 'the frame reaches the box byte-for-byte (id + attachmentId intact)');
  assert.equal(JSON.stringify(deliver), before, 'the intercept never mutates the frame');
  assert.equal(a.frames.length, 0, 'nothing is echoed back to the hub socket that asked');
  assert.equal(S.link.RELAY_TYPES.has('image-deliver-now'), true, 'the type is a classified relay type (not an accident of this test)');
  S.link._resetForTests();

  // The LOCAL half: the same frame for an id no machine claims takes the byte-identical existing
  // path — the intercept declines and the local WS handler runs.
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const localDeps = S.makeDeps();
  const b = S.fakeCtx('b');
  const local = { type: 'image-deliver-now', id: 'local-session-1', attachmentId: 'att-local-1' };
  assert.equal(S.link.interceptRelay(b.ctx, local, localDeps.deps), false,
    'a local session\'s `image-deliver-now` falls through to the local handler');
  assert.equal(S.FakeBoxSocket.instances.length, 0, 'no machine is dialled for a local session');
  assert.equal(S.link.listLinks().length, 0);
  assert.equal(b.frames.length, 0);
  S.link._resetForTests();
});

// Rewrite of the old "one shared link fans out to co-viewers" pin: each hub socket has
// its OWN link now, so reply routing is per LINK, and the box runs one delivery per viewer. The
// reply-to-origin assertions are unchanged in intent; the fan-out assertion becomes "each viewer
// receives its own copy on its own link".
S.test('reply frames go to the ORIGINATING hub socket only; each viewer receives stream frames on its OWN link', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const a = S.fakeCtx('a');
  const b = S.fakeCtx('b');
  S.link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps);
  const socketA = S.FakeBoxSocket.last();
  socketA.hello();
  S.link.interceptRelay(b.ctx, { type: 'attach', id: 's1' }, h.deps);
  const socketB = S.FakeBoxSocket.last();
  socketB.hello();
  assert.notEqual(socketA, socketB, 'two hub sockets → two links');

  // a submits a prompt on ITS link; the box answers on that link.
  S.link.interceptRelay(a.ctx, { type: 'submit-prompt', id: 's1', clientMessageId: 'cm-1', data: { text: 'x' } }, h.deps);
  socketA.frame({ type: 'submit-prompt-status', id: 's1', clientMessageId: 'cm-1', status: 'accepted' });
  assert.deepEqual(a.frames, [{ type: 'submit-prompt-status', id: 's1', clientMessageId: 'cm-1', status: 'accepted' }],
    'the reply lands on the originating socket');
  assert.deepEqual(b.frames, [], 'a co-viewer never sees another socket\'s reply');
  assert.equal(socketB.sent.filter((f) => f.type === 'submit-prompt-status').length, 0, 'and nothing replies on ctx b\'s link');

  // Approval + model replies are the same contract, on the same link.
  S.link.interceptRelay(a.ctx, { type: 'approval-resolve', id: 's1', approvalId: 'ap-1', decision: 'allow' }, h.deps);
  socketA.frame({ type: 'approval-resolution-result', id: 's1', approvalId: 'ap-1', ok: true });
  assert.equal(a.frames.length, 2);
  assert.equal(b.frames.length, 0);

  // …while stream content is delivered on EACH viewer's own link (the box runs one delivery per
  // viewer; there is no hub-side fan-out any more).
  socketA.frame({ type: 'frame', id: 's1', seq: 12, data: 'abc' });
  socketB.frame({ type: 'frame', id: 's1', seq: 12, data: 'abc' });
  assert.deepEqual(a.frames[2], { type: 'frame', id: 's1', seq: 12, data: 'abc' });
  assert.deepEqual(b.frames[0], { type: 'frame', id: 's1', seq: 12, data: 'abc' },
    'each co-viewer receives its own copy, on its own link');

  // An unmatched reply type still reaches the viewer of the link it arrived on (never silently dropped).
  socketA.frame({ type: 'killed', id: 's1' });
  socketB.frame({ type: 'killed', id: 's1' });
  assert.equal(a.frames.length, 4);
  assert.equal(b.frames.length, 2);
  S.link._resetForTests();
});

// Remote resume choice click: the observed Box Alpha
// failure is the resume CHOICE clicking a DOM chip that emits `resume-prompt-select` — a request the
// hub relay never carried, so it fell through to the local handler and was rejected with
// `resume-prompt-rejected {reason:'session_not_found',channel:'choice'}` (the rejection site is
// server.js's local `sessions.get(id)` lookup). The relay must carry it for a MIRROR id, verbatim and
// with its `requestId` (the box echoes that id back), while a LOCAL id keeps its existing local path.
S.test('a mirror session\'s `resume-prompt-select` is relayed upstream VERBATIM with its requestId; a local one falls through', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const a = S.fakeCtx('a');
  S.link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps);
  const socket = S.FakeBoxSocket.last();
  socket.hello();
  const base = socket.sent.length;

  // The browser's own frame (public/js/terminal/runtime-20.js _submitResumePromptChoice).
  const choice = {
    type: 'resume-prompt-select',
    id: 's1',
    requestId: 'rq-choice-0a-1',
    generation: 3,
    promptKey: 'claude-resume-1',
    fingerprint: 'fp-0a',
    value: 'yes',
    label: 'Yes, try it',
  };
  const before = JSON.stringify(choice);
  assert.equal(S.link.interceptRelay(a.ctx, choice, h.deps), true,
    'a mirror session\'s `resume-prompt-select` is relayed, not answered by a local session lookup');
  assert.deepEqual(socket.sent[base], choice, 'the frame reaches the box byte-for-byte (every identity field intact)');
  assert.equal(socket.sent[base].requestId, 'rq-choice-0a-1', 'the requestId the box correlates its reply with crosses verbatim');
  assert.equal(JSON.stringify(choice), before, 'the intercept never mutates the frame');
  assert.equal(a.frames.length, 0, 'nothing is echoed back to the hub socket that asked');
  assert.equal(S.link.RELAY_TYPES.has('resume-prompt-select'), true,
    'the type is a classified relay type (not an accident of this test)');
  S.link._resetForTests();

  // The LOCAL half: the same frame for an id no machine claims takes the byte-identical existing path
  // (the local WS handler, which owns the generation/fingerprint/live-screen checks).
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const localDeps = S.makeDeps();
  const b = S.fakeCtx('b');
  const local = { type: 'resume-prompt-select', id: 'local-session-1', requestId: 'rq-choice-local', generation: 1, promptKey: 'k', fingerprint: 'f', value: 'no', label: 'Not now' };
  assert.equal(S.link.interceptRelay(b.ctx, local, localDeps.deps), false,
    'a local session\'s `resume-prompt-select` falls through to the local handler');
  assert.equal(S.FakeBoxSocket.instances.length, 0, 'no machine is dialled for a local session');
  assert.equal(S.link.listLinks().length, 0);
  assert.equal(b.frames.length, 0);
  S.link._resetForTests();
});

// Request correlation (RFC 8887 style): two viewers of ONE mirror session can answer the same
// prompt concurrently. Each result must reach ONLY the socket whose `requestId` it echoes — including
// when the box completes them in the OPPOSITE order — and an identified result nobody asked for must
// reach NEITHER viewer. The pre-fix code cannot even get the requests upstream, and the reply router
// falls back to "oldest pending entry of this reply type", which cross-delivers.
S.test('two viewers\' `resume-prompt-result`s land on their own socket in REVERSE completion order; an unmatched requestId reaches neither', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const a = S.fakeCtx('a');
  const b = S.fakeCtx('b');
  S.link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps);
  const socketA = S.FakeBoxSocket.last();
  socketA.hello();
  S.link.interceptRelay(b.ctx, { type: 'attach', id: 's1' }, h.deps);
  const socketB = S.FakeBoxSocket.last();
  socketB.hello();

  const reqA = { type: 'resume-prompt-select', id: 's1', requestId: 'rq-a', generation: 1, promptKey: 'k', fingerprint: 'f', value: 'yes', label: 'Yes, try it' };
  const reqB = { type: 'resume-prompt-select', id: 's1', requestId: 'rq-b', generation: 1, promptKey: 'k', fingerprint: 'f', value: 'no', label: 'Not now' };
  assert.equal(S.link.interceptRelay(a.ctx, reqA, h.deps), true, 'viewer a\'s choice is relayed');
  assert.equal(S.link.interceptRelay(b.ctx, reqB, h.deps), true, 'viewer b\'s choice is relayed');
  assert.deepEqual(socketA.sent.filter((f) => f.type === 'resume-prompt-select').map((f) => f.requestId), ['rq-a'],
    'a\'s request crossed on a\'s OWN link');
  assert.deepEqual(socketB.sent.filter((f) => f.type === 'resume-prompt-select').map((f) => f.requestId), ['rq-b'],
    'b\'s request crossed on b\'s OWN link (one delivery per viewer)');

  // The box answers b FIRST — the reverse of submission order, on b's own link.
  socketB.frame({ type: 'resume-prompt-result', id: 's1', requestId: 'rq-b', ok: true });
  assert.deepEqual(b.frames, [{ type: 'resume-prompt-result', id: 's1', requestId: 'rq-b', ok: true }],
    'the later-submitted request\'s result lands on ITS originating socket');
  assert.deepEqual(a.frames, [], 'a co-viewer never sees another socket\'s resume result');

  socketA.frame({ type: 'resume-prompt-result', id: 's1', requestId: 'rq-a', ok: false, error: 'stale_prompt' });
  assert.deepEqual(a.frames, [{ type: 'resume-prompt-result', id: 's1', requestId: 'rq-a', ok: false, error: 'stale_prompt' }],
    'the earlier request still gets its own result (no first-in-first-out assumption)');
  assert.equal(b.frames.length, 1, 'b never receives a\'s result, in order or out of it');

  // A stale/unknown identified result belongs to nobody: it must not be fanned out, and it must not be
  // handed to a viewer as a same-type fallback.
  socketB.frame({ type: 'resume-prompt-result', id: 's1', requestId: 'rq-stale', ok: true });
  assert.equal(a.frames.length, 1, 'an unmatched requestId is never delivered to a viewer that asked earlier');
  assert.equal(b.frames.length, 1, 'an unmatched requestId is never delivered to a co-viewer');
  S.link._resetForTests();
});

S.test('a LOCAL session\'s message is untouched by the intercept', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  const a = S.fakeCtx('a');

  const local = { type: 'input', id: 'local-session-1', data: 'x', clientMessageId: 'cm-local' };
  const before = JSON.stringify(local);
  assert.equal(S.link.interceptRelay(a.ctx, local, h.deps), false, 'a local session falls through to the local handler');
  assert.equal(JSON.stringify(local), before, 'the intercept never mutates the frame');
  assert.equal(S.FakeBoxSocket.instances.length, 0, 'no box socket is dialled for a local session');
  assert.equal(S.link.listLinks().length, 0);

  // Types the relay does not classify are also locals-only.
  assert.equal(S.link.interceptRelay(a.ctx, { type: 'list' }, h.deps), false);
  assert.equal(S.link.interceptRelay(a.ctx, { type: 'ping' }, h.deps), false);
  assert.equal(S.link.interceptRelay(a.ctx, null, h.deps), false);
  assert.equal(S.link.interceptRelay(a.ctx, { type: 'input' }, h.deps), false, 'a frame with no session id is not relayable');
  S.link._resetForTests();
});

S.test('a `view` frame declaring only remote sessions is relayed; a mixed one is left to the local handler', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  h.mirrors.set('r1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  h.mirrors.set('r2', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const a = S.fakeCtx('a');

  assert.equal(S.link.interceptRelay(a.ctx, { type: 'view', ids: ['r1', 'r2'], activeId: 'r1' }, h.deps), true);
  const socket = S.FakeBoxSocket.last();
  socket.hello();
  assert.deepEqual(socket.sent.filter((f) => f.type === 'attach').map((f) => f.id), ['r1', 'r2']);

  assert.equal(S.link.interceptRelay(a.ctx, { type: 'view', ids: ['r1', 'local-1'] }, h.deps), false,
    'a mixed view frame is the local handler\'s (it owns the local viewer set)');
  S.link._resetForTests();
});

S.test('a reconnect re-attaches EVERY viewed session and re-asks for a keyframe (the convergence authority)', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  h.mirrors.set('s2', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const a = S.fakeCtx('a');
  S.link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps);
  S.link.interceptRelay(a.ctx, { type: 'attach', id: 's2' }, h.deps);
  const first = S.FakeBoxSocket.last();
  first.hello();
  assert.deepEqual(first.sentTypes(), ['client-info', 'attach', 'keyframe-req', 'wake', 'attach', 'keyframe-req', 'wake']);

  // The link dies mid-stream: the NEXT dial must re-attach both sessions in the same order, so the
  // box's own seq/keyframe authority is what re-syncs content — no replay, no gap.
  first.emit('close');
  h.timers.fireNextTimeout();
  const second = S.FakeBoxSocket.last();
  assert.notEqual(second, first, 'the reconnect dials a new socket');
  second.hello();
  assert.deepEqual(second.sentTypes(), ['client-info', 'attach', 'keyframe-req', 'wake', 'attach', 'keyframe-req', 'wake'],
    'every viewed session is re-attached, keyframe-requested and woken after a reconnect');
  assert.deepEqual(second.sent.filter((f) => f.type === 'keyframe-req').map((f) => f.id), ['s1', 's2']);
  S.link._resetForTests();
});

S.test('the box\'s refusal of a relayed frame is routed to the ORIGINATING socket, and its client-info verdict stays noise', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const a = S.fakeCtx('a');
  const b = S.fakeCtx('b');
  S.link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps);
  const socketA = S.FakeBoxSocket.last();
  socketA.hello();
  S.link.interceptRelay(b.ctx, { type: 'attach', id: 's1' }, h.deps);
  const socketB = S.FakeBoxSocket.last();
  socketB.hello();

  // The routine verdict on the link's OWN client-info names no relayed frame: walk over it.
  socketA.frame({ type: 'auth-error', messageType: 'client-info', code: 'insufficient_scope' });
  assert.deepEqual(a.frames, [], 'the client-info verdict is not a reply to anything the browser sent');
  assert.deepEqual(b.frames, []);

  // A verdict that NAMES the relayed frame is the box refusing THAT frame: the socket that sent it
  // hears about it (a silent refusal is indistinguishable from a broken relay).
  // (`park`, not `input`: keystrokes are never remembered, so they cannot evict a pending entry.)
  S.link.interceptRelay(a.ctx, { type: 'park', id: 's1' }, h.deps);
  socketA.frame({ type: 'auth-error', messageType: 'park', code: 'insufficient_scope' });
  assert.deepEqual(a.frames, [{ type: 'auth-error', messageType: 'park', code: 'insufficient_scope' }],
    'the originating socket is told why its frame was refused');
  assert.deepEqual(b.frames, [], 'and a co-viewer never sees another socket\'s refusal');
  S.link._resetForTests();
});

S.test('backoff/heartbeat/idle timers are the injected ones — no real timer is ever armed', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const a = S.fakeCtx('a');
  S.link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps);
  const socket = S.FakeBoxSocket.last();
  socket.hello();
  assert.equal(h.timers.intervalCount(), 1, 'every interval comes from the harness');

  S.link.interceptRelay(a.ctx, { type: 'detach', id: 's1' }, h.deps);
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [900000], 'every timeout comes from the harness (the 15 min warm hold, hub desktop parity)');
  S.link._resetForTests();
});

// =============================================================================================
// Remote machine hub sessions — the catalog merge, the mirror rebuild and lifecycle routing.
//
// Extends this file rather than adding a test file (a new test file is a ratchet bump that
// has to land in an isolated commit). Same harness: injected WebSocket + injected timers, so
// nothing here sleeps or opens a socket.
// =============================================================================================



S.catalog = require('../../../lib/remote-machine-catalog');


S.REPO_ROOT = path.join(S.__dirname, '..');