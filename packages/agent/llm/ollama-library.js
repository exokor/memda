'use strict';

// Browse the public Ollama model library (https://ollama.com/library).
//
// Ollama exposes no JSON API for its model library, so we fetch and parse the
// HTML. The parser targets the page's `x-test-*` attributes (test hooks) rather
// than Tailwind classes, since those hooks are far less likely to churn. The
// fetch is cached in module memory with a TTL; on any failure (network, parse
// yields nothing) it degrades gracefully — the caller still gets `degraded:true`
// and the last good cache (or an empty list), so pull-by-name keeps working.

const { capabilitiesForOllamaModel } = require('./ollama');

const LIBRARY_URL = 'https://ollama.com/library';
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6h
const FETCH_TIMEOUT_MS = 12000;

let _cache = null; // { models, fetchedAt }
const CACHE_MAX_BYTES = 4 * 1024 * 1024;
const _cacheMetrics = { hits: 0, misses: 0, evictions: 0 };

function boundedModels(models) {
  const out = [];
  let used = 0;
  for (const model of models) {
    const itemBytes = Buffer.byteLength(JSON.stringify(model), 'utf8');
    if (used + itemBytes > CACHE_MAX_BYTES) break;
    out.push(model);
    used += itemBytes;
  }
  if (out.length < models.length) _cacheMetrics.evictions += models.length - out.length;
  return out;
}

function decodeEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .trim();
}

function firstMatch(re, str) {
  const m = re.exec(str);
  return m ? decodeEntities(m[1]) : '';
}

function allMatches(re, str) {
  const out = [];
  let m;
  while ((m = re.exec(str)) !== null) out.push(decodeEntities(m[1]));
  return out;
}

/**
 * Parse the ollama.com/library HTML into an array of model summaries.
 * Exported for unit testing against a saved fixture.
 * @returns {Array<{name,description,sizes,capabilities,pulls,updated}>}
 */
function parseOllamaLibraryHtml(html) {
  const text = String(html || '');
  if (!text) return [];
  // Split into per-model blocks at each `x-test-model` list item.
  const blocks = text.split(/<li[^>]*\bx-test-model\b/i).slice(1);
  const models = [];
  for (const block of blocks) {
    const name = firstMatch(/x-test-model-title[^>]*\btitle="([^"]+)"/i, block)
      || firstMatch(/href="\/library\/([^"?#]+)"/i, block);
    if (!name) continue;
    // Skip embedding models — they aren't chat-capable (mirrors listModels()).
    if (/embed|embedding/i.test(name)) continue;
    const description = firstMatch(/<p[^>]*\btext-md\b[^>]*>([\s\S]*?)<\/p>/i, block)
      .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const sizes = allMatches(/x-test-size[^>]*>([\s\S]*?)<\/span>/gi, block)
      .map((s) => s.replace(/<[^>]+>/g, '').trim())
      .filter(Boolean);
    const capabilities = allMatches(/x-test-capability[^>]*>([\s\S]*?)<\/span>/gi, block)
      .map((s) => s.replace(/<[^>]+>/g, '').trim())
      .filter(Boolean);
    const pulls = firstMatch(/x-test-pull-count[^>]*>([\s\S]*?)<\/span>/i, block)
      .replace(/<[^>]+>/g, '').trim();
    const updated = firstMatch(/x-test-updated[^>]*>([\s\S]*?)<\/span>/i, block)
      .replace(/<[^>]+>/g, '').trim();
    models.push({ name, description, sizes, capabilities, pulls, updated });
  }
  return models;
}

/**
 * Fetch + cache the Ollama library. Never throws.
 * @param {{ force?: boolean }} opts
 * @returns {Promise<{models, degraded, fetchedAt, error}>}
 */
async function fetchOllamaLibrary(opts = {}) {
  const force = !!opts.force;
  const now = Date.now();
  if (!force && _cache && (now - _cache.fetchedAt) < CACHE_TTL_MS) {
    _cacheMetrics.hits += 1;
    return { models: _cache.models, degraded: false, fetchedAt: _cache.fetchedAt, cached: true };
  }
  _cacheMetrics.misses += 1;
  try {
    const resp = await fetch(LIBRARY_URL, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { 'User-Agent': 'Memda/CTM model browser' },
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const html = await resp.text();
    const models = boundedModels(parseOllamaLibraryHtml(html));
    if (!models.length) {
      // Parse yielded nothing — page structure likely changed. Degrade.
      return {
        models: _cache?.models || [],
        degraded: true,
        fetchedAt: _cache?.fetchedAt || null,
        error: 'Could not parse the Ollama library page.',
      };
    }
    _cache = { models, fetchedAt: now };
    return { models, degraded: false, fetchedAt: now };
  } catch (err) {
    return {
      models: _cache?.models || [],
      degraded: true,
      fetchedAt: _cache?.fetchedAt || null,
      error: String(err?.message || err || 'fetch failed').slice(0, 200),
    };
  }
}

// Test/maintenance helper: drop the in-memory cache.
function _clearCache() {
  if (_cache) _cacheMetrics.evictions += 1;
  _cache = null;
}

module.exports = {
  fetchOllamaLibrary,
  parseOllamaLibraryHtml,
  capabilitiesForOllamaModel,
  _clearCache,
  LIBRARY_URL,
};

require('../lib/memory-inventory').registerCache('llm.ollama-library', {
  owner: 'model-admin',
  maxBytes: CACHE_MAX_BYTES,
  pressurePolicy: 'clear',
  getStats() {
    return {
      currentBytes: require('../lib/memory-inventory').estimateBytes(_cache),
      entries: _cache?.models?.length || 0,
      ..._cacheMetrics,
    };
  },
  clear: _clearCache,
});
