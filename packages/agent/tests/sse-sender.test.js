'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

class BackpressuredResponse extends EventEmitter {
  constructor() {
    super();
    this.writableEnded = false;
    this.destroyed = false;
    this.writes = [];
    this.writeResults = [];
  }

  write(frame) {
    this.writes.push(String(frame));
    return this.writeResults.length > 0 ? this.writeResults.shift() : true;
  }
}

function parseFrame(frame) {
  return JSON.parse(frame.slice(frame.indexOf('data: ') + 'data: '.length, -2));
}

test('chat API re-exports the shared SSE sender contract', () => {
  const shared = require('../lib/sse-sender');
  const chatApi = require('../http/chat-api');
  assert.equal(chatApi.createSseSender, shared.createSseSender);
  assert.equal(chatApi.writeSseFrame, shared.writeSseFrame);
  assert.equal(chatApi.SSE_INLINE_MAX_BYTES, shared.SSE_INLINE_MAX_BYTES);
  assert.equal(chatApi.CHUNKING_ENABLED, shared.CHUNKING_ENABLED);
});

test('shared sender reports circular serialization abuse without throwing', () => {
  const telemetry = require('../telemetry');
  const original = telemetry.trackError;
  const reports = [];
  telemetry.trackError = (...args) => reports.push(args);
  try {
    const { createSseSender } = require('../lib/sse-sender');
    const circular = { type: 'abuse' };
    circular.self = circular;
    const ok = createSseSender({ write: () => true })(circular);
    assert.equal(ok, false);
    assert.equal(reports.length, 1);
    assert.equal(reports[0][0], 'chat-api-sse-serialize');
  } finally {
    telemetry.trackError = original;
  }
});

test('shared sender reports an undefined event without throwing', () => {
  const telemetry = require('../telemetry');
  const original = telemetry.trackError;
  const reports = [];
  telemetry.trackError = (...args) => reports.push(args);
  try {
    const { createSseSender } = require('../lib/sse-sender');
    assert.doesNotThrow(() => {
      assert.equal(createSseSender({ write: () => true })(undefined), false);
    });
    assert.equal(reports.length, 1);
    assert.equal(reports[0][0], 'chat-api-sse-serialize');
  } finally {
    telemetry.trackError = original;
  }
});

test('shared sender treats false frame writes as accepted backpressure metadata', () => {
  const telemetry = require('../telemetry');
  const original = telemetry.trackError;
  const reports = [];
  const frameResults = [];
  telemetry.trackError = (...args) => reports.push(args);
  try {
    const { createSseSender } = require('../lib/sse-sender');
    const send = createSseSender(
      { write: () => false },
      { onFrameWrite: (result) => frameResults.push(result) },
    );
    assert.equal(send({ type: 'progress' }), true);
    assert.equal(reports.length, 0);
    assert.deepEqual(frameResults.map(({ ok, threw, backpressure }) => ({ ok, threw, backpressure })), [
      { ok: true, threw: false, backpressure: true },
    ]);
  } finally {
    telemetry.trackError = original;
  }
});

test('shared sender stops after the first false write and resumes remaining frames on drain', async () => {
  const { createSseSender, SSE_INLINE_MAX_BYTES } = require('../lib/sse-sender');
  const res = new BackpressuredResponse();
  res.writeResults.push(false);
  const send = createSseSender(res);

  assert.equal(send({ type: 'large', payload: 'x'.repeat(SSE_INLINE_MAX_BYTES * 2) }), true);
  assert.equal(res.writes.length, 1);
  assert.equal(send.pending(), true);

  res.emit('drain');
  await send.flush();
  assert.ok(res.writes.length > 1);
  assert.equal(send.pending(), false);
});

