'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');



{ const __split_t = require('../../owner-mutation-disposition'); S.dispatchOwnerMutation = __split_t.dispatchOwnerMutation; }


S.transcriptSource = require('../../transcript-source');

{ const __split_t = require('../../session-history'); S.findCodexSessionFilesByFilename = __split_t.findCodexSessionFilesByFilename; S.findCodexThreadForSession = __split_t.findCodexThreadForSession; S.getCodexStateThreadById = __split_t.getCodexStateThreadById; S.getCodexThreadById = __split_t.getCodexThreadById; }
{ const __split_t = require('../../agent-capabilities'); S.detectAgentType = __split_t.detectAgentType; S.getTitleSpec = __split_t.getTitleSpec; }
S.codexPaths = require('../../codex-paths');
S._perfTracker = require('../../perf-tracker');
{ const __split_t = require('../../session-title-mirror'); S.applyProviderTitle = __split_t.applyProviderTitle; }
// The tier-3 "live label" guard is the rank predicate — `canWrite(row, 'default')` is true
// iff the stored row ranks at or below default (10), i.e. it carries no user/program/provider/ai title.
// It is a pre-filter ONLY: the durable decision is setSessionTitleNew's own rank gate.
{ const __split_t = require('../../session-title/policy'); S.canWriteTitle = __split_t.canWrite; }
S.rowCursorRegistry = require('../../row-cursor-registry');
{ const __split_t = require('../../model-sync-diagnostics'); S.createModelSyncDiagnosticReporter = __split_t.createModelSyncDiagnosticReporter; }
{ const __split_t = require('../../coding-session-model-runtime'); S.createDurableModelResultApplier = __split_t.createDurableModelResultApplier; S.modelProviderEnv = __split_t.modelProviderEnv; S.projectModelState = __split_t.projectModelState; S.sameOwner = __split_t.sameOwner; }
// The private per-factory model-scan state AND the skip-cache signature/completion
// state (signature + source-revision maps, builder, captured currentness, completion recorder) live here.
{ const __split_t = require('../../coding-session-model-sync-state'); S.createCodingSessionModelSyncState = __split_t.createCodingSessionModelSyncState; }
{ const __split_t = require('../../opencode-conversation-store'); S.OPENCODE_DB_PATH = __split_t.OPENCODE_DB_PATH; }
{ const __split_t = require('../../db-owner-worker-client'); S.requestOnActiveDbOwner = __split_t.requestOnActiveDbOwner; }
{ const __split_t = require('../../claude-model-truth'); S.normalizeClaudeModelId = __split_t.normalizeClaudeModelId; S.createClaudeModelTruth = __split_t.createClaudeModelTruth; S.truthFromTranscriptFacts = __split_t.truthFromTranscriptFacts; S.viewToTruth = __split_t.viewToTruth; S.observeTranscriptTruth = __split_t.observeTranscriptTruth; S.claudeTruthFields = __split_t.claudeTruthFields; S.EMPTY_CLAUDE_TRUTH = __split_t.EMPTY_CLAUDE_TRUTH; }



// Anti-wedge TTL for _runCodingSessionModelGeneration's modelSyncSignatures skip-cache. A matching
// signature normally means "nothing changed, skip" — but the signature embeds a jsonl mtime sourced
// from rowCursorRegistry (see _modelSyncFileMtime below), which can itself wedge on a stale
// conversation-import cursor. When that happens the signature freezes and a wrong model stamp would
// never self-heal. This TTL bounds how long a frozen signature can keep pinning a (possibly wrong)
// resolved model before we force one more resolution attempt regardless of signature match.
S.CTM_MODEL_SYNC_SIGNATURE_TTL_MS = Number(process.env.CTM_MODEL_SYNC_SIGNATURE_TTL_MS) || 10 * 60 * 1000;
// The production read-pool batch. The hard page guard stays MAX_AGENT_MODEL_ITEMS.


// Read just the TAIL of the transcript by default: the model lives in the most
// recent assistant turn, so reading the whole file (an active session's JSONL is
// 50–100MB) on the main loop just to find the last line was a model-sync boot
// freeze — getSessionAgentModel runs this for every session on a cold cache.
S._CLAUDE_JSONL_MODEL_TAIL_BYTES = Math.max(
  64 * 1024,
  Number(process.env.CTM_CLAUDE_MODEL_JSONL_TAIL_BYTES) || 512 * 1024
);

S.noThreadIdLogged = new Set(); // One "no thread id" line per session per process
S.CODEX_MODEL_SOURCE_RANK = Object.freeze({ 'codex:state-db': 2, 'codex:turn-context': 2, 'codex:link': 1, 'db:restore': 0 });

S._CODEX_JSONL_MODEL_TAIL_BYTES = Math.max(
  64 * 1024,
  Number(process.env.CTM_CODEX_MODEL_JSONL_TAIL_BYTES) || 512 * 1024
);

S.__module.exports = {
  createCodingAgentModelSync: functions1.createCodingAgentModelSync,
  detectAgentType: S.detectAgentType,
  getClaudeCodeModelInfoFromJsonl: functions1.getClaudeCodeModelInfoFromJsonl,
  getClaudeSessionModelTruth: functions1.getClaudeSessionModelTruth,
  CODEX_MODEL_SOURCE_RANK: S.CODEX_MODEL_SOURCE_RANK,
  getCodexThreadModel: functions1.getCodexThreadModel,
  getCodexThreadModelTruth: functions1.getCodexThreadModelTruth,
  getCodexTurnContextModelFromJsonl: functions1.getCodexTurnContextModelFromJsonl,
  getCodexThreadTitleById: functions1.getCodexThreadTitleById,
  getCodexThreadAgentName: functions1.getCodexThreadAgentName,
  getCodexThreadTitle: functions1.getCodexThreadTitle,
  getOpencodeSessionModel: functions1.getOpencodeSessionModel,
  opencodeDataDbPath: functions1.opencodeDataDbPath,
  isGenericCodingSessionLabel: functions1.isGenericCodingSessionLabel,
  resolveModelToRegistry: functions1.resolveModelToRegistry,
};