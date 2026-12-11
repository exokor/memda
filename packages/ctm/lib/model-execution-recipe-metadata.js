'use strict';

// A routed wire model id obeys the ONE
// model-id rule; a stricter copy here silently dropped the recipe of a `~vendor/x-latest` lead.
const { isValidOverrideModel } = require('./model-id-rule');
const RECIPE_ENV_KEY = 'CTM_MODEL_EXECUTION_RECIPE';
const MAX_RECIPE_BYTES = 4096;
const RECIPE_KEYS = Object.freeze([
  'version', 'ctmSessionId', 'processGeneration', 'harness', 'providerThreadId',
  'routeId', 'wireModelId', 'profileFingerprint', 'factsRevision', 'transitionId',
]);
// `nativeConfigReceipt` is the Codex config.toml receipt read at launch (state + sha256). It rides
// the recipe so a session ADOPTED from a surviving host after a CTM restart still proves which
// config its process started under; without it a lead switch refuses source_config_policy_unqualified.
const OPTIONAL_RECIPE_KEYS = Object.freeze(['sourceEnvironmentReference', 'nativeConfigReceipt']);
const SOURCE_ENVIRONMENT_REFERENCES = new Set(['captured-empty', 'private-owner-required']);
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

function validConfigReceipt(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes('state') || !keys.includes('sha256')) return false;
  return (value.state === 'present' && typeof value.sha256 === 'string' && SHA256_PATTERN.test(value.sha256))
    || (value.state === 'missing' && value.sha256 === null);
}

function boundedId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function validThreadId(value) {
  return value === null || (typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= 256
    && (UUID_PATTERN.test(value) || /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,255}$/.test(value)));
}

// `minimumGeneration` is the ONLY degree of freedom between the ordinary (TARGET/host) recipe and the
// SOURCE-only reading below: both keep the identical closed field set, harness/thread/route/profile/
// facts/transition validation and exact expected-identity comparison. A newly reserved TARGET
// generation is still >= 1 everywhere; a canonical SOURCE generation may be a real 0.
function sanitizedRecipe(value, minimumGeneration = 1) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.some((key) => !RECIPE_KEYS.includes(key) && !OPTIONAL_RECIPE_KEYS.includes(key))
      || RECIPE_KEYS.some((key) => !Object.hasOwn(value, key))) return undefined;
  if (Object.hasOwn(value, 'sourceEnvironmentReference')
      && !SOURCE_ENVIRONMENT_REFERENCES.has(value.sourceEnvironmentReference)) return undefined;
  if (Object.hasOwn(value, 'nativeConfigReceipt') && !validConfigReceipt(value.nativeConfigReceipt)) return undefined;
  if (value.version !== 1 || !boundedId(value.ctmSessionId)
    || !Number.isSafeInteger(value.processGeneration) || value.processGeneration < minimumGeneration
    || !['codex-cli', 'claude-code'].includes(value.harness)
    || !validThreadId(value.providerThreadId)) return undefined;

  const native = value.routeId === null;
  if (native) {
    if (value.wireModelId !== null || value.profileFingerprint !== null || value.factsRevision !== null) return undefined;
  } else if (!boundedId(value.routeId) || !isValidOverrideModel(value.wireModelId)
    || typeof value.profileFingerprint !== 'string' || !SHA256_PATTERN.test(value.profileFingerprint)
    || typeof value.factsRevision !== 'string' || !SHA256_PATTERN.test(value.factsRevision)) return undefined;

  if (value.transitionId !== null && !boundedId(value.transitionId)) return undefined;
  return Object.fromEntries([...RECIPE_KEYS, ...OPTIONAL_RECIPE_KEYS.filter((key) => Object.hasOwn(value, key))]
    .map((key) => [key, key === 'nativeConfigReceipt'
      ? { state: value[key].state, sha256: value[key].sha256 } : value[key]]));
}

function modelExecutionRecipeFromEnv(env) {
  try {
    const raw = env?.[RECIPE_ENV_KEY];
    if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > MAX_RECIPE_BYTES) return undefined;
    return sanitizedRecipe(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

function recipeMetadataFor(value, expected, minimumGeneration) {
  const recipe = sanitizedRecipe(value, minimumGeneration);
  if (recipe && Object.prototype.hasOwnProperty.call(expected, 'sessionId') && recipe.ctmSessionId !== expected.sessionId) return {};
  if (recipe && Object.prototype.hasOwnProperty.call(expected, 'processGeneration') && recipe.processGeneration !== expected.processGeneration) return {};
  return recipe ? { modelExecutionRecipe: recipe } : {};
}

function modelExecutionRecipeMetadata(value, expected = {}) {
  return recipeMetadataFor(value, expected, 1);
}

// Source boundary: the SAME sanitizer with a 0 floor, so a canonical SOURCE launch identity of
// generation 0 is real rather than a malformed TARGET. Only the source-observation caller uses this;
// modelExecutionRecipeMetadata and modelExecutionRecipeFromEnv keep refusing generation 0.
function sourceModelExecutionRecipeMetadata(value, expected = {}) {
  return recipeMetadataFor(value, expected, 0);
}

module.exports = {
  RECIPE_ENV_KEY,
  MAX_RECIPE_BYTES,
  SOURCE_ENVIRONMENT_REFERENCES,
  modelExecutionRecipeFromEnv,
  modelExecutionRecipeMetadata,
  sourceModelExecutionRecipeMetadata,
};
