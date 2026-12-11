'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readSessionCreateSource } = require('./helpers/session-create-source');
const test = require('node:test');

const detector = require('../workers/state-detectors/claude-code');
// `readServerWithSessionCreate` read the split loader by path; read the program it stands for
// (helpers/source-slice.js), then the shard-moved session-create modules it appended.
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + readSessionCreateSource();

function statusRedraw(line) {
  return `\x1b[?2026h\x1b[23;2H\x1b[2K${line}\x1b[?2026l`;
}

const busyLines = [
  '✳ Cerebrating… (37s · ↓ 2.2k tokens)',
  '✻ Baking… (12s · ↑ 400 tokens)',
  '✳ Brewing… (5s)',
  '✽ Cogitating… (3s)',
  'Churning… (9s · 1.1k tokens)',
  '· Cerebrating… (37s)',
];

test('Claude busy matcher accepts live status redraws across randomized verbs and glyph shapes', () => {
  for (const line of busyLines) {
    assert.equal(detector.isBusyStatusChunk(statusRedraw(line)), true, line);
  }
});

test('Claude busy matcher rejects completed and idle footer redraws', () => {
  for (const line of [
    '* Worked for 37s',
    '❯',
    'accept edits on (shift+tab to cycle) · esc to interrupt',
    '? for shortcuts',
  ]) {
    assert.equal(detector.isBusyStatusChunk(statusRedraw(line)), false, line);
  }
});

test('full-viewport repaint carrying historical busy text is not live evidence', () => {
  const repaint = '\x1b[1;1H\x1b[2J' + Array.from({ length: 18 }, (_, i) =>
    `row ${i}: transcript history`).join('\r\n')
    + '\r\n✳ Cerebrating… (37s · ↓ 2.2k tokens)\r\n❯ next prompt';
  assert.equal(detector.isBusyStatusChunk(repaint), false);
});

test('Claude gets a shape-gated seed path without changing busyEvidenceCapable classification', () => {
  const start = server.indexOf('function _markCodexSpinnerEvidence(');
  const end = server.indexOf('// Tab activation/resize', start);
  const markBody = server.slice(start, end);
  assert.doesNotMatch(markBody,
    /if \(!detector \|\| typeof detector\.isCodexSpinnerTickChunk !== 'function'\) return;/);

  // The wait-release gate that replaced _ptyActivityMayDriveRunningForSession keeps the same capability read.
  const authorityStart = server.indexOf('function _wordsMayUnstickWait(');
  const authorityEnd = server.indexOf('function _markServerSessionTurnOpen', authorityStart);
  const authorityBody = server.slice(authorityStart, authorityEnd);
  assert.match(authorityBody,
    /busyCapable = typeof getStateDetector\(_providerIdForSession\(session\)\)\?\.textHasCodexBusyStatus === 'function'/);
  assert.doesNotMatch(authorityBody, /isBusyStatusChunk/);
});

test('suppressed UI-refresh chunks retain the existing busy-evidence exemption', () => {
  const start = server.indexOf('const busyStatusEvidenceChunk =', server.indexOf("headlessTerm.on('data'"));
  const end = server.indexOf('const activityChunk =', start);
  const block = server.slice(start, end);
  assert.match(block, /busyStatusEvidenceChunk && !restoreActivitySuppressed/);
  assert.match(block, /suppressedUiRefreshChunk \? 'pty-ui-refresh' : 'pty'/);
});

test('busy evidence emits bounded telemetry for the capability-flip gate', () => {
  const start = server.indexOf('function _markProviderBusyStatusEvidence(');
  const end = server.indexOf('// Codex "background terminal" tracking', start);
  const body = server.slice(start, end);
  assert.match(body, /provider-busy-evidence/);
  assert.match(body, /_lastBusyEvidenceDiagnosticAt/);
  assert.match(body, /providerId/);
});
