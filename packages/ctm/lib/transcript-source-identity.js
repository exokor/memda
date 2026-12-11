'use strict';

// Identity + oversized-line policy for transcript JSONL ingest, kept out of the
// size-frozen lib/transcript-store.js.
//
// A Claude session can own two files: `<id>.jsonl` (live) and `<id>.jsonl.bak`
// (pre-compaction archive). They are different inodes, so they must NOT share
// one v2 ingest cursor: the fingerprint differs, every alternation reset the
// cursor to 0 and left the other file permanently behind. The .bak gets its own
// cursor source id; item identity (stable keys) is unchanged, so a re-ingest
// from byte 0 lands on the same rows.

const crypto = require('node:crypto');
const { scanToNextLineBoundary } = require('./conversation-import/bounded-line-reader');

const BAK_SUFFIX = ':bak';
const OVERSIZED_LINE_CHASE_CAP_BYTES = 64 * 1024 * 1024;
const OVERSIZED_LINE_ERROR_CODE = 'CTM_TRANSCRIPT_OVERSIZED_LINE';
const OVERSIZED_LINE_DIAGNOSTIC = 'transcript_oversized_line';

function isBakTranscriptPath(filePath) {
  return String(filePath || '').endsWith('.jsonl.bak');
}

// v2 ingest cursor / fingerprint source id for a transcript file.
function transcriptCursorSourceId(provider, agentSessionId, filePath) {
  return `${provider}:${agentSessionId}${isBakTranscriptPath(filePath) ? BAK_SUFFIX : ''}`;
}

// The per-session generation must not churn when ingest alternates between the
// two files of one session, so compare generation ownership on the base id.
function baseSourceId(sourceId) {
  const id = String(sourceId || '');
  return id.endsWith(BAK_SUFFIX) ? id.slice(0, -BAK_SUFFIX.length) : id;
}

const sameSourceGeneration = (a, b) => baseSourceId(a) === baseSourceId(b);

// Every cursor id a session's file set can own (delete saga, reingest).
function cursorSourceIdsFor(provider, agentSessionId) {
  const base = `${provider}:${agentSessionId}`;
  return [base, `${base}${BAK_SUFFIX}`];
}

// The v2 cursor's fingerprint recipe: which file (ino) a source id was last read from. One
// definition for the importer (lib/transcript-store.js) and the restore restamp.
// st_dev is deliberately not hashed — a reboot changes it and would turn
// every verified source into a "changed" one (same rule as lib/memda-history-source-fingerprint.js).
function v2SourceFingerprint(provider, sourceId, stat) {
  return crypto.createHash('sha256')
    .update('conversation-transcript-source-v2\0')
    .update(String(provider || ''))
    .update('\0')
    .update(String(sourceId || ''))
    .update('\0')
    .update(String(stat.ino ?? ''))
    .digest('hex');
}

// Called when a read window returned no complete line although more bytes
// exist. (Legacy skip primitive; resolveOversizedLine below is the ingest entry point.) Returns { skipped, nextOffset, bytesRead, lineBytes }; nextOffset === startOffset unless skipped.
//  - windowSaturated false: the file just ends mid-line (partial write) -> wait.
//  - newline found within the chase cap: skip the line, record a diagnostic.
//  - no newline within the cap although the file continues: throw a permanent
//    error (a >64 MiB single line will never ingest; retrying cannot help).
function skipOversizedLine({
  filePath, startOffset, scanStart, readCeiling, windowSaturated, recordDiagnostic,
  metrics, deadline, shouldCancel,
}) {
  const none = { skipped: false, nextOffset: startOffset, bytesRead: 0, fsReadCalls: 0, lineBytes: 0 };
  if (!windowSaturated) return none;
  const chaseEnd = Math.min(readCeiling, startOffset + OVERSIZED_LINE_CHASE_CAP_BYTES);
  const boundary = scanToNextLineBoundary(filePath, {
    startOffset: scanStart, endOffset: chaseEnd, deadline, shouldCancel,
  });
  if (!boundary.found) {
    if (chaseEnd < readCeiling) {
      const error = new Error(
        `transcript line at offset ${startOffset} exceeds ${OVERSIZED_LINE_CHASE_CAP_BYTES} bytes with no newline; cannot skip`,
      );
      error.code = OVERSIZED_LINE_ERROR_CODE;
      throw error;
    }
    return { ...none, bytesRead: boundary.bytesRead, fsReadCalls: boundary.fsReadCalls };
  }
  const lineBytes = boundary.nextOffset - startOffset;
  if (typeof recordDiagnostic === 'function') {
    recordDiagnostic(`${OVERSIZED_LINE_DIAGNOSTIC} offset=${startOffset} bytes=${lineBytes}`, startOffset);
  }
  if (metrics) {
    metrics.sourceBytesRead += boundary.bytesRead;
    metrics.fsReadCalls += boundary.fsReadCalls;
    metrics.oversizedNonRetainedRecordsSkipped = Number(metrics.oversizedNonRetainedRecordsSkipped || 0) + 1;
  }
  return {
    skipped: true,
    nextOffset: boundary.nextOffset,
    bytesRead: boundary.bytesRead,
    fsReadCalls: boundary.fsReadCalls,
    lineBytes,
  };
}

