'use strict';

/*
 * Table/operation domain map for the CTM main loop and the DB write lock.
 * Pure table/operation metadata for the core, firehose, and telemetry domains.
 * It opens no handles and changes no schema or query routing. Consumers:
 *   - the domain-tagging enforcement gate (tests/domain-tagging-gate.test.js)
 * - OP_META.domain tags in packages/shared/storage/contract.js (Gate 2)
 *   - physical domain splitting and each table's flip-aware schema handle.
 * Domain definitions:
 *   core      — session identity, user content, workspace, approval/permission
 *               config, live turn/input/runtime control state. Tiny, ultra-hot,
 *               latency-critical: keystroke & UI writes must never queue
 *               behind an import.
 *   Firehose  — huge, bursty, bounded-but-heavy append streams: transcript
 *               events, dense message rows, the conversation registry, ingest
 *               cursors/watermarks. May take the whole firehose writer without
 *               touching core.
 *   Telemetry — purely observational: diagnostics, perf/usage counters,
 *               approval-learning, analytics, audit, feedback. May lag or
 *               drop freely; must add zero contention to the two above.
 * FTS co-location rule: every external-content (and contentless)
 * FTS5 table lives in the SAME domain as the content table it indexes — see
 * FTS_CONTENT_TABLE below, which the gate test uses to verify this.
 * Table inventory source: `CREATE TABLE` / `CREATE VIRTUAL TABLE` statements
 * across db.js (the primary schema file) AND the small set of lib/*.js
 * modules that own their own schema and are called from db.js's migration
 * ladder (transcript-store.js, conversation-source-registry.js,
 * mobile-push-store.js, mobile-auth-store.js, feedback-store.js,
 * resource-lease.js, remote-relay-store.js, session-rows-dedup-migration.js,
 * storage/prompt-harvest.js, migrations/v13-canonical-row-ownership.js), plus
 * the restart preflight's retained-history guard in
 * ../../tools/conversation-storage-v2-migration.js — see SCHEMA_SOURCE_FILES.
 * A literal "grep db.js only" would under-count: several
 * firehose tables (transcript_events, conversation_sources,
 * …) are not physically declared in db.js.
 */

const DOMAINS = Object.freeze(['core', 'firehose', 'telemetry']);

const { SCHEMA_SOURCE_FILES } = require('./db-schema-source-files');
const { TABLE_DOMAINS } = require('./db-domain-tables');


// Tables that are genuinely ambiguous under the domain definitions —
// classified with a best-effort judgment above, flagged here for review.
// Each entry: { table, domain, reason }.
const AMBIGUOUS = Object.freeze([
  {
    table: 'approval_rescue_patterns',
    domain: 'telemetry',
    reason:
      'The domain map groups "approval_decisions/_observations/learning" under ' +
      'telemetry, which this fits (self-adapt candidate-rule tracking by ' +
      'fingerprint). Tension: it is consulted on the live approval-detection ' +
      'path, which pulls toward core/latency-critical — flagged for review.',
  },
  {
    table: 'approval_ai_refinement_rules',
    domain: 'telemetry',
    reason:
      'Same "learning" bucket as approval_rescue_patterns. The in-code ' +
      'comment above its status/updated_at index (db.js ~4515) explicitly ' +
      'says it is read by "the hot approval detection path" as well as the ' +
      'self-adapt maintenance pass — a genuine core-vs-telemetry tension, ' +
      'kept telemetry to match the doc\'s explicit grouping.',
  },
  {
    table: 'ctm_auth_audit',
    domain: 'core',
    reason:
      'The domain map bundles "mobile push/auth" as one core cluster; this is the ' +
      'audit trail for those specific flows (FK-adjacent to ' +
      'ctm_device_tokens), not general analytics. Could instead fit the ' +
      'telemetry "audit" pattern the doc uses for remote-relay — flagged for ' +
      'review rather than split out of its small parent cluster.',
  },
  {
    table: 'ctm_remote_instances',
    domain: 'core',
    reason:
      'The domain map names only "remote-relay audit" (mapped to ' +
      'ctm_remote_audit_log) under telemetry. This table is remote-instance ' +
      'registration/identity, not analytics — leaned core (control plane, ' +
      'akin to instance_identity), but the doc does not say so explicitly.',
  },
  {
    table: 'ctm_remote_message_idempotency',
    domain: 'core',
    reason:
      'Per-message idempotency ledger for the live remote-submission path, ' +
      'similar in kind to the sync ledger tables (core). Not named in the map; ' +
      'inferred from its role gating live remote input, not analytics.',
  },
  {
    table: 'ctm_remote_submissions',
    domain: 'core',
    reason:
      'Tracks in-flight remote/mobile prompt submissions — drives the live ' +
      'remote-input path (akin to ctm_runtime_input_envelopes), not ' +
      'analytics. Not named in the map; inferred, flagged for review.',
  },
  {
    table: 'ctm_remote_submission_text',
    domain: 'core',
    reason:
      'Full submitted-prompt text for a ctm_remote_submissions row (FK ' +
      'CASCADE, 1:1), split out so the hot submission row stays small — same ' +
      'ownership and same not-named-in- caveat as its parent.',
  },
]);

