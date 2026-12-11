const { describe, it } = require('node:test');
const assert = require('node:assert');
const { CodingEvents } = require('../tools/coding-events');

describe('CodingEvents', () => {
  it('should emit and receive events', () => {
    const bus = new CodingEvents();
    let received = null;
    bus.on('file.edited', (data) => { received = data; });
    bus.emit('file.edited', { filePath: '/a.js' });
    assert.deepStrictEqual(received, { filePath: '/a.js' });
  });

  it('should support multiple subscribers', () => {
    const bus = new CodingEvents();
    const results = [];
    bus.on('file.edited', () => results.push('a'));
    bus.on('file.edited', () => results.push('b'));
    bus.emit('file.edited', {});
    assert.deepStrictEqual(results, ['a', 'b']);
  });

  it('should isolate errors in listeners', () => {
    const bus = new CodingEvents();
    let secondCalled = false;
    bus.on('file.edited', () => { throw new Error('boom'); });
    bus.on('file.edited', () => { secondCalled = true; });
    bus.emit('file.edited', {});
    assert.strictEqual(secondCalled, true);
  });

  it('should clear all listeners', () => {
    const bus = new CodingEvents();
    let called = false;
    bus.on('file.edited', () => { called = true; });
    bus.clear();
    bus.emit('file.edited', {});
    assert.strictEqual(called, false);
  });

  it('should support all event types', () => {
    const bus = new CodingEvents();
    const events = ['file.edited', 'file.created', 'file.deleted', 'file.read', 'context.overflow'];
    for (const evt of events) {
      let received = false;
      bus.on(evt, () => { received = true; });
      bus.emit(evt, {});
      assert.strictEqual(received, true, `${evt} should be emittable`);
    }
  });

  it('should unsubscribe with off()', () => {
    const bus = new CodingEvents();
    let count = 0;
    const handler = () => { count++; };
    bus.on('file.edited', handler);
    bus.emit('file.edited', {});
    bus.off('file.edited', handler);
    bus.emit('file.edited', {});
    assert.strictEqual(count, 1);
  });
});
