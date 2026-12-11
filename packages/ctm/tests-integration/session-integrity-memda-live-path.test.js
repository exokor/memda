'use strict';

// A memda CTM session's transcript lives at
// `<MEMDA_SESSIONS_DIR>/memda-<ctmSessionId>.jsonl`. The normal detectMismatches() file
// resolution (fileIndex built from getAllSessionFiles() + resolveDbSessionFile()) never looks
// there for a "legacy" memda row whose agent_session_id equals the bare ctm_session_id (no
// "memda-" prefix) — so it used to flag `missing_file` and, on recovery, clear file_size even
// though the transcript is very much alive. This test pins that the new
// resolveMemdaLiveTranscriptPath() re-check in session-integrity.js suppresses both the false
// `missing_file` flag and the destructive recovery, while a GENUINELY missing memda transcript
// still gets flagged/recovered as before (negative control).
//
// MEMDA_SESSIONS_DIR is read once at session-integrity.js module load time
// (memdaTranscript.defaultSessionsDir(process.env)), so the env var must be set BEFORE the
// first require of '../session-integrity' in this process. node's test runner gives each
// matched test file its own process, so this is safe here.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

let tmpRoot, memdaSessionsDir;
const savedEnv = {};

before(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-integrity-memda-live-')));
  memdaSessionsDir = path.join(tmpRoot, 'memda-live-data-sessions');
  fs.mkdirSync(memdaSessionsDir, { recursive: true });
  for (const k of ['MEMDA_SESSIONS_DIR', 'MEMDA_DEV_DIR', 'MEMDA_DATA_DIR']) {
    savedEnv[k] = process.env[k];
  }
  process.env.MEMDA_SESSIONS_DIR = memdaSessionsDir;
  delete process.env.MEMDA_DEV_DIR;
  delete process.env.MEMDA_DATA_DIR;
});

after(() => {
  for (const k of Object.keys(savedEnv)) {
    if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
  }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
});

// Required AFTER MEMDA_SESSIONS_DIR is set (module-level constant computed at require time).
const { detectMismatches, runIntegrityCheck } = require('../session-integrity');

function makeDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE ctm_sessions (
      id TEXT PRIMARY KEY, provider TEXT DEFAULT 'claude',
      project_path TEXT DEFAULT '', cwd TEXT DEFAULT '', title TEXT DEFAULT '',
      user_renamed INTEGER DEFAULT 0, starred INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT,
      provider TEXT DEFAULT 'claude', project_path TEXT DEFAULT '',
      provider_resume_id TEXT DEFAULT '',
      jsonl_path TEXT DEFAULT '', first_message TEXT DEFAULT '',
      file_size INTEGER DEFAULT 0, modified_at TEXT DEFAULT '',
      hostname TEXT DEFAULT '', model TEXT DEFAULT '', git_branch TEXT DEFAULT '',
      user_msg_count INTEGER DEFAULT 0, slug TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE startup_tasks (
      ctm_session_id TEXT PRIMARY KEY, agent_session_id TEXT
    );
  `);
  return db;
}

function writeMemdaTranscript(ctmId, text) {
  const filePath = path.join(memdaSessionsDir, `memda-${ctmId}.jsonl`);
  const rows = [
    { type: 'session_meta', provider: 'memda', sessionId: ctmId, chatSessionId: `memda-${ctmId}`, timestamp: '2026-07-11T00:00:00.000Z' },
    {
      type: 'user', provider: 'memda', sessionId: ctmId, chatSessionId: `memda-${ctmId}`,
      timestamp: '2026-07-11T00:00:01.000Z',
      message: { role: 'user', content: [{ type: 'text', text }] },
    },
  ];
  fs.writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return filePath;
}

// "Legacy" shape: agent_session_id === ctm_session_id. Session integrity logs the false
// `[missing_file]` flag and then runs its destructive file-size clear-and-recover path for this
// shape.
function insertLegacyMemdaRow(db, ctmId, fileSize, { provider = 'memda' } = {}) {
  db.prepare('INSERT INTO ctm_sessions (id, provider, created_at) VALUES (?, ?, ?)')
    .run(ctmId, provider, '2026-07-11 00:00:00');
  db.prepare(`
    INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, jsonl_path, file_size, modified_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(ctmId, ctmId, provider, '', fileSize, '2026-07-11 00:00:01');
}

