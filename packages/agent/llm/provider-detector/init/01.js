'use strict';
const S = require('../state');
const detectFrom = require('../parts/01-detect-from');
const pdetectAll = require('../parts/02-detect-all');







{ const __split_t = require('child_process'); S.execFile = __split_t.execFile; }

// ── Env var → provider type mapping ─────────────────────────────────────

S.ENV_MAP = [
  { envVar: 'ANTHROPIC_API_KEY', type: 'anthropic', gateway: false },
  { envVar: 'OPENAI_API_KEY',    type: 'openai',    gateway: false },
  { envVar: 'GOOGLE_API_KEY',    type: 'google',    gateway: false },
  { envVar: 'GEMINI_API_KEY',    type: 'google',    gateway: false },
  { envVar: 'MOONSHOT_API_KEY',  type: 'moonshot',  gateway: false },
  { envVar: 'ZAI_API_KEY',       type: 'zai',       gateway: false }, { envVar: 'TYPESAFE_API_KEY', type: 'typesafe', gateway: false },
];

S.GATEWAY_ENV_MAP = [
  { envVar: 'PORTKEY_API_KEY', gatewayType: 'portkey' },
];

S.DETECT_ALL_TTL_MS = detectFrom.parsePositiveInt(process.env.MEMDA_PROVIDER_DETECT_TTL_MS, 30_000);
S.MLX_DETECT_TTL_MS = detectFrom.parsePositiveInt(process.env.MEMDA_MLX_DETECT_TTL_MS, 5 * 60_000);

S._detectAllCache = null;
S._detectAllInFlight = null;
S._mlxStatusCache = null;
S._mlxStatusInFlight = null;
S._cacheMetrics = { hits: 0, misses: 0, evictions: 0 };

S.__module.exports = {
  detectFromEnv: detectFrom.detectFromEnv,
  detectGatewaysFromEnv: detectFrom.detectGatewaysFromEnv,
  detectFromConfigFiles: detectFrom.detectFromConfigFiles,
  detectOllamaStatus: detectFrom.detectOllamaStatus,
  detectMLXStatus: detectFrom.detectMLXStatus,
  recommendOllamaModel: detectFrom.recommendOllamaModel,
  detectAll: pdetectAll.detectAll,
  _resetDetectionCacheForTests() {
    if (S._detectAllCache || S._mlxStatusCache) S._cacheMetrics.evictions += 1;
    S._detectAllCache = null;
    S._detectAllInFlight = null;
    S._mlxStatusCache = null;
    S._mlxStatusInFlight = null;
  },
};

require('../../../lib/memory-inventory').registerCache('llm.provider-detection', {
  owner: 'llm-runtime',
  maxBytes: 1024 * 1024,
  pressurePolicy: 'clear',
  getStats() {
    return {
      currentBytes: require('../../../lib/memory-inventory').estimateBytes([S._detectAllCache, S._mlxStatusCache]),
      entries: Number(!!S._detectAllCache) + Number(!!S._mlxStatusCache),
      ...S._cacheMetrics,
    };
  },
  clear() { S.__module.exports._resetDetectionCacheForTests(); },
});