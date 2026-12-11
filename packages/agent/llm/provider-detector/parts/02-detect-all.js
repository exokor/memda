'use strict';
const S = require('../state');
const detectFrom = require('./01-detect-from');



// ── detectAll ───────────────────────────────────────────────────────────

async function detectAll(options = {}) {
  const force = !!options.force;
  const cacheKey = detectFrom.detectionCacheKey();
  if (!force && detectFrom.cacheFresh(S._detectAllCache, S.DETECT_ALL_TTL_MS, cacheKey)) {
    S._cacheMetrics.hits += 1;
    return detectFrom.clonePlain(S._detectAllCache.value);
  }
  if (S._detectAllInFlight && S._detectAllInFlight.key === cacheKey) {
    return detectFrom.clonePlain(await S._detectAllInFlight.promise);
  }

  S._cacheMetrics.misses += 1;
  const promise = detectAllUncached(options);
  S._detectAllInFlight = { key: cacheKey, promise };
  try {
    const value = await promise;
    S._detectAllCache = { key: cacheKey, at: Date.now(), value: detectFrom.clonePlain(value) };
    return detectFrom.clonePlain(value);
  } finally {
    if (S._detectAllInFlight?.promise === promise) S._detectAllInFlight = null;
  }
}

async function detectAllUncached(options = {}) {
  const envDetected = detectFrom.detectFromEnv();
  const gateways = detectFrom.detectGatewaysFromEnv();
  const fileDetected = await detectFrom.detectFromConfigFiles();
  const ollamaStatus = await detectFrom.detectOllamaStatus();
  const ollamaRecommendation = await detectFrom.recommendOllamaModel();
  const mlxStatus = await detectFrom.detectMLXStatus(options);

  // Merge: env results take priority, then file, then ollama
  const seenTypes = new Set();
  const detected = [];

  for (const item of envDetected) {
    if (!seenTypes.has(item.type)) {
      seenTypes.add(item.type);
      detected.push(item);
    }
  }

  for (const item of fileDetected) {
    if (!seenTypes.has(item.type)) {
      seenTypes.add(item.type);
      detected.push(item);
    }
  }

  // If Ollama is running with models and not already detected via env/file
  if (ollamaStatus.running && ollamaStatus.models.length > 0 && !seenTypes.has('ollama')) {
    detected.push({
      type: 'ollama',
      source: `running:localhost:11434`,
    });
    seenTypes.add('ollama');
  }

  // If MLX is installed with cached models
  if (mlxStatus.installed && mlxStatus.models.length > 0 && !seenTypes.has('mlx')) {
    detected.push({
      type: 'mlx',
      source: `local:mlx-env`,
      models: mlxStatus.models,
    });
    seenTypes.add('mlx');
  }

  // Determine setupAction
  let setupAction;
  if (detected.length > 0) {
    setupAction = 'auto-register-detected';
  } else if (ollamaStatus.running && ollamaStatus.models.length > 0) {
    setupAction = 'ollama-running';
  } else if (ollamaStatus.running && ollamaStatus.models.length === 0) {
    setupAction = 'ollama-pull-model';
  } else if (ollamaStatus.installed) {
    setupAction = 'ollama-start';
  } else if (ollamaRecommendation !== null) {
    // System has enough resources to run Ollama
    setupAction = 'ollama-install';
  } else {
    setupAction = 'needs-api-key';
  }

  return { detected, gateways, ollamaStatus, ollamaRecommendation, mlxStatus, setupAction };
}
exports.detectAll = detectAll;
exports.detectAllUncached = detectAllUncached;
