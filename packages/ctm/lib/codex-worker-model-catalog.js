'use strict';

// A routed Codex worker whose `responses` face resolves to
// chat-translate gets a ONE-MODEL Codex catalog file, passed on argv as
// `-c model_catalog_json="<abs path>"`. Codex's unknown-slug fallback carries
// `apply_patch_tool_type: None` and a bytes truncation policy, so apply_patch is never
// registered and long outputs truncate differently. The catalog replaces
// that fallback with the standard direct-tool profile. Passthrough routes and native
// lanes get nothing: a catalog there would replace Codex's bundled metadata.
//
// The catalog's
// LIMITS are no longer constants here. `context_window`/`max_context_window` come from the
// resolved route's deployment profile (routed-model-profile.js), and `auto_compact_token_limit`
// is that profile's `compactAt` (min of the worker-context-policy value and 90% of the window),
// so a worker and a lead on the same route carry the SAME window. A route with an unknown
// context is refused (model_context_unknown) BEFORE any file is written (fail closed).
//
// The vendored base instructions are a verbatim copy of openai/codex
// codex-rs/models-manager/prompt.md at commit 322bbf4d848 (Apache-2.0) — the exact prompt
// Codex's unknown-slug fallback already sends today — vendored at
// lib/codex-worker-base-instructions.md. It is never edited here;
// tests/codex-worker-model-catalog.test.js pins its sha256 so a re-vendor is an explicit,
// reviewed commit. The entry needs instructions or Codex hard-errors at startup
// with "missing both `base_instructions` and `model_messages.instructions_template`"
// (probed).
//
// main-thread-lint: this module must not do a module-level SYNC read (a synchronously-blocking
// fs API on the server's main thread). The file is read lazily and once, through the async
// loader below, and only on a lane that actually writes a catalog (non-catalog lanes return
// before ever calling it). On failure the cache is cleared and the rejection rethrown, so a
// transient read error is never memoized.

const fs = require('fs');
const path = require('path');

const { selectUpstream } = require('./model-proxy/routes');
// The routed catalog's compaction threshold is the worker-context-policy
// value (244,800 today) fed through the profile as `compactAt`. Same pure module the argv
// diet reads, so the catalog and the argv cannot drift.
const { workerCompactionArgs } = require('./worker-context-policy');
// The ONE profile projection, shared with the lead path (harness-model-profile.js).
// This module is required BY harness-model-profile; it must not require it back (no cycle).
const { resolveRoutedModelProfile } = require('./routed-model-profile');

const BASE_INSTRUCTIONS_PATH = path.join(__dirname, 'codex-worker-base-instructions.md');

// Every route's reasoning_params has exactly low|medium|xhigh|off (routes.js:87-91 validates
// it), so the levels Codex may offer are fixed; 'off' is not a Codex effort.
const LEVELS = Object.freeze(['low', 'medium', 'xhigh']);

let baseInstructionsPromise = null;

/**
 * Read the vendored base-instructions file once, caching the in-flight promise.
 * @returns {Promise<string>} the file contents (utf8)
 */
async function loadBaseInstructions() {
  if (!baseInstructionsPromise) {
    baseInstructionsPromise = fs.promises.readFile(BASE_INSTRUCTIONS_PATH, 'utf8')
      .catch((error) => {
        // A failed read must not be memoized: clear the cache and rethrow so the next caller
        // retries (the caller maps the rejection to its own setup-failure error).
        baseInstructionsPromise = null;
        throw error;
      });
  }
  return baseInstructionsPromise;
}

/**
 * Build the Codex ModelsResponse shape for ONE routed chat-translate model.
 * Synchronous and pure: all inputs are fixed constants, including the caller-supplied
 * `baseInstructions` (from loadBaseInstructions()) and the deployment-resolved `profile`
 * (routed-model-profile.js). No window or compaction value is a literal here.
 * @param {{model: string, baseInstructions: string, profile: {contextTokens: number, compactAt: number}}} opts
 * @returns {{models: object[]}}
 */
