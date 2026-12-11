'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function filesContaining(paths, canary) {
  return paths.filter((filePath) => fs.existsSync(filePath)
    && fs.readFileSync(filePath).includes(Buffer.from(canary)));
}

test('Memda sanitizer removes prompt and derivative bytes from SQLite, WAL, and FTS', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-purge-physical-'));
  const previousDataDir = process.env.MEMDA_DATA_DIR;
  const previousEmbedded = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  const brainModulePath = require.resolve('../brain');
  process.env.MEMDA_DATA_DIR = dataDir;
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  delete require.cache[brainModulePath];
  const brain = require('../brain');
  const dbPath = path.join(dataDir, 'brain.db');
  const canary = 'memda-purge-canary-' + crypto.randomUUID();
  const sourceMessageId = 'source-' + crypto.randomUUID();
  try {
    brain.initDb(dbPath);
    brain.getDb().exec('CREATE VIRTUAL TABLE memories_fts USING fts5(content)');
    brain.createConversationSession({ id: 'physical-session' });
    const turn = brain.appendConversationTurn({
      session_id: 'physical-session',
      prompt: canary,
      source_key: 'chat-message:' + sourceMessageId,
      source_message_id: sourceMessageId,
    });
    const memory = brain.insertMemory({
      source: 'memda-coding',
      source_id: sourceMessageId,
      memory_type: 'fact',
      content: canary,
      timestamp: new Date().toISOString(),
      provenance: {
        sessionId: 'physical-session',
        originTurnId: turn.id,
        sourceMessageId,
        contentGeneration: 1,
      },
    });
    const memoryRowid = brain.getDb().prepare('SELECT rowid FROM memories WHERE id=?')
      .get(memory.id).rowid;
    brain.getDb().prepare('INSERT INTO memories_fts(rowid,content) VALUES (?,?)')
      .run(memoryRowid, canary);
    assert.equal(brain.getDb().prepare(
      'SELECT COUNT(*) AS n FROM memories_fts WHERE content=?'
    ).get(canary).n, 1);

    const closure = brain.resolvePromptFamilyClosure({
      sessionId: 'physical-session',
      sourceMessageId,
    });
    brain.fencePromptFamily(closure, { expectedGenerations: closure.generations });
    brain.purgePromptFamily(closure, { expectedGenerations: closure.generations });
    assert.equal(brain.verifyPromptFamilyAbsent(closure).absent, true);
    assert.equal(brain.sanitizePromptPurgeStorage().verified, true);
    brain.closeDb(true);

    assert.deepEqual(filesContaining([dbPath, dbPath + '-wal', dbPath + '-shm'], canary), []);
  } finally {
    try { brain.closeDb(true); } catch {}
    delete require.cache[brainModulePath];
    if (previousDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = previousDataDir;
    if (previousEmbedded === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousEmbedded;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
