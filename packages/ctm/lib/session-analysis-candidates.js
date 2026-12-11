'use strict';

const transcriptSource = require('./transcript-source');
const claudeDesktopSessions = require('./claude-desktop-sessions');
const { persistSessionAnalysisInventory } = require('./session-analysis-inventory');
const {
  analysisFingerprint,
  buildOutcomeAwareAnalysisInput,
  loadCodingJournalOutcomesInBatches,
  selectRecentlyIdleSessions,
} = require('./session-analysis-memory');

const DEFAULT_IDLE_AFTER_MS = 2 * 60_000;
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const MAX_CANDIDATES = 25;
const MAX_GIT_BRANCH_CHARS = 256;
const MAX_PROJECT_JSON_BYTES = 2 * 1024;
const MAX_TITLE_JSON_BYTES = 1024;
const MAX_FIRST_MESSAGE_JSON_BYTES = 3 * 1024;
const MAX_GIT_BRANCH_JSON_BYTES = 512;
const MAX_ANALYSIS_INPUT_JSON_BYTES = 12 * 1024;
const ANALYSIS_INPUT_FIELD_BUDGETS = Object.freeze({
  outcome: 256,
  request: 1024,
  changedFiles: 512,
  testEvidence: 512,
  commits: 512,
  blockers: 512,
  nextSteps: 512,
});

function _boundedCandidates(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return MAX_CANDIDATES;
  return Math.min(MAX_CANDIDATES, Math.max(1, Math.trunc(numeric)));
}

function entryStatForAnalysis(entry, statSync = transcriptSource.statTranscriptOrThrowSync) {
  if (claudeDesktopSessions.isVirtualSessionPath(entry?.filePath)) {
    const modifiedAt = String(entry?.modifiedAt || '');
    const mtimeMs = Date.parse(modifiedAt);
    const size = Number(entry?.fileSize);
    if (!Number.isFinite(mtimeMs) || !Number.isFinite(size) || size < 0) return null;
    return { size, mtimeMs, isFile: () => true };
  }
  try {
    return statSync(entry.filePath);
  } catch (error) {
    // Expected: session files can disappear between enumeration and metadata
    // selection; this is a normal missing-file skip, not an analysis failure.
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw error;
  }
}

function _boundedJsonString(value, maxBytes) {
  const string = String(value || '');
  if (Buffer.byteLength(JSON.stringify(string)) <= maxBytes) return string;
  const suffix = '\n[truncated]';
  let low = 0;
  let high = string.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(JSON.stringify(string.slice(0, mid) + suffix)) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return string.slice(0, low) + suffix;
}

function _cacheMap(value) {
  if (value instanceof Map) return value;
  const rows = Array.isArray(value) ? value : [];
  return new Map(rows.map((row) => [
    String(row?.ctm_session_id || row?.session_id || ''),
    String(row?.session_modified_at || ''),
  ]).filter(([sessionId]) => sessionId));
}

function _journalMap(value) {
  if (value instanceof Map) return value;
  const rows = Array.isArray(value) ? value : [];
  return new Map(rows.map((row) => [String(row?.subject || ''), row]).filter(([subject]) => subject));
}

function _sameStat(left, right) {
  return !!left && !!right
    && Number(left.size) === Number(right.size)
    && Number(left.mtimeMs) === Number(right.mtimeMs);
}

function _compactCandidate(parsed, journal, modifiedAt) {
  const compact = {
    sessionId: String(parsed.sessionId || ''),
    project: _boundedJsonString(parsed.project, MAX_PROJECT_JSON_BYTES),
    title: _boundedJsonString(parsed.title, MAX_TITLE_JSON_BYTES),
    firstMessage: _boundedJsonString(parsed.firstMessage, MAX_FIRST_MESSAGE_JSON_BYTES),
    userMsgCount: Math.max(0, Number(parsed.userMsgCount) || 0),
    gitBranch: _boundedJsonString(
      String(parsed.gitBranch || '').slice(0, MAX_GIT_BRANCH_CHARS),
      MAX_GIT_BRANCH_JSON_BYTES,
    ),
    modifiedAt,
  };
  compact.analysisFingerprint = analysisFingerprint(compact, journal);
  compact.analysisInput = buildOutcomeAwareAnalysisInput(compact, journal, {
    fieldBudgets: ANALYSIS_INPUT_FIELD_BUDGETS,
  });
  if (Buffer.byteLength(JSON.stringify(compact.analysisInput)) > MAX_ANALYSIS_INPUT_JSON_BYTES) {
    const error = new Error('session analysis input exceeded its compact schema bound');
    error.code = 'CTM_ANALYSIS_INPUT_TOO_LARGE';
    throw error;
  }
  return compact;
}

/**
 * Build the bounded, recently-idle session-analysis workset. This function is
 * designed to run only inside a read-pool worker: filesystem enumeration,
 * cache/journal reads, and shared transcript parsing all happen before the
 * compact primitives cross back to the main process.
 */
