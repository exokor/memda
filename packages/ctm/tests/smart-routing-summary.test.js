'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const summary = require('../lib/smart-routing-summary');

test('derives summary from latest meaningful prompt and assistant outcome', () => {
  const result = summary.deriveSmartRoutingSummaryFromMessages([
    { role: 'user', text: '/query' },
    { role: 'assistant', text: 'Smart routing sessions: 3/5 available.' },
    { role: 'user', text: 'Fix the smart routing summary cache and query output.' },
    { role: 'assistant', text: 'Implemented a durable summary cache and updated routing rows.' },
  ], { title: 'routing', cwd: '/tmp/routing' });

  assert.match(result.summary, /Fix the smart routing summary cache/);
  assert.match(result.summary, /durable summary cache/);
  assert.equal(result.latestPrompt, 'Fix the smart routing summary cache and query output.');
  assert.match(result.routingText, /routing/);
  assert.equal(result.source, 'derived');
});

test('prefers native compact summary artifacts', () => {
  const result = summary.deriveSmartRoutingSummaryFromMessages([
    { role: 'user', text: 'Do the migration work.' },
    { role: 'system', text: 'Summary: Migrating CTM smart-routing manager state.', meta: JSON.stringify({ sourceKind: 'native-compact' }) },
    { role: 'user', text: 'continue' },
  ]);

  assert.equal(result.summary, 'Migrating CTM smart-routing manager state.');
  assert.equal(result.source, 'native-compact');
  assert.equal(result.latestPrompt, 'Do the migration work.');
});

test('ignores routing control prompts as latest prompt', () => {
  const result = summary.deriveSmartRoutingSummaryFromMessages([
    { role: 'user', text: 'Build the queue based routing path.' },
    { role: 'assistant', text: 'Queued routed prompts through CTM queue.' },
    { role: 'user', text: '/query codex' },
    { role: 'user', text: '1' },
  ]);

  assert.equal(result.latestPrompt, 'Build the queue based routing path.');
  assert.doesNotMatch(result.summary, /query codex/);
});