// FTS table -> the content table it indexes (external-content FTS reads
// snippets back from this table via triggers; contentless FTS is populated
// by the same write path as its logical content table). The domain-tagging
// gate asserts fts and content-table domains match (the FTS co-location rule).
const FTS_CONTENT_TABLE = Object.freeze({
  prompts_fts: 'prompts',
  session_messages_fts: 'session_messages',
  session_analyses_fts: 'session_analyses',
  transcript_events_fts: 'transcript_events',
  conversation_text_fts_v2: 'conversation_text_items_v2',
  session_artifacts_fts: 'session_artifacts',
});

// FTS index REBUILD recipes for the domain-split cutover (lib/domain-split-migration.js).
//
// An FTS5 index cannot be copied row-by-row the way an ordinary table can: its physical
// storage lives in protected shadow tables (`<fts>_data`, `_idx`, `_docsize`, `_config`)
// that SQLite refuses to let you INSERT/DELETE directly ("table <fts>_data may not be
// modified"), and copying the VIRTUAL table's read-through rows produces a divergent index
// for an external-content FTS and an EMPTY one for a contentless FTS (its columns read back
// blank). Worse, a live source index can be STALE relative to its own content table — a
// rebuild-from-content can disagree with the live FTS index. So the migration does NOT copy
// the index at all — it REBUILDS it on the
// destination from the (already byte-verified) content table, which is authoritative and, by
// construction, yields an index that exactly reflects the content.
//
// Only the two EXTRACTED FTS tables need a recipe (the firehose FTS tables never move).
//   - external-content (prompts_fts): the canonical FTS5 'rebuild' command re-derives the
//     whole index from the content table (`content='prompts'`).
//   - contentless (session_analyses_fts, content=''): 'rebuild' is unsupported, so clear via
//     'delete-all' (allowed by contentless_delete=1) and re-INSERT the exact same column
//     projection db.js's upsertAnalysisFts()/backfillFts() writer uses (NULL-coalesced to ''
//     to match that writer's `|| ''`).
// Statements run IN ORDER on the DESTINATION handle, after the content table is reconciled.
const FTS_REBUILD_SQL = Object.freeze({
  prompts_fts: Object.freeze([
    "INSERT INTO prompts_fts(prompts_fts) VALUES('rebuild')",
  ]),
  session_analyses_fts: Object.freeze([
    "INSERT INTO session_analyses_fts(session_analyses_fts) VALUES('delete-all')",
    "INSERT INTO session_analyses_fts(rowid,title,summary,topics,category,skills_used,first_message,project) "
      + "SELECT rowid,COALESCE(title,''),COALESCE(summary,''),COALESCE(topics,''),COALESCE(category,''),"
      + "COALESCE(skills_used,''),COALESCE(first_message,''),COALESCE(project,'') FROM session_analyses",
  ]),
});

