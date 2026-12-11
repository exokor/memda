'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Run the recovery-logger in a temp dir so we don't touch the user's real log.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-diag-test-'));
process.env.MEMDA_RECOVERY_LOG_DIR = tmpDir;
process.env.MEMDA_RECOVERY_LOG = '0'; // suppress disk writes during this test

const {
  addDiagnostic,
  addDiagnostics,
  listDiagnostics,
  clearDiagnostics,
  getStats,
  MAX_DIAGNOSTICS,
} = require('../plugins/diagnostics');

test.beforeEach(() => {
  clearDiagnostics();
});

test('addDiagnostic: records a basic entry', () => {
  const d = addDiagnostic({
    level: 'error',
    message: 'thing broke',
    pluginId: 'foo',
    source: 'bundled',
  });
  assert.ok(d);
  assert.strictEqual(d.level, 'error');
  assert.strictEqual(d.message, 'thing broke');
  assert.strictEqual(d.pluginId, 'foo');
  assert.ok(d.timestamp);
  const entries = listDiagnostics();
  assert.strictEqual(entries.length, 1);
});

test('addDiagnostic: defaults level to warn for unknown values', () => {
  const d = addDiagnostic({ message: 'mild' });
  assert.strictEqual(d.level, 'warn');
});

test('addDiagnostic: returns null for non-object input', () => {
  assert.strictEqual(addDiagnostic(null), null);
  assert.strictEqual(addDiagnostic('string'), null);
});

test('addDiagnostic: dedupes identical recent entries', () => {
  addDiagnostic({ level: 'error', message: 'same', component: 'x' });
  addDiagnostic({ level: 'error', message: 'same', component: 'x' });
  addDiagnostic({ level: 'error', message: 'same', component: 'x' });
  assert.strictEqual(listDiagnostics().length, 1);
});

test('addDiagnostics: bulk-record', () => {
  const stored = addDiagnostics([
    { level: 'warn', message: 'a' },
    { level: 'error', message: 'b' },
    { level: 'warn', message: 'c' },
  ]);
  assert.strictEqual(stored.length, 3);
  assert.strictEqual(listDiagnostics().length, 3);
});

test('listDiagnostics: filter by component', () => {
  addDiagnostic({ level: 'warn', message: 'a' }, { component: 'skill-loader' });
  addDiagnostic({ level: 'warn', message: 'b' }, { component: 'provider-registry' });
  const skillOnly = listDiagnostics({ component: 'skill-loader' });
  assert.strictEqual(skillOnly.length, 1);
  assert.strictEqual(skillOnly[0].message, 'a');
});

test('listDiagnostics: filter by level', () => {
  addDiagnostic({ level: 'warn', message: 'a' });
  addDiagnostic({ level: 'error', message: 'b' });
  const errs = listDiagnostics({ level: 'error' });
  assert.strictEqual(errs.length, 1);
  assert.strictEqual(errs[0].message, 'b');
});

test('listDiagnostics: filter by pluginId', () => {
  addDiagnostic({ level: 'warn', message: 'a', pluginId: 'foo' });
  addDiagnostic({ level: 'warn', message: 'b', pluginId: 'bar' });
  const fooOnly = listDiagnostics({ pluginId: 'foo' });
  assert.strictEqual(fooOnly.length, 1);
});

test('listDiagnostics: limit returns most-recent', () => {
  addDiagnostic({ level: 'warn', message: '1' });
  addDiagnostic({ level: 'warn', message: '2' });
  addDiagnostic({ level: 'warn', message: '3' });
  const last2 = listDiagnostics({ limit: 2 });
  assert.strictEqual(last2.length, 2);
  assert.strictEqual(last2[0].message, '2');
  assert.strictEqual(last2[1].message, '3');
});

test('getStats: counts by level + component', () => {
  addDiagnostic({ level: 'error', message: '1' }, { component: 'a' });
  addDiagnostic({ level: 'warn', message: '2' }, { component: 'a' });
  addDiagnostic({ level: 'warn', message: '3' }, { component: 'b' });
  const s = getStats();
  assert.strictEqual(s.total, 3);
  assert.strictEqual(s.byLevel.error, 1);
  assert.strictEqual(s.byLevel.warn, 2);
  assert.strictEqual(s.byComponent.a, 2);
  assert.strictEqual(s.byComponent.b, 1);
});

test('addDiagnostic: ring buffer caps at MAX_DIAGNOSTICS', () => {
  // Force unique messages so dedupe doesn't kick in.
  for (let i = 0; i < MAX_DIAGNOSTICS + 50; i++) {
    addDiagnostic({ level: 'warn', message: `entry-${i}` });
  }
  const all = listDiagnostics();
  assert.strictEqual(all.length, MAX_DIAGNOSTICS);
  // Last entry should be the newest
  assert.strictEqual(all[all.length - 1].message, `entry-${MAX_DIAGNOSTICS + 49}`);
});

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
