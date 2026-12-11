'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { handleCodingApi } = require('../http/coding-api');

test('steer HTTP preserves narrow durable request policy and ordinary routing', async (t) => {
  const { Readable } = require('node:stream');
  const modulePath = require.resolve('../coding/coding-run-controller');
  const actual = require('../coding/coding-run-controller');
  const calls = [];
  class ControllerFixture {
    async steerDurable(...args) { calls.push(['durable', ...args]); return { ok: true }; }
    steer(...args) { calls.push(['ordinary', ...args]); return { ok: true }; }
  }
  const oldExports = require.cache[modulePath].exports;
  const oldFlag = process.env.MEMDA_DURABLE_GOALS;
  t.after(() => {
    require.cache[modulePath].exports = oldExports;
    if (oldFlag === undefined) delete process.env.MEMDA_DURABLE_GOALS;
    else process.env.MEMDA_DURABLE_GOALS = oldFlag;
  });
  assert.equal(typeof actual.CodingRunController, 'function');
  require.cache[modulePath].exports = { ...actual, CodingRunController: ControllerFixture };
  process.env.MEMDA_DURABLE_GOALS = '1';
  async function invoke(input, raw = false) {
    const req = Readable.from([Buffer.from(raw ? input : JSON.stringify(input))]);
    req.method = 'POST';
    req.headers = {};
    return new Promise((resolve, reject) => {
      req.once('error', reject);
      const res = { writeHead(status) { this.status = status; }, end(body) { resolve({ status: this.status, body: JSON.parse(body) }); } };
      assert.equal(handleCodingApi(req, res, new URL('http://fixture.invalid/api/memda/coding/steer'), deps({})), true);
    });
  }
  const input = { codingRunId: 'runtime', ctmSessionId: 'tab', text: 'Inspect parser', source: 'interject', clientMessageId: 'client',
    requestId: 'wait', idempotencyKey: 'idem', codingIntent: { readOnly: true }, intent: { expectsChange: true }, mode: 'review', ignored: { arbitrary: true } };
  assert.equal((await invoke(input)).status, 200);
  assert.deepEqual(calls.shift(), ['durable', 'tab', 'Inspect parser', {
    source: 'interject', clientMessageId: 'client', requestId: 'wait', idempotencyKey: 'idem',
    codingIntent: input.codingIntent, intent: input.intent, mode: input.mode,
  }]);
  const ordinary = { ...input }; delete ordinary.ctmSessionId;
  assert.equal((await invoke(ordinary)).status, 200);
  assert.deepEqual(calls.shift(), ['ordinary', 'runtime', 'Inspect parser', { source: 'interject', clientMessageId: 'client' }]);
  assert.equal((await invoke({ ...input, source: 'approval_answer' })).status, 200);
  assert.equal(calls[0][3].source, 'approval_answer');
  assert.equal(calls.shift()[3].requestId, 'wait');
  for (const body of [{ text: 'missing run' }, { codingRunId: 'runtime', text: '' }]) {
    assert.equal((await invoke(body)).status, 400);
    assert.equal(calls.length, 0);
  }
  assert.equal((await invoke('{broken', true)).status, 400);
  assert.equal(calls.length, 0);
});

class ResponseRecorder extends EventEmitter {
  constructor(options = {}) {
    super();
    this.statusCode = 0;
    this.headers = {};
    this.body = '';
    this.writableEnded = Boolean(options.writableEnded);
    this.destroyed = Boolean(options.destroyed);
    this.headersSent = false;
    this.endError = options.endError;
    this.finishBeforeEndError = Boolean(options.finishBeforeEndError);
    this.finishAndCloseOnEnd = Boolean(options.finishAndCloseOnEnd);
    this.writeHeadError = options.writeHeadError;
  }

  writeHead(status, headers = {}) {
    if (this.writeHeadError) throw this.writeHeadError;
    this.statusCode = status;
    this.headers = headers;
    this.headersSent = true;
  }

  end(body = '') {
    if (this.finishBeforeEndError) this.emit('finish');
    if (this.endError) throw this.endError;
    this.body += body;
    this.writableEnded = true;
    if (this.finishAndCloseOnEnd) {
      this.emit('finish');
      this.emit('close');
    }
  }
}

function responseRecorder(options) {
  return new ResponseRecorder(options);
}

function requestRecorder() {
  const req = new EventEmitter();
  req.method = 'GET';
  req.headers = {};
  req.aborted = false;
  req.complete = true;
  req.destroyed = false;
  return req;
}

