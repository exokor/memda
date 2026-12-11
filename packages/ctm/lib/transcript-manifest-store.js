'use strict';

// SQL for source_archive_manifest (migration v33). Every function takes an already-open handle and
// runs only inside the db-owner worker (op `transcriptManifestOp`, workers/db-owner-worker.js) or a
// test that owns its own temp database. lib/transcript-archiver.js never sees a database: the archive
// worker reaches these functions through the owner op, so there is one write path.

const { transcriptCursorSourceId, v2SourceFingerprint } = require('./transcript-source-identity');
const { restampMemdaHistorySourceSync } = require('./memda-history-restamp');
// The agent document-write register's DDL (ensure-only) and the pass version that
// stamps a scan row, so replaceDocWrites/docWriteScanSizes and lib/agent-doc-writes.js cannot drift.
const { ensureAgentDocWritesSchema, AGENT_DOC_WRITE_TABLES } = require('./migrations/v69-agent-doc-writes');
const { DOC_WRITE_PASS_VERSION } = require('./agent-doc-writes');

const MANIFEST_COLUMNS = Object.freeze([
  'source_path', 'provider', 'member_kind', 'unit_id', 'ctm_session_id', 'state', 'size_bytes', 'sha256',
  'source_mtime_ms', 'source_dev', 'source_ino', 'pin_path', 'archive_path', 'archive_bytes',
  'archive_sha256', 'frames_json', 'trash_path', 'last_verified_at_ms', 'state_changed_at_ms', 'last_error',
]);

// The states the archive pipeline writes (applyArchiveRows), plus `planned` (its intent row). A row in
// pinned / survivor / lost was written by an earlier version of this file and is only ever listed to be
// deleted (dev databases only).
const ARCHIVE_STATES = Object.freeze(['planned', 'archived', 'original_trashed', 'cold', 'hot', 'corrupt']);
const LEGACY_STATES = Object.freeze(['pinned', 'survivor', 'lost']);

const CHUNK = 400;

function readRows(db, paths) {
  const list = Array.from(new Set((paths || []).map(String)));
  const out = [];
  for (let i = 0; i < list.length; i += CHUNK) {
    const part = list.slice(i, i + CHUNK);
    const marks = part.map(() => '?').join(',');
    out.push(...db.prepare(`SELECT * FROM source_archive_manifest WHERE source_path IN (${marks})`).all(...part));
  }
  return out;
}

function _row(input) {
  const row = {};
  for (const column of MANIFEST_COLUMNS) row[column] = input[column];
  return row;
}

const ALL_STATES = Object.freeze([...ARCHIVE_STATES, ...LEGACY_STATES]);

// Rows in any of `states`, optionally changed before `olderThanMs` (state_changed_at_ms) or with a source
// mtime before `mtimeBeforeMs`. orderBy: 'mtime' (oldest source first) | 'mtime_desc' (newest source first, the
// recovery order) | 'verified' (least recently verified first) | 'changed' (oldest state change first, the
// default). Bounded to 2000 rows.
function listByState(db, { states = [], olderThanMs = 0, mtimeBeforeMs = 0, orderBy = 'changed', limit = 500 } = {}) {
  const wanted = (states || []).map(String).filter((s) => ALL_STATES.includes(s));
  if (!wanted.length) return [];
  const bounded = Math.max(1, Math.min(2000, Number(limit) || 500));
  const order = {
    mtime: 'source_mtime_ms, source_path',
    mtime_desc: 'source_mtime_ms DESC, source_path',
    verified: 'last_verified_at_ms, source_path',
  }[orderBy] || 'state_changed_at_ms, source_path';
  const marks = wanted.map(() => '?').join(',');
  const where = [`state IN (${marks})`];
  const params = [...wanted];
  if (Number(olderThanMs) > 0) { where.push('state_changed_at_ms < ?'); params.push(Number(olderThanMs)); }
  if (Number(mtimeBeforeMs) > 0) { where.push('source_mtime_ms < ?'); params.push(Number(mtimeBeforeMs)); }
  return db.prepare(`SELECT * FROM source_archive_manifest WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ?`)
    .all(...params, bounded);
}

// One row per state with its count, for the Setup retention card.
function countsByState(db) {
  return db.prepare('SELECT state, count(*) AS n FROM source_archive_manifest GROUP BY state').all();
}

function rowsForUnit(db, unitId) {
  return db.prepare('SELECT * FROM source_archive_manifest WHERE unit_id = ? ORDER BY source_path').all(String(unitId || ''));
}

