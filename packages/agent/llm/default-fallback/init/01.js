'use strict';
const S = require('../state');
const pclassify = require('../parts/01-classify');
const configFrom = require('../parts/02-config-from');



/**
 * Resilient default-provider client.
 *
 * `getDefaultClient()` historically resolved a SINGLE provider (the user's
 * `memda_provider`) and returned a bare client with no fallback — so if that
 * one provider was unreachable (e.g. an off-VPN gateway returning "fetch
 * failed"), every Memda surface that uses the default (chat, coding, skills,
 * background loops) failed outright, even when the user had another working
 * provider configured.
 *
 * This module wraps an ORDERED chain of provider clients:
 *   1. the user's chosen default,
 *   2. any other enabled+credentialed provider they've set up (e.g. deepseek),
 *   3. the local coding-agent CLIs (claude-cli, then codex-cli) when installed.
 *
 * Per call it retries transient failures on the current provider, then falls
 * through to the next candidate on connectivity/auth failures, and notifies
 * when it had to fall back (or when nothing was reachable). Genuine request
 * errors (bad request, content) are surfaced immediately rather than masked by
 * trying a different provider.
 *
 * The module is dependency-injected (no direct brain/network/child_process
 * coupling in the core logic) so it is unit-testable with fakes.
 */

{ const __split_t = require('../../provider-error'); S.classifyProviderError = __split_t.classifyProviderError; }
{ const __split_t = require('../../portkey'); S.portkeyRequestHeaders = __split_t.portkeyRequestHeaders; }

// Failure classes (from provider-error.js classifyProviderError) that are worth
// retrying on the SAME provider — they're usually transient.
S.TRANSIENT_CLASSES = new Set(['network', 'timeout', 'provider_unavailable', 'rate_limited']);
// Failure classes that mean "this provider can't serve the request right now" —
// fall through to the next candidate. auth_error is included (misconfigured /
// expired credential) but is NOT retried on the same provider; likewise
// quota_exceeded (depleted account/credits, e.g. DeepSeek "402 Insufficient
// Balance") and model_unavailable (the selected provider/model cannot serve)
// can't be fixed by retrying the same provider, but another candidate can serve.
// Anything else (invalid_request, content filter, unknown) is a real error we
// must surface.
S.FALLTHROUGH_CLASSES = new Set(['network', 'timeout', 'provider_unavailable', 'rate_limited', 'auth_error', 'auth_forbidden', 'quota_exceeded', 'model_unavailable']);

S._ENV_KEY_BY_TYPE = {
  anthropic: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  openai: ['OPENAI_API_KEY'],
  google: ['GOOGLE_API_KEY', 'GEMINI_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY'],
  moonshot: ['MOONSHOT_API_KEY'],
  zai: ['ZAI_API_KEY'],
};

S._CLI_BIN_BY_RUNTIME_TYPE = { 'claude-cli': 'claude', 'codex-cli': 'codex' };
S._CLI_LABEL_BY_RUNTIME_TYPE = { 'claude-cli': 'Claude CLI', 'codex-cli': 'Codex CLI' };

S.__module.exports = {
  makeResilientClient: pclassify.makeResilientClient,
  buildDefaultProviderChain: configFrom.buildDefaultProviderChain,
  isCliBinaryAvailable: pclassify.isCliBinaryAvailable,
  // The process-wide route-eligibility state, and the skip a scheduled loop returns for it.
  routeEligibilityState: pclassify.routeEligibilityState,
  noEligibleRouteSkip: pclassify.noEligibleRouteSkip,
  _internals: {
    classify: pclassify.classify,
    isTransientClass: pclassify.isTransientClass,
    noEligibleProvidersError: pclassify.noEligibleProvidersError,
    recordRouteEligibility: pclassify.recordRouteEligibility,
    _resetRouteEligibilityForTesting: pclassify._resetRouteEligibilityForTesting,
    shouldFallThroughClass: pclassify.shouldFallThroughClass,
    _configFromRow: configFrom._configFromRow,
    _hasEnvKey: configFrom._hasEnvKey,
    // The provider-type -> credential-env-var map _hasEnvKey reads. Exported so a fixture can
    // clear exactly the keys that decide whether an env-only provider candidate exists (the
    // seed reads the same map through routing-policy.js envCandidate).
    _ENV_KEY_BY_TYPE: S._ENV_KEY_BY_TYPE,
    TRANSIENT_CLASSES: S.TRANSIENT_CLASSES,
    FALLTHROUGH_CLASSES: S.FALLTHROUGH_CLASSES,
  },
};