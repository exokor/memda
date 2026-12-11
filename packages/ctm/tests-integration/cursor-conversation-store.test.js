const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const cursorStore = require('../lib/cursor-conversation-store');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cursor-store-'));
}

function sha(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function jsonBlob(value) {
  return Buffer.from(JSON.stringify(value), 'utf8');
}

function writeCursorStore(cursorHome, workspaceHash, agentId, { cwd, name, createdAtMs, messages }) {
  const dir = path.join(cursorHome, 'chats', workspaceHash, agentId);
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, 'store.db');

  const blobRows = [];
  const messageIds = [];
  for (const message of messages) {
    const data = jsonBlob(message);
    const id = sha(data);
    messageIds.push(id);
    blobRows.push({ id, data });
  }

  const rootData = Buffer.concat([
    Buffer.from(`file://${cwd}\0`, 'utf8'),
    ...messageIds.map((id) => Buffer.from(id, 'hex')),
  ]);
  const rootId = sha(rootData);
  blobRows.push({ id: rootId, data: rootData });

  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value BLOB);
      CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB);
    `);
    const meta = {
      agentId,
      latestRootBlobId: rootId,
      name,
      createdAt: createdAtMs,
      lastUsedModel: 'cursor-test',
    };
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(
      '0',
      Buffer.from(JSON.stringify(meta), 'utf8').toString('hex')
    );
    const insert = db.prepare('INSERT INTO blobs (id, data) VALUES (?, ?)');
    for (const row of blobRows) insert.run(row.id, row.data);
  } finally {
    db.close();
  }
  return dbPath;
}

test('loads reachable Cursor user and assistant messages from local store', () => {
  const tmp = makeTempDir();
  try {
    const cursorHome = path.join(tmp, '.cursor');
    const cwd = path.join(tmp, 'workspace');
    fs.mkdirSync(cwd, { recursive: true });
    writeCursorStore(cursorHome, 'workspace-a', 'agent-a', {
      cwd,
      name: 'Cursor Chat',
      createdAtMs: Date.UTC(2026, 4, 31, 5, 2, 44),
      messages: [
        { role: 'user', content: '<user_info>private runtime context</user_info>' },
        { role: 'user', content: '[Previous conversation summary]\nold summarized content' },
        { role: 'user', content: '<user_query>\nFix the empty conversation log\n</user_query>', id: 'u1' },
        { role: 'assistant', content: [{ type: 'text', text: 'Loaded from Cursor store.' }], id: 'a1' },
      ],
    });

    const result = cursorStore.loadCursorConversationForSession({
      cursorHome,
      cwd,
      updatedAt: '2026-05-31 05:03:00',
    });

    assert.equal(result.name, 'Cursor Chat');
    assert.equal(result.agentId, 'agent-a');
    assert.deepEqual(result.messages.map((m) => [m.role, m.text]), [
      ['user', 'Fix the empty conversation log'],
      ['assistant', 'Loaded from Cursor store.'],
    ]);
    assert.equal(result.messages[0].metadata.source, 'cursor-local-store');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cursorStoreToConversationFields maps a reconstructed store to import fields', () => {
  const fields = cursorStore.cursorStoreToConversationFields({
    workspacePath: '/proj',
    lastUsedModel: 'cursor-x',
    createdAtMs: Date.UTC(2026, 0, 1),
    messages: [
      { role: 'user', text: 'first q' },
      { role: 'assistant', text: 'first a' },
      { role: 'user', text: 'second q' },
      { role: 'assistant', text: 'second a' },
    ],
  });
  assert.equal(fields.user_msg_count, 2);
  assert.equal(fields.assistant_msg_count, 2);
  assert.equal(fields.first_message, 'first q');
  assert.equal(fields.last_user_content, 'second q');
  assert.equal(fields.first_assistant_text, 'first a');
  assert.equal(fields.project_path, '/proj');
  assert.equal(fields.model_provider, 'cursor');
  assert.equal(fields.model_id, 'cursor-x');
  assert.equal(fields.session_created_at, new Date(Date.UTC(2026, 0, 1)).toISOString());
  assert.equal(fields.messages.length, 4);
});

test('cursorStoreToConversationFields tolerates empty/missing input', () => {
  const f = cursorStore.cursorStoreToConversationFields(null);
  assert.deepEqual([f.user_msg_count, f.assistant_msg_count, f.messages.length], [0, 0, 0]);
  assert.equal(f.model_provider, 'cursor');
  assert.equal(f.session_created_at, '');
});

test('statSignature changes when the store file changes (incremental gate)', () => {
  const tmp = makeTempDir();
  try {
    const fp = path.join(tmp, 'store.db');
    fs.writeFileSync(fp, 'a');
    const sig1 = cursorStore.statSignature(fp);
    assert.ok(sig1 && sig1 !== '0:0|0:0|0:0');
    fs.writeFileSync(fp, 'a much longer body that changes the size');
    const sig2 = cursorStore.statSignature(fp);
    assert.notEqual(sig1, sig2, 'signature must change when the store grows');
    assert.equal(cursorStore.statSignature(path.join(tmp, 'missing.db')), '0:0|0:0|0:0');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('chooses the matching Cursor store closest to the CTM session activity time', () => {
  const tmp = makeTempDir();
  try {
    const cursorHome = path.join(tmp, '.cursor');
    const cwd = path.join(tmp, 'workspace');
    fs.mkdirSync(cwd, { recursive: true });
    writeCursorStore(cursorHome, 'workspace-a', 'agent-old', {
      cwd,
      name: 'Old Cursor Chat',
      createdAtMs: Date.UTC(2026, 4, 31, 5, 2, 44),
      messages: [
        { role: 'user', content: '<user_query>old prompt</user_query>' },
      ],
    });
    writeCursorStore(cursorHome, 'workspace-a', 'agent-new', {
      cwd,
      name: 'New Cursor Chat',
      createdAtMs: Date.UTC(2026, 4, 31, 6, 33, 54),
      messages: [
        { role: 'user', content: '<user_query>new prompt</user_query>' },
      ],
    });

    const result = cursorStore.loadCursorConversationForSession({
      cursorHome,
      cwd,
      updatedAt: '2026-05-31 06:33:49',
    });

    assert.equal(result.name, 'New Cursor Chat');
    assert.equal(result.messages[0].text, 'new prompt');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