function buildRoutedCodexModelCatalog({ model, baseInstructions, profile } = {}) {
  if (typeof model !== 'string' || !model) throw new TypeError('model required');
  if (typeof baseInstructions !== 'string' || !baseInstructions) throw new TypeError('baseInstructions required');
  // The window comes from the deployment profile, never a literal -- a profile
  // whose context is unknown is a caller bug here (resolveRoutedModelProfile already refused it).
  if (!profile || typeof profile !== 'object' || !Number.isSafeInteger(profile.contextTokens) || profile.contextTokens <= 0) {
    throw new TypeError('profile with a positive safe-integer contextTokens required');
  }
  return {
    models: [{
      slug: model,
      display_name: model,
      description: 'CTM routed worker model',
      supported_reasoning_levels: LEVELS.map((effort) => ({ effort, description: effort })),
      default_reasoning_level: 'medium',
      shell_type: 'unified_exec',
      visibility: 'list',
      supported_in_api: true,
      priority: 1,
      support_verbosity: false,
      supports_reasoning_summary_parameter: false,
      truncation_policy: { mode: 'tokens', limit: 10000 },
      experimental_supported_tools: [],
      apply_patch_tool_type: 'freeform',
      supports_search_tool: false,
      input_modalities: ['text'],
      // The deployment's true window and the profile's compaction threshold.
      context_window: profile.contextTokens,
      max_context_window: profile.contextTokens,
      auto_compact_token_limit: profile.compactAt,
      base_instructions: baseInstructions,
    }],
  };
}

/**
 * The ONE place that decides whether a launch gets a catalog and writes it, so the
 * create path (delegate-worker.js) and the resume path (worker-continuation.js) cannot
 * drift. Writes `<dirname(reportPath)>/<basename(reportPath) without extension>.codex-models.json`
 * with `flag:'w'` (rewritten every generation — a resume refreshes it), mode 0600.
 * @param {{harness?: string, resolved?: object, reportPath?: string}} opts
 *   `resolved` is _resolveRoute's result (proxy-route-readiness.js:52-123): it carries
 *   `upstreamApis` and `workerCapabilities` (the two fields selectUpstream reads, routes.js:239-268)
 *   and `deployment` (the matching `model_deployments[]` entry, or null), the profile source.
 * @returns {Promise<string|null>} absolute catalog path, or null when no catalog applies.
 * @throws {Error & {code: 'model_context_unknown'}} when the resolved deployment has no usable
 *   context -- thrown BEFORE any file is written, so the caller's setup-failure mapping
 *   leaves no catalog behind.
 */
async function writeRoutedCodexCatalogIfNeeded({ harness, resolved, reportPath } = {}) {
  if (harness !== 'codex-cli') return null;
  const route = resolved || {};
  const upstream = selectUpstream(route, 'responses', route.model);
  if (!upstream || upstream.mode !== 'chat-translate') return null;
  // A chat-translate catalog lane resolves the deployment profile FIRST --
  // before the base-instructions read and before any file write -- so an unknown context throws
  // `model_context_unknown` and writes NOTHING. The route feed matches a deployment on
  // (routeId === alias, providerId === alias, wireModelId === model) (proxy-route-readiness.js:122),
  // so the same triple is passed here for the cross-check. The compaction threshold is the
  // worker-context-policy value (244,800 today), clamped by the profile to 90% of the window.
  const profile = resolveRoutedModelProfile(route.deployment, {
    routeId: route.alias, providerId: route.alias, wireModelId: route.model, harness: 'codex-cli',
    compactAt: workerCompactionArgs('codex').catalog.auto_compact_token_limit,
  });
  // Only a catalog lane reaches the file read (AFTER the null early-returns and profile above).
  const baseInstructions = await loadBaseInstructions();
  const dir = path.dirname(reportPath);
  const base = path.basename(reportPath, path.extname(reportPath));
  const catalogPath = path.join(dir, `${base}.codex-models.json`);
  // A write failure is RETHROWN: the caller maps it to its own setup-failure error.
  await fs.promises.writeFile(catalogPath, JSON.stringify(buildRoutedCodexModelCatalog({ model: route.model, baseInstructions, profile })), { flag: 'w', mode: 0o600 });
  return catalogPath;
}

module.exports = { buildRoutedCodexModelCatalog, writeRoutedCodexCatalogIfNeeded, loadBaseInstructions, BASE_INSTRUCTIONS_PATH };
