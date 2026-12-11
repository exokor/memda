'use strict';

// Regression test for the getSessionDisplayTitleInfo query: the agent_sessions subquery is
// filtered to the target ctm session before the ROW_NUMBER() window runs, instead of ranking
// every row. The filter must NOT change which row wins: rn=1 still has to be the LATEST
// agent_session for that ctm session, and the agent_session_id fallback path must still
// resolve. Both ids bind into the statement.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const tempDb = require('../tests/helpers/temp-db');

let tmp, db;
const saved = {};

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-title-info-')));
  for (const k of ['HOME', 'CTM_DATA_DIR', 'MEMDA_DATA_DIR']) saved[k] = process.env[k];
  process.env.HOME = tmp;
  process.env.CTM_DATA_DIR = tmp;
  process.env.MEMDA_DATA_DIR = tmp;
  db = require('../db');
  tempDb.cloneDb(tmp, { name: "task-manager.db", dbModule: db });
  assert.ok(db.getDbPath().startsWith(tmp), `isolated DB required, got ${db.getDbPath()}`);
});

after(() => {
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  for (const k of Object.keys(saved)) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

describe('getSessionDisplayTitleInfo: filtered agent_sessions subquery picks the latest row', () => {
  it('with two agent_sessions for one ctm session, rn=1 is the newest (renameName from the latest)', () => {
    const d = db.getDb();
    const cs = 'cs-latest-1';
    db.dbFor('ctm_sessions').prepare("INSERT INTO ctm_sessions (id, title, user_renamed) VALUES (?, '', 0)").run(cs);
    // Older agent session.
    db.dbFor('agent_sessions').prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, rename_name, first_message, modified_at, updated_at, created_at)
               VALUES (?, ?, 'OLD-NAME', 'old first message', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run('as-old', cs);
    // Newer agent session (latest modified_at) — its fields must win.
    db.dbFor('agent_sessions').prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, rename_name, first_message, modified_at, updated_at, created_at)
               VALUES (?, ?, 'NEW-NAME', 'new first message', '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z')`).run('as-new', cs);

    const info = db.getSessionDisplayTitleInfo(cs);
    assert.ok(info, 'returns info for the ctm id');
    assert.strictEqual(info.ctmSessionId, cs);
    assert.strictEqual(info.renameName, 'NEW-NAME', 'latest agent_session (rn=1) supplies rename_name, not the older one');
  });

  it('resolves via the agent_session_id fallback path (id bound to both the subquery filter and outer WHERE)', () => {
    const d = db.getDb();
    const cs = 'cs-fallback-2';
    db.dbFor('ctm_sessions').prepare("INSERT INTO ctm_sessions (id, title, user_renamed) VALUES (?, '', 0)").run(cs);
    db.dbFor('agent_sessions').prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, rename_name, first_message, modified_at, updated_at, created_at)
               VALUES (?, ?, 'FB-NAME', 'fb first message', '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z')`).run('agent-xyz', cs);

    // Looked up by the AGENT session id (not the ctm id) → fallback rowForCtmId(agent.ctm_session_id).
    const info = db.getSessionDisplayTitleInfo('agent-xyz');
    assert.ok(info, 'fallback resolves agent_session_id → ctm session');
    assert.strictEqual(info.ctmSessionId, cs);
    assert.strictEqual(info.renameName, 'FB-NAME');
  });

  it('returns null for an unknown id', () => {
    assert.strictEqual(db.getSessionDisplayTitleInfo('does-not-exist'), null);
  });

  // The payload carries the ONE display view beside the legacy fields, and the
  // legacy `displayTitle` is exactly its text.
  it('carries titleView and derives displayTitle from it', () => {
    const cs = 'cs-titleview-3';
    db.dbFor('ctm_sessions').prepare(
      "INSERT INTO ctm_sessions (id, title, user_renamed, title_source) VALUES (?, ?, 0, 'ai_title')",
    ).run(cs, 'Generated name');
    db.dbFor('agent_sessions').prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, rename_name, first_message, modified_at, updated_at, created_at)
               VALUES (?, ?, '', 'first prompt', '2026-06-02T00:00:00Z', '2026-06-02T00:00:00Z', '2026-06-02T00:00:00Z')`).run('as-tv', cs);

    const info = db.getSessionDisplayTitleInfo(cs);
    assert.ok(info.titleView, 'titleView present');
    assert.strictEqual(info.titleView.text, 'Generated name');
    assert.strictEqual(info.titleView.base, 'Generated name');
    assert.strictEqual(info.titleView.source, 'ai_title');
    assert.strictEqual(info.titleView.rank, 20);
    assert.strictEqual(info.displayTitle, info.titleView.text, 'legacy displayTitle is the view text');
  });
});

// Tier 1 is written only by an explicit rename action or
// a brand-new create with an explicit title. A user-looking `startup_tasks.label` is never
// promoted, and the display helper returns the row as stored.
describe('startup_tasks.label never promotes to a tier-1 title', () => {
  const readRow = (id) => db.dbFor('ctm_sessions')
    .prepare('SELECT title, user_renamed, title_source, title_status FROM ctm_sessions WHERE id = ?')
    .get(id);

  it('a startup label equal to the row title does not protect the row from a provider_title write', () => {
    const cs = 'cs-wp1-label-equals-title';
    db.dbFor('ctm_sessions').prepare(
      "INSERT INTO ctm_sessions (id, title, user_renamed, title_source, title_status) VALUES (?, ?, 0, 'ai_title', 'generated')",
    ).run(cs, 'Garden club newsletter draft from the spring notes');
    db.addStartupTask(cs, 'Garden club newsletter draft from the spring notes', '', [], '/Users/example/ws/home', null, 'memda', cs);

    db.setSessionTitleNew(cs, 'Agent Name', false, { source: 'provider_title', status: 'imported' });

    const row = readRow(cs);
    assert.strictEqual(row.title, 'Agent Name', 'the tier-2 write is not blocked by the label');
    assert.strictEqual(row.user_renamed, 0, 'the label must not launder the row into tier 1');
    assert.strictEqual(row.title_source, 'provider_title');
    assert.strictEqual(row.title_status, 'imported');
  });

  it('a different user-looking startup label does not promote either', () => {
    const cs = 'cs-wp1-label-differs';
    db.dbFor('ctm_sessions').prepare(
      "INSERT INTO ctm_sessions (id, title, user_renamed, title_source, title_status) VALUES (?, ?, 0, 'ai_title', 'generated')",
    ).run(cs, 'Reading list notes');
    db.addStartupTask(cs, 'Garden club follow-ups', '', [], '/Users/example/ws/home', null, 'memda', cs);

    db.setSessionTitleNew(cs, 'Agent Name', false, { source: 'provider_title', status: 'imported' });

    const row = readRow(cs);
    assert.strictEqual(row.title, 'Agent Name');
    assert.strictEqual(row.user_renamed, 0);
    assert.strictEqual(row.title_source, 'provider_title');
    assert.strictEqual(row.title_status, 'imported');
  });

  it('display returns the stored row title and userRenamed=false, never the startup label', () => {
    const cs = 'cs-wp1-display-stored';
    db.dbFor('ctm_sessions').prepare(
      "INSERT INTO ctm_sessions (id, title, user_renamed, title_source, title_status) VALUES (?, ?, 0, 'ai_title', 'generated')",
    ).run(cs, 'Stored tier-3 title');
    db.addStartupTask(cs, 'A User Looking Label', '', [], '/Users/example/ws/home', null, 'memda', cs);

    const info = db.getSessionDisplayTitleInfo(cs);
    assert.ok(info, 'returns info for the ctm id');
    assert.strictEqual(info.title, 'Stored tier-3 title');
    assert.strictEqual(info.userRenamed, false);
    assert.strictEqual(info.titleSource, 'ai_title', 'provenance comes from ctm_sessions only');
    assert.strictEqual(info.titleStatus, 'generated');
  });
});
