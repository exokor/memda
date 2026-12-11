'use strict';

// Fixtures extracted from tests-integration/conversation-freeze-redesign.test.js
// so the test file stays under the file-size cap. Moved verbatim; only require
// paths changed, plus one `cleanupAnchorDir()` accessor for the module-private
// anchor directory the `test.after` hook in the test file used to remove.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const dbModule = require('../../db');
const tempDb = require('../../tests/helpers/temp-db');
const { ANCHOR_PREFIX } = require('../../lib/conversation-import/source-checkpoint');
const { ensureConversationKernelTables } = require('../../lib/conversation-source-registry');

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fn(dir); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function withTempDb(prefix, fn) {
  return withTempDir(prefix, (dir) => {
    const priorV2Ingest = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
    process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '1';
    tempDb.cloneDb(dir, { name: 'ctm.db', dbModule });
    try {
      const db = dbModule.getDb();
      ensureConversationKernelTables(db);
      return fn(db, dir);
    } finally {
      dbModule.closeDb({ checkpointMode: 'NONE' });
      if (priorV2Ingest === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
      else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = priorV2Ingest;
    }
  });
}


function visibleV2Texts(db, sessionId) {
  return db.prepare(`
    SELECT i.text
      FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p
        ON p.session_id=i.session_id AND p.stable_key=i.stable_key
     WHERE i.session_id=? AND p.visible=1
     ORDER BY p.position_key,p.stable_key
  `).all(sessionId).map((row) => row.text);
}

async function withTempDbAsync(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const priorV2Ingest = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
  process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '1';
  tempDb.cloneDb(dir, { name: 'ctm.db', dbModule });
  try {
    const db = dbModule.getDb();
    ensureConversationKernelTables(db);
    return await fn(db, dir);
  } finally {
    dbModule.closeDb({ checkpointMode: 'NONE' });
    if (priorV2Ingest === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
    else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = priorV2Ingest;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function backfillRecoveryFixture() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE transcript_byte_backfill_ranges (
      jsonl_path TEXT PRIMARY KEY, ctm_session_id TEXT, agent_session_id TEXT, provider TEXT,
      start_offset INTEGER, end_offset INTEGER, next_offset INTEGER, status TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE conversation_recovery_progress (
      job_name TEXT PRIMARY KEY, total_bytes INTEGER, ewma_bps REAL,
      last_progress_at_ms INTEGER, last_observed_at_ms INTEGER, updated_at TEXT
    );
    CREATE TABLE transcript_files (
      jsonl_path TEXT PRIMARY KEY, agent_session_id TEXT, ctm_session_id TEXT, provider TEXT,
      offset INTEGER, size INTEGER, status TEXT, last_error TEXT, updated_at TEXT
    );
  `);
  return db;
}

let anchorDir = null;

function anchorDirPath() {
  if (!anchorDir) anchorDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cursor-anchor-'));
  return anchorDir;
}

function cleanupAnchorDir() {
  if (anchorDir) fs.rmSync(anchorDir, { recursive: true, force: true });
}

// A non-repeating byte pattern so no two windows are accidentally equal by construction.
function anchorPattern(size, seed = 0) {
  const buffer = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1) buffer[i] = (i * 31 + seed * 7 + (i >> 8)) & 0xff;
  return buffer;
}

function anchorWriteFile(name, buffer) {
  const file = path.join(anchorDirPath(), name);
  fs.writeFileSync(file, buffer);
  return file;
}

function anchorEncodeAnchor(value) {
  return ANCHOR_PREFIX + Buffer.from(JSON.stringify(value)).toString('base64url');
}

function anchorFlip(file, offset) {
  const fd = fs.openSync(file, 'r+');
  try {
    const byte = Buffer.alloc(1);
    fs.readSync(fd, byte, 0, 1, offset);
    byte[0] ^= 1;
    fs.writeSync(fd, byte, 0, 1, offset);
  } finally { fs.closeSync(fd); }
}

module.exports = {
  withTempDir,
  withTempDb,
  visibleV2Texts,
  withTempDbAsync,
  backfillRecoveryFixture,
  cleanupAnchorDir,
  anchorDirPath,
  anchorPattern,
  anchorWriteFile,
  anchorEncodeAnchor,
  anchorFlip,
};
