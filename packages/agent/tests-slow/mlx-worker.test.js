'use strict';

const { describe, test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
  workerKey,
  encodeRequestLine,
  parseWorkerLine,
  WORKER_SENTINEL,
  WORKER_READY,
  MlxWorkerPool,
} = require('../llm/mlx-worker');

describe('mlx-worker pure helpers', () => {
  test('workerKey is stable and distinguishes base vs adapter', () => {
    const base = workerKey('/py', 'repo/model', null);
    const adapted = workerKey('/py', 'repo/model', '/a/b');
    assert.equal(base, workerKey('/py', 'repo/model', ''));   // null and '' collapse
    assert.notEqual(base, adapted);                            // adapter changes identity
    assert.notEqual(adapted, workerKey('/py', 'repo/model', '/a/c'));
  });

  test('encodeRequestLine emits exactly one newline-terminated JSON line', () => {
    const line = encodeRequestLine({ id: 'r1', messages: [{ role: 'user', content: 'hi\nthere' }], max_tokens: 16 });
    assert.ok(line.endsWith('\n'));
    assert.equal(line.indexOf('\n'), line.length - 1); // embedded newline escaped, only the terminator remains
    const parsed = JSON.parse(line.trim());
    assert.equal(parsed.id, 'r1');
    assert.equal(parsed.messages[0].content, 'hi\nthere');
  });

  test('parseWorkerLine only accepts sentinel-prefixed protocol lines', () => {
    assert.equal(parseWorkerLine('some stray mlx warning'), null);
    assert.equal(parseWorkerLine(''), null);
    const ready = parseWorkerLine(WORKER_READY);
    assert.deepEqual(ready, { type: 'ready' });
    const res = parseWorkerLine(`${WORKER_SENTINEL}${JSON.stringify({ id: 'r1', text: 'ok', prompt_tokens: 3, output_tokens: 2 })}`);
    assert.equal(res.type, 'result');
    assert.equal(res.id, 'r1');
    assert.equal(res.text, 'ok');
  });
});

// A fake child process: an EventEmitter with stdin/stdout/stderr that lets the
// test drive the protocol without spawning python or loading a model.
function makeFakeChild() {
  const child = new EventEmitter();
  child.killed = false;
  child.stdin = { writes: [], write(s) { this.writes.push(s); }, end() {} };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = function kill() { this.killed = true; this.emit('exit', null, 'SIGTERM'); };
  return child;
}

