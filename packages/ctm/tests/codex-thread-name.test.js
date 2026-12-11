'use strict';

// Codex adapter over `codex app-server` JSON-RPC. Tests drive it through the
// `transport` DI seam (same shape as spawnCodexTransport in
// lib/codex-app-server-client.js — write/onLine/close) for the RPC-level outcomes, and
// through the `spawnFn` seam for the ENOENT (binary-absent) case, which is a
// spawn-level failure rather than an RPC-level one.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { setCodexThreadName, readCodexThreadName } = require('../lib/codex-thread-name');

// A fake transport that records every write() and lets the test script canned
// onLine() responses keyed by the outgoing message's method/id.
function makeFakeTransport({ onWrite } = {}) {
  const writes = [];
  let closeCalls = 0;
  let lineCb = null;
  return {
    writes,
    get closeCalls() { return closeCalls; },
    write: (str) => {
      writes.push(JSON.parse(str));
      if (onWrite) onWrite(str, (line) => lineCb && lineCb(line));
    },
    onLine: (cb) => { lineCb = cb; },
    close: () => { closeCalls += 1; },
  };
}

describe('setCodexThreadName —', () => {
  test('sends frames in order: initialize -> initialized (no id) -> thread/name/set with exactly {threadId, name}', async () => {
    const transport = makeFakeTransport({
      onWrite: (str, respond) => {
        const msg = JSON.parse(str);
        if (msg.method === 'initialize') {
          respond(JSON.stringify({ id: msg.id, result: {} }));
        } else if (msg.method === 'thread/name/set') {
          respond(JSON.stringify({ id: msg.id, result: { ok: true } }));
        }
      },
    });
    const result = await setCodexThreadName({ threadId: 'th-1', name: '  My Thread  ', transport });
    assert.equal(transport.writes.length, 3);
    assert.equal(transport.writes[0].method, 'initialize');
    assert.ok(transport.writes[0].id != null);
    assert.equal(transport.writes[1].method, 'initialized');
    assert.equal(transport.writes[1].id, undefined);
    assert.equal(transport.writes[2].method, 'thread/name/set');
    assert.deepEqual(transport.writes[2].params, { threadId: 'th-1', name: 'My Thread' });
    assert.deepEqual(result, { state: 'mirrored', reason: '', error: '', result: { ok: true } });
    assert.equal(transport.closeCalls, 1);
  });

  test('error.code -32601 maps to unsupported/method_not_found', async () => {
    const transport = makeFakeTransport({
      onWrite: (str, respond) => {
        const msg = JSON.parse(str);
        if (msg.method === 'initialize') respond(JSON.stringify({ id: msg.id, result: {} }));
        else if (msg.method === 'thread/name/set') {
          respond(JSON.stringify({ id: msg.id, error: { code: -32601, message: 'Method not found' } }));
        }
      },
    });
    const result = await setCodexThreadName({ threadId: 'th-1', name: 'x', transport });
    assert.equal(result.state, 'unsupported');
    assert.equal(result.reason, 'method_not_found');
    assert.equal(transport.closeCalls, 1);
  });

  test('unknown thread error message maps to unsupported/unknown_thread', async () => {
    const transport = makeFakeTransport({
      onWrite: (str, respond) => {
        const msg = JSON.parse(str);
        if (msg.method === 'initialize') respond(JSON.stringify({ id: msg.id, result: {} }));
        else if (msg.method === 'thread/name/set') {
          respond(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'unknown thread th-1' } }));
        }
      },
    });
    const result = await setCodexThreadName({ threadId: 'th-1', name: 'x', transport });
    assert.equal(result.state, 'unsupported');
    assert.equal(result.reason, 'unknown_thread');
    assert.equal(transport.closeCalls, 1);
  });

  test('timeout maps to failed and closes the transport', async () => {
    const transport = makeFakeTransport(); // never responds
    const result = await setCodexThreadName({ threadId: 'th-1', name: 'x', transport, timeoutMs: 30 });
    assert.equal(result.state, 'failed');
    assert.match(result.error, /timed out/);
    assert.equal(transport.closeCalls, 1);
  });

  test('generic rpc error maps to failed and closes the transport', async () => {
    const transport = makeFakeTransport({
      onWrite: (str, respond) => {
        const msg = JSON.parse(str);
        if (msg.method === 'initialize') respond(JSON.stringify({ id: msg.id, result: {} }));
        else if (msg.method === 'thread/name/set') {
          respond(JSON.stringify({ id: msg.id, error: { code: -32603, message: 'internal error' } }));
        }
      },
    });
    const result = await setCodexThreadName({ threadId: 'th-1', name: 'x', transport });
    assert.equal(result.state, 'failed');
    assert.equal(transport.closeCalls, 1);
  });

  test('ENOENT spawn error (codex binary absent) maps to unsupported/binary_absent and closes/kills the child', async () => {
    const killed = { count: 0 };
    const spawnFn = () => {
      const child = new EventEmitter();
      child.stdin = { write: () => {} };
      child.stdout = new EventEmitter();
      child.kill = () => { killed.count += 1; };
      process.nextTick(() => {
        const err = Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' });
        child.emit('error', err);
      });
      return child;
    };
    const result = await setCodexThreadName({ threadId: 'th-1', name: 'x', spawnFn, timeoutMs: 2000 });
    assert.equal(result.state, 'unsupported');
    assert.equal(result.reason, 'binary_absent');
    assert.equal(killed.count, 1);
  });
});