function nextTurn() {
  return new Promise((resolve) => setImmediate(resolve));
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function assertDeliveryListenersRemoved(req, res) {
  assert.equal(res.listenerCount('finish'), 0);
  assert.equal(res.listenerCount('close'), 0);
  assert.equal(res.listenerCount('error'), 0);
  assert.equal(req.listenerCount('aborted'), 0);
}

function deps(brain) {
  return {
    brain,
    crypto: require('node:crypto'),
    ensureBrainInit: () => true,
    foregroundContractModule: { getForegroundContract: () => null },
    _runCodingTurnDetached: async () => ({}),
    routeHandlers: { apiToken: 'test-token' },
    writeBrain: async () => ({}),
  };
}

test('GET turn snapshot returns canonical state by session and turn id', () => {
  const calls = [];
  const brain = {
    getTurnLedgerSnapshot(sessionId, turnId) {
      calls.push([sessionId, turnId]);
      return { sessionId, turnId, lastSeq: 9, state: 'completed' };
    },
  };
  const res = responseRecorder();
  const handled = handleCodingApi(
    { method: 'GET', headers: {} },
    res,
    new URL('http://localhost/api/memda/coding/turns/turn-1?session_id=session-1'),
    deps(brain),
  );

  assert.equal(handled, true);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(calls, [['session-1', 'turn-1']]);
  assert.deepEqual(JSON.parse(res.body), { data: { sessionId: 'session-1', turnId: 'turn-1', lastSeq: 9, state: 'completed' } });
});

test('GET turn events returns ordered cursor page and next sequence', () => {
  const brain = {
    listTurnLedgerEvents(sessionId, turnId, options) {
      assert.equal(sessionId, 'session-1');
      assert.equal(turnId, 'turn-1');
      assert.deepEqual(options, { afterSeq: 4, limit: 2 });
      return {
        events: [{ seq: 5, type: 'message.assistant.completed' }, { seq: 6, type: 'turn.completed' }],
        hasMore: false,
        nextSeq: 6,
      };
    },
  };
  const res = responseRecorder();
  const handled = handleCodingApi(
    { method: 'GET', headers: { 'last-event-id': '3' } },
    res,
    new URL('http://localhost/api/memda/coding/turns/turn-1/events?session_id=session-1&after=4&limit=2'),
    deps(brain),
  );

  assert.equal(handled, true);
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).data.nextSeq, 6);
});

test('all successful ledger reads acknowledge once only after finish through the served bound', async () => {
  const cases = [
    {
      name: 'sync events',
      url: '/api/memda/coding/turns/turn-1/events?session_id=session-1&after=4&limit=2',
      brain: { listTurnLedgerEvents: () => ({ events: [{ seq: 5 }], hasMore: false, nextSeq: 5 }) },
      servedSeq: 5,
    },
    {
      name: 'owner events',
      url: '/api/memda/coding/turns/turn-1/events?session_id=session-1&after=4&limit=2',
      brain: { listTurnLedgerEvents() {} },
      readBrain: async () => ({ events: [{ seq: 5 }], hasMore: false, nextSeq: 5 }),
      servedSeq: 5,
    },
    {
      name: 'sync snapshot',
      url: '/api/memda/coding/turns/turn-1?session_id=session-1',
      brain: { getTurnLedgerSnapshot: () => ({ lastSeq: 6, state: 'completed' }) },
      servedSeq: 6,
    },
    {
      name: 'owner snapshot',
      url: '/api/memda/coding/turns/turn-1?session_id=session-1',
      brain: { getTurnLedgerSnapshot() {} },
      readBrain: async () => ({ lastSeq: 6, state: 'completed' }),
      servedSeq: 6,
    },
  ];

  for (const item of cases) {
    const writes = [];
    const res = responseRecorder();
    const req = requestRecorder();
    handleCodingApi(req, res, new URL(`http://localhost${item.url}`), {
      ...deps(item.brain),
      ...(item.readBrain ? { readBrain: item.readBrain } : {}),
      writeBrain: async (method, args) => writes.push([method, args]),
    });
    await nextTurn();
    assert.deepEqual(writes, [], `${item.name} must not acknowledge before finish`);

    res.emit('finish');
    res.emit('close');
    res.emit('finish');
    await nextTurn();
    assert.deepEqual(writes, [[
      'acknowledgeTurnLedgerOutboxThrough',
      ['session-1', 'turn-1', item.servedSeq, 'transport'],
    ]], `${item.name} acknowledges exactly the served bound once`);
    assertDeliveryListenersRemoved(req, res);
  }
});

