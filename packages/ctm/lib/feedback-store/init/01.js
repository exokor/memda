'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');





{ const __split_t = require('../../feedback-conversation-context-v2'); S.loadV2FeedbackMessages = __split_t.loadV2FeedbackMessages; }
S.VALID_TYPES = new Set(['bug', 'confusing_ux', 'wrong_answer', 'feature_request', 'performance', 'crash', 'other']);
S.VALID_SEVERITIES = new Set(['low', 'medium', 'high', 'blocking']);
S.VALID_CONSENT = new Set(['maintainer_report', 'diagnostic_bundle', 'local_only', 'local_memda', 'anonymous_aggregate']);
S.VALID_STATUS = new Set(['draft', 'triaging', 'needs_clarification', 'actionable', 'evidence_ready', 'submitted', 'closed']);
S.VALID_INCLUDE = new Set(['suggested', 'included', 'excluded']);
S.feedbackSchemaReady = new WeakSet();

// feedback_* is base-resident (lib/db-domains.js BASE_RESIDENT_TABLES) — the `db` handle
// callers pass in (db.getDb() on main, the db-owner worker's own base handle) is always
// correct for it. But this store ALSO reads ctm_sessions/agent_sessions to enrich a report
// with session context, and those are core-domain: once a domain has flipped they physically
// live in core.db, not whatever base file `db` points to.
//
// This used to be a lazy `require('../db')` here. That comment was
// stale even before this change — db.js DOES require this module (_bootEnsuresCatalog calls
// ensureFeedbackSchema), which made the pair a two-node cycle once db.js entered
// dependency-lint's cycleScope (lazy require avoids Node's load-order partial-exports
// pitfall, not a static cycle — a text scan sees both require() calls regardless of
// timing). registerDbModule() inverts this direction: db.js registers itself here (at the
// one place it already requires this module) instead of this module reaching back into
// db.js, which leaves the edge one-directional.
S._dbModule = null;

S.__module.exports = {
  ensureFeedbackSchema: functions1.ensureFeedbackSchema,
  createFeedbackDraft: functions1.createFeedbackDraft,
  updateFeedback: functions1.updateFeedback,
  getFeedback: functions1.getFeedback,
  addAttachment: functions1.addAttachment,
  removeAttachment: functions1.removeAttachment,
  refreshContextItems: functions1.refreshContextItems,
  updateContextItems: functions1.updateContextItems,
  triageFeedback: functions1.triageFeedback,
  appendClarification: functions1.appendClarification,
  submitFeedback: functions1.submitFeedback,
  buildMemdaPayload: functions1.buildMemdaPayload,
  buildRemotePayload: functions1.buildRemotePayload,
  markMemdaResult: functions1.markMemdaResult,
  markRemoteResult: functions1.markRemoteResult,
  registerDbModule: functions1.registerDbModule,
  _private: {
    pickSessionFacts: functions1.pickSessionFacts,
    evidenceManifest: functions1.evidenceManifest,
    normalizeConsent: functions1.normalizeConsent,
    cleanText: functions1.cleanText,
  },
};