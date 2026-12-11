'use strict';

// The eager Memda base probe in public/js/memda-core.js must not run on
// the phone page.
//
// memda-core.js resolves the Memda port by fetching
// `http://localhost:<ctmPort+1>/api/memda/health` at module load. On the phone
// page (/m/) that host is the PHONE's own loopback, which the /m/ CSP refuses —
// so every phone load logged a CSP violation for a probe nothing there uses
// (the phone reaches Memda through the private API transport; no phone view
// calls `MemdaCore.api*`).
//
// Loading the module with `location.pathname === '/m/'` issues zero
//        fetch calls.
// Loading it with `location.pathname === '/'` still issues the probe
//        (desktop behaviour unchanged).
//
// The module is a browser IIFE (`location`, `fetch`, `AbortSignal` globals), so
// it is loaded into a vm sandbox rather than required.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MEMDA_CORE_JS = fs.readFileSync(
  path.join(__dirname, '../public/js/memda-core.js'), 'utf8');

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

// Load memda-core.js at `pathname` in a browser-shaped sandbox and return the
// fetch calls the load made.
function loadMemdaCore(pathname) {
  const calls = [];
  const sandbox = {
    location: { pathname, port: '', protocol: 'http:', hostname: 'localhost', origin: 'http://localhost:3456' },
    fetch(url, opts) {
      calls.push({ url: String(url), opts });
      return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
    },
    AbortSignal,
    AbortController,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(MEMDA_CORE_JS, sandbox, { filename: 'memda-core.js' });
  return { sandbox, calls };
}

test('the phone page (/m/) never probes the localhost Memda port', async () => {
  const { sandbox, calls } = loadMemdaCore('/m/');
  await flush();
  assert.deepEqual(calls, [], 'no fetch is issued at load on /m/');
  assert.ok(sandbox.window.MemdaCore, 'the module still exported its global');
});

test('the bare /m redirect target is also silent', async () => {
  const { calls } = loadMemdaCore('/m');
  await flush();
  assert.deepEqual(calls, []);
});

test('desktop still issues the eager probe', async () => {
  const { sandbox, calls } = loadMemdaCore('/');
  await flush();
  assert.equal(calls.length, 1, 'exactly one probe fetch at load on desktop');
  assert.equal(calls[0].url, 'http://localhost:3457/api/memda/health');
  assert.ok(sandbox.window.MemdaCore, 'the module still exported its global');
});

test('a desktop deep link also probes', async () => {
  const { calls } = loadMemdaCore('/index.html');
  await flush();
  assert.equal(calls.length, 1);
});
