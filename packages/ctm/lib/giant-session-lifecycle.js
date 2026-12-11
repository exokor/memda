'use strict';

const IMPORT_SKIPPED_TRANSCRIPT_STATUS = 'import_skipped';

function _num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function shouldArchiveGiantTranscript({
  stat,
  now = Date.now(),
  archiveBytes,
  idleMs,
  active = false,
  cursorAtEof = false,
  rowCoverageComplete = false,
}) {
  const size = _num(stat?.size);
  const mtimeMs = _num(stat?.mtimeMs);
  const threshold = Math.max(0, _num(archiveBytes));
  const idle = Math.max(0, _num(idleMs));
  return threshold > 0
    && idle > 0
    && !active
    && size >= threshold
    && now - mtimeMs >= idle
    && cursorAtEof
    && rowCoverageComplete;
}

function archivedTranscriptAdvanced(row, stat) {
  if (!row || !stat) return false;
  const rowSize = _num(row.size);
  const rowMtime = _num(row.mtime_ms);
  const fileSize = _num(stat.size);
  const fileMtime = _num(stat.mtimeMs);
  return fileSize > rowSize || fileMtime > rowMtime;
}

function shouldSkipArchivedTranscript(row, stat) {
  return !!row
    && String(row.status || '') === IMPORT_SKIPPED_TRANSCRIPT_STATUS
    && !archivedTranscriptAdvanced(row, stat);
}

function archivedTranscriptDecision(options = {}) {
  const { row, stat } = options;
  if (row && String(row.status || '') === IMPORT_SKIPPED_TRANSCRIPT_STATUS) {
    return shouldSkipArchivedTranscript(row, stat)
      ? { action: 'skip', status: IMPORT_SKIPPED_TRANSCRIPT_STATUS }
      : { action: 'revive', status: 'ok' };
  }
  if (shouldArchiveGiantTranscript(options)) {
    return { action: 'archive', status: IMPORT_SKIPPED_TRANSCRIPT_STATUS };
  }
  return { action: 'allow', status: 'ok' };
}

// Should the PROACTIVE background scan (debt drain / poll sweep) defer ingesting a source
// entirely this tick, rather than trickling it in a few bytes at a time? A cold (not currently
// active/open) source with a huge un-ingested backlog is exactly the shape that turns a single
// background ingest slice into a multi-second write-lock hold on the serial db-owner worker
// (giant Codex rollouts, 100s of MB behind). Deferring it here is cheap and safe: the source
// still ingests fully, at full priority, the moment the user opens the session (that path never
// calls this — see importConversationSources' 'high' priority lane).
function shouldDeferBackgroundIngest({ remainingBytes, active = false, thresholdBytes } = {}) {
  const remaining = Math.max(0, _num(remainingBytes));
  const threshold = Math.max(0, _num(thresholdBytes));
  return threshold > 0 && !active && remaining >= threshold;
}

// Hard ceiling: independent of "is this session active/idle" — a backlog this large can never
// catch up incrementally on the background sweep no matter how it's being used (each attempt at
// this scale is a multi-second write-lock hold on the serial db-owner worker, active session or
// not), so it always defers from the PROACTIVE sweep. It still ingests fully, at full priority,
// via the separate targeted/high-priority path the moment the user opens the session.
function shouldHardDeferBackgroundIngest({ remainingBytes, thresholdBytes } = {}) {
  const remaining = Math.max(0, _num(remainingBytes));
  const threshold = Math.max(0, _num(thresholdBytes));
  return threshold > 0 && remaining >= threshold;
}

module.exports = {
  IMPORT_SKIPPED_TRANSCRIPT_STATUS,
  archivedTranscriptAdvanced,
  archivedTranscriptDecision,
  shouldArchiveGiantTranscript,
  shouldSkipArchivedTranscript,
  shouldDeferBackgroundIngest,
  shouldHardDeferBackgroundIngest,
};
