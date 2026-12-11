'use strict';

/**
 * Plugin search fan-out + query-routing helpers.
 *
 * Plugin memory-search providers (`packages/shared/plugin-host` `api.search.registerProvider`) are
 * searched alongside the brain on both memory paths (MCP `search_memories` /
 * `memda_lookup_context` and the chat read operations), and plugin route rules
 * (`api.routing.addRule`) feed the MCP query router. With no plugin loaded every function
 * here is a no-op: no providers, no results, no gaps, no hints.
 */

// How long the whole fan-out waits for one provider before giving up on it.
const PLUGIN_SEARCH_DEADLINE_MS = 1500;

// Plugin search providers/tools run in this process, so install the remote-op caller
// (`api.remote.call`) here too. Idempotent; a failure degrades remote ops to `remote_unavailable`
// and must never break the core memory search.
try {
  require('./plugin-remote').install();
} catch (error) {
  console.warn('[plugin-remote] install failed:', error && error.message); // REPORT: remote ops degrade to remote_unavailable, the fan-out is unaffected
}

const MAX_PLUGIN_ROWS = 50;
const CONTENT_CAP_CHARS = 2000;

function _fanoutLog(message, err) {
  console.warn(message, err && err.message); // REPORT: plugin fan-out is additive; a failure must never break the core search
}

/** A row survives only if it carries the identity + text fields the projections read. */
function _normalizeRow(row) {
  if (!row || typeof row !== 'object') return null;
  if (typeof row.id !== 'string' || !row.id) return null;
  if (typeof row.source !== 'string' || !row.source) return null;
  if (typeof row.content !== 'string') return null;
  if (typeof row.timestamp !== 'string' || !row.timestamp) return null;
  return { ...row, content: row.content.slice(0, CONTENT_CAP_CHARS) };
}

function _providerResultParts(value) {
  if (Array.isArray(value)) return { rows: value, coverageGaps: value.coverage && value.coverage.gaps };
  if (value && typeof value === 'object') {
    return { rows: Array.isArray(value.results) ? value.results : [], coverageGaps: value.coverage && value.coverage.gaps };
  }
  return { rows: [], coverageGaps: null };
}

async function _runProvider(provider, { query, limit, filters, deadlineMs, sources, gaps }) {
  if (filters.source && filters.source !== provider.id) {
    sources[provider.id] = { searched: false, ok: false, count: 0, timed_out: false };
    return [];
  }
  if (filters.memory_type && !(provider.memoryTypes || []).includes(filters.memory_type)) {
    sources[provider.id] = { searched: false, ok: false, count: 0, timed_out: false };
    return [];
  }

  const controller = new AbortController();
  let timedOut = false;
  let timer = null;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => { timedOut = true; controller.abort(); resolve({ timed_out: true }); }, deadlineMs);
    timer.unref?.();
  });
  // The provider call is wrapped so its own rejection is handled here (never an unhandled
  // rejection) even when the deadline settles the race first.
  const call = Promise.resolve()
    .then(() => provider.search({
      query,
      limit: Math.min(limit || 10, MAX_PLUGIN_ROWS),
      since: filters.since,
      until: filters.until,
      signal: controller.signal,
    }))
    .then((value) => ({ value }), (error) => ({ error }));

  const outcome = await Promise.race([call, deadline]);
  clearTimeout(timer);

  if (outcome.timed_out) {
    sources[provider.id] = { searched: true, ok: false, count: 0, timed_out: true };
    gaps.push({ code: 'plugin_provider_timeout', provider: provider.id });
    return [];
  }
  if (outcome.error) {
    sources[provider.id] = {
      searched: true, ok: false, count: 0, timed_out: false,
      error: String(outcome.error.message || outcome.error).slice(0, 200),
    };
    gaps.push({ code: 'plugin_provider_failed', provider: provider.id });
    return [];
  }

  const { rows, coverageGaps } = _providerResultParts(outcome.value);
  const kept = rows.map((row) => _normalizeRow(row)).filter(Boolean);
  sources[provider.id] = { searched: true, ok: true, count: kept.length, timed_out: false };
  if (Array.isArray(coverageGaps)) {
    for (const gap of coverageGaps) {
      if (gap && typeof gap === 'object') gaps.push({ ...gap, provider: provider.id });
    }
  }
  return kept;
}

