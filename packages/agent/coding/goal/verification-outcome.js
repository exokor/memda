'use strict';

function executedFailedCheck(check) {
  return Boolean(check
    && typeof check.checkId === 'string' && check.checkId.length > 0
    && Array.isArray(check.requirementIds) && check.requirementIds.length > 0
    && check.status === 'failed'
    && typeof check.command === 'string' && check.command.length > 0
    && typeof check.projectRoot === 'string' && check.projectRoot.length > 0
    && Number.isSafeInteger(check.exitCode) && check.exitCode !== 0
    && typeof check.outputDigest === 'string' && /^[0-9a-f]{64}$/.test(check.outputDigest)
    && typeof check.timestamp === 'string' && Number.isFinite(new Date(check.timestamp).getTime())
    && typeof check.resultRef === 'string' && check.resultRef.length > 0);
}

function executedPassedCheck(check) {
  return Boolean(check
    && typeof check.checkId === 'string' && check.checkId.length > 0
    && Array.isArray(check.requirementIds) && check.requirementIds.length > 0
    && check.status === 'passed'
    && typeof check.command === 'string' && check.command.length > 0
    && typeof check.projectRoot === 'string' && check.projectRoot.length > 0
    && check.exitCode === 0
    && typeof check.outputDigest === 'string' && /^[0-9a-f]{64}$/.test(check.outputDigest)
    && typeof check.timestamp === 'string' && Number.isFinite(new Date(check.timestamp).getTime())
    && typeof check.resultRef === 'string' && check.resultRef.length > 0);
}

// "no verifier exists for this project" — NOT a failure. The harness found
// no safe verification command to run; the model did not concede anything.
function noVerifier(detail = '') {
  return {
    outcome: 'delivered_unverified',
    reason: 'no_verifier',
    pass: true,
    notApplicable: false,
    unverified: true,
    detail: detail || 'Not verified — no verification command was found for the changed files.',
    failedCheck: null,
  };
}

// Verification evidence exists but is corrupt/unbound/untrustworthy — this
// IS a failure: something claims to have verified but the claim can't be
// trusted.
function evidenceUnusable(detail = '') {
  return {
    outcome: 'blocked',
    reason: 'verification_evidence_unusable',
    pass: false,
    notApplicable: false,
    unverified: false,
    detail: detail || 'Blocked: required verification evidence is unusable.',
    failedCheck: null,
  };
}

// Deprecated alias — kept so no caller breaks in this commit.
const unavailable = evidenceUnusable;

function projectVerificationOutcome({ verification, applicability = null } = {}) {
  if (!verification || typeof verification !== 'object') {
    return evidenceUnusable('Blocked: required verification evidence is unavailable.');
  }
  const checks = Array.isArray(verification.checks) ? verification.checks : [];
  if (verification.status === 'failed') {
    if (!verification.planId || !Number.isSafeInteger(verification.workspaceRevision)) {
      return evidenceUnusable('Blocked: verification failure is not bound to a plan and workspace revision.');
    }
    const failedCheck = checks.find(executedFailedCheck) || null;
    if (!failedCheck) return evidenceUnusable('Blocked: verification has no persisted executed failure fact.');
    return {
      outcome: 'failed',
      reason: 'verification_failed',
      pass: false,
      notApplicable: false,
      detail: `Verification failed: ${failedCheck.command} exited ${failedCheck.exitCode}.`,
      failedCheck,
    };
  }
  if (verification.status === 'passed') {
    if (verification.required !== true || !verification.planId
      || !Number.isSafeInteger(verification.workspaceRevision)
      || checks.length === 0 || !checks.every(executedPassedCheck)) {
      return evidenceUnusable('Blocked: verification pass has no persisted executed pass facts.');
    }
    return {
      outcome: 'completed',
      reason: 'verified',
      pass: true,
      notApplicable: false,
      detail: 'Required verification passed.',
      failedCheck: null,
    };
  }
  if (verification.status === 'not_run'
    && verification.required === false
    && verification.reason === 'not_required') {
    return {
      outcome: 'delivered_unverified',
      reason: 'not_required',
      pass: true,
      notApplicable: true,
      detail: applicability?.detail || 'Artifact checked. No code test was required.',
      failedCheck: null,
    };
  }
  if (verification.status === 'not_run'
    && verification.reason === 'no_safe_verifier') {
    return noVerifier();
  }
  return evidenceUnusable();
}

module.exports = {
  projectVerificationOutcome,
  noVerifier,
  evidenceUnusable,
  unavailable,
};
