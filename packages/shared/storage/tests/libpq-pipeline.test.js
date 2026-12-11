'use strict';

const { EventEmitter } = require('node:events');
const test = require('node:test');
const assert = require('node:assert');

const {
  LibpqPipelinePool,
  normalizeLibpqValue,
} = require('../libpq-pipeline');
const {
  collectPipelineStatements,
  isPipelineSafeOp,
} = require('../pg-backend');

class FakePQ extends EventEmitter {
  static instances = [];

  static PIPELINE_OFF = 0;

  static PIPELINE_ON = 1;

  static PIPELINE_ABORTED = 2;

  constructor() {
    super();
    this.events = [];
    this.statuses = [];
    this.currentStatus = '';
    this.connected = false;
    FakePQ.instances.push(this);
  }

  connect(_url, cb) {
    this.connected = true;
    queueMicrotask(() => cb());
  }

  pipelineModeSupported() { return true; }

  serverVersion() { return 180004; }

  enterPipelineMode() {
    this.events.push('enter');
    return true;
  }

  exitPipelineMode() {
    this.events.push('exit');
    return true;
  }

  setNonBlocking() { return true; }

  sendQueryParams(text, values) {
    this.events.push({ type: 'send', text, values });
    this.statuses.push(text.includes('FAIL')
      ? 'PGRES_FATAL_ERROR'
      : 'PGRES_COMMAND_OK');
    return true;
  }

  pipelineSync() {
    this.events.push('sync');
    this.statuses.push('PGRES_PIPELINE_SYNC');
    return true;
  }

  flush() {
    this.events.push('flush');
    return 0;
  }

  startReader() {
    this.events.push('reader');
    queueMicrotask(() => this.emit('readable'));
  }

  stopReader() {
    this.events.push('stop-reader');
  }

  consumeInput() {
    this.events.push('consume');
    return true;
  }

  isBusy() { return false; }

  getResult() {
    this.events.push('result');
    if (!this.statuses.length) return false;
    this.currentStatus = this.statuses.shift();
    return true;
  }

  resultStatus() { return this.currentStatus; }

  resultErrorMessage() { return 'fixture pipeline failure'; }

  finish() {
    this.connected = false;
    this.events.push('finish');
  }
}

class PollOnlyPQ extends FakePQ {
  constructor() {
    super();
    this.busy = true;
  }

  startReader() {
    this.events.push('reader');
    setTimeout(() => { this.busy = false; }, 5);
  }

  isBusy() { return this.busy; }
}

test.beforeEach(() => {
  FakePQ.instances.length = 0;
});

test('libpq pipeline sends every statement before consuming results and uses one sync', async () => {
  const pipeline = new LibpqPipelinePool({
    url: 'postgresql://fixture/test',
    PQ: FakePQ,
    size: 1,
    timeoutMs: 1000,
  });

  await pipeline.execute([
    { text: 'INSERT INTO t(v) VALUES ($1)', values: ['one'] },
    { text: 'UPDATE t SET v = $1 WHERE v = $2', values: ['two', 'one'] },
    { text: 'DELETE FROM t WHERE v = $1', values: ['two'] },
  ]);

  const events = FakePQ.instances[0].events;
  const sendIndexes = events
    .map((event, index) => (event && event.type === 'send' ? index : -1))
    .filter((index) => index >= 0);
  const firstResult = events.indexOf('result');
  assert.equal(sendIndexes.length, 3);
  assert.ok(sendIndexes.every((index) => index < firstResult));
  assert.equal(events.filter((event) => event === 'sync').length, 1);
  assert.equal(events.filter((event) => event === 'flush').length, 1);

  await pipeline.close();
});

test('libpq pipeline rejects an atomic batch on the first server error', async () => {
  const pipeline = new LibpqPipelinePool({
    url: 'postgresql://fixture/test',
    PQ: FakePQ,
    size: 1,
    timeoutMs: 1000,
  });

  await assert.rejects(
    pipeline.execute([
      { text: 'INSERT INTO t(v) VALUES ($1)', values: ['one'] },
      { text: 'FAIL INSERT', values: [] },
      { text: 'INSERT INTO t(v) VALUES ($1)', values: ['three'] },
    ]),
    /fixture pipeline failure/,
  );
  assert.ok(FakePQ.instances[0].events.includes('finish'));
  await pipeline.close();
});

test('libpq pipeline polls when the native readable watcher misses a wakeup', async () => {
  const pipeline = new LibpqPipelinePool({
    url: 'postgresql://fixture/test',
    PQ: PollOnlyPQ,
    size: 1,
    timeoutMs: 1000,
  });
  await pipeline.execute([
    { text: 'INSERT INTO t(v) VALUES ($1)', values: ['one'] },
    { text: 'INSERT INTO t(v) VALUES ($1)', values: ['two'] },
  ]);
  assert.ok(FakePQ.instances[0].events.includes('result'));
  await pipeline.close();
});

test('libpq values use node-postgres-compatible text encoding', () => {
  assert.equal(normalizeLibpqValue(null), null);
  assert.equal(normalizeLibpqValue(42), '42');
  assert.equal(normalizeLibpqValue(true), 'true');
  assert.equal(normalizeLibpqValue(['a', 'b']), '{"a","b"}');
  assert.equal(normalizeLibpqValue({ a: 1 }), '{"a":1}');
  assert.equal(normalizeLibpqValue(Buffer.from([0xde, 0xad])), '\\xdead');
});

test('only audited single-statement handlers are collected for native pipelining', async () => {
  assert.equal(isPipelineSafeOp('setSetting'), true);
  assert.equal(isPipelineSafeOp('updateChain'), false);

  const statements = await collectPipelineStatements([
    { name: 'setSetting', args: ['pipeline.fixture', { ok: true }] },
    { name: 'upsertCheckpoint', args: ['pipeline-loop', { cursor: 3 }, '2026-07-29T00:00:00.000Z'] },
  ]);
  assert.equal(statements.length, 2);
  assert.match(statements[0].text, /INSERT INTO ctm\.settings/);
  assert.match(statements[1].text, /INSERT INTO memda\.loop_checkpoints/);

  await assert.rejects(
    collectPipelineStatements([{ name: 'updateChain', args: [1, { nodes: [], edges: [] }] }]),
    /not native-pipeline safe/,
  );
});
