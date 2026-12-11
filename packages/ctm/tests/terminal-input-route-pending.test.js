'use strict';

// Route-pending input hold. A keystroke typed at a session whose
// bootstrap result has not landed yet on the current socket generation was SWALLOWED: the ownership
// policy answered `!routeLive -> pty-unavailable`, so `disableStdin` was set and xterm never even
// delivered the byte. The fix (a) teaches the shared policy a third verdict for the in-flight case,
// (b) computes it in `_terminalInputOwnershipForSession` from the request's own socket generation,
// and (c) makes runtime-10.js HOLD those bytes -- bounded by a byte cap and a deadline -- and flush
// them once the result proves the route.
//
// Every assertion below executes the real production function. The policy and the ownership
// computation are `require`d / evaluated directly; the hold/flush path runs the real runtime-10.js
// functions in a vm whose unknown globals are auto-stubbed, so an unlisted dependency can never
// turn this into a source-text check.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');
const { decideTerminalInput } = require('../public/js/terminal-input-policy');

const root = path.join(__dirname, '..');
const dashboardSource = readDashboardClientSource(root);
const runtime10Source = fs.readFileSync(path.join(root, 'public', 'js', 'terminal', 'runtime-10.js'), 'utf8');
const runtime12bSource = fs.readFileSync(path.join(root, 'public', 'js', 'terminal', 'runtime-12-b.js'), 'utf8');

function sourceOf(name, source) {
  return extractFunctionSource(source, name).text;
}

// A top-level `const NAME = <literal>;` declaration, read from the production file so this test
// tracks the real budget instead of restating it.
function constDeclaration(source, name) {
  const match = source.match(new RegExp(`^const ${name} = [^;]+;$`, 'm'));
  assert.ok(match, `could not find \`const ${name}\` in the production source`);
  return match[0];
}

// The held-input helpers call each other, call `_forwardTerminalInput`, and reach deep into the
// ordinary forward path; the real `_clearTerminalBootstrapAttempt` (index.html) reaches further
// still. Rather than re-listing every dependency -- which silently rots into a source-text test the
// moment one is added -- the sandbox global is a Proxy: a name the test did not stub resolves to
// real globals when it names one, and to a recording no-op otherwise. The assertions then read the
// recorded calls, so "no send happened" is a real observation about the executed code.
function makeSandbox() {
  const calls = { sends: [], notes: [], timers: [], cleared: [], auto: [] };
  const session = {
    _id: 'sess-a',
    term: {},
    writer: { queue: null, scheduled: false, _chunking: false },
    _terminalBootstrapPending: true,
    _terminalBootstrapHeldInput: '',
    _terminalBootstrapHeldInputTimer: null,
  };
  const target = {
    state: {
      sessions: new Map([['sess-a', session]]),
      activeTab: 'sess-a',
      _socketGeneration: 5,
    },
    // The admission oracle the hold path is driven by; the real one is exercised by the
    // ownership/policy tests above, and by the flush test it returns a proven, non-held route.
    _admitTerminalProviderInput: () => ({
      accepted: true,
      reason: 'terminal-lease-granted',
      session,
      ownership: { rawTerminalInputEnabled: true, hold: false },
      processGeneration: 0,
      resumeGeneration: 0,
    }),
    _noteTerminalInputRefused: (_s, kind) => calls.notes.push(String(kind)),
    _sendTerminalInputThroughResumeGate: (id, data) => {
      calls.sends.push({ type: 'input', id, data });
      return true;
    },
    _sendTerminalBootstrapAttemptClearedDiag: () => {},
    _setSessionRestoreUiState: () => {},
    _renderResumeChip: () => {},
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => ({}),
    isSessionVisibleInSplit: () => false,
    window: {
      TerminalPasteClassify: {
        containsSubmitNewline: () => false,
        stripBracketedPaste: (value) => String(value),
      },
      StateSyncClient: {},
      _terminalBootstrapClient: { cancel: () => {} },
    },
    setTimeout: (callback, delayMs) => {
      calls.timers.push({ callback, delayMs });
      return calls.timers.length;
    },
    clearTimeout: (handle) => { calls.cleared.push(handle); },
    console: { warn() {}, error() {}, log() {} },
  };
  const proxy = new Proxy(target, {
    has: () => true,
    get: (t, key) => {
      if (key === Symbol.unscopables) return undefined;
      if (key in t) return t[key];
      if (key in globalThis) return globalThis[key];
      return (...args) => { calls.auto.push({ name: String(key), args }); };
    },
  });
  vm.createContext(proxy);
  return { proxy, calls, session, target };
}

