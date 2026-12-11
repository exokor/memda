'use strict';
// Every module-load setInterval must be registered
// through lib/perf-tracker.js's namedInterval() with {name, ms, owner} discoverable, and
// server.js's own module-scope source text must contain zero raw `setInterval(` call sites
// (they all route through namedInterval, whose owner is captured from the caller's file).
const assert = require('node:assert');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const perfTracker = require('../lib/perf-tracker');

test('namedInterval() registers {name, ms, owner} and listNamedIntervals() exposes it', () => {
  const before = perfTracker.listNamedIntervals().length;
  const handle = perfTracker.namedInterval('test:named-interval-registry-probe', () => {}, 999999);
  try {
    const rows = perfTracker.listNamedIntervals();
    assert.ok(rows.length >= before + 1, 'registry grows on registration');
    const row = rows.find((r) => r.name === 'test:named-interval-registry-probe');
    assert.ok(row, 'registered interval is listed by name');
    assert.strictEqual(row.ms, 999999);
    assert.ok(row.owner && typeof row.owner === 'string' && row.owner.length > 0, 'owner is a non-empty string');
    assert.ok(row.owner.includes('named-interval-registry.test.js'), 'owner is derived from the calling file');
    assert.ok(Number.isFinite(row.registeredAt));
  } finally {
    clearInterval(handle);
  }
});

test('server.js has zero raw setInterval( call sites at module scope', () => {
  const serverPath = path.join(__dirname, '..', 'server.js');
  const src = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const lines = src.split('\n');
  const offenders = [];
  lines.forEach((line, idx) => {
    if (/\bsetInterval\(/.test(line) && !/namedInterval/.test(line)) {
      offenders.push(`${idx + 1}: ${line.trim()}`);
    }
  });
  assert.deepStrictEqual(offenders, [], `raw setInterval( at module scope must route through namedInterval():\n${offenders.join('\n')}`);
});
