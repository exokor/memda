'use strict';

// ============================================================
// Prompt organization helpers — pure logic for the consolidated
// sidebar (Views + Tags + search). One mental model: search +
// Favorites/Recent/All + tags. Domains are folded into tags.
// Pure + unit-tested (tests/prompt-organize.test.js); also loaded
// in the browser as window.PromptOrganize.
// ============================================================
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.PromptOrganize = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {

  const DEFAULT_RECENT_LIMIT = 20;
  // A prompt counts as "frequent" once it has been used this many times. This
  // makes the old manual "frequent" lifecycle state an auto-derived view.
  const FREQUENT_MIN = 3;

  function parseJsonArray(raw) {
    if (Array.isArray(raw)) return raw.filter(Boolean);
    const s = String(raw == null ? '' : raw).trim();
    if (!s) return [];
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed)) return parsed.filter(Boolean);
      return String(parsed).split(',').map(x => x.trim()).filter(Boolean);
    } catch {
      return s.split(',').map(x => x.trim()).filter(Boolean);
    }
  }

  function parseTags(p) { return parseJsonArray(p && p.tags); }
  function parseDomains(p) { return parseJsonArray(p && p.domain_tags); }

  // Merge user tags + domain tags into one axis, tags first, deduped case-insensitively.
  function unifiedTags(p) {
    const out = [];
    const seen = new Set();
    for (const t of parseTags(p).concat(parseDomains(p))) {
      const key = String(t).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(t);
    }
    return out;
  }

  function isFavorite(p) { return !!(p && (p.starred || p.pinned)); }

  function useCount(p) {
    const n = p && Number(p.use_count);
    return Number.isFinite(n) ? n : 0;
  }

  function isFrequent(p) { return useCount(p) >= FREQUENT_MIN; }

  function collectTagFacets(prompts) {
    const counts = new Map();        // lowercase key -> count
    const display = new Map();       // lowercase key -> first-seen display form
    for (const p of (prompts || [])) {
      for (const t of unifiedTags(p)) {
        const key = String(t).toLowerCase();
        counts.set(key, (counts.get(key) || 0) + 1);
        if (!display.has(key)) display.set(key, key); // tags are lowercase by convention
      }
    }
    return Array.from(counts.entries())
      .map(([key, count]) => ({ tag: display.get(key), count }))
      .sort((a, b) => (b.count - a.count) || a.tag.localeCompare(b.tag));
  }

  function stripHtml(html) {
    return String(html || '').replace(/<[^>]*>/g, ' ').replace(/&[a-z]+;/gi, ' ');
  }

  function promptText(p) {
    if (!p) return '';
    const body = p.content_html ? stripHtml(p.content_html) : (p.content || '');
    return [p.title || '', body, unifiedTags(p).join(' ')].join(' ').toLowerCase();
  }

  function promptMatchesQuery(p, query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return true;
    return promptText(p).includes(q);
  }

  function hasTag(p, tag) {
    if (!tag) return true;
    const key = String(tag).toLowerCase();
    return unifiedTags(p).some(t => String(t).toLowerCase() === key);
  }

  function byFavoriteThenRecent(a, b) {
    const fa = isFavorite(a) ? 0 : 1, fb = isFavorite(b) ? 0 : 1;
    if (fa !== fb) return fa - fb;
    return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
  }

  function filterPrompts(prompts, opts) {
    const o = opts || {};
    const view = o.view || 'all';
    const recentLimit = o.recentLimit || DEFAULT_RECENT_LIMIT;
    let out = (prompts || []).filter(p =>
      hasTag(p, o.tag) && promptMatchesQuery(p, o.query) &&
      (view !== 'favorites' || isFavorite(p)) &&
      (view !== 'frequent' || isFrequent(p))
    );
    if (view === 'recent') {
      out = out.slice().sort((a, b) =>
        String(b.updated_at || '').localeCompare(String(a.updated_at || ''))
      ).slice(0, recentLimit);
    } else if (view === 'frequent') {
      out = out.slice().sort((a, b) =>
        (useCount(b) - useCount(a)) ||
        String(b.updated_at || '').localeCompare(String(a.updated_at || ''))
      );
    } else {
      out = out.slice().sort(byFavoriteThenRecent);
    }
    return out;
  }

  function viewCounts(prompts, opts) {
    const list = prompts || [];
    return {
      all: list.length,
      favorites: list.filter(isFavorite).length,
      recent: filterPrompts(list, Object.assign({ view: 'recent' }, opts)).length,
      frequent: list.filter(isFrequent).length,
    };
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // Escape-safe highlight: escape the whole title, then wrap matched (also-escaped) spans in <mark>.
  function highlightTitle(title, query) {
    const escaped = escapeHtml(title);
    const q = String(query || '').trim();
    if (!q) return escaped;
    const escQ = escapeHtml(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!escQ) return escaped;
    return escaped.replace(new RegExp(escQ, 'gi'), m => `<mark>${m}</mark>`);
  }

  // Escape-safe body-match snippet: find the first occurrence of the query in
  // the prompt body (content_html stripped of tags, else content), return a
  // short window around it with the match wrapped in <mark>. '' when no match.
  function highlightSnippet(p, query, opts) {
    const o = opts || {};
    const pad = o.pad != null ? o.pad : 40;
    const q = String(query || '').trim();
    if (!p || !q) return '';
    const body = (p.content_html ? stripHtml(p.content_html) : (p.content || ''))
      .replace(/\s+/g, ' ').trim();
    if (!body) return '';
    const idx = body.toLowerCase().indexOf(q.toLowerCase());
    if (idx < 0) return '';
    const start = Math.max(0, idx - pad);
    const end = Math.min(body.length, idx + q.length + pad);
    const before = (start > 0 ? '…' : '') + body.slice(start, idx);
    const match = body.slice(idx, idx + q.length);
    const after = body.slice(idx + q.length, end) + (end < body.length ? '…' : '');
    return escapeHtml(before) + '<mark>' + escapeHtml(match) + '</mark>' + escapeHtml(after);
  }

  return {
    parseTags, parseDomains, unifiedTags, isFavorite, isFrequent, useCount,
    collectTagFacets, promptText, promptMatchesQuery, hasTag,
    filterPrompts, viewCounts, escapeHtml, highlightTitle, highlightSnippet,
    DEFAULT_RECENT_LIMIT, FREQUENT_MIN,
  };
});