// The subset of packages/shared/storage/contract.js's OP_META write ops whose primary
// table is a CTM table (see TABLE_DOMAINS above). contract.js is a SHARED
// backend contract — it also carries Memda's brain.db write ops (memories,
// tasks, knowledge, embeddings, …), which are a completely different storage
// system and out of scope here. Only the ops listed here are
// asserted to carry OP_META.domain by the domain-tagging enforcement gate; Memda's
// write ops are left untouched. Derived by cross-referencing every
// kind:'write' OP_META entry against its actual implementation (function
// definition) in db.js / the SCHEMA_SOURCE_FILES lib modules — see
// tests/domain-tagging-gate.test.js for the method.
// db-owner-worker-dispatched ops that were previously
// UNTAGGED in OP_META — see workers/db-owner-worker.js for each op's dispatch case,
// and packages/shared/storage/contract.js's inline comments (near each entry) for the
// single-table/single-domain confirmation. addApprovalObservationsBatch,
// appendRuntimeEventsBatch, flushSessionMetadataUpdates,
// materializeRestoredSessionIndex, persistJsonlReconciliationBatch,
// persistRecentSessionIndex, pruneApprovalAiRefinementRules, pruneApprovalObservations.
const CTM_WRITE_OPS = Object.freeze([
  'addApprovalDecision', 'addApprovalObservationsBatch', 'addPermRule', 'addPermissionLog', 'addReviewComment', 'applySessionWorkspaceActivity', 'beginSessionWorkspaceEpoch',
  'addSessionDiagnostic', 'addSessionToWorkspace', 'addStartupTask',
  'appendRuntimeEventsBatch', 'appendScrollbackBatch', 'appendSessionRuntimeAuthorityObservation', 'appendSessionRuntimeShadowObservation', 'applySyncEntries', 'applySyncSnapshot',
  'autoTagAllPrompts', 'clearScrollback',
  'clearScrollbackIdentities', 'clearSessionModelPreference',
  'clearSessionSurfacePreference', 'clearStartupTasks', 'completeAnalysisRun',
  'createChain', 'createFolder', 'createHook', 'createPrompt', 'createReview',
  'createSessionWithStartupTask', 'createSyncResyncSnapshot',
  'createTemplate', 'createWorkspace', 'deleteAgentSessionForCtm', 'importHostedMigrationPack',
  'deleteAgentSessionIdentity', 'deleteApprovalRule', 'deleteAutoApproval',
  'deleteChain', 'deleteCtmSession', 'deleteFolder', 'deleteHook', 'deleteImage',
  'deletePermissionRule', 'deletePrompt', 'deleteReview', 'deleteReviewComment',
  'deleteSessionAnalysis', 'deleteStaleAnalyses', 'deleteTemplate',
  // the hub
  // machine-registry writes. `machines` is domain 'core' (lib/db-domain-tables.js), and each op's
  // OP_META row in packages/shared/storage/contract.js carries the same tag — Gate 2c (CTM_WRITE_OPS →
  // OP_META kind:'write' + domain) and Gate 2c-inventory (a domain-tagged write op outside this
  // list) are exactly the two assertions that require the pair to land together.
  'upsertMachineRow', 'recordMachineProbe', 'deleteMachineRow',
  // the 60 s host-sample
  // write, on the same `core` handle as the machines rows above; its OP_META row in
  // packages/shared/storage/contract.js carries the matching kind:'write' + domain + tables:['host_samples'].
  'recordHostSample',
  // the machine-owned settings write, the roster replacement (one transaction: upsert listed,
  // delete unlisted, never self) and the leave() sweep. Each OP_META row in packages/shared/storage/contract.js
  // carries the matching kind:'write' + domain:'core'.
  'setMachineSelf', 'replaceRosterMachines', 'deleteAllMachineRows',
  // the pairing-offer
  // writes — mint, single-use redeem, and the 5-wrong-redeem burn. `machine_pairing_offers` is
  // classified 'core' in lib/db-domain-tables.js and each op's OP_META row in
  // packages/shared/storage/contract.js carries the matching kind:'write' + domain + tables.
  'insertPairingOffer', 'markPairingOfferRedeemed', 'burnLivePairingOffers',
  'deleteWorkspace', 'detachPromotedProviderChildSessions', 'duplicatePrompt',
  'enqueueSyncOutbox', 'flushSessionDiagnostics', 'flushSessionMetadataUpdates', 'heartbeatStartupTasks', 'incrementApprovalRuleMatch',
  'markStartupTaskExited', 'markStartupTaskUserPromptInput', 'markSyncOutboxDeliveredThrough', 'recordSyncOutboxServed',
  // the linear history journal's ONE bound action. Its OP_META row in packages/shared/storage/contract.js already
  // carries the matching kind:'write' + requiresPg:true + domain:'core' + the five journal tables, and
  // all five tables are classified 'core' in lib/db-domain-tables.js — Gate 2c/2c-inventory require
  // the pair to land together (its own test suite asserts this exact equality).
  'populationHistoryMutate',
  'materializeRestoredSessionIndex', 'persistJsonlReconciliationBatch',
  'persistRecentSessionIndex', 'pruneApprovalAiRefinementRules', 'pruneApprovalObservations',
  'reapGhostSessions',
  'reconcileSyncOutbox', 'removePermRule', 'removeSessionFromWorkspace',
  'removeStartupTask', 'reorderFolders', 'reorderPrompts', 'replaceInsightGroups', 'runOwnerAuthMutation',
  'replaceInsightRecommendations', 'replaceInsightSkills', 'replaceSessionMessages',
  'supersedeHeldApprovalDecision', 'expireStaleHeldApprovalDecision', 'resolveApprovalDecision', 'claimMemdaPermissionResolution', 'commitMemdaPermissionResolution', 'expireOpenMemdaPermissions', 'restorePromptVersion', 'reviveStartupTask',
  'saveApprovalAiRefinementRule', 'saveApprovalRescuePattern', 'saveImage',
  'setAlwaysAsk', 'setPermRuleExceptions', 'setPromptParent',
  'setScrollbackIdentity', 'setSessionStar', 'setSessionTitleMirror', 'setSessionTitleStatusNew', 'applyAgentTitleBackfillRows',
  'setSetting', 'deleteSetting', 'startAnalysisRun', 'toggleApprovalRule', 'toggleAutoApproval',
  'toggleHook', 'trackPromptUsage', 'transferSessionOwnership', 'updateChain',
  'updateCodingSessionModel', 'updateFolder', 'updateHarvestState',
  'updateImageAnnotations', 'updatePrompt', 'updateReview', 'updateReviewComment',
  // updateSessionLastFootprint: session-memory (db.js) writes ctm_sessions
  // .last_footprint_mb through getDomainDb('core') -- a single-table CTM-domain write, so its
  // OP_META domain tag is correct and this registry was simply missing the entry (caught by
  // tests/domain-tagging-gate.test.js Gate 2c-inventory).
  'updateSessionLastFootprint', 'updateSessionModel', 'updateSessionTokens', 'updateStartupTaskAgentSession',
  'updateStartupTaskBranch', 'updateStartupTaskCwd', 'updateStartupTaskLabel', 'updateStartupTaskMcpProfile',
  'updateStartupTaskWorkspaceMapping', 'updateWorkspace', 'upsertAnalysisFts',
  'upsertApprovalRule', 'upsertAutoApproval', 'upsertHostedWorkspaceBinding',
  'upsertPermissionRule', 'insertRuntimeInputEnvelopeIfAbsent', 'upsertRuntimeInputEnvelope', 'upsertRuntimeTask',
  'upsertRuntimeTurn', 'upsertSession', 'upsertSessionAnalysis',
  'upsertSessionModelPreference', 'upsertSessionSmartRoutingPreference',
  'upsertSessionSurfacePreference', 'upsertSkillUsage', 'upsertSmartRoutingSummary',
  // the db-owner mutation actions that were dispatched to the base worker by default
  // because they had no OP_META routing row. Every name below is a `kind:'write'`
  // OP_META entry that carries a CTM domain tag — Gate 2c-inventory
  // (tests/domain-tagging-gate.test.js) requires exactly this list and domain tag to
  // agree. The table A ops that are `kind:'sqlite-only'` or `kind:'maintenance'`
  // (terminal drafts, leases, VACUUM/quick_check, migration-ladder steps) are
  // deliberately NOT here — same as the existing cancelTerminalDraftRequest
  // precedent: they carry a domain for ROUTING only, not a PG write classification.
  //   telemetry (7)
  'upsertReviewRepo', 'updateReviewRepoStatus', 'deleteReviewRepo',
  'appendRuntimeEvent', 'addApprovalObservation', 'saveApprovalAiRefinementWarning',
  'backfillFts',
  //   firehose (9) — the base file; already correct, now declared explicitly
  //   (commitConversationBatchV2 is deliberately absent: its OP_META kind stays
  //   'sqlite-only', and Gate 2c only admits kind:'write' names here — a sqlite-only op
  //   with a domain is the cancelTerminalDraftRequest precedent.)
  'commitConversationDelta', 'enrollConversationSource',
  'markConversationUpdatePublished', 'markConversationUpdateUnresolvable',
  'redriveConversationSourceDebt', 'recordResumeLineage', 'ackConversationChanges',
  'conversationSyncVector', 'conversationSyncChanges', 'conversationSyncApply',
  // Not in table A (the gate is derived from the action REGISTRY, so it sees the
  //   14 extra actions the 205-action count predates — see the contract.js
  //   comment beside their OP_META rows). Both write/repair conversation-store tables
  //   (firehose = the base file), so the tag changes no routing.
  'commitConversationSummaryRepair',
  //   core (28)
  'updateRuntimeInputEnvelope', 'upsertRuntimeRouteSnapshot', 'upsertRuntimeApproval',
  'resolveRuntimeApproval', 'updateRuntimeTask', 'completeRuntimeTasksForTurn',
  'deleteRuntimeTasksForSession', 'createGroupFromPrompts', 'saveImageDecoupled',
  'applyMediaJournalEntry', 'projectSessionMetadata', 'setSessionTitle',
  'setSessionTitleNew', 'setSessionTitleAiState', 'saveQueue', 'deleteQueueDb', 'pruneSyncOutbox',
  'drainSyncOutboxBatch',
  'compactPopulationHistoryBatch',
  'recordSyncPeerConflict', 'updateStartupTaskTitle', 'updateStartupTaskClaudeSession',
  'updateStartupTaskAttentionDismissal', 'updateStartupTaskLifecycle',
  'markStartupTaskParked', 'prepareScrollbackForSession', 'upsertAgentSessionIdentity',
  'repairCodexRolloutAgentIdentities', 'cleanupOrphanScrollbackIdentities',
].concat(require('@memda/shared/storage/ctm-domain-operation-contract').WORKSPACE_ACTIVITY_OWNER_WRITE_OPS));

