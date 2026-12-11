'use strict';

// getSessionTitlesByIds is the batch form of getSessionTitleNew (db.js) — it resolves titles for
// many ids in TWO queries instead of N point reads, so the model-sync gather loop stops doing an
// N+1 under the SQLite write lock (a long main-loop block). This test pins PARITY: for every
// kind of id, the batch Map entry must equal getSessionTitleNew(id) (a Map miss === a null return).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const tempDb = require('../tests/helpers/temp-db');

let tmp, db;
const saved = {};

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-titles-batch-')));
  for (const k of ['HOME', 'CTM_DATA_DIR', 'MEMDA_DATA_DIR']) saved[k] = process.env[k];
  process.env.HOME = tmp;
  process.env.CTM_DATA_DIR = tmp;
  process.env.MEMDA_DATA_DIR = tmp;
  db = require('../db');
  tempDb.cloneDb(tmp, { name: "task-manager.db", dbModule: db });
  assert.ok(db.getDbPath().startsWith(tmp), `isolated DB required, got ${db.getDbPath()}`);

  const d = db.getDb();
  // ctm rows first (agent_sessions.ctm_session_id is a FK):
  // 1. direct ctm row WITH a title
  db.dbFor('ctm_sessions').prepare("INSERT INTO ctm_sessions (id, title, user_renamed) VALUES ('cs-titled', 'My Title', 1)").run();
  // 2. direct ctm row with NO title (titleless) — getSessionTitleNew returns null and does NOT
  //    fall through to the agent alias; the batch must do the same.
  db.dbFor('ctm_sessions').prepare("INSERT INTO ctm_sessions (id, title, user_renamed) VALUES ('cs-empty', '', 0)").run();
  // 3. ctm row reachable only via the agent_session_id alias
  db.dbFor('ctm_sessions').prepare("INSERT INTO ctm_sessions (id, title, user_renamed) VALUES ('cs-aliased', 'Aliased Title', 0)").run();
  // 'cs-other' exists as a titled ctm row (so the #2 alias, if wrongly followed, WOULD resolve to it)
  db.dbFor('ctm_sessions').prepare("INSERT INTO ctm_sessions (id, title, user_renamed) VALUES ('cs-other', 'Should Not Leak', 0)").run();
  // agent_sessions aliases:
  db.dbFor('agent_sessions').prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, created_at)
             VALUES ('cs-empty', 'cs-other', '2026-01-01T00:00:00Z')`).run(); // collision that must be IGNORED
  db.dbFor('agent_sessions').prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, created_at)
             VALUES ('agent-abc', 'cs-aliased', '2026-02-01T00:00:00Z')`).run();
});

after(() => {
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  for (const k of Object.keys(saved)) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

describe('getSessionTitlesByIds: batch == per-id getSessionTitleNew', () => {
  const ids = ['cs-titled', 'cs-empty', 'cs-aliased', 'agent-abc', 'does-not-exist', 'cs-other'];

  it('every id matches the point-read result (Map miss === null)', () => {
    const batch = db.getSessionTitlesByIds(ids);
    assert.ok(batch instanceof Map, 'returns a Map');
    for (const id of ids) {
      const point = db.getSessionTitleNew(id);          // {title,userRenamed} | null
      const got = batch.get(id) || null;
      assert.deepStrictEqual(got, point, `parity for id=${id}`);
    }
  });

  it('direct titled row resolves; titleless direct row is a MISS with no alias fallback', () => {
    const batch = db.getSessionTitlesByIds(ids);
    assert.deepStrictEqual(batch.get('cs-titled'), { title: 'My Title', userRenamed: true, titleSource: '' });
    assert.strictEqual(batch.get('cs-empty'), undefined, 'titleless direct row → miss, must NOT follow the agent alias to cs-other');
    assert.strictEqual(db.getSessionTitleNew('cs-empty'), null, 'point read agrees');
  });

  it('agent_session_id alias resolves to the ctm title', () => {
    const batch = db.getSessionTitlesByIds(['agent-abc']);
    assert.deepStrictEqual(batch.get('agent-abc'), { title: 'Aliased Title', userRenamed: false, titleSource: '' });
  });

  it('empty / non-array input returns an empty Map', () => {
    assert.strictEqual(db.getSessionTitlesByIds([]).size, 0);
    assert.strictEqual(db.getSessionTitlesByIds(null).size, 0);
    assert.strictEqual(db.getSessionTitlesByIds(undefined).size, 0);
  });

  it('dedups repeated ids without error', () => {
    const batch = db.getSessionTitlesByIds(['cs-titled', 'cs-titled', 'cs-titled']);
    assert.deepStrictEqual(batch.get('cs-titled'), { title: 'My Title', userRenamed: true, titleSource: '' });
  });
});
