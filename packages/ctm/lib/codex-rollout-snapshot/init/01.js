'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');
const CONTENT_SEAM_TEXT = '↓ live view continues below';
const SEAM_STALE_TEXT = '⟳ history catching up — older rows may be missing · full transcript in Conversation';
const SEAM_NEWER_TRANSCRIPT_MARKER = '⟳ history from';




{ const __split_t = require('../../codex-transcript-pager'); S.looksLikeCodexTranscriptPagerSnapshot = __split_t.looksLikeCodexTranscriptPagerSnapshot; }
{ const __split_t = require('../../seam-content-match'); S.findDistinctiveSeamMatch = __split_t.findDistinctiveSeamMatch; S.normalizedSeamLines = __split_t.normalizedSeamLines; }
{ const __split_t = require('../../durable-snapshot-freshness'); S.ageLabel = __split_t.ageLabel; }




// Truth marker: resume transcript file newer than this seed's composedAt. Never a recompose.

// Any dim-wrapped seam line (`seamLine` below); restricted to known marker substrings.


S.__module.exports = {
  CONTENT_SEAM_TEXT,
  SEAM_STALE_TEXT,
  SEAM_NEWER_TRANSCRIPT_MARKER,
  SEAM_NEWER_TRANSCRIPT_TEXT: functions1.SEAM_NEWER_TRANSCRIPT_TEXT,
  markSeamNewerTranscript: functions1.markSeamNewerTranscript,
  composeCodexHistorySnapshot: functions1.composeCodexHistorySnapshot,
  codexViewportLooksSettled: functions1.codexViewportLooksSettled,
  capHistoryAnsiLines: functions1.capHistoryAnsiLines,
  viewportEntersAltScreen: functions1.viewportEntersAltScreen,
  shouldSuppressMidTurnRestore: functions1.shouldSuppressMidTurnRestore,
  cachedSnapshotServeDecision: functions1.cachedSnapshotServeDecision,
  durableScrollbackSeedDecision: functions1.durableScrollbackSeedDecision,
  frameOwnedCacheReplayDecision: functions1.frameOwnedCacheReplayDecision,
  liveRolloutSnapshotComposeDecision: functions1.liveRolloutSnapshotComposeDecision,
  snapshotScrollbackFingerprint: functions1.snapshotScrollbackFingerprint,
  // exported for tests
  _internal: {
    stripAnsi: functions1.stripAnsi,
    normalizeLine: functions1.normalizeLine,
    normalizeRenderedText: functions1.normalizeRenderedText,
    splitLines: functions1.splitLines,
    seamLine: functions1.seamLine,
    trimHistoryAtViewportSuffix: functions1.trimHistoryAtViewportSuffix,
    trimHistoryAtGridSuffix: functions1.trimHistoryAtGridSuffix,
  },
};