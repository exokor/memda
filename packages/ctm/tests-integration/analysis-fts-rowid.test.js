'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tempDb = require('../tests/helpers/temp-db');

test('analysis FTS writer uses durable session_analyses rowids across deletes and reconnects', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-analysis-fts-writer-'));
  const dbPath = path.join(dir, "task-manager.db");
  const previousHome = process.env.HOME;
  const previousDataDir = process.env.CTM_DATA_DIR;
  process.env.HOME = dir;
  process.env.CTM_DATA_DIR = dir;

  const db = require('../db');
  try {
    tempDb.cloneDb(path.dirname(dbPath), { name: path.basename(dbPath), dbModule: db });
    for (const [sessionId, title] of [
      ['fts-alpha', 'alpha image'],
      ['fts-beta', 'beta image'],
      ['fts-gamma', 'gamma image'],
    ]) {
      db.upsertSessionAnalysis({ session_id: sessionId, title });
    }
    db.deleteSessionAnalysis('fts-beta');
    db.upsertSessionAnalysis({ session_id: 'fts-delta', title: 'delta image' });

    const rowids = db.dbFor('session_analyses').prepare(`
      SELECT a.ctm_session_id, a.rowid AS analysis_rowid, f.rowid AS fts_rowid
      FROM session_analyses a
      LEFT JOIN session_analyses_fts f ON f.rowid = a.rowid
      ORDER BY a.rowid
    `).all();
    assert.deepEqual(
      rowids.map((row) => [row.ctm_session_id, row.analysis_rowid, row.fts_rowid]),
      [
        ['fts-alpha', 1, 1],
        ['fts-gamma', 3, 3],
        ['fts-delta', 4, 4],
      ]
    );

    db.closeDb({ checkpointMode: 'NONE' });
    tempDb.restartClonedDb(db, dbPath);
    db.invalidateFtsRowidMap();
    assert.equal(db.ftsSearchAnalyses('gamma', 10)[0]?.session_id, 'fts-gamma');
    assert.equal(db.ftsSearchAnalyses('delta', 10)[0]?.session_id, 'fts-delta');
  } finally {
    try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('analysis FTS backfill repairs legacy ordinal rowids when enabled', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-analysis-fts-reindex-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const previousHome = process.env.HOME;
  const previousDataDir = process.env.CTM_DATA_DIR;
  const previousFlag = process.env.CTM_FTS_ROWID_REINDEX;
  process.env.HOME = dir;
  process.env.CTM_DATA_DIR = dir;
  process.env.CTM_FTS_ROWID_REINDEX = '1';

  const db = require('../db');
  try {
    tempDb.cloneDb(path.dirname(dbPath), { name: path.basename(dbPath), dbModule: db });
    db.upsertSessionAnalysis({ session_id: 'legacy-alpha', title: 'alpha archive' });
    db.upsertSessionAnalysis({ session_id: 'legacy-beta', title: 'beta archive' });
    db.upsertSessionAnalysis({ session_id: 'legacy-gamma', title: 'gamma archive' });

    const handle = db.getDb();
    db.dbFor('session_analyses_fts').prepare('DELETE FROM session_analyses_fts WHERE rowid = 2').run();
    db.dbFor('session_analyses').prepare('DELETE FROM session_analyses WHERE ctm_session_id = ?').run('legacy-beta');
    db.dbFor('session_analyses_fts').prepare('DELETE FROM session_analyses_fts WHERE rowid = 3').run();
    db.dbFor('session_analyses_fts').prepare(`
      INSERT INTO session_analyses_fts(
        rowid, title, summary, topics, category, skills_used, first_message, project
      ) VALUES (2, 'gamma archive', '', '', '', '', '', '')
    `).run();

    assert.equal(db.backfillFts(), 2);
    assert.deepEqual(
      db.dbFor('session_analyses_fts').prepare('SELECT rowid FROM session_analyses_fts ORDER BY rowid').all().map((row) => row.rowid),
      [1, 3]
    );
    assert.equal(db.ftsSearchAnalyses('gamma', 10)[0]?.session_id, 'legacy-gamma');
  } finally {
    try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    if (previousFlag === undefined) delete process.env.CTM_FTS_ROWID_REINDEX;
    else process.env.CTM_FTS_ROWID_REINDEX = previousFlag;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
