'use strict';
// Spliced busy-status evidence must never fire from the CARRIED TAIL alone.
//
// A provider can split its "Working … esc to interrupt" status line across two PTY
// chunks, so _hasBufferedBusyStatusPtyEvidence matches against the previous chunk's
// tail spliced onto the new one. That 512-char window was never cleared on
// turn-finished, idle, restore, or user input and carried NO age, so a busy line that
// entered it stayed spliceable forever: an unrelated chunk arriving minutes or hours
// later could complete a phantom busy line and re-stamp _lastBusyStatusAt, holding an
// idle session 'busy' on the status bus. (A later change deleted the
// busy-refusal machinery this used to feed — busy is never a refusal now — but the
// status bus itself still needs to be honest for the UI's "working" indicator.)
//
// Two rules keep the splice honest. Rule 2 (the tail EXPIRES) is the behaviour change:
// against the old code the "expired window" case below reported busy. Rule 1 (new bytes
// must participate) is defense in depth — for codex it is currently unreachable because
// the detector's stripAnsi flattens a frame to one line, so appending anything to a
// buffered busy line already breaks its anchored line match. It is pinned here so the
// invariant survives a detector that does preserve line breaks.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const codexDetector = require('../workers/state-detectors/codex.js');


function loadEvidence() {
  const spliceConst = server.match(/const\s+BUSY_STATUS_EVIDENCE_SPLICE_MS\s*=\s*\d+\s*;/);
  assert.ok(spliceConst, 'BUSY_STATUS_EVIDENCE_SPLICE_MS must live next to the splice');
  const ctx = {
    console,
    getStateDetector: () => codexDetector,
    _providerIdFromCmd: () => 'codex',
  };
  vm.runInNewContext(
    spliceConst[0] + '\n' + extractFunctionSource(server, '_hasBufferedBusyStatusPtyEvidence', { kind: 'function' }).text
      + '\nthis._fn = _hasBufferedBusyStatusPtyEvidence;',
    ctx,
  );
  return ctx._fn;
}

const BUSY_LINE = 'Working (10m 28s • esc to interrupt)';
const IDLE_TICK = '\x1b[?2026h\x1b[23;2H9\x1b[?2026l';

test('a chunk that carries the busy line itself is evidence', () => {
  const has = loadEvidence();
  const session = { _providerId: 'codex' };
  assert.strictEqual(has(session, BUSY_LINE, 1000), true);
});

test('a busy line SPLIT across two back-to-back chunks is still evidence', () => {
  const has = loadEvidence();
  const session = { _providerId: 'codex' };
  assert.strictEqual(has(session, 'Working (10m 28s • esc', 1000), false);
  assert.strictEqual(has(session, ' to interrupt)', 1200), true, 'the completing half must splice');
});

test('the carried tail alone never re-reports busy on later chunks', () => {
  // Defense in depth (see header): with codex's flattening stripAnsi the old code
  // already answered false here. Pinned so the invariant is explicit.
  const has = loadEvidence();
  const session = { _providerId: 'codex' };
  assert.strictEqual(has(session, BUSY_LINE, 1000), true);
  assert.strictEqual(has(session, IDLE_TICK, 1200), false, 'stale tail must not re-fire');
  assert.strictEqual(has(session, IDLE_TICK, 1400), false);
  assert.strictEqual(has(session, 'x', 1600), false);
});

test('a stale tail cannot splice with an unrelated chunk once the window expires', () => {
  const has = loadEvidence();
  const session = { _providerId: 'codex' };
  assert.strictEqual(has(session, 'Working (10m 28s • esc', 1000), false);
  // The completing half arrives far too late to belong to that line.
  assert.strictEqual(has(session, ' to interrupt)', 1000 + 5000), false);
});

test('an empty chunk is never evidence and does not disturb the window', () => {
  const has = loadEvidence();
  const session = { _providerId: 'codex' };
  assert.strictEqual(has(session, 'Working (10m 28s • esc', 1000), false);
  assert.strictEqual(has(session, '', 1100), false);
  assert.strictEqual(has(session, ' to interrupt)', 1200), true);
});

test('providers without a busy-text channel are unaffected', () => {
  const server2 = loadEvidence();
  const session = { _providerId: 'codex' };
  // Sanity: the codex path is the one under test; a detector without
  // textHasCodexBusyStatus short-circuits before any buffering happens.
  const ctx = {
    console,
    getStateDetector: () => ({}),
    _providerIdFromCmd: () => 'shell',
  };
  vm.runInNewContext(
    extractFunctionSource(server, '_hasBufferedBusyStatusPtyEvidence', { kind: 'function' }).text + '\nthis._fn = _hasBufferedBusyStatusPtyEvidence;',
    ctx,
  );
  assert.strictEqual(ctx._fn({}, BUSY_LINE, 1000), false);
  assert.strictEqual(server2(session, BUSY_LINE, 1000), true);
});
