'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { classifyConversationRowKind } = require('../lib/conversation-commit-kernel');
const { classifyMemdaRowKind } = require('../lib/memda-row-kind');

test('canonical row writer classifies Memda sidecars before persistence', () => {
  assert.equal(classifyConversationRowKind({
    role: 'system',
    text: 'Memda runtime: turn stopped',
  }), 'runtime_diagnostic');
  assert.equal(classifyConversationRowKind({
    role: 'system',
    structuredMeta: { source: 'memda-stopped-turn-activity' },
  }), 'activity');
  assert.equal(classifyConversationRowKind({
    role: 'user',
    text: 'continue',
  }), 'conversation');
});

test('legacy default kind is reclassified from durable sidecar evidence on read', () => {
  assert.equal(classifyMemdaRowKind({
    kind: 'conversation',
    role: 'system',
    text: 'Memda runtime: legacy failure',
  }), 'runtime_diagnostic');
  assert.equal(classifyMemdaRowKind({
    kind: 'conversation',
    role: 'system',
    metadata: { source: 'memda-stopped-turn-activity' },
  }), 'activity');
});
