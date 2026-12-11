// @test-inputs: ../lib/remote-machine-link.js ../lib/remote-machine-link-helpers.js ../lib/remote-machine-link/init/01.js ../lib/remote-machine-link/parts/01-configure.js ../lib/auth-rules/init/01.js
'use strict';

// The Term/Conv surface save for a MIRROR (remote) session.
//
// A surface save on a MIRROR (remote) session used to fail outright: the browser's
// `{type:'session-surface-preference', id, surface, source}` frame was missing from the closed
// `RELAY_TYPES` allowlist (lib/remote-machine-link-helpers.js), so `interceptRelay` returned false,
// the hub ran its OWN `handleSessionSurfacePreference` (lib/ws/misc.js), whose in-process `sessions`
// map never holds a remote session, and answered `{ok:false, code:'session_not_found'}`.
//
// The fix: classify the type, remember it so its reply can be routed to the ASKING socket only, and
// retag its peer-control auth row so the box admits the relayed frame from the hub's peer bearer.
//
// Hermetic by construction, exactly like tests/remote-machine-link.test.js: an injected WebSocket, an
// injected timer harness and an injected mirror lookup, so this file never loads db.js / server.js and
// never opens a socket.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const link = require('../lib/remote-machine-link');
const { BOX, BOX_URL, FakeBoxSocket, makeDeps, fakeCtx } = require('./helpers/remote-machine-link-fixtures');

beforeEach(() => {
  FakeBoxSocket.reset();
  link._resetForTests();
});

// The browser's own frame (public/js/stream-view.js setSessionView / memda-session.js). No
// `clientMessageId`: the surface save is correlated by SESSION + reply type, never by a minted id.
const request = () => ({ type: 'session-surface-preference', id: 's1', surface: 'cli', source: 'user' });

/** A reachable registered machine row for BOX. */
const reachableRow = (id) => (id === BOX
  ? { instanceId: BOX, displayName: 'Box Alpha', url: BOX_URL, enabled: true, health: 'reachable' }
  : null);
/** The same machine, but the hub cannot dial it (registry verdict `unreachable`). */
const unreachableRow = (id) => (id === BOX
  ? { instanceId: BOX, displayName: 'Box Alpha', url: BOX_URL, enabled: true, health: 'unreachable' }
  : null);

