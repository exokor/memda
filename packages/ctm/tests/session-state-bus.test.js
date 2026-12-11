'use strict';
// The bus is the user-hook fan-out, fed one call per ledger transition.
// It owns no debounce and no verdict: same-state calls are no-ops, every real change emits once.
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { SessionStateBus, VALID_STATES } = require('../lib/session-state-bus');

function captureStateChanges(bus) {
  const events = [];
  bus.on('statechange', e => events.push(e));
  return events;
}

describe('SessionStateBus — ledger-fed fan-out', () => {
  test('states are idle | busy | waiting_input and the bus has no verdict readers or debounce', () => {
    assert.deepStrictEqual([...VALID_STATES].sort(), ['busy', 'idle', 'waiting_input']);
    const bus = new SessionStateBus();
    for (const gone of ['onOutput', 'onApprovalDetected', 'onApprovalResolved', 'clearWaitingInput',
      'getState', 'getSnapshot', 'setDefaultDebounce', 'setProviderDebounce', 'setSessionDebounce', 'getDebounceFor']) {
      assert.strictEqual(bus[gone], undefined, `${gone} must not exist`);
    }
  });

  test('setState emits one statechange per real transition, in order', () => {
    const bus = new SessionStateBus();
    const events = captureStateChanges(bus);
    bus.register('s1', 'claude-code');
    bus.setState('s1', 'busy');
    bus.setState('s1', 'waiting_input');
    bus.setState('s1', 'busy');
    bus.setState('s1', 'idle');
    assert.deepStrictEqual(events.map(e => `${e.oldState}->${e.newState}`),
      ['idle->busy', 'busy->waiting_input', 'waiting_input->busy', 'busy->idle']);
    assert.strictEqual(events[0].providerId, 'claude-code');
    assert.strictEqual(events[0].sessionId, 's1');
  });

  test('a repeated state never re-fires (no double fire)', () => {
    const bus = new SessionStateBus();
    const events = captureStateChanges(bus);
    bus.register('s1');
    bus.setState('s1', 'busy');
    bus.setState('s1', 'busy');
    bus.setState('s1', 'busy');
    assert.strictEqual(events.length, 1);
  });

  test('the registered baseline is idle: setState idle on a fresh session is silent', () => {
    const bus = new SessionStateBus();
    const events = captureStateChanges(bus);
    bus.register('s1');
    bus.setState('s1', 'idle');
    assert.strictEqual(events.length, 0);
  });

  test('an unregistered session is baselined idle on first setState', () => {
    const bus = new SessionStateBus();
    const events = captureStateChanges(bus);
    bus.setState('ghost', 'waiting_input', { providerId: 'codex' });
    assert.deepStrictEqual(events.map(e => [e.oldState, e.newState, e.providerId]), [['idle', 'waiting_input', 'codex']]);
  });

  test('invalid states are ignored', () => {
    const bus = new SessionStateBus();
    const events = captureStateChanges(bus);
    bus.register('s1');
    bus.setState('s1', 'stalled');
    bus.setState('s1', '');
    assert.strictEqual(events.length, 0);
  });

  test('reset forgets the session: the next transition starts from the idle baseline again', () => {
    const bus = new SessionStateBus();
    const events = captureStateChanges(bus);
    bus.register('s1');
    bus.setState('s1', 'busy');
    bus.reset('s1');
    assert.strictEqual(bus._size(), 0);
    bus.setState('s1', 'busy');
    assert.deepStrictEqual(events.map(e => `${e.oldState}->${e.newState}`), ['idle->busy', 'idle->busy']);
  });
});
