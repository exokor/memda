'use strict';
/**
 * Per-skill model fallback chain.
 *
 * Borrowed from OpenClaw's runAgentHarnessAttemptWithFallback
 * (selection.ts:172-208) which retries an attempt against the next
 * candidate when the current one fails. OpenClaw's "candidates" are
 * harnesses; Memda's adaptation here is "candidate models" within a
 * single harness — different model on the same Claude API path.
 *
 * Use case: Haiku non-transient failure (refused, output too short) →
 * automatically retry with Sonnet. Without this, the skill goes into
 * exponential backoff for what may have been a model-specific issue.
 *
 * Per-skill candidates can come from:
 *   1. opts.model_candidates (caller override)
 *   2. skill.trigger_config.model_candidates (DB row)
 *   3. SKILL.md frontmatter (loaderSkill.meta.model_candidates)
 *   4. [opts.model || skill-role model] — single-element fallback
 *
 * Retry semantics:
 *   - Each model attempt internally goes through llm/retry.js for
 *     transient failures (429, 5xx, etc.)
 *   - On non-transient failure, advance to next candidate
 *   - All attempts captured in returned `attempts` array
 *   - Throws the last error if all candidates fail
 *
 */

let telemetry;
try {
  telemetry = require('../telemetry');
} catch {
  /* expected: require('../telemetry') throws MODULE_NOT_FOUND when this module is loaded
     from a packaged skill copy without the telemetry module. The no-op `track` assigned
     here is the explicit fallback, so every telemetry.track call below is still safe. */
  telemetry = { track() {} };
}
const { getDefaultProviderType } = require('../llm/client');
const { resolveRoleModel } = require('../llm/model-roles');
const { classifyProviderError } = require('../llm/provider-error');
const { recordProviderHealthStatus } = require('../llm/provider-health-state');
const { skillTelemetryName } = require('./skill-ownership');
// tagDispatch() validates dispatch_source against
// dispatch/source-registry.js instead of trusting the caller's raw string.
const { tagDispatch } = require('../dispatch/source-registry');

function _recordSkillProviderHealth(status, opts = {}) {
  try {
    recordProviderHealthStatus(status, opts.brain ? { brain: opts.brain } : {});
  } catch {
    /* expected: recordProviderHealthStatus writes to the brain DB and throws SQLITE_BUSY /
       "db not open" when called from a skill subprocess with no brain handle. Health state
       is an observability side-channel: the fallback chain's own attempt/lastError result
       is what the caller receives, and it is unchanged by a missing health row. */
  }
}

function _resolveCandidates(skill, opts) {
  if (Array.isArray(opts?.model_candidates) && opts.model_candidates.length) {
    return opts.model_candidates;
  }

  // Skill DB row's trigger_config
  if (skill?.trigger_config) {
    try {
      const cfg = JSON.parse(skill.trigger_config);
      if (Array.isArray(cfg.model_candidates) && cfg.model_candidates.length) {
        return cfg.model_candidates;
      }
    } catch {
      /* expected: JSON.parse throws when a skill row's trigger_config holds legacy
         non-JSON text. Candidate resolution has two more sources below (SKILL.md
         frontmatter, then the single default model), so the caller still gets a
         non-empty candidate list. */
    }
  }

  // SKILL.md frontmatter — try the loader if available
  try {
    const { findSkill } = require('./skill-loader');
    const loaderSkill = skill?.name ? findSkill(skill.name) : null;
    if (loaderSkill) {
      // model_policy is the structured form.
      // Prefer it over the legacy meta.model_candidates array.
      if (loaderSkill.model_policy) {
        const policy = loaderSkill.model_policy;
        const list = [];
        if (typeof policy.primary === 'string') list.push(policy.primary);
        if (typeof policy.fallback === 'string') list.push(policy.fallback);
        else if (Array.isArray(policy.fallback)) list.push(...policy.fallback);
        if (list.length > 0) return list;
      }
      if (Array.isArray(loaderSkill.meta?.model_candidates)) {
        return loaderSkill.meta.model_candidates;
      }
    }
  } catch {
    /* expected: the skill-loader require or its SKILL.md read/parse throws when the loader
       module is absent from a packaged copy or the frontmatter is malformed. The
       single-model resolution immediately below is the declared last resort, so this
       function still returns a candidate list. */
  }

  // Single-model fallback (no chain)
  return [resolveRoleModel(opts?.brain || require('../lib/brain-events').brainProxy, { task: 'skill', model: opts?.model }).model];
}

