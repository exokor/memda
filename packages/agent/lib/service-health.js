'use strict';

// Thin re-export — the dependency-status surface lives in lib/health.js.
// Kept so existing requirers (api-memda.js, tests) do not move; delete once they do.
const health = require('./health');

module.exports = {
  buildServiceHealth: health.buildServiceHealth,
  isStickyProviderIssue: health.isStickyProviderIssue,
  normalizedProviderIssue: health.normalizedProviderIssue,
  providerStatusMatchesIssue: health.providerStatusMatchesIssue,
  skillNameFromAlert: health.skillNameFromAlert,
  TRANSIENT_PROVIDER_ISSUE_MAX_AGE_MS: health.TRANSIENT_PROVIDER_ISSUE_MAX_AGE_MS,
};
