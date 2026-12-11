'use strict';

const { EventEmitter } = require('node:events');
const test = require('node:test');
const assert = require('node:assert/strict');

const { createCodingTurnSse } = require('../lib/coding-turn-sse');

class FakeResponse extends EventEmitter {
  constructor() {
    super();
    this.writableEnded = false;
    this.destroyed = false;
    this.writes = [];
    this.backpressured = false;
  }

  write(value) {
    this.writes.push(String(value));
    return !this.backpressured;
  }
}

test('coding-turn SSE switches to journal-only delivery after the browser disconnects', () => {
  const res = new FakeResponse();
  const stream = createCodingTurnSse(res, { keepaliveMs: 0 });
  assert.equal(stream.writeEvent({ type: 'started' }), true);
  res.destroyed = true;
  res.emit('close');
  assert.equal(stream.writeEvent({ type: 'progress' }), false);
  assert.equal(stream.isDead(), true);
  assert.equal(res.writes.length, 1);
  assert.equal(stream.snapshot().droppedAfterClose, 1);
});

test('coding-turn SSE counts backpressure without cancelling the coding run', () => {
  const res = new FakeResponse();
  res.backpressured = true;
  const stream = createCodingTurnSse(res, { keepaliveMs: 0 });
  assert.equal(stream.writeEvent({ type: 'progress' }), true);
  assert.equal(stream.snapshot().backpressureWrites, 1);
  assert.equal(stream.snapshot().writeFailures, 0);
  assert.equal(stream.isDead(), false);
  stream.close();
});
