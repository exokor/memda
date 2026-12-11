'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');




S.sessionTokenUsage = require('../../session-token-usage');
{ const __split_t = require('../../structured-capture'); S.STRUCTURED_META_VERSION = __split_t.STRUCTURED_META_VERSION; }
{ const __split_t = require('@memda/shared/conversation-admission'); S.MAX_REASONING_BYTES = __split_t.MAX_REASONING_BYTES; S.admitDurableText = __split_t.admitDurableText; S.classifyNativePart = __split_t.classifyNativePart; S.normalizeProvider = __split_t.normalizeProvider; S.stableKeyFor = __split_t.stableKeyFor; }
{ const __split_t = require('@memda/shared/conversation-provenance'); S.userRowKind = __split_t.userRowKind; }


S.PROJECTION_AUTHORITY = Object.freeze({
  PROVISIONAL_EXACT_EVENT: 0,
  CANONICAL_PROVIDER_PROJECTION: 1,
});

// Tool rows (calls, shell, patches, searches) are NOT conversation rows in
// any form: no activity line, no names, no counts; the
// the former activity_summary kind was purged by migration v27). They are
// still recognised here so they end a reasoning run without becoming text.
S.TOOL_METAKINDS = Object.freeze(new Set(['tool_call', 'shell', 'patch', 'web_search']));



S.__module.exports = {
  PROJECTION_AUTHORITY: S.PROJECTION_AUTHORITY,
  commitProviderAppend: functions1.commitProviderAppend,
  commitProviderSnapshot: functions1.commitProviderSnapshot,
  metadataPatchFromMessages: functions1.metadataPatchFromMessages,
  humanTurnIdForMessage: functions1.humanTurnIdForMessage,
  messageIdentity: functions1.messageIdentity,
  messagesToDurableItems: functions1.messagesToDurableItems,
  messagesToMutations: functions1.messagesToMutations,
  normalizeProjectionAuthority: functions1.normalizeProjectionAuthority,
  sourceCursorFingerprintV2: functions1.sourceCursorFingerprintV2,
  sourceCursorMatches: functions1.sourceCursorMatches,
  sourceEventKeyForMessage: functions1.sourceEventKeyForMessage,
  sourcePositionKey: functions1.sourcePositionKey,
};