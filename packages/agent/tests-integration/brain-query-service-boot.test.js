'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { waitFor } = require('../../../tools/wait-for');
const {
  BrainReadPoolClient,
  getSharedBrainReadPoolClient,
  setSharedBrainReadPoolClient,
} = require('../lib/brain-read-pool-client');
const {
  getApiSnapshot,
  resetApiSnapshotForTests,
  startApiSnapshotPublisher,
} = require('../lib/api-snapshot-store');
const { startBrainQueryService } = require('../lib/brain-query-service-boot');

// Why this test exists: when the first getApiStatusSnapshot timed out, the boot
// block's catch CLOSED the healthy pool (nulling the shared client for the life
// of the process) and never armed the retry interval, so every brain read route
// answered 503 forever. The helper under test is the extraction of that boot
// block; pins agent.js to it so the logic cannot be inlined back.

// Fake read worker, based on READ_WORKER in brain-read-pool-client.test.js.
// `__SLOW_ONCE_MARKER__` is replaced with an absolute path under os.tmpdir().
// The FIRST getApiStatusSnapshot request of the whole run is never answered —
// it stays pending until the pool's own deadline gives up on it (: a
// one-sided race, the fixture cannot win it); every other request answers at
// once. The marker makes "the first" a property of the run, not of one worker
// process.
const SLOW_ONCE_READ_WORKER = `
  const fs = require('node:fs');
  const MARKER = __SLOW_ONCE_MARKER__;
  const slot = Number(process.env.MEMDA_BRAIN_READ_SLOT || 0);
  let completed = 0;
  let pendingTimer = null;
  process.send({ type: 'ready', status: { ready: true, slot } });
  process.on('message', (msg) => {
    if (msg.type === 'close') {
      if (pendingTimer) clearTimeout(pendingTimer);
      process.send({ type: 'closed' });
      process.disconnect();
      return;
    }
    if (msg.type !== 'request') return;
    completed += 1;
    process.send({
      type: 'status',
      status: { ready: true, completed, pending: 0, active: null, slot },
    });
    const result = msg.op === 'getApiStatusSnapshot'
      ? { stats: { memory_count: 7 } }
      : { op: msg.op, payload: msg.payload || {}, slot };
    const respond = () => process.send({ type: 'response', requestId: msg.requestId, result });
    let slow = false;
    if (msg.op === 'getApiStatusSnapshot' && !fs.existsSync(MARKER)) {
      slow = true;
      try { fs.writeFileSync(MARKER, String(Date.now())); } catch { slow = false; }
    }
    // One-sided race: the slow first snapshot never answers on its own (an
    // hour outlives every deadline in this file), so the pool's own request
    // deadline is the only event that can settle it — no margin to lose.
    if (slow) pendingTimer = setTimeout(respond, 3_600_000);
    else respond();
  });
`;

function lineOfIndex(source, index) {
  return source.slice(0, index).split('\n').length;
}

test('agent.js boots the brain query service through the helper and closes the read client only on shutdown', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'agent.js'), 'utf8');
  assert.match(source, /startBrainQueryService\(/);

  const bootLine = lineOfIndex(source, source.indexOf('startBrainQueryService('));
  const closeLines = [];
  const closeRe = /brainReadPoolClient\.close\(/g;
  let match;
  while ((match = closeRe.exec(source)) !== null) closeLines.push(lineOfIndex(source, match.index));

  // Two shutdown paths (the fatal HTTP-bind exit and the teardown). The third
  // close at base — inside the boot block's catch — is what this change removes.
  assert.equal(closeLines.length, 2);
  for (const line of closeLines) {
    assert.ok(line > bootLine + 15, `brainReadPoolClient.close() at line ${line} is on the boot path`);
  }
});

test('startBrainQueryService publishes the client before start() and never closes it on failure', async () => {
  const events = [];
  const startError = Object.assign(new Error('fork failed'), {
    code: 'MEMDA_QUERY_SERVICE_START_FAILED',
  });
  const client = {
    async start() { events.push('start'); throw startError; },
    close() { events.push('close'); },
  };
  const snapshot = { degraded: true };
  const ends = [];
  const result = await startBrainQueryService({
    client,
    setShared: (value) => events.push(['setShared', value]),
    startPublisher: async (value) => { events.push(['publish', value]); return snapshot; },
    log: () => events.push('log'),
    op: { end: (value) => ends.push(value) },
  });

  // The shared client is set BEFORE the (failing) start, so a start
  // failure leaves the slots reachable and self-healing.
  assert.deepEqual(events[0], ['setShared', client]);
  assert.equal(events[1], 'start');
  assert.ok(events.some((event) => Array.isArray(event) && event[0] === 'publish'));
  assert.equal(events.includes('close'), false);
  assert.equal(events.includes('log'), true);

  assert.equal(result.started, false);
  assert.strictEqual(result.error, startError);
  assert.strictEqual(result.snapshot, snapshot);
  assert.deepEqual(ends, [{ ok: false, error: startError }]);
});

