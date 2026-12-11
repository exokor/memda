'use strict';
// @test-inputs: ../tools/test-runner-adapter.js ../tools/test-runner-adapter/

// The exitHang detail line (tools/test-runner-adapter.js exitHangDetail): the launcher classifies BOTH a
// post-test stall (records done, process never exited) and a file-timeout kill with every record so far
// passing as exitHang. Only the first is a hang; the second is a TIER TIMEOUT, and the line says so.

const test = require('node:test');
const assert = require('node:assert/strict');
const { exitHangDetail } = require('../tools/test-runner-adapter.js');

const base = {
  records: [{ ok: true }, { ok: true }, { ok: true }],
  durationMs: 60_100,
  hostLoad: { startLoadavg1: 40, endLoadavg1: 41, availableParallelism: 16 },
  hostIdleCores: 0.5,
  foreignTestProcs: 7,
  diagnosticReports: [],
};

test('a file-timeout kill with all records so far passing reads TIER TIMEOUT at the tier budget, not EXIT-HANG', () => {
  const line = exitHangDetail({ ...base, timedOut: true, postTestStall: false, fileTimeoutMs: 60_000 });
  assert.match(line, /^TIER TIMEOUT at 60 s — the file was still running; the 3 TAP record\(s\) so far all passed \(not a hang: /);
  assert.doesNotMatch(line, /EXIT-HANG/);
  assert.match(line, /loadavg 40 → 41 on 16 cores, idle 0\.5 cores, foreign 7\); diagnostic report\(s\): none$/);
});

test('a post-test stall stays EXIT-HANG, even when the file timeout also fired', () => {
  for (const timedOut of [false, true]) {
    const line = exitHangDetail({ ...base, timedOut, postTestStall: true, fileTimeoutMs: 60_000 });
    assert.match(line, /^EXIT-HANG — all 3 TAP records passed but the process never printed its plan \(stalled 60100 ms; /);
  }
});

test('an unknown tier budget is n/a, never a made-up number', () => {
  const line = exitHangDetail({ ...base, timedOut: true, postTestStall: false });
  assert.match(line, /^TIER TIMEOUT at n\/a s — /);
});