// Import progress per transcript path: how many bytes of the file the importer has committed.
// Sources, strongest first (the answer is the MAX of what exists, each one a proven import position):
//  - conversation_source_members.byte_cursor (+ the carried partial line), the conversation kernel's committed
//    cursor, keyed by locator = the file path;
//  - conversation_ingest_cursor_v2.byte_offset for a source whose ONLY member is this path;
//  - transcript_files.offset (+ partial_line), the legacy importer's cursor, unless its status is
//    'import_skipped' (a skipped giant file was not imported, whatever its offset says).
// Returns { [path]: { byteOffset, sourceSize } }; a path with no cursor anywhere is absent.
function importCursors(db, paths) {
  const list = Array.from(new Set((paths || []).map(String)));
  const out = {};
  const note = (p, offset, size) => {
    const cur = out[p] || { byteOffset: 0, sourceSize: 0 };
    cur.byteOffset = Math.max(cur.byteOffset, Number(offset) || 0);
    cur.sourceSize = Math.max(cur.sourceSize, Number(size) || 0);
    out[p] = cur;
  };
  const has = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  const members = has('conversation_source_members');
  const ingest = members && has('conversation_ingest_cursor_v2');
  const files = has('transcript_files');
  for (let i = 0; i < list.length; i += CHUNK) {
    const part = list.slice(i, i + CHUNK);
    const marks = part.map(() => '?').join(',');
    if (members) {
      for (const r of db.prepare(`SELECT locator, byte_cursor + length(CAST(partial_line AS BLOB)) AS reached, observed_size
        FROM conversation_source_members WHERE locator IN (${marks})`).all(...part)) note(r.locator, r.reached, r.observed_size);
    }
    if (ingest) {
      for (const r of db.prepare(`SELECT m.locator AS locator, c.byte_offset AS reached, c.source_size AS source_size
        FROM conversation_source_members m JOIN conversation_ingest_cursor_v2 c ON c.source_id = m.source_id
        WHERE m.locator IN (${marks})
          AND (SELECT count(*) FROM conversation_source_members x WHERE x.source_id = m.source_id) = 1`).all(...part)) {
        note(r.locator, r.reached, r.source_size);
      }
    }
    if (files) {
      for (const r of db.prepare(`SELECT jsonl_path, offset + length(CAST(COALESCE(partial_line, '') AS BLOB)) AS reached, size
        FROM transcript_files WHERE jsonl_path IN (${marks}) AND COALESCE(status, 'ok') != 'import_skipped'`).all(...part)) {
        note(r.jsonl_path, r.reached, r.size);
      }
    }
  }
  return out;
}

// The one write path of the table. Deletes are limited to rows that never hold the only copy of a
// transcript: 'planned' (an aborted intent), 'archived' (an archive that was lost or is stale), 'hot' (a restored
// file, plain again) and the legacy states. original_trashed and cold rows are never deleted by this path.
function applyArchiveRows(db, { upserts = [], deletes = [] } = {}) {
  const columns = MANIFEST_COLUMNS.join(', ');
  const values = MANIFEST_COLUMNS.map((c) => `@${c}`).join(', ');
  const assignments = MANIFEST_COLUMNS.filter((c) => c !== 'source_path').map((c) => `${c} = excluded.${c}`).join(', ');
  const upsert = db.prepare(`INSERT INTO source_archive_manifest (${columns}) VALUES (${values})
    ON CONFLICT(source_path) DO UPDATE SET ${assignments}`);
  const remove = db.prepare("DELETE FROM source_archive_manifest WHERE source_path = ? AND state IN ('planned','archived','hot','pinned','survivor','lost')");
  let written = 0;
  db.transaction(() => {
    for (const p of deletes) written += remove.run(String(p)).changes;
    for (const r of upserts) written += upsert.run(_row(r)).changes;
  })();
  return { written };
}

