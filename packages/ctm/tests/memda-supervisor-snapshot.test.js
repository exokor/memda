'use strict';

// Unit test for the extracted /healthz readings cache
// (docs: lib/memda-supervisor-snapshot.js). Pure module — no fs, no server, no
// real Memda. Covers the field-present merge semantics and
// the exact snapshot field shape/values mcpMonitorSnapshot() used to inline.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHealthzReadings, applyLedgerStatus, healthzSnapshotFields } = require('../lib/memda-supervisor-snapshot');

test('createHealthzReadings starts with every reading null', () => {
  const readings = createHealthzReadings();
  assert.deepEqual(readings, {
    ledgerError: null,
    wal: null,
    jobsStale: null,
    eventLoopP99Ms: null,
    governor: null,
    walAt: null,
    jobsStaleAt: null,
    governorAt: null,
    code: null,
    codeIdentity: null,
    schema: null,
    brainQuery: null,
  });
});

test('applyLedgerStatus merges every present field and stamps the three ages from nowFn', () => {
  let now = 1000;
  const readings = createHealthzReadings();
  const code = { bootSha: 'b', headSha: 'h', stale: false, memory: { pid: 42 } };
  const schema = { version: 3, targetVersion: 3, ahead: false };
  const ok = applyLedgerStatus(readings, {
    ok: true,
    ledgerError: null,
    wal: { bytes: 10 },
    jobsStale: [],
    governor: { paused: false },
    memdaEventLoopP99Ms: 12,
    code,
    schema,
    brainQuery: { ok: true },
  }, { nowFn: () => now, pid: 42, generation: 7 });

  assert.equal(ok, true);
  assert.equal(readings.ledgerError, null);
  assert.deepEqual(readings.wal, { bytes: 10 });
  assert.deepEqual(readings.jobsStale, []);
  assert.deepEqual(readings.governor, { paused: false });
  assert.equal(readings.eventLoopP99Ms, 12);
  assert.equal(readings.code, code);
  assert.deepEqual(readings.codeIdentity, { pid: 42, generation: 7 });
  assert.equal(readings.schema, schema);
  assert.deepEqual(readings.brainQuery, { ok: true });
  // All three stamps come from the same injected clock at merge time.
  assert.equal(readings.walAt, 1000);
  assert.equal(readings.jobsStaleAt, 1000);
  assert.equal(readings.governorAt, 1000);
  now = 2000;
});

test('applyLedgerStatus is field-present-only: a partial response never blanks a cached reading', () => {
  const readings = createHealthzReadings();
  applyLedgerStatus(readings, { ok: true, ledgerError: null, wal: { bytes: 1 }, jobsStale: [1] }, { nowFn: () => 5, pid: 1, generation: 1 });
  // A fake with only {ok, ledgerError} — must not clear wal/jobsStale.
  applyLedgerStatus(readings, { ok: true, ledgerError: 'boom' }, { nowFn: () => 9, pid: 1, generation: 1 });
  assert.equal(readings.ledgerError, 'boom');
  assert.deepEqual(readings.wal, { bytes: 1 });
  assert.deepEqual(readings.jobsStale, [1]);
  assert.equal(readings.walAt, 5); // untouched by the second response
});

test('applyLedgerStatus ignores a failed response and returns false', () => {
  const readings = createHealthzReadings();
  applyLedgerStatus(readings, { ok: true, ledgerError: null, wal: { bytes: 1 } }, { nowFn: () => 1, pid: 1, generation: 1 });
  const ok = applyLedgerStatus(readings, { ok: false, ledgerError: 'nope' }, { nowFn: () => 2, pid: 1, generation: 1 });
  assert.equal(ok, false);
  assert.equal(readings.ledgerError, null); // unchanged
  assert.deepEqual(readings.wal, { bytes: 1 });
});

test('healthzSnapshotFields emits the exact mcpMonitorSnapshot field shape with ages, and gates code by pid+generation', () => {
  const code = { memory: { pid: 42 } };
  const readings = {
    ...createHealthzReadings(),
    ledgerError: null,
    wal: { bytes: 3 },
    walAt: 100,
    jobsStale: ['j'],
    jobsStaleAt: 200,
    governor: { paused: true },
    governorAt: 300,
    eventLoopP99Ms: 7,
    code,
    codeIdentity: { pid: 42, generation: 9 },
    schema: { version: 1 },
    brainQuery: { ok: true },
  };
  const fields = healthzSnapshotFields(readings, { nowFn: () => 500, currentPid: 42, mcpGeneration: 9 });
  assert.deepEqual(fields, {
    foreground_ledger_error: null,
    wal: { bytes: 3 },
    wal_age_ms: 400,
    jobs_stale: ['j'],
    jobs_stale_age_ms: 300,
    governor: { paused: true },
    governor_age_ms: 200,
    memda_event_loop_p99_ms: 7,
    code,
    schema: { version: 1 },
    brain_query: { ok: true },
  });

  // A stale generation (respawn) drops the previous daemon's code report.
  const stale = healthzSnapshotFields(readings, { nowFn: () => 500, currentPid: 42, mcpGeneration: 10 });
  assert.equal(stale.code, null);
  // No current pid (e.g. nothing supervised) also drops it.
  const noPid = healthzSnapshotFields(readings, { nowFn: () => 500, currentPid: null, mcpGeneration: 9 });
  assert.equal(noPid.code, null);
});

test('healthzSnapshotFields reports null ages before the first tick', () => {
  const fields = healthzSnapshotFields(createHealthzReadings(), { nowFn: () => 500, currentPid: null, mcpGeneration: 0 });
  assert.equal(fields.wal_age_ms, null);
  assert.equal(fields.jobs_stale_age_ms, null);
  assert.equal(fields.governor_age_ms, null);
});