async function buildSessionAnalysisCandidates(options = {}) {
  const sessionUtils = options.sessionUtils || require('../session-utils');
  const assertLive = typeof options.assertLive === 'function' ? options.assertLive : () => {};
  const desktopProviderDisabled = options.desktopProviderDisabled === true;
  const enumerateFiles = options.enumerateFiles
    || (() => sessionUtils.getAllSessionFiles({
      cheapMetadataOnly: true,
      strict: true,
      assertLive,
      includeDesktop: !desktopProviderDisabled,
    }));
  const parseFile = options.parseFile || ((entry) => sessionUtils.parseSessionFile(
    entry.filePath,
    entry.projectPath,
    entry.projectEntry,
  ));
  const statFile = options.statFile || entryStatForAnalysis;
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const idleAfterMs = Math.max(0, Number(options.idleAfterMs) || DEFAULT_IDLE_AFTER_MS);
  const maxAgeMs = Math.max(idleAfterMs, Number(options.maxAgeMs) || DEFAULT_MAX_AGE_MS);
  const maxCandidates = _boundedCandidates(options.maxCandidates);
  const activeSessionIds = options.activeSessionIds instanceof Set
    ? options.activeSessionIds
    : new Set((options.activeSessionIds || []).map(String));
  const skippedByReason = {
    active: 0,
    tooNew: 0,
    tooOld: 0,
    missing: 0,
    cached: 0,
    changedDuringScan: 0,
    empty: 0,
    invalidMetadata: 0,
  };

  assertLive();
  if (options.desktopSnapshotPath && !desktopProviderDisabled) {
    const loaded = await claudeDesktopSessions.loadPublishedSnapshotFile(
      options.desktopSnapshotPath,
      { assertLive },
    );
    if (!loaded) {
      const error = new Error('Claude Desktop inventory snapshot is unavailable or empty');
      error.code = 'CTM_ANALYSIS_INVENTORY_INCOMPLETE';
      throw error;
    }
    assertLive();
  }
  const files = await enumerateFiles();
  assertLive();
  const currentSessionIds = [...new Set((files || [])
    .map((entry) => String(entry?.sessionId || ''))
    .filter(Boolean))];
  const cheapCandidates = [];
  for (const entry of files || []) {
    assertLive();
    const sessionId = String(entry?.sessionId || '');
    if (!sessionId) {
      skippedByReason.invalidMetadata += 1;
      continue;
    }
    if (activeSessionIds.has(sessionId)) {
      skippedByReason.active += 1;
      continue;
    }
    const stat = statFile(entry);
    if (!stat || (typeof stat.isFile === 'function' && !stat.isFile())) {
      skippedByReason.missing += 1;
      continue;
    }
    const statMtimeMs = Number(stat.mtimeMs);
    if (!Number.isFinite(statMtimeMs)) {
      skippedByReason.invalidMetadata += 1;
      continue;
    }
    const modifiedAt = new Date(statMtimeMs).toISOString();
    const modifiedMs = Date.parse(modifiedAt);
    if (!Number.isFinite(modifiedMs)) {
      skippedByReason.invalidMetadata += 1;
      continue;
    }
    const age = now - modifiedMs;
    if (age < idleAfterMs) {
      skippedByReason.tooNew += 1;
      continue;
    }
    if (age > maxAgeMs) {
      skippedByReason.tooOld += 1;
      continue;
    }
    cheapCandidates.push({ entry, sessionId, modifiedAt, stat });
  }

  assertLive();
  const loadAnalysisCache = options.loadAnalysisCache || (() => {
    const db = options.analysisDb;
    if (!db) return [];
    return db.prepare('SELECT ctm_session_id, session_modified_at FROM session_analyses').all();
  });
  // Exactly one cache snapshot query per tick, independent of corpus size.
  const analyzedFingerprints = _cacheMap(await loadAnalysisCache());
  assertLive();
  const legacyParsedSessions = [];
  let legacyParseErrors = 0;
  if (options.shadow === true) {
    for (const entry of files || []) {
      assertLive();
      try {
        const parsed = await parseFile(entry);
        assertLive();
        if (!parsed || parsed.isEmpty || !parsed.sessionId) continue;
        legacyParsedSessions.push(parsed);
      } catch (error) {
        if (error?.name === 'AbortError'
            || error?.code === 'ABORT_ERR'
            || error?.code === 'CTM_READ_POOL_REQUEST_CANCELLED'
            || error?.code === 'CTM_READ_POOL_REQUEST_EXPIRED'
            || error?.code === 'CTM_READ_POOL_DEADLINE_EXCEEDED') {
          throw error;
        }
        // Legacy scheduled analysis skipped parse failures. Keep that selection
        // behavior for rollout comparison, but make the count observable.
        legacyParseErrors += 1;
      }
    }
  }
  const loadJournalOutcomes = options.loadJournalOutcomes || ((sessionIds) => (
    loadCodingJournalOutcomesInBatches(sessionIds, options.journalDb
      ? { db: options.journalDb }
      : { dbPath: options.brainDbPath })
  ));
  const journalSessionIds = [...new Set([
    ...cheapCandidates.map((candidate) => candidate.sessionId),
    ...legacyParsedSessions.map((session) => String(session.sessionId || '')).filter(Boolean),
  ])];
  const journalOutcomes = _journalMap(await loadJournalOutcomes(journalSessionIds));

  const selected = [];
  for (const candidate of cheapCandidates) {
    assertLive();
    const journal = journalOutcomes.get(candidate.sessionId) || null;
    const fingerprint = analysisFingerprint({ modifiedAt: candidate.modifiedAt }, journal);
    if (analyzedFingerprints.get(candidate.sessionId) === fingerprint) {
      skippedByReason.cached += 1;
      continue;
    }
    selected.push({ ...candidate, journal });
  }
  selected.sort((left, right) => (
    Number(right.stat.mtimeMs) - Number(left.stat.mtimeMs)
    || left.sessionId.localeCompare(right.sessionId)
  ));

  const candidates = [];
  for (const selectedEntry of selected.slice(0, maxCandidates)) {
    assertLive();
    const freshStat = statFile(selectedEntry.entry);
    if (!_sameStat(selectedEntry.stat, freshStat)) {
      skippedByReason.changedDuringScan += 1;
      continue;
    }
    assertLive();
    const parsed = await parseFile({
      ...selectedEntry.entry,
      modifiedAt: selectedEntry.modifiedAt,
      fileSize: Number(selectedEntry.stat.size) || 0,
    });
    assertLive();
    if (!parsed || parsed.isEmpty || !parsed.sessionId) {
      skippedByReason.empty += 1;
      continue;
    }
    // The shared parser stats physical files itself. Reject a file that changed
    // in the narrow re-stat→parse race rather than analyzing mismatched bytes.
    if (String(parsed.modifiedAt || '') !== selectedEntry.modifiedAt) {
      skippedByReason.changedDuringScan += 1;
      continue;
    }
    candidates.push(_compactCandidate(parsed, selectedEntry.journal, selectedEntry.modifiedAt));
  }

  const result = {
    generation: Math.max(0, Number(options.generation) || 0),
    scannedFiles: Array.isArray(files) ? files.length : 0,
    cachedCount: skippedByReason.cached,
    skippedByReason,
    candidates,
  };
  if (options.includeInventory === false) {
    result.sessionCount = currentSessionIds.length;
  } else if (options.inventoryArtifactDir) {
    assertLive();
    result.sessionInventoryArtifact = await persistSessionAnalysisInventory({
      artifactDir: options.inventoryArtifactDir,
      currentSessionIds,
      generation: result.generation,
      now,
    });
    assertLive();
  } else {
    // Unit/in-process callers retain the compatibility shape. Production read-
    // pool dispatch always supplies inventoryArtifactDir and returns only the
    // opaque descriptor, so a full corpus never crosses the primary loop.
    result.currentSessionIds = currentSessionIds;
  }
  if (options.shadow === true) {
    const legacyChangedSessions = [];
    for (const parsed of legacyParsedSessions) {
      assertLive();
      const journal = journalOutcomes.get(String(parsed.sessionId || '')) || null;
      parsed.analysisFingerprint = analysisFingerprint(parsed, journal);
      if (analyzedFingerprints.get(parsed.sessionId) === parsed.analysisFingerprint) continue;
      legacyChangedSessions.push(parsed);
    }
    const reference = selectRecentlyIdleSessions(legacyChangedSessions, {
      now,
      idleAfterMs,
      maxAgeMs,
      limit: maxCandidates,
      analyzedFingerprints,
      activeSessionIds,
    }).map((session) => session.sessionId);
    const primary = candidates.map((candidate) => candidate.sessionId);
    const primarySet = new Set(primary);
    const referenceSet = new Set(reference);
    const missingFromPrimary = reference.filter((sessionId) => !primarySet.has(sessionId));
    const unexpectedInPrimary = primary.filter((sessionId) => !referenceSet.has(sessionId));
    result.shadowComparison = {
      status: missingFromPrimary.length === 0 && unexpectedInPrimary.length === 0
        ? 'agreement'
        : 'mismatch',
      primaryCount: primary.length,
      referenceCount: reference.length,
      referenceParseErrors: legacyParseErrors,
      missingFromPrimary,
      unexpectedInPrimary,
    };
  }
  return result;
}

module.exports = {
  MAX_CANDIDATES,
  buildSessionAnalysisCandidates,
  entryStatForAnalysis,
};