// A read window held no complete line although more bytes exist. Rule: a line
// that fits within the chase cap is EXTENDED and parsed whole -- the inline caps bound what is
// stored, and skipping would lose a human prompt whose only bulk is a pasted image. The line is
// skipped (with a transcript_oversized_line diagnostic) only for a proven non-retained record
// (`skipOnly`, a Codex command-execution blob); a line with no newline inside the cap throws the
// permanent error. `parseTail({fromOffset, maxBytes})` parses one bounded window. Returns
// { parsed, nextOffset, bytesRead, skipped }; `parsed` is null unless the line was re-read.
function resolveOversizedLine({
  parseTail, skipOnly = false, chaseCapBytes = OVERSIZED_LINE_CHASE_CAP_BYTES, ...skipArgs
}) {
  const { startOffset, scanStart, readCeiling, windowSaturated, metrics } = skipArgs;
  const none = { parsed: null, skipped: false, nextOffset: startOffset, bytesRead: 0 };
  if (!windowSaturated) return none;
  if (skipOnly) return { parsed: null, ...skipOversizedLine(skipArgs) };
  const chaseEnd = Math.min(readCeiling, startOffset + chaseCapBytes);
  const boundary = scanToNextLineBoundary(skipArgs.filePath, {
    startOffset: scanStart, endOffset: chaseEnd, deadline: skipArgs.deadline, shouldCancel: skipArgs.shouldCancel,
  });
  if (!boundary.found) {
    if (chaseEnd < readCeiling) {
      const error = new Error(
        `transcript line at offset ${startOffset} exceeds ${chaseCapBytes} bytes with no newline; cannot ingest`,
      );
      error.code = OVERSIZED_LINE_ERROR_CODE;
      throw error;
    }
    return { ...none, bytesRead: boundary.bytesRead };
  }
  if (metrics) {
    metrics.sourceBytesRead += boundary.bytesRead;
    metrics.fsReadCalls += boundary.fsReadCalls;
  }
  const parsed = parseTail({ fromOffset: startOffset, maxBytes: boundary.nextOffset - startOffset });
  return { parsed, skipped: false, nextOffset: boundary.nextOffset, bytesRead: boundary.bytesRead };
}

const RESTORED_GRACE_MS = 24 * 60 * 60 * 1000;

// A transcript the archiver restored in the last 24 h is a plain copy of bytes the cursors already
// cover, not a compaction rotation: it has no `.bak` sibling to seed from.
function _restoredRecently(db, filePath, now) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'source_archive_manifest'").get()) return false;
  const row = db.prepare('SELECT state, state_changed_at_ms FROM source_archive_manifest WHERE source_path = ?').get(filePath);
  return Boolean(row) && row.state === 'hot' && now - Number(row.state_changed_at_ms) < RESTORED_GRACE_MS;
}

// Compaction rotation renames `<id>.jsonl` to `<id>.jsonl.bak`: same (dev, ino), so the .bak is
// the file the base cursor already consumed. Seed the `:bak` cursor from the base cursor when the
// fingerprint identity matches, so rotation neither re-ingests from byte 0, nor moves every
// placement, nor bumps the session generation. Runs for BOTH files: ingesting the .bak finds the
// base cursor still on its inode (`stat` is the .bak's); ingesting the new main (which would reset
// the base cursor to its own inode) first persists the .bak cursor, taking the rotated file's
// identity from the transcript_files row this path held BEFORE the rotation (no sibling stat).
// `fingerprintFor(sourceId, {dev, ino})` is the store's fingerprint recipe; `getCursor` /
// `commit` are the store's cursor read and batch commit, injected (this module stays a leaf).
// Returns true when a cursor was seeded.
function seedBakCursorFromBase(db, {
  provider, sourceId, filePath, stat, fingerprintFor, getCursor, commit, now = Date.now(),
}) {
  if (_restoredRecently(db, filePath, now)) return false;
  const baseId = baseSourceId(sourceId);
  const bakId = `${baseId}${BAK_SUFFIX}`;
  let rotated = stat;
  if (!isBakTranscriptPath(filePath)) {
    const prior = db.prepare('SELECT dev, ino, size FROM transcript_files WHERE jsonl_path = ?').get(filePath);
    if (!prior || (String(prior.dev) === String(stat.dev) && String(prior.ino) === String(stat.ino))) return false;
    rotated = { dev: prior.dev, ino: prior.ino, size: prior.size };
  }
  // A `:bak` cursor already on THIS rotation's identity has nothing to seed. One left by an
  // OLDER rotation (a different dev/ino: CTM restored the .bak and compaction rotated again) is stale
  // and is overwritten from the base cursor that consumed the newly rotated file.
  const existingBak = getCursor(db, { sourceId: bakId, provider });
  if (existingBak && existingBak.sourceFingerprint === fingerprintFor(bakId, rotated)) return false;
  const base = getCursor(db, { sourceId: baseId, provider });
  if (!base || base.sourceFingerprint !== fingerprintFor(baseId, rotated)) return false;
  if (base.byteOffset > Number(rotated.size || 0)) return false;
  commit(db, {
    items: [],
    cursor: {
      sourceId: bakId, provider, sourceFingerprint: fingerprintFor(bakId, rotated),
      byteOffset: base.byteOffset, sourceSize: Number(rotated.size || 0), parserVersion: base.parserVersion,
    },
  });
  return true;
}

module.exports = {
  RESTORED_GRACE_MS,
  resolveOversizedLine,
  seedBakCursorFromBase,
  v2SourceFingerprint,
  BAK_SUFFIX,
  OVERSIZED_LINE_CHASE_CAP_BYTES,
  OVERSIZED_LINE_DIAGNOSTIC,
  OVERSIZED_LINE_ERROR_CODE,
  baseSourceId,
  cursorSourceIdsFor,
  isBakTranscriptPath,
  sameSourceGeneration,
  skipOversizedLine,
  transcriptCursorSourceId,
};