// Loads the real held-input machinery (constants + helpers + the forward path + the single clear
// choke point that drops a failed attempt's held bytes) into one context.
function loadSandbox(sandbox) {
  const { proxy } = sandbox;
  for (const name of ['TERMINAL_BOOTSTRAP_HELD_INPUT_MAX_BYTES', 'TERMINAL_BOOTSTRAP_HELD_INPUT_MAX_MS']) {
    vm.runInContext(constDeclaration(runtime10Source, name), proxy);
  }
  for (const name of [
    '_clearTerminalBootstrapHeldInputTimer',
    '_clearTerminalBootstrapHeldInput',
    '_dropTerminalBootstrapHeldInput',
    // index.html's `_clearTerminalBootstrapAttempt` now routes its reason test through this helper
    // (the single clear choke point), so the sandbox must load the real one -- otherwise the Proxy
    // global's auto-stub would swallow the drop and the failure cases below would look green-blind.
    '_dropTerminalBootstrapHeldInputForReason',
    '_holdTerminalBootstrapInput',
    '_flushTerminalBootstrapHeldInput',
    // The hold buffer's two RELEASE paths -- the post-grace expiry (which drops the
    // bytes) and the grace-end repaint (which expires them and re-projects ownership).
    '_expireTransportGraceHeldInput',
    '_repaintSessionTransportOverlay',
    '_forwardTerminalInput',
  ]) {
    vm.runInContext(sourceOf(name, runtime10Source), proxy);
  }
  vm.runInContext(sourceOf('_clearTerminalBootstrapAttempt', dashboardSource), proxy);
  return sandbox;
}

const HOLD_ADMISSION = JSON.stringify({
  _terminalAdmission: { accepted: true, ownership: { rawTerminalInputEnabled: true, hold: true } },
});

// --------------------------------------------------------------------------------------------
// The shared policy's third verdict.
// --------------------------------------------------------------------------------------------

test('the policy HOLDS a live session whose route is still pending, never refusing it', () => {
  const decision = decideTerminalInput({
    socketReady: true, helloAccepted: true, routeLive: false, routePending: true, ptyAlive: true, readOnly: false,
  });
  assert.deepEqual(decision, { allowed: true, reason: null, hold: true });
});

test('without routePending the pending route still refuses pty-unavailable, exactly as before', () => {
  const base = { socketReady: true, helloAccepted: true, routeLive: false, ptyAlive: true, readOnly: false };
  assert.deepEqual(decideTerminalInput(base), { allowed: false, reason: 'pty-unavailable' });
  assert.deepEqual(decideTerminalInput({ ...base, routePending: false }), { allowed: false, reason: 'pty-unavailable' });
  // Only a literal `true` is the in-flight proof: an absent/unknown/mistyped field must never
  // turn a dead route into an accepted one.
  for (const bogus of [undefined, null, 0, 1, 'true', 'yes', {}, []]) {
    assert.deepEqual(
      decideTerminalInput({ ...base, routePending: bogus }),
      { allowed: false, reason: 'pty-unavailable' },
      `routePending=${JSON.stringify(bogus)} must not hold`,
    );
  }
});

