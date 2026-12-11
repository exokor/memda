'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');
const functions2 = require('../parts/02-functions');






// Single-sourced CONTENT (schema-indexes.js is still the one place the SQL
// text for these 5 session_message_rows indexes is declared), but ensureConversationKernelTables
// keeps its own idempotent create step for them. The first cut deleted the create step
// entirely on the assumption db.js's _ensureDeclaredIndexes() always runs after this function —
// true for db.js's own boot path, but FALSE for the many direct callers of
// ensureConversationKernelTables that never touch db.js's createTables()/migrateSchemaIfNeeded()
// at all (tests/conversation-chrono-read.test.js's bare `new Database(':memory:')` fixture, and
// any worker/migration that opens its own handle and calls this function standalone) — those left
// session_message_rows with zero of these indexes, permanently. Filtering REQUIRED_INDEXES here
// means there is exactly one place the DDL text lives; this is just re-running it.
{ const __split_t = require('../../schema-indexes'); S._REQUIRED_INDEXES = __split_t.REQUIRED_INDEXES; }
S.SESSION_MESSAGE_ROWS_INDEX_NAMES = new Set([
  'idx_session_message_rows_source_event',
  'idx_session_message_rows_order_key',
  'idx_session_message_rows_order_v2',
  'idx_session_message_rows_source_position',
  'idx_session_message_rows_chrono',
]);
S.SESSION_MESSAGE_ROWS_INDEXES = S._REQUIRED_INDEXES.filter(
  (idx) => S.SESSION_MESSAGE_ROWS_INDEX_NAMES.has(idx.name),
);

S.ensured = new WeakSet();
S.DEBT_ATTEMPT_CEILING = Math.max(
  1,
  Number(process.env.CTM_CONV_DEBT_ATTEMPT_CEILING) || 5,
);
S.DEBT_REASONS = new Set([
  'source-observed', 'source-audit-change', 'jsonl-file-change', 'codex-file-change',
  'memda-file-change', 'continuation', 'session-rows-nocache-refresh',
  'memda-session-rows-nocache-refresh', 'session-exit-fresh-cache',
  'upgrade-source-behind', 'upgrade-memda-checkpoint', 'registry-debt',
  'deferred-large-cold-backlog', 'deferred-hard-backlog-ceiling', 'key-migration',
  'pipeline-error', 'targeted-import', 'memda-commit-continuation',
  'memda-delta-projection-disabled',
  'repair-conversation-delta-ordinal',
]);

S.PROVIDER_ADAPTERS = Object.freeze({
  claude: Object.freeze(['compound-log']),
  codex: Object.freeze(['append-log']),
  memda: Object.freeze(['structured-projection']),
  'claude-desktop': Object.freeze(['snapshot']),
  cursor: Object.freeze(['database-snapshot']),
  opencode: Object.freeze(['database-snapshot']),
  // The DeepSeek Harness's
  // CTM-owned transcript (lib/acp/dsh-transcript.js) is Claude-shaped JSONL, so its history ingest
  // rides the same compound-log lane as claude. Without this entry providerAdapterKind('dsh') is ''
  // and isLogAdapterProvider() rejects the file before it can be parsed.
  dsh: Object.freeze(['compound-log']),
});

// This used to be an unversioned destructive RENAME->CREATE->INSERT->DROP
// rebuild, gated only on PK arity and running as N separate statements with no transaction — a
// crash between the RENAME and the DROP left a stranded `_v1` shadow and a half-built table. It
// is now a KEYED ONE-SHOT pass using the same conversation_migration_state row pattern as the
// ladder's own migrations (see lib/migrations/v14-conversation-source-kernel.js's _state/_writeState):
// marker provider = ARTIFACT_PROVENANCE_PK_MARKER. If the marker is present, this is a no-op. If
// PK arity is already 7 (already rebuilt, e.g. by a fresh CREATE), it just writes the marker. Only
// when arity is exactly 3 does it run the rebuild, and the ENTIRE rebuild + marker write is one
// db.transaction() — a throw anywhere inside rolls back atomically, leaving the original 3-col
// table exactly as it was (no stranded _v1, no half-built new table).
//
// conversation_migration_state is itself created earlier in this same db.exec() DDL block (see
// ensureConversationKernelTables above), so by the time this runs it is normally already present.
// It is probed defensively anyway (pre-v14 DBs / any caller reaching this before that CREATE has
// run keep today's behavior: PK-arity check alone, no marker bookkeeping).


S.__module.exports = {
  assertConversationIngestionEnabled: functions1.assertConversationIngestionEnabled,
  conversationAdapterEnabled: functions1.conversationAdapterEnabled,
  conversationAdapterFlag: functions1.conversationAdapterFlag,
  conversationKernelEnabled: functions1.conversationKernelEnabled,
  conversationMigrationEnabled: functions1.conversationMigrationEnabled,
  conversationPublisherEnabled: functions1.conversationPublisherEnabled,
  ensureConversationKernelTables: functions1.ensureConversationKernelTables,
  advanceConversationSourceGeneration: functions1.advanceConversationSourceGeneration,
  enrollConversationSource: functions1.enrollConversationSource,
  getConversationSource: functions1.getConversationSource,
  historySourceSupport: functions1.historySourceSupport,
  providerAdapterKind: functions1.providerAdapterKind,
  isLogAdapterProvider: functions1.isLogAdapterProvider,
  listConversationSourcesForSession: functions1.listConversationSourcesForSession,
  listConversationSourceMembers: functions1.listConversationSourceMembers,
  listConversationSourceManifest: functions1.listConversationSourceManifest,
  markConversationSourceDebt: functions1.markConversationSourceDebt,
  observeConversationSourceMember: functions1.observeConversationSourceMember,
  recordConversationSourceDeferral: functions2.recordConversationSourceDeferral,
  listConversationSourceDebt: functions1.listConversationSourceDebt,
  getConversationSourceDebtBacklog: functions2.getConversationSourceDebtBacklog,
  clearConversationSourceDebt: functions2.clearConversationSourceDebt,
  quarantineConversationSourceDebt: functions2.quarantineConversationSourceDebt,
  failConversationSourceDebt: functions2.failConversationSourceDebt,
  repairLegacyConversationDeltaDebt: functions2.repairLegacyConversationDeltaDebt,
  redriveConversationSourceDebt: functions2.redriveConversationSourceDebt,
  classifyPermanentFault: functions1.classifyPermanentFault,
  DEBT_ATTEMPT_CEILING: S.DEBT_ATTEMPT_CEILING,
  DEBT_REASONS: S.DEBT_REASONS,
  listConversationSourceMembersForAudit: functions2.listConversationSourceMembersForAudit,
  getConversationImportAuditState: functions2.getConversationImportAuditState,
  saveConversationImportAuditState: functions2.saveConversationImportAuditState,
  locatorDigest: functions1.locatorDigest,
  reconcileConversationLogMember: functions1.reconcileConversationLogMember,
  resumeEnabledConversationSources: functions1.resumeEnabledConversationSources,
  upsertConversationSourceMember: functions1.upsertConversationSourceMember,
};