'use strict';

const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const test = require('node:test');

const {
  createPtyStartupReservation,
  ptyStartupCommitComplete,
} = require('../lib/pty-startup-reservation');

function fakePty() {
  const events = new EventEmitter();
  return {
    events,
    onData(listener) {
      events.on('data', listener);
      return { dispose: () => events.off('data', listener) };
    },
    onExit(listener) {
      events.on('exit', listener);
      return { dispose: () => events.off('exit', listener) };
    },
  };
}

test('reserves data and exit ownership before full session setup commits', async () => {
  const pty = fakePty();
  const reservation = createPtyStartupReservation(pty, { maxBufferedBytes: 64 });
  assert.equal(pty.events.listenerCount('data'), 1);
  assert.equal(pty.events.listenerCount('exit'), 1);

  pty.events.emit('data', 'first');
  pty.events.emit('data', '-second');
  pty.events.emit('exit', { exitCode: 7, signal: null });

  const delivered = [];
  const exits = [];
  const result = reservation.attach({
    onData: (chunk) => delivered.push(chunk),
    onExit: (event) => exits.push(event),
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(delivered, ['first', '-second']);
  assert.deepEqual(exits, [{ exitCode: 7, signal: null }]);
  assert.deepEqual(result, { bufferedBytes: 12, earlyExit: true });

  pty.events.emit('data', '-live');
  pty.events.emit('exit', { exitCode: 8, signal: null });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(delivered, ['first', '-second', '-live']);
  assert.equal(exits.length, 1, 'a PTY lifecycle has one terminal exit');
});

test('buffer overflow fails closed instead of silently losing provider output', () => {
  const pty = fakePty();
  const reservation = createPtyStartupReservation(pty, { maxBufferedBytes: 5 });
  pty.events.emit('data', '123');
  pty.events.emit('data', '456');

  assert.throws(
    () => reservation.attach({ onData() {}, onExit() {} }),
    (error) => error?.code === 'PTY_STARTUP_BUFFER_OVERFLOW',
  );
});

test('abort releases provisional listeners and discards buffered events', () => {
  const pty = fakePty();
  const reservation = createPtyStartupReservation(pty);
  pty.events.emit('data', 'buffered');

  assert.equal(reservation.abort(), true);
  assert.equal(reservation.abort(), false);
  assert.equal(pty.events.listenerCount('data'), 0);
  assert.equal(pty.events.listenerCount('exit'), 0);
  assert.throws(
    () => reservation.attach({ onData() {}, onExit() {} }),
    (error) => error?.code === 'PTY_STARTUP_RESERVATION_ABORTED',
  );
});

test('attach validates handlers and can commit only once', () => {
  const pty = fakePty();
  const reservation = createPtyStartupReservation(pty);
  assert.throws(
    () => reservation.attach({ onData() {} }),
    (error) => error?.code === 'PTY_STARTUP_HANDLER_INVALID',
  );
  reservation.attach({ onData() {}, onExit() {} });
  assert.throws(
    () => reservation.attach({ onData() {}, onExit() {} }),
    (error) => error?.code === 'PTY_STARTUP_RESERVATION_ATTACHED',
  );
});

test('a live-map object is not committed until the exact PTY owns full handlers', () => {
  const pty = {};
  const session = { ptyProcess: pty, _ptyLifecycleAttached: true };
  const attempt = { ptyProcess: pty, attached: true };
  assert.equal(ptyStartupCommitComplete(session, attempt), true);
  assert.equal(ptyStartupCommitComplete({ ...session, _ptyLifecycleAttached: false }, attempt), false);
  assert.equal(ptyStartupCommitComplete(session, { ...attempt, attached: false }), false);
  assert.equal(ptyStartupCommitComplete(session, { ...attempt, ptyProcess: {} }), false);
  assert.equal(ptyStartupCommitComplete(null, attempt), false);
});

test('getBufferedExitEvent reports frozen exit evidence captured at receipt', () => {
  const pty = fakePty();
  const reservation = createPtyStartupReservation(pty);
  assert.equal(reservation.getBufferedExitEvent(), null, 'nothing is buffered before the PTY exits');

  const event = {
    exitCode: 7,
    signal: null,
    exitSource: 'eof',
    spawnFailed: false,
    hostClosed: false,
    killTimedOut: false,
    carrier: 'session-host',
  };
  pty.events.emit('exit', event);

  const snapshot = reservation.getBufferedExitEvent();
  assert.notEqual(snapshot, null);
  assert.notEqual(snapshot, event, 'the getter never hands out the live event object');
  assert.equal(Object.isFrozen(snapshot), true);
  assert.deepEqual(snapshot, event, 'every field the PTY reported, with nothing inferred');
  assert.deepEqual(
    Object.keys(snapshot),
    Object.keys(event),
    'exactly the event own fields: no whitelist drop, no timestamp or status added',
  );

  assert.equal(reservation.getBufferedExitEvent(), snapshot, 'reading is idempotent and never consumes');
  assert.equal(reservation.status().earlyExit, true, 'the evidence does not change existing status');
  assert.equal(
    JSON.stringify(reservation.status()).includes('exitCode'),
    false,
    'status() stays the public DTO and never carries the exit event',
  );
});

test('a later mutation of the delivered event cannot rewrite the captured evidence', () => {
  const pty = fakePty();
  const reservation = createPtyStartupReservation(pty);
  const event = { exitCode: 7, signal: null, spawnFailed: false };
  pty.events.emit('exit', event);
  const snapshot = reservation.getBufferedExitEvent();

  event.exitCode = 0;
  event.signal = 'SIGKILL';
  event.exitSource = 'host-closed';
  event.spawnFailed = true;
  event.injected = 'forged';

  assert.deepEqual(snapshot, { exitCode: 7, signal: null, spawnFailed: false });
  assert.equal(Object.hasOwn(snapshot, 'injected'), false);
  assert.throws(() => { snapshot.exitCode = 0; }, TypeError);
  assert.throws(() => { delete snapshot.exitCode; }, TypeError);
  assert.equal(snapshot.exitCode, 7, 'the frozen snapshot cannot be edited into false provenance');
});

test('attach still replays the exact original event once and then clears the evidence', async () => {
  const pty = fakePty();
  const reservation = createPtyStartupReservation(pty, { maxBufferedBytes: 64 });
  const event = { exitCode: 3, signal: null, exitSource: 'eof', spawnFailed: false };
  pty.events.emit('data', 'early');
  pty.events.emit('exit', event);
  assert.notEqual(reservation.getBufferedExitEvent(), null);

  const delivered = [];
  const exits = [];
  const result = reservation.attach({
    onData: (chunk) => delivered.push(chunk),
    onExit: (exitEvent) => exits.push(exitEvent),
  });

  assert.equal(reservation.getBufferedExitEvent(), null, 'attach consumes the buffered evidence');
  assert.deepEqual(delivered, ['early'], 'buffered data replays synchronously, before the exit');
  assert.equal(exits.length, 0, 'the exit keeps its existing deferred delivery turn');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(exits.length, 1, 'a PTY lifecycle has one terminal exit');
  assert.equal(exits[0], event, 'replay keeps the original event identity, not the frozen copy');
  assert.deepEqual(result, { bufferedBytes: 5, earlyExit: true });
});

test('abort clears the evidence and never replays it', () => {
  const pty = fakePty();
  const reservation = createPtyStartupReservation(pty);
  pty.events.emit('exit', { exitCode: 4, signal: null });
  assert.notEqual(reservation.getBufferedExitEvent(), null);

  assert.equal(reservation.abort(), true);
  assert.equal(reservation.getBufferedExitEvent(), null, 'abort discards the evidence');
  assert.equal(pty.events.listenerCount('exit'), 0);

  pty.events.emit('exit', { exitCode: 5, signal: null });
  assert.equal(reservation.getBufferedExitEvent(), null, 'a late exit after abort is not evidence');
  assert.throws(
    () => reservation.attach({ onData() {}, onExit() {} }),
    (error) => error?.code === 'PTY_STARTUP_RESERVATION_ABORTED',
  );
});

test('a non-object exit event is never reshaped into evidence and still replays as before', async () => {
  const nullPty = fakePty();
  const nullReservation = createPtyStartupReservation(nullPty);
  nullPty.events.emit('exit', null);
  assert.equal(nullReservation.getBufferedExitEvent(), null, 'a null event is unknown, never inferred');

  const nullExits = [];
  const nullResult = nullReservation.attach({ onData() {}, onExit: (event) => nullExits.push(event) });
  assert.equal(nullResult.earlyExit, false, 'legacy replay behavior is unchanged');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(nullExits, []);

  const valuePty = fakePty();
  const valueReservation = createPtyStartupReservation(valuePty);
  valuePty.events.emit('exit', 'eof');
  assert.equal(valueReservation.getBufferedExitEvent(), null, 'a non-object event is never reshaped');

  const valueExits = [];
  const valueResult = valueReservation.attach({ onData() {}, onExit: (event) => valueExits.push(event) });
  assert.equal(valueResult.earlyExit, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(valueExits, ['eof'], 'legacy replay still hands over the original value');
});
