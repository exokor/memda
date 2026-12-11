'use strict';
// An op that declares `admission: 'rows'` is admitted by `rowsOf(payload) <= maxRows` and is never
// walked or stringified on the calling thread.
//
// Why it matters: `serializeSessionListPayload` runs once per session-list broadcast, and its
// payload is a row collection by construction — ~40 rows expand past `_estimatePayloadBytes`'s
// 20 000-node cap, so every broadcast paid the cost of walking and stringifying the whole payload
// on the CTM main thread instead of on the pool.
//
// Unit tier: data in / outcome out. No worker, no pool start, no spawn — the client's dispatch seam
// is stubbed (`_pickWorker`), the same override tests/read-pool-admission.test.js uses.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { createReadPoolClient, estimateStats } = require('../lib/read-pool-client');
const { READ_POOL_OPS, getReadPoolOp } = require('../lib/read-pool-op-registry');

const OP = 'serializeSessionListPayload';
const ROW_CAP = 4096;
const NODE_CAP = 20_000;

// A session-list broadcast payload whose walk exceeds the 20 000-node cap several times over, so
// the byte estimator would take its exactFallback
// (JSON.stringify) branch if it were called at all. 3 000 rows x ~11 values per row ≈ 36 000 nodes.
function bigSessionListPayload(rowCount = 3000) {
  const sessions = Array.from({ length: rowCount }, (_, index) => ({
    id: `session-${index}`,
    name: `session name ${index}`,
    cwd: `/tmp/project-${index % 7}`,
    state: 'running',
    agent: 'claude',
    provider: 'anthropic',
    createdAt: 1_700_000_000_000 + index,
    updatedAt: 1_700_000_000_000 + index,
    pid: 10_000 + index,
    lastMessage: `the last message of session ${index}`,
  }));
  return { envelope: { type: 'sessions', restoring: false, sessions }, base: null };
}

// Node count of the payload, computed the same way the estimator counts (objects + array slots +
// string leaves), so the assertion that this payload really is over the cap is not a guess.
function walkNodeCount(payload) {
  const pending = [payload];
  const seen = new Set();
  let visited = 0;
  while (pending.length > 0) {
    const value = pending.pop();
    visited += 1;
    if (value && typeof value === 'object' && !seen.has(value)) {
      seen.add(value);
      for (const key of Object.keys(value)) pending.push(value[key]);
    }
  }
  return visited;
}

// The client's dispatch seam: every decision under test (row admission, byte admission, singleflight
// eligibility, class admission) is production code; only the worker handle is replaced.
function harness() {
  const dispatched = [];
  const pool = createReadPoolClient({
    size: 3,
    bulkProcessEnabled: false,
    logger: { info() {}, warn() {}, error() {}, log() {} },
  });
  pool._pickWorker = () => ({
    index: 0,
    ready: true,
    isLive: true,
    retiring: false,
    closing: false,
    startPromise: null,
    inFlight: 0,
    dispatched: 0,
    heavyInFlight: 0,
    isSelectable: () => true,
    _overdueGhost: () => false,
    async request(op, payload, timeoutMs, lifecycle) {
      dispatched.push({ op, payload });
      try {
        return { op, ok: true };
      } finally {
        lifecycle?.onComplete?.();
      }
    },
  });
  return { pool, dispatched };
}