describe('session-integrity resolves memda transcripts at the live-data path', () => {
  it('does not flag missing_file when the memda live-data transcript exists', () => {
    const db = makeDb();
    try {
      const ctmId = 'aaaaaaaa-1111-4111-8111-111111111111';
      const filePath = writeMemdaTranscript(ctmId, 'Fix the pg forwarder gap');
      const stat = fs.statSync(filePath);
      insertLegacyMemdaRow(db, ctmId, stat.size);

      // getAllSessionFiles intentionally returns NOTHING — simulating that the normal
      // Claude/Codex directory scan never covers MEMDA_SESSIONS_DIR (the actual bug: the
      // fileIndex/resolveDbSessionFile lookup has no entry for this session at all).
      const issues = detectMismatches(db, () => []);
      assert.equal(issues.some((i) => i.type === 'missing_file' && i.sessionId === ctmId), false,
        'a live memda transcript must not be flagged missing_file');
    } finally {
      db.close();
    }
  });

  it('a genuinely missing memda transcript is still flagged (negative control)', () => {
    const db = makeDb();
    try {
      const ctmId = 'bbbbbbbb-2222-4222-8222-222222222222';
      // No file written at all — file_size > 0 in the DB, nothing on disk anywhere.
      insertLegacyMemdaRow(db, ctmId, 4096);

      const issues = detectMismatches(db, () => []);
      const flagged = issues.find((i) => i.type === 'missing_file' && i.sessionId === ctmId);
      assert.ok(flagged, 'a genuinely missing memda transcript must still be flagged');
    } finally {
      db.close();
    }
  });

  it('recovery does not clear file_size for a live memda session (full runIntegrityCheck)', () => {
    const db = makeDb();
    try {
      const ctmId = 'cccccccc-3333-4333-8333-333333333333';
      const filePath = writeMemdaTranscript(ctmId, 'Ship the durable row append fix');
      const stat = fs.statSync(filePath);
      insertLegacyMemdaRow(db, ctmId, stat.size);

      const result = runIntegrityCheck({ db, getAllSessionFiles: () => [], autoRecover: true });
      assert.equal(
        result.issues.some((i) => i.type === 'missing_file' && i.sessionId === ctmId),
        false,
        'no missing_file issue for a live memda session'
      );
      const row = db.prepare('SELECT file_size FROM agent_sessions WHERE ctm_session_id = ?').get(ctmId);
      assert.equal(row.file_size, stat.size, 'file_size must be left untouched — the transcript is not missing');
    } finally {
      db.close();
    }
  });

  it('recovery still clears file_size for a genuinely missing memda transcript (negative control)', () => {
    const db = makeDb();
    try {
      const ctmId = 'dddddddd-4444-4444-8444-444444444444';
      insertLegacyMemdaRow(db, ctmId, 8192);

      const result = runIntegrityCheck({ db, getAllSessionFiles: () => [], autoRecover: true });
      assert.equal(
        result.issues.some((i) => i.type === 'missing_file' && i.sessionId === ctmId),
        true,
        'a genuinely missing memda transcript should still be flagged'
      );
      const row = db.prepare('SELECT file_size FROM agent_sessions WHERE ctm_session_id = ?').get(ctmId);
      assert.equal(row.file_size, 0, 'file_size should be cleared for a truly-missing legacy row');
    } finally {
      db.close();
    }
  });

  it('legacy row shape: provider="" AND jsonl_path="" with a live transcript is neither flagged nor cleared', () => {
    // The row that got wrongly cleared carried NO memda marker at all:
    //   agent_session_id === ctm_session_id, provider='', jsonl_path='', file_size>0
    // while the transcript lived at <sessionsDir>/memda-<sid>.jsonl (under a SEPARATE
    // provider-prefixed sibling row). Any provider/path-gated guard misses this shape — the
    // live-data probe must run unconditionally for every missing-file candidate.
    const db = makeDb();
    try {
      const ctmId = 'eeeeeeee-5555-4555-8555-555555555555';
      const filePath = writeMemdaTranscript(ctmId, 'Incident-shape legacy row');
      const stat = fs.statSync(filePath);
      insertLegacyMemdaRow(db, ctmId, stat.size, { provider: '' });
      // The provider-prefixed sibling row that owns the transcript path in production.
      db.prepare(`
        INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, jsonl_path, file_size, modified_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(`memda-${ctmId}`, ctmId, 'memda', filePath, stat.size, '2026-07-11 00:00:01');

      const result = runIntegrityCheck({ db, getAllSessionFiles: () => [], autoRecover: true });
      assert.equal(
        result.issues.some((i) => i.type === 'missing_file' && i.sessionId === ctmId),
        false,
        'the markerless legacy row must not be flagged missing_file when the memda transcript exists'
      );
      const row = db.prepare('SELECT file_size FROM agent_sessions WHERE agent_session_id = ?').get(ctmId);
      assert.equal(row.file_size, stat.size, 'file_size must be left untouched on the markerless legacy row');
    } finally {
      db.close();
    }
  });

  it('recovery skips a stale pre-fix missing_file issue for the markerless legacy shape (externally-supplied issue list)', () => {
    const { recoverMismatches } = require('../session-integrity');
    const db = makeDb();
    try {
      const ctmId = 'ffffffff-6666-4666-8666-666666666666';
      const filePath = writeMemdaTranscript(ctmId, 'Stale persisted issue replay');
      const stat = fs.statSync(filePath);
      insertLegacyMemdaRow(db, ctmId, stat.size, { provider: '' });

      // Replay a persisted issue produced BEFORE the detection-side fix existed.
      const staleIssue = {
        type: 'missing_file', severity: 'warning', sessionId: ctmId,
        details: { expected_file_id: ctmId, db_file_size: stat.size, db_jsonl_path: '', db_provider: '' },
        suggestion: 'File may have been deleted or moved. Check .jsonl.bak variant.',
      };
      const recovery = recoverMismatches(db, [staleIssue], () => []);
      assert.equal(recovery.fixed, 0, 'nothing to fix — the transcript exists');
      const row = db.prepare('SELECT file_size FROM agent_sessions WHERE agent_session_id = ?').get(ctmId);
      assert.equal(row.file_size, stat.size, 'recovery must not clear file_size for the live markerless legacy row');
    } finally {
      db.close();
    }
  });
});
