'use strict';

// Queued Claude composer lines are not input waits, re-expressed for the session-status ledger.
// The global idle-pattern matcher `_hasEmptyComposerLine` and the two Claude-tagged IDLE_PROMPT_PATTERNS entries
// are deleted (they never matched: the provider id is 'claude-code'). An idle Claude composer is now the detector's
// ready composer, and every provider tag left in IDLE_PROMPT_PATTERNS must name a real PROVIDER_STATUS_POLICY key.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const claudeDetector = require('../workers/state-detectors/claude-code.js');
const { PROVIDER_STATUS_POLICY } = require('../lib/session-status-ledger');

const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function idlePatternBlock() {
  const start = server.indexOf('const IDLE_PROMPT_PATTERNS = [');
  return server.slice(start, server.indexOf('const IDLE_NOTIFY_DELAY_MS', start));
}

test('every IDLE_PROMPT_PATTERNS.provider value is a key of PROVIDER_STATUS_POLICY', () => {
  const block = idlePatternBlock();
  assert.ok(block.length > 50, 'IDLE_PROMPT_PATTERNS block must be found');
  const tags = [...block.matchAll(/provider:\s*'([^']+)'/g)].map((m) => m[1]);
  for (const tag of tags) {
    assert.ok(Object.prototype.hasOwnProperty.call(PROVIDER_STATUS_POLICY, tag), `provider tag '${tag}' is not a PROVIDER_STATUS_POLICY key`);
  }
});

test('the dead Claude idle entries and the composer-line matcher are gone', () => {
  assert.doesNotMatch(idlePatternBlock(), /provider:\s*'claude'/);
  assert.doesNotMatch(server, /_hasEmptyComposerLine/);
  assert.doesNotMatch(idlePatternBlock(), /pattern:\s*\/❯\//, 'no raw glyph literal');
});

test('queued Claude composer lines are not ready composers (so never a close or an input wait)', () => {
  assert.equal(claudeDetector.detectReadyComposer('❯ /tl-commit'), false);
  assert.equal(claudeDetector.detectReadyComposer('status\n❯ commit it once the rerun confirms'), false);
});

test('a real idle Claude composer (composer line + idle footer) is still the ready-composer source', () => {
  assert.equal(claudeDetector.detectReadyComposer('some output\n❯ \n? for shortcuts'), true);
});
