'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { createCodingTurnSse } = require('../lib/coding-turn-sse');
const { SSE_INLINE_MAX_BYTES } = require('../lib/sse-sender');

function parseFrames(frames) {
  return frames.map((frame) => JSON.parse(frame.slice('data: '.length, -2)));
}

test('a 3 MiB coding event delegates to the shared sender and stays within the chunk cap plus envelope', () => {
  const frames = [];
  const res = {
    writableEnded: false,
    destroyed: false,
    write(frame) {
      frames.push(String(frame));
      return true;
    },
  };
  const stream = createCodingTurnSse(res, { keepaliveMs: 0 });
  const event = { type: 'progress', output: 'x'.repeat(3 * 1024 * 1024) };
  assert.equal(stream.writeEvent(event), true);
  const chunks = parseFrames(frames);
  assert.ok(chunks.length > 1);
  assert.ok(frames.every((frame) => Buffer.byteLength(frame) <= SSE_INLINE_MAX_BYTES + 256));
  assert.deepEqual(JSON.parse(chunks.map((chunk) => chunk.payload).join('')), event);
  assert.equal(stream.snapshot().eventsWritten, 1);
  assert.equal(stream.snapshot().writeFailures, 0);
});

test('a false response write is accepted as backpressure without failure telemetry', () => {
  const telemetry = require('../telemetry');
  const original = telemetry.trackError;
  const reports = [];
  telemetry.trackError = (...args) => reports.push(args);
  try {
    const res = {
      writableEnded: false,
      destroyed: false,
      write: () => false,
    };
    const stream = createCodingTurnSse(res, { keepaliveMs: 0 });
    assert.equal(stream.writeEvent({ type: 'progress' }), true);
    assert.equal(stream.isDead(), false);
    assert.equal(stream.snapshot().writeFailures, 0);
    assert.equal(stream.snapshot().backpressureWrites, 1);
    assert.equal(reports.some(([source]) => source === 'coding-turn-sse-write'), false);
    assert.equal(reports.some(([source]) => source === 'chat-api-sse-write'), false);
  } finally {
    telemetry.trackError = original;
  }
});

test('a thrown response write marks the stream dead, stops keepalive, and records a dropped failure', () => {
  const telemetry = require('../telemetry');
  const originalTrackError = telemetry.trackError;
  const reports = [];
  const originalSetInterval = global.setInterval;
  const originalClearInterval = global.clearInterval;
  const timer = { unref() {} };
  const cleared = [];
  global.setInterval = () => timer;
  global.clearInterval = (value) => cleared.push(value);
  telemetry.trackError = (...args) => reports.push(args);
  try {
    const res = {
      writableEnded: false,
      destroyed: false,
      write() { throw new Error('socket closed'); },
    };
    const stream = createCodingTurnSse(res, { keepaliveMs: 30_000 });
    assert.equal(stream.writeEvent({ type: 'progress' }), false);
    assert.equal(stream.isDead(), true);
    assert.deepEqual(cleared, [timer]);
    assert.deepEqual(stream.snapshot(), {
      eventsWritten: 0,
      keepalivesWritten: 0,
      backpressureWrites: 0,
      droppedAfterClose: 1,
      writeFailures: 1,
      streamDead: true,
    });
    assert.equal(reports.length, 1);
    assert.equal(reports[0][0], 'coding-turn-sse-write');
  } finally {
    telemetry.trackError = originalTrackError;
    global.setInterval = originalSetInterval;
    global.clearInterval = originalClearInterval;
  }
});

test('closing a backpressured done stream waits for drain before ending the response', async () => {
  class Response extends EventEmitter {
    constructor() {
      super();
      this.writableEnded = false;
      this.destroyed = false;
      this.writes = [];
      this.endCalls = 0;
      this.firstWrite = true;
    }

    write(frame) {
      this.writes.push(String(frame));
      if (this.firstWrite) {
        this.firstWrite = false;
        return false;
      }
      return true;
    }

    end() {
      this.endCalls += 1;
      this.writableEnded = true;
      this.emit('finish');
    }
  }

  const res = new Response();
  const stream = createCodingTurnSse(res, { keepaliveMs: 0 });
  const done = { type: 'done', reply: '😀'.repeat(SSE_INLINE_MAX_BYTES) };
  assert.equal(stream.writeEvent(done), true);
  assert.equal(res.writes.length, 1);

  const closed = stream.close();
  if (!stream.isDead()) res.end();
  assert.equal(res.endCalls, 0);

  res.emit('drain');
  await closed;
  assert.equal(res.endCalls, 1);
  const chunks = parseFrames(res.writes);
  assert.deepEqual(JSON.parse(chunks.map((chunk) => chunk.payload).join('')), done);
});
