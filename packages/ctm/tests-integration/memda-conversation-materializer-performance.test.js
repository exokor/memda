'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  buildConversationMaterialization,
} = require('../lib/memda-conversation-materializer');

test('large transcript materialization has explicit row and byte memory bounds', () => {
  const messages = Array.from({ length: 40 }, (_, index) => ({
    role: index % 2 ? 'assistant' : 'user',
    uuid: `m-${index}`,
    displayParentUuid: index ? `m-${index - 1}` : '',
    content: 'x'.repeat(64),
  }));
  assert.throws(
    () => buildConversationMaterialization(messages, { sessionId: 'row-limit', maxRows: 20 }),
    (error) => error?.code === 'canonical_source_too_large' && error?.details?.limit_kind === 'rows',
  );
  assert.throws(
    () => buildConversationMaterialization(messages, {
      sessionId: 'byte-limit', maxRows: 100, maxEstimatedBytes: 100,
    }),
    (error) => error?.code === 'canonical_source_too_large' && error?.details?.limit_kind === 'bytes',
  );
});

// The build duration is reported as a bench number, never a pass/fail bound -- a wall-clock
// budget is an elapsed-time verdict that misfires on a loaded host. The functional guarantees this
// test keeps are the 4,000-row/2,000-turn output shape and the retained-heap ceiling.
test('4,000-row transcript builds in linear space (duration reported, never asserted)', () => {
  const modulePath = path.resolve(__dirname, '../lib/memda-conversation-materializer.js');
  const script = String.raw`
    const { buildConversationMaterialization } = require(${JSON.stringify(modulePath)});
    const rows = [];
    for (let i = 0; i < 2000; i += 1) {
      const u = 'u-' + i;
      const a = 'a-' + i;
      rows.push({ role: 'user', uuid: u, displayParentUuid: i ? 'a-' + (i - 1) : '', content: 'prompt ' + i });
      rows.push({ role: 'assistant', uuid: a, displayParentUuid: u, content: 'answer ' + i });
    }
    if (global.gc) global.gc();
    const before = process.memoryUsage().heapUsed;
    const started = performance.now();
    const result = buildConversationMaterialization(rows, { sessionId: 'large-session' });
    if (global.gc) global.gc();
    process.stdout.write(JSON.stringify({
      turns: result.turns.length,
      rows: result.source.row_count,
      durationMs: performance.now() - started,
      heapDelta: Math.max(0, process.memoryUsage().heapUsed - before),
    }));
  `;
  const result = spawnSync(process.execPath, ['--expose-gc', '-e', script], {
    encoding: 'utf8', timeout: 20_000,
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  const measured = JSON.parse(result.stdout);
  assert.equal(measured.rows, 4000);
  assert.equal(measured.turns, 2000);
  // eslint-disable-next-line no-console -- bench evidence; the verdict is the row/turn counts above
  console.log(`bench: 4,000-row materialization took ${measured.durationMs}ms`);
  assert.ok(measured.heapDelta < 128 * 1024 * 1024,
    `materialization retained ${measured.heapDelta} bytes`);
});
