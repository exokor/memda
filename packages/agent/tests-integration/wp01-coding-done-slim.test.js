'use strict';

// Endpoint tests load api-memda.js, whose DB ownership guards inspect this at
// module load. A CTM-launched shell may inherit the server role.
delete process.env.CTM_PROCESS_ROLE;

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const assert = require('node:assert/strict');

const { buildLargeCodingTurnResult } = require('../tests/fixtures/large-coding-turn-result');
const turnResultStore = require('../coding/turn-result-store');

const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-done-slim-'));
turnResultStore._resetForTest({ enabled: true, dataDir: testDataDir });
test.after(() => {
  turnResultStore._resetForTest({ enabled: false, dataDir: testDataDir });
  fs.rmSync(testDataDir, { recursive: true, force: true });
});

const SLIM_FIELDS = [
  'reply', 'output', 'messageId', 'model', 'provider', 'latencyMs',
  'latencyBreakdown', 'tokens', 'cost', 'completion', 'outcome',
  'runOutcome', 'changedFiles', 'codingRunId', 'sessionId', 'runtimeMode', 'resume',
  'remediation', 'stderr',
  // failure-truth fields mirrored at the
  // top level of the response alongside completion/outcome — see
  // coding-run-controller.js's SLIM_TURN_RESULT_FIELDS.
  'failureKind', 'failureDetail', 'finalAnswerAuthor', 'hasAnswer',
  // Outcome-first cutover: bounded typed terminal truth is part of the slim
  // browser receipt; full tool/output payloads remain behind resultRef.
  'finalizationResult', 'agentRun',
];

function parseSse(body) {
  const events = [];
  const pending = new Map();
  for (const frame of body.split('\n\n').filter(Boolean)) {
    const event = JSON.parse(frame.slice('data: '.length));
    if (event.type !== 'chunk') {
      events.push(event);
      continue;
    }
    const chunks = pending.get(event.id) || Array(event.total);
    chunks[event.seq] = event.payload;
    pending.set(event.id, chunks);
    if (chunks.filter((chunk) => chunk !== undefined).length === event.total) {
      events.push(JSON.parse(chunks.join('')));
      pending.delete(event.id);
    }
  }
  assert.equal(pending.size, 0, 'all chunked events must be complete');
  return events;
}

function callCodingTurn({
  stream,
  result,
  doneWriteMode = 'success',
  request = { message: 'fixture request' },
  useRealController = false,
}) {
  const { CodingRunController } = require('../coding/coding-run-controller');
  const original = CodingRunController.prototype.runTurn;
  if (!useRealController) CodingRunController.prototype.runTurn = async () => result;
  const api = require('../api-memda');
  const payload = JSON.stringify(request);
  const req = Readable.from([Buffer.from(payload)]);
  req.method = 'POST';
  req.headers = {
    'content-type': 'application/json',
    ...(stream ? { accept: 'text/event-stream' } : {}),
  };
  req.socket = { remoteAddress: '127.0.0.1' };
  const chunks = [];
  const res = new EventEmitter();
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.writeHead = function writeHead(status) { this.statusCode = status; this.headersSent = true; };
  res.setHeader = () => {};
  res.write = function write(chunk) {
    const text = String(chunk);
    chunks.push(text);
    if (text.includes('"type":"done"')) {
      if (doneWriteMode === 'throw') {
        this.destroyed = true;
        this.emit('close');
        throw new Error('done write failed');
      }
      if (doneWriteMode === 'backpressure') {
        setImmediate(() => this.emit('drain'));
        return false;
      }
    }
    return true;
  };
  const response = new Promise((resolve, reject) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve({ status: res.statusCode || 200, body: chunks.join('') });
    };
    res.once('close', finish);
    res.end = function end(chunk) {
      if (chunk) chunks.push(String(chunk));
      this.writableEnded = true;
      finish();
    };
    try {
      api.handleMemdaApi(req, res, new URL(`/api/memda/coding/turn${stream ? '?stream=1' : ''}`, 'http://localhost'));
    } catch (error) {
      reject(error);
    }
  });
  return response.finally(() => {
    if (!useRealController) CodingRunController.prototype.runTurn = original;
  });
}