describe('MlxWorkerPool (fake spawn)', () => {
  let pool;
  afterEach(() => { if (pool) pool.shutdownAll(); pool = null; });

  test('reuses one warm worker across requests and serializes them', async () => {
    const children = [];
    pool = new MlxWorkerPool({
      spawn: () => { const c = makeFakeChild(); children.push(c); return c; },
    });
    const spawnInfo = { python: '/py', model: 'repo/m', adapterPath: null };
    const key = workerKey(spawnInfo.python, spawnInfo.model, spawnInfo.adapterPath);

    const p1 = pool.request(key, spawnInfo, { messages: [], max_tokens: 8 });
    // worker emits ready, then the result for the first in-flight request
    const child = children[0];
    child.stdout.emit('data', Buffer.from(WORKER_READY + '\n'));
    const firstId = JSON.parse(child.stdin.writes[0].trim()).id;
    child.stdout.emit('data', Buffer.from(`${WORKER_SENTINEL}${JSON.stringify({ id: firstId, text: 'one', prompt_tokens: 1, output_tokens: 1 })}\n`));
    const r1 = await p1;
    assert.equal(r1.text, 'one');

    const p2 = pool.request(key, spawnInfo, { messages: [], max_tokens: 8 });
    const secondId = JSON.parse(child.stdin.writes[1].trim()).id;
    child.stdout.emit('data', Buffer.from(`${WORKER_SENTINEL}${JSON.stringify({ id: secondId, text: 'two', prompt_tokens: 1, output_tokens: 1 })}\n`));
    const r2 = await p2;
    assert.equal(r2.text, 'two');

    assert.equal(children.length, 1, 'should reuse the same warm worker — model loaded once');
  });

  test('a worker error response rejects only that request', async () => {
    const children = [];
    pool = new MlxWorkerPool({ spawn: () => { const c = makeFakeChild(); children.push(c); return c; } });
    const spawnInfo = { python: '/py', model: 'repo/m', adapterPath: null };
    const key = workerKey(spawnInfo.python, spawnInfo.model, spawnInfo.adapterPath);
    const p = pool.request(key, spawnInfo, { messages: [], max_tokens: 8 });
    const child = children[0];
    child.stdout.emit('data', Buffer.from(WORKER_READY + '\n'));
    const id = JSON.parse(child.stdin.writes[0].trim()).id;
    child.stdout.emit('data', Buffer.from(`${WORKER_SENTINEL}${JSON.stringify({ id, error: 'boom' })}\n`));
    await assert.rejects(p, /boom/);
  });

  test('shutdownAll is idempotent and safe on an empty pool (clean CLI exit)', () => {
    pool = new MlxWorkerPool({ spawn: () => makeFakeChild() });
    assert.doesNotThrow(() => pool.shutdownAll());
    assert.doesNotThrow(() => pool.shutdownAll());
  });

  test('shutdownAll kills live workers so nothing keeps the event loop alive', async () => {
    const children = [];
    pool = new MlxWorkerPool({ spawn: () => { const c = makeFakeChild(); children.push(c); return c; } });
    const spawnInfo = { python: '/py', model: 'repo/m', adapterPath: null };
    // The in-flight request rejects when its worker is torn down — expected.
    // No shrunk request timeout: the production default (600_000) is unref'd,
    // so this still proves the pool leaves nothing keeping the event loop alive.
    const pending = pool.request(workerKey('/py', 'repo/m', null), spawnInfo, { messages: [], max_tokens: 8 });
    const rejected = assert.rejects(pending, /exited|SIGTERM/);
    children[0].stdout.emit('data', Buffer.from(WORKER_READY + '\n'));
    pool.shutdownAll();
    assert.equal(children[0].killed, true);
    await rejected;
  });

  test('timeout rejects and destroys the worker so the next request respawns', async (t) => {
    // The fake worker never answers this request, so its own timeout is the
    // only thing that can settle it — and that timer is the
    // test's to fire, so no host time enters the verdict.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const children = [];
    pool = new MlxWorkerPool({ spawn: () => { const c = makeFakeChild(); children.push(c); return c; } });
    const spawnInfo = { python: '/py', model: 'repo/m', adapterPath: null };
    const key = workerKey(spawnInfo.python, spawnInfo.model, spawnInfo.adapterPath);
    const p = pool.request(key, spawnInfo, { messages: [], max_tokens: 8 }, { timeoutMs: 20 });
    const rejected = assert.rejects(p, /tim_?e?d? ?out|timeout/i);
    children[0].stdout.emit('data', Buffer.from(WORKER_READY + '\n'));
    t.mock.timers.tick(20);
    await rejected;
    assert.equal(children[0].killed, true, 'stuck worker must be killed on timeout');

    // next request spawns a fresh worker
    const p2 = pool.request(key, spawnInfo, { messages: [], max_tokens: 8 });
    assert.equal(children.length, 2, 'a new worker should be spawned after the prior one was destroyed');
    children[1].stdout.emit('data', Buffer.from(WORKER_READY + '\n'));
    const id = JSON.parse(children[1].stdin.writes[0].trim()).id;
    children[1].stdout.emit('data', Buffer.from(`${WORKER_SENTINEL}${JSON.stringify({ id, text: 'fresh', prompt_tokens: 1, output_tokens: 1 })}\n`));
    assert.equal((await p2).text, 'fresh');
  });
});