test('startBrainQueryService reports a started service and never closes the client on success', async () => {
  const client = {
    async start() {},
    close() { throw new Error('the boot helper must never close the read client'); },
  };
  const snapshot = { degraded: false };
  const ends = [];
  const result = await startBrainQueryService({
    client,
    setShared: () => {},
    startPublisher: async () => snapshot,
    op: { end: (value) => ends.push(value) },
  });

  assert.equal(result.started, true);
  assert.equal(result.error, null);
  assert.strictEqual(result.snapshot, snapshot);
  assert.deepEqual(ends, [{ ok: true }]);
  await assert.rejects(startBrainQueryService({}), /requires client/);
});

test('a slow first snapshot never disables brain reads and recovers on the next interval', async (t) => {
  const startedAt = Date.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-query-boot-'));
  const workerPath = path.join(dir, 'fake-read-worker.js');
  fs.writeFileSync(
    workerPath,
    SLOW_ONCE_READ_WORKER.replace('__SLOW_ONCE_MARKER__', JSON.stringify(path.join(dir, 'slow-once.marker'))),
  );
  const pool = new BrainReadPoolClient({
    dbPath: '/tmp/example-memda-brain.db',
    workerPath,
    size: 2,
    // The boot snapshot's 2 s deadline is the SUBJECT of this case and
    // the fixture's first snapshot never answers (SLOW_ONCE_READ_WORKER above),
    // so the deadline is the only racer — a one-sided race. Production
    // default is 20 s (lib/brain-read-pool-client.js:8, used at :488): shrinking
    // it here cannot make the verdict load-dependent, the fixture cannot win.
    /* timing-keep: one-sided race — the fixture's first snapshot never answers, so only this deadline can settle it */
    requestTimeoutMs: 2000,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    const bootPromise = startBrainQueryService({
      client: pool,
      startPublisher: (client) => startApiSnapshotPublisher(client, {
        intervalMs: 1000,
        configPath: '/does/not/exist',
      }),
      log: () => {},
    });

    // The first snapshot is on the bulk lane and in flight; wait for it.
    await waitFor(
      () => pool.getStatus().workers[1].pendingClientRequests === 1,
      { intervalMs: 25, label: 'bulk snapshot in flight' },
    );
    // While it waits, the interactive lane still answers. Before the
    // boot path closed the pool here and this read rejected.
    const interactive = await pool.apiRead('status', {});
    assert.equal(interactive.op, 'apiRead');
    assert.equal(interactive.slot, 0);

    const boot = await bootPromise;
    assert.strictEqual(getSharedBrainReadPoolClient(), pool);
    assert.equal(boot.started, true);
    assert.equal(boot.error, null);
    // The boot snapshot is advisory: the 2 s timeout marked it degraded only.
    assert.equal(boot.snapshot.degraded, true);
    assert.equal(boot.snapshot.last_error.code, 'MEMDA_QUERY_TIMEOUT');

    const status = pool.getStatus().workers;
    assert.equal(status[0].ready, true);
    assert.equal(status[0].timedOut, 0);
    assert.equal(status[1].timedOut, 1);

    // The next interval tick re-forks the bulk slot and the second snapshot
    // answers at once, so the service heals without a restart.
    const recovered = await waitFor(() => {
      const value = getApiSnapshot();
      return value.degraded === false ? value : null;
    }, { intervalMs: 50, label: 'snapshot recovery after re-fork' });
    assert.equal(recovered.value.brain.stats.memory_count, 7);
    assert.equal(pool.getStatus().workers[1].ready, true);

    // The 10 s bound is the test's `timeout` option (no wall-clock assert);
    // the measured value is reported so a slow host is visible in the TAP output.
    t.diagnostic(`Wall time: ${Date.now() - startedAt}ms`);
  } finally {
    setSharedBrainReadPoolClient(null);
    resetApiSnapshotForTests();
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