test('large fixture exceeds 1.2 MiB and slim result is an exact whitelist under 64 KiB', () => {
  const { buildSlimTurnResult } = require('../coding/coding-run-controller');
  const full = buildLargeCodingTurnResult();
  assert.ok(Buffer.byteLength(JSON.stringify(full)) >= 1.2 * 1024 * 1024);
  const slim = buildSlimTurnResult(full);
  assert.deepEqual(Object.keys(slim), SLIM_FIELDS);
  assert.ok(Buffer.byteLength(JSON.stringify(slim)) < 64 * 1024);
  assert.equal(Object.hasOwn(slim, 'log'), false);
  assert.equal(Object.hasOwn(slim, 'toolCalls'), false);
  assert.equal(Object.hasOwn(slim, 'contextSnapshot'), false);
});

test('slim result carries failureKind/failureDetail/finalAnswerAuthor/hasAnswer for a failed turn', () => {
  const { buildSlimTurnResult } = require('../coding/coding-run-controller');
  const failed = buildLargeCodingTurnResult({
    completion: { status: 'failed', reason: 'provider_deadline', failureDetail: 'deadline hit', finalAnswerAuthor: 'model', hasAnswer: false },
    outcome: { status: 'failed', reason: 'provider_deadline', failureDetail: 'deadline hit', finalAnswerAuthor: 'model', hasAnswer: false },
    failureKind: 'provider_deadline',
    failureDetail: 'deadline hit',
    finalAnswerAuthor: 'model',
    hasAnswer: false,
  });
  const slim = buildSlimTurnResult(failed);
  assert.deepEqual(Object.keys(slim), SLIM_FIELDS);
  assert.equal(slim.failureKind, 'provider_deadline');
  assert.equal(slim.failureDetail, 'deadline hit');
  assert.equal(slim.finalAnswerAuthor, 'model');
  assert.equal(slim.hasAnswer, false);
  assert.equal(slim.completion.failureDetail, 'deadline hit');
});

test('streamed done defaults to slim data with a full-result reference', async () => {
  const previous = process.env.MEMDA_CODING_DONE_SLIM;
  delete process.env.MEMDA_CODING_DONE_SLIM;
  try {
    const result = buildLargeCodingTurnResult();
    const response = await callCodingTurn({ stream: true, result });
    const done = parseSse(response.body).find((event) => event.type === 'done');
    assert.ok(done, response.body);
    assert.deepEqual(Object.keys(done.data), SLIM_FIELDS);
    assert.deepEqual(done.resultRef, {
      codingRunId: result.codingRunId,
      resultBytes: Buffer.byteLength(JSON.stringify(result)),
    });
  } finally {
    if (previous === undefined) delete process.env.MEMDA_CODING_DONE_SLIM;
    else process.env.MEMDA_CODING_DONE_SLIM = previous;
  }
});

test('streamed /compact completes with a durable full-result reference', async () => {
  const codingRunId = 'umsg-streamed-compact';
  const response = await callCodingTurn({
    stream: true,
    useRealController: true,
    request: {
      message: '/compact',
      codingRunId,
      session_id: 'session-streamed-compact',
      contextMessages: [{ role: 'user', content: '/compact' }],
    },
  });
  const events = parseSse(response.body);
  const done = events.find((event) => event.type === 'done');

  assert.ok(done, response.body);
  assert.equal(events.some((event) => event.type === 'error'), false, response.body);
  assert.equal(done.data.codingRunId, codingRunId);
  assert.equal(done.resultRef.codingRunId, codingRunId);
});