describe('stderr is drained, not left to fill the pipe', () => {
  test('a fake spawnFn emitting >64KB on stderr still resolves within the timeout budget', async () => {
    const spawnFn = () => {
      const child = new EventEmitter();
      child.stdin = { write: () => {} };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      const writes = [];
      child.stdin.write = (str) => {
        writes.push(JSON.parse(str.trim()));
        const msg = writes[writes.length - 1];
        if (msg.method === 'initialize') {
          process.nextTick(() => child.stdout.emit('data', `${JSON.stringify({ id: msg.id, result: {} })}\n`));
        } else if (msg.method === 'thread/name/set') {
          // Simulate a chatty child dumping a large amount of stderr right as it answers —
          // this must never block the response or blow the timeout budget.
          child.stderr.emit('data', Buffer.alloc(64 * 1024, 'x').toString());
          process.nextTick(() => child.stdout.emit('data', `${JSON.stringify({ id: msg.id, result: { ok: true } })}\n`));
        }
      };
      return child;
    };
    // A large stderr dump must never block the RPC response: if the pipe backed up and
    // blocked the child, this would resolve via the 2s timeout as {state:'failed', ...
    // /timed out/} instead of the real mirrored result driven by the stdout replies below.
    const result = await setCodexThreadName({ threadId: 'th-1', name: 'x', spawnFn, timeoutMs: 2000 });
    assert.equal(result.state, 'mirrored');
  });

  test('a failed outcome includes the last ~2KB of stderr in its error', async () => {
    const spawnFn = () => {
      const child = new EventEmitter();
      child.stdin = { write: () => {} };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      child.stdin.write = (str) => {
        const msg = JSON.parse(str.trim());
        if (msg.method === 'initialize') {
          child.stderr.emit('data', 'diagnostic panic output from the child\n');
          process.nextTick(() => child.stdout.emit('data', `${JSON.stringify({ id: msg.id, result: {} })}\n`));
        } else if (msg.method === 'thread/name/set') {
          process.nextTick(() => child.stdout.emit('data', `${JSON.stringify({ id: msg.id, error: { code: -32603, message: 'internal error' } })}\n`));
        }
      };
      return child;
    };
    const result = await setCodexThreadName({ threadId: 'th-1', name: 'x', spawnFn, timeoutMs: 2000 });
    assert.equal(result.state, 'failed');
    assert.match(result.error, /diagnostic panic output from the child/);
  });
});

