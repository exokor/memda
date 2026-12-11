'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');
const CANONICAL_EVENT_TYPE = 'canonical_ui_event';
const SCHEMA_VERSION = 2;




{ const __split_t = require('../../agent-native-event-normalizer'); S.translateProviderRecord = __split_t.translateProviderRecord; }
{ const __split_t = require('../../owner-mutation-disposition'); S.dispatchOwnerMutation = __split_t.dispatchOwnerMutation; S.isPromiseLike = __split_t.isPromiseLike; }

// Renamed from 'agent_ui_event'.
// The old literal collided with db.js's `_RUNTIME_EVENT_DROP_PATTERN` (/agent_ui/), which
// dropped EVERY canonical UI event — including input.confirmed — before it ever reached
// durable storage; replay then had nothing to read back. db.js still drops
// 'canonical_ui_event' the same way by default (the pattern was extended to match this new
// name too) EXCEPT for the narrow input.accepted/delivered/confirmed/failed allowlist added
// alongside this rename — see db.js `_canonicalInputStatusType`.





S.configuredSessionCacheCap = Number(process.env.CTM_AGENT_WEB_SESSION_CACHE_CAP);
S.MAX_CACHED_SESSIONS = Number.isFinite(S.configuredSessionCacheCap) && S.configuredSessionCacheCap > 0
  ? Math.max(16, Math.min(2000, Math.floor(S.configuredSessionCacheCap)))
  : 200;

S._sequenceBySession = new Map();
S._eventBySession = new Map();
S._pendingCanonicalRetries = new Map();
S._reportedSequenceGaps = new Set();

// While the owner
// worker is degraded, a sequence-gap diagnostic must NOT dispatch another owner
// mutation — that is the feedback edge that turned canonical-write
// failures into an equal number of PAIRED addSessionDiagnostic failures (the diagnostic
// write fed the very queue it was diagnosing). Injected from server.js so this
// module has no direct dependency on db-owner-worker-client.js or a global.
// Defaults keep every existing caller (and every test in this file) dispatching
// exactly as before.
S._isOwnerDegraded = () => false;
S._diagnosticFallback = null;

S._CANONICAL_EVENT_TYPE_CLEANED = functions1._cleanType(CANONICAL_EVENT_TYPE);

S._INPUT_STATUS_TYPES = ['input.accepted', 'input.delivered', 'input.confirmed', 'input.failed'];

S.__module.exports = {
  CANONICAL_EVENT_TYPE,
  SCHEMA_VERSION,
  canonicalizeStreamEvent: functions1.canonicalizeStreamEvent,
  buildStreamInitPayload: functions1.buildStreamInitPayload,
  canonicalizeProviderRecords: functions1.canonicalizeProviderRecords,
  canonicalizeRuntimeEvent: functions1.canonicalizeRuntimeEvent,
  normalizeClientMessageId: functions1.normalizeClientMessageId,
  hydrateCanonicalEventCache: functions1.hydrateCanonicalEventCache,
  recordCanonicalEvent: functions1.recordCanonicalEvent,
  replayCanonicalEvents: functions1.replayCanonicalEvents,
  forgetSession: functions1.forgetSession,
  hasSessionCache: functions1.hasSessionCache,
  getCacheStats: functions1.getCacheStats,
  resetSequenceCache: functions1.resetSequenceCache,
  configureDegradedDiagnostics: functions1.configureDegradedDiagnostics,
};