test('empty event pages do not acknowledge beyond their supplied cursor', async () => {
  const writes = [];
  const res = responseRecorder();
  handleCodingApi(requestRecorder(), res,
    new URL('http://localhost/api/memda/coding/turns/turn-1/events?session_id=session-1&after=4'), {
      ...deps({ listTurnLedgerEvents: () => ({ events: [], hasMore: false, nextSeq: 4 }) }),
      writeBrain: async (method, args) => writes.push([method, args]),
    });
  res.emit('finish');
  await nextTurn();
  assert.deepEqual(writes, [[
    'acknowledgeTurnLedgerOutboxThrough',
    ['session-1', 'turn-1', 4, 'transport'],
  ]]);
});

test('early response terminal signals veto acknowledgement permanently', async () => {
  for (const terminalEvent of ['close', 'error']) {
    const writes = [];
    const res = responseRecorder();
    const req = requestRecorder();
    handleCodingApi(req, res,
      new URL('http://localhost/api/memda/coding/turns/turn-1/events?session_id=session-1'), {
        ...deps({ listTurnLedgerEvents: () => ({ events: [{ seq: 5 }], nextSeq: 5 }) }),
        writeBrain: async (...args) => writes.push(args),
      });
    res.emit(terminalEvent, new Error('transport closed'));
    res.emit('finish');
    await nextTurn();
    assert.deepEqual(writes, [], `${terminalEvent} before finish vetoes acknowledgement`);
    assertDeliveryListenersRemoved(req, res);
  }
});

test('request abort and failed response serialization or writes do not acknowledge', async () => {
  const requestWrites = [];
  const req = requestRecorder();
  const res = responseRecorder();
  handleCodingApi(req, res,
    new URL('http://localhost/api/memda/coding/turns/turn-1/events?session_id=session-1'), {
      ...deps({ listTurnLedgerEvents: () => ({ events: [{ seq: 5 }], nextSeq: 5 }) }),
      writeBrain: async (...args) => requestWrites.push(args),
    });
  req.aborted = true;
  req.emit('aborted');
  res.emit('finish');
  await nextTurn();
  assert.deepEqual(requestWrites, []);
  assertDeliveryListenersRemoved(req, res);

  const circular = {};
  circular.circular = circular;
  const serializationWrites = [];
  const serializationReq = requestRecorder();
  const serializationRes = responseRecorder();
  assert.throws(() => handleCodingApi(serializationReq, serializationRes,
    new URL('http://localhost/api/memda/coding/turns/turn-1/events?session_id=session-1'), {
      ...deps({ listTurnLedgerEvents: () => circular }),
      writeBrain: async (...args) => serializationWrites.push(args),
    }));
  await nextTurn();
  assert.deepEqual(serializationWrites, []);
  assertDeliveryListenersRemoved(serializationReq, serializationRes);

  const writeHeadWrites = [];
  const writeHeadReq = requestRecorder();
  const writeHeadRes = responseRecorder({
    writeHeadError: new Error('writeHead failed'),
  });
  assert.throws(() => handleCodingApi(writeHeadReq, writeHeadRes,
    new URL('http://localhost/api/memda/coding/turns/turn-1/events?session_id=session-1'), {
    ...deps({ listTurnLedgerEvents: () => ({ events: [{ seq: 5 }], nextSeq: 5 }) }),
    writeBrain: async (...args) => writeHeadWrites.push(args),
  }));
  await nextTurn();
  assert.deepEqual(writeHeadWrites, []);
  assertDeliveryListenersRemoved(writeHeadReq, writeHeadRes);

  const endWrites = [];
  const endReq = requestRecorder();
  const endRes = responseRecorder({
    endError: new Error('end failed'),
    finishBeforeEndError: true,
  });
  assert.throws(() => handleCodingApi(endReq, endRes,
    new URL('http://localhost/api/memda/coding/turns/turn-1/events?session_id=session-1'), {
    ...deps({ listTurnLedgerEvents: () => ({ events: [{ seq: 5 }], nextSeq: 5 }) }),
    writeBrain: async (...args) => endWrites.push(args),
  }));
  await nextTurn();
  assert.deepEqual(endWrites, []);
  assertDeliveryListenersRemoved(endReq, endRes);
});

