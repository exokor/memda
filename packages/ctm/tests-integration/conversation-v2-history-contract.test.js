'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tempDb = require('../tests/helpers/temp-db');

const db = require('../db');
const { projectSessionMessagesPage } = require('../lib/session-messages-projection');
const { queryMessageFtsRows } = require('../lib/session-search-query');

test('stored page and search return only minimized v2 text with S2 absent', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-v2-history-'));
  t.after(() => {
    try { db.closeDb(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });

  db.commitConversationBatchV2({
    items: [
      {
        stableKey: 'history-user', sessionId: 'history-session', turnId: 'turn-1',
        kind: 'user_prompt', provenance: 'human', text: 'Visible prompt', provider: 'claude', model: null,
        createdAtMs: 1000, positionKey: '0001',
      },
      {
        stableKey: 'history-final', sessionId: 'history-session', turnId: 'turn-1',
        kind: 'assistant_final', text: 'Visible final answer', provider: 'claude', model: 'sonnet',
        createdAtMs: 2000, positionKey: '0002',
      },
    ],
    cursor: {
      sourceId: 'claude:history-session', provider: 'claude', sourceFingerprint: 'fp-history',
      byteOffset: 100, sourceSize: 100, parserVersion: 1,
    },
    nowMs: 3000,
  });

  const page = db.getSessionMessagesPage('history-session', { offset: 0, limit: 20 });
  assert.deepEqual(page.messages.map((message) => ({ role: message.role, kind: message.kind, text: message.text })), [
    { role: 'user', kind: 'user_prompt', text: 'Visible prompt' },
    { role: 'assistant', kind: 'assistant_final', text: 'Visible final answer' },
  ]);
  assert.deepEqual(
    db.getSessionMessagesArray('history-session').map((message) => message.text),
    ['Visible prompt', 'Visible final answer'],
    'whole-history API must use v2 when S2 is absent',
  );
  const previousHistoryFlag = process.env.CTM_CONVERSATION_V2_HISTORY;
  process.env.CTM_CONVERSATION_V2_HISTORY = '0';
  try {
    assert.deepEqual(
      db.getSessionMessagesPage('history-session', { limit: 20 }).messages
        .map((message) => message.text),
      ['Visible prompt', 'Visible final answer'],
      'a carried rollback flag cannot disable the only remaining authority',
    );
    assert.deepEqual(
      db.getSessionMessagesArray('history-session').map((message) => message.text),
      ['Visible prompt', 'Visible final answer'],
    );
  } finally {
    if (previousHistoryFlag === undefined) delete process.env.CTM_CONVERSATION_V2_HISTORY;
    else process.env.CTM_CONVERSATION_V2_HISTORY = previousHistoryFlag;
  }
  assert.equal(page.messages.some((message) => JSON.stringify(message).includes('LEGACY_TOOL_CANARY')), false);
  const turnPage = db.getSessionMessagesTurnPage('history-session', { offset: 0, limit: 20 });
  assert.deepEqual(turnPage.messages.map((message) => message.text), ['Visible prompt', 'Visible final answer']);
  assert.equal(JSON.stringify(turnPage).includes('LEGACY_TOOL_CANARY'), false);
  assert.equal(db.ftsSearchMessages('LEGACY_TOOL_CANARY').length, 0);
  assert.deepEqual(db.ftsSearchMessages('Visible final').map((hit) => hit.role), ['assistant']);
  assert.equal(queryMessageFtsRows(db.getDb(), 'LEGACY_TOOL_CANARY').length, 0);
  assert.deepEqual(queryMessageFtsRows(db.getDb(), 'Visible final').map((hit) => hit.role), ['assistant']);
});

test('projection filters stored tool/reasoning rows and accepts only explicit active-turn public progress', () => {
  const projected = projectSessionMessagesPage({
    baseMessages: [
      { role: 'user', kind: 'user_prompt', text: 'Stored prompt', turnId: 'turn-active' },
      { role: 'assistant', kind: 'assistant_final', text: 'Stored final', turnId: 'turn-old' },
      { role: 'system', kind: 'tool_result', text: 'BASE_TOOL_CANARY' },
      { role: 'system', metadata: { kind: 'reasoning' }, text: 'BASE_REASONING_CANARY' },
    ],
    streamEvents: [
      { type: 'assistant', text: 'RAW_LIVE_CANARY', live: true, activeTurnId: 'turn-active' },
      {
        type: 'assistant', text: 'Public progress', kind: 'assistant_progress_summary',
        live: true, activeTurnId: 'turn-active', turnId: 'turn-active',
      },
      {
        type: 'assistant', text: 'STALE_PROGRESS_CANARY', kind: 'assistant_progress_summary',
        live: true, activeTurnId: '', turnId: 'turn-active',
      },
    ],
  });

  assert.deepEqual(projected.messages.map((message) => `${message.kind}:${message.text}`), [
    'user_prompt:Stored prompt',
    'assistant_final:Stored final',
    'assistant_progress_summary:Public progress',
  ]);
});

test('an empty v2 session stays empty with S2 absent', (t) => {
  const oldFlag = process.env.CTM_CONVERSATION_V2_HISTORY;
  process.env.CTM_CONVERSATION_V2_HISTORY = '1';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-v2-empty-history-'));
  t.after(() => {
    if (oldFlag === undefined) delete process.env.CTM_CONVERSATION_V2_HISTORY;
    else process.env.CTM_CONVERSATION_V2_HISTORY = oldFlag;
    try { db.closeDb(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
  assert.deepEqual(db.getSessionMessagesPage('empty-v2', { limit: 20 }).messages, []);
  assert.deepEqual(db.getSessionMessagesArray('empty-v2'), []);
  assert.deepEqual(db.getSessionMessagesTurnPage('empty-v2', { limit: 20 }).messages, []);
  assert.equal(db.countSessionMessageRows('empty-v2'), 0);
  assert.equal(db.sessionContentRowsAvailable('empty-v2'), false);
  assert.equal(queryMessageFtsRows(db.getDb(), 'LEGACY_EMPTY_CANARY').length, 0);
});