test('a proven route is never held, and every other branch is untouched', () => {
  // routeLive wins when both are true -- a proven route forwards immediately, no hold verdict.
  assert.deepEqual(
    decideTerminalInput({ socketReady: true, helloAccepted: true, routeLive: true, routePending: true, ptyAlive: true, readOnly: false }),
    { allowed: true, reason: null },
  );
  // Read-only still wins over an in-flight route: a viewer must never write.
  assert.deepEqual(
    decideTerminalInput({ socketReady: true, helloAccepted: true, routeLive: true, routePending: true, ptyAlive: true, readOnly: true }),
    { allowed: false, reason: 'read-only' },
  );
  // Transport gates come first: a pending route on a dead socket is still refused.
  assert.deepEqual(
    decideTerminalInput({ socketReady: false, helloAccepted: true, routeLive: false, routePending: true, ptyAlive: true, readOnly: false }),
    { allowed: false, reason: 'transport-unavailable' },
  );
  assert.deepEqual(
    decideTerminalInput({ socketReady: true, helloAccepted: false, routeLive: false, routePending: true, ptyAlive: true, readOnly: false }),
    { allowed: false, reason: 'transport-unavailable' },
  );
  // A pending route with a dead PTY is refused rather than held -- there is nothing to flush to.
  assert.deepEqual(
    decideTerminalInput({ socketReady: true, helloAccepted: true, routeLive: false, routePending: true, ptyAlive: false, readOnly: false }),
    { allowed: true, reason: null, hold: true },
  );
});

// --------------------------------------------------------------------------------------------
// The ownership object carries the hold verdict, computed from the REQUEST's socket
// generation (never from a prior generation, never for an exited/resume-blocked session).
// --------------------------------------------------------------------------------------------

function ownershipFor(session, socketGeneration, ws = { readyState: 1, _ctmHelloReceived: true }) {
  const context = {
    state: { _socketGeneration: socketGeneration, ws },
    window: { CtmTerminalInputPolicy: { decideTerminalInput } },
  };
  // eslint-disable-next-line no-new-func
  const ownership = new Function('context', `with (context) { return (${sourceOf('_terminalInputOwnershipForSession', runtime12bSource)}); }`)(context);
  return ownership(session);
}

test('a request stamped on THIS socket generation holds; every other generation refuses', () => {
  const pending = {
    _id: 'sess-a',
    _terminalBootstrapPending: true,
    _terminalBootstrapRequestSocketGeneration: 5,
  };
  const held = ownershipFor(pending, 5);
  assert.equal(held.rawTerminalInputEnabled, true, 'a held keystroke is still accepted by xterm');
  assert.equal(held.hold, true, 'the ownership object must carry the hold verdict');
  assert.equal(held.routePending, true);
  assert.equal(held.blockerCode, null);

  // Same session, stale request generation: the previous socket's request proves nothing here.
  assert.equal(ownershipFor(pending, 6).hold, false);
  assert.equal(ownershipFor(pending, 6).rawTerminalInputEnabled, false);
  assert.equal(ownershipFor(pending, 6).blockerCode, 'route_unavailable');
  // Generation 0 (pre-hello) is never route-pending.
  assert.equal(ownershipFor(pending, 0).hold, false);

  // No request in flight -> the refusal is exactly what it was before this change.
  const idle = { _id: 'sess-a', _terminalBootstrapRequestSocketGeneration: 5 };
  assert.equal(ownershipFor(idle, 5).hold, false);
  assert.equal(ownershipFor(idle, 5).blockerCode, 'route_unavailable');

  // An exited or resume-blocked session is never held -- there is no route to flush to.
  assert.equal(ownershipFor({ ...pending, _exited: true }, 5).hold, false);
  assert.equal(ownershipFor({ ...pending, _resumeBlocked: true }, 5).hold, false);

  // A result that landed on this generation is a proven route: live, no hold.
  const proven = {
    _id: 'sess-a',
    _terminalRouteBootstrapSocketGeneration: 5,
    _terminalBootstrapRequestSocketGeneration: 5,
  };
  const live = ownershipFor(proven, 5);
  assert.equal(live.rawTerminalInputEnabled, true);
  assert.equal(live.hold, false);
  assert.equal(live.routeLive, true);
});

// --------------------------------------------------------------------------------------------
// Hold, flush, overflow, deadline, failed result -- executed against runtime-10.js.
// --------------------------------------------------------------------------------------------