// A restored transcript is byte-identical (sha256 proven) but is a new inode. Point every
// table that stores the file's identity at the new (dev, ino) WITHOUT touching a byte offset, so the
// importer finds its cursor valid: no cursor reset, no byte backfill, no re-ingest. One transaction.
//  - transcript_files: dev, ino, size, mtime_ms  (resolveStartCursor / sameFileIdentity compare dev+ino)
//  - conversation_ingest_cursor_v2: source_fingerprint = sha256(provider, source id, dev, ino)
//  - conversation_session_generation_v2: source_fingerprint of the session's current source
//  - conversation_source_members: observed_size, observed_mtime_ms (the member `fingerprint` hashes the
//    first line's bytes, not the inode, so it is already right)
// entries: [{ path, dev, ino, size, mtimeMs, provider, agentSessionId, memberKind }]; provider and
// agentSessionId are only a fallback for a main / bak path with no transcript_files row.
function restampIdentity(db, entries) {
  const out = { files: 0, cursors: 0, generations: 0, members: 0, memdaSessions: 0 };
  const has = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  const tables = {
    files: has('transcript_files'),
    cursors: has('conversation_ingest_cursor_v2'),
    generations: has('conversation_session_generation_v2'),
    members: has('conversation_source_members'),
  };
  const fileRow = tables.files ? db.prepare('SELECT provider, agent_session_id FROM transcript_files WHERE jsonl_path = ?') : null;
  const setFile = tables.files ? db.prepare('UPDATE transcript_files SET dev = ?, ino = ?, size = ?, mtime_ms = ? WHERE jsonl_path = ?') : null;
  const setCursor = tables.cursors ? db.prepare('UPDATE conversation_ingest_cursor_v2 SET source_fingerprint = ? WHERE source_id = ?') : null;
  const setGeneration = tables.generations ? db.prepare('UPDATE conversation_session_generation_v2 SET source_fingerprint = ? WHERE source_id = ?') : null;
  const setMember = tables.members ? db.prepare('UPDATE conversation_source_members SET observed_size = ?, observed_mtime_ms = ? WHERE locator = ?') : null;
  db.transaction(() => {
    for (const entry of entries || []) {
      const file = String(entry.path || '');
      const stat = { dev: String(entry.dev), ino: String(entry.ino) };
      if (!file) continue;
      const known = fileRow ? fileRow.get(file) : null;
      if (setFile) out.files += setFile.run(stat.dev, stat.ino, Number(entry.size) || 0, Number(entry.mtimeMs) || 0, file).changes;
      if (setMember) out.members += setMember.run(Number(entry.size) || 0, Number(entry.mtimeMs) || 0, file).changes;
      // A Memda log's import rows carry their own fingerprint scheme (sourceId `memda:<session>`).
      if (entry.provider === 'memda' && entry.memberKind === 'main') {
        const memda = restampMemdaHistorySourceSync(db, file);
        out.memdaSessions += memda.sessions;
        out.cursors += memda.cursors;
        out.generations += memda.generations;
        continue;
      }
      // Only <id>.jsonl and <id>.jsonl.bak own a session cursor; a subagent or sidecar file shares the
      // session id but not the cursor.
      if (entry.memberKind !== 'main' && entry.memberKind !== 'bak') continue;
      const provider = (known && known.provider) || entry.provider;
      const agentSessionId = (known && known.agent_session_id) || entry.agentSessionId;
      if (!provider || !agentSessionId) continue;
      const sourceId = transcriptCursorSourceId(provider, agentSessionId, file);
      const fingerprint = v2SourceFingerprint(provider === 'codex' ? 'openai' : provider, sourceId, stat);
      if (setCursor) out.cursors += setCursor.run(fingerprint, sourceId).changes;
      if (setGeneration) out.generations += setGeneration.run(fingerprint, sourceId).changes;
    }
  })();
  return out;
}

// agent_session_id -> ctm_session_id from agent_sessions (core domain: pass the core handle).
function ctmSessionIds(coreDb, agentSessionIds) {
  const list = Array.from(new Set((agentSessionIds || []).map(String)));
  const out = {};
  for (let i = 0; i < list.length; i += CHUNK) {
    const part = list.slice(i, i + CHUNK);
    const marks = part.map(() => '?').join(',');
    for (const r of coreDb.prepare(`SELECT agent_session_id, ctm_session_id FROM agent_sessions WHERE agent_session_id IN (${marks})`).all(...part)) {
      if (r.ctm_session_id) out[r.agent_session_id] = r.ctm_session_id;
    }
  }
  return out;
}

// ---- session_action_digest -----------------------------------------------------------
// This file is the only SQL zone for the table. The pass (lib/session-action-digest.js) produces rows; these
// functions persist and read them.

const DIGEST_COLUMNS = Object.freeze([
  'session_id', 'turn_id', 'source_path', 'source_size', 'started_at_ms', 'ended_at_ms', 'calls_total',
  'errors_total', 'output_bytes', 'digest_json',
]);

