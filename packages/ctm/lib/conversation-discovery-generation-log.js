'use strict';

// Pulled
// out of api-prompts.js's _ensureConversationDiscovery to keep that file under its
// file-size-lint ceiling — this is pure aggregation/formatting with no DB access, so it belongs
// in lib/ rather than inline.
//
// buildDiscoveryGenerationAggregate() turns one discovery pass's qualifying `candidates` (the
// array _conversationImportCandidates returns — already filtered to entries that DO qualify;
// every skipped file hit `continue` and was never pushed, see the `reason`/`priority`
// assignment right before that function's `push`) into the exact
// {event:"conversation-discovery-generation", ...} shape both the log line and
// runIncrementalConversationImport's return value carry, so a re-stepping-churn regression like
// the one this module was extracted to fix shows up in the log directly instead of only as elevated CPU/writer time
// discovered after the fact.

function buildDiscoveryGenerationAggregate({
  candidates, generation, lapComplete, pageTruncated, incomplete, lastScanAt, normalizeProvider,
}) {
  const byReason = {};
  const byProvider = {};
  for (const cand of candidates) {
    const reasonKey = String(cand.reason || 'unknown');
    byReason[reasonKey] = (byReason[reasonKey] || 0) + 1;
    const providerKey = normalizeProvider(cand.projectEntry || '', cand.filePath || '');
    byProvider[providerKey] = (byProvider[providerKey] || 0) + 1;
  }
  return {
    event: 'conversation-discovery-generation',
    generation,
    total: candidates.length,
    byReason,
    byProvider,
    lapComplete,
    pageTruncated,
    incomplete: !!incomplete,
    lastScanAt,
  };
}

// Throttle: at most one log line per DISCOVERY_GENERATION_LOG_INTERVAL_MS — a busy corpus can
// build many generations per minute and the point of this line is a periodic pulse of "what is
// discovery finding and why", not a per-generation firehose. State lives here (not in
// api-prompts.js) so the caller's call site stays a one-line `if`.
const DISCOVERY_GENERATION_LOG_INTERVAL_MS = 30_000;
let _lastLoggedAtMs = 0;

function shouldLogDiscoveryGeneration(nowMs) {
  if (Number(nowMs) - _lastLoggedAtMs < DISCOVERY_GENERATION_LOG_INTERVAL_MS) return false;
  _lastLoggedAtMs = Number(nowMs);
  return true;
}

function resetDiscoveryGenerationLogStateForTest() {
  _lastLoggedAtMs = 0;
}

module.exports = {
  buildDiscoveryGenerationAggregate,
  shouldLogDiscoveryGeneration,
  resetDiscoveryGenerationLogStateForTest,
};