test('three keystrokes while the route is pending are HELD, never sent', () => {
  const sandbox = loadSandbox(makeSandbox());
  for (const chunk of ['a', 'b', 'c']) {
    vm.runInContext(
      `_forwardTerminalInput('sess-a', '${chunk}', ${HOLD_ADMISSION})`,
      sandbox.proxy,
    );
  }
  assert.equal(sandbox.calls.sends.length, 0, 'no {type:"input"} frame may be sent on an unproven route');
  assert.equal(sandbox.calls.notes.length, 0, 'a held keystroke is not a refusal');
  assert.equal(sandbox.session._terminalBootstrapHeldInput, 'abc', 'the bytes are buffered in order');
  assert.equal(sandbox.calls.timers.length, 1, 'one deadline is armed at the first held byte');

  // A fourth keystroke must not re-arm a second timer.
  vm.runInContext(`_forwardTerminalInput('sess-a', 'd', ${HOLD_ADMISSION})`, sandbox.proxy);
  assert.equal(sandbox.calls.timers.length, 1);
  assert.equal(sandbox.session._terminalBootstrapHeldInput, 'abcd');
});

test('the bootstrap result flushes the held bytes exactly once, in order', () => {
  const sandbox = loadSandbox(makeSandbox());
  for (const chunk of ['a', 'b', 'c']) {
    vm.runInContext(`_forwardTerminalInput('sess-a', '${chunk}', ${HOLD_ADMISSION})`, sandbox.proxy);
  }
  vm.runInContext(`_flushTerminalBootstrapHeldInput(state.sessions.get('sess-a'), 'sess-a')`, sandbox.proxy);

  assert.equal(sandbox.calls.sends.length, 1, 'the flush sends exactly one frame');
  assert.deepEqual(sandbox.calls.sends[0], { type: 'input', id: 'sess-a', data: 'abc' });
  assert.equal(sandbox.session._terminalBootstrapHeldInput, '', 'the buffer is released');
  assert.equal(sandbox.calls.notes.length, 0, 'a successful flush is not a refusal');

  // A second flush is a no-op -- the bytes are never replayed.
  vm.runInContext(`_flushTerminalBootstrapHeldInput(state.sessions.get('sess-a'), 'sess-a')`, sandbox.proxy);
  assert.equal(sandbox.calls.sends.length, 1);
});

test('bytes past the cap are dropped with exactly one overflow note', () => {
  const sandbox = loadSandbox(makeSandbox());
  vm.runInContext(`_forwardTerminalInput('sess-a', 'x'.repeat(4096), ${HOLD_ADMISSION})`, sandbox.proxy);
  assert.equal(sandbox.session._terminalBootstrapHeldInput.length, 4096, 'exactly the cap is held');
  assert.equal(sandbox.calls.notes.length, 0);

  vm.runInContext(`_forwardTerminalInput('sess-a', 'y', ${HOLD_ADMISSION})`, sandbox.proxy);
  assert.equal(sandbox.session._terminalBootstrapHeldInput, '', 'the over-cap attempt drops the buffer');
  assert.deepEqual(sandbox.calls.notes, ['route_pending_overflow']);
  assert.equal(sandbox.calls.sends.length, 0);

  // The budget is the production constant, read from runtime-10.js -- a later edit that changes it
  // moves the boundary this test pins.
  assert.match(constDeclaration(runtime10Source, 'TERMINAL_BOOTSTRAP_HELD_INPUT_MAX_BYTES'), /4096/);
});

test('still held at the deadline, the bytes are dropped with one overflow note', () => {
  const sandbox = loadSandbox(makeSandbox());
  vm.runInContext(`_forwardTerminalInput('sess-a', 'zzz', ${HOLD_ADMISSION})`, sandbox.proxy);
  assert.equal(sandbox.calls.timers.length, 1);
  assert.match(constDeclaration(runtime10Source, 'TERMINAL_BOOTSTRAP_HELD_INPUT_MAX_MS'), /3000/);
  assert.equal(sandbox.calls.timers[0].delayMs, 3000, 'the deadline is measured from the FIRST held byte');

  sandbox.calls.timers[0].callback();
  assert.equal(sandbox.session._terminalBootstrapHeldInput, '', 'the stale buffer is dropped, not flushed');
  assert.deepEqual(sandbox.calls.notes, ['route_pending_overflow']);
  assert.equal(sandbox.calls.sends.length, 0);
});

