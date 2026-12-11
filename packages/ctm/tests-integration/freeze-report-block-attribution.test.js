'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parsePerfLagLines, runBlockAttributionReport } = require('../bin/freeze-telemetry-report');

const script = path.join(__dirname, '..', 'bin', 'freeze-telemetry-report.js');

// Lines shaped exactly like server.js:11097's console.warn template — note the em dash
// (U+2014), not a hyphen, between "blocked Nms" and "active op:".
function fixtureLines() {
  return [
    // named op, critical (>= 2000ms), with a signal.
    '[perf-lag] Event loop blocked 2500ms — active op: broadcast:buildPayloads (2400ms) incident=abc123 sessions=4 lockBusyΔ=0 mainCpu=90% processCpu=85% attribution={signal:main-db-write,mainCpuPct:90,processCpuPct:85,gcMs:12,majorFaults:0,minorFaults:3,involCtx:1,freePagesPct:40,sync:none,overlapMs:na,owner:none,sql:none} memory={rssMB:512,heapMB:200,externalMB:10,arrayBuffersMB:1,rssDeltaMB:2}',
    // unknown op, critical (>= 2000ms), no signal captured -> '(unattributed)'.
    '[perf-lag] Event loop blocked 3100ms — active op: (unknown) (0ms) incident=def456 sessions=4',
    // named op, sub-critical (< 2000ms).
    '[perf-lag] Event loop blocked 400ms — active op: apiSessionMessages (350ms) incident=ghi789 attribution={signal:read-pool-wait,mainCpuPct:10,processCpuPct:20,gcMs:0,majorFaults:0,minorFaults:0,involCtx:0,freePagesPct:60,sync:none,overlapMs:na,owner:none,sql:none} memory={rssMB:400,heapMB:150,externalMB:5,arrayBuffersMB:1,rssDeltaMB:0}',
    // named op again, critical, same signal as the first line -> tests aggregation.
    '[perf-lag] Event loop blocked 2200ms — active op: broadcast:buildPayloads (2100ms) incident=jkl012 attribution={signal:main-db-write,mainCpuPct:80,processCpuPct:70,gcMs:5,majorFaults:0,minorFaults:1,involCtx:0,freePagesPct:50,sync:none,overlapMs:na,owner:none,sql:none} memory={rssMB:500,heapMB:190,externalMB:9,arrayBuffersMB:1,rssDeltaMB:1}',
    'unrelated log line that must not match',
  ].join('\n');
}

test('parsePerfLagLines extracts blockedMs, op, and signal from known-shaped lines', () => {
  const entries = parsePerfLagLines(fixtureLines());
  assert.equal(entries.length, 4);
  assert.equal(entries[0].blockedMs, 2500);
  assert.equal(entries[0].op, 'broadcast:buildPayloads');
  assert.equal(entries[0].signal, 'main-db-write');
  assert.equal(entries[1].op, '(unknown)');
  assert.equal(entries[1].signal, '(unattributed)');
});

test('runBlockAttributionReport computes correct percentages and op table from a fixture file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-freeze-report-'));
  const logPath = path.join(dir, 'ctm.err');
  fs.writeFileSync(logPath, fixtureLines());

  const originalLog = console.log;
  console.log = () => {}; // suppress the printed report body; assert on the return value
  let result;
  try {
    result = runBlockAttributionReport({ logPath });
  } finally {
    console.log = originalLog;
  }

  assert.equal(result.total, 4);
  // 3 of the 4 lines are >= 2000ms; of those, 2 are named ('broadcast:buildPayloads' x2),
  // 1 is '(unknown)'.
  assert.equal(result.criticalCount, 3);
  assert.equal(result.criticalNamedCount, 2);
  assert.equal(Math.round(result.namedPct * 10) / 10, Math.round((2 / 3) * 1000) / 10);
  assert.equal(result.bySignal['main-db-write'], 2);
  assert.equal(result.bySignal['(unattributed)'], 1);
  assert.equal(result.bySignal['read-pool-wait'], 1);
  assert.deepEqual(result.topOps[0], { op: 'broadcast:buildPayloads', count: 2 });
});

test('runBlockAttributionReport reports empty, ok:true for a missing file (no crash)', () => {
  const originalLog = console.log;
  console.log = () => {};
  let result;
  try {
    result = runBlockAttributionReport({ logPath: '/nonexistent/path/ctm.err' });
  } finally {
    console.log = originalLog;
  }
  assert.equal(result.ok, true);
  assert.equal(result.empty, true);
});

test('CLI: node bin/freeze-telemetry-report.js --block-attribution <path> is read-only and exits 0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-freeze-report-cli-'));
  const logPath = path.join(dir, 'ctm.err');
  fs.writeFileSync(logPath, fixtureLines());
  const result = spawnSync(process.execPath, [script, '--block-attribution', logPath], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /count by signal/);
  assert.match(result.stdout, /top named ops/);
  assert.match(result.stdout, /broadcast:buildPayloads/);
});
