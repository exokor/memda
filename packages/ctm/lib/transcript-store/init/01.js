'use strict';
const S = require('../state');
const ensureTranscript = require('../parts/01-ensure-transcript');
const applyCodex = require('../parts/02-apply-codex');
const sourceRow = require('../parts/03-source-row');
const getSession = require('../parts/05-get-session');
const markTranscript = require('../parts/06-mark-transcript');
const PARSER_VERSION = 3;
const IMPORT_SLICE_TARGET_MS = 25;
const IMPORT_SLICE_HARD_MAX_MS = 50;
const FTS_MIN_CHUNK_IDS = 25;







{ const __split_t = require('../../session-history'); S.codexMessageFromEntry = __split_t.codexMessageFromEntry; S.codexStructuredMessageFromEntry = __split_t.codexStructuredMessageFromEntry; S.codexRolloutIdFromPath = __split_t.codexRolloutIdFromPath; S.createCodexUserDeduper = __split_t.createCodexUserDeduper; }
{ const __split_t = require('../../jsonl-conversation-parser'); S.claudeFileSessionId = __split_t.claudeFileSessionId; S._usageMetadata = __split_t._usageMetadata; }
S.structuredCapture = require('../../structured-capture');
// The durable ingest never materializes a tool row.
S.TOOL_ROW_KINDS = new Set(['tool_call', 'tool_result', 'shell', 'patch', 'web_search']);
{ const __split_t = require('../../ingest-cooldown'); S.createIngestCooldown = __split_t.createIngestCooldown; }
{ const __split_t = require('../../conversation-self-link-adoption'); S.adoptSelfLinkedConversationPartition = __split_t.adoptSelfLinkedConversationPartition; }
{ const __split_t = require('../../transcript-ingest-chunker'); S.nextChunkEnd = __split_t.nextChunkEnd; }
{ const __split_t = require('../../transcript-ingest-policy'); S.initialIngestChunkSize = __split_t.initialIngestChunkSize; }
{ const __split_t = require('../../inline-row-bounds'); S.resolveMaxInlineBytes = __split_t.resolveMaxInlineBytes; S.boundRecoverableMutation = __split_t.boundRecoverableMutation; }
{ const __split_t = require('../../transcript-message-normalization'); S.normalizeVisibleText = __split_t.normalizeVisibleText; S.normalizeTranscriptMessage = __split_t.normalizeTranscriptMessage; S.boundParsedMessage = __split_t.boundParsedMessage; }
{ const __split_t = require('@memda/shared/conversation-provenance'); S.classifyUserProvenance = __split_t.classifyUserProvenance; S.claudeQueuedPromptEntry = __split_t.claudeQueuedPromptEntry; }
{ const __split_t = require('../../regex-scan-bound'); S.boundedGlobalReplace = __split_t.boundedGlobalReplace; S.boundedTrim = __split_t.boundedTrim; }
{ const __split_t = require('../../timeline-order'); S.sortTimelineMessages = __split_t.sortTimelineMessages; }
{ const __split_t = require('../../conversation-source-registry'); S.ensureConversationKernelTables = __split_t.ensureConversationKernelTables; S.enrollConversationSource = __split_t.enrollConversationSource; S.getConversationSource = __split_t.getConversationSource; S.historySourceSupport = __split_t.historySourceSupport; S.providerAdapterKind = __split_t.providerAdapterKind; S.isLogAdapterProvider = __split_t.isLogAdapterProvider; S.listConversationSourceMembers = __split_t.listConversationSourceMembers; S.reconcileConversationLogMember = __split_t.reconcileConversationLogMember; }
{ const __split_t = require('../../conversation-commit-kernel'); S.commitConversationDelta = __split_t.commitConversationDelta; }
{ const __split_t = require('../../prompt-origin-ingest'); S._prepareSourceItemsAndOrigins = __split_t.prepareSourceItemsAndOrigins; S._reconcileForRecordedOrigin = __split_t.reconcileForRecordedOrigin; }
{ const __split_t = require('../../conversation-store-v2'); S.commitConversationBatchV2 = __split_t.commitConversationBatchV2; S.getConversationCursorV2 = __split_t.getConversationCursorV2; }
{ const __split_t = require('../../conversation-import/bounded-line-reader'); S.readCompleteLines = __split_t.readCompleteLines; }
S.transcriptSource = require('../../transcript-source');
{ const __split_t = require('../../transcript-source-identity'); S.OVERSIZED_LINE_ERROR_CODE = __split_t.OVERSIZED_LINE_ERROR_CODE; S.OVERSIZED_LINE_DIAGNOSTIC = __split_t.OVERSIZED_LINE_DIAGNOSTIC; S.resolveOversizedLine = __split_t.resolveOversizedLine; S.seedBakCursorFromBase = __split_t.seedBakCursorFromBase; S.transcriptCursorSourceId = __split_t.transcriptCursorSourceId; S._v2SourceFingerprint = __split_t.v2SourceFingerprint; }
{ const __split_t = require('../../conversation-import/source-checkpoint'); S.alignToNextRecordBoundary = __split_t.alignToNextRecordBoundary; S.cursorFullGuard = __split_t.cursorFullGuard; S.planTailFirstRecovery = __split_t.planTailFirstRecovery; S.resolveMemberFingerprint = __split_t.resolveMemberFingerprint; S.resolveStartCursor = __split_t.resolveStartCursor; S.sameFileIdentity = __split_t.sameFileIdentity; }
{ const __split_t = require('../../conversation-import/bak-cursor-owner'); S.seedBakTranscriptFileCursor = __split_t.seedBakTranscriptFileCursor; }
{ const __split_t = require('../../conversation-import/cursor-guard-owner'); S.commitConversationBatchAndTranscriptCursor = __split_t.commitConversationBatchAndTranscriptCursor; S.prepareCursorGuardCommit = __split_t.prepareCursorGuardCommit; S.prepareCursorGuardStart = __split_t.prepareCursorGuardStart; }
{ const __split_t = require('../../conversation-import/provider-line-projector'); S.projectProviderLines = __split_t.projectProviderLines; }
{ const __split_t = require('../../resume-lineage'); S.seedSkipFor = __split_t.seedSkipFor; }
{ const __split_t = require('../../error-sink'); S.createErrorSink = __split_t.createErrorSink; }
S.errorSink = S.createErrorSink({ name: 'transcript-store' });
{ const __split_t = require('../../conversation-import/chunk-runner'); S.shouldYieldAfterChunk = __split_t.shouldYieldAfterChunk; }
{ const __split_t = require('../../conversation-import/import-metrics'); S.createImportMetrics = __split_t.createImportMetrics; }
// The ingest lane already parses every record, so the agent's own session name
// (`ai-title` / `custom-title`) is captured here and applied at the ingestJsonlFile choke point.
{ const __split_t = require('../../session-title-signals'); S.extractTitleSignalFromRecord = __split_t.extractTitleSignalFromRecord; }
{ const __split_t = require('../../agent-capabilities'); S.getAgentCapabilities = __split_t.getAgentCapabilities; }
{ const __split_t = require('../../agent-title-apply'); S.applyAgentTitleSignals = __split_t.applyAgentTitleSignals; }


