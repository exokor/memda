'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  predictResumeInterstitial,
  INTERSTITIAL_MIN_AGE_MS,
  INTERSTITIAL_MIN_BYTES,
} = require('../lib/resume-interstitial');

const NOW = 2_000_000_000_000;

test('young file is not predicted likely even if large', () => {
  const result = predictResumeInterstitial({
    provider: 'claude',
    fileSize: INTERSTITIAL_MIN_BYTES * 4,
    fileMtimeMs: NOW - 1000,
    nowMs: NOW,
  });
  assert.equal(result.likely, false);
});

test('old and large file is predicted likely', () => {
  const result = predictResumeInterstitial({
    provider: 'claude',
    fileSize: INTERSTITIAL_MIN_BYTES + 1,
    fileMtimeMs: NOW - (INTERSTITIAL_MIN_AGE_MS + 1),
    nowMs: NOW,
  });
  assert.equal(result.likely, true);
  assert.equal(result.fileSize, INTERSTITIAL_MIN_BYTES + 1);
  assert.ok(result.ageMs >= INTERSTITIAL_MIN_AGE_MS);
});

test('old but small file is not predicted likely', () => {
  const result = predictResumeInterstitial({
    provider: 'claude',
    fileSize: INTERSTITIAL_MIN_BYTES - 1,
    fileMtimeMs: NOW - (INTERSTITIAL_MIN_AGE_MS + 1),
    nowMs: NOW,
  });
  assert.equal(result.likely, false);
});

test('missing mtime never predicts likely, even with old age/large size inputs otherwise implied', () => {
  const missing = predictResumeInterstitial({
    provider: 'claude',
    fileSize: INTERSTITIAL_MIN_BYTES * 10,
    fileMtimeMs: 0,
    nowMs: NOW,
  });
  assert.equal(missing.likely, false);

  const undefinedMtime = predictResumeInterstitial({
    provider: 'claude',
    fileSize: INTERSTITIAL_MIN_BYTES * 10,
    nowMs: NOW,
  });
  assert.equal(undefinedMtime.likely, false);
});

test('non-claude provider (e.g. codex) is never predicted likely', () => {
  const result = predictResumeInterstitial({
    provider: 'codex',
    fileSize: INTERSTITIAL_MIN_BYTES * 10,
    fileMtimeMs: NOW - (INTERSTITIAL_MIN_AGE_MS * 10),
    nowMs: NOW,
  });
  assert.equal(result.likely, false);
});

test('both "claude" and "claude-code" provider spellings are predicted likely under the same inputs', () => {
  for (const provider of ['claude', 'claude-code']) {
    const result = predictResumeInterstitial({
      provider,
      fileSize: INTERSTITIAL_MIN_BYTES + 1,
      fileMtimeMs: NOW - (INTERSTITIAL_MIN_AGE_MS + 1),
      nowMs: NOW,
    });
    assert.equal(result.likely, true, `expected likely=true for provider=${provider}`);
  }
});

// The CLI gates on SESSION age ("This session is 6h 0m old"), not file mtime: a session
// that streamed until a CTM restart has a minutes-old transcript but still gets the menu
// (the primary ages older than the gate). Either age signal must satisfy the gate.
test('fresh mtime but old session (post-restart restore) is predicted likely', () => {
  const { INTERSTITIAL_MIN_SESSION_AGE_MS } = require('../lib/resume-interstitial');
  const result = predictResumeInterstitial({
    provider: 'claude',
    fileSize: INTERSTITIAL_MIN_BYTES + 1,
    fileMtimeMs: NOW - 60_000,
    sessionCreatedAtMs: NOW - (INTERSTITIAL_MIN_SESSION_AGE_MS + 1),
    nowMs: NOW,
  });
  assert.equal(result.likely, true);
});

test('fresh mtime and young session stays unlikely even when large', () => {
  const result = predictResumeInterstitial({
    provider: 'claude',
    fileSize: INTERSTITIAL_MIN_BYTES * 10,
    fileMtimeMs: NOW - 60_000,
    sessionCreatedAtMs: NOW - 60_000,
    nowMs: NOW,
  });
  assert.equal(result.likely, false);
});

test('missing sessionCreatedAtMs falls back to the mtime-only rule', () => {
  const result = predictResumeInterstitial({
    provider: 'claude',
    fileSize: INTERSTITIAL_MIN_BYTES + 1,
    fileMtimeMs: NOW - (INTERSTITIAL_MIN_AGE_MS + 1),
    nowMs: NOW,
  });
  assert.equal(result.likely, true);
});
