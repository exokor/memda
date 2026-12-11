'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  TransportState,
  TransportReason,
  createSessionTransportState,
  transportBackoffDelayMs,
  serializeSessionInventory,
  transportOverlayText,
  transportOverlayPresentation,
  createTransportOverlayPresenter,
} = require('../public/js/session-transport-state');

test('accepted hello is the only transition into READY', () => {
  const transport = createSessionTransportState();

  assert.equal(transport.snapshot().state, TransportState.DISCONNECTED);
  transport.transition({ type: 'connect' });
  assert.equal(transport.snapshot().state, TransportState.CONNECTING);

  for (const type of ['render', 'geometry', 'frame-ack', 'projection', 'bootstrap-result']) {
    assert.equal(transport.transition({ type }).state, TransportState.CONNECTING, `${type} is ignored`);
  }
  assert.equal(transport.transition({ type: 'hello-accepted' }).state, TransportState.READY);
});

test('only close and a connecting deadline return the transport to DISCONNECTED', () => {
  const transport = createSessionTransportState({ random: () => 0.5 });
  transport.transition({ type: 'connect' });

  assert.equal(transport.transition({ type: 'deadline' }).state, TransportState.DISCONNECTED);
  assert.equal(transport.snapshot().retryAttempt, 1);
  transport.transition({ type: 'connect' });
  assert.equal(transport.transition({ type: 'socket-closed' }).state, TransportState.DISCONNECTED,
    'a real close also disconnects while the hello is pending');
  assert.equal(transport.snapshot().retryAttempt, 2);
  transport.transition({ type: 'connect' });
  transport.transition({ type: 'hello-accepted' });

  assert.equal(transport.transition({ type: 'deadline' }).state, TransportState.READY,
    'a READY socket remains usable through handshake deadlines');
  assert.equal(transport.transition({ type: 'socket-closed' }).state, TransportState.DISCONNECTED);
  assert.equal(transport.snapshot().retryAttempt, 1, 'READY resets the previous retry lineage');
});

test('server-restarting presents CONNECTING without spending a retry before socket close', () => {
  const transport = createSessionTransportState({ random: () => 0.5 });
  transport.transition({ type: 'connect' });
  transport.transition({ type: 'hello-accepted' });

  assert.deepEqual(transport.transition({ type: 'server-restarting' }), {
    state: TransportState.CONNECTING,
    retryAttempt: 0,
    retryDelayMs: 0,
  });
  assert.equal(transport.transition({ type: 'socket-closed' }).retryAttempt, 1);
});

test('backoff is unbounded, capped, jittered, deterministic, and resets on READY', () => {
  assert.equal(transportBackoffDelayMs(0, { baseDelayMs: 100, maxDelayMs: 1_000, random: () => 0 }), 70);
  assert.equal(transportBackoffDelayMs(100_000, { baseDelayMs: 100, maxDelayMs: 1_000, random: () => 1 }), 1_000,
    'jitter may vary a retry below its cap but never expands it above maxDelayMs');
  assert.equal(transportBackoffDelayMs(0, { baseDelayMs: 100, maxDelayMs: 30, random: () => 1 }), 30,
    'a configured maxDelayMs remains a hard cap even below the base delay');

  const transport = createSessionTransportState({
    baseDelayMs: 100,
    maxDelayMs: 1_000,
    random: () => 0.5,
  });
  transport.transition({ type: 'connect' });
  transport.transition({ type: 'socket-closed' });
  assert.equal(transport.snapshot().retryAttempt, 1);
  assert.equal(transport.snapshot().retryDelayMs, 100, 'the first disconnect uses attempt zero/base delay');

  transport.transition({ type: 'connect' });
  transport.transition({ type: 'hello-accepted' });
  assert.deepEqual(transport.snapshot(), {
    state: TransportState.READY,
    retryAttempt: 0,
    retryDelayMs: 0,
  });
});

