'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');




S.transcriptSource = require('../../transcript-source');

{ const __split_t = require('../../conversation-source-registry'); S.ensureConversationKernelTables = __split_t.ensureConversationKernelTables; S.enrollConversationSource = __split_t.enrollConversationSource; S.historySourceSupport = __split_t.historySourceSupport; S.providerAdapterKind = __split_t.providerAdapterKind; S.observeConversationSourceMember = __split_t.observeConversationSourceMember; }

// A `transcript_files` row wedged in status='error' used to be invisible to
// this audit — the drain above only walks `session_message_rows`, so a file
// that never durably ingests anything (the wedged-memda defect)
// never produces a row to check. Surface these directly from
// transcript_files instead. Bounded to a reasonable page so a large backlog
// can't blow up the diagnostics payload; callers needing the full set can
// query transcript_files directly.


// A `conversation_sources` row can be
// deliberately paused (adapter flag off — see assertConversationIngestionEnabled)
// or paused by a transient guard that never resumed. Either way, a source stuck
// paused for a long time is silently not ingesting; surface it once it has been
// paused longer than the tolerance below rather than only while it is fresh
// (a brief pause during a flag flip is not a finding).
S.PAUSED_SOURCE_STALE_MS = 10 * 60 * 1000;


S.__module.exports = { drainConversationIntegrityAudit: functions1.drainConversationIntegrityAudit, readConversationIntegrityAuditSummary: functions1.readConversationIntegrityAuditSummary };