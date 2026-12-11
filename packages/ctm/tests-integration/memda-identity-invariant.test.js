'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tempDb = require('../tests/helpers/temp-db');

const PROJECT_ROOT = path.join(__dirname, '..');

function resetModules() {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(PROJECT_ROOT) && !key.includes(`${path.sep}node_modules${path.sep}`)) {
      delete require.cache[key];
    }
  }
}

function jsonl(rows) {
  return `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
}

test('Memda import keeps provider identity as lineage while writing under the bare CTM owner', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-identity-')));
  const savedEnv = { ...process.env };
  try {
    process.env.CTM_SKIP_DOTENV = '1';
    process.env.HOME = tmp;
    process.env.CTM_DATA_DIR = tmp;
    process.env.MEMDA_DATA_DIR = tmp;
    resetModules();

    const db = require('../db');
    tempDb.cloneDb(tmp, { name: "task-manager.db", dbModule: db });
    const api = require('../api-prompts');
    const memdaTranscript = require('../lib/memda-transcript');

    const ownerId = '5e550065-5e55-4fd5-83ca-a72c84c76d0b';
    const agentId = `memda-${ownerId}`;
    const filePath = path.join(tmp, `${agentId}.jsonl`);
    fs.writeFileSync(filePath, jsonl([
      {
        type: 'session_meta',
        provider: 'memda',
        sessionId: agentId,
        chatSessionId: agentId,
        cwd: '/tmp/memda-identity',
        timestamp: '2026-07-30T10:00:00.000Z',
      },
      {
        type: 'user',
        provider: 'memda',
        uuid: 'prompt-1',
        content: 'make this coding turn visible',
        timestamp: '2026-07-30T10:01:00.000Z',
      },
      {
        type: 'assistant',
        provider: 'memda',
        uuid: 'answer-1',
        parentUuid: 'prompt-1',
        content: 'done',
        timestamp: '2026-07-30T10:02:00.000Z',
      },
    ]));

    db.dbFor('ctm_sessions').prepare(
      "INSERT INTO ctm_sessions (id, provider, created_at) VALUES (?, 'memda', datetime('now'))",
    ).run(ownerId);
    db.dbFor('agent_sessions').prepare(`
      INSERT INTO agent_sessions
        (agent_session_id, ctm_session_id, provider, jsonl_path, created_at)
      VALUES (?, ?, 'memda', ?, datetime('now'))
    `).run(agentId, ownerId, filePath);

    assert.equal(
      await api.importSessionFile(filePath, tmp, memdaTranscript.MEMDA_PROJECT_ENTRY),
      true,
    );

    const rowStore = db.dbFor('conversation_text_items_v2');
    assert.equal(
      rowStore.prepare(
        "SELECT COUNT(*) AS n FROM conversation_text_items_v2 WHERE session_id LIKE 'memda-%'",
      ).get().n,
      0,
    );
    assert.equal(
      rowStore.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2 WHERE session_id=?')
        .get(ownerId).n,
      2,
    );
    assert.deepEqual(
      rowStore.prepare(`SELECT DISTINCT session_id,provider
        FROM conversation_text_items_v2 WHERE session_id=?`).all(ownerId),
      [{ session_id: ownerId, provider: 'memda' }],
    );
    const sourceId = `memda:${ownerId}`;
    assert.deepEqual(
      db.dbFor('conversation_ingest_cursor_v2').prepare(`SELECT source_id,provider
        FROM conversation_ingest_cursor_v2 WHERE source_id=?`).get(sourceId),
      { source_id: sourceId, provider: 'memda' },
    );
    assert.deepEqual(
      db.dbFor('conversation_session_generation_v2').prepare(`SELECT session_id,source_id
        FROM conversation_session_generation_v2 WHERE session_id=?`).get(ownerId),
      { session_id: ownerId, source_id: sourceId },
    );
    assert.deepEqual(
      db.dbFor('agent_sessions').prepare(`SELECT agent_session_id,ctm_session_id,provider
        FROM agent_sessions WHERE agent_session_id=?`).get(agentId),
      { agent_session_id: agentId, ctm_session_id: ownerId, provider: 'memda' },
    );
    assert.equal(
      db.dbFor('conversation_ingest_cursor_v2').prepare(
        "SELECT COUNT(*) AS n FROM conversation_ingest_cursor_v2 WHERE source_id LIKE 'memda:memda-%'",
      ).get().n,
      0,
    );
  } finally {
    try { require('../db').closeDb({ checkpointMode: 'NONE' }); } catch {}
    resetModules();
    process.env = savedEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