/**
 * Run a skill, falling back through a list of model candidates on
 * non-transient failure.
 *
 * @param {Object} skill - skill row
 * @param {Object} [opts] - same as runSkill, plus optional model_candidates
 * @param {Function} [opts._runner] - injectable runner for tests
 * @returns {Promise<Object>} run result, with `attempts` populated
 */
async function runSkillWithFallback(skill, opts = {}) {
  const candidates = _resolveCandidates(skill, opts);
  const attempts = [];
  let lastError = null;

  for (let i = 0; i < candidates.length; i++) {
    const model = candidates[i];
    const attemptOpts = Object.assign({}, opts, { model });
    const providerType = opts.provider || opts.providerType || getDefaultProviderType();
    try {
      const runner = opts._runner || (await _defaultRunner());
      const result = await runner(skill, attemptOpts);
      attempts.push({ model, status: 'success' });
      _recordSkillProviderHealth({
        provider: providerType,
        model,
        ok: true,
        source: 'skill-runner',
        diagnostics: {
          skill: skill?.name || '',
          attempt_index: i,
          total_attempts: candidates.length,
        },
      }, opts);
      if (candidates.length > 1 || i > 0) {
        try {
          telemetry.track('skill_fallback_attempt', {
            skill: skillTelemetryName(skill),
            model,
            status: 'success',
            attempt_index: i,
            total_attempts: candidates.length,
            dispatch_source: tagDispatch(opts.dispatch_source),
          });
        } catch {
          /* expected: telemetry.track throws when the telemetry DB is locked. This attempt
             ALREADY succeeded — the successful result is returned on the next line and the
             `attempts` array records the same fact for the caller; only the metric is lost. */
        }
      }
      return Object.assign({}, result, { attempts });
    } catch (err) {
      lastError = err;
      const providerError = classifyProviderError(err, {
        provider: providerType,
        model,
      });
      attempts.push({ model, status: 'failure', error: err.message, error_type: providerError.type });
      _recordSkillProviderHealth({
        provider: providerError.provider || providerType,
        model: providerError.model || model,
        ok: false,
        source: 'skill-runner',
        error_type: providerError.type,
        error: providerError.rawMessage || err.message || '',
        latency_ms: null,
        diagnostics: {
          skill: skill?.name || '',
          attempt_index: i,
          total_attempts: candidates.length,
        },
      }, opts);
      try {
        telemetry.track('skill_fallback_attempt', {
          skill: skillTelemetryName(skill),
          model,
          status: 'failure',
          error: String(err.message || '').slice(0, 300),
          error_type: providerError.type,
          attempt_index: i,
          total_attempts: candidates.length,
          dispatch_source: tagDispatch(opts.dispatch_source),
        });
      } catch {
        /* expected: telemetry.track throws when the telemetry DB is locked. The provider
           failure it describes is already retained in `lastError` and pushed onto
           `attempts`, both of which the caller sees (or is thrown at the end of the chain),
           so letting a metrics write abort the fallback loop would lose a real retry. */
      }
      // Continue to next candidate, unless this was the last
    }
  }

  // All candidates failed
  const err = new Error(
    `All ${candidates.length} model candidate(s) failed for skill "${skill?.name || 'unknown'}". `
    + `Last error: ${lastError?.message || 'unknown'}`
  );
  err.attempts = attempts;
  err.cause = lastError;
  throw err;
}

let _cachedRunner = null;
async function _defaultRunner() {
  if (_cachedRunner) return _cachedRunner;
  const { runSkill } = require('./skill-executor');
  _cachedRunner = runSkill;
  return _cachedRunner;
}

module.exports = {
  runSkillWithFallback,
  _resolveCandidates, // exported for tests
};
