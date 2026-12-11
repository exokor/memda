'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { assertEnd9CTrace, resetCausalTraceForTests } = require('@memda/shared/causal-trace');
const { currentRequestContext } = require('@memda/shared/request-context');
const { recordRuntimeTransition } = require('../lib/runtime-causal-boundary');
const { recordCtmWsOutbound, runWsMessageWithTrace } = require('../lib/ws-causal-context');
const { WsRouter } = require('../lib/ws-router');
const memdaClient = require('../lib/memda-client');
const { createTurnLedgerRecorder } = require('@memda/agent/coding/turn-ledger/recorder');
const { runMemdaHttpRequest } = require('@memda/agent/lib/http-causal-context');
const { createCodingTurnSse } = require('@memda/agent/lib/coding-turn-sse');

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

test('END-9C one content-free trace crosses WS, runtime, Memda tool/write, SSE, and outbound frame', async () => {
  resetCausalTraceForTests();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-causal-trace-'));
  const journal = path.join(dir, 'turn-ledger.jsonl');
  const emitted = [];
  const server = http.createServer((req, res) => {
    runMemdaHttpRequest(req, async () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const stream = createCodingTurnSse(res, { keepaliveMs: 0 });
      const recorder = createTurnLedgerRecorder({
        sessionId: 'ctm-session-1',
        turnId: 'turn-1',
        appendEvent: async (event) => {
          await fs.promises.appendFile(journal, `${JSON.stringify(event)}\n`);
          return { event };
        },
      });
      await recorder.start({ messageId: 'message-1', prompt: 'fixture prompt' });
      await recorder.recordToolTerminal({
        callId: 'tool-1',
        name: 'read_file',
        verdict: 'succeeded',
        outputRef: 'sha256:fixture',
      });
      stream.writeEvent({ type: 'tool_result', toolCallId: 'tool-1', ok: true });
      await recorder.finalizeCommand({ output: 'fixture answer', command: '/fixture' });
      stream.writeEvent({ type: 'done', reply: 'fixture answer' });
      await stream.close();
      if (!stream.isDead()) res.end();
    }).catch((error) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    });
  });

  try {
    const port = await listen(server);
    const router = new WsRouter();
    let traceId = '';
    router.registerOne('test', 'memda-message', async () => {
      await recordRuntimeTransition(Promise.resolve({ persisted: true }), 'accepted');
      // No idleTimeoutMs: the client's production default (75 s, lib/memda-client.js:68)
      // is the guard, and this fixture's server ends the stream on its own.
      const response = await memdaClient.requestSse('/api/memda/coding/turn?stream=1', {
        method: 'POST',
        port,
        body: { message: 'fixture prompt' },
        onEvent: (event) => emitted.push(event),
      });
      assert.equal(response.status, 200);
    });

    await runWsMessageWithTrace({
      type: 'memda-message',
      id: 'ctm-session-1',
      clientMessageId: 'message-1',
    }, async () => {
      traceId = currentRequestContext().traceId;
      await router.dispatch({}, { type: 'memda-message' });
      recordCtmWsOutbound({ type: 'memda-response', id: 'ctm-session-1' });
    });

    const diagnostics = assertEnd9CTrace(traceId);
    assert.equal(diagnostics.rows.every((row) => Object.keys(row).sort().join(',')
      === 'event,parentSpanId,reason,spanId,traceId'), true);
    assert.equal(emitted.length, 2);
    assert.equal(emitted.every((event) => event._causal?.traceId === traceId), true);
    const persisted = fs.readFileSync(journal, 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(persisted.length >= 5);
    // The trace rides in correlationId (outside payloadHash), never merged into payload --
    // see packages/agent/coding/turn-ledger/recorder.js's record(): a same-eventId replay under a
    // different trace must stay an idempotent duplicate, not a spurious payload-hash conflict.
    assert.equal(persisted.every((event) => event.correlationId === traceId), true);
    assert.equal(persisted.every((event) => !JSON.stringify(event.payload || {}).includes(traceId)), true);
  } finally {
    await close(server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
