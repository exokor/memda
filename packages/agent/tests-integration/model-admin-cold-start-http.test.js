'use strict';

delete process.env.CTM_PROCESS_ROLE;

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const fixture = path.resolve(__dirname, '..', 'tests', 'fixtures', 'model-admin-cold-server-child.js');

test('first model-admin HTTP request uses a preloaded handler under the foreground tripwire', () => {
  const child = spawnSync(process.execPath, [fixture], {
    cwd: path.resolve(__dirname, '..'),
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env },
  });

  assert.equal(child.status, 0, child.stderr || child.stdout);
  const result = JSON.parse(child.stdout.trim().split('\n').at(-1));
  assert.equal(result.readResponse.statusCode, 200, JSON.stringify(result));
  assert.deepEqual(JSON.parse(result.readResponse.raw), {
    ok: true,
    operation: 'modelAdminRequest',
    path: '/api/models/providers',
  });
  assert.equal(result.writeResponse.statusCode, 200, JSON.stringify(result));
  assert.deepEqual(JSON.parse(result.writeResponse.raw), {
    ok: true,
    operation: 'modelAdminRequest',
    path: '/api/models/local-runtime/toggle',
    requestBody: { enabled: true },
  });
  assert.deepEqual(result.violations, []);
});
