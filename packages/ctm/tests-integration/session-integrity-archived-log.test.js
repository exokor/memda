'use strict';

// The integrity sweep must not read an archived log as a missing one. A Memda log archived as
// `<id>.jsonl.zst` beside its (gone) original, and a Claude transcript whose manifest row is `archived`, keep their
// agent_sessions row: detection raises no missing_file, and a stale persisted missing_file replayed into recovery is skipped
// instead of clearing file_size, deleting the row or copying a .bak over the live path.
//
// MEMDA_SESSIONS_DIR and HOME are read once when session-integrity.js loads, so both are set before the require.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const Database = require('better-sqlite3');

const hasZstd = typeof zlib.zstdCompressSync === 'function';
let tmpRoot;
let memdaDir;
let claudeProjectDir;
const saved = {};

before(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-integrity-archived-')));
  memdaDir = path.join(tmpRoot, 'memda-sessions');
  claudeProjectDir = path.join(tmpRoot, '.claude', 'projects', '-proj');
  fs.mkdirSync(memdaDir, { recursive: true });
  fs.mkdirSync(claudeProjectDir, { recursive: true });
  for (const key of ['MEMDA_SESSIONS_DIR', 'MEMDA_DEV_DIR', 'MEMDA_DATA_DIR', 'HOME', 'CTM_DATA_DIR']) saved[key] = process.env[key];
  process.env.MEMDA_SESSIONS_DIR = memdaDir;
  process.env.HOME = tmpRoot;
  process.env.CTM_DATA_DIR = path.join(tmpRoot, 'data');
  delete process.env.MEMDA_DEV_DIR;
  delete process.env.MEMDA_DATA_DIR;
});

