'use strict';
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');

describe('EventBus', () => {
  let eventBus;

  beforeEach(() => {
    // Clear the require cache to get a fresh look, but the module is a singleton
    eventBus = require('../events/event-bus');
    eventBus.removeAllListeners();
  });

  afterEach(() => {
    eventBus.removeAllListeners();
  });

  it('is a singleton (require twice returns same instance)', () => {
    const bus1 = require('../events/event-bus');
    const bus2 = require('../events/event-bus');
    assert.strictEqual(bus1, bus2);
  });

  it('emitMessage fires "message" event with correct shape', (_, done) => {
    eventBus.on('message', (evt) => {
      assert.strictEqual(evt.channel, 'telegram');
      assert.strictEqual(evt.text, 'hello world');
      assert.strictEqual(evt.sender, 'U123');
      assert.strictEqual(typeof evt.ts, 'number');
      done();
    });
    eventBus.emitMessage('telegram', 'hello world', 'U123');
  });

  it('emitHighImportance fires "high_importance" event', (_, done) => {
    eventBus.on('high_importance', (evt) => {
      assert.strictEqual(evt.memoryId, 42);
      assert.strictEqual(evt.content, 'urgent item');
      assert.strictEqual(typeof evt.ts, 'number');
      done();
    });
    eventBus.emitHighImportance(42, 'urgent item');
  });

  it('emitWebhook fires "webhook" event', (_, done) => {
    eventBus.on('webhook', (evt) => {
      assert.strictEqual(evt.source, 'github');
      assert.deepStrictEqual(evt.payload, { action: 'opened' });
      assert.strictEqual(typeof evt.ts, 'number');
      done();
    });
    eventBus.emitWebhook('github', { action: 'opened' });
  });

  it('multiple listeners can subscribe to the same event', () => {
    let count = 0;
    eventBus.on('message', () => { count++; });
    eventBus.on('message', () => { count++; });
    eventBus.on('message', () => { count++; });
    eventBus.emitMessage('test', 'hi', 'user');
    assert.strictEqual(count, 3);
  });

  it('events include timestamp close to Date.now()', (_, done) => {
    const before = Date.now();
    eventBus.on('message', (evt) => {
      const after = Date.now();
      assert.ok(evt.ts >= before, 'timestamp should be >= time before emit');
      assert.ok(evt.ts <= after, 'timestamp should be <= time after emit');
      done();
    });
    eventBus.emitMessage('test', 'hi', 'user');
  });
});