describe('read-pool row admission', () => {
  test('the registry declares row admission on serializeSessionListPayload only', () => {
    const declaration = getReadPoolOp(OP);
    assert.equal(declaration.admission, 'rows');
    assert.equal(typeof declaration.rowsOf, 'function');
    assert.equal(declaration.maxRows, ROW_CAP);
    // every declaration obeys admission ∈ {undefined, 'bytes', 'rows'}, and rowsOf is a function
    // exactly when admission === 'rows'.
    for (const [op, declared] of Object.entries(READ_POOL_OPS)) {
      assert.ok(
        declared.admission === undefined || declared.admission === 'bytes' || declared.admission === 'rows',
        `${op}: admission ${String(declared.admission)} is one of undefined|bytes|rows`,
      );
      assert.equal(
        typeof declared.rowsOf === 'function',
        declared.admission === 'rows',
        `${op}: rowsOf is a function iff admission === 'rows'`,
      );
    }
  });

  test('rowsOf reads the row count, and refuses anything it cannot count', () => {
    const { rowsOf } = getReadPoolOp(OP);
    assert.equal(rowsOf({ envelope: { sessions: new Array(7).fill({}) } }), 7);
    assert.equal(rowsOf({ envelope: { sessions: [] } }), 0);
    // the worker's own `payload.envelope || payload` shape (bare envelope, no `base`) stays countable
    assert.equal(rowsOf({ type: 'sessions', restoring: false, sessions: new Array(3).fill({}) }), 3);
    // fail closed: no envelope / no sessions array / no payload is Infinity, not 0.
    assert.equal(rowsOf({}), Infinity);
    assert.equal(rowsOf({ envelope: {} }), Infinity);
    assert.equal(rowsOf({ envelope: { sessions: null } }), Infinity);
    assert.equal(rowsOf({ type: 'sessions' }), Infinity);
    assert.equal(rowsOf(undefined), Infinity);
  });

  test('the bare-envelope call shape the worker accepts is still admitted and still row-bounded', async () => {
    const { pool, dispatched } = harness();
    const bare = bigSessionListPayload(4); // { envelope: {...} } unwrapped below
    const result = await pool.request(OP, { ...bare.envelope, base: undefined });
    assert.deepEqual(result, { op: OP, ok: true });
    assert.equal(dispatched.length, 1, 'a bare envelope dispatches (rowsOf follows the worker destructuring)');
    await assert.rejects(
      pool.request(OP, { type: 'sessions', restoring: false, sessions: new Array(ROW_CAP + 1).fill({}) }),
      (error) => error?.code === 'CTM_READ_POOL_INPUT_TOO_LARGE' && error.rows === ROW_CAP + 1,
    );
    assert.equal(dispatched.length, 1, 'the over-cap bare envelope never dispatched');
    await pool.close();
  });

  test('a > 30 000-node session payload dispatches without a single exactFallback call', async () => {
    const payload = bigSessionListPayload();
    const nodes = walkNodeCount(payload);
    assert.ok(nodes > 30_000, `the fixture is over the 30 000-node floor (got ${nodes})`);
    assert.ok(nodes > NODE_CAP, 'and over the estimator walk cap, so the old path would have stringified');
    const { pool, dispatched } = harness();
    const before = estimateStats();
    const result = await pool.request(OP, payload);
    const after = estimateStats();
    assert.deepEqual(result, { op: OP, ok: true });
    assert.equal(dispatched.length, 1, 'the op reached dispatch');
    assert.equal(dispatched[0].op, OP);
    assert.equal(after.exactFallbackCalls, before.exactFallbackCalls, 'no JSON.stringify size estimate ran');
    assert.equal(after.exactFallbackMs, before.exactFallbackMs);
    await pool.close();
  });

  test('4097 rows is refused with CTM_READ_POOL_INPUT_TOO_LARGE before dispatch', async () => {
    const { pool, dispatched } = harness();
    const before = estimateStats();
    await assert.rejects(
      pool.request(OP, bigSessionListPayload(ROW_CAP + 1)),
      (error) => {
        assert.equal(error.code, 'CTM_READ_POOL_INPUT_TOO_LARGE');
        assert.equal(error.rows, ROW_CAP + 1);
        assert.equal(error.maxRows, ROW_CAP);
        assert.match(error.message, /^read-pool input exceeds declared row bound: serializeSessionListPayload$/);
        return true;
      },
    );
    assert.equal(dispatched.length, 0, 'nothing was dispatched');
    assert.equal(estimateStats().exactFallbackCalls, before.exactFallbackCalls, 'the refusal cost no estimate');
    await pool.close();
  });

  test('boundary: exactly maxRows rows is admitted, one more is refused', async () => {
    const { pool, dispatched } = harness();
    const result = await pool.request(OP, bigSessionListPayload(ROW_CAP));
    assert.deepEqual(result, { op: OP, ok: true });
    assert.equal(dispatched.length, 1);
    await assert.rejects(
      pool.request(OP, bigSessionListPayload(ROW_CAP + 1)),
      (error) => error?.code === 'CTM_READ_POOL_INPUT_TOO_LARGE',
    );
    assert.equal(dispatched.length, 1, 'only the admitted frame dispatched');
    await pool.close();
  });

  test('a payload with no countable row collection fails closed', async () => {
    const { pool, dispatched } = harness();
    await assert.rejects(
      pool.request(OP, { envelope: { type: 'sessions' } }),
      (error) => error?.code === 'CTM_READ_POOL_INPUT_TOO_LARGE' && error.rows === Infinity,
    );
    assert.equal(dispatched.length, 0);
    await pool.close();
  });

  test('an op without row admission still pays the byte estimate', async () => {
    // statFiles declares no admission, so the request() walk runs exactly as before this change.
    const payload = bigSessionListPayload();
    assert.ok(walkNodeCount(payload) > NODE_CAP, 'over the walk cap');
    const { pool, dispatched } = harness();
    const before = estimateStats();
    await pool.request('statFiles', payload);
    const after = estimateStats();
    assert.equal(dispatched.length, 1, 'the byte-admitted op reached dispatch');
    assert.equal(dispatched[0].op, 'statFiles');
    assert.equal(after.exactFallbackCalls, before.exactFallbackCalls + 1, 'the byte estimate still ran');
    await pool.close();
  });

  test('a byte-admitted op over its declared cap is still refused with the byte error shape', async () => {
    const { pool, dispatched } = harness();
    await assert.rejects(
      pool.request('ping', { blob: 'x'.repeat(READ_POOL_OPS.ping.maxInputBytes + 1) }),
      (error) => {
        assert.equal(error.code, 'CTM_READ_POOL_INPUT_TOO_LARGE');
        assert.equal(error.maxInputBytes, READ_POOL_OPS.ping.maxInputBytes);
        assert.ok(error.inputBytes > error.maxInputBytes);
        assert.match(error.message, /^read-pool input exceeds declared byte bound: ping$/);
        return true;
      },
    );
    assert.equal(dispatched.length, 0);
    await pool.close();
  });

  test('the row-admitted op is never singleflight-eligible (undefined estimate, no crash)', async () => {
    const { pool, dispatched } = harness();
    // Two identical row-admitted frames in flight at once: both must dispatch (a small payload would
    // have coalesced on its byte estimate before this change).
    const first = pool.request(OP, bigSessionListPayload(4));
    const second = pool.request(OP, bigSessionListPayload(4));
    await Promise.all([first, second]);
    assert.equal(dispatched.length, 2, 'row-admitted frames are never coalesced');
    assert.equal(pool.singleflightHits, 0);
    await pool.close();
  });
});
