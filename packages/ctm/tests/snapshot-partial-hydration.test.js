'use strict';
// Root-cause mechanism for the torn-Codex-that-never-heals bug: on restore the mirror is re-fed in
// chunks over time; if a periodic/shutdown snapshot serializes the mirror BETWEEN those chunks, the
// serialize captures only what's been fed so far — a PARTIAL/torn frame — which then overwrites the
// good scrollback file and re-serves torn forever. This test proves the partial-serialize mechanism
// deterministically against the real headless worker, and documents why Fix B gates snapshot
// persistence on `_restoreHydrationStatus === 'ready'` (see lib/mirror-feed-guards.js).
const assert = require('node:assert/strict');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const test = require('node:test');
const { snapshotHydrationReady } = require('../lib/mirror-feed-guards');
const { hangGuardMsFor } = require('../../../tools/wait-for');

function createWorker() {
  return new Worker(path.join(__dirname, '..', 'workers', 'headless-term-worker.js'));
}
// The deadline only bounds a hung worker; it is never the verdict, so it defaults to this
// file's hang guard (90 % of the unit-tier budget) instead of a fixed short value.
function waitFor(worker, predicate, timeoutMs = hangGuardMsFor()) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('worker response timeout')); }, timeoutMs);
    const onMessage = (msg) => { if (predicate(msg)) { cleanup(); resolve(msg); } };
    const onError = (err) => { cleanup(); reject(err); };
    function cleanup() { clearTimeout(timer); worker.off('message', onMessage); worker.off('error', onError); }
    worker.on('message', onMessage); worker.on('error', onError);
  });
}
function request(worker, msg) {
  const pending = waitFor(worker, (r) => r.requestId === msg.requestId);
  worker.postMessage(msg);
  return pending;
}

test('serialize interleaved before a later hydration chunk yields a PARTIAL frame (the tear)', async () => {
  const worker = createWorker();
  try {
    const sessionId = `partial-hydrate-${Date.now()}`;
    worker.postMessage({ type: 'create', sessionId, cols: 60, rows: 10 });

    // Early hydration chunk (already applied).
    await request(worker, { type: 'feed', sessionId, requestId: 'feedA', data: 'HEAD_LINE_A\r\nHEAD_LINE_B\r\n' });

    // Snapshot fires BEFORE the rest of the hydration arrives: post the serialize, then the late
    // chunk. The worker's per-session op-queue runs the serialize before feedB, so it can only
    // capture HEAD_* — the TAIL_* chunk is missing → a torn frame.
    const serialized = waitFor(worker, (m) => m.type === 'serialized' && m.requestId === 'serialize-mid');
    worker.postMessage({ type: 'serialize', sessionId, requestId: 'serialize-mid', scrollback: 100 });
    worker.postMessage({ type: 'feed', sessionId, requestId: 'feedB', data: 'TAIL_LINE_C\r\nTAIL_LINE_D\r\n' });
    const snap = await serialized;

    assert.match(snap.data, /HEAD_LINE_A/);
    assert.doesNotMatch(snap.data, /TAIL_LINE_C/, 'a mid-hydration serialize omits the not-yet-fed tail (partial/torn frame)');

    // After ALL chunks are fed (status would be 'ready'), the serialize is complete. The per-session
    // op-queue runs feedB before this serialize, so its reply implies feedB was applied.
    const full = await request(worker, { type: 'serialize', sessionId, requestId: 'serialize-full', scrollback: 100 });
    assert.match(full.data, /TAIL_LINE_C/, 'once fully hydrated, the serialize includes the tail');

    // Fix B: the snapshot persist path skips while hydrating, only persists when ready.
    assert.strictEqual(snapshotHydrationReady('hydrating'), false, 'mid-hydration partial frame is NOT persisted');
    assert.strictEqual(snapshotHydrationReady('ready'), true, 'fully-hydrated frame IS persisted');
  } finally {
    await worker.terminate();
  }
});