/**
 * Search every plugin provider (unless a filter excludes it) within `deadlineMs`.
 *
 * @returns {Promise<{results: object[], sources: object, gaps: object[]}>}
 */
async function searchPluginProviders({
  query,
  limit,
  filters = {},
  pluginHost = require('@memda/shared/plugin-host'),
  deadlineMs = PLUGIN_SEARCH_DEADLINE_MS,
} = {}) {
  let providers = [];
  try {
    providers = pluginHost.listSearchProviders() || [];
  } catch (err) {
    _fanoutLog('[plugin-search] listSearchProviders failed:', err);
    return { results: [], sources: {}, gaps: [] };
  }
  if (!providers.length) return { results: [], sources: {}, gaps: [] };

  const sources = {};
  const gaps = [];
  const batches = await Promise.all(
    providers.map((provider) => _runProvider(provider, { query, limit, filters, deadlineMs, sources, gaps }))
  );
  return { results: batches.flat(), sources, gaps };
}

/** Reciprocal-rank fuse the brain rows with the plugin rows; no plugin rows ⇒ brain rows untouched. */
function fusePluginResults(brainResults, pluginResults, limit) {
  if (!pluginResults || !pluginResults.length) return brainResults;
  return require('../embeddings').reciprocalRankFusion(brainResults, pluginResults, limit);
}

/** `[{ name, hits, tools }]` for every plugin route rule matching the lower-cased query. */
function pluginRouteHits(lowerQuery, { pluginHost = require('@memda/shared/plugin-host') } = {}) {
  let rules = [];
  try {
    rules = pluginHost.listRouteRules() || [];
  } catch (err) {
    _fanoutLog('[plugin-search] listRouteRules failed:', err);
    return [];
  }
  const text = String(lowerQuery || '');
  const hits = [];
  for (const rule of rules) {
    const matched = (rule.patterns || []).filter((pattern) => pattern.test(text)).map((pattern) => pattern.source);
    if (matched.length) hits.push({ name: rule.name, hits: matched, tools: (rule.tools || []).slice() });
  }
  return hits;
}

/**
 * "Search X directly with tool" nudges for providers that came back empty or failed, using the
 * first tool of any route rule from the same plugin. A provider with no such tool is omitted.
 */
function pluginEmptyHints(sources, { pluginHost = require('@memda/shared/plugin-host') } = {}) {
  let providers = [];
  let rules = [];
  try {
    providers = pluginHost.listSearchProviders() || [];
    rules = pluginHost.listRouteRules() || [];
  } catch (err) {
    _fanoutLog('[plugin-search] empty-hint lookup failed:', err);
    return [];
  }
  const hints = [];
  for (const provider of providers) {
    const source = sources && sources[provider.id];
    if (!source || source.searched === false) continue;
    if (!(source.ok === false || source.count === 0)) continue;
    const rule = rules.find((r) => r.pluginId === provider.pluginId && Array.isArray(r.tools) && r.tools.length);
    if (!rule) continue;
    hints.push(`Search ${provider.label} directly with ${rule.tools[0]}`);
  }
  return hints;
}

/** `seam_fixture_echo` -> `Seam Fixture Echo`, the title shape every registry tool uses. */
function _toolTitle(name) {
  return String(name || '').split('_').filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(' ');
}

/**
 * Plugin tools that opted into MCP exposure, in registry-tool shape. `_annotation` is the raw
 * hint object resolved from `annotations[<mcp.annotation>]`; `annotations` is that hint plus the
 * same `title` shape `withReadMetadata` builds for built-in tools. The registry append drops
 * `_annotation`, so only the two documented keys reach the wire.
 */
function pluginMcpTools({ pluginHost = require('@memda/shared/plugin-host'), annotations = {} } = {}) {
  let tools = [];
  try {
    tools = pluginHost.listMcpTools() || [];
  } catch (err) {
    _fanoutLog('[plugin-search] listMcpTools failed:', err);
    return [];
  }
  return tools.map((tool) => {
    const hint = annotations[tool.mcp && tool.mcp.annotation];
    return {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.input_schema,
      _annotation: hint,
      annotations: { title: _toolTitle(tool.name), ...(hint || {}) },
    };
  });
}

module.exports = {
  PLUGIN_SEARCH_DEADLINE_MS,
  searchPluginProviders,
  fusePluginResults,
  pluginRouteHits,
  pluginEmptyHints,
  pluginMcpTools,
};
