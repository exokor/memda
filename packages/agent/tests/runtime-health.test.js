'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const runtimeHealth = require('../lib/runtime-health');

const previousFlag = process.env.MEMDA_RUNTIME_DIAGNOSTICS;

test.afterEach(() => {
  if (previousFlag === undefined) delete process.env.MEMDA_RUNTIME_DIAGNOSTICS;
  else process.env.MEMDA_RUNTIME_DIAGNOSTICS = previousFlag;
  runtimeHealth._resetForTests();
});

test('runtime health is disabled by default for packaged users', () => {
  delete process.env.MEMDA_RUNTIME_DIAGNOSTICS;
  runtimeHealth._resetForTests();
  runtimeHealth.recordOperation('brain.write.private@example.com', 25, { ok: true });
  const op = runtimeHealth.beginOperation('active.probe');
  op.end();
  const snap = runtimeHealth.snapshot();
  assert.equal(snap.enabled, false);
  assert.equal(snap.active.length, 0);
  assert.equal(snap.operations.length, 0);
});

test('runtime health records bounded operation summaries without private payloads', async () => {
  process.env.MEMDA_RUNTIME_DIAGNOSTICS = '1';
  runtimeHealth._resetForTests();

  runtimeHealth.recordOperation('brain.write./Users/example-test-user/project private@example.com', 25, { ok: true });
  const op = runtimeHealth.beginOperation('tool.extract.00000000-0000-4000-8000-000000000000');
  await new Promise((resolve) => setImmediate(resolve));
  op.end({ ok: false, error: { code: 'E_TEST' } });

  const snap = runtimeHealth.snapshot({ recentLimit: 5 });
  assert.equal(snap.active.length, 0);
  assert.equal(snap.operations.length, 2);
  assert.ok(snap.operations.some((row) => row.name.includes('/Users/<user>')));
  assert.ok(snap.operations.some((row) => row.name.includes('<uuid>')));
  assert.ok(!JSON.stringify(snap).includes('private@example.com'));
  assert.ok(snap.operations.some((row) => row.failed === 1 && row.lastError === 'E_TEST'));
});

test('runtime health reports active operation age', () => {
  process.env.MEMDA_RUNTIME_DIAGNOSTICS = '1';
  runtimeHealth._resetForTests();
  const op = runtimeHealth.beginOperation('active.probe', { lane: 'test' });
  const snap = runtimeHealth.snapshot();
  assert.equal(snap.active.length, 1);
  assert.equal(snap.active[0].name, 'active.probe');
  assert.equal(snap.active[0].meta.lane, 'test');
  op.end();
});

test('runtime health compact snapshots retain active operations without histories', () => {
  process.env.MEMDA_RUNTIME_DIAGNOSTICS = '1';
  runtimeHealth._resetForTests();
  runtimeHealth.recordOperation('completed.probe', 25, { ok: true });
  const op = runtimeHealth.beginOperation('active.probe', { lane: 'foreground' });
  const snap = runtimeHealth.snapshot({ compact: true });
  assert.equal(snap.active.length, 1);
  assert.equal(snap.active[0].name, 'active.probe');
  assert.deepEqual(snap.operations, []);
  assert.deepEqual(snap.recent, []);
  op.end();
});
