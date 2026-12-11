'use strict';
const S = require('../state');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');



function tempCwd(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-step-retry-'));
  fs.writeFileSync(path.join(cwd, 'README.md'), 'retry fixture\n');
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return cwd;
}

function transcriptRecords() {
  const records = [];
  return {
    records,
    transcript: {
      ensureSession() {}, appendUserMessage() {},
      appendRuntimeEvent(data, payload) { records.push(payload || { partType: 'runtime_event', data }); },
      appendLaneEvent(data) { records.push({ partType: 'lane_event', data }); },
      appendPart(record) { records.push(record); },
    },
  };
}

// Every runAgentLoop caller passes a snapshot-service stub unless snapshots are
// under test: the default service spawns git in
// captureStepStart/captureStepFinish (coding/side-git-snapshot.js). This file
// runs the loop 60 times; a git child that outlives an aborted turn can keep the
// test process alive until the kill, which the flaky rule then turns into a FAIL.
// Same stub as tests/coding-turn-continue.test.js; a test that provides its own
// snapshotService in `extra` still wins.
function noSnapshotCost() {
  return {
    async captureStepStart() { return { boundaryId: 'test-boundary' }; },
    async captureToolInput() { return null; },
    async captureStepFinish() { return { boundaryId: 'test-boundary', turnDiff: null }; },
  };
}

// Every run schedules a REAL one-shot journal writer (lib/coding-journal-writer-child-client.js
// forks workers/coding-journal-writer-child.js, which opens its own brain DB) and the
// last fork's IPC channel keeps this process alive after the plan would have
// printed; under host load that child outlives the file budget. The
// orchestrator's `journalDispatcher` seam replaces the fork (same stub as
// session-memory-hooks.test.js and gap2-knowledge-supersession.test.js).
function noJournalFork() {
  return { dispatchEntry: async () => null, dispatchSegment: async () => null };
}

function quickRetryOptions(extra = {}) {
  return {
    snapshotService: noSnapshotCost(),
    journalDispatcher: noJournalFork(),
    maxTurns: 1,
    headless: true,
    benchmark: true,
    stepRetryMax: 4,
    runRetryMax: 8,
    providerRetries: 0,
    retryRandom: () => 0,
    retrySleep: async () => {},
    codingIntent: { kind: 'read_only', readOnly: true, expectsChange: false, reason: 'test' },
    ...extra,
  };
}

function unresolvedRuntimeRows(records) {
  const latest = new Map();
  for (const row of records) {
    if (!['runtime_turn', 'runtime_item', 'step_finish'].includes(row.partType)) continue;
    const id = row.partType === 'runtime_turn'
      ? row.data?.turnId
      : (row.partType === 'runtime_item' ? row.data?.itemId : row.data?.messageId);
    latest.set(`${row.partType}:${id}`, row);
  }
  return [...latest.values()].filter((row) => ['retrying', 'in_progress'].includes(row.data?.status));
}

// Under mocked setTimeout: arm a simulated provider delay, then tick it from a real setImmediate so
// the orchestrator has armed its own deadline/idle timers first and the earlier-deadline timer fires
// before this delay resolves (the ordering the real sleep gave).
function mockedDelay(t, ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
    setImmediate(() => t.mock.timers.tick(ms));
  });
}
exports.tempCwd = tempCwd;
exports.transcriptRecords = transcriptRecords;
exports.noSnapshotCost = noSnapshotCost;
exports.noJournalFork = noJournalFork;
exports.quickRetryOptions = quickRetryOptions;
exports.unresolvedRuntimeRows = unresolvedRuntimeRows;
exports.mockedDelay = mockedDelay;
