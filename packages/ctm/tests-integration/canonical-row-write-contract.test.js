'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { replaceConversationFixture } = require('../tests/helpers/conversation-row-fixture');
const tempDb = require('../tests/helpers/temp-db');

test('mapped provider ids cannot create a provider-owned row partition', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-canonical-row-write-')));
  const previous = {
    HOME: process.env.HOME,
    CTM_DATA_DIR: process.env.CTM_DATA_DIR,
    MEMDA_DATA_DIR: process.env.MEMDA_DATA_DIR,
  };
  process.env.HOME = dir;
  process.env.CTM_DATA_DIR = dir;
  process.env.MEMDA_DATA_DIR = dir;
  const db = require('../db');
  try {
    tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
    db.dbFor('ctm_sessions').prepare(`
      INSERT INTO ctm_sessions (id, provider, title) VALUES (?, 'codex', 'owner')
    `).run('owner-row-contract');
    db.dbFor('agent_sessions').prepare(`
      INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider)
      VALUES (?, ?, 'codex')
    `).run('provider-row-contract', 'owner-row-contract');

    replaceConversationFixture(db, 'provider-row-contract', [
      { role: 'user', text: 'canonical prompt', timestamp: '2026-07-14T01:00:00.000Z' },
    ]);
    assert.equal(db.countSessionMessageRows('provider-row-contract'), 0);
    assert.equal(db.countSessionMessageRows('owner-row-contract'), 1);
    assert.equal(db.getSessionMessagesArray('provider-row-contract')[0].text, 'canonical prompt');
  } finally {
    try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
