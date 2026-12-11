'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { requestSse } = require('@memda/ctm/lib/memda-client');
const { createCodingTurnSse } = require('../lib/coding-turn-sse');
const {
  MIN_SERIALIZED_BYTES,
  buildProductionShapedLargeCodingTurnResult,
} = require('../tests/fixtures/coding-turn-result-large');

// The pre-fix writer, vendored as a fixture: the reproduction must not
// depend on that commit being in this checkout's history (an exported tree has none of it).
function loadPinnedWriter() {
  return require('../tests/fixtures/coding-turn-sse-pre-fix').createCodingTurnSse;
}

async function replay(createWriter) {
  const result = buildProductionShapedLargeCodingTurnResult();
  assert.ok(Buffer.byteLength(JSON.stringify(result)) >= MIN_SERIALIZED_BYTES);
  const server = http.createServer((_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const stream = createWriter(res, { keepaliveMs: 0 });
    stream.writeEvent({ type: 'done', reply: result.reply, data: result });
    stream.close();
    if (!stream.isDead()) res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await requestSse('/oversized-done-replay', {
      port: server.address().port,
      maxRawBytes: 1024 * 1024,
      maxChunkAssemblyBytes: 16 * 1024 * 1024,
      // No idleTimeoutMs: the reader's own default (75_000, memda-client.js:68)
      // is the production value under test — this loopback server answers in
      // microseconds, so the shrunk literal only risked a load-dependent
      // mid-read cut-off.
      maxEvents: 32,
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('pinned pre-fix writer reproduces the oversized done-frame loss', async () => {
  const response = await replay(loadPinnedWriter());
  assert.equal(response.events.some((event) => event.type === 'done'), false);
  assert.equal(response.events.some((event) => event.type === 'frame_dropped'), true);
});

test('current coding-turn writer delivers the production-scale done event through the real CTM reader', async () => {
  const response = await replay(createCodingTurnSse);
  assert.equal(response.events.some((event) => event.type === 'frame_dropped'), false);
  const done = response.events.find((event) => event.type === 'done');
  assert.equal(done?.data?.log?.length, 400);
  assert.equal(done?.data?.outcome?.status, 'success');
});