test('events submitted while paused append in frame order without corruption', async () => {
  const { createSseSender, SSE_INLINE_MAX_BYTES } = require('../lib/sse-sender');
  const res = new BackpressuredResponse();
  res.writeResults.push(false);
  const send = createSseSender(res);
  const first = { type: 'first', payload: '😀'.repeat(SSE_INLINE_MAX_BYTES) };
  const second = { type: 'second', value: 2 };

  assert.equal(send(first), true);
  assert.equal(send(second), true);
  assert.equal(res.writes.length, 1);
  res.emit('drain');
  await send.flush();

  const parsed = res.writes.map(parseFrame);
  const firstChunks = parsed.filter((frame) => frame.type === 'chunk');
  assert.deepEqual(JSON.parse(firstChunks.map((frame) => frame.payload).join('')), first);
  assert.deepEqual(parsed.at(-1), second);
});

test('shared sender rejects queue overflow without partially appending the rejected event', async () => {
  const reports = [];
  const res = new BackpressuredResponse();
  res.writeResults.push(false);
  const { createSseSender } = require('../lib/sse-sender');
  const send = createSseSender(res, {
    maxQueuedBytes: 512,
    maxQueuedFrames: 2,
    onOverflow: (error, details) => reports.push({ error, details }),
    reportFailures: false,
  });

  assert.equal(send({ type: 'first' }), true);
  assert.equal(send({ type: 'queued' }), true);
  const before = send.pendingInfo();
  assert.equal(send({ type: 'rejected', payload: 'x'.repeat(1024) }), false);
  assert.deepEqual(send.pendingInfo(), before);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].error.code, 'MEMDA_SSE_QUEUE_OVERFLOW');

  res.emit('drain');
  await send.flush();
  assert.deepEqual(res.writes.map(parseFrame).map((event) => event.type), ['first', 'queued']);
});

test('shared sender enforces the queued frame cap independently of byte capacity', async () => {
  const res = new BackpressuredResponse();
  res.writeResults.push(false);
  const { createSseSender } = require('../lib/sse-sender');
  const send = createSseSender(res, {
    maxQueuedBytes: 1024 * 1024,
    maxQueuedFrames: 1,
    reportFailures: false,
  });

  assert.equal(send({ type: 'first' }), true);
  assert.equal(send({ type: 'queued' }), true);
  assert.equal(send({ type: 'rejected' }), false);
  assert.deepEqual(send.pendingInfo(), {
    frames: 1,
    bytes: Buffer.byteLength('data: {"type":"queued"}\n\n'),
  });

  res.emit('drain');
  await send.flush();
  assert.deepEqual(res.writes.map(parseFrame).map((event) => event.type), ['first', 'queued']);
});

test('response close clears queued frames and rejects pending flush waiters', async () => {
  const { createSseSender } = require('../lib/sse-sender');
  const res = new BackpressuredResponse();
  res.writeResults.push(false);
  const send = createSseSender(res);
  assert.equal(send({ type: 'first' }), true);
  assert.equal(send({ type: 'second' }), true);
  const flushed = send.flush();

  res.destroyed = true;
  res.emit('close');

  await assert.rejects(flushed, /closed/i);
  assert.deepEqual(send.pendingInfo(), { frames: 0, bytes: 0 });
  res.emit('drain');
  assert.equal(res.writes.length, 1);
});

test('shared sender stops a chunk loop after the first thrown write', () => {
  const telemetry = require('../telemetry');
  const original = telemetry.trackError;
  const reports = [];
  let writes = 0;
  telemetry.trackError = (...args) => reports.push(args);
  try {
    const { createSseSender, SSE_INLINE_MAX_BYTES } = require('../lib/sse-sender');
    const send = createSseSender({
      write() {
        writes += 1;
        throw new Error('closed socket');
      },
    });
    assert.equal(send({ payload: 'x'.repeat(SSE_INLINE_MAX_BYTES * 3) }), false);
    assert.equal(writes, 1);
    assert.equal(reports.filter(([source]) => source === 'chat-api-sse-write').length, 1);
  } finally {
    telemetry.trackError = original;
  }
});
