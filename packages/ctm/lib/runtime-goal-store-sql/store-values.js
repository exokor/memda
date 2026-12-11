'use strict';

// Immutable status/enum/field tables shared by the store and its helpers.

const TERMINAL_STATUSES = new Set(['completed', 'cancelled']);
const OPEN_STATUSES = new Set(['active', 'paused', 'blocked']);
const GOAL_STATUSES = new Set([...OPEN_STATUSES, ...TERMINAL_STATUSES]);
const ACTIVE_LEASE_RELEASE_PHASES = new Set(['waiting_approval', 'waiting_input', 'continuing']);
const ATTEMPT_STATUSES = new Set(['running', 'finished', 'failed', 'interrupted']);
const VERIFICATION_STATUSES = new Set(['not_run', 'passed', 'failed']);
const LEASE_SCOPED_OPERATIONS = new Set([
  'renewLease', 'startAttempt', 'finishAttempt', 'appendEvidence', 'recordVerification',
  'recordEvaluation', 'applyControllerDecision', 'recoverExpiredAttempt', 'transitionGoal',
]);

const EXTERNAL_INTERACTION_TERMINAL = new Set(['resolved', 'cancelled', 'expired']);
const EXTERNAL_INTERACTION_KINDS = new Set(['question', 'approval', 'external_auth', 'pending_origin_consent']);
const EXTERNAL_INTERACTION_ACTIONS = Object.freeze({
  question: new Set(['answer', 'cancel']),
  approval: new Set(['approve', 'deny', 'cancel']),
  external_auth: new Set(['take_control', 'hand_back', 'retry', 'paste', 'upload', 'cancel']),
  pending_origin_consent: new Set(['approve', 'cancel']),
});
const EXTERNAL_AUTH_RECOVERY_ACTIONS = new Set(['take_control', 'hand_back', 'retry', 'paste', 'upload']);
const SENSITIVE_INTERACTION_FIELD = /authorization|bearer|cookie|password|secret/;
const SENSITIVE_INTERACTION_TOKEN_FIELD = /^(?:(?:access|refresh|id|auth|api|session|oauth|csrf)?token(?:value)?)$/;
const SENSITIVE_INTERACTION_EXACT_FIELDS = new Set([
  'apikey', 'credentials', 'mfacode', 'onetimecode', 'passcode', 'captcharesponse', 'privatekey',
]);
const SENSITIVE_INTERACTION_TEXT = /(?:-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE KEY-----|\bbearer\s+\S+|\b(?:cookie|password|api[\s_-]*key|mfa[\s_-]*code|one[\s_-]*time[\s_-]*code|passcode|captcha(?:[\s_-]*response)?|private[\s_-]*key)\b\s*(?::|=|\bis\b)\s*\S+)/i;
const BROWSER_INTERACTION_FIELDS = new Set([
  'contextId', 'pageId', 'navigationEpoch', 'leaseGeneration', 'authCycleId', 'mode', 'controlOwner', 'requiredCapability', 'grantedOrigin',
  'pendingRequestDigest',
]);
const COMPLETION_INTERACTION_FIELDS = new Set([
  'mode', 'retryOperationRef', 'operationName', 'argsDigest', 'predicate', 'deadlineAt', 'deadlineAtMs',
]);
const BROWSER_MODES = new Set(['managed', 'external_attachment', 'connector_api']);
const BROWSER_CONTROL_OWNERS = new Set(['agent', 'user', 'none']);
const BROWSER_CAPABILITIES = new Set(['origin_read', 'origin_interact', 'download', 'upload']);
const QUESTION_FIELDS = new Set(['question', 'header', 'options', 'multiple', 'preview']);
const QUESTION_OPTION_FIELDS = new Set(['label', 'description', 'preview']);
const QUESTION_PREVIEW_FIELDS = new Set(['type', 'title', 'content', 'path', 'mimeType']);
const QUESTION_PREVIEW_TYPES = new Set(['markdown', 'html', 'image', 'pdf_page']);
const CONTINUATION_FIELDS = new Set(['operationName', 'args', 'argsDigest', 'retryOperationRef', 'callIdentity']);
const CONTINUATION_IDENTITY_FIELDS = new Set(['providerTurnId', 'toolCallId']);
const HOST_RESOLUTION = Symbol('host-resolved external interaction');
const EXTERNAL_INTERACTION_ACTION_STATES = new Set([
  'requested', 'pending_origin_consent', 'agent_operating', 'waiting_user_auth',
  'user_operating_sensitive', 'auth_candidate', 'pending',
]);
const MAX_PROTECTED_FALLBACK_BYTES = 2 * 1024 * 1024;

module.exports = {
  ACTIVE_LEASE_RELEASE_PHASES,
  ATTEMPT_STATUSES,
  BROWSER_CAPABILITIES,
  BROWSER_CONTROL_OWNERS,
  BROWSER_INTERACTION_FIELDS,
  BROWSER_MODES,
  COMPLETION_INTERACTION_FIELDS,
  CONTINUATION_FIELDS,
  CONTINUATION_IDENTITY_FIELDS,
  EXTERNAL_AUTH_RECOVERY_ACTIONS,
  EXTERNAL_INTERACTION_ACTIONS,
  EXTERNAL_INTERACTION_ACTION_STATES,
  EXTERNAL_INTERACTION_KINDS,
  EXTERNAL_INTERACTION_TERMINAL,
  GOAL_STATUSES,
  HOST_RESOLUTION,
  LEASE_SCOPED_OPERATIONS,
  MAX_PROTECTED_FALLBACK_BYTES,
  OPEN_STATUSES,
  QUESTION_FIELDS,
  QUESTION_OPTION_FIELDS,
  QUESTION_PREVIEW_FIELDS,
  QUESTION_PREVIEW_TYPES,
  SENSITIVE_INTERACTION_EXACT_FIELDS,
  SENSITIVE_INTERACTION_FIELD,
  SENSITIVE_INTERACTION_TEXT,
  SENSITIVE_INTERACTION_TOKEN_FIELD,
  TERMINAL_STATUSES,
  VERIFICATION_STATUSES,
};
