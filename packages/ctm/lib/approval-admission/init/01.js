'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');
const SCHEMA_VERSION = 1;




{ const __split_t = require('../../approval-budget'); S.computeDeliveryBudget = __split_t.computeDeliveryBudget; }
{ const __split_t = require('../../approval-write-executor'); S.createApprovalWriteExecutor = __split_t.createApprovalWriteExecutor; }


S.MAX_LEASE_TTL_MS = S.computeDeliveryBudget().leaseTtlMs; // Derived, not a literal.
S.INTERACTION_KINDS = new Set(['approval', 'choice', 'composer', 'busy', 'unknown', 'invalid']);
S.CONFIDENCE = new Set(['exact', 'partial']);
S.OPTION_SCOPES = new Set(['once', 'conversation', 'project', 'future', 'deny', 'deny-future']);
S.ACTION_KINDS = new Set(['tool', 'command', 'network', 'mcp', 'edit', 'other']);
S.TRANSITION_RESULTS = new Set(['resolved', 'still_waiting', 'changed_unknown', 'unavailable']);
S.EVIDENCE_CODES = new Set([
  'provider_detected', 'provider_parsed', 'provider_composer', 'provider_unknown',
  'provider_contract_invalid', 'provider_parse_failed', 'provider_input_invalid',
]);

// A durable CTM rule must answer codex's Network prompt in codex's own
// durable vocabulary, not "y" forever. Flag OFF restores exact current behavior
// (declaredOptions emits only 'once'/'deny', as before this change).
S.DURABLE_ANSWER_ENABLED = process.env.CTM_APPROVAL_DURABLE_ANSWER !== '0';
// A user-created deny perm rule matching a codex
// Network(host) prompt gets a durable ANSWER too — codex's own "block this
// host in the future" option, when the prompt surfaced it. New raw
// process.env reads in this file must route through lib/env-flags (flag-lint
// owns this file's root) — DURABLE_ANSWER_ENABLED above predates that
// migration and is baseline-grandfathered; this flag is not, so it goes
// through boolFlag from the start.
S.DURABLE_DENY_ENABLED = require('../../env-flags').boolFlag('CTM_APPROVAL_DURABLE_DENY', true);
// The codex Bash-command lane gets its own durable-answer flag,
// independent of the Network lane's CTM_APPROVAL_DURABLE_ANSWER — flipping one
// off must not silently disable the other. OFF restores exact current
// behavior (no 'future' option surfaces for a Bash command prompt).
S.DURABLE_COMMAND_ANSWER_ENABLED = process.env.CTM_APPROVAL_DURABLE_COMMAND !== '0';
S.INTERACTION_FIELDS = new Set([
  'schemaVersion', 'providerId', 'kind', 'promptId', 'frameId',
  'observedAtMs', 'confidence', 'evidenceCodes', 'approval',
]);
S.APPROVAL_FIELDS = new Set([
  'actionKind', 'toolName', 'actionDigest', 'displayLabel',
  'options', 'selectedOptionIndex', 'transitionContract',
]);
S.OPTION_FIELDS = new Set(['scope', 'input', 'labelCode']);
S.INPUT_FIELDS = new Set(['bytes', 'requiresEnter']);
S.providerContexts = new WeakMap();
S.issuedLeaseRecords = new WeakMap();
S.approvalWriteMutexTokens = new WeakMap();
S.LEASE_BOUND_FIELDS = [
  'schemaVersion', 'leaseId', 'sessionIdHash', 'providerId', 'promptId',
  'frameId', 'optionIndex', 'inputDigest', 'issuedAtMs', 'expiresAtMs',
  'humanInputGeneration',
];

S.sessionWriteMutexes = new Map();

S.executeApprovalWrite = S.createApprovalWriteExecutor({
  consumeLease: functions1.consumeApprovalWriteLease,
  withWriteMutex: functions1.withApprovalWriteMutex,
  mutexTokenMatches: (token, key) => !!token && S.approvalWriteMutexTokens.get(token) === key,
});

S.__module.exports = {
  SCHEMA_VERSION,
  MAX_LEASE_TTL_MS: S.MAX_LEASE_TTL_MS,
  hash32: functions1.hash32,
  classifyProviderInteraction: functions1.classifyProviderInteraction,
  revalidateProviderInteraction: functions1.revalidateProviderInteraction,
  verifyProviderTransition: functions1.verifyProviderTransition,
  installProviderInteractionContract: functions1.installProviderInteractionContract,
  getProviderInteractionContext: functions1.getProviderInteractionContext,
  validateProviderInteraction: functions1.validateProviderInteraction,
  issueApprovalWriteLease: functions1.issueApprovalWriteLease,
  validateApprovalWriteLease: functions1.validateApprovalWriteLease,
  consumeApprovalWriteLease: functions1.consumeApprovalWriteLease,
  withApprovalWriteMutex: functions1.withApprovalWriteMutex,
  executeApprovalWrite: S.executeApprovalWrite,
  validateTransitionResult: functions1.validateTransitionResult,
  inputDigest: functions1.inputDigest,
};