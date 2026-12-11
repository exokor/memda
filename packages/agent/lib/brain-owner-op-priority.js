'use strict';

// The owner queue's class for a method when the caller passes no options.priority.
// One table, no call-site edits. Every key must be a name the owner executes (a
// brain/owner-call-whitelist.js entry, a direct _runOp case, or a CUSTOM_BRAIN_CALLS key); the
// priority-table contract test enforces it.
const OWNER_METHOD_PRIORITY = Object.freeze({
  // interactive — a user is waiting on these
  appendTurnLedgerEvent: 'interactive',
  acknowledgeTurnLedgerOutboxThrough: 'interactive',
  recordModelUsage: 'interactive',
  insertChatMessage: 'interactive',
  // background — scheduled, resumable
  markTurnLedgerOutboxDelivered: 'background',
  recordTurnLedgerOutboxFailure: 'background',
  backfillEntityLinkBatch: 'background', backfillClassifyBatch: 'background', brainSyncClockSeed: 'background',
  // The v2 feed/apply pair and the hub bookkeeping — peer-driven, no user waits on
  // them locally (the hub's own tick owns the latency budget), so they share the seed walk's
  // class rather than competing with an interactive turn.
  brainSyncV2Vector: 'background', brainSyncV2Changes: 'background', brainSyncV2Apply: 'background',
  brainSyncV2MemberVector: 'background', brainSyncV2PruneTombstones: 'background', brainSyncV2Digest: 'background',
  // The memory-home move — a switch-driven write, in the same class as the feed ops.
  brainSyncV2Rehome: 'background',
  // The join trio + the import job's step — peer/job-driven, no local user waits on them.
  brainSyncV2JoinSnapshot: 'background', brainSyncV2JoinImport: 'background',
  brainSyncV2JoinStatus: 'background', brainSyncV2JoinStep: 'background',
  backfillStripNoiseBatch: 'background', backfillInsertMemoryIndexBatch: 'background',
  backfillMarkEmbedFailed: 'background', embeddingsUpsertBatch: 'background',
  commitThinkExtraction: 'background', ingestInsertMemoryBatch: 'background',
  dedupArchiveGroups: 'background', runBrainRetention: 'background', runBrainRetentionStep: 'background',
  embeddingsDeleteForEntity: 'background',
  upsertSchedulerJobStates: 'background', checkpointWal: 'background',
  optimizePlanner: 'background', finishConversationBootstrap: 'background',
  applyConversationFeedPage: 'background', applyConversationSnapshotPage: 'background',
  failConversationExtraction: 'background', markMemoriesExtractionSkipped: 'background',
  deleteMemory: 'background',
  purgeUsageAccounting: 'background', purgeUsageReporting: 'background', pruneUsageReporting: 'background',
  commitEntityLinks: 'background',
  backfillTemporalValidity: 'background',
  // bulk — whole-database work
  createBackup: 'bulk', createPromptPurgeBackupBaseline: 'bulk',
  restoreAndVerifyPromptPurgeBackupAbsent: 'bulk', sanitizePromptPurgeStorage: 'bulk',
  embeddingsDeleteForModel: 'bulk', rebuildModelIdentity: 'bulk',
});

function ownerPriorityFor(op, method) {
  return OWNER_METHOD_PRIORITY[method] || OWNER_METHOD_PRIORITY[op] || 'normal';
}

module.exports = { OWNER_METHOD_PRIORITY, ownerPriorityFor };