S.DEFAULT_INITIAL_TAIL_BYTES = 2 * 1024 * 1024;
S.CODEX_ASSISTANT_SEMANTIC_DEDUPE_WINDOW_MS = 15 * 1000;


S.OVERSIZED_RECORD_PREFIX_CHARS = 64 * 1024;
S.MAX_INLINE_ROW_BYTES = S.resolveMaxInlineBytes();
S._defaultIngestCooldown = S.createIngestCooldown();
// Process-lifetime dedupe for the permanent-failure log line — keyed by
// (jsonl_path, code, parser_version) so a re-parse after a parser bump gets a
// fresh log, but a wedged file (offset never advancing) doesn't spam every
// catch-up tick forever.
S._loggedPermanentIngestFailures = new Set();
S._rowCoverageProbeAt = new Map();
S._insertChunkHoldSamples = [];

// Per-db-handle memo: the transcript schema is created once per process. Without this, EVERY
// transcript-store call re-ran ~10 CREATE-IF-NOT-EXISTS + 7 throwing ALTER-ADD-COLUMN statements
// (+ an FTS vtable create), touching the SQLite write lock — and `_loadTranscriptStoreMessagesForSession`
// runs on the MAIN loop, so this showed up as a `[sqlite-write-lock] slow ... ensureTranscriptTables
// thread=0` offender under boot-storm write-lock contention. Once ensured, a call that doesn't request
// the (rare, off-main) FTS backfill is a no-op.
S._transcriptTablesEnsured = new WeakSet();

// The adaptive lock-hold control loop, pulled out so it can be tested deterministically (a
// transaction against an in-memory DB is far too fast to exercise the slow-hold branch).
// FTS_MIN_CHUNK_IDS is the floor: below this the per-transaction overhead dominates and shrinking
// further just fragments the sweep without shortening the hold.


S._cursorResetWarnedAt = new Map();

// One eligibility predicate for every count and select. An error row waits 10 min between retries.

// Same predicate, aliased for the sweep select (table alias `r.`).