test('each disconnect advances the retry lineage while its delay uses zero-based attempts', () => {
  const transport = createSessionTransportState({
    baseDelayMs: 100,
    maxDelayMs: 1_000,
    random: () => 0.5,
  });
  const disconnect = (event) => {
    transport.transition({ type: 'connect' });
    return transport.transition({ type: event });
  };

  assert.deepEqual(disconnect('socket-closed'), {
    state: TransportState.DISCONNECTED, retryAttempt: 1, retryDelayMs: 100,
  });
  assert.deepEqual(disconnect('deadline'), {
    state: TransportState.DISCONNECTED, retryAttempt: 2, retryDelayMs: 200,
  });
  assert.deepEqual(disconnect('socket-closed'), {
    state: TransportState.DISCONNECTED, retryAttempt: 3, retryDelayMs: 400,
  });

  transport.transition({ type: 'connect' });
  assert.equal(transport.transition({ type: 'hello-accepted' }).retryAttempt, 0);
  assert.deepEqual(transport.transition({ type: 'socket-closed' }), {
    state: TransportState.DISCONNECTED, retryAttempt: 1, retryDelayMs: 100,
  });
});

test('inventory serialization exposes exactly id and lastAppliedSeq', () => {
  const inventory = serializeSessionInventory([
    { id: 'alpha', lastAppliedSeq: 41, provider: 'claude', rendered: true },
    { id: 9, lastAppliedSeq: -4, surface: { private: true } },
    { id: 'unset' },
  ]);

  assert.deepEqual(inventory, [
    { id: 'alpha', lastAppliedSeq: 41 },
    { id: '9', lastAppliedSeq: 0 },
    { id: 'unset', lastAppliedSeq: 0 },
  ]);
  assert.deepEqual(Object.keys(inventory[0]), ['id', 'lastAppliedSeq']);
});

test('a restart notice, a 1012/1001 close, and a plain close are told apart', () => {
  let clock = 1_010_000;
  const transport = createSessionTransportState({ now: () => clock, random: () => 0.5 });
  transport.transition({ type: 'connect' });
  transport.transition({ type: 'hello-accepted' });

  const noticed = transport.transition({ type: 'server-restarting' });
  assert.equal(noticed.reason, TransportReason.PLANNED_RESTART);
  assert.equal(noticed.since, 1_010_000, 'the first not-READY instant of the episode');
  assert.equal(noticed.graceUntil, noticed.since, 'a planned restart is named at once -- no grace');

  // The socket then closes. The notice already named the cause, so the close must not downgrade it
  // to an unannounced drop (nor move `since`).
  clock = 1_012_500;
  const closed = transport.transition({ type: 'socket-closed', code: 1006 });
  assert.equal(closed.reason, TransportReason.PLANNED_RESTART, 'the notice already named the cause');
  assert.equal(closed.since, 1_010_000, 'the episode keeps its first not-READY instant');
  assert.equal(closed.graceUntil, 1_010_000);

  // A 1001/1012 close with no notice is the in-band half of the same fact (RFC 6455 section 7.4.1).
  for (const code of [1001, 1012]) {
    const byCode = createSessionTransportState({ now: () => clock, random: () => 0.5 });
    byCode.transition({ type: 'connect' });
    byCode.transition({ type: 'hello-accepted' });
    const snap = byCode.transition({ type: 'socket-closed', code });
    assert.equal(snap.reason, TransportReason.PLANNED_RESTART, `close ${code} is a planned restart`);
    assert.equal(snap.graceUntil, snap.since);
  }

  // A plain close is an unannounced drop: the silent 1,000 ms before anything is shown.
  const dropped = createSessionTransportState({ now: () => clock, random: () => 0.5 });
  dropped.transition({ type: 'connect' });
  dropped.transition({ type: 'hello-accepted' });
  const lost = dropped.transition({ type: 'socket-closed' });
  assert.equal(lost.reason, TransportReason.CONNECTION_LOST);
  assert.equal(lost.graceUntil, lost.since + 1_000, 'the short-drop grace is exactly one second');

  // READY ends the episode: the next drop starts a fresh one rather than inheriting the old reason.
  dropped.transition({ type: 'connect' });
  clock = 1_020_000;
  dropped.transition({ type: 'hello-accepted' });
  assert.equal(dropped.snapshot().reason, TransportReason.NONE);
  assert.equal(dropped.snapshot().since, 0);
  assert.equal(dropped.snapshot().graceUntil, 0);
});

