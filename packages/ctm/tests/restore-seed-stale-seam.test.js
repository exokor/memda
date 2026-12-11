'use strict';

// When the
// resume transcript file on disk is newer than the restore seed's composedAt, the seam line
// must say so -- a truth marker, never a recompose (the row store isn't available until ~90s
// after boot, behind restore admission). This suite covers the pure decision (seedStaleness),
// the mtime lookup shared with predictResumeInterstitial (resumeTranscriptMtimeMs), the seam
// text builder/label, and the in-place seam-line replacement.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { seedStaleness, resumeTranscriptMtimeMs } = require('../lib/resume-transcript-mtime');
const {
  SEAM_NEWER_TRANSCRIPT_TEXT,
  markSeamNewerTranscript,
  CONTENT_SEAM_TEXT,
  SEAM_STALE_TEXT,
} = require('../lib/codex-rollout-snapshot');
const { ageLabel } = require('../lib/durable-snapshot-freshness');

// ---------------------------------------------------------------------------
// seedStaleness
// ---------------------------------------------------------------------------

test('seedStaleness: transcript newer than composedAt is stale, with ageMs', () => {
  const result = seedStaleness({ composedAt: 1000, transcriptMtimeMs: 5000 });
  assert.deepEqual(result, { stale: true, ageMs: 4000 });
});

test('seedStaleness: falls back to ts when composedAt is absent', () => {
  const result = seedStaleness({ ts: 1000, transcriptMtimeMs: 5000 });
  assert.deepEqual(result, { stale: true, ageMs: 4000 });
});

test('seedStaleness: composedAt preferred over ts when both present', () => {
  const result = seedStaleness({ composedAt: 2000, ts: 1000, transcriptMtimeMs: 5000 });
  assert.deepEqual(result, { stale: true, ageMs: 3000 });
});

test('seedStaleness: transcript mtime equal to composedAt is not stale', () => {
  assert.deepEqual(seedStaleness({ composedAt: 1000, transcriptMtimeMs: 1000 }), { stale: false, ageMs: 0 });
});

test('seedStaleness: transcript mtime older than composedAt is not stale', () => {
  assert.deepEqual(seedStaleness({ composedAt: 5000, transcriptMtimeMs: 1000 }), { stale: false, ageMs: 0 });
});

test('seedStaleness: missing composedAt/ts is not stale', () => {
  assert.deepEqual(seedStaleness({ transcriptMtimeMs: 5000 }), { stale: false, ageMs: 0 });
});

test('seedStaleness: missing/zero transcriptMtimeMs is not stale', () => {
  assert.deepEqual(seedStaleness({ composedAt: 1000 }), { stale: false, ageMs: 0 });
  assert.deepEqual(seedStaleness({ composedAt: 1000, transcriptMtimeMs: 0 }), { stale: false, ageMs: 0 });
});

test('seedStaleness: zero composedAt is not stale even with a real transcriptMtimeMs', () => {
  assert.deepEqual(seedStaleness({ composedAt: 0, transcriptMtimeMs: 5000 }), { stale: false, ageMs: 0 });
});

// ---------------------------------------------------------------------------
// resumeTranscriptMtimeMs
// ---------------------------------------------------------------------------

test('resumeTranscriptMtimeMs: codex reads rolloutInfo.mtimeMs', () => {
  const plan = { resume: { rolloutInfo: { mtimeMs: 123456 } } };
  assert.equal(resumeTranscriptMtimeMs('codex', plan), 123456);
});

test('resumeTranscriptMtimeMs: codex missing rolloutInfo is 0', () => {
  assert.equal(resumeTranscriptMtimeMs('codex', { resume: {} }), 0);
  assert.equal(resumeTranscriptMtimeMs('codex', {}), 0);
});

test('resumeTranscriptMtimeMs: claude parses preflight.transcriptModifiedAt ISO string', () => {
  const iso = '2026-09-19T12:00:00.000Z';
  const plan = { resume: { preflight: { transcriptModifiedAt: iso } } };
  assert.equal(resumeTranscriptMtimeMs('claude', plan), Date.parse(iso));
});

test('resumeTranscriptMtimeMs: claude missing/invalid transcriptModifiedAt is 0', () => {
  assert.equal(resumeTranscriptMtimeMs('claude', { resume: {} }), 0);
  assert.equal(resumeTranscriptMtimeMs('claude', { resume: { preflight: { transcriptModifiedAt: 'not-a-date' } } }), 0);
});

test('resumeTranscriptMtimeMs: other/unknown agent types are 0', () => {
  assert.equal(resumeTranscriptMtimeMs('other', { resume: { rolloutInfo: { mtimeMs: 999 } } }), 0);
  assert.equal(resumeTranscriptMtimeMs(undefined, {}), 0);
});

// ---------------------------------------------------------------------------
// ageLabel
// ---------------------------------------------------------------------------