S.__module.exports = {
  setErrorSink: ensureTranscript.setErrorSink,
  IMPORT_SLICE_TARGET_MS,
  IMPORT_SLICE_HARD_MAX_MS,
  PARSER_VERSION,
  DEFAULT_INITIAL_TAIL_BYTES: S.DEFAULT_INITIAL_TAIL_BYTES,
  ensureTranscriptTables: ensureTranscript.ensureTranscriptTables,
  drainFtsIndexDebt: ensureTranscript.drainFtsIndexDebt,
  drainTranscriptByteBackfill: getSession.drainTranscriptByteBackfill,
  dryRunTranscriptByteBackfill: getSession.dryRunTranscriptByteBackfill,
  setConversationImportLowProgress: ensureTranscript.setConversationImportLowProgress,
  getFtsIndexDebt: ensureTranscript.getFtsIndexDebt,
  getInsertChunkHoldStats: ensureTranscript.getInsertChunkHoldStats,
  backfillTranscriptEventsFtsBatch: ensureTranscript.backfillTranscriptEventsFtsBatch,
  _adaptFtsChunkIds: ensureTranscript._adaptFtsChunkIds,
  FTS_MIN_CHUNK_IDS,
  ftsSearchTranscriptEvents: getSession.ftsSearchTranscriptEvents,
  ingestJsonlFile: getSession.ingestJsonlFile,
  reconcileSeededCursor: getSession.reconcileSeededCursor,
  // The thin late-reconciliation entry the db-owner recordPromptOrigin op
  // calls after its core commit (see the function's own header).
  reconcileRecordedPromptOrigin: sourceRow.reconcileRecordedPromptOrigin,
  contentMessageUuid: applyCodex.contentMessageUuid,
  // Off-writer parse seam (near-realtime import)
  resolveTranscriptParseWindow: sourceRow.resolveTranscriptParseWindow,
  parseTranscriptTail: sourceRow.parseTranscriptTail,
  resolveOwningCtmSessionId: sourceRow.resolveOwningCtmSessionId,
  healSelfLinkedTranscriptRows: sourceRow.healSelfLinkedTranscriptRows,
  healSelfLinkedTranscriptKeys: sourceRow.healSelfLinkedTranscriptKeys,
  rekeyTranscriptCursorToNewPath: sourceRow.rekeyTranscriptCursorToNewPath,
  loadTranscriptMessages: getSession.loadTranscriptMessages,
  catchUpTranscriptFiles: markTranscript.catchUpTranscriptFiles,
  backfillSessionRowsFromTranscriptEvents: markTranscript.backfillSessionRowsFromTranscriptEvents,
  updateTranscriptRowBackfillCursor: sourceRow.updateTranscriptRowBackfillCursor,
  drainRowBackfillCursorReconcile: markTranscript.drainRowBackfillCursorReconcile,
  markTranscriptFileStatus: markTranscript.markTranscriptFileStatus,
  markTranscriptFileError: markTranscript.markTranscriptFileError,
  isHardTranscriptIngestError: ensureTranscript.isHardTranscriptIngestError,
  classifyTranscriptIngestError: ensureTranscript.classifyTranscriptIngestError,
  shouldSkipHardTranscriptFailure: ensureTranscript.shouldSkipHardTranscriptFailure,
  mergeMessageLists: markTranscript.mergeMessageLists,
  messageFromEntry: applyCodex.messageFromEntry,
  messagesFromEntry: applyCodex.messagesFromEntry,
  boundParsedMessage: S.boundParsedMessage,
  isSubagentTranscriptPath: ensureTranscript.isSubagentTranscriptPath,
  normalizeProvider: ensureTranscript.normalizeProvider,
  sourceIdFromPath: ensureTranscript.sourceIdFromPath,
  transcriptSourceIds: getSession.transcriptSourceIds,
  getLocalTranscriptLedger: getSession.getLocalTranscriptLedger,
  sourceRowHighWaterQuery: sourceRow.sourceRowHighWaterQuery,
  sourceRowHighWaterForFile: sourceRow.sourceRowHighWaterForFile,
  listPendingConversationUpdates: ensureTranscript.listPendingConversationUpdates,
  markConversationUpdatePublished: ensureTranscript.markConversationUpdatePublished,
  markConversationUpdateUnresolvable: ensureTranscript.markConversationUpdateUnresolvable,
  // Row-store readers
  sessionMessagesRowsAvailable: getSession.sessionMessagesRowsAvailable,
  countSessionMessages: getSession.countSessionMessages,
  getSessionMessagesPage: getSession.getSessionMessagesPage,
  getSessionTurnsPage: getSession.getSessionTurnsPage,
  getSessionTokenSum: getSession.getSessionTokenSum,
  // Existing-user enrichment backfill
  enrichTranscriptRowsForSession: getSession.enrichTranscriptRowsForSession,
  findUnenrichedSessions: getSession.findUnenrichedSessions,
};