'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const htmlPath = path.join(__dirname, '../public/index.html');
const html = readDashboardClientSource(path.join(__dirname, '..'));

function functionSource(name) {
  const marker = `function ${name}(`;
  const start = html.indexOf(marker);
  assert.notEqual(start, -1, `${name} must exist`);
  const brace = html.indexOf('{', start);
  let depth = 0;
  let quote = '';
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let i = brace; i < html.length; i += 1) {
    const ch = html[i];
    const next = html[i + 1];
    if (lineComment) {
      if (ch === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (ch === '*' && next === '/') { blockComment = false; i += 1; }
      continue;
    }
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '/' && next === '/') { lineComment = true; i += 1; continue; }
    if (ch === '/' && next === '*') { blockComment = true; i += 1; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth += 1;
    if (ch === '}' && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}

function loadReviewPageHelpers() {
  const context = { window: { CTMConversationPageContract: require('../public/js/conversation-page-contract.js') } };
  vm.runInNewContext(
    `${functionSource('_normalizeReviewMessagePage')}\n${functionSource('_reviewPageView')}\n`
      + 'this.normalize = _normalizeReviewMessagePage; this.view = _reviewPageView;',
    context,
  );
  return context;
}

test('review normalizer reads a contract-v4 envelope: turns, edge verdicts, cursors, sync state', () => {
  const { normalize } = loadReviewPageHelpers();
  const turn = { turnId: 't1', ordinal: 4, entries: [] };
  const page = normalize({
    contractVersion: 4, status: 'syncing', generation: '2', turns: [turn],
    hasOlder: true, olderCursor: '000001|t1|2', hasNewer: false, turnCount: 5,
  });
  assert.equal(page.contractVersion, 4);
  assert.deepEqual(page.turns, [turn]);
  assert.equal(page.hasOlder, true);
  assert.equal(page.olderCursor, '000001|t1|2');
  assert.equal(page.hasNewer, false);
  assert.equal(page.catchingUp, true);
  assert.equal(page.turnCount, 5);
});

test('review normalizer fails closed: a non-v4 body is never data and never settled-empty', () => {
  const { normalize, view } = loadReviewPageHelpers();
  assert.equal(view(normalize({ messages: [] })), 'provisional');
  assert.equal(view(normalize([])), 'provisional');
  assert.equal(view(normalize({ result: { transient: true }, retryAfterMs: 500 })), 'provisional');
});

test('review page view distinguishes provisional, settled-empty, and data', () => {
  const { view } = loadReviewPageHelpers();
  assert.equal(view({ status: 'syncing', turns: [] }), 'provisional');
  assert.equal(view({ status: 'ready', turns: [] }), 'settled-empty');
  assert.equal(view({ status: 'ready', turns: [{ turnId: 't' }] }), 'data');
  assert.equal(view({ status: 'syncing', turns: [{ turnId: 't' }] }), 'data');
});