// Replace one source's rows. The table is keyed (session_id, turn_id): when another member (a .bak, a
// sibling) already reports a turn, the row with MORE calls wins; on a tie the larger source wins (the live file
// over its prefix .bak), then the newer write. One transaction. Returns { written, kept }.
function replaceDigest(db, sourcePath, rows, nowMs = Date.now()) {
  const source = String(sourcePath || '');
  if (!source) throw new TypeError('replaceDigest: sourcePath is required');
  const columns = [...DIGEST_COLUMNS, 'updated_at_ms'];
  const insert = db.prepare(`INSERT OR REPLACE INTO session_action_digest (${columns.join(', ')})
    VALUES (${columns.map((c) => `@${c}`).join(', ')})`);
  const other = db.prepare('SELECT calls_total, source_size FROM session_action_digest WHERE session_id = ? AND turn_id = ?');
  const out = { written: 0, kept: 0 };
  db.transaction(() => {
    db.prepare('DELETE FROM session_action_digest WHERE source_path = ?').run(source);
    for (const row of rows || []) {
      const existing = other.get(String(row.session_id), String(row.turn_id));
      if (existing && (Number(existing.calls_total) > Number(row.calls_total)
          || (Number(existing.calls_total) === Number(row.calls_total) && Number(existing.source_size) > Number(row.source_size)))) {
        out.kept += 1;
        continue;
      }
      const values = { updated_at_ms: Number(nowMs) };
      for (const column of DIGEST_COLUMNS) values[column] = row[column];
      values.source_path = source;
      insert.run(values);
      out.written += 1;
    }
  })();
  return out;
}

// The rows of `turnIds` in one session (buildResumeContext reads the same table through its own handle).
function digestRows(db, sessionId, turnIds) {
  const list = Array.from(new Set((turnIds || []).map(String)));
  const out = [];
  for (let i = 0; i < list.length; i += CHUNK) {
    const part = list.slice(i, i + CHUNK);
    out.push(...db.prepare(`SELECT * FROM session_action_digest WHERE session_id = ? AND turn_id IN (${part.map(() => '?').join(',')})`)
      .all(String(sessionId), ...part));
  }
  return out;
}

// source_path -> the source_size last digested (the largest, if rows disagree). Paths with no row are absent.
function digestSizes(db, paths) {
  const list = Array.from(new Set((paths || []).map(String)));
  const out = {};
  for (let i = 0; i < list.length; i += CHUNK) {
    const part = list.slice(i, i + CHUNK);
    for (const r of db.prepare(`SELECT source_path, max(source_size) AS size FROM session_action_digest
      WHERE source_path IN (${part.map(() => '?').join(',')}) GROUP BY source_path`).all(...part)) out[r.source_path] = Number(r.size);
  }
  return out;
}

// ---- agent_doc_write_payloads / agent_doc_write_scans ------------------------------
// This file is the only SQL zone for the two tables (migrations/v69-agent-doc-writes.js owns their DDL).
// The pass (lib/agent-doc-writes.js) produces rows; these functions persist and read them.

const DOC_WRITE_COLUMNS = Object.freeze([
  'source_path', 'call_key', 'session_id', 'provider', 'tool_kind', 'doc_id', 'text',
  'source_size', 'created_at_ms',
]);

const _ensuredDocWriteDbs = new WeakSet();

function _ensureDocWriteTables(db) {
  if (_ensuredDocWriteDbs.has(db)) return db;
  ensureAgentDocWritesSchema(db);
  _ensuredDocWriteDbs.add(db);
  return db;
}

