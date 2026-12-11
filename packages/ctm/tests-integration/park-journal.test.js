'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  appendParkRecord,
  armParkFollowup,
  createParkAttemptRecorder,
  hostMemorySnapshot,
  parkJournalPath,
  readLastParkFollowup,
} = require('../lib/park-journal');

test('each park outcome records exactly once even when completion races', () => {
  const outcomes = [
    'session_not_found',
    'session_not_live',
    'session_not_resumable',
    'session_protected',
    'park_race_protected',
    'process_group_unavailable',
    'park_exit_unconfirmed',
    'success',
  ];
  for (const code of outcomes) {
    const records = [];
    const record = createParkAttemptRecorder({ append: item => records.push(item) });
    assert.equal(record({ event: code === 'success' ? 'park' : 'park-refused', code }), true);
    assert.equal(record({ event: 'park-refused', code: `${code}-late` }), false);
    assert.deepEqual(records, [{ event: code === 'success' ? 'park' : 'park-refused', code }]);
  }
});

test('park journal uses the private lifecycle log directory and preserves host truth', () => {
  assert.equal(
    parkJournalPath({ HOME: '/tmp/ctm-test-home' }),
    '/tmp/ctm-test-home/.memda/logs/ctm-park-journal.jsonl',
  );
  assert.deepEqual(hostMemorySnapshot({
    pressure: 'warn',
    signals: { swapPct: 0.75 },
    host: { memoryTotalBytes: 4 * 1024 * 1024, memoryUsedBytes: 1024 * 1024 },
  }, { pressureLevel: 'critical', liveCount: 3, liveRssMB: 512 }), {
    pressureLevel: 'critical',
    swapPct: 0.75,
    freeMB: 3,
    liveCount: 3,
    liveRssMB: 512,
  });
});

test('park journal appends JSONL and an unwritable journal never throws', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-park-journal-'));
  const filePath = path.join(dir, 'park.jsonl');
  assert.equal(appendParkRecord({ event: 'park', id: 's1' }, { filePath }), true);
  const record = JSON.parse(fs.readFileSync(filePath, 'utf8').trim());
  assert.equal(record.event, 'park');
  assert.equal(record.id, 's1');
  assert.ok(record.at);

  const brokenFs = {
    mkdirSync() { throw new Error('read only'); },
  };
  assert.doesNotThrow(() => appendParkRecord(
    { event: 'park-refused', id: 's2' },
    { filePath: '/unwritable/park.jsonl', fsModule: brokenFs },
  ));
  assert.equal(appendParkRecord(
    { event: 'park-refused', id: 's2' },
    { filePath: '/unwritable/park.jsonl', fsModule: brokenFs },
  ), false);
});

test('park followup resamples host state and records measured deltas', async () => {
  const records = [];
  let callback;
  armParkFollowup({
    id: 's1',
    reason: 'pressure',
    beforeHost: { swapPct: 0.8, freeMB: 100 },
    sampleHost: async () => ({
      pressure: 'normal',
      signals: { swapPct: 0.7 },
      host: { memoryTotalBytes: 500 * 1024 * 1024, memoryUsedBytes: 350 * 1024 * 1024 },
    }),
    runtime: () => ({ pressureLevel: 'normal', liveCount: 2, liveRssMB: 300 }),
    setTimeoutFn(fn, delay) {
      assert.equal(delay, 60_000);
      callback = fn;
      return { unref() {} };
    },
    filePath: '/unused/park.jsonl',
    fsModule: {
      mkdirSync() {},
      statSync() { return { size: 0 }; },
      appendFileSync(_file, line) { records.push(JSON.parse(line)); },
    },
  });
  await callback();
  assert.equal(records.length, 1);
  assert.equal(records[0].event, 'park-followup');
  assert.ok(Math.abs(records[0].deltaSwapPct + 0.1) < 1e-12);
  assert.equal(records[0].deltaFreeMB, 50);
  assert.equal(records[0].host.liveCount, 2);
});

// the park receipt carries the ledger's background lease summary, so an operator reading
// one refusal row can tell whether a background-shell protection was renewed or is about
// to lapse. The row must round-trip it verbatim and stay under the 2 KB journal budget.
test('gate.background round-trips on the refusal row and stays under 2 KB', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-park-journal-gate-'));
  const filePath = path.join(dir, 'park.jsonl');
  const background = { shells: 1, tasks: 1, firstSeenAt: 500, renewedAt: 5000, expiresAt: 7000, renewals: 2, capCrossed: 1 };
  const gate = {
    protections: ['idle', 'background-shell'], idleMs: 100, trueIdleMs: 90, cpuPct: 4,
    lastPtyOutputAt: 5, isActiveTab: true, visibilityGraceUntil: 6, liveStatus: 'idle', config: 'idle',
    background,
  };

  assert.equal(appendParkRecord({ event: 'park-refused', id: 's1', code: 'session_protected', gate }, { filePath }), true);
  const line = fs.readFileSync(filePath, 'utf8').trim();
  assert.ok(Buffer.byteLength(line) < 2048, `the refusal row must stay under 2 KB, got ${Buffer.byteLength(line)}`);
  const record = JSON.parse(line);
  assert.equal(record.event, 'park-refused');
  assert.deepEqual(record.gate.background, background, 'the lease summary round-trips verbatim');

  const recorderRows = [];
  const record2 = createParkAttemptRecorder({ append: item => recorderRows.push(item) });
  assert.equal(record2({ event: 'park-refused', id: 's2', code: 'session_protected', gate: { ...gate, background: null } }), true);
  assert.deepEqual(
    JSON.parse(JSON.stringify(recorderRows[0])).gate.background,
    null,
    'a gate with no non-leased entries carries background: null',
  );
});

test('last measured relief survives later refusal records and journal rotation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-park-journal-read-'));
  const filePath = path.join(dir, 'park.jsonl');
  fs.writeFileSync(`${filePath}.1`, [
    JSON.stringify({ event: 'park-followup', at: '2026-08-06T10:00:00.000Z', id: 'old' }),
    JSON.stringify({ event: 'park-refused', at: '2026-08-06T10:01:00.000Z', id: 'blocked' }),
    '',
  ].join('\n'));
  fs.writeFileSync(filePath, [
    JSON.stringify({ event: 'park-followup', at: '2026-08-06T11:00:00.000Z', id: 'new', deltaFreeMB: 128 }),
    JSON.stringify({ event: 'park-refused', at: '2026-08-06T11:01:00.000Z', id: 'blocked-again' }),
    '',
  ].join('\n'));
  assert.deepEqual(readLastParkFollowup({ filePath }), {
    event: 'park-followup',
    at: '2026-08-06T11:00:00.000Z',
    id: 'new',
    deltaFreeMB: 128,
  });
});
