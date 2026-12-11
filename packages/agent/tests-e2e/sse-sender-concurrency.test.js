'use strict';

const http = require('node:http');
const test = require('node:test');
const assert = require('node:assert/strict');

const { createSseSender } = require('../lib/sse-sender');
const { requestSse } = require('@memda/ctm/lib/memda-client');

const EVENT_COUNT = 64;
const PAYLOAD_BYTES = 3 * 1024 * 1024;

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
}

async function closeServer(server) {
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

test('64 concurrent 3 MiB sender events reassemble without corruption and clean up', async () => {
  const activeResponses = new Set();
  const server = http.createServer((req, res) => {
    activeResponses.add(res);
    res.once('close', () => activeResponses.delete(res));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const id = Number(req.url.split('/').pop());
    const marker = String(id % 10);
    const prefix = `${String(id).padStart(2, '0')}:`;
    const payload = prefix + marker.repeat(PAYLOAD_BYTES - Buffer.byteLength(prefix));
    const send = createSseSender(res);
    send({ type: 'done', id, payload });
    send.close().then(() => res.end(), () => {});
  });
  await listen(server);
  try {
    const port = server.address().port;
    const summaries = await Promise.all(Array.from({ length: EVENT_COUNT }, async (_, id) => {
      const result = await requestSse(`/stream/${id}`, {
        port,
        maxEvents: 1,
        maxRawBytes: 300 * 1024,
        maxChunkAssemblyBytes: 4 * 1024 * 1024,
      });
      assert.equal(result.events.length, 1, 'reader history must remain bounded');
      const event = result.events[0];
      const prefix = `${String(id).padStart(2, '0')}:`;
      const marker = String(id % 10);
      assert.equal(event.type, 'done');
      assert.equal(event.id, id);
      assert.equal(Buffer.byteLength(event.payload), PAYLOAD_BYTES);
      assert.equal(event.payload.slice(0, prefix.length), prefix);
      assert.equal(event.payload.slice(prefix.length), marker.repeat(PAYLOAD_BYTES - prefix.length));
      return {
        framesDropped: result.diagnostics.framesDropped,
        parseErrors: result.diagnostics.parseErrors,
      };
    }));
    assert.ok(summaries.every(({ framesDropped, parseErrors }) => framesDropped === 0 && parseErrors === 0));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(activeResponses.size, 0, 'all server-side stream state must be released');
  } finally {
    await closeServer(server);
  }
});
