'use strict';

// Resume lineage (session-transcript-storage; design section 6.1 session_resume_lineage).
// A transcript CTM synthesized from its own store starts with a seeded prefix that is already
// in the conversation store. The importer asks seedSkipFor(db, filePath) once per file and drops
// every line that ends inside the prefix -- but only when the file's first seed_bytes bytes still
// hash to the recorded seed_sha256, so an edited or corrupted seed is ingested as ordinary lines.
//
// Reads take any better-sqlite3 handle over the base database. The insert is a DB-owner mutation
// (db.js recordResumeLineage) dispatched the same way upsertAgentSessionIdentity is.

const crypto = require('node:crypto');
const transcriptSource = require('./transcript-source');
const path = require('node:path');

const { dispatchOwnerMutation } = require('./owner-mutation-disposition');

const HASH_CHUNK_BYTES = 1 << 20;
const VERDICT_CACHE_MAX = 500;

// key `${path}|${dev}|${ino}|${seedBytes}|${seedSha256}` -> boolean (the seed hash matches)
const _verdicts = new Map();

function _isMissingTable(error) {
  return /no such table/i.test(String(error && error.message));
}

function _lineageError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function getLineageBySeedPath(db, seedPath) {
  const target = path.resolve(String(seedPath || ''));
  try {
    return db.prepare(`
      SELECT agent_session_id, provider, source_ctm_session_id, source_agent_session_id,
             seed_path, seed_bytes, seed_sha256, coverage_json, created_at_ms
        FROM session_resume_lineage WHERE seed_path = ? LIMIT 1
    `).get(target) || null;
  } catch (error) {
    if (_isMissingTable(error)) return null; // migration v33 not applied: no lineage, no skip
    throw error;
  }
}

// row: { agentSessionId, provider, sourceCtmSessionId, sourceAgentSessionId?, seedPath, seedBytes,
//        seedSha256, coverage, createdAtMs? }. Resolves the db-owner result; rejects with
// code `lineage_table_missing` when the table does not exist yet.
async function recordResumeLineage(db, row = {}) {
  const normalized = {
    agentSessionId: String(row.agentSessionId || ''),
    provider: String(row.provider || ''),
    sourceCtmSessionId: String(row.sourceCtmSessionId || ''),
    sourceAgentSessionId: String(row.sourceAgentSessionId || ''),
    seedPath: path.resolve(String(row.seedPath || '')),
    seedBytes: Number(row.seedBytes),
    seedSha256: String(row.seedSha256 || ''),
    coverageJson: typeof row.coverage === 'string' ? row.coverage : JSON.stringify(row.coverage || {}),
    createdAtMs: Number(row.createdAtMs) || Date.now(),
  };
  if (!normalized.agentSessionId || !normalized.sourceCtmSessionId || !row.seedPath
      || !Number.isInteger(normalized.seedBytes) || normalized.seedBytes < 0 || !normalized.seedSha256) {
    throw _lineageError('lineage_invalid', 'recordResumeLineage: incomplete lineage row');
  }
  return dispatchOwnerMutation(db, 'recordResumeLineage', [normalized], 'resume lineage');
}

function _hashPrefix(filePath, seedBytes) {
  const hash = crypto.createHash('sha256');
  const reader = transcriptSource.openTranscriptReaderSync(filePath);
  const buffer = Buffer.alloc(Math.min(HASH_CHUNK_BYTES, Math.max(1, seedBytes)));
  let position = 0;
  while (position < seedBytes) {
    const want = Math.min(buffer.length, seedBytes - position);
    const got = reader.readSync(buffer, 0, want, position);
    if (got <= 0) return null;
    hash.update(buffer.subarray(0, got));
    position += got;
  }
  return hash.digest('hex');
}

// -> { seedBytes } when a lineage row exists for filePath AND the file's first seed_bytes bytes
// hash to seed_sha256; otherwise null. The hash runs once per file per process (bounded cache).
function seedSkipFor(db, filePath) {
  const target = path.resolve(String(filePath || ''));
  const lineage = getLineageBySeedPath(db, target);
  if (!lineage) return null;
  const seedBytes = Number(lineage.seed_bytes);
  if (!(seedBytes > 0)) return null;
  const stat = transcriptSource.statTranscriptSync(target);
  if (!stat.exists || stat.size < seedBytes) return null;
  const key = `${target}|${stat.dev}|${stat.ino}|${seedBytes}|${lineage.seed_sha256}`;
  let match = _verdicts.get(key);
  if (match === undefined) {
    match = _hashPrefix(target, seedBytes) === lineage.seed_sha256;
    if (_verdicts.size >= VERDICT_CACHE_MAX) _verdicts.delete(_verdicts.keys().next().value);
    _verdicts.set(key, match);
  }
  return match ? { seedBytes } : null;
}

function _resetVerdictCacheForTests() {
  _verdicts.clear();
}

module.exports = { recordResumeLineage, getLineageBySeedPath, seedSkipFor, _resetVerdictCacheForTests };
