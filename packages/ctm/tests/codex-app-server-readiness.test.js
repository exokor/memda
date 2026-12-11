'use strict';

// Tests for lib/codex-app-server-readiness.js — the spike module. This module is NOT wired into any caller yet
// (server.js, lib/input-readiness.js, workers/state-detectors/codex.js are untouched); these
// tests exercise the module in isolation with a fake spawnFn.
//
// The `[manual]` real-CLI test that used to
// sit at the bottom of this file is deleted, not re-gated — a real codex rollout needs an
// isolated CODEX_HOME with copied auth material plus THREAD_ID, which release mode cannot
// supply and no lane ever set.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { awaitCodexThreadReady } = require('../lib/codex-app-server-readiness');

// A fake `codex app-server` child process: an EventEmitter with stdin.write / stdout data /
// kill(), so the module under test can't tell it apart from a real spawned process.
function fakeChild() {
  const child = new EventEmitter();
  child.stdin = { write: () => {} };
  child.stdout = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  return child;
}

// Drives the fake child's stdout as newline-delimited JSON, one message per emit call.
function emitLine(child, obj) {
  child.stdout.emit('data', Buffer.from(JSON.stringify(obj) + '\n'));
}

describe('codex-app-server-readiness — unsupported / fallback path', () => {
  test('spawnFn throwing synchronously (codex not on PATH) -> unsupported', async () => {
    const spawnFn = () => { throw Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }); };
    const result = await awaitCodexThreadReady('some-thread-id', { spawnFn, timeoutMs: 5000 });
    assert.equal(result.ready, false);
    assert.equal(result.source, 'unsupported');
    assert.match(result.detail, /ENOENT/);
  });

  test('child emits async "error" (ENOENT) -> unsupported', async () => {
    let child;
    const spawnFn = () => { child = fakeChild(); return child; };
    const p = awaitCodexThreadReady('some-thread-id', { spawnFn, timeoutMs: 5000 });
    // Let the module attach its handlers, then fire the spawn error asynchronously — this is
    // how Node actually reports ENOENT for child_process.spawn.
    setImmediate(() => child.emit('error', Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' })));
    const result = await p;
    assert.equal(result.ready, false);
    assert.equal(result.source, 'unsupported');
  });

  test('child exits immediately without speaking JSON-RPC -> unsupported', async () => {
    let child;
    const spawnFn = () => { child = fakeChild(); return child; };
    const p = awaitCodexThreadReady('some-thread-id', { spawnFn, timeoutMs: 5000 });
    setImmediate(() => child.emit('exit', 1, null));
    const result = await p;
    assert.equal(result.ready, false);
    assert.equal(result.source, 'unsupported');
  });

  test('thread/resume returns JSON-RPC method-not-found (-32601, old CLI) -> unsupported', async () => {
    let child;
    const spawnFn = () => { child = fakeChild(); return child; };
    const p = awaitCodexThreadReady('thread-1', { spawnFn, timeoutMs: 5000 });
    setImmediate(() => {
      emitLine(child, { id: 1, result: { userAgent: 'codex/0.99.0', codexHome: '/h', platformFamily: 'unix', platformOs: 'macos' } });
      emitLine(child, { error: { code: -32601, message: 'method not found: thread/resume' }, id: 2 });
    });
    const result = await p;
    assert.equal(result.ready, false);
    assert.equal(result.source, 'unsupported');
  });

  test('flag CTM_CODEX_APPSERVER_READINESS=0 short-circuits to unsupported without spawning', async () => {
    const prev = process.env.CTM_CODEX_APPSERVER_READINESS;
    process.env.CTM_CODEX_APPSERVER_READINESS = '0';
    try {
      // Re-require so the module re-reads the env var (it's read at call time, not module load,
      // so a plain require works here — no cache-busting needed).
      delete require.cache[require.resolve('../lib/codex-app-server-readiness')];
      const { awaitCodexThreadReady: fn } = require('../lib/codex-app-server-readiness');
      let spawned = false;
      const spawnFn = () => { spawned = true; return fakeChild(); };
      const result = await fn('thread-1', { spawnFn, timeoutMs: 1000 });
      assert.equal(result.ready, false);
      assert.equal(result.source, 'unsupported');
      assert.equal(spawned, false, 'must not spawn codex when the flag disables the path');
    } finally {
      if (prev === undefined) delete process.env.CTM_CODEX_APPSERVER_READINESS;
      else process.env.CTM_CODEX_APPSERVER_READINESS = prev;
      delete require.cache[require.resolve('../lib/codex-app-server-readiness')];
    }
  });
});

describe('codex-app-server-readiness — timeout', () => {
  test('no readiness signal within timeoutMs -> timeout', async () => {
    const spawnFn = () => fakeChild(); // never emits anything after spawn
    const result = await awaitCodexThreadReady('thread-1', { spawnFn, timeoutMs: 50 });
    assert.equal(result.ready, false);
    assert.equal(result.source, 'timeout');
  });
});

describe('codex-app-server-readiness — ready path (handshake simulated)', () => {
  test('thread/resume response with status idle -> ready, source thread/resume', async () => {
    let child;
    const spawnFn = () => { child = fakeChild(); return child; };
    const p = awaitCodexThreadReady('thread-1', { spawnFn, timeoutMs: 5000, excludeTurns: false });
    setImmediate(() => {
      emitLine(child, { id: 1, result: { userAgent: 'codex/0.146.0', codexHome: '/h', platformFamily: 'unix', platformOs: 'macos' } });
      emitLine(child, {
        id: 2,
        result: { thread: { id: 'thread-1', status: { type: 'idle' }, canAcceptDirectInput: true, turns: [] } },
      });
    });
    const result = await p;
    assert.equal(result.ready, true);
    assert.equal(result.source, 'thread/resume');
    assert.ok(typeof result.elapsedMs === 'number');
  });

  test('thread/status/changed notification for our thread can arrive first -> ready, source thread/status/changed', async () => {
    let child;
    const spawnFn = () => { child = fakeChild(); return child; };
    const p = awaitCodexThreadReady('thread-1', { spawnFn, timeoutMs: 5000 });
    setImmediate(() => {
      emitLine(child, { id: 1, result: { userAgent: 'codex/0.146.0', codexHome: '/h', platformFamily: 'unix', platformOs: 'macos' } });
      emitLine(child, { method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'idle' } } });
    });
    const result = await p;
    assert.equal(result.ready, true);
    assert.equal(result.source, 'thread/status/changed');
  });

  test('thread/status/changed for a DIFFERENT thread id is ignored', async () => {
    let child;
    const spawnFn = () => { child = fakeChild(); return child; };
    const p = awaitCodexThreadReady('thread-1', { spawnFn, timeoutMs: 200 });
    setImmediate(() => {
      emitLine(child, { id: 1, result: { userAgent: 'codex/0.146.0', codexHome: '/h', platformFamily: 'unix', platformOs: 'macos' } });
      emitLine(child, { method: 'thread/status/changed', params: { threadId: 'some-other-thread', status: { type: 'idle' } } });
    });
    const result = await p;
    // No matching signal ever arrives, so this must time out — not falsely report ready.
    assert.equal(result.ready, false);
    assert.equal(result.source, 'timeout');
  });
});