describe('a synchronous spawnFn throw is a failed outcome, never a rejection', () => {
  test('spawnFn that throws synchronously resolves {state:"failed"}, no rejection', async () => {
    const spawnFn = () => { throw new Error('synchronous spawn boom'); };
    let result;
    await assert.doesNotReject(async () => {
      result = await setCodexThreadName({ threadId: 'th-1', name: 'x', spawnFn, timeoutMs: 2000 });
    });
    assert.equal(result.state, 'failed');
  });
});

describe('readCodexThreadName —', () => {
  test('sends thread/read with {threadId, includeTurns:false} and maps thread.name/preview', async () => {
    const transport = makeFakeTransport({
      onWrite: (str, respond) => {
        const msg = JSON.parse(str);
        if (msg.method === 'initialize') respond(JSON.stringify({ id: msg.id, result: {} }));
        else if (msg.method === 'thread/read') {
          respond(JSON.stringify({
            id: msg.id,
            result: { thread: { id: 'th-1', name: 'Thread Name', preview: 'preview text' } },
          }));
        }
      },
    });
    const result = await readCodexThreadName({ threadId: 'th-1', transport });
    assert.deepEqual(transport.writes[2].params, { threadId: 'th-1', includeTurns: false });
    assert.deepEqual(result, { userName: 'Thread Name', preview: 'preview text' });
    assert.equal(transport.closeCalls, 1);
  });

  test('returns null when the RPC does not resolve to mirrored (e.g. unknown thread)', async () => {
    const transport = makeFakeTransport({
      onWrite: (str, respond) => {
        const msg = JSON.parse(str);
        if (msg.method === 'initialize') respond(JSON.stringify({ id: msg.id, result: {} }));
        else if (msg.method === 'thread/read') {
          respond(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'unknown thread' } }));
        }
      },
    });
    const result = await readCodexThreadName({ threadId: 'missing', transport });
    assert.equal(result, null);
  });
});

