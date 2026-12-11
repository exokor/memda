'use strict';

// The LOCAL capture runtime — which sockets become surfaces, what an input/beat does to a surface, and
// the reconnect grace. The state machine itself is tested in tests/owner-presence.test.js; this file
// pins only the wiring added here.

const test = require('node:test');
const assert = require('node:assert/strict');

const runtime = require('../lib/owner-presence-runtime');
const link = require('../lib/owner-presence-link');
const inputApi = require('../lib/ws/input');
const miscApi = require('../lib/ws/misc');
const { dispatchWs } = require('../lib/ws-router');

// DOORS: one auth object per door, plus the two non-owner principals excluded.
const OWNER_LOOPBACK = Object.freeze({
  authenticated: true, isLoopback: true, source: 'loopback',
  scopes: new Set(['read', 'respond', 'create', 'admin', 'sync']), stepUpFresh: true,
});
const OWNER_SESSION = Object.freeze({
  authenticated: true, isLoopback: false, source: 'microsoft-owner-session',
  principal: { kind: 'owner' }, scopes: new Set(['read', 'respond']), stepUpFresh: false,
});
const OWNER_PHONE = Object.freeze({
  authenticated: true, isLoopback: false, source: 'device-token',
  scopes: new Set(['read', 'respond']), stepUpFresh: false,
});
const SYNC_PEER = Object.freeze({
  authenticated: true, isLoopback: false, source: 'sync-peer-token',
  scopes: new Set(['sync', 'peer-control']), stepUpFresh: false,
});
const MACHINE_PRINCIPAL = Object.freeze({
  authenticated: true, isLoopback: false, source: 'machine-pool-token',
  scopes: new Set(['sync', 'peer-control']), stepUpFresh: false,
});

const T0 = 1_700_000_000_000; // a fixed, fake epoch — no wall clock is consulted anywhere here

let clock = T0;
function setClock(ms) { clock = ms; }
function advance(ms) { clock += ms; }

function configureRuntime() {
  runtime._resetForTest();
  runtime.configure({
    now: () => clock,
    bootId: 'boot-test-1',
    selfIdentity: () => ({ instanceId: 'machine-a', displayName: 'laptop-a' }),
  });
}

function socket(clientId, auth) { return { clientId, auth }; }

// ------------------------------------------------------------------------------------------------
// The runtime's publish hook. A local producer arms
// `lib/owner-presence-link.js#markDirty`, whose injected `setTimeout` is the debounce — so the
// test owns the clock and counts the publishes the module would make. `localFrames` is the link's own
// counter, incremented once per `_sendLocal()` (one whole-set frame), so it is exactly the number of
// frames a change produced — with no legs installed here, nothing is written to a socket.
//
// The edge is INVERTED: the runtime requires nothing; `link.configure()` registers
// `markDirty` through `runtime.setPublishHook()`, and this harness installs the link, so every arm
// below travels runtime producer -> hook -> the injected `setTimeout` here.
// ------------------------------------------------------------------------------------------------
let pendingTimers = [];

function installLinkDeps() {
  link._resetForTest();
  pendingTimers = [];
  // configure() registers the hook on the runtime — installing the link IS installing the hook.
  link.configure({
    presence: () => runtime.getOwnerPresence(),
    isEnabled: () => runtime.enabled(),
    now: () => clock,
    // The ONE intended debounce: it coalesces, so a second call inside the window is a no-op.
    setTimeout: (fn, ms) => { const timer = { fn, ms, cleared: false }; pendingTimers.push(timer); return timer; },
    clearTimeout: (timer) => { if (timer) timer.cleared = true; },
    debounceMs: 1000,
    inboundControlSockets: () => [],
    outboundControlLinks: () => [],
    sendToSocket: () => {},
    sendOnLink: () => {},
  });
}

/** Run every armed debounce callback — the caller's tick that would fire in production. */
function fireDebounce() {
  const due = pendingTimers;
  pendingTimers = [];
  for (const timer of due) if (!timer.cleared) timer.fn();
}

function publishes() { return link.stats().localFrames; }

function surfaceIds() { return runtime.view().surfaces.map((row) => row.surface.surfaceId); }
function stateOf(surfaceId) {
  const row = runtime.view().surfaces.find((entry) => entry.surface.surfaceId === surfaceId);
  return row ? row.state : null;
}

