'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tempDb = require('../tests/helpers/temp-db');

function jsonl(rows) {
  return rows.map(row => JSON.stringify(row)).join('\n') + '\n';
}

function claudeUser(text, timestamp = '2026-05-18T12:00:00.000Z') {
  return {
    type: 'user',
    timestamp,
    cwd: '/tmp/session-search-corpus',
    message: {
      role: 'user',
      content: [{ type: 'text', text }],
    },
  };
}

function claudeAssistant(text, timestamp = '2026-05-18T12:00:01.000Z') {
  return {
    type: 'assistant',
    timestamp,
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
    },
  };
}

test('Claude import stores full canonical rows and indexes full long prompts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-session-search-corpus-'));
  const previousHome = process.env.HOME;
  const previousDataDir = process.env.CTM_DATA_DIR;
  const previousV2Ingest = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
  process.env.HOME = dir;
  process.env.CTM_DATA_DIR = dir;
  process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '1';

  try {
    const db = require('../db');
    const { importSessionFile } = require('../api-prompts');
    tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });

    const sessionId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const filePath = path.join(dir, `${sessionId}.jsonl`);
    const longPrompt = [
      'Initial short prompt preview.',
      'x'.repeat(5200),
      'The prompt dropdown was out of date and the searchable tail marker is nebulatailneedle.',
    ].join('\n');
    fs.writeFileSync(filePath, jsonl([
      claudeUser(longPrompt),
      claudeAssistant('Indexed answer acknowledges the long prompt.'),
    ]));

    assert.equal(await importSessionFile(filePath, '/tmp/session-search-corpus', 'tmp-session-search-corpus'), true);

    const conversation = db.getSessionRowConversation(sessionId);
    const cachedMessages = JSON.parse(conversation.messages);
    assert.equal(cachedMessages[0].role, 'user');
    assert.equal(conversation.canonical_rows, 1, 'conversation reads reconstruct from the canonical row store');
    assert.equal(cachedMessages[0].text.length, longPrompt.length, 'canonical rows keep the complete prompt');
    assert.match(cachedMessages[0].text, /nebulatailneedle/);

    const indexed = db.getDb().prepare(
      `SELECT CASE WHEN kind='user_prompt' THEN 'user' ELSE 'assistant' END AS role,text
         FROM conversation_text_items_v2 WHERE session_id=? ORDER BY item_id LIMIT 1`
    ).get(sessionId);
    assert.equal(indexed.role, 'user');
    assert.equal(indexed.text.length, longPrompt.length, 'canonical row store keeps the complete prompt');
    assert.match(indexed.text, /nebulatailneedle/);

    const tailHits = db.ftsSearchMessages('nebulatailneedle', 5);
    assert.equal(tailHits.length, 1, 'FTS finds terms beyond the old 2000/5000 character caps');
    assert.equal(tailHits[0].session_id, sessionId);
    assert.match(tailHits[0].h_content, /nebulatailneedle/);
    assert.ok(tailHits[0].content_length > 5000);

    const descriptiveHits = db.ftsSearchMessages('the prompt dropdown was out of date', 5);
    assert.equal(descriptiveHits.length, 1, 'real descriptive query matches the long prompt tail');
    assert.equal(descriptiveHits[0].session_id, sessionId);
  } finally {
    try {
      const db = require('../db');
      db.closeDb({ checkpointMode: 'NONE' });
    } catch {}
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    if (previousV2Ingest === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
    else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = previousV2Ingest;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