test('ageLabel: table', () => {
  assert.equal(ageLabel(0), 'moments ago');
  assert.equal(ageLabel(30_000), 'moments ago');
  assert.equal(ageLabel(60_000), '1 minute ago');
  assert.equal(ageLabel(12 * 60_000), '12 minutes ago');
  assert.equal(ageLabel(60 * 60_000), '1 hour ago');
  assert.equal(ageLabel(2 * 60 * 60_000), '2 hours ago');
  assert.equal(ageLabel(24 * 60 * 60_000), '1 day ago');
  assert.equal(ageLabel(3 * 24 * 60 * 60_000), '3 days ago');
});

// ---------------------------------------------------------------------------
// markSeamNewerTranscript
// ---------------------------------------------------------------------------

function dimSeam(text) {
  return `\x1b[2m── ${text} ──\x1b[0m\r\n`;
}

test('markSeamNewerTranscript: replaces the CONTENT_SEAM_TEXT seam line', () => {
  const before = `history line one\r\n${dimSeam(CONTENT_SEAM_TEXT)}live viewport bytes`;
  const out = markSeamNewerTranscript(before, { ageMs: 12 * 60_000 });
  const expectedLine = `\x1b[2m── ${SEAM_NEWER_TRANSCRIPT_TEXT('12 minutes ago')} ──\x1b[0m`;
  assert.ok(out.includes(expectedLine), 'new seam text is present');
  assert.ok(!out.includes(CONTENT_SEAM_TEXT), 'old seam text is gone');
  assert.equal(out, `history line one\r\n${expectedLine}\r\nlive viewport bytes`);
});

test('markSeamNewerTranscript: replaces the "history re-rendered" variant', () => {
  const seamText = 'history re-rendered at 120 cols · full transcript in Conversation';
  const before = `history line one\r\n${dimSeam(seamText)}live viewport bytes`;
  const out = markSeamNewerTranscript(before, { ageMs: 60_000 });
  const expectedLine = `\x1b[2m── ${SEAM_NEWER_TRANSCRIPT_TEXT('1 minute ago')} ──\x1b[0m`;
  assert.equal(out, `history line one\r\n${expectedLine}\r\nlive viewport bytes`);
});

test('markSeamNewerTranscript: replaces the SEAM_STALE_TEXT variant', () => {
  const before = `history line one\r\n${dimSeam(SEAM_STALE_TEXT)}live viewport bytes`;
  const out = markSeamNewerTranscript(before, { ageMs: 90 * 60_000 });
  const expectedLine = `\x1b[2m── ${SEAM_NEWER_TRANSCRIPT_TEXT('1 hour ago')} ──\x1b[0m`;
  assert.equal(out, `history line one\r\n${expectedLine}\r\nlive viewport bytes`);
});

test('markSeamNewerTranscript: replaces exactly ONE seam line, rest byte-identical', () => {
  const before = `alpha\r\nbeta\r\n${dimSeam(CONTENT_SEAM_TEXT)}gamma\r\ndelta`;
  const out = markSeamNewerTranscript(before, { ageMs: 5_000 });
  const expectedLine = `\x1b[2m── ${SEAM_NEWER_TRANSCRIPT_TEXT('moments ago')} ──\x1b[0m`;
  assert.equal(out, `alpha\r\nbeta\r\n${expectedLine}\r\ngamma\r\ndelta`);
  // Only one seam marker in the output.
  const occurrences = (out.match(/⟳ history from/g) || []).length;
  assert.equal(occurrences, 1);
});

test('markSeamNewerTranscript: no-op when no seam line is present', () => {
  const before = 'plain history\r\nno seam here\r\nviewport bytes';
  const out = markSeamNewerTranscript(before, { ageMs: 5_000 });
  assert.equal(out, before);
});

test('markSeamNewerTranscript: no-op on empty/null/undefined data', () => {
  assert.equal(markSeamNewerTranscript(''), '');
  assert.equal(markSeamNewerTranscript(null), null);
  assert.equal(markSeamNewerTranscript(undefined), undefined);
});

// ---------------------------------------------------------------------------
// Source pin: provider-process.js calls markSeamNewerTranscript( before
// _prepareRestoredScrollbackSeed(, and records 'restore-seed-stale'.
// ---------------------------------------------------------------------------

test('source pin: provider-process.js marks the seed stale before preparing it', () => {
  const source = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'session-create', 'provider-process.js')));
  const markIndex = source.indexOf('markSeamNewerTranscript(');
  const prepareIndex = source.indexOf('_prepareRestoredScrollbackSeed(');
  assert.ok(markIndex >= 0, 'calls markSeamNewerTranscript(');
  assert.ok(prepareIndex >= 0, 'calls _prepareRestoredScrollbackSeed(');
  assert.ok(markIndex < prepareIndex, 'markSeamNewerTranscript runs before _prepareRestoredScrollbackSeed');
  assert.ok(source.includes("'restore-seed-stale'"), "records the 'restore-seed-stale' diagnostic");
});