test.beforeEach(() => { setClock(T0); configureRuntime(); });
test.afterEach(() => { runtime._resetForTest(); link._resetForTest(); pendingTimers = []; });

test('door mapping: only an owner door yields a surface', () => {
  assert.deepEqual(runtime.surfaceForAuth(OWNER_LOOPBACK), { kind: 'web', door: 'loopback' });
  assert.deepEqual(runtime.surfaceForAuth(OWNER_SESSION), { kind: 'web', door: 'owner-session' });
  assert.deepEqual(runtime.surfaceForAuth(OWNER_PHONE), { kind: 'phone', door: 'device-token' });
  assert.equal(runtime.surfaceForAuth(SYNC_PEER), null, 'a sync peer never creates a surface');
  assert.equal(runtime.surfaceForAuth(MACHINE_PRINCIPAL), null, 'a machine principal never creates a surface');
  assert.equal(runtime.surfaceForAuth(null), null);
  assert.equal(runtime.surfaceForAuth({}), null);
});

test('an owner-door socket that sends submit-prompt yields an active surface; a machine principal yields none', async () => {
  const owner = socket('owner-client-1', OWNER_LOOPBACK);
  const machine = socket('machine-client-1', MACHINE_PRINCIPAL);

  // The production hooks: the connect hook the server runs, then the real lib/ws/input.js dispatch.
  runtime.noteSocketConnect(owner);
  runtime.noteSocketConnect(machine);
  assert.equal(runtime.noteSocketConnect(machine), false, 'a machine principal is never tracked');

  inputApi.configure({ submitPromptToSession: async () => ({ ok: true }) });
  try { inputApi.register(); } catch (error) {
    if (!/duplicate WS type registration/.test(error.message)) throw error; // expected: a shared router already holds the group
  }
  const ctx = { ws: owner, send: () => {}, getSession: () => null };
  assert.equal(await dispatchWs(ctx, { type: 'submit-prompt', id: 'sess-1', data: 'hello' }), true);

  assert.deepEqual(surfaceIds(), ['owner-client-1'], 'exactly the owner door is a surface');
  assert.equal(stateOf('owner-client-1'), 'active');

  // The machine principal's socket never reached the surface map, even though it is registered nowhere.
  runtime.noteSocketInput(machine);
  assert.deepEqual(surfaceIds(), ['owner-client-1']);

  // A phone door (non-loopback device token) is the phone kind.
  const phone = socket('phone-client-1', OWNER_PHONE);
  runtime.noteSocketConnect(phone);
  const phoneRow = runtime.view().surfaces.find((row) => row.surface.surfaceId === 'phone-client-1');
  assert.equal(phoneRow.surface.kind, 'phone');
  assert.equal(phoneRow.surface.door, 'device-token');
});

test('disconnect then reconnect within 30 s keeps the same surface out of gone', () => {
  const owner = socket('owner-client-1', OWNER_LOOPBACK);
  runtime.noteSocketConnect(owner);
  runtime.noteSocketInput(owner);
  assert.equal(stateOf('owner-client-1'), 'active');

  advance(5_000);
  runtime.noteSocketDisconnect(owner);
  advance(20_000); // 20 s after the close — inside the 30 s grace
  assert.equal(stateOf('owner-client-1'), 'away', 'a recent close is away, never gone');

  runtime.noteSocketConnect(socket('owner-client-1', OWNER_LOOPBACK)); // same clientId reconnects
  assert.equal(stateOf('owner-client-1'), 'active',
    'the reconnect clears the false visibility noteDisconnect forced, so the surface resumes at active');
  assert.deepEqual(surfaceIds(), ['owner-client-1'], 'no second row for the same clientId');
  runtime.noteSocketInput(socket('owner-client-1', OWNER_LOOPBACK));
  assert.equal(stateOf('owner-client-1'), 'active');
  assert.deepEqual(surfaceIds(), ['owner-client-1']);

  // Past the grace window the very same surface is gone (the model's own rule, driven by the clock).
  runtime.noteSocketDisconnect(owner);
  advance(31_000);
  assert.equal(stateOf('owner-client-1'), 'gone');
});

