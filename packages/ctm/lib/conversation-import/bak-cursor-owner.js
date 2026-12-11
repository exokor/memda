'use strict';

const transcriptSource = require('../transcript-source');
const { parseAnchorGuard, verifyCursorAnchor, sameFileIdentity } = require('./source-checkpoint');

// Called only from transcript-store's owner ingest, where this cursor handoff shares
// the transaction owner with the v2 cursor seed.
function seedBakTranscriptFileCursor(db, { filePath, stat }) {
  const bakPath = String(filePath || '').endsWith('.jsonl.bak') ? filePath : `${filePath}.bak`;
  if (!bakPath.endsWith('.jsonl.bak') || db.prepare('SELECT 1 FROM transcript_files WHERE jsonl_path=?').get(bakPath)) return false;
  const sourceStat = bakPath === filePath ? stat : transcriptSource.statTranscriptSync(bakPath);
  const prior = db.prepare('SELECT * FROM transcript_files WHERE jsonl_path=?').get(bakPath === filePath ? filePath.replace(/\.bak$/, '') : filePath);
  // The guard is an anchor-v1 proof of the .bak's own bytes. Seed iff it parses
  // and its windows re-hash equal at the recorded offset; anything else (including a legacy
  // full-/progress guard) is not a proof for this file and is left unseeded.
  if (!sourceStat || sourceStat.state === 'missing' || !prior
    || !parseAnchorGuard(prior.cursor_guard)
    || !sameFileIdentity(prior, sourceStat)
    || Number(prior.offset || 0) > Number(sourceStat.size || 0)) return false;
  if (!verifyCursorAnchor(bakPath, Number(prior.offset || 0), prior.cursor_guard, null)) return false;
  db.prepare(`INSERT INTO transcript_files (jsonl_path,agent_session_id,ctm_session_id,provider,dev,ino,size,mtime_ms,offset,partial_line,parser_version,ingest_chunk_size,cursor_guard,status,last_error,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'ok','',datetime('now'))`).run(bakPath, prior.agent_session_id, prior.ctm_session_id, prior.provider, String(sourceStat.dev ?? ''), String(sourceStat.ino ?? ''), Number(sourceStat.size || 0), Number(sourceStat.mtimeMs || 0), Number(prior.offset || 0), String(prior.partial_line || ''), Number(prior.parser_version || 0), Number(prior.ingest_chunk_size || 0), prior.cursor_guard);
  return true;
}

module.exports = { seedBakTranscriptFileCursor };