// writeCodexDefaultModel (lead-model switch): the same short-lived `codex app-server`
// stdio transport as the thread-name adapter above, used for `config/value/write`. Added here, not
// as a new file: tests/ is at its file-count ceiling.
describe('writeCodexDefaultModel —', () => {
  const { writeCodexDefaultModel } = require('../lib/codex-default-model');

  // A fake `codex app-server` child: records the spawn and every frame, answers per `script`.
  function fakeChild(script = {}) {
    const record = { spawns: [], writes: [], kills: 0 };
    const spawnFn = (cmd, args, opts) => {
      record.spawns.push({ cmd, args, env: opts && opts.env });
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => { record.kills += 1; };
      child.stdin = {
        write: (str) => {
          const msg = JSON.parse(str.trim());
          record.writes.push(msg);
          const answer = (payload) => process.nextTick(() => child.stdout.emit('data', `${JSON.stringify(payload)}\n`));
          if (msg.method === 'initialize') {
            if (script.initializeError) answer({ id: msg.id, error: { code: -32600, message: 'bad initialize' } });
            else if (!script.silent) answer({ id: msg.id, result: {} });
          } else if (msg.method === 'config/value/write') {
            if (script.writeError) answer({ id: msg.id, error: { code: -32000, message: 'config layer is read-only' } });
            else answer({ id: msg.id, result: { status: 'ok', version: 'v1', filePath: '/home/u/.codex/config.toml' } });
          }
        },
      };
      if (script.spawnErrorCode) process.nextTick(() => child.emit('error', Object.assign(new Error('spawn codex ENOENT'), { code: script.spawnErrorCode })));
      return child;
    };
    return { spawnFn, record };
  }

  test('spawns `codex app-server`, handshakes in order, writes {keyPath:"model", value, mergeStrategy:"replace"}, kills the child', async () => {
    const { spawnFn, record } = fakeChild();
    const result = await writeCodexDefaultModel({ model: '  gpt-5.6-terra ', spawnFn, timeoutMs: 2000 });
    assert.deepEqual(result, { state: 'written', reason: '', error: '', filePath: '/home/u/.codex/config.toml' });
    assert.equal(record.spawns.length, 1);
    assert.equal(record.spawns[0].cmd, 'codex');
    assert.deepEqual(record.spawns[0].args, ['app-server']);
    assert.ok(record.spawns[0].env && record.spawns[0].env.CODEX_HOME, 'CODEX_HOME is pinned for the child');
    assert.deepEqual(record.writes.map((w) => w.method), ['initialize', 'initialized', 'config/value/write']);
    assert.equal(record.writes[0].params.clientInfo.name, 'ctm');
    assert.equal(record.writes[1].id, undefined, 'initialized is a notification');
    assert.deepEqual(record.writes[2].params, { keyPath: 'model', value: 'gpt-5.6-terra', mergeStrategy: 'replace' });
    assert.equal(record.kills, 1);
  });

  test('the child is killed on every failure path: rpc error, initialize error, timeout, spawn error, sync spawn throw', async () => {
    let child = fakeChild({ writeError: true });
    let result = await writeCodexDefaultModel({ model: 'm', spawnFn: child.spawnFn, timeoutMs: 2000 });
    assert.equal(result.state, 'failed');
    assert.equal(result.reason, 'rpc_error');
    assert.match(result.error, /read-only/);
    assert.equal(child.record.kills, 1);

    child = fakeChild({ initializeError: true });
    result = await writeCodexDefaultModel({ model: 'm', spawnFn: child.spawnFn, timeoutMs: 2000 });
    assert.equal(result.state, 'failed');
    assert.deepEqual(child.record.writes.map((w) => w.method), ['initialize'], 'no write after a failed initialize');
    assert.equal(child.record.kills, 1);

    child = fakeChild({ silent: true });
    result = await writeCodexDefaultModel({ model: 'm', spawnFn: child.spawnFn, timeoutMs: 20 });
    assert.equal(result.state, 'failed');
    assert.equal(result.reason, 'timeout');
    assert.equal(child.record.kills, 1);

    child = fakeChild({ silent: true, spawnErrorCode: 'ENOENT' });
    result = await writeCodexDefaultModel({ model: 'm', spawnFn: child.spawnFn, timeoutMs: 2000 });
    assert.equal(result.state, 'failed');
    assert.equal(result.reason, 'binary_absent');
    assert.equal(child.record.kills, 1);

    let thrown = null;
    result = await writeCodexDefaultModel({ model: 'm', spawnFn: () => { thrown = new Error('boom'); throw thrown; }, timeoutMs: 2000 });
    assert.equal(result.state, 'failed');
    assert.equal(result.reason, 'transport_error');
    assert.ok(thrown, 'the spawn was attempted and its throw became a failed outcome');
  });

  test('an empty model never spawns anything', async () => {
    const { spawnFn, record } = fakeChild();
    const result = await writeCodexDefaultModel({ model: '   ', spawnFn });
    assert.equal(result.state, 'failed');
    assert.equal(result.reason, 'model_required');
    assert.equal(record.spawns.length, 0);
  });

  test('the new adapter does not require the UNWIRED codex-app-server-client', () => {
    const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'lib', 'codex-default-model.js'), 'utf8');
    assert.doesNotMatch(src.replace(/\/\/.*$/gm, ''), /require\(['"]\.\/codex-app-server-client['"]\)/);
  });
});

// listCodexModels (picker design): the Lead tab's Codex rows come from `model/list` over the
// SAME short-lived `codex app-server` transport as the default-model write above; the child is killed
// on every path. Added here, not as a new file: tests/ is at its file-count ceiling.
describe('listCodexModels —', () => {
  const { listCodexModels } = require('../lib/codex-default-model');

  function fakeListChild(script = {}) {
    const record = { spawns: [], writes: [], kills: 0 };
    const spawnFn = (cmd, args) => {
      record.spawns.push({ cmd, args });
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => { record.kills += 1; };
      child.stdin = {
        write: (str) => {
          const msg = JSON.parse(str.trim());
          record.writes.push(msg);
          const answer = (payload) => process.nextTick(() => child.stdout.emit('data', `${JSON.stringify(payload)}\n`));
          if (msg.method === 'initialize' && !script.silent) answer({ id: msg.id, result: {} });
          else if (msg.method === 'model/list') {
            if (script.listError) answer({ id: msg.id, error: { code: -32000, message: 'not signed in' } });
            else answer({ id: msg.id, result: { data: script.data || [], nextCursor: script.nextCursor || null } });
          }
        },
      };
      if (script.spawnErrorCode) process.nextTick(() => child.emit('error', Object.assign(new Error('spawn codex ENOENT'), { code: script.spawnErrorCode })));
      return child;
    };
    return { spawnFn, record };
  }

  test('spawns `codex app-server`, handshakes, asks model/list without hidden models, maps rows, kills the child', async () => {
    const { spawnFn, record } = fakeListChild({
      data: [
        { id: 'a', model: 'gpt-5.6-terra', displayName: 'GPT-5.6 Terra', description: 'fast', hidden: false, isDefault: true },
        { id: 'b', model: 'gpt-5.6-sol', displayName: 'GPT-5.6 Sol', description: '', hidden: false, isDefault: false },
        { id: 'c', model: 'old-one', displayName: 'Old', hidden: true },
      ],
    });
    const result = await listCodexModels({ spawnFn, timeoutMs: 2000 });
    assert.equal(result.state, 'listed');
    assert.deepEqual(result.models.map((m) => m.model), ['gpt-5.6-terra', 'gpt-5.6-sol']);
    assert.equal(result.models[0].isDefault, true);
    assert.equal(result.truncated, false);
    assert.deepEqual(record.spawns[0].args, ['app-server']);
    assert.deepEqual(record.writes.map((w) => w.method), ['initialize', 'initialized', 'model/list']);
    assert.equal(record.writes[2].params.includeHidden, false);
    assert.equal(record.kills, 1);
  });

  test('the child is killed on every failure path: rpc error, timeout, spawn error, sync spawn throw', async () => {
    let child = fakeListChild({ listError: true });
    let result = await listCodexModels({ spawnFn: child.spawnFn, timeoutMs: 2000 });
    assert.equal(result.state, 'failed');
    assert.equal(result.reason, 'rpc_error');
    assert.match(result.error, /not signed in/);
    assert.deepEqual(result.models, []);
    assert.equal(child.record.kills, 1);

    child = fakeListChild({ silent: true });
    result = await listCodexModels({ spawnFn: child.spawnFn, timeoutMs: 20 });
    assert.equal(result.reason, 'timeout');
    assert.equal(child.record.kills, 1);

    child = fakeListChild({ silent: true, spawnErrorCode: 'ENOENT' });
    result = await listCodexModels({ spawnFn: child.spawnFn, timeoutMs: 2000 });
    assert.equal(result.reason, 'binary_absent');
    assert.equal(child.record.kills, 1);

    result = await listCodexModels({ spawnFn: () => { throw new Error('boom'); }, timeoutMs: 2000 });
    assert.equal(result.state, 'failed');
    assert.equal(result.reason, 'transport_error');
  });

  test('a page with a nextCursor says it was truncated instead of pretending to be the whole list', async () => {
    const { spawnFn } = fakeListChild({ data: [{ id: 'a', model: 'm1', displayName: 'M1' }], nextCursor: 'more' });
    const result = await listCodexModels({ spawnFn, timeoutMs: 2000 });
    assert.equal(result.truncated, true);
  });
});