test('presence-beat: input refreshes the surface, visible/hidden move its visibility, unknown reasons are ignored', () => {
  const owner = socket('owner-client-1', OWNER_LOOPBACK);
  runtime.noteSocketConnect(owner);

  assert.equal(runtime.noteBeat(owner, { reason: 'input' }), true);
  assert.equal(stateOf('owner-client-1'), 'active');

  // hidden -> away even though the input is fresh; visible -> active again.
  assert.equal(runtime.noteBeat(owner, { reason: 'hidden' }), true);
  assert.equal(stateOf('owner-client-1'), 'away');
  assert.equal(runtime.noteBeat(owner, { reason: 'visible' }), true);
  assert.equal(stateOf('owner-client-1'), 'active');

  assert.equal(runtime.noteBeat(owner, { reason: 'textarea-focus' }), false, 'an unknown reason is ignored, not an error');
  assert.equal(stateOf('owner-client-1'), 'active');

  // The server stamps receipt time: a client `at` (here 10 min stale) never orders the surface.
  assert.equal(runtime.noteBeat(owner, { reason: 'input', at: T0 - 600_000 }), true);
  const row = runtime.view().surfaces.find((entry) => entry.surface.surfaceId === 'owner-client-1');
  assert.equal(row.inputAgeMs, 0, 'the beat is stamped at receipt, ignoring the client clock');

  // A machine principal's beat is never recorded.
  assert.equal(runtime.noteBeat(socket('machine-client-1', SYNC_PEER), { reason: 'input' }), false);
  assert.equal(runtime.noteBeat(socket('machine-client-1', MACHINE_PRINCIPAL), { reason: 'input' }), false);
  assert.deepEqual(surfaceIds(), ['owner-client-1']);
});

test('the presence-beat frame is routed through the shared ws router', async () => {
  const owner = socket('owner-client-1', OWNER_LOOPBACK);
  runtime.noteSocketConnect(owner);
  try { miscApi.register(); } catch (error) {
    if (!/duplicate WS type registration/.test(error.message)) throw error; // expected: a shared router already holds the group
  }
  const ctx = { ws: owner, send: () => {}, getSession: () => null };
  assert.equal(await dispatchWs(ctx, { type: 'presence-beat', reason: 'input' }), true);
  assert.equal(stateOf('owner-client-1'), 'active');
  assert.equal(await dispatchWs(ctx, { type: 'presence-beat', reason: 'hidden' }), true);
  assert.equal(stateOf('owner-client-1'), 'away');
  assert.equal(await dispatchWs(ctx, { type: 'presence-beat', reason: 'visible' }), true);
  assert.equal(stateOf('owner-client-1'), 'active');
});

test('CTM_OWNER_PRESENCE=0 turns capture off entirely (default is ON)', () => {
  assert.equal(runtime.enabled(), true, 'default ON in source');
  const previous = process.env.CTM_OWNER_PRESENCE;
  process.env.CTM_OWNER_PRESENCE = '0';
  try {
    assert.equal(runtime.enabled(), false);
    const owner = socket('owner-client-1', OWNER_LOOPBACK);
    assert.equal(runtime.noteSocketConnect(owner), false);
    assert.equal(runtime.noteSocketInput(owner), false);
    assert.equal(runtime.noteBeat(owner, { reason: 'input' }), false);
    assert.deepEqual(surfaceIds(), [], 'no surface is created while capture is off');
    assert.deepEqual(runtime.sweepLocal(), { dropped: 0 });
  } finally {
    if (previous === undefined) delete process.env.CTM_OWNER_PRESENCE;
    else process.env.CTM_OWNER_PRESENCE = previous;
  }
  assert.equal(runtime.enabled(), true, 'the switch is restored');
});

test('sweepLocal drops a long-gone surface and is inert while nothing is gone', () => {
  const owner = socket('owner-client-1', OWNER_LOOPBACK);
  runtime.noteSocketConnect(owner);
  assert.deepEqual(runtime.sweepLocal(), { dropped: 0 });
  runtime.noteSocketDisconnect(owner);
  advance(20 * 60 * 1000 + 1); // beyond RETAIN_MS
  assert.equal(runtime.sweepLocal().dropped, 1);
  assert.deepEqual(surfaceIds(), []);
});

