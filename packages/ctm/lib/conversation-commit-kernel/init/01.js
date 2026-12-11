'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');
const functions2 = require('../parts/02-functions');
const functions3 = require('../parts/03-functions');
const MAX_MUTATIONS = 500;




{ const __split_t = require('../../bounded-sql-batch'); S.runBoundedImmediateTransaction = __split_t.runBoundedImmediateTransaction; }
{ const __split_t = require('../../conversation-source-registry'); S.assertConversationIngestionEnabled = __split_t.assertConversationIngestionEnabled; S.ensureConversationKernelTables = __split_t.ensureConversationKernelTables; S.enrollConversationSource = __split_t.enrollConversationSource; S.getConversationSource = __split_t.getConversationSource; S.upsertConversationSourceMember = __split_t.upsertConversationSourceMember; }
{ const __split_t = require('../../inline-row-bounds'); S.resolveMaxInlineBytes = __split_t.resolveMaxInlineBytes; S.boundRecoverableMutation = __split_t.boundRecoverableMutation; }
{ const __split_t = require('../../memda-row-kind'); S.classifyMemdaRowKind = __split_t.classifyMemdaRowKind; }
{ const __split_t = require('../../memda-history-projection'); S.MEMDA_HISTORY_PROJECTOR_VERSION = __split_t.MEMDA_HISTORY_PROJECTOR_VERSION; S.markProjectionSuspect = __split_t.markProjectionSuspect; S.recordProjectionShrinkLegitimacy = __split_t.recordProjectionShrinkLegitimacy; S.readProjectionSourceHwm = __split_t.readProjectionSourceHwm; }
{ const __split_t = require('../../projection-source-hwm'); S.hasActiveProjectionSource = __split_t.hasActiveProjectionSource; }


S.MAX_INLINE_ROW_BYTES = S.resolveMaxInlineBytes();

S.PROJECTION_AUTHORITY = Object.freeze({
  PROVISIONAL_EXACT_EVENT: 0,
  CANONICAL_PROVIDER_PROJECTION: 1,
});

// Shared ORDER BY for both the dense re-index (_reindexDense) and the read-side keyset page
// (session-messages-page.js getMemdaHistoryWindow, Fix C) so inserts, reindex, and reads all
// agree on one total order. Timestamp is the authoritative chronological signal; order_key /
// message_index / id are a STABLE tiebreak only — never primary — so no writer identity and no
// reindex can drag a row across the conversation after the fact. Rows with an empty/missing
// timestamp bucket together AFTER timestamped rows (bucket 1 vs 0) and keep their existing
// relative order via the tiebreak — they must not all jump to the front for lacking a
// timestamp.
S.CHRONOLOGICAL_ORDER_COLUMNS = [
  `CASE WHEN timestamp IS NULL OR timestamp = '' THEN 1 ELSE 0 END`,
  `timestamp`,
  `CASE WHEN order_key = '' THEN printf('%020d', message_index) ELSE order_key END`,
  `message_index`,
  `id`,
];

S.REINDEX_ORDER_BY = `${functions1.chronologicalOrderBy('ASC')}, message_uuid`;

// The laundering guard: the repair
// migration below re-bakes whatever `source_seq` holds into a canonical `0:` key — historically
// with no unit check, so a byte offset (up to millions) gets laundered as if it were a
// source ordinal. `_memdaOrdinalCeiling` gives the migration a plausible-ordinal ceiling for the
// session so it can refuse instead of laundering: the session's own cutover-checkpoint
// `nextSourceOrdinal` (+ slack, in case the migration races an in-flight import) when the memda
// conversation source is enrolled and its continuation is parseable; a static fallback otherwise
// (a fresh/legacy/pre-cutover session with no v2 checkpoint yet). This is a plausibility ceiling,
// not a hard session limit — false positives (a real ordinal above the ceiling) only cost a
// session a provisional key that a later pass can re-normalize once the checkpoint catches up.


S._laundryGuardWarnedSessions = new Set();
S._laundryGuardBlockedCount = 0;

S.__module.exports = {
  MAX_MUTATIONS,
  activateConversationSourceGeneration: functions3.activateConversationSourceGeneration,
  classifyConversationRowKind: functions1.classifyConversationRowKind,
  contentHashForMutation: functions1._contentHash,
  commitConversationDelta: functions3.commitConversationDelta,
  drainConversationReindexDebt: functions2.drainConversationReindexDebt,
  isChronologicalOrderKeyEnabled: functions1.isChronologicalOrderKeyEnabled,
  chronologicalOrderBy: functions1.chronologicalOrderBy,
  repairConversationOrderKeys: functions2.repairConversationOrderKeys,
  memdaLineageGroup: functions1.memdaLineageGroup,
  _reindexDense: functions1._reindexDense,
  seedConversationOrderKeyMigrationDebt: functions1.seedConversationOrderKeyMigrationDebt,
  _normalizedOrderKey: functions1._normalizedOrderKey,
  _memdaOrdinalCeiling: functions1._memdaOrdinalCeiling,
  orderKeyLaunderGuardBlockedCount: functions1._orderKeyLaunderGuardBlockedCount,
  _resetOrderKeyLaunderGuardBlockedCountForTest: functions1._resetOrderKeyLaunderGuardBlockedCountForTest,
};