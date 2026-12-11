'use strict';

// R4-12: close the `(unknown)` gap around read-pool receive. The per-frame JSON.parse was
// already probed (readPool:receive:<op>) but (a) the inter-frame OBJECT REBUILD in
// _decodeFramedJson and (b) _offthreadRead's onSuccess mapper both ran unattributed after an
// await — the two biggest unattributed chunks at unknownShare 67%. Now: a cumulative
// readPool:rebuild:<op> span wraps each frame's record-consume, and onSuccess runs under
// runSyncProbed('readPool:onSuccess:<op>'). See main-loop-round4-blockers-spec R4-12.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { _decodeFramedJsonForTests } = require('../lib/read-pool-client');
const { _framedJsonBufferForTests } = require('../workers/read-pool-worker');

test('R4-12: wrapRebuild wraps each frame\'s consume pass and the decoded value is identical to the unwrapped decode', async () => {
  const value = {
    rows: Array.from({ length: 200 }, (_, i) => ({ id: `row-${i}`, text: 'x'.repeat(512), n: i })),
    meta: { nested: { deep: [1, 2, 3] } },
  };
  const buffer = _framedJsonBufferForTests(value);
  const frameCount = buffer.toString('utf8').split('\n').filter(Boolean).length;
  assert.ok(frameCount > 1, `fixture must span multiple frames (frames=${frameCount})`);

  const plain = await _decodeFramedJsonForTests(buffer, (frame) => JSON.parse(frame));

  const rebuildCalls = [];
  const wrapped = await _decodeFramedJsonForTests(
    buffer,
    (frame) => JSON.parse(frame),
    (fn, frameBytes) => { rebuildCalls.push(frameBytes); return fn(); },
  );

  assert.deepEqual(wrapped, plain, 'wrapping the rebuild must not change the decoded value');
  assert.equal(rebuildCalls.length, frameCount, 'one rebuild span per frame (cumulative attribution)');
  assert.ok(rebuildCalls.every((b) => Number.isFinite(b) && b > 0), 'frame byte context provided');
});

test('R4-12 source guard: the worker handle probes readPool:rebuild:<op>; _offthreadRead probes readPool:onSuccess:<op>', () => {
  const handleSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'read-pool-worker-handle.js'), 'utf8');
  assert.match(handleSource, /readPool:rebuild:\$\{op\}/, 'framed receive path names the rebuild span');
  assert.match(handleSource, /_decodeFramedJson\(buf, parseFrame, wrapRebuild\)/, 'rebuild wrapper is actually passed');

  const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const fnStart = serverSource.indexOf('async function _offthreadRead(');
  assert.notEqual(fnStart, -1);
  const fnBody = serverSource.slice(fnStart, fnStart + 2400);
  assert.match(fnBody, /runSyncProbed\(`readPool:onSuccess:\$\{op\}`, \(\) => onSuccess\(res\)\)/,
    'onSuccess mapper runs under a named probe (it executes after the await, where the op tag is dropped)');
});
