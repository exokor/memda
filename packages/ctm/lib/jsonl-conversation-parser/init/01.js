'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');



// Shared JSONL → conversation-message parser.
//
// Extracted VERBATIM from server.js so the same parser can run on the main
// thread AND inside the read-pool worker (workers/read-pool-worker.js) without
// forking behavior. The Conversation tab and the #review= page both render the
// output of this parser via public/js/message-renderer.js, so any divergence
// here would break Conversation/Review render parity — the functions below must
// stay byte-for-byte identical to what server.js used. server.js now re-exports
// these (alias) instead of defining its own copies.
//
// Dependencies are already standalone modules (no server.js coupling):
//   - parseCodexJsonlIntoMessages / parseCodexJsonlFileIntoMessages /
//     createCodexUserDeduper  (lib/session-history)  — Codex rollout format
//   - classifyUserProvenance (packages/shared/conversation-provenance) via claudeUserRowShape
//     (lib/user-row-shape.js) — the ONE shape shared with the live stream lane
//   - sortTimelineMessagesInPlace (lib/timeline-order)
//   - node:fs, node:path



{ const __split_t = require('../../session-history'); S.parseCodexJsonlIntoMessages = __split_t.parseCodexJsonlIntoMessages; S.parseCodexJsonlFileIntoMessages = __split_t.parseCodexJsonlFileIntoMessages; S.createCodexUserDeduper = __split_t.createCodexUserDeduper; S.codexRolloutIdFromPath = __split_t.codexRolloutIdFromPath; }
S.transcriptSource = require('../../transcript-source');
{ const __split_t = require('@memda/shared/conversation-provenance'); S.claudeQueuedPromptEntry = __split_t.claudeQueuedPromptEntry; }
{ const __split_t = require('../../timeline-order'); S.sortTimelineMessagesInPlace = __split_t.sortTimelineMessagesInPlace; }
{ const __split_t = require('../../user-row-shape'); S.claudeUserRowShape = __split_t.claudeUserRowShape; }
{ const __split_t = require('../../memda-jsonl-reasoning-fold'); S.MemdaReasoningFold = __split_t.MemdaReasoningFold; S.turnTerminalNoticeMessage = __split_t.turnTerminalNoticeMessage; }
{ const __split_t = require('../../structured-capture'); S.structuredCaptureEnabled = __split_t.structuredCaptureEnabled; S.compactBoundaryMessage = __split_t.compactBoundaryMessage; S.compactSummaryMessage = __split_t.compactSummaryMessage; S.reasoningMessage = __split_t.reasoningMessage; S.toolCallMessage = __split_t.toolCallMessage; S.toolResultMessage = __split_t.toolResultMessage; }
{ const __split_t = require('../../jsonl-message-metadata'); S._usageMetadata = __split_t._usageMetadata; S._normalizeExplicitSubagentInfo = __split_t._normalizeExplicitSubagentInfo; }



// Byte budgets for the multi-file parse. Kept here (not server.js) so the read
// pool applies the identical thresholds. Values match the originals in server.js.
S.LARGE_SESSION_TAIL_THRESHOLD_BYTES = 50 * 1024 * 1024;
S.LARGE_SESSION_TAIL_READ_BYTES = 10 * 1024 * 1024;
S.LATENCY_SENSITIVE_SYNC_BUDGET_BYTES = 12 * 1024 * 1024;
S.PARSE_MAX_SYNC_SIZE = 10 * 1024 * 1024; // 10MB total budget for non-latency parse
S.PARSE_SMALL_FILE_THRESHOLD = 1024 * 1024;

// Subagent linkage: `subagents/agent-<id>.jsonl` has a sibling
// `agent-<id>.meta.json` carrying {agentType, description, toolUseId} —
// toolUseId equals the spawning Task tool_use's id (the tool_call row's
// callId), so nesting needs no prompt-matching. Cached per file path.
S._subagentFileInfoCache = new Map();

S.__module.exports = {
  _jsonlContentText: functions1._jsonlContentText,
  _isClaudeSubagentJsonlPath: functions1._isClaudeSubagentJsonlPath,
  _parseJsonlIntoMessages: functions1._parseJsonlIntoMessages,
  _parseJsonlTailIntoMessages: functions1._parseJsonlTailIntoMessages,
  parseSessionFiles: functions1.parseSessionFiles,
  claudeFileSessionId: functions1.claudeFileSessionId,
  _usageMetadata: S._usageMetadata,
  // thresholds exported so server.js can keep its own MAX_SYNC_SIZE checks aligned
  LARGE_SESSION_TAIL_THRESHOLD_BYTES: S.LARGE_SESSION_TAIL_THRESHOLD_BYTES,
  LARGE_SESSION_TAIL_READ_BYTES: S.LARGE_SESSION_TAIL_READ_BYTES,
  LATENCY_SENSITIVE_SYNC_BUDGET_BYTES: S.LATENCY_SENSITIVE_SYNC_BUDGET_BYTES,
};