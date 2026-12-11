'use strict';

// session-create-accept-then-complete.
//
// catchUpTranscriptFiles is one op on the db-owner worker's single serial writer. Its 5 s
// wall-clock budget (CTM_TRANSCRIPT_CATCHUP_BUDGET_MS, default 5000) is the only stop today:
// while it runs, every queued interactive write waits. The caller already threads
// shouldYieldToUrgent / shouldYieldToPending (workers/db-owner-worker.js:1669-1670, the same
// pair drainTranscriptByteBackfill honours at lib/transcript-store.js:3474), but the two
// OUTER loops — the transcript_events backfill and the per-file ingest sweep — ignored them.
// A set predicate must now end the run as a partial result, exactly like budget expiry: the
// byte cursor + LIMIT-based backfill are idempotent, so the next tick resumes where it stopped.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbModule = require('../db');
const tempDb = require('../tests/helpers/temp-db');
const { catchUpTranscriptFiles, ensureTranscriptTables } = require('../lib/transcript-store');

const FILE_COUNT = 20;

function withTempDb(name, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
    ensureTranscriptTables(dbModule.getDb());
    return fn({ dir, db: dbModule.getDb() });
  } finally {
    try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: best-effort teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Twenty SMALL but non-empty provider logs: one parseable turn each, so every file that is
// reached reports real work (filesProcessed counts bytes/parsed/inserted, not loop passes).
function writeFixtures(dir) {
  const files = [];
  for (let i = 0; i < FILE_COUNT; i += 1) {
    const filePath = path.join(dir, `catchup-yield-session-${String(i).padStart(2, '0')}.jsonl`);
    fs.writeFileSync(filePath, `${JSON.stringify({
      type: 'user',
      timestamp: `2026-05-17T10:${String(i).padStart(2, '0')}:00.000Z`,
      cwd: '/tmp/project',
      message: { role: 'user', content: [{ type: 'text', text: `prompt-${i}` }] },
    })}\n`);
    files.push(filePath);
  }
  return files;
}

function baseOptions(files) {
  return {
    sessionId: '',
    filePaths: files,
    maxBytesPerFile: 64 * 1024,
    maxFilesPerRun: FILE_COUNT + 5, // the cap must not be what stops the control run
    ingestCooldown: false,
  };
}

// One committed transcript cursor per ingested file — the "a file has been processed" fact
// the yield predicates below key off, so they do not depend on how many times they are asked.
function cursorCount(db) {
  return Number(db.prepare('SELECT COUNT(*) AS n FROM transcript_files').get()?.n || 0);
}

test('a pending-yield predicate stops the file sweep early and reports a partial result', () => {
  withTempDb('ctm-catchup-yield-', ({ dir, db }) => {
    const files = writeFixtures(dir);
    const result = catchUpTranscriptFiles(db, {
      ...baseOptions(files),
      // "True after the first file": a cursor row exists once one file is committed, so this
      // is a per-FILE signal, not a per-check one (the backfill loop above asks too).
      shouldYieldToPending: () => cursorCount(db) >= 1,
    });

    assert.equal(result.partial, true, 'a yielded run is partial, exactly like budget expiry');
    assert.ok(result.filesProcessed < FILE_COUNT,
      `the sweep must stop early; processed ${result.filesProcessed} of ${FILE_COUNT}`);
    assert.equal(result.filesProcessed, 1, 'exactly the first file runs');
    assert.ok(result.fileResults.length <= 1, `at most one file result; got ${result.fileResults.length}`);
  });
});

test('an urgent-yield predicate stops the sweep the same way', () => {
  withTempDb('ctm-catchup-yield-urgent-', ({ dir, db }) => {
    const files = writeFixtures(dir);
    const result = catchUpTranscriptFiles(db, {
      ...baseOptions(files),
      shouldYieldToUrgent: () => cursorCount(db) >= 1,
    });
    assert.equal(result.partial, true);
    assert.equal(result.filesProcessed, 1);
  });
});

test('with both predicates absent the sweep is unchanged', () => {
  withTempDb('ctm-catchup-yield-absent-', ({ dir, db }) => {
    const files = writeFixtures(dir);
    const result = catchUpTranscriptFiles(db, baseOptions(files));
    assert.equal(result.partial, false, 'no yield signal and the cap is not reached: a complete run');
    assert.equal(result.filesProcessed, FILE_COUNT, 'every fixture file is processed');
    assert.equal(result.fileResults.length, FILE_COUNT);
    assert.equal(result.failed, 0);
  });
});

test('the yielded result has the same shape as a budget-expiry result', () => {
  withTempDb('ctm-catchup-yield-shape-', ({ dir, db }) => {
    const files = writeFixtures(dir);
    const expired = catchUpTranscriptFiles(db, { ...baseOptions(files), catchUpBudgetMs: 1 });
    assert.equal(expired.partial, true, 'a 1 ms budget trips the existing budget break');

    const fresh = writeFixtures(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-catchup-yield-shape-files-')));
    const yielded = catchUpTranscriptFiles(db, {
      ...baseOptions(fresh),
      shouldYieldToPending: () => true,
    });
    assert.equal(yielded.partial, true);
    assert.deepEqual(
      Object.keys(yielded).sort(),
      Object.keys(expired).sort(),
      'yielding must not change the result contract, only when the run stops',
    );
  });
});
