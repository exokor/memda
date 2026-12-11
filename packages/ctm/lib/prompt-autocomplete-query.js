'use strict';

let bm25 = null;
try { bm25 = require('@memda/agent/search/bm25'); } catch {}

const cache = new WeakMap();
const CACHE_TTL_MS = 60_000;

function _buildIndex(db) {
  const rows = db.prepare(`
    SELECT message_text, session_id, project_path, role, executed_at
      FROM prompt_executions
     ORDER BY executed_at DESC
     LIMIT 5000
  `).all();
  const entries = [];
  for (const row of rows) {
    if (row.role === 'user') {
      const cleanText = String(row.message_text || '').replace(/<[^>]+>/g, '').trim();
      const firstLine = cleanText.split('\n').find((line) => line.trim().length > 5)?.trim() || '';
      if (firstLine.length > 10) {
        entries.push({
          text: firstLine.slice(0, 200),
          fullText: cleanText.slice(0, 1000),
          type: 'history',
          sessionId: row.session_id,
          project: row.project_path,
          at: row.executed_at,
        });
      }
    }
  }
  for (const prompt of db.prepare(
    'SELECT id, title, content FROM prompts ORDER BY updated_at DESC LIMIT 200',
  ).all()) {
    entries.push({
      text: prompt.title,
      fullText: String(prompt.content || '').slice(0, 1000),
      type: 'library',
      promptId: prompt.id,
    });
  }
  return entries;
}

function _index(db) {
  const now = Date.now();
  const hit = cache.get(db);
  if (hit && now - hit.at < CACHE_TTL_MS) return hit.entries;
  const entries = _buildIndex(db);
  cache.set(db, { at: now, entries });
  return entries;
}

function queryPromptAutocomplete(db, query, rawLimit = 8) {
  if (!query || String(query).length < 2) return [];
  const limit = Math.max(1, Math.min(50, Number(rawLimit) || 8));
  const queryLower = String(query).toLowerCase().trim();
  const queryWords = queryLower.split(/\s+/).filter((word) => word.length >= 2);
  if (queryWords.length === 0) return [];
  const scored = [];
  const seen = new Set();
  const nonPrefix = [];
  for (const entry of _index(db)) {
    const textLower = String(entry.text || '').toLowerCase();
    const dedup = textLower.slice(0, 150);
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    if (textLower.startsWith(queryLower)) {
      scored.push({ ...entry, score: 100 + (entry.type === 'library' ? 2 : 0) });
    } else {
      nonPrefix.push(entry);
    }
  }
  if (bm25 && nonPrefix.length > 0) {
    const docs = nonPrefix.map((entry) => ({ ...entry, text: entry.fullText || entry.text }));
    for (const ranked of bm25.bm25Rerank(docs, query)) {
      if (ranked._bm25 > 0) {
        scored.push({
          ...ranked,
          score: Math.min(ranked._bm25 * 10, 90) + (ranked.type === 'library' ? 2 : 0),
        });
      }
    }
  } else {
    for (const entry of nonPrefix) {
      const textLower = String(entry.text || '').toLowerCase();
      const fullLower = String(entry.fullText || '').toLowerCase();
      let score = 0;
      let matches = true;
      for (const word of queryWords) {
        if (textLower.includes(word)) score += 10;
        else if (fullLower.includes(word)) score += 5;
        else { matches = false; break; }
      }
      if (matches && score > 0) scored.push({ ...entry, score: score + (entry.type === 'library' ? 2 : 0) });
    }
  }
  scored.sort((a, b) => b.score - a.score || String(b.at || '').localeCompare(String(a.at || '')));
  return scored.slice(0, limit).map(({ score, _bm25, ...entry }) => entry);
}

module.exports = { queryPromptAutocomplete };