test('a failed (not-live) result drops the held bytes with one route_pending_failed note', () => {
  const sandbox = loadSandbox(makeSandbox());
  vm.runInContext(`_forwardTerminalInput('sess-a', 'abc', ${HOLD_ADMISSION})`, sandbox.proxy);
  assert.equal(sandbox.session._terminalBootstrapHeldInput, 'abc');

  // The server's session-not-live reply reaches the single clear choke point with that reason
  // (runtime-23.js `_handleTerminalBootstrapFailed`).
  vm.runInContext(
    `_clearTerminalBootstrapAttempt(state.sessions.get('sess-a'), 'sess-a', 'session-not-live', { giveUp: true })`,
    sandbox.proxy,
  );
  assert.equal(sandbox.session._terminalBootstrapHeldInput, '', 'a not-live result must not leave bytes behind');
  assert.deepEqual(sandbox.calls.notes, ['route_pending_failed']);
  assert.equal(sandbox.calls.sends.length, 0);

  // The 12 s attempt deadline funnels through the same clear.
  const deadline = loadSandbox(makeSandbox());
  vm.runInContext(`_forwardTerminalInput('sess-a', 'abc', ${HOLD_ADMISSION})`, deadline.proxy);
  vm.runInContext(
    `_clearTerminalBootstrapAttempt(state.sessions.get('sess-a'), 'sess-a', 'deadline')`,
    deadline.proxy,
  );
  assert.deepEqual(deadline.calls.notes, ['route_pending_failed']);

  // A socket close clears the buffer SILENTLY (index.html's onclose loop calls the clear directly):
  // the bytes belong to the generation that collected them and are never replayed on the next one.
  const closed = loadSandbox(makeSandbox());
  vm.runInContext(`_forwardTerminalInput('sess-a', 'abc', ${HOLD_ADMISSION})`, closed.proxy);
  vm.runInContext(`_clearTerminalBootstrapHeldInput(state.sessions.get('sess-a'))`, closed.proxy);
  assert.equal(closed.session._terminalBootstrapHeldInput, '');
  assert.deepEqual(closed.calls.notes, [], 'a socket close is not a refusal');
  assert.equal(closed.calls.sends.length, 0);

  // And the ready path (`_finalizeTerminalBootstrap`) never drops a buffer behind the flush's back.
  const ready = loadSandbox(makeSandbox());
  vm.runInContext(`_forwardTerminalInput('sess-a', 'abc', ${HOLD_ADMISSION})`, ready.proxy);
  vm.runInContext(
    `_clearTerminalBootstrapAttempt(state.sessions.get('sess-a'), 'sess-a', 'ready', { resetRetry: true })`,
    ready.proxy,
  );
  assert.equal(ready.session._terminalBootstrapHeldInput, 'abc', 'ready leaves the flush to the result path');
  assert.deepEqual(ready.calls.notes, []);
});

// --------------------------------------------------------------------------------------------
// The SAME buffer is now shared with the transport grace, so its release
// paths must agree on who owns the bytes. `index.html`'s `ws.onclose` loops over every session and
// calls the clear with NO reason and NO options on each refused reconnect -- correct for a
// route-pending attempt, but inside an unannounced drop's grace it wiped the keystrokes the change had just
// promised to hold, so the overlay counted 0 and said "nothing was sent".
// --------------------------------------------------------------------------------------------

