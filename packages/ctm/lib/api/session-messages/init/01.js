'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');
const functions2 = require('../parts/02-functions');



// Landing-throughput shard: the session-messages API cluster moves out
// of server.js VERBATIM into this module behind the same configure(deps) seam as
// lib/api/setup-network.js. It registers NO routes -- the routes stay in
// lib/api/sessions.js, whose configure() call in server.js now receives
// sessionMessagesApi.apiSessionMessages / sessionMessagesApi.apiGenerateTitles.
// Each moved body is identical to server.js's declaration except for the `_deps.`
// prefix on every identifier that used to resolve to a server.js top-level binding
// proven by `node tools/move-only-check.js`.
//
// Injected deps, per function:
//   apiSessionMessages: SESSION_ID_RE, _RESPONSE_CONTRACT_RANGE_METRICS, _RESPONSE_CONTRACT_STATUS, _RESPONSE_HISTORY_TIMING, _buildConversationPageV4OffThread, _buildSessionMessagesPageResponseFromRowsOffThread, _convFailSoftEnabled, _focusConversationRecovery, _kickUiRowMissImport, _loadSessionMessageExclusionsOffThread, _peekSessionMessageExclusionsMemo, _queueConversationCatchUpIfNeeded, _readSessionCatalogProviderOffThread, _resolveCanonicalRowSources, _sessionHasCodexMessageSource, _sessionMessageRowsHwmOffThread, _sessionMessagesForegroundBreaker, _sessionRowsFreshnessForSource, _standupStatusText, _memdaHistoryHttpCorrelationFromUrl, dbModule, getSession
//   (the conversation-less-provider early return reads the catalog provider through that NEW
//    dep -- OFF the main thread, because a request-zone main-thread DB op trips main-db-census'
//    CTM_MAIN_DB_REQUEST_FORBIDDEN guard -- and the capability record from the inline
//    agent-capabilities require below.)
//   _computePromptMessagesFromFreshestSource: CTM_PROMPT_INDEX_RESOLVE_IN_WORKER, LARGE_SESSION_TAIL_READ_BYTES, _applySessionMessageExclusionsFromRows, _catchUpTranscriptStoreForSession, _computeUserPromptIndexOffThread, _loadSessionMessageExclusionsOffThread, _mergeSessionMessagesWithStreamTail, _messageIndexPromptSourceIds, _perfTracker, _promptRowsFreshness, _promptSummaryFromMessages, _resolveAllSessionFilesOffThread, _sessionHasCodexMessageSource, _sourceWithStreamTail, promptIdentityKey, streamEventToMessage
//   _apiRecentSessionsLegacy: CTM_RECENT_SERIALIZE_CACHE_ENABLED, HOSTNAME, _RECENT_SERIALIZE_CACHE_TTL_MS, _RECENT_SESSIONS_CACHE_TTL, _apiAgentSessionsFromDbRow, _controlSnapshot, _dedupeRecentSessionsByCanonicalId, _getCachedStarredSessionIds, _inRestoreStorm, _isProviderChildAgentRow, _isProviderChildSessionRow, _loadPersistedRecentSessionsCache, _mainTranscriptReads, _perfTracker, _recentSessionActivityMs, _recentSessionFromDbRow, _recentSessionRowsMapCache, _recentSessionsCache, _recentSessionsCacheTime, _recentSessionsPersistLoaded, _recentSessionsSerializedCache, _recentTranscriptPathsForRows, _scheduleRecentSessionsFullRescan, _scheduleRecentSessionsRebuild, _shouldIncludeDbOnlyRecentSession, _starredIdsCacheAt, dbModule, dbRowAgentSessionIds, maxUserMsgCount, remoteMachineCatalog, sessionEmpty
//   buildSessionSearchResponse: CTM_SEARCH_SEMANTIC_MIN_LEXICAL_RESULTS, SessionSearchUtils, _analysisFtsSearchRows, _apiAgentSessionsFromDbRow, _buildSearchSessionMap, _canonicalSearchSessionId, _dedupeSearchRows, _emptySessionSearchResponse, _groupMessageResults, _likeSearchMetadata, _loadSearchCorpusSessions, _mergeSearchSources, _primaryApiAgentSession, _scoreTranscriptEventFtsRows, _searchResultTitleFields, _searchSessionFtsCorpusOffThread, _semanticSessionSearch, _sessionCatalogForSearch, _sessionReferenceSearch, _sessionSearchPlan, _skippedSessionSearchSemanticStatus, dbRowAgentSessionIds, maxUserMsgCount, requestConversationImport
//   apiGenerateTitles: _readSessionCatalogOffThread, callClaudeAsync, cleanFirstMessage, dbModule, isCtmInternalSession, isHumanPromptCandidate, persistTitleStatus, titleGenerationFailureInfo
//
// Mutable module state is injected as GETTERS -- _recentSessionRowsMapCache, _recentSessionsCache, _recentSessionsCacheTime, _recentSessionsPersistLoaded, _recentSessionsSerializedCache, _starredIdsCacheAt.
// The two the moved bodies also ASSIGN to are injected as getter/setter pairs
// (_recentSessionsPersistLoaded, _recentSessionsSerializedCache), so the write reaches the same server.js
// binding instead of a copy frozen at configure() time.
//
// apiSessionMessages' five inline `require('./lib/...')` calls (the last one lives in its
// helper, `_settledEmptyPageForCatalog`) are rebased to the
// module's own static require('../...') (same precedent: injecting server.js's
// `require` is a loader-value transfer the public runtime closure guard refuses).
// That is the ONE deviation from a pure move-only diff; the checker reports it.
// The fifth is `require('../agent-capabilities')`; it sits behind a
// non-empty catalog provider, so a contract-2/3 request -- or a contract-4 one whose
// session has no provider -- never evaluates it.

S._deps = null;

// The bounded REPORT state for a failed catalog-provider read -- at most one warn per
// session id per process, and the Set itself is capped so a pathological id churn cannot grow it
// without bound. Declared AFTER apiSessionMessages on purpose: the conversation-read-contract test
// harness slices this module from `async function apiSessionMessages(` onward, so module state the
// early return reads must live inside that slice.
S._CATALOG_SETTLE_WARNED_SESSION_IDS = new Set();


// The owner contract.
// `owner` is either absent (today's answer) or `self` (only rows THIS host owns). Anything else is
// a client bug, never a query — both routes answer 400 { error: 'owner_invalid' }.
S.OWNER_FILTER_VALUES = Object.freeze(['', 'self']);

S.__module.exports = {
  configure: functions1.configure,
  apiSessionMessages: functions1.apiSessionMessages,
  // The conditional-read validator helpers,
  // exported for the pure-helper unit tests.
  sessionMessagesEtag: functions1.sessionMessagesEtag,
  ifNoneMatchMatches: functions1.ifNoneMatchMatches,
  _computePromptMessagesFromFreshestSource: functions1._computePromptMessagesFromFreshestSource,
  _apiRecentSessionsLegacy: functions1._apiRecentSessionsLegacy,
  applyOwnerFilterToSearchResults: functions1.applyOwnerFilterToSearchResults,
  buildSessionSearchResponse: functions2.buildSessionSearchResponse,
  catalogRowOwner: functions1.catalogRowOwner,
  normalizeOwnerFilter: functions1.normalizeOwnerFilter,
  apiGenerateTitles: functions2.apiGenerateTitles,
};