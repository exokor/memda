const S = require('../state');
const pushMemda = require('../parts/01-push-memda');
const boundedDiscovery = require('../parts/02-bounded-discovery');
const fs = require('fs');

// --- Shared session file utilities ---



// Delegates to lib/perf-tracker.js's own (already-established) worker_threads probe
// instead of importing node:worker_threads fresh here -- avoids adding a new, unregistered
// "process-role surface" (tools/dependency-lint.js scanProcessRoleDependencies) for a single
// boolean read; perf-tracker.js is already a dependency of every module in this call graph.
S.isMainThread = !require('../../lib/perf-tracker').isWorkerThread;
S.memdaTranscript = require('../../lib/memda-transcript');
S.sessionIds = require('@memda/shared/session-id.js'); // the ONE session-prefix decision (reads BOTH brands)
S.claudeDesktopSessions = require('../../lib/claude-desktop-sessions');
{ const __split_t = require('../../lib/session-discovery-projects'); S.discoveryCursorKey = __split_t.discoveryCursorKey; S.applyPreparedProjectEntries = __split_t.applyPreparedProjectEntries; }
{ const __split_t = require('../../lib/session-history'); S.codexRolloutIdFromPath = __split_t.codexRolloutIdFromPath; S.readCodexRolloutMetadata = __split_t.readCodexRolloutMetadata; }
{ const __split_t = require('../../lib/codex-rollout-metadata-resolve'); S.resolveCodexRolloutMetadataForPending = __split_t.resolveCodexRolloutMetadataForPending; }
// The ONE decoder -- see lib/decode-project-entry.js's
// header for the memo contract (process-lifetime for a verified decode, 10-minute TTL for a
// fallback guess). session-utils.js no longer keeps its own memo.
{ const __split_t = require('../../lib/decode-project-entry'); S.decodeProjectEntry = __split_t.decodeProjectEntry; S.resetDecodeProjectEntryMemo = __split_t.resetDecodeProjectEntryMemo; }
// Last-wins extractor; multi-provider, so non-Claude ids pass through verbatim.
{ const __split_t = require('../../lib/claude-model-truth'); S.normalizeClaudeModelId = __split_t.normalizeClaudeModelId; S.classifyClaudeSelection = __split_t.classifyClaudeSelection; }

// Async version — uses fs.promises to avoid blocking the event loop
// (critical when ~/.claude/projects is on network/cloud FS)
S.fsp = fs.promises;

S.__module.exports = { decodeProjectEntry: S.decodeProjectEntry, resetDecodeProjectEntryMemo: S.resetDecodeProjectEntryMemo, parseSessionFile: pushMemda.parseSessionFile, getAllSessionFiles: pushMemda.getAllSessionFiles, getAllSessionFilesAsync: boundedDiscovery.getAllSessionFilesAsync, localCodexRolloutMetadataBatch: boundedDiscovery.localCodexRolloutMetadataBatch, discoveryCursorKey: S.discoveryCursorKey, shouldSkipLegacyMemdaSessionFile: pushMemda.shouldSkipLegacyMemdaSessionFile };