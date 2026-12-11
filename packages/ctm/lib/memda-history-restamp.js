'use strict';

// A Memda session log that the archiver put back (restoreUnit) is the same bytes
// on a NEW inode. Everything the Memda history import recorded about the source carries that identity: the
// fingerprint hashes ino and birth time (lib/memda-history-source-fingerprint.js; device id excluded) and the incremental
// reader's checkpoint stores `fileIdentity` ("ino:birthtime"). Left alone, the next pass sees a different source and
// restarts the import from byte 0. This restamps those rows in place - only when the file is still the size the
// import verified, so a log that really changed keeps taking the normal re-import path.
//
// Wired into restoreUnit through transcript-manifest-store.restampIdentity for entries with provider 'memda'.

const fs = require('node:fs');
const { fingerprintMemdaHistorySourceV2Sync } = require('./memda-history-source-fingerprint');

function _hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function _realpathOrSelf(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch (error) {
    if (error && error.code === 'ENOENT') return filePath; // expected: a path that is not there cannot be resolved; the row lookup below simply finds nothing
    throw error;
  }
}

function _restampCheckpoint(json, fileIdentity) {
  let checkpoint;
  try {
    checkpoint = JSON.parse(json || '{}');
  } catch {
    return json; // expected: an unparseable checkpoint is left for the importer's own reset path
  }
  if (!checkpoint || typeof checkpoint !== 'object' || !checkpoint.fileIdentity) return json;
  return JSON.stringify({ ...checkpoint, fileIdentity });
}

/**
 * Restamp every Memda import row whose source is `filePath` to the file's current identity.
 * Returns { sessions, cursors, generations }: the number of cutover rows, ingest cursors and generations updated.
 */
function restampMemdaHistorySourceSync(db, filePath) {
  const out = { sessions: 0, cursors: 0, generations: 0 };
  if (!db || !filePath || !_hasTable(db, 'conversation_session_cutover_v2')) return out;
  const real = _realpathOrSelf(String(filePath));
  const rows = db.prepare(`SELECT session_id, source_id, state, import_source_fingerprint, import_source_size,
      verified_source_fingerprint, verified_source_size, import_checkpoint_json
    FROM conversation_session_cutover_v2 WHERE source_path IN (?, ?)`).all(String(filePath), real);
  if (!rows.length) return out;
  const observed = fingerprintMemdaHistorySourceV2Sync(real);
  const setSession = db.prepare(`UPDATE conversation_session_cutover_v2
    SET import_source_fingerprint = ?, verified_source_fingerprint = ?, import_checkpoint_json = ? WHERE session_id = ?`);
  const hasCursor = _hasTable(db, 'conversation_ingest_cursor_v2');
  const hasGeneration = _hasTable(db, 'conversation_session_generation_v2');
  const setCursor = hasCursor
    ? db.prepare("UPDATE conversation_ingest_cursor_v2 SET source_fingerprint = ? WHERE source_id = ? AND provider = 'memda' AND source_size = ?")
    : null;
  const setGeneration = hasGeneration
    ? db.prepare('UPDATE conversation_session_generation_v2 SET source_fingerprint = ? WHERE session_id = ? AND source_id = ?')
    : null;
  db.transaction(() => {
    for (const row of rows) {
      // Only a log that is still the size the import recorded is "the same bytes restored".
      const verifiedSame = Number(row.verified_source_size) === observed.size && row.verified_source_fingerprint;
      const importSame = Number(row.import_source_size) === observed.size && row.import_source_fingerprint;
      if (!verifiedSame && !importSame) continue;
      setSession.run(
        importSame ? observed.fingerprint : row.import_source_fingerprint,
        verifiedSame ? observed.fingerprint : row.verified_source_fingerprint,
        _restampCheckpoint(row.import_checkpoint_json, observed.fileIdentity),
        row.session_id,
      );
      out.sessions += 1;
      if (setCursor) out.cursors += setCursor.run(observed.fingerprint, row.source_id, observed.size).changes;
      if (setGeneration) out.generations += setGeneration.run(observed.fingerprint, row.session_id, row.source_id).changes;
    }
  })();
  return out;
}

module.exports = { restampMemdaHistorySourceSync };