// ================================================================================================
// The runtime's LOCAL producers now arm the presence link's
// 1 s change debounce, so a change leaves the machine in ~1 s instead of waiting up to a full 30 s
// keepalive. The debounce itself is pinned in tests/owner-presence-propagation.test.js;
// what is pinned HERE is that the runtime arms it, on every path that changes what this machine would
// publish, and that the arming coalesces instead of scaling with the keystroke rate.
// ================================================================================================

test('a local producer arms the 1 s debounce, and a keystroke burst costs ONE frame per window', () => {
  installLinkDeps();
  const owner = socket('owner-client-1', OWNER_LOOPBACK);

  runtime.noteSocketConnect(owner);
  assert.equal(pendingTimers.length, 1, 'the connect armed the debounce');

  // A burst INSIDE the window: `markDirty` returns false once a window is armed, so nothing new is
  // scheduled — this is the coalescing that makes keystroke-rate input cost at most one frame.
  for (let i = 0; i < 50; i += 1) runtime.noteSocketInput(owner);
  assert.equal(pendingTimers.length, 1, '50 inputs inside the window arm nothing further');
  fireDebounce();
  assert.equal(publishes(), 1, 'exactly ONE whole-set frame for the whole burst');

  // The beat path arms too, and the NEXT window publishes again (so a change is never swallowed).
  assert.equal(runtime.noteBeat(owner, { reason: 'input' }), true);
  assert.equal(pendingTimers.length, 1, 'the beat armed a new window');
  fireDebounce();
  assert.equal(publishes(), 2, 'one more frame after the window');

  // The close path arms as well — the state moving toward away/gone is a publishable change.
  runtime.noteSocketDisconnect(owner);
  assert.equal(pendingTimers.length, 1, 'the close armed a new window');
  fireDebounce();
  assert.equal(publishes(), 3);

  // sweepLocal is deliberately NOT a producer: the 30 s heartbeat tick publishes on its own, so arming
  // from the sweep would be a second producer for the same tick.
  runtime.sweepLocal();
  assert.equal(pendingTimers.length, 0, 'the sweep arms nothing');
  assert.equal(publishes(), 3, 'and publishes nothing by itself');
});

test('the link owns the hook — no hook, no arming; stopping the link clears it', () => {
  installLinkDeps();
  const owner = socket('owner-client-1', OWNER_LOOPBACK);

  runtime.noteSocketInput(owner);
  assert.equal(pendingTimers.length, 1, "the configured link's hook is what arms the debounce");
  fireDebounce();
  assert.equal(publishes(), 1);

  // The runtime holds NO require of the link: with the hook cleared, nothing is armed at all — proof
  // the only path from a producer to the debounce is the registration seam.
  runtime.setPublishHook(null);
  runtime.noteSocketInput(owner);
  assert.equal(pendingTimers.length, 0, 'with no hook the runtime arms nothing');

  // The link clears its own hook in stop(), so a stopped link is never called back. A counting sentinel
  // is installed first to show stop() — not the sentinel — is what removes it.
  let calls = 0;
  runtime.setPublishHook(() => { calls += 1; return false; });
  link.stop();
  runtime.noteSocketInput(owner);
  assert.equal(calls, 0, 'stop() cleared the hook — the runtime never calls a stopped link');
  assert.equal(pendingTimers.length, 0);
});

test('with CTM_OWNER_PRESENCE=0 no producer arms the debounce at all', () => {
  installLinkDeps();
  const previous = process.env.CTM_OWNER_PRESENCE;
  process.env.CTM_OWNER_PRESENCE = '0';
  try {
    const owner = socket('owner-client-1', OWNER_LOOPBACK);
    assert.equal(runtime.noteSocketConnect(owner), false);
    assert.equal(runtime.noteSocketInput(owner), false);
    assert.equal(runtime.noteBeat(owner, { reason: 'input' }), false);
    runtime.noteSocketDisconnect(owner);
    assert.equal(pendingTimers.length, 0, 'the kill switch arms nothing at all');
    assert.equal(publishes(), 0, 'and nothing is published');
  } finally {
    if (previous === undefined) delete process.env.CTM_OWNER_PRESENCE;
    else process.env.CTM_OWNER_PRESENCE = previous;
  }
});