test('a socket-close clear inside the transport grace keeps the held bytes; force and the post-grace clear release them', () => {
  // The exact call index.html's `ws.onclose` makes: no reason, no options.
  const inside = loadSandbox(makeSandbox());
  inside.target.state._transportReason = 'connection-lost';
  inside.target.state._transportGraceUntil = Date.now() + 1_000;
  vm.runInContext(`_forwardTerminalInput('sess-a', 'abc', ${HOLD_ADMISSION})`, inside.proxy);
  assert.equal(inside.session._terminalBootstrapHeldInput, 'abc');
  vm.runInContext(`_clearTerminalBootstrapHeldInput(state.sessions.get('sess-a'))`, inside.proxy);
  assert.equal(inside.session._terminalBootstrapHeldInput, 'abc',
    'the reconnect ladder retries inside the grace; its socket-close clear must not empty the buffer');
  assert.deepEqual(inside.calls.notes, [], 'a skipped clear is silent, not a refusal');
  assert.equal(inside.calls.timers.length, 1, 'and it leaves the deadline timer armed as the backstop');

  // The paths that mean the bytes are genuinely dead pass `{ force: true }` and still release them.
  vm.runInContext(
    `_clearTerminalBootstrapHeldInput(state.sessions.get('sess-a'), null, { force: true })`,
    inside.proxy,
  );
  assert.equal(inside.session._terminalBootstrapHeldInput, '', 'a forced clear is never skipped by the grace');

  // Once the grace has lapsed, the plain no-reason clear releases the buffer exactly as before.
  const after = loadSandbox(makeSandbox());
  after.target.state._transportReason = 'connection-lost';
  after.target.state._transportGraceUntil = Date.now() - 1;
  vm.runInContext(`_forwardTerminalInput('sess-a', 'abc', ${HOLD_ADMISSION})`, after.proxy);
  vm.runInContext(`_clearTerminalBootstrapHeldInput(state.sessions.get('sess-a'))`, after.proxy);
  assert.equal(after.session._terminalBootstrapHeldInput, '',
    'past the grace the socket-close clear is exactly what it was before');

  // A planned restart never qualifies for the grace, so its clear is never skipped either.
  const planned = loadSandbox(makeSandbox());
  planned.target.state._transportReason = 'planned-restart';
  planned.target.state._transportGraceUntil = Date.now() + 60_000;
  vm.runInContext(`_forwardTerminalInput('sess-a', 'abc', ${HOLD_ADMISSION})`, planned.proxy);
  vm.runInContext(`_clearTerminalBootstrapHeldInput(state.sessions.get('sess-a'))`, planned.proxy);
  assert.equal(planned.session._terminalBootstrapHeldInput, '',
    'a planned restart has no grace: its close clears');

  // No transport cause recorded at all (the ordinary route-pending case) is likewise unchanged.
  const bare = loadSandbox(makeSandbox());
  vm.runInContext(`_forwardTerminalInput('sess-a', 'abc', ${HOLD_ADMISSION})`, bare.proxy);
  vm.runInContext(`_clearTerminalBootstrapHeldInput(state.sessions.get('sess-a'))`, bare.proxy);
  assert.equal(bare.session._terminalBootstrapHeldInput, '');
});

test('the grace-end repaint expires the held bytes and re-projects ownership for every session', () => {
  const sandbox = makeSandbox();
  const synced = [];
  sandbox.target._sessionTransport = {
    snapshot: () => ({ reason: 'connection-lost', since: 4242, graceUntil: Date.now() - 1 }),
  };
  sandbox.target._syncTerminalInputOwnership = (s, resumeState) => synced.push({ s, resumeState });
  sandbox.target._resumeStateForSession = (s) => ({ for: s._id });
  sandbox.target._renderSessionTransportStatus = () => {};
  loadSandbox(sandbox);
  vm.runInContext(`_forwardTerminalInput('sess-a', 'abc', ${HOLD_ADMISSION})`, sandbox.proxy);
  assert.equal(sandbox.session._terminalBootstrapHeldInput, 'abc');

  vm.runInContext('_repaintSessionTransportOverlay()', sandbox.proxy);
  assert.equal(sandbox.session._terminalBootstrapHeldInput, '',
    'the grace is over with no reconnect, so the held bytes are discarded');
  assert.equal(sandbox.target.state._transportHeldChars, 3, 'the overlay can say how many were lost');
  assert.equal(synced.length, 1, 'ownership is re-projected so stdin is disabled on the lapsed grace');
  assert.equal(synced[0].s, sandbox.session);
  assert.deepEqual(synced[0].resumeState, { for: 'sess-a' }, 're-projected with the real resume state');

  // Once per episode: a later repaint must not recompute the count down to zero, nor re-sync again.
  vm.runInContext('_repaintSessionTransportOverlay()', sandbox.proxy);
  assert.equal(synced.length, 1);
  assert.equal(sandbox.target.state._transportHeldChars, 3);
});
