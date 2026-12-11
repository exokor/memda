'use strict';
const { USAGE_REPORTING_READS } = require('@memda/shared/usage-owner-reporting');

// Keep the transport allow-list and its reviewed payload class adjacent but
// independent. The CI subset check prevents a newly reachable read from
// bypassing payload review.
const BRAIN_READ_CALL_WHITELIST = [
  ...USAGE_REPORTING_READS,
  'getUsageAccountingCapabilities',
  'auditTurnLedger', 'findEntity',
  'findKnowledge',
  'getBackfillBootCounts',
  'getBenchmarkLeaderboard',
  'getBenchmarkLeaderboardWithDimensions',
  'getBenchmarkResults',
  'getBenchmarkRuns',
  'getConversationIntegrity',
  'getConversationLineage',
  'getConversationMaterialization',
  'getConversationProjection',
  'getCurrentLocation',
  'getEntityGraph',
  'getKnowledgeTimeline',
  'getKv',
  'getLegacyPromptPurgeInventory',
  'getModelProvider',
  'getModelProviderWithKey',
  'getModelTaskScores',
  'getOwnerName',
  'getPersonaForPerson',
  'getPromotionCandidates',
  'getPromptMediaReadiness',
  'getPromptPurgeReadiness',
  'getSession',
  'readUsageObservations',
  'summarizeUsageAccounting',
  'readUsageScopedAccounting',
  'getShadowResults',
  'getSkill',
  'getSkillByName',
  'getSkillExecution',
  // The Inbox read pair (brain/inbox-store.js).
  'inboxSummary',
  'listInboxItems',
  // The inbox GETTER the draft drain uses to read one
  // message's text back by its dedupe key (brain/inbox-store.js). One row (LIMIT 1).
  'getInboxItemByDedupeKey',
  // The Jobs read surface (brain/job-store.js).
  'getJob',
  'getJobRun',
  'listJobRuns',
  'listJobs',
  'listSurvivingRunIds',
  // The policy + approval read surface
  // (brain/policy-store.js, brain/approval-store.js). Both lists are LIMIT-ed by
  // their store; the single-row getters are by id.
  'getApproval',
  'getPolicy',
  'listApprovals',
  'listPolicies',
  // The connection read surface (brain/connection-store.js).
  // `getConnection` is one row by kind; `listConnections` is the fixed four-kind
  // list (the store fills missing kinds with 'unknown'), so its payload is bounded
  // by construction.
  'getConnection',
  'listConnections',
  // The cursor read the Slack inbound builtin makes before
  // it walks a lane (brain/slack-cursor-store.js). One row by (team, channel, lane).
  'getSlackCursor',
  // The sent lane's first-walk anchor — one
  // aggregate row (MAX(timestamp)) over the owner's own slack message_sent memories.
  'getNewestSlackSentTs',
  // The one-time gap repair's two
  // reads. Each is a single aggregate row (MAX / MIN over the owner's slack memories,
  // the second restricted to the sent lane's own rows) — same shape as the anchor
  // above, so the same class.
  'getNewestSlackNonSentMemoryTs',
  'getOldestSlackSentMemoryTs',
  // The chat thread list behind GET /chat/threads
  // (brain/chat-thread-store.js). LIMIT-clamped to 1000 by the store (the client
  // asks for 200), and the population is one row per conversation.
  'listChatThreads',
  // The idempotency read behind actions/approvals.js's
  // approveEnvelope. `findPendingByIdempotencyKey` is NOT listed: it is reached
  // only through the owner-side `requestApproval` composite, never as a raw read
  // op over the IPC boundary.
  'findApprovalByKey',
  // The decision table, read through
  // the read pool by actions/dispatch.js on every outward action. One small
  // decision object comes back; the rule set it reads is the store's LIMIT-clamped
  // `listPolicies`.
  'evaluateActionPolicy',
  'getTrainingRuns',
  'getTurnLedgerSnapshot',
  'listActiveSlackThreads',
  'listAllModels',
  'listChatMessages',
  'listChatMessagesWithParts',
  'listConversationActivity',
  'listConversationContext',
  'listConversationContextGenerations',
  'listConversationTombstonedSourceMessageIds',
  'listEntities',
  'listExchanges',
  'listModelProviders',
  'listWorkerRouteCapabilities',
  'listWorkerRouteCapabilityEvidence',
  'workerRouteProfileFacts',
  'listOrphanConversationSessions',
  'listPeople',
  'listPersonas',
  'listPromptPurgeBackupVersions',
  'listSkillExecutions',
  'listSkillExecutionStats',
  'listSkillLastDecisions',
  'listSkills',
  'listSkillsMeta',
  'listTurnLedgerEvents',
  // The draft drain's ledger read — the rows this run
  // should turn into drafted replies (brain.js). Bounded by the caller's `limit`,
  // which the op clamps to 50 (CHANNEL_EVENTS_READ_LIMIT_MAX) and the drain asks for 3.
  'listChannelMessageEventsByStatus',
  // The memory surface reads (brain/memory-surface-store.js).
  // `getMemoryTimeline` is one LIMIT-ed page of `memories` (clamped to 200) plus at
  // most 20 upcoming rows; `listMemoryConflicts` is one LIMIT-ed page of pending
  // contradiction questions (clamped to 500) with one `knowledge` row per side.
  'getMemoryTimeline',
  'listMemoryConflicts',
  // The MCP tool-usage read (brain/mcp-usage-store.js) behind
  // GET /mcp/usage. One grouped page over `mcp_tool_usage` for a day window the store
  // clamps to 1..90 — at most one row per distinct MCP tool name.
  'getMcpToolUsage',
  'resolveConversationTurnBySourceMessage',
  'resolvePromptFamilyClosure',
  'searchChatMessages',
  'verifyPromptFamilyAbsent',
];

