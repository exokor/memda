'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');
const DESKTOP_PROJECT_ENTRY = 'claude-desktop';
const DESKTOP_PROJECT_PATH = 'Claude Desktop';
const DESKTOP_AGENT = 'claude-desktop';
const VIRTUAL_MARKER = '#ctm-claude-desktop=';







{ const __split_t = require('../../resume-transcript-writers'); S.writeClaudeTranscript = __split_t.writeClaudeTranscript; }
S.transcriptSource = require('../../transcript-source');
// A converted Desktop conversation is the whole cached text, not a resume seed: allow far more than the 4 MiB seed cap.
S.FORK_TRANSCRIPT_MAX_BYTES = 256 * 1024 * 1024;
S.resumeCwd = require('../../resume-cwd');





// Deliberately left at 10s. With the per-file memo below, a steady-state re-scan of the real
// 1,580-file / 594MB Electron cache is `readdir` + one `stat` per file = ~6ms (measured; it was
// ~389ms warm-page-cache / 8.48s under the profiled main-loop block). At ~6ms per 10s that is a
// ~0.06% duty cycle, so raising the TTL would buy nothing measurable while making newly-created
// Desktop conversations take longer to appear in CTM. Freshness wins; the memo is the fix.

S.MAX_CACHE_FILE_SIZE = 25 * 1024 * 1024;


S._cache = { key: '', ts: 0, sessions: [] };
S._published = { generation: 0, publishedAt: 0, sessions: [], byId: new Map() };

// Per-file memo for the two on-disk scans (Electron HTTP cache + leveldb Local Storage),
// keyed by absolute file path and invalidated on (size, mtimeMs).
//
// Why: the Electron HTTP cache on a real machine is ~1.5k files / ~600MB, and the scan below
// used to re-do `open`+`read`(+full read+decompress+parse for matches) for EVERY file on the
// MAIN THREAD every CACHE_TTL_MS, forever. A CPU profile of a 9s event-loop block attributed
// 8.48s of main-thread self-time to readCacheConversations. The 4KB head probe already cut the
// full reads; what was left was the sheer syscall volume. Chromium's cache entries are rewritten
// (not mutated in place) when their content changes, so (size, mtimeMs) is a sound invalidation
// key: unchanged key => unchanged bytes => the exact same parse result. A steady-state rescan is
// now `readdir` + one `stat` per file and nothing else.
//
// Bounded: `_fileMemo` is pruned to the directories visited by the current pass, and each
// directory's memo is pruned to the files present in that pass's fresh `readdirSync` listing.
// `sessions: []` is the explicit "known non-match" marker (the common case, ~99% of files).
S._fileMemo = new Map();

S.__module.exports = {
  DESKTOP_PROJECT_ENTRY,
  DESKTOP_PROJECT_PATH,
  DESKTOP_AGENT,
  VIRTUAL_MARKER,
  getAppSupportDirs: functions1.getAppSupportDirs,
  listSessions: functions1.listSessions,
  scanSessions: functions1.scanSessions,
  scanSessionsSliced: functions1.scanSessionsSliced,
  getSession: functions1.getSession,
  installPublishedSnapshot: functions1.installPublishedSnapshot,
  loadPublishedSnapshotFile: functions1.loadPublishedSnapshotFile,
  clearPublishedSnapshot: functions1.clearPublishedSnapshot,
  getPublishedGeneration: functions1.getPublishedGeneration,
  getSessionFromVirtualPath: functions1.getSessionFromVirtualPath,
  listSessionFileEntries: functions1.listSessionFileEntries,
  parseSessionFile: functions1.parseSessionFile,
  getMessages: functions1.getMessages,
  toClaudeCodeEntries: functions1.toClaudeCodeEntries,
  materializeForkTranscript: functions1.materializeForkTranscript,
  virtualSessionPath: functions1.virtualSessionPath,
  parseVirtualSessionPath: functions1.parseVirtualSessionPath,
  isVirtualSessionPath: functions1.isVirtualSessionPath,
  sourcePathForStat: functions1.sourcePathForStat,
  _private: {
    parseConversationListsFromReactQueryText: functions1.parseConversationListsFromReactQueryText,
    normalizeConversationObject: functions1.normalizeConversationObject,
    normalizeMessages: functions1.normalizeMessages,
    extractJsonFromCacheBuffer: functions1.extractJsonFromCacheBuffer,
    decodeDomStorageValue: functions1.decodeDomStorageValue,
    decodeUtf16be: functions1.decodeUtf16be,
    findJsonValueEnd: functions1.findJsonValueEnd,
    snappyDecompress: functions1.snappyDecompress,
    readSstableEntries: functions1.readSstableEntries,
  },
};