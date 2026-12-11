'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  isInteractiveConversationImportReason,
  targetedConversationImportPriority,
  targetedConversationImportRank,
  transcriptDeltaPriority,
} = require('../lib/conversation-import-priority');

test('active session message catch-up reasons use the interactive worker lane', () => {
  for (const reason of [
    'session-rows-stale-refresh',
    'session-rows-nocache-refresh',
    'conversation-cache-stale-refresh',
    'conversation-cache-nocache-refresh',
    'conversation-db-cache-miss',
  ]) {
    assert.equal(isInteractiveConversationImportReason(reason), true, reason);
    assert.equal(targetedConversationImportPriority(reason), 'high', reason);
  }
});

test('R3-C3 transcript deltas are high for attached or recently active sessions', () => {
  assert.equal(transcriptDeltaPriority({ attached: true, now: 100_000 }), 'high');
  assert.equal(transcriptDeltaPriority({ lastActiveAt: 50_001, now: 100_000 }), 'high');
  assert.equal(transcriptDeltaPriority({ lastActiveAt: 39_999, now: 100_000 }), 'low');
});

test('R3-C3 resolves a provider watcher id to its owning CTM session before classifying activity', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = server.indexOf('async function _runTranscriptDeltaPipeline');
  const end = server.indexOf('function _scheduleTranscriptDelta', start);
  const body = server.slice(start, end);
  assert.match(body, /_resolveOwnerCtmSessionId\(sessionId\)/);
  assert.match(body, /sessions\.get\(ownerSessionId\)/);
  assert.doesNotMatch(body, /sessions\.get\(sessionId\)/);
});

test('focused delta priority has the documented rollback flag', () => {
  const previous = process.env.CTM_DELTA_INTERACTIVE_PRIORITY;
  process.env.CTM_DELTA_INTERACTIVE_PRIORITY = '0';
  try {
    assert.equal(transcriptDeltaPriority({ attached: true, now: 100_000 }), 'low');
  } finally {
    if (previous === undefined) delete process.env.CTM_DELTA_INTERACTIVE_PRIORITY;
    else process.env.CTM_DELTA_INTERACTIVE_PRIORITY = previous;
  }
});

test('background import reasons remain low priority unless explicitly upgraded', () => {
  for (const reason of ['jsonl-file-change', 'startup', 'manual', 'session-db-catchup']) {
    assert.equal(isInteractiveConversationImportReason(reason), false, reason);
    assert.equal(targetedConversationImportPriority(reason), 'low', reason);
  }

  assert.equal(targetedConversationImportPriority('jsonl-file-change', { priority: 'interactive' }), 'high');
  assert.equal(targetedConversationImportPriority('session-rows-stale-refresh', { priority: 'low' }), 'low');
});

test('targeted import rank lets visible catch-up upgrade an existing low-priority request', () => {
  assert.ok(targetedConversationImportRank('high') < targetedConversationImportRank('low'));
});