const singleRow = [
  'findEntity', 'findKnowledge', 'getConversationIntegrity',
  'getConversationLineage', 'getConversationMaterialization', 'getConversationProjection',
  'getCurrentLocation', 'getKv', 'getModelProvider', 'getModelProviderWithKey',
  'getOwnerName', 'getPersonaForPerson', 'getPromptMediaReadiness', 'getPromptPurgeReadiness',
  // The Jobs read surface (brain/job-store.js). `getJob`
  // and `getJobRun` are single-row; the two list reads are LIMIT-less by design
  // (the job population is owner-authored and small, and listSurvivingRunIds is
  // already bounded by the 200-runs-per-job retention window), so they take the
  // same class as the list reads they replaced.
  'getJob', 'getJobRun',
  // The two by-id reads of the policy/approval pair.
  'getApproval', 'getPolicy',
  // One connection row back by kind (PK).
  'getConnection',
  // One cursor row back by (team, channel, lane) PK.
  'getSlackCursor',
  // One row back — MAX(timestamp) over the owner's
  // slack message_sent memories (the sent lane's first-walk watermark).
  'getNewestSlackSentTs',
  // One aggregate row each — the
  // newest non-sent owner row and the oldest sent-lane row, the two edges of the
  // hole the one-time repair reconstructs.
  'getNewestSlackNonSentMemoryTs',
  'getOldestSlackSentMemoryTs',
  // One row back by idempotency key (LIMIT 1).
  'findApprovalByKey',
  // One inbox row back by dedupe key (LIMIT 1).
  'getInboxItemByDedupeKey',
  // One `{decision, rule_id, matched}` object back — the read
  // is a bounded SELECT over action_policies, the payload is a single row's worth.
  'evaluateActionPolicy',
  'getSession', 'getSkill', 'getSkillByName', 'getTurnLedgerSnapshot',
  'readUsageObservations', 'summarizeUsageAccounting',
  'getSkillExecution',
  'resolveConversationTurnBySourceMessage', 'resolvePromptFamilyClosure',
  'verifyPromptFamilyAbsent',
];
const aggregate = [
  'auditTurnLedger', 'getBackfillBootCounts', 'getBenchmarkLeaderboard', 'getBenchmarkLeaderboardWithDimensions', 'getBrainStats',
  'getEntityGraph', 'getKnowledgeTimeline', 'getLegacyPromptPurgeInventory',
  'getModelTaskScores', 'getPromotionCandidates', 'listSkillExecutionStats',
  'listSkillLastDecisions', 'inboxSummary',
  // The MCP tool-usage grouping (brain/mcp-usage-store.js) —
  // SUM/COUNT over a ≤90-day window, one output row per distinct tool name.
  'getMcpToolUsage',
];
const metaProjected = ['listAllModels', 'listModelProviders', 'listSkillsMeta'];
const bounded = [
  ...USAGE_REPORTING_READS,
  'getUsageAccountingCapabilities',
  'readUsageScopedAccounting',
  'getBenchmarkResults', 'getBenchmarkRuns', 'getShadowResults', 'getTrainingRuns',
  'listActiveSlackThreads', 'listChatMessages',
  'listChatMessagesWithParts', 'listConversationTombstonedSourceMessageIds',
  'listEntities', 'listExchanges', 'listInboxItems', 'listJobRuns', 'listJobs', 'listOrphanConversationSessions',
  'listApprovals', 'listPolicies',
  // The four-kind connection list (no LIMIT needed — the
  // store's KINDS array fixes the cardinality at four).
  'listConnections',
  'listPeople', 'listSurvivingRunIds',
  'listPersonas', 'listPromptPurgeBackupVersions', 'listSkillExecutions',
  'listWorkerRouteCapabilities',
  'listWorkerRouteCapabilityEvidence',
  'workerRouteProfileFacts',
  'listTurnLedgerEvents',
  // The draft drain's ledger read (brain.js), LIMIT-ed by
  // the caller and clamped to 50 by the op — a bounded page of rows.
  'listChannelMessageEventsByStatus',
  // The chat thread list (brain/chat-thread-store.js) — a
  // bounded page, LIMIT-clamped to 1000 by the store.
  'listChatThreads',
  // The two memory-surface reads behind
  // GET /memory/timeline and GET /memory/conflicts (brain/memory-surface-store.js).
  // Both are single LIMIT-ed pages — the store clamps the timeline to 200 rows
  // (+ at most 20 upcoming) and the conflict list to 500 questions with one
  // `knowledge` row per side — so neither payload can grow with the brain.
  'getMemoryTimeline',
  'listMemoryConflicts',
  'searchChatMessages',
];
const acceptedRisk = [
  'listConversationActivity', 'listConversationContext',
  'listConversationContextGenerations', 'listSkills',
];

const BRAIN_READ_OP_RISK_CLASS = Object.fromEntries([
  ...singleRow.map(op => [op, 'single-row']),
  ...aggregate.map(op => [op, 'aggregate']),
  ...metaProjected.map(op => [op, 'meta-projected']),
  ...bounded.map(op => [op, 'bounded']),
  ...acceptedRisk.map(op => [op, 'accepted-risk']),
]);

function assertReadOpRiskTableComplete(whitelist = BRAIN_READ_CALL_WHITELIST, riskTable = BRAIN_READ_OP_RISK_CLASS) {
  const missing = whitelist.filter(op => !riskTable[op]);
  if (missing.length > 0) {
    throw new Error(`Brain-read ops missing risk classification: ${missing.join(', ')}`);
  }
  return true;
}

assertReadOpRiskTableComplete();

module.exports = {
  BRAIN_READ_CALL_WHITELIST,
  BRAIN_READ_OP_RISK_CLASS,
  assertReadOpRiskTableComplete,
};
