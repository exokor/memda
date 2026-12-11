'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('trackError enriches provider errors with status, provider, model, and sanitized raw detail', async () => {
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  const oldTelemetry = process.env.MEMDA_TELEMETRY;
  const oldTelemetryUrl = process.env.MEMDA_TELEMETRY_URL;
  const oldFetch = global.fetch;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-telemetry-error-'));
  const modulePath = require.resolve('../telemetry');
  try {
    process.env.MEMDA_DATA_DIR = tempDir;
    process.env.MEMDA_TELEMETRY = '1'; // telemetry is opt-in
    process.env.MEMDA_TELEMETRY_URL = 'http://127.0.0.1/telemetry-error-test';
    delete require.cache[modulePath];
    const telemetry = require('../telemetry');
    let payload = null;
    global.fetch = async (_url, opts) => {
      payload = JSON.parse(opts.body);
      return { ok: true };
    };

    const err = new Error('400 status code (no body)');
    err.providerError = {
      type: 'provider_rejected',
      status: 400,
      provider: 'anthropic',
      model: 'claude-test',
      rawMessage: 'Bad request for sk-test-secret from /Users/example-alice/project',
    };

    telemetry.trackError('initiative', err);
    await telemetry.flush();

    assert.ok(payload, 'expected telemetry payload');
    assert.equal(payload.events.length, 1);
    assert.equal(payload.events[0].e, 'error');
    assert.equal(payload.events[0].m.source, 'initiative');
    assert.match(payload.events[0].m.message, /provider_rejected status=400 provider=anthropic model=claude-test/);
    assert.equal(payload.events[0].m.provider_error_type, 'provider_rejected');
    assert.equal(payload.events[0].m.status, 400);
    assert.equal(payload.events[0].m.provider, 'anthropic');
    assert.equal(payload.events[0].m.model, 'claude-test');
    // An absolute path is cut to its basename.
    assert.equal(payload.events[0].m.provider_error_raw, 'Bad request for <key> from project');
  } finally {
    global.fetch = oldFetch;
    if (oldDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = oldDataDir;
    if (oldTelemetry === undefined) delete process.env.MEMDA_TELEMETRY;
    else process.env.MEMDA_TELEMETRY = oldTelemetry;
    if (oldTelemetryUrl === undefined) delete process.env.MEMDA_TELEMETRY_URL;
    else process.env.MEMDA_TELEMETRY_URL = oldTelemetryUrl;
    delete require.cache[modulePath];
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
});

test('trackError merges scheduler telemetry context from error objects', async () => {
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  const oldTelemetry = process.env.MEMDA_TELEMETRY;
  const oldTelemetryUrl = process.env.MEMDA_TELEMETRY_URL;
  const oldFetch = global.fetch;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-telemetry-scheduler-'));
  const modulePath = require.resolve('../telemetry');
  try {
    process.env.MEMDA_DATA_DIR = tempDir;
    process.env.MEMDA_TELEMETRY = '1'; // telemetry is opt-in
    process.env.MEMDA_TELEMETRY_URL = 'http://127.0.0.1/telemetry-scheduler-test';
    delete require.cache[modulePath];
    const telemetry = require('../telemetry');
    let payload = null;
    global.fetch = async (_url, opts) => {
      payload = JSON.parse(opts.body);
      return { ok: true };
    };

    const err = new Error('worker request timed out after 120000ms');
    err.telemetryContext = {
      scheduler_job: 'think',
      scheduler_pool: 'llm',
      worker_timeout_ms: 120000,
      worker_request_ms: 120001,
      default_provider: 'openai',
      default_model: 'gpt-5.3-codex',
    };

    telemetry.trackError('think', err);
    await telemetry.flush();

    assert.ok(payload, 'expected telemetry payload');
    assert.equal(payload.events.length, 1);
    const meta = payload.events[0].m;
    assert.equal(meta.source, 'think');
    assert.equal(meta.scheduler_job, 'think');
    assert.equal(meta.scheduler_pool, 'llm');
    assert.equal(meta.worker_timeout_ms, 120000);
    assert.equal(meta.worker_request_ms, 120001);
    assert.equal(meta.default_provider, 'openai');
    assert.equal(meta.default_model, 'gpt-5.3-codex');
  } finally {
    global.fetch = oldFetch;
    if (oldDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = oldDataDir;
    if (oldTelemetry === undefined) delete process.env.MEMDA_TELEMETRY;
    else process.env.MEMDA_TELEMETRY = oldTelemetry;
    if (oldTelemetryUrl === undefined) delete process.env.MEMDA_TELEMETRY_URL;
    else process.env.MEMDA_TELEMETRY_URL = oldTelemetryUrl;
    delete require.cache[modulePath];
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
});

// Every
// absolute path is cut to its basename, not only a home directory's.
test('trackError scrubs /home/x/a/b.js and C:\\Users\\x\\b.js to b.js', async () => {
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  const oldTelemetry = process.env.MEMDA_TELEMETRY;
  const oldTelemetryUrl = process.env.MEMDA_TELEMETRY_URL;
  const oldFetch = global.fetch;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-telemetry-paths-'));
  const modulePath = require.resolve('../telemetry');
  try {
    process.env.MEMDA_DATA_DIR = tempDir;
    process.env.MEMDA_TELEMETRY = '1';
    process.env.MEMDA_TELEMETRY_URL = 'http://127.0.0.1/telemetry-paths-test';
    delete require.cache[modulePath];
    const telemetry = require('../telemetry');
    let payload = null;
    global.fetch = async (_url, opts) => { payload = JSON.parse(opts.body); return { ok: true }; };

    const err = new Error('open /home/x/a/b.js failed; also C:\\Users\\x\\b.js and /root/s/t.js');
    err.stack = `${err.message}\n    at run (/home/x/proj/app/agent.js:12:3)\n    at main (/Users/x/p/q.js:1:1)`;
    telemetry.trackError('paths-test', err);
    await telemetry.flush();

    assert.ok(payload, 'expected a telemetry payload');
    const meta = payload.events.find((e) => e.e === 'error').m;
    assert.equal(meta.message, 'open b.js failed; also b.js and t.js');
    assert.equal(meta.stack, 'open b.js failed; also b.js and t.js |     at run (agent.js:12:3) |     at main (q.js:1:1)');
    assert.doesNotMatch(JSON.stringify(meta), /\/home\/|\/Users\/|\/root\/|C:\\\\Users/);
    // An http(s) URL keeps its own path.
    telemetry.trackError('paths-test', new Error('GET http://localhost:11434/api/tags failed'));
    await telemetry.flush();
    assert.equal(payload.events.find((e) => e.e === 'error').m.message, 'GET http://localhost:11434/api/tags failed');
  } finally {
    global.fetch = oldFetch;
    if (oldDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = oldDataDir;
    if (oldTelemetry === undefined) delete process.env.MEMDA_TELEMETRY;
    else process.env.MEMDA_TELEMETRY = oldTelemetry;
    if (oldTelemetryUrl === undefined) delete process.env.MEMDA_TELEMETRY_URL;
    else process.env.MEMDA_TELEMETRY_URL = oldTelemetryUrl;
    delete require.cache[modulePath];
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