test('full-result serialization failure does not prevent the slim streamed done', async () => {
  const result = buildLargeCodingTurnResult({ log: [] });
  result.log.push(result);
  const response = await callCodingTurn({ stream: true, result });
  const done = parseSse(response.body).find((event) => event.type === 'done');
  assert.ok(done, response.body);
  assert.equal(done.reply, result.reply);
  assert.equal(Object.hasOwn(done, 'resultRef'), false);
});

test('streamed done omits resultRef when refetch storage is disabled or result exceeds store capacity', async () => {
  const store = require('../coding/turn-result-store');
  try {
    for (const options of [{ enabled: false }, { enabled: true, maxBytes: 8 }]) {
      store._resetForTest({ ...options, dataDir: testDataDir });
      const result = buildLargeCodingTurnResult({ log: [] });
      const response = await callCodingTurn({ stream: true, result });
      const done = parseSse(response.body).find((event) => event.type === 'done');
      assert.ok(done, response.body);
      assert.equal(Object.hasOwn(done, 'resultRef'), false);
    }
  } finally {
    store._resetForTest({ enabled: true, dataDir: testDataDir });
  }
});

test('non-stream coding turn skips result storage and serializes the response once', async () => {
  const store = require('../coding/turn-result-store');
  const originalStore = store.storeTurnResult;
  let storeCalls = 0;
  let serializationCalls = 0;
  store.storeTurnResult = (...args) => { storeCalls += 1; return originalStore(...args); };
  const result = {
    codingRunId: 'non-stream-once',
    reply: 'full response',
    toJSON() {
      serializationCalls += 1;
      return { codingRunId: this.codingRunId, reply: this.reply };
    },
  };
  try {
    const response = await callCodingTurn({ stream: false, result });
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body).data, { codingRunId: 'non-stream-once', reply: 'full response' });
    assert.equal(storeCalls, 0);
    assert.equal(serializationCalls, 1);
  } finally {
    store.storeTurnResult = originalStore;
  }
});

test('flag off streams the full result while non-stream JSON remains full regardless of flag', async () => {
  const previous = process.env.MEMDA_CODING_DONE_SLIM;
  process.env.MEMDA_CODING_DONE_SLIM = '0';
  try {
    const result = buildLargeCodingTurnResult();
    const streamed = await callCodingTurn({ stream: true, result });
    const done = parseSse(streamed.body).find((event) => event.type === 'done');
    assert.ok(done, streamed.body);
    assert.deepEqual(done.data, result);
    process.env.MEMDA_CODING_DONE_SLIM = '1';
    const json = await callCodingTurn({ stream: false, result });
    assert.deepEqual(JSON.parse(json.body).data, result);
  } finally {
    if (previous === undefined) delete process.env.MEMDA_CODING_DONE_SLIM;
    else process.env.MEMDA_CODING_DONE_SLIM = previous;
  }
});

test('failed streamed done writes are reported with the coding run id', async () => {
  const telemetry = require('../telemetry');
  const original = telemetry.trackError;
  const reports = [];
  telemetry.trackError = (...args) => reports.push(args);
  try {
    const result = buildLargeCodingTurnResult({ log: [], toolCalls: [], contextSnapshot: null });
    await callCodingTurn({ stream: true, result, doneWriteMode: 'throw' });
    assert.equal(reports.length, 1);
    assert.ok(reports.some(([source, , context]) => (
      source === 'coding-turn-sse-done-write' && context?.codingRunId === result.codingRunId
    )));
  } finally {
    telemetry.trackError = original;
  }
});

test('streamed done backpressure is accepted without failed-write telemetry', async () => {
  const telemetry = require('../telemetry');
  const original = telemetry.trackError;
  const reports = [];
  telemetry.trackError = (...args) => reports.push(args);
  try {
    const result = buildLargeCodingTurnResult({ log: [], toolCalls: [], contextSnapshot: null });
    await callCodingTurn({ stream: true, result, doneWriteMode: 'backpressure' });
    assert.equal(reports.some(([source]) => source === 'coding-turn-sse-done-write'), false);
  } finally {
    telemetry.trackError = original;
  }
});