test('the overlay text names the cause, counts the grace, and notes a slow restart', () => {
  const snap = (reason, since) => ({
    state: TransportState.DISCONNECTED, reason, since,
    graceUntil: reason === TransportReason.CONNECTION_LOST ? since + 1_000 : since,
  });
  const restart = snap(TransportReason.PLANNED_RESTART, 0);
  const lost = snap(TransportReason.CONNECTION_LOST, 0);

  assert.equal(transportOverlayText(restart, { machineName: 'box-a', now: 5_000 }),
    'box-a is restarting — back in a few seconds. Typing is paused; nothing typed now is sent.');
  assert.equal(transportOverlayText(restart, { machineName: 'box-a', now: 31_000, heldChars: 4 }),
    'box-a is restarting — back in a few seconds. Typing is paused; nothing typed now is sent. '
    + 'Taking longer than usual (31 s).');
  assert.match(transportOverlayText(restart, { now: 5_000 }), /^CTM is restarting — /,
    'with no machine name the local server is named');

  assert.equal(transportOverlayText(lost, { now: 5_000 }),
    'Connection lost — reconnecting… Typing is paused; nothing was sent.');
  assert.equal(transportOverlayText(lost, { now: 5_000, heldChars: 3 }),
    'Connection lost — reconnecting… Typing is paused; your last 3 characters were not sent.');
  assert.equal(transportOverlayText(lost, { now: 31_000, heldChars: 3 }),
    'Connection lost — reconnecting… Typing is paused; your last 3 characters were not sent. '
    + 'Taking longer than usual (31 s).');

  // The words the overlay has always used, for a page that is simply connecting.
  assert.equal(transportOverlayText({ state: TransportState.CONNECTING, reason: TransportReason.NONE, since: 0, graceUntil: 0 }, { now: 5_000 }), 'Connecting…');
  assert.equal(transportOverlayText({ state: TransportState.DISCONNECTED, reason: TransportReason.NONE, since: 0, graceUntil: 0 }, { now: 5_000 }), 'Reconnecting…');
});

test('the same minimal API is available through the browser UMD export', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'js', 'session-transport-state.js'),
    'utf8',
  );
  const sandbox = {};
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { filename: 'session-transport-state.js' });

  assert.equal(typeof sandbox.CtmSessionTransportState.createSessionTransportState, 'function');
  assert.equal(typeof sandbox.CtmSessionTransportState.transportBackoffDelayMs, 'function');
  assert.equal(typeof sandbox.CtmSessionTransportState.serializeSessionInventory, 'function');
});

// The overlay's whole decision -- the grace, the 600 ms floor keyed to a
// connection-lost presentation, and the words -- is one pure function, so it is pinned here rather
// than in a browser-only renderer.
function transportSnapshot(fields) {
  const value = {
    state: TransportState.CONNECTING,
    reason: TransportReason.NONE,
    since: 0,
    graceUntil: 0,
    ...fields,
  };
  return value;
}

test('an unannounced drop is silent inside its 1 s grace, then shows the text', () => {
  const lost = transportSnapshot({
    state: TransportState.CONNECTING,
    reason: TransportReason.CONNECTION_LOST,
    since: 10_000,
    graceUntil: 11_000,
  });

  const silent = transportOverlayPresentation(lost, { now: 10_100 });
  assert.equal(silent.hidden, true, 'nothing is shown inside the grace');
  assert.equal(silent.text, '');
  assert.equal(silent.floor, false);
  assert.equal(silent.presentation, 'transport');
  assert.equal(silent.repaintAt, 11_000, 'the grace end is when the decision changes');

  const shown = transportOverlayPresentation(lost, { now: 11_000 });
  assert.equal(shown.hidden, false, 'the grace ended with the transport still away');
  assert.equal(shown.text, 'Connection lost — reconnecting… Typing is paused; nothing was sent.');
  assert.equal(shown.shownAt, 11_000, 'the latch starts at the instant the overlay went up');
  assert.equal(shown.shownCause, TransportReason.CONNECTION_LOST);
  assert.equal(shown.repaintAt, 11_600, 'the floor releases 600 ms after it went up');

  const withHeld = transportOverlayPresentation(lost, { now: 11_000, heldChars: 3 });
  assert.equal(withHeld.text,
    'Connection lost — reconnecting… Typing is paused; your last 3 characters were not sent.');
});

