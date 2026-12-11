'use strict';

// Per-scan Codex session-file resolver ("integrity scan resolves Codex session files with
// one batch resolver").
//
// detectMismatches (check 6: orphan files) used to call findCodexSessionFiles() once per Codex
// row -- pass 1 over ctm_sessions, pass 2 over agent_sessions. Every one of those calls opened
// ~/.codex/state_5.sqlite and, once the prebuilt rollout index aged past its 120 s TTL (shorter
// than the scan itself), fell through to a full synchronous readdirSync walk of the Codex sessions
// tree. Each call per scan took tens of milliseconds, so the scan blew past
// the scan's 180 s budget, so the result was discarded.
//
// This resolver pays each of those two costs ONCE per scan and then answers every lookup from
// in-memory maps. `filesFor(threadId)` returns exactly what
// `findCodexSessionFiles(threadId, null, homeDir)` returns (default options, no indexOnly): the
// state-DB rollout path first when it verifies, then the filename matches, then -- only when
// nothing matched -- the session_meta fallback, all through the same dedupe/sort tail.
//
// The object is per-scan (no module-level cache, no TTL): it lives for one detectMismatches run
// and is then dropped, so a rollout written mid-scan is not hidden from the next scan.

const fs = require('fs');
const path = require('path');
const transcriptSource = require('./transcript-source');
const {
  UUID_RE, codexRolloutIdFromPath, codexRolloutFileMatchesThread, isCodexRolloutCandidateName,
  dedupeLogicalRollouts, sortCodexRolloutFiles, codexSessionSearchRoots, openCodexStateDb,
  _transcriptExists, readCodexRolloutMetadata,
} = require('./session-history');
const { homeDir: homeDirectory } = require('@memda/shared/platform/fs-path.js');

// One state-DB read: id (exact, as getCodexStateThreadById's `WHERE id = ?` matches it) -> rollout_path.
// A missing or unreadable DB yields an empty map, which is what getCodexStateThreadById's
// null-return already means for every id.
function _readStateRolloutPaths(homeDir, stats) {
  stats.stateDbOpens += 1;
  let db = null;
  try {
    db = openCodexStateDb(homeDir);
    if (!db) return new Map();
    const byId = new Map();
    for (const row of db.prepare('SELECT id, rollout_path FROM threads').all()) {
      const id = String((row && row.id) || '');
      if (!id) continue;
      byId.set(id, String((row && row.rollout_path) || ''));
    }
    return byId;
  } catch {
    /* expected: an unreadable/corrupt state DB degrades to "unknown thread", matching
       getCodexStateThreadById -- the file walk below still answers filename lookups. */
    return new Map();
  } finally {
    try { if (db) db.close(); } catch { /* expected: the handle may already be invalid after a partial-open failure */ }
  }
}

// One synchronous tree walk, exactly as findCodexSessionFiles walks it (logical transcript path,
// directories pushed, files only). Two indexes come out of it:
//   filenamePaths   -- filename id -> [logical paths] (codexRolloutIdFromPath)
//   candidatePaths  -- every file whose basename is a candidate rollout name (the session_meta
//                      fallback universe; legacy considers exactly these)
function _walkRolloutTree(homeDir, stats) {
  stats.treeWalks += 1;
  const filenamePaths = new Map();
  const candidatePaths = [];
  const stack = codexSessionSearchRoots(null, homeDir);
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      /* expected: an unreadable/vanished directory is skipped, matching findCodexSessionFiles */
      continue;
    }
    for (const entry of entries) {
      const fullPath = transcriptSource.logicalTranscriptPath(path.join(dir, entry.name));
      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const id = codexRolloutIdFromPath(fullPath);
      if (id) {
        if (!filenamePaths.has(id)) filenamePaths.set(id, []);
        filenamePaths.get(id).push(fullPath);
      }
      if (isCodexRolloutCandidateName(entry.name)) candidatePaths.push(fullPath);
    }
  }
  return { filenamePaths, candidatePaths };
}

// The session_meta fallback index, built lazily ONCE on the first lookup that needs it (through
// the same memoized reader codexRolloutFileMatchesThread uses): session_meta id -> [paths].
function _buildMetaPaths(candidatePaths, stats) {
  stats.metaMapBuilds += 1;
  const byId = new Map();
  for (const fullPath of candidatePaths) {
    const id = String(readCodexRolloutMetadata(fullPath)?.id || '').trim().toLowerCase();
    if (!id) continue;
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push(fullPath);
  }
  return byId;
}

function buildCodexSessionFileResolver(homeDir = homeDirectory()) {
  const stats = { stateDbOpens: 0, treeWalks: 0, metaMapBuilds: 0, lookups: 0 };
  const statePaths = _readStateRolloutPaths(homeDir, stats);
  const { filenamePaths, candidatePaths } = _walkRolloutTree(homeDir, stats);
  let metaPaths = null;

  const filesFor = (threadId) => {
    stats.lookups += 1;
    const wanted = String(threadId || '').trim().toLowerCase();
    if (!UUID_RE.test(wanted)) return [];
    // findCodexStateRolloutPath(): the state row's rollout_path, but only while it exists on disk.
    const statePath = statePaths.get(wanted) || '';
    const indexedPath = statePath && _transcriptExists(statePath) ? statePath : '';
    const indexedPathMatchesWanted = !!indexedPath && codexRolloutFileMatchesThread(indexedPath, wanted);
    const matches = [];
    if (indexedPathMatchesWanted) matches.push(indexedPath);
    for (const fullPath of filenamePaths.get(wanted) || []) {
      if (codexRolloutFileMatchesThread(fullPath, wanted)) matches.push(fullPath);
    }
    // Legacy runs the metadata scan only when nothing matched by filename, so a row whose
    // session_meta id is this thread but whose filename id is another thread is not added here.
    if (matches.length === 0) {
      if (!metaPaths) metaPaths = _buildMetaPaths(candidatePaths, stats);
      for (const fullPath of metaPaths.get(wanted) || []) {
        if (codexRolloutIdFromPath(fullPath) === wanted) continue; // already covered by filenamePaths
        if (codexRolloutFileMatchesThread(fullPath, wanted)) matches.push(fullPath);
      }
    }
    const sorted = sortCodexRolloutFiles(dedupeLogicalRollouts(matches));
    return indexedPathMatchesWanted
      ? [indexedPath, ...sorted.filter((filePath) => filePath !== indexedPath)]
      : sorted;
  };

  return { filesFor, stats };
}

module.exports = { buildCodexSessionFileResolver };