// Replace one source's payload rows and record the scan watermark. One transaction: the
// source's previous rows are dropped (the pass always reports the whole file, so keeping them would
// only ever leave rows behind for a call the file no longer holds), the new ones are inserted, and the
// scan row is upserted at DOC_WRITE_PASS_VERSION — the version that makes a bumped pass re-scan a
// source whose size never moved. The same transaction replaces the source's doc SNAPSHOT rows
// (`snapshots`, the 4th argument), so a source's payload register and its snapshot register can never
// disagree about which file version they describe. Returns { written }.
function replaceDocWrites(db, sourcePath, sourceSize, rows, snapshots = [], nowMs = Date.now()) {
  const source = String(sourcePath || '');
  if (!source) throw new TypeError('replaceDocWrites: sourcePath is required');
  // The earlier signature put the write time in this position; a numeric 4th argument is read as it.
  if (typeof snapshots === 'number') { nowMs = snapshots; snapshots = []; }
  const size = Number(sourceSize) || 0;
  const now = Number(nowMs) || 0;
  _ensureDocWriteTables(db);
  const columns = [...DOC_WRITE_COLUMNS, 'updated_at_ms'];
  const insert = db.prepare(`INSERT OR REPLACE INTO agent_doc_write_payloads (${columns.join(', ')})
    VALUES (${columns.map((c) => `@${c}`).join(', ')})`);
  const insertSnapshot = db.prepare(`INSERT OR REPLACE INTO agent_doc_snapshots
    (source_path, call_key, session_id, doc_id, kind, text, at_ms)
    VALUES (@source_path, @call_key, @session_id, @doc_id, @kind, @text, @at_ms)`);
  let written = 0;
  db.transaction(() => {
    db.prepare('DELETE FROM agent_doc_write_payloads WHERE source_path = ?').run(source);
    for (const row of rows || []) {
      const values = { updated_at_ms: now };
      for (const column of DOC_WRITE_COLUMNS) values[column] = row[column];
      values.source_path = source;
      values.source_size = size;
      insert.run(values);
      written += 1;
    }
    db.prepare('DELETE FROM agent_doc_snapshots WHERE source_path = ?').run(source);
    for (const snapshot of snapshots || []) {
      insertSnapshot.run({
        source_path: source,
        call_key: String(snapshot.call_key || ''),
        session_id: String(snapshot.session_id === undefined ? '' : snapshot.session_id),
        doc_id: String(snapshot.doc_id || ''),
        kind: String(snapshot.kind || ''),
        text: String(snapshot.text || ''),
        at_ms: Number(snapshot.at_ms) || 0,
      });
    }
    db.prepare(`INSERT INTO agent_doc_write_scans (source_path, source_size, pass_version, scanned_at_ms)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(source_path) DO UPDATE SET source_size = excluded.source_size,
        pass_version = excluded.pass_version, scanned_at_ms = excluded.scanned_at_ms`)
      .run(source, size, DOC_WRITE_PASS_VERSION, now);
  })();
  return { written };
}

// source_path -> the source_size last scanned AT THE CURRENT PASS VERSION. A source scanned by an older
// pass (or never scanned) is absent, so the caller scans it again. Absent table = absent for every path.
function docWriteScanSizes(db, paths) {
  const list = Array.from(new Set((paths || []).map(String)));
  const out = {};
  if (!list.length) return out;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(AGENT_DOC_WRITE_TABLES[1])) return out;
  for (let i = 0; i < list.length; i += CHUNK) {
    const part = list.slice(i, i + CHUNK);
    for (const r of db.prepare(`SELECT source_path, source_size FROM agent_doc_write_scans
      WHERE source_path IN (${part.map(() => '?').join(',')}) AND pass_version = ?`).all(...part, DOC_WRITE_PASS_VERSION)) {
      out[r.source_path] = Number(r.source_size);
    }
  }
  return out;
}

// The rows themselves (tests and the index-adjacent readers); newest first, bounded.
function docWritePayloads(db, limit = 1000) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(AGENT_DOC_WRITE_TABLES[0])) return [];
  const bounded = Math.max(1, Math.min(100000, Number(limit) || 1000));
  return db.prepare('SELECT * FROM agent_doc_write_payloads ORDER BY created_at_ms DESC LIMIT ?').all(bounded);
}

// The doc snapshots, oldest first per document — the order the edit-pair builder walks
// (`at_ms` ascending within one `doc_id`, docs in id order). `sinceMs` bounds the walk to recent snapshots;
// a missing table is an empty list, never an error.
function listDocSnapshots(db, { sinceMs = 0, limit = 5000 } = {}) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(AGENT_DOC_WRITE_TABLES[2])) return [];
  const since = Number(sinceMs) || 0;
  const bounded = Math.max(1, Math.min(100000, Number(limit) || 5000));
  return db.prepare(`SELECT * FROM agent_doc_snapshots WHERE at_ms >= ?
    ORDER BY doc_id ASC, at_ms ASC LIMIT ?`).all(since, bounded);
}

module.exports = {
  MANIFEST_COLUMNS, ARCHIVE_STATES, LEGACY_STATES, readRows, ctmSessionIds,
  listByState, rowsForUnit, importCursors, applyArchiveRows, countsByState, restampIdentity,
  DIGEST_COLUMNS, replaceDigest, digestRows, digestSizes,
  DOC_WRITE_COLUMNS, replaceDocWrites, docWriteScanSizes, docWritePayloads, listDocSnapshots,
};