test('a 600 ms floor keeps a shown connection-lost overlay up across a quick reconnect', () => {
  const ready = transportSnapshot({ state: TransportState.READY, reason: TransportReason.NONE });

  const floored = transportOverlayPresentation(ready, {
    now: 11_100, shownAt: 11_000, shownCause: TransportReason.CONNECTION_LOST,
  });
  assert.equal(floored.floor, true, '100 ms after the overlay went up');
  assert.equal(floored.hidden, false, 'READY inside the floor must not hide it');
  assert.equal(floored.presentation, 'transport', 'the floor keeps the transport presentation');
  assert.equal(floored.shownAt, 11_000, 'the latch instant survives the floor');
  assert.equal(floored.repaintAt, 11_600);
  assert.equal(floored.text, 'Connection lost — reconnecting… Typing is paused; nothing was sent.',
    'the floored overlay keeps the words it was showing instead of swapping to the connecting line');

  const released = transportOverlayPresentation(ready, {
    now: 11_600, shownAt: 11_000, shownCause: TransportReason.CONNECTION_LOST,
  });
  assert.equal(released.floor, false);
  assert.equal(released.hidden, true);
  assert.equal(released.text, '');
  assert.equal(released.presentation, 'hidden');
  assert.equal(released.shownAt, 0, 'the latch is released with the episode');
  assert.equal(released.shownCause, null);
});

test('the floored overlay never prints an elapsed derived from a zeroed `since`', () => {
  // Regression (found browser-verifying on a dev instance): the floor keeps the LATCHED words
  // while the live snapshot is already READY, whose `since` is 0. `snapshot`'s transport fields are
  // non-enumerable accessors, so the spread that rebuilt those words dropped them -- and
  // `appendSlowRestartNote` read `since` as 0 (the epoch), painting "Taking longer than usual
  // (1795062002 s)" for the whole 600 ms floor. The latched instant must travel with the words.
  const ready = transportSnapshot({ state: TransportState.READY, reason: TransportReason.NONE, since: 0 });
  const floored = transportOverlayPresentation(ready, {
    now: 11_100, shownAt: 11_000, shownCause: TransportReason.CONNECTION_LOST, heldChars: 3,
  });
  assert.equal(floored.floor, true);
  assert.equal(floored.text,
    'Connection lost — reconnecting… Typing is paused; your last 3 characters were not sent.',
    'a floor at most 600 ms old can never have outlived the 30 s slow-restart threshold');
  assert.doesNotMatch(floored.text, /Taking longer than usual/);

  // The note still arrives on its own clock through the unfloored path, measured from the episode's
  // real start -- so nothing above has disabled the "no longer a few seconds" wording.
  const lost = transportSnapshot({
    state: TransportState.DISCONNECTED, reason: TransportReason.CONNECTION_LOST,
    since: 10_000, graceUntil: 11_000,
  });
  assert.equal(transportOverlayPresentation(lost, { now: 41_000 }).text,
    'Connection lost — reconnecting… Typing is paused; nothing was sent. Taking longer than usual (31 s).');
});