test('destroyed complete requests deliver, destroyed incomplete requests are refused', async () => {
  const deliveredWrites = [];
  const deliveredReq = requestRecorder();
  deliveredReq.destroyed = true;
  deliveredReq.complete = true;
  const deliveredRes = responseRecorder();
  handleCodingApi(deliveredReq, deliveredRes,
    new URL('http://localhost/api/memda/coding/turns/turn-1/events?session_id=session-1'), {
      ...deps({ listTurnLedgerEvents: () => ({ events: [{ seq: 5 }], nextSeq: 5 }) }),
      writeBrain: async (...args) => deliveredWrites.push(args),
    });
  assert.equal(deliveredRes.statusCode, 200);
  deliveredRes.emit('finish');
  await nextTurn();
  assert.equal(deliveredWrites.length, 1);

  const refusedWrites = [];
  const refusedReq = requestRecorder();
  refusedReq.destroyed = true;
  refusedReq.complete = false;
  const refusedRes = responseRecorder();
  handleCodingApi(refusedReq, refusedRes,
    new URL('http://localhost/api/memda/coding/turns/turn-1/events?session_id=session-1'), {
      ...deps({ listTurnLedgerEvents: () => ({ events: [{ seq: 5 }], nextSeq: 5 }) }),
      writeBrain: async (...args) => refusedWrites.push(args),
    });
  await nextTurn();
  assert.equal(refusedRes.statusCode, 0);
  assert.deepEqual(refusedWrites, []);
});

test('synchronous finish then normal close inside end acknowledges once after return', async () => {
  const writes = [];
  const req = requestRecorder();
  const res = responseRecorder({ finishAndCloseOnEnd: true });
  handleCodingApi(req, res,
    new URL('http://localhost/api/memda/coding/turns/turn-1/events?session_id=session-1'), {
      ...deps({ listTurnLedgerEvents: () => ({ events: [{ seq: 5 }], nextSeq: 5 }) }),
      writeBrain: async (...args) => writes.push(args),
    });
  await nextTurn();
  assert.equal(res.statusCode, 200);
  assert.equal(writes.length, 1);
  assertDeliveryListenersRemoved(req, res);
});

test('already ended or destroyed ledger responses do not write or acknowledge', async () => {
  for (const options of [{ writableEnded: true }, { destroyed: true }]) {
    const writes = [];
    const res = responseRecorder(options);
    handleCodingApi(requestRecorder(), res,
      new URL('http://localhost/api/memda/coding/turns/turn-1/events?session_id=session-1'), {
        ...deps({ listTurnLedgerEvents: () => ({ events: [{ seq: 5 }], nextSeq: 5 }) }),
        writeBrain: async (...args) => writes.push(args),
      });
    await nextTurn();
    assert.equal(res.body, '');
    assert.deepEqual(writes, []);
  }
});

test('late async snapshot misses do not reply after response close', async () => {
  const pendingRead = deferred();
  const res = responseRecorder();
  handleCodingApi(requestRecorder(), res,
    new URL('http://localhost/api/memda/coding/turns/turn-1?session_id=session-1'), {
      ...deps({ getTurnLedgerSnapshot() {} }),
      readBrain: () => pendingRead.promise,
    });
  res.destroyed = true;
  res.emit('close');
  pendingRead.resolve(null);
  await nextTurn();
  assert.equal(res.statusCode, 0);
  assert.equal(res.body, '');
});

test('failed async error responses log only safe error identity', async () => {
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    handleCodingApi(requestRecorder(), responseRecorder({
      writeHeadError: new Error('secret write details'),
    }), new URL('http://localhost/api/memda/coding/turns/turn-1/events?session_id=session-1'), {
      ...deps({ listTurnLedgerEvents() {} }),
      readBrain: async () => { throw new Error('read failed'); },
    });
    await nextTurn();
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Error/);
    assert.equal(warnings[0].includes('secret write details'), false);
  } finally {
    console.warn = originalWarn;
  }
});

test('turn ledger reads require session id and return 404 for unknown turn', () => {
  const brain = { getTurnLedgerSnapshot: () => null };
  const missingSession = responseRecorder();
  assert.equal(handleCodingApi(
    { method: 'GET', headers: {} },
    missingSession,
    new URL('http://localhost/api/memda/coding/turns/turn-1'),
    deps(brain),
  ), true);
  assert.equal(missingSession.statusCode, 400);

  const unknown = responseRecorder();
  assert.equal(handleCodingApi(
    { method: 'GET', headers: {} },
    unknown,
    new URL('http://localhost/api/memda/coding/turns/turn-1?session_id=session-1'),
    deps(brain),
  ), true);
  assert.equal(unknown.statusCode, 404);
});