// Write ops whose single d.transaction() spans more than one future domain —
// the saga/tombstone-reconciler candidates. Each entry's
// OP_META.domain is tagged with its PRIMARY table's domain; `other` lists the
// remaining domains it also touches today inside one atomic transaction.
const CROSS_DOMAIN_OPS = Object.freeze({
  deleteCtmSession: { primary: 'core', other: ['firehose', 'telemetry'] },
});

function domainForTable(name) {
  const key = String(name || '');
  const domain = TABLE_DOMAINS[key];
  if (!domain) {
    throw new Error(`db-domains: no domain classification for table "${key}"`);
  }
  return domain;
}

function isKnownTable(name) {
  return Object.prototype.hasOwnProperty.call(TABLE_DOMAINS, String(name || ''));
}

// CANONICAL source of truth: tables that carry a domain tag (for Gate 2 — every
// live table must classify) but PHYSICALLY NEVER EXTRACT — they always stay in
// the base file, flipped or not. `settings` is the one: it holds schema_version
// and the domain_routing_flip:* flags the migration itself reads/writes, so
// extracting it would be a chicken-and-egg break. Everything that needs this
// invariant imports THIS set instead of re-declaring it (db.js's dbFor exemption,
// lib/domain-split-migration.js's NEVER_SPLIT_TABLES, lib/domain-split-boot-
// assertion.js's ALWAYS_BASE_RESIDENT_TABLES) — one edit here, not three.
const BASE_RESIDENT_TABLES = Object.freeze(new Set([
  'settings',
  // Control-plane tables that stay in the base file rather than extracting to a sibling.
  // They are classified core/telemetry (by semantic ownership, for the DAL/gates) but are
  // LOCAL-ONLY (no PG handler — never shadowed), low-traffic, and never the source of the
  // main-loop freezes the split targets, so physically isolating them buys no capacity and
  // costs a schema-creation-lane + per-call-site routing refactor across their stores (whose
  // ~30 handle-param call sites all pass the base getDb()). Keeping them base-resident makes
  // every existing getDb() access correct post-flip, dbFor() resolve them to base, and Gate 4
  // permit them in the base file — the same escape hatch `settings` uses. If any of these
  // later needs true per-domain isolation, remove it here and route its store + schema lane.
  //   mobile auth (lib/mobile-auth-store.js):
  // the phone-auth rows
  // (device tokens, passkey credentials) are REPLICATED to the coordinator by
  // lib/phone-auth-replica.js over the owner channel — the coordinator pulls `export` from every pool
  // member and a coordinator switch copies the bundle before the pivot (lib/coordinator-switch.js
  // GATING_DOMAINS). That replication is NOT the PG shadow: these tables stay LOCAL-ONLY (no PG
  // handler, never shadowed), which is why they are listed here, and nothing about the replication
  // changes the split's routing for them.
  'ctm_device_tokens', 'ctm_device_claims', 'ctm_pairing_requests', 'ctm_webauthn_credentials',
  'ctm_webauthn_challenges', 'ctm_step_up_sessions', 'ctm_auth_audit',
  // the desktop-browser pairing-request
  // queue, the same mobile-auth store as ctm_pairing_requests above — LOCAL-ONLY (no PG handler) and
  // reached through the store's base handles, so it stays base-resident like its sibling.
  'ctm_desktop_pairings',
  // The presence-key store (lib/mobile-auth-desktop-store.js): created by the same
  // mobile-auth DDL block as ctm_pairing_requests and reached through the same base handles, so it is
  // base-resident too. It must be listed here: a base-resident table omitted from this list is read as
  // a dual-write hazard and blocks the core worker at boot.
  'ctm_presence_keys',
  //   mobile push (lib/mobile-push-store.js): `ctm_push_subs`/`ctm_push_settings` are replicated by
  //   the same lib/phone-auth-replica.js bundle (union by endpoint) and likewise stay LOCAL-ONLY.
  'ctm_push_subs', 'ctm_push_settings', 'ctm_push_dedupe',
  //   remote relay (lib/remote-relay-store.js):
  'ctm_remote_instances', 'ctm_remote_message_idempotency', 'ctm_remote_command_receipts', 'ctm_remote_audit_log', 'ctm_remote_submissions',
  'ctm_remote_submission_text',
  //   feedback (lib/feedback-store.js):
  'feedback_items', 'feedback_attachments', 'feedback_context_items', 'feedback_agent_runs', 'feedback_events',
]));