after(() => {
  require('../lib/transcript-source').setDefaultManifestSource({ db: null });
  for (const key of Object.keys(saved)) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const { detectMismatches, recoverMismatches, runIntegrityCheck } = require('../session-integrity');
const transcriptSource = require('../lib/transcript-source');

function makeDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE ctm_sessions (
      id TEXT PRIMARY KEY, provider TEXT DEFAULT 'claude', project_path TEXT DEFAULT '', cwd TEXT DEFAULT '', title TEXT DEFAULT '',
      user_renamed INTEGER DEFAULT 0, starred INTEGER DEFAULT 0, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT DEFAULT 'claude', project_path TEXT DEFAULT '',
      provider_resume_id TEXT DEFAULT '', jsonl_path TEXT DEFAULT '', first_message TEXT DEFAULT '', file_size INTEGER DEFAULT 0,
      modified_at TEXT DEFAULT '', hostname TEXT DEFAULT '', model TEXT DEFAULT '', git_branch TEXT DEFAULT '', user_msg_count INTEGER DEFAULT 0,
      slug TEXT DEFAULT '', created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE startup_tasks (ctm_session_id TEXT PRIMARY KEY, agent_session_id TEXT);
    CREATE TABLE source_archive_manifest (
      source_path TEXT PRIMARY KEY, unit_id TEXT, provider TEXT, member_kind TEXT, state TEXT, size_bytes INTEGER,
      source_mtime_ms INTEGER, sha256 TEXT, archive_path TEXT, frames_json TEXT, pin_path TEXT, trash_path TEXT
    );
  `);
  return db;
}

function insertRow(db, { id, provider, jsonlPath, size }) {
  db.prepare('INSERT INTO ctm_sessions (id, provider, created_at) VALUES (?, ?, ?)').run(id, provider, '2026-09-01 00:00:00');
  db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, jsonl_path, file_size, modified_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, id, provider, jsonlPath, size, '2026-09-01 00:00:01');
}

const rowOf = (db, id) => db.prepare('SELECT * FROM agent_sessions WHERE ctm_session_id = ?').get(id);

describe('integrity sweep leaves the row of a session whose log is archived', () => {
  it('Memda log archived as <id>.jsonl.zst: no missing_file, row untouched by the full sweep', { skip: !hasZstd }, () => {
    const db = makeDb();
    try {
      const id = 'aaaaaaaa-1111-4111-8111-111111111111';
      const text = `${JSON.stringify({ type: 'session_meta', provider: 'memda', sessionId: id, chatSessionId: `memda-${id}`, timestamp: '2026-09-01T00:00:00Z' })}\n`;
      fs.writeFileSync(path.join(memdaDir, `memda-${id}.jsonl.zst`), zlib.zstdCompressSync(Buffer.from(text)));
      insertRow(db, { id, provider: 'memda', jsonlPath: '', size: Buffer.byteLength(text) });

      const result = runIntegrityCheck({ db, getAllSessionFiles: () => [], autoRecover: true });
      assert.equal(result.issues.some((issue) => issue.type === 'missing_file' && issue.sessionId === id), false);
      assert.equal(rowOf(db, id).file_size, Buffer.byteLength(text), 'file_size was not cleared');
    } finally {
      db.close();
    }
  });

  it('Claude transcript with an archived manifest row: no missing_file and a replayed stale issue changes nothing', () => {
    const db = makeDb();
    try {
      const id = 'bbbbbbbb-2222-4222-8222-222222222222';
      const live = path.join(claudeProjectDir, `${id}.jsonl`);
      db.prepare(`INSERT INTO source_archive_manifest (source_path, unit_id, provider, member_kind, state, size_bytes, source_mtime_ms, sha256, archive_path, frames_json)
        VALUES (?, ?, 'claude', 'main', 'archived', 5000, 1, 'abc', ?, ?)`).run(live, id, path.join(tmpRoot, 'archive.zst'), JSON.stringify([[0, 5000, 0, 100, 'x']]));
      transcriptSource.setDefaultManifestSource({ db: () => db });
      fs.writeFileSync(`${live}.bak`, 'bak-bytes\n');
      insertRow(db, { id, provider: 'claude', jsonlPath: live, size: 5000 });

      const issues = detectMismatches(db, () => []);
      assert.equal(issues.some((issue) => issue.type === 'missing_file' && issue.sessionId === id), false);

      const stale = { type: 'missing_file', severity: 'warning', sessionId: id, details: { expected_file_id: id, db_jsonl_path: live, db_file_size: 5000 } };
      const recovered = recoverMismatches(db, [stale], () => []);
      assert.equal(recovered.fixed, 0);
      assert.equal(recovered.skipped, 1);
      assert.equal(fs.existsSync(live), false, 'the .bak was not copied over the archived live path');
      assert.equal(rowOf(db, id).file_size, 5000);
    } finally {
      transcriptSource.setDefaultManifestSource({ db: null });
      db.close();
    }
  });

  it('a .bak is not copied over a live path the manifest owns, even with no db_jsonl_path on the issue', () => {
    const db = makeDb();
    try {
      const id = 'cccccccc-3333-4333-8333-333333333333';
      const live = path.join(claudeProjectDir, `${id}.jsonl`);
      db.prepare(`INSERT INTO source_archive_manifest (source_path, unit_id, provider, member_kind, state, size_bytes, source_mtime_ms, sha256, archive_path, frames_json)
        VALUES (?, ?, 'claude', 'main', 'archived', 100, 1, 'abc', ?, ?)`).run(live, id, path.join(tmpRoot, 'archive2.zst'), JSON.stringify([[0, 100, 0, 50, 'x']]));
      transcriptSource.setDefaultManifestSource({ db: () => db });
      fs.writeFileSync(`${live}.bak`, 'bak-bytes\n');
      insertRow(db, { id, provider: 'claude', jsonlPath: '', size: 100 });

      recoverMismatches(db, [{ type: 'missing_file', severity: 'warning', sessionId: id, details: { expected_file_id: id } }], () => []);
      assert.equal(fs.existsSync(live), false, 'the manifest owns the live path; a blind copy would fork the inode');
    } finally {
      transcriptSource.setDefaultManifestSource({ db: null });
      db.close();
    }
  });

  it('negative control: a genuinely missing Claude transcript is still flagged', () => {
    const db = makeDb();
    try {
      const id = 'dddddddd-4444-4444-8444-444444444444';
      insertRow(db, { id, provider: 'claude', jsonlPath: path.join(claudeProjectDir, `${id}.jsonl`), size: 777 });
      const issues = detectMismatches(db, () => []);
      assert.equal(issues.some((issue) => issue.type === 'missing_file' && issue.sessionId === id), true);
    } finally {
      db.close();
    }
  });
});