// ---------------------------------------------------------------------------------------------
// A MIRROR session's surface save is relayed upstream on the asking socket's viewer link.
// ---------------------------------------------------------------------------------------------
test('a mirror session\'s `session-surface-preference` is relayed upstream VERBATIM on the viewer link', () => {
  const h = makeDeps();
  h.mirrors.set('s1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
  const tab = fakeCtx('tab-1');
  const msg = request();
  const before = JSON.stringify(msg);

  // The frame opens the viewer link; nothing crosses before the box says hello (the protocol gate),
  // so the frame is QUEUED while dialing — it is not dropped and is never handed to the local handler.
  assert.equal(link.interceptRelay(tab.ctx, msg, h.deps), true,
    'a mirror session\'s surface save is handled by the relay, not answered by a local session lookup');
  const socket = FakeBoxSocket.last();
  assert.ok(socket, 'the relay dials the asking socket\'s own viewer link');
  assert.deepEqual(socket.sent, [], 'nothing goes upstream before the box\'s hello');

  socket.hello();
  const sent = socket.sent.filter((f) => f.type === 'session-surface-preference');
  assert.deepEqual(sent, [msg], 'the frame reaches the box byte-for-byte (every field intact)');
  assert.equal(JSON.stringify(msg), before, 'the intercept never mutates the browser frame');
  assert.equal(tab.frames.length, 0, 'nothing is echoed back to the hub socket that asked');
  assert.equal(link.RELAY_TYPES.has('session-surface-preference'), true,
    'the type is a classified relay type (not an accident of this test)');
});

// ---------------------------------------------------------------------------------------------
// The box's reply reaches the ASKING hub socket only, never a co-viewer.
//
// The reply has the SAME type as the request, so it is the `REPLY_TYPES` registration (and the
// remembered pending route) that routes it: without them the reply would fall to `_fanout`, which
// has no viewer entry for a session this socket never `view`ed, and the asking page would hang.
// ---------------------------------------------------------------------------------------------
test('the box\'s `session-surface-preference` reply reaches only the asking socket, not a co-viewer', () => {
  const h = makeDeps();
  h.mirrors.set('s1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
  const a = fakeCtx('tab-a');
  const b = fakeCtx('tab-b');

  assert.equal(link.interceptRelay(a.ctx, request(), h.deps), true, 'a asks');
  const socketA = FakeBoxSocket.last();
  socketA.hello();
  assert.equal(link.interceptRelay(b.ctx, request(), h.deps), true, 'b asks on its OWN link');
  const socketB = FakeBoxSocket.last();
  assert.notEqual(socketA, socketB, 'one hub socket = one viewer link');
  socketB.hello();

  // The box answers A's request, on A's link.
  const reply = { type: 'session-surface-preference', id: 's1', ok: true, surface: 'conv' };
  socketA.frame(reply);
  assert.deepEqual(a.frames, [reply], 'the reply lands on the originating hub socket, verbatim');
  assert.deepEqual(b.frames, [], 'a co-viewer never sees another socket\'s surface reply');

  // And the mirror direction: B's reply is B's alone.
  socketB.frame({ type: 'session-surface-preference', id: 's1', ok: true, surface: 'cli' });
  assert.equal(a.frames.length, 1, 'A never receives B\'s reply');
  assert.deepEqual(b.frames[0], { type: 'session-surface-preference', id: 's1', ok: true, surface: 'cli' });
});

// ---------------------------------------------------------------------------------------------
// No link to the box: the hub answers `machine_unreachable` itself and never falls through
// to its local handler (which would answer a false `session_not_found`).
// ---------------------------------------------------------------------------------------------
test('an unreachable box answers the asking socket with one typed `machine_unreachable` refusal', () => {
  const h = makeDeps({ machineRow: unreachableRow });
  h.mirrors.set('s1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
  const tab = fakeCtx('tab-unreachable');

  assert.equal(link.interceptRelay(tab.ctx, request(), h.deps), true,
    'the relay handles the frame itself — `true` is what suppresses the hub\'s local handler');
  assert.deepEqual(tab.frames, [{
    type: 'session-surface-preference', id: 's1', ok: false, code: 'machine_unreachable', machineName: 'Box Alpha',
  }], 'exactly one frame: ok:false, code:machine_unreachable, naming the machine — never session_not_found');
  assert.equal(FakeBoxSocket.instances.length, 0, 'no upstream socket is dialled for an unreachable box');
});

test('(name fallback): machineName comes from the mirror, then the registry row, then the instance id', () => {
  const h = makeDeps({ machineRow: unreachableRow });
  const tab = fakeCtx('tab-name');

  // (1) the mirror carries no `machineName`: the registry row's displayName is the name read.
  h.deps.mirrorFor = (id) => (id === 's1' ? { machineInstanceId: BOX } : null);
  assert.equal(link.interceptRelay(tab.ctx, request(), h.deps), true);
  assert.equal(tab.frames[0].machineName, 'Box Alpha');

  // (2) no registry row at all: the instance id is the last resort.
  h.deps.machineRow = () => null;
  link._resetForTests();
  assert.equal(link.interceptRelay(tab.ctx, request(), h.deps), true);
  assert.equal(tab.frames[1].machineName, BOX);
  assert.equal(tab.frames[1].code, 'machine_unreachable');
});

// ---------------------------------------------------------------------------------------------
// A LOCAL (non-mirror) session takes the byte-identical existing path.
// ---------------------------------------------------------------------------------------------
test('a local session\'s `session-surface-preference` falls through to the local handler and dials nothing', () => {
  const h = makeDeps();
  const tab = fakeCtx('tab-local');

  assert.equal(link.interceptRelay(tab.ctx, request(), h.deps), false,
    'a local session is untouched by the relay (the hub\'s own handler owns it)');
  assert.equal(FakeBoxSocket.instances.length, 0, 'no machine is dialled for a local session');
  assert.equal(link.listLinks().length, 0);
  assert.deepEqual(tab.frames, [], 'and the relay writes nothing downstream');
});

// ---------------------------------------------------------------------------------------------
// The registry rows the recipe requires — pinned so a future rename cannot silently un-route the
// reply or un-classify the request.
// ---------------------------------------------------------------------------------------------
test('the relay registries classify `session-surface-preference` (request relayed, reply remembered + routed)', () => {
  assert.equal(link.RELAY_TYPES.has('session-surface-preference'), true, 'the request crosses the hop');
  assert.equal(link.REMEMBER_TYPES.has('session-surface-preference'), true, 'the reply route is remembered');
  assert.equal(link.REPLY_FOR_REQUEST['session-surface-preference'], 'session-surface-preference',
    'a request/response type pair whose two members are the SAME wire type');
  assert.equal(link.REPLY_TYPES.has('session-surface-preference'), true,
    'the reply type is routed to the originating socket only');
  assert.equal(link.VIEW_TYPES.has('session-surface-preference'), false,
    'a surface save is not a view declaration (no attach/keyframe side effects)');
});

// ---------------------------------------------------------------------------------------------
// A box REFUSAL of the relayed frame (mixed versions: a box without the feature answers
// `auth-error{messageType:'session-surface-preference', code:'insufficient_scope'}`) is routed to
// the asking socket too — it is an answer, not a co-viewer broadcast.
// ---------------------------------------------------------------------------------------------
test('a box auth-error refusing the relayed frame is routed to the asking socket only', () => {
  const h = makeDeps();
  h.mirrors.set('s1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
  const a = fakeCtx('tab-err-a');
  const b = fakeCtx('tab-err-b');
  assert.equal(link.interceptRelay(a.ctx, request(), h.deps), true);
  const socketA = FakeBoxSocket.last();
  socketA.hello();
  assert.equal(link.interceptRelay(b.ctx, request(), h.deps), true);
  FakeBoxSocket.last().hello();

  socketA.frame({ type: 'auth-error', id: 's1', messageType: 'session-surface-preference', code: 'insufficient_scope' });
  assert.equal(a.frames.length, 1, 'the refusal reaches the socket that asked');
  assert.equal(a.frames[0].type, 'auth-error');
  assert.deepEqual(b.frames, [], 'a co-viewer never sees a refusal of another socket\'s frame');
});

// ---------------------------------------------------------------------------------------------
// A reply type equal to its request type. A request travels hub -> box and a
// reply box -> hub, so the two never share a direction: `_onUpstreamFrame` is the ONLY reader of a
// box frame, and `_rememberPending` keys the route by `replyType`. A reply with NO pending route
// (the 60 s route expired, or the box volunteered one) falls through to `_fanout` — and because a
// viewer link holds exactly ONE hub socket, that fall-through still reaches at most the asking
// socket, never a co-viewer on another link.
// ---------------------------------------------------------------------------------------------
test('an unmatched surface reply falls through to fan-out on the ONE socket the viewer link holds', () => {
  const h = makeDeps();
  h.mirrors.set('s1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
  const a = fakeCtx('tab-stale');
  const b = fakeCtx('tab-stale-b');
  // b views the same session on its OWN link; a only relays a frame on its link (no pending route
  // survives the reply below because the box answers first).
  assert.equal(link.interceptRelay(b.ctx, { type: 'attach', id: 's1' }, h.deps), true);
  const socketB = FakeBoxSocket.last();
  socketB.hello();
  assert.equal(link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps), true);
  const socketA = FakeBoxSocket.last();
  socketA.hello();

  // The box volunteers a reply nobody asked for on A's link. There is no pending route, so
  // `_routeReplyToOrigin` declines and the frame fans out to A's link viewers — just A.
  socketA.frame({ type: 'session-surface-preference', id: 's1', ok: true, surface: 'conv' });
  assert.deepEqual(a.frames, [{ type: 'session-surface-preference', id: 's1', ok: true, surface: 'conv' }],
    'the fall-through delivers on the one socket the link holds');
  assert.deepEqual(b.frames, [], 'and never crosses to a co-viewer on another link');
});