function isBaseResidentTable(name) {
  return BASE_RESIDENT_TABLES.has(String(name || ''));
}

// Every mutation
// action the db-owner worker can run, with the writer it resolves to. The gate
// (tests/domain-tagging-gate.test.js Gates 2g/2h/2i) calls this so a NEW
// runDbMutation action cannot be forgotten: the only way to pass is to add an
// OP_META row that either names a domain or pins `writer: 'base'`.
//
//   mutationActions — the closed action registry, i.e.
//                     Object.keys(require('../db').DB_OWNER_MUTATION_ACTIONS).
//   opMeta          — packages/shared/storage/contract.js's OP_META.
//   userBlocking    — lib/db-owner-op-registry.js's USER_BLOCKING_MUTATION_ACTIONS
//                     (the actions whose timeout is a user-visible stall).
//
// `domain`  — OP_META[action].domain, or null when the entry is missing/untagged.
// `writer`  — 'base' when OP_META[action].writer === 'base' (an explicit pin),
//             else null. resolveDomain() ignores `writer`, so a writer:'base'
//             entry changes no routing today; it exists so this gate can tell
//             "pinned on purpose" from "forgotten".
// `userBlocking` — membership in the registry's user-blocking set.
//
// `writer` is derived ONLY from an explicit `writer === 'base'` marker. A DOMAIN
// tag implies the domain worker (core/telemetry) or the base file (firehose —
// firehose IS the base file and never moves); a pinned op reports domain null
// unless it ALSO carries a domain (the two are independent facts).
function describeMutationRouting({ mutationActions, opMeta, userBlocking } = {}) {
  const actions = Array.isArray(mutationActions) ? mutationActions : [];
  const meta = opMeta || {};
  const blocking = userBlocking instanceof Set ? userBlocking : new Set(userBlocking || []);
  return actions.map((action) => {
    const entry = meta[action] || null;
    return {
      action,
      domain: entry && entry.domain ? entry.domain : null,
      writer: entry && entry.writer === 'base' ? 'base' : null,
      userBlocking: blocking.has(action),
    };
  });
}

module.exports = {
  DOMAINS,
  SCHEMA_SOURCE_FILES,
  TABLE_DOMAINS,
  AMBIGUOUS,
  FTS_CONTENT_TABLE,
  FTS_REBUILD_SQL,
  CTM_WRITE_OPS,
  CROSS_DOMAIN_OPS,
  domainForTable,
  isKnownTable,
  BASE_RESIDENT_TABLES,
  isBaseResidentTable,
  describeMutationRouting,
};
