'use strict';

const {
  queryEmbedCacheEnabled: _queryEmbedCacheEnabled,
  getCachedQueryEmbedding: _getCachedQueryEmbeddingRaw,
  setCachedQueryEmbedding: _setCachedQueryEmbedding,
} = require('./query-embed-cache');

const STOP_WORDS = new Set([
  'the','and','for','are','but','not','you','all','can','had','her','was','one','our','out',
  'has','his','how','its','may','new','now','old','see','way','who','did','get','let','say',
  'she','too','use','what','when','where','which','with','would','could','should','about',
  'after','before','between','does','each','from','have','just','like','make','many','more',
  'most','much','must','only','over','such','take','than','them','then','they','this','very',
  'well','were','will','your','tell','know','think','some','want','been','into','that',
]);

// search_memories recomputed the query embedding on every call, even
// for an identical repeated query in the same turn/session (e.g. a model
// retrying the same search). Small TTL'd LRU keyed by the exact query
// string, gated by MEMDA_QUERY_EMBED_CACHE (default on). Only the query
// embedding is cached here — embeddings.js itself is untouched.
// The cache itself now lives in lib/query-embed-cache.js and is shared
// with context-builder.js, mcp-server.js, and routing/workflow-matcher.js.
// This local shim just adapts the shared module's null-return API back to
// the `{ hit, embedding }` shape this file's call site already expects.
function _getCachedQueryEmbedding(query) {
  const embedding = _getCachedQueryEmbeddingRaw(query);
  return embedding === null ? { hit: false } : { hit: true, embedding };
}

function _terms(query, minLength = 2) {
  let terms = String(query || '').split('|').map(term => term.trim()).filter(Boolean);
  if (terms.length === 1 && terms[0].includes(' ')) {
    terms = terms[0].split(/\s+/).filter(term => term.length >= minLength);
  }
  return terms.slice(0, 8);
}

async function searchMemories(brain, input = {}) {
  const db = brain.getDb();
  const query = String(input.query || '').trim();
  const source = input.source ? String(input.source) : '';
  const limit = Math.max(1, Math.min(100, Number(input.limit) || 30));
  let lexicalResults = [];
  let searchMethod = 'like';
  const hasFts = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memories_fts'").get();

  if (hasFts && query) {
    try {
      const terms = _terms(query, 3).filter(term => !STOP_WORDS.has(term.toLowerCase()));
      if (!terms.length) throw new Error('no meaningful search terms');
      const ftsQuery = terms.map(term => term.replace(/['"]/g, '')).join(' OR ');
      const ftsLimit = source ? limit * 10 : limit;
      lexicalResults = db.prepare(`
        SELECT m.*, f.relevance_score
        FROM (SELECT rowid, rank AS relevance_score FROM memories_fts WHERE memories_fts MATCH ? ORDER BY rank LIMIT ?) f
        JOIN memories m ON m.rowid = f.rowid
        ${source ? 'WHERE m.source = ?' : ''}
      `).all(...(source ? [ftsQuery, ftsLimit, source] : [ftsQuery, ftsLimit]));
      if (lexicalResults.length) searchMethod = 'fts5_bm25';
    } catch {}
  }

  if (!lexicalResults.length && query) {
    const terms = _terms(query, 2);
    let sql = 'SELECT * FROM memories WHERE 1=1';
    const params = [];
    if (source) { sql += ' AND source = ?'; params.push(source); }
    if (terms.length > 1) {
      sql += ` AND (${terms.map(() => 'content LIKE ?').join(' OR ')})`;
      params.push(...terms.map(term => `%${term}%`));
    } else if (terms.length === 1) {
      sql += ' AND content LIKE ?';
      params.push(`%${terms[0]}%`);
    }
    sql += ' ORDER BY timestamp DESC LIMIT ?';
    params.push(limit);
    lexicalResults = db.prepare(sql).all(...params);
  }

  // Coding-session text lives in the conversation projection; prepend its hits (OR semantics).
  // _searchConversationMemories returns [] for a non-coding `source`.
  let conversationRows = [];
  if (query) {
    try {
      conversationRows = brain._searchConversationMemories({ query: _terms(query, 2).join(' '), limit, source: source || undefined, match: 'any' });
    } catch (err) {
      // REPORT: a projection read failure must not blank the memory search.
      console.warn('[chat-read-operations] conversation projection search failed:', err && err.message);
    }
  }

  let results = lexicalResults;
  try {
    const embeddings = require('../embeddings');
    if (query && embeddings.isAvailable()) {
      const cacheEnabled = _queryEmbedCacheEnabled();
      const cached = cacheEnabled ? _getCachedQueryEmbedding(query) : { hit: false };
      let queryEmbedding;
      if (cached.hit) {
        queryEmbedding = cached.embedding;
      } else {
        queryEmbedding = await embeddings.computeEmbedding(query);
        if (cacheEnabled) _setCachedQueryEmbedding(query, queryEmbedding);
      }
      const vectorResults = queryEmbedding
        ? embeddings.searchSimilarMemories(queryEmbedding, limit, source ? { source } : {})
        : [];
      if (vectorResults.length) {
        results = embeddings.reciprocalRankFusion(lexicalResults, vectorResults, limit);
        searchMethod = 'hybrid';
      }
    }
  } catch {}

  if (conversationRows.length) results = [...conversationRows, ...results];

  // Plugin memory-search providers fan into the chat path too, fused with the brain rows.
  let pluginSources = {};
  try {
    const plugin = await require('./plugin-search-fanout').searchPluginProviders({
      query,
      limit,
      filters: { source: source || undefined },
    });
    pluginSources = plugin.sources || {};
    results = require('./plugin-search-fanout').fusePluginResults(results, plugin.results, limit);
  } catch (err) {
    // REPORT: the plugin fan-out is additive -- a failure must not blank the chat memory search.
    console.warn('[chat-read-operations] plugin search fan-out failed:', err && err.message);
  }

  const totals = db.prepare(`
    SELECT COUNT(*) AS total_memories,
      SUM(CASE WHEN source = 'slack' THEN 1 ELSE 0 END) AS total_slack,
      SUM(CASE WHEN source = 'imessage' THEN 1 ELSE 0 END) AS total_imessage
    FROM memories
  `).get();
  const out = {
    ids: results.map(row => row.id).filter(Boolean),
    count: results.length,
    total_memories: totals?.total_memories || 0,
    total_slack: totals?.total_slack || 0,
    total_imessage: totals?.total_imessage || 0,
    search_method: searchMethod,
    memories: results.slice(0, limit).map(row => ({
      source: row.source,
      channel: row.source_channel,
      participants: row.participants,
      content: row.content?.slice(0, 300),
      timestamp: row.timestamp,
      direction: row.direction,
      relevance: row.relevance_score ? Math.round(row.relevance_score * -100) / 100 : undefined,
      distance: row.distance,
    })),
  };
  // Only surface the layer's per-provider coverage when a plugin actually searched.
  if (Object.keys(pluginSources).length) out.plugin_sources = pluginSources;
  return out;
}

module.exports = { searchMemories };
