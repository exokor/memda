'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
// Migrated from an ad-hoc "next top-level function
// boundary" heuristic to the shared brace-balanced slicer.
const { extractFunctionSource } = require('./helpers/source-slice.js');

function extractFunction(name) {
  return extractFunctionSource(source, name, { kind: 'function' }).text;
}

function loadRoute() {
  const sandbox = {
    Buffer,
    HOST_PATH_STATUS_LIMIT: 250,
    inspectHostPaths: async (paths) => paths.map((value) => ({ path: value, directory: value === '/tmp' })),
    sendJsonResponse: (res, status, body) => { res.status = status; res.body = body; },
  };
  vm.runInNewContext([
    extractFunction('readJsonRequestBody'),
    extractFunction('apiPathStatus'),
    'this.apiPathStatus = apiPathStatus;',
  ].join('\n'), sandbox);
  return sandbox.apiPathStatus;
}

async function invoke(body) {
  const req = new EventEmitter();
  const res = {};
  const pending = loadRoute()(req, res);
  const payload = Buffer.from(body);
  req.emit('data', payload);
  req.emit('end');
  await pending;
  return res;
}

test('path-status returns bounded directory verdicts', async () => {
  const res = await invoke(JSON.stringify({ paths: ['/tmp', '/missing'] }));
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(JSON.stringify(res.body)), {
    ok: true,
    paths: [
      { path: '/tmp', directory: true },
      { path: '/missing', directory: false },
    ],
  });
});

test('path-status rejects malformed and oversized path lists', async () => {
  assert.equal((await invoke('{')).status, 400);
  const tooMany = Array.from({ length: 251 }, (_, index) => `/tmp/${index}`);
  const limited = await invoke(JSON.stringify({ paths: tooMany }));
  assert.equal(limited.status, 400);
  assert.equal(limited.body.error, 'too_many_paths');
});

test('path-status returns 413 after draining an oversized request', async () => {
  const res = await invoke(JSON.stringify({ paths: ['x'.repeat(140 * 1024)] }));
  assert.equal(res.status, 413);
  assert.equal(res.body.error, 'payload_too_large');
});