test('a planned restart has no grace and is shown immediately', () => {
  const restart = transportSnapshot({
    reason: TransportReason.PLANNED_RESTART,
    since: 20_000,
    graceUntil: 20_000,
  });

  const atOnce = transportOverlayPresentation(restart, { now: 20_000, machineName: 'box-a' });
  assert.equal(atOnce.hidden, false, 'shows from the instant of the notice');
  assert.equal(atOnce.text,
    'box-a is restarting — back in a few seconds. Typing is paused; nothing typed now is sent.');
  assert.equal(atOnce.shownAt, 20_000);
  assert.equal(atOnce.shownCause, TransportReason.PLANNED_RESTART);

  // A planned restart is never floored, so a READY inside 600 ms still clears the overlay.
  const settled = transportOverlayPresentation(transportSnapshot({ state: TransportState.READY }), {
    now: 20_100, shownAt: 20_000, shownCause: TransportReason.PLANNED_RESTART,
  });
  assert.equal(settled.floor, false);
  assert.equal(settled.hidden, true);
  assert.equal(settled.text, '');
});

test('READY clears the latch, and a device-blocked repair hides the transport presentation', () => {
  const ready = transportSnapshot({ state: TransportState.READY, reason: TransportReason.NONE });
  const cleared = transportOverlayPresentation(ready, { now: 30_000 });
  assert.equal(cleared.hidden, true);
  assert.equal(cleared.text, '');
  assert.equal(cleared.shownAt, 0);
  assert.equal(cleared.shownCause, null);
  assert.equal(cleared.repaintAt, 0, 'nothing to repaint once the transport is settled');

  const connecting = transportOverlayPresentation(
    transportSnapshot({ state: TransportState.CONNECTING, reason: TransportReason.NONE }), { now: 30_000 });
  assert.equal(connecting.hidden, false, 'a plain connect still shows the connecting presentation');
  assert.equal(connecting.text, 'Connecting…');

  const blocked = transportOverlayPresentation(connecting && transportSnapshot({
    state: TransportState.CONNECTING,
    reason: TransportReason.CONNECTION_LOST,
    since: 30_000,
    graceUntil: 31_000,
  }), { now: 30_500, blocked: true });
  assert.equal(blocked.hidden, true, 'a device-repair presentation owns the overlay');
  assert.equal(blocked.presentation, 'auth-required');
  assert.equal(blocked.text, '');
});

test('a nameless peer meta names a machine, never the raw id', () => {
  globalThis.CTMMachineLabel = require('../public/js/core/machine-owner-label');
  try {
    const restart = {
      state: TransportState.DISCONNECTED, reason: TransportReason.PLANNED_RESTART, since: 0, graceUntil: 0,
    };
    const text = transportOverlayText(restart, { machineName: { machine: 'ctm-peer-host-3456' }, now: 5_000 });
    assert.equal(text,
      'another machine is restarting — back in a few seconds. Typing is paused; nothing typed now is sent.');
    assert.equal(text.includes('ctm-peer-host-3456'), false, 'the raw id is never spoken');
    assert.equal(globalThis.CTMMachineLabel.looksLikeMachineId(text), false);
  } finally {
    delete globalThis.CTMMachineLabel;
  }
});

test('the page presenter holds the latch across calls and reads the clock it is given', () => {
  let now = 40_000;
  const presenter = createTransportOverlayPresenter({ now: () => now, machineName: () => 'box-a' });
  const lost = transportSnapshot({
    reason: TransportReason.CONNECTION_LOST,
    since: 40_000,
    graceUntil: 41_000,
  });

  assert.equal(presenter.present(lost, { heldChars: 0 }).hidden, true, 'still inside the grace');
  now = 41_000;
  const shown = presenter.present(lost, { heldChars: 2 });
  assert.equal(shown.hidden, false);
  assert.equal(shown.text,
    'Connection lost — reconnecting… Typing is paused; your last 2 characters were not sent.');
  assert.deepEqual(presenter.latch(), { shownAt: 41_000, shownCause: TransportReason.CONNECTION_LOST });

  now = 41_100;
  const ready = transportSnapshot({ state: TransportState.READY, reason: TransportReason.NONE });
  assert.equal(presenter.present(ready).floor, true, 'the floor is remembered across calls');
  now = 41_600;
  const released = presenter.present(ready);
  assert.equal(released.hidden, true);
  assert.deepEqual(presenter.latch(), { shownAt: 0, shownCause: null });
});
