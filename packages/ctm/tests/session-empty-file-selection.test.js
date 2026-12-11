'use strict';

// apiCleanEmptySessions used to
// parse EVERY transcript synchronously on main via getAllSessionFiles()+parseSessionFile(); it
// now walks off-thread and parses in read-pool batches via _parseSessionMetaBatchOffThread,
// then hands the batch results to this pure helper to decide which files are safe to delete.
// Extracted to lib/ so the selection logic is testable without booting the server.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { selectSafelyEmptyFiles } = require('../lib/session-empty-file-selection');

test('selectSafelyEmptyFiles: deletes exactly the file a batch-parse result marks empty and small', () => {
  const parsedResults = [{
    filePath: '/fixture/home/.claude/projects/-fixture/00000000-0000-4000-8000-000000000000.jsonl',
    parsed: { isEmpty: true, fileSize: 100, sessionId: '00000000-0000-4000-8000-000000000000' },
  }];
  const sessionsMap = {};
  const selected = selectSafelyEmptyFiles(parsedResults, sessionsMap);
  assert.deepEqual(selected, [parsedResults[0].filePath]);
});

test('selectSafelyEmptyFiles: skips a non-empty session', () => {
  const parsedResults = [{
    filePath: '/fixture/a.jsonl',
    parsed: { isEmpty: false, fileSize: 100, sessionId: 'a', firstMessage: 'hello' },
  }];
  assert.deepEqual(selectSafelyEmptyFiles(parsedResults, {}), []);
});

test('selectSafelyEmptyFiles: skips an empty session whose file is too large to be "safely" empty', () => {
  const parsedResults = [{
    filePath: '/fixture/b.jsonl',
    parsed: { isEmpty: true, fileSize: 4096, sessionId: 'b' },
  }];
  assert.deepEqual(selectSafelyEmptyFiles(parsedResults, {}), []);
});

test('selectSafelyEmptyFiles: skips a batch entry with an error or no parsed result', () => {
  const parsedResults = [
    { filePath: '/fixture/c.jsonl', error: 'ENOENT: no such file' },
    { filePath: '/fixture/d.jsonl' },
  ];
  assert.deepEqual(selectSafelyEmptyFiles(parsedResults, {}), []);
});

test('selectSafelyEmptyFiles: a DB row with conversation signal overrides an isEmpty parse', () => {
  const parsedResults = [{
    filePath: '/fixture/e.jsonl',
    parsed: { isEmpty: true, fileSize: 100, sessionId: 'e' },
  }];
  const sessionsMap = { e: { first_message: 'a real message' } };
  assert.deepEqual(selectSafelyEmptyFiles(parsedResults, sessionsMap), []);
});
