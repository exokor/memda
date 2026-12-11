'use strict';

// Phase 1 integration: runCursorConversationImport reconstructs a Cursor blob-graph store and
// commits it through the provider-neutral row kernel (model_provider='cursor'), manifest-gated so a second
// pass over an unchanged store is skipped. Runs against an ISOLATED data dir (never the
// real one — see the hard rule) and a temp cursorHome injected via the test seam.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const tempDb = require('../tests/helpers/temp-db');

function sha(d) { return crypto.createHash('sha256').update(d).digest('hex'); }

function writeCursorStore(cursorHome, workspaceHash, agentId, { cwd, name, createdAtMs, messages }) {
  const dir = path.join(cursorHome, 'chats', workspaceHash, agentId);
  fs.mkdirSync(dir, { recursive: true });
  const blobRows = [];
  const ids = [];
  for (const m of messages) { const data = Buffer.from(JSON.stringify(m)); const id = sha(data); ids.push(id); blobRows.push({ id, data }); }
  const rootData = Buffer.concat([Buffer.from(`file://${cwd}\0`), ...ids.map((id) => Buffer.from(id, 'hex'))]);
  const rootId = sha(rootData); blobRows.push({ id: rootId, data: rootData });
  const sdb = new Database(path.join(dir, 'store.db'));
  try {
    sdb.exec('CREATE TABLE meta(key TEXT PRIMARY KEY, value BLOB); CREATE TABLE blobs(id TEXT PRIMARY KEY, data BLOB);');
    sdb.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('0',
      Buffer.from(JSON.stringify({ agentId, latestRootBlobId: rootId, name, createdAt: createdAtMs, lastUsedModel: 'cursor-test' })).toString('hex'));
    const ins = sdb.prepare('INSERT INTO blobs(id,data) VALUES(?,?)');
    for (const r of blobRows) ins.run(r.id, r.data);
  } finally { sdb.close(); }
  return path.join(dir, 'store.db');
}

test('runCursorConversationImport commits a cursor store into canonical rows + skips unchanged', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cursor-import-')));
  const oldEnv = { HOME: process.env.HOME, CTM_DATA_DIR: process.env.CTM_DATA_DIR };
  process.env.HOME = tmp;
  process.env.CTM_DATA_DIR = tmp;

  const db = require('../db');
  const { runCursorConversationImport } = require('../api-prompts');
  try {
    tempDb.cloneDb(tmp, { name: 'task-manager.db', dbModule: db });
    // Hard-rule guard: never run against the live data dir, only the isolated temp dir.
    assert.ok(String(db.getDbPath()).startsWith(tmp), 'must use the isolated test DB');

    const cursorHome = path.join(tmp, '.cursor');
    const cwd = path.join(tmp, 'workspace');
    fs.mkdirSync(cwd, { recursive: true });
    writeCursorStore(cursorHome, 'wsA', 'agentA', {
      cwd, name: 'Cursor Chat', createdAtMs: Date.UTC(2026, 0, 1),
      messages: [
        { role: 'user', content: '<user_query>\nfix the thing\n</user_query>', id: 'u1' },
        { role: 'assistant', content: [{ type: 'text', text: 'fixed it' }], id: 'a1' },
      ],
    });

    const ctmId = 'cursor-sess-1';
    db.dbFor('ctm_sessions').prepare(
      "INSERT INTO ctm_sessions (id, provider, cwd, project_path, created_at, updated_at) VALUES (?, 'cursor', ?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:05:00Z')"
    ).run(ctmId, cwd, cwd);

    const r1 = await runCursorConversationImport({ cursorHome });
    assert.equal(r1.imported, 1, 'first pass imports the cursor session');

    const conv = db.getSessionRowConversation(ctmId);
    assert.ok(conv, 'canonical row projection created');
    assert.equal(conv.model_provider, 'cursor');
    const msgs = JSON.parse(conv.messages);
    assert.deepEqual(msgs.map((m) => [m.role, m.text]), [['user', 'fix the thing'], ['assistant', 'fixed it']]);
    assert.equal(conv.user_msg_count, 1);
    assert.equal(conv.assistant_msg_count, 1);

    // Second pass over the UNCHANGED store must skip (signature gate), not re-import.
    const r2 = await runCursorConversationImport({ cursorHome });
    assert.equal(r2.imported, 0, 'unchanged store is not re-imported');
    assert.equal(r2.skipped, 1, 'unchanged store is skipped via the signature gate');
  } finally {
    try { db.closeDb && db.closeDb(); } catch {}
    delete process.env.CTM_DUAL_WRITE_BLOB;
    if (oldEnv.HOME === undefined) delete process.env.HOME; else process.env.HOME = oldEnv.HOME;
    if (oldEnv.CTM_DATA_DIR === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = oldEnv.CTM_DATA_DIR;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runCursorConversationImport bounds each worker slice and reports continuation', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cursor-slice-')));
  const oldEnv = { HOME: process.env.HOME, CTM_DATA_DIR: process.env.CTM_DATA_DIR };
  process.env.HOME = tmp;
  process.env.CTM_DATA_DIR = tmp;
  const db = require('../db');
  const { runCursorConversationImport } = require('../api-prompts');
  try {
    tempDb.cloneDb(tmp, { name: 'task-manager.db', dbModule: db });
    const insert = db.dbFor('ctm_sessions').prepare(
      "INSERT INTO ctm_sessions (id, provider, cwd, project_path, created_at, updated_at) VALUES (?, 'cursor', ?, ?, ?, ?)"
    );
    insert.run('a', tmp, tmp, '2026-01-01T00:00:00Z', '2026-01-01T00:01:00Z');
    insert.run('b', tmp, tmp, '2026-01-01T00:02:00Z', '2026-01-01T00:03:00Z');
    const first = await runCursorConversationImport({ cursorHome: path.join(tmp, '.cursor'), offset: 0, limit: 1 });
    assert.equal(first.scanned, 1);
    assert.equal(first.hasMore, true);
    assert.equal(first.nextOffset, 1);
    const second = await runCursorConversationImport({ cursorHome: path.join(tmp, '.cursor'), offset: first.nextOffset, limit: 1 });
    assert.equal(second.scanned, 1);
    assert.equal(second.hasMore, false);
  } finally {
    try { db.closeDb && db.closeDb(); } catch {}
    if (oldEnv.HOME === undefined) delete process.env.HOME; else process.env.HOME = oldEnv.HOME;
    if (oldEnv.CTM_DATA_DIR === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = oldEnv.CTM_DATA_DIR;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
