'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  missingResumeTranscriptStat,
  normalizeResumeTranscriptStat,
  resumeTranscriptPaths,
  statResumeTranscript,
  statResumeTranscriptSync,
} = require('../lib/resume-transcript-stat');

test('sync and async resume transcript stats use the same normalized shape', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resume-stat-'));
  const filePath = path.join(dir, 'rollout.jsonl');
  fs.writeFileSync(filePath, 'resume history');

  const sync = normalizeResumeTranscriptStat(filePath, fs.statSync(filePath));
  const asyncResult = await statResumeTranscript(filePath);

  assert.equal(sync.filePath, filePath);
  assert.equal(sync.size, 14);
  assert.equal(sync.missing, false);
  assert.deepEqual(asyncResult, { ...sync, candidates: [filePath] });
});

test('missing resume transcript stats fail open with a coherent shape', async () => {
  const filePath = path.join(os.tmpdir(), `missing-resume-${Date.now()}.jsonl`);
  assert.deepEqual(missingResumeTranscriptStat(filePath), {
    filePath,
    size: 0,
    mtimeMs: 0,
    modifiedAt: '',
    missing: true,
  });
  assert.deepEqual(await statResumeTranscript(filePath), {
    ...missingResumeTranscriptStat(filePath),
    candidates: [filePath],
  });
});

test('candidate resolution is shared by sync launch planning and async compaction stats', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resume-stat-candidates-'));
  const missing = path.join(dir, 'stale.jsonl');
  const current = path.join(dir, 'current.jsonl');
  fs.writeFileSync(current, 'current history');

  assert.deepEqual(resumeTranscriptPaths(['', missing, missing, current]), [missing, current]);
  assert.equal(statResumeTranscriptSync([missing, current]).filePath, current);
  assert.equal((await statResumeTranscript([missing, current])).filePath, current);
});
