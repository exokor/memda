'use strict';

// listPrompts should surface cheap per-row metadata the consolidated sidebar
// shows: use_count (from prompt_usage) and version (max prompt_versions.version).
// Both are additive subqueries — no N+1 from the client.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tempDb = require('../tests/helpers/temp-db');

let tmp, previousHome, previousDataDir, previousMemdaSessionsDir, previousDisableDesktop, db;

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'list-prompts-usage-')));
  previousHome = process.env.HOME;
  previousDataDir = process.env.CTM_DATA_DIR;
  previousMemdaSessionsDir = process.env.MEMDA_SESSIONS_DIR;
  previousDisableDesktop = process.env.CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS;
  process.env.HOME = tmp;
  process.env.CTM_DATA_DIR = tmp;
  process.env.MEMDA_SESSIONS_DIR = path.join(tmp, 'empty-memda-sessions');
  process.env.CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS = '1';
  fs.mkdirSync(process.env.MEMDA_SESSIONS_DIR, { recursive: true });
  db = require('../db');
  tempDb.cloneDb(tmp, { name: "task-manager.db", dbModule: db });
  assert.ok(db.getDbPath().startsWith(tmp), `test DB must be isolated under tmp, got ${db.getDbPath()}`);
});

after(() => {
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
  if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = previousDataDir;
  if (previousMemdaSessionsDir === undefined) delete process.env.MEMDA_SESSIONS_DIR; else process.env.MEMDA_SESSIONS_DIR = previousMemdaSessionsDir;
  if (previousDisableDesktop === undefined) delete process.env.CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS; else process.env.CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS = previousDisableDesktop;
});

describe('listPrompts use_count + version', () => {
  it('returns use_count from prompt_usage and version from prompt_versions', () => {
    const d = db.getDb();
    const pid = db.dbFor('prompts').prepare("INSERT INTO prompts (title, content) VALUES ('p', 'body')").run().lastInsertRowid;
    // two usages, two distinct sessions
    db.dbFor('prompt_usage').prepare("INSERT INTO prompt_usage (prompt_id, session_id, used_at) VALUES (?, 's1', '2026-06-01T00:00:00Z')").run(pid);
    db.dbFor('prompt_usage').prepare("INSERT INTO prompt_usage (prompt_id, session_id, used_at) VALUES (?, 's2', '2026-06-02T00:00:00Z')").run(pid);
    // two versions
    db.dbFor('prompt_versions').prepare("INSERT INTO prompt_versions (prompt_id, version, title, content) VALUES (?, 1, 'p', 'a')").run(pid);
    db.dbFor('prompt_versions').prepare("INSERT INTO prompt_versions (prompt_id, version, title, content) VALUES (?, 2, 'p', 'b')").run(pid);

    const row = db.listPrompts().find(p => p.id === pid);
    assert.ok(row, 'prompt is listed');
    assert.strictEqual(row.use_count, 2, 'use_count counts prompt_usage rows');
    assert.strictEqual(row.version, 2, 'version is the max prompt_versions.version');
  });

  it('reports zero use_count and null/0 version for an unused prompt', () => {
    const d = db.getDb();
    const pid = db.dbFor('prompts').prepare("INSERT INTO prompts (title, content) VALUES ('fresh', 'x')").run().lastInsertRowid;
    const row = db.listPrompts().find(p => p.id === pid);
    assert.strictEqual(row.use_count, 0);
    assert.ok(row.version === null || row.version === 0, `expected no version, got ${row.version}`);
  });
});
