'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');

const {
  parseTags,
  parseDomains,
  unifiedTags,
  isFavorite,
  collectTagFacets,
  promptMatchesQuery,
  filterPrompts,
  viewCounts,
  highlightTitle,
  highlightSnippet,
  FREQUENT_MIN,
} = require('../public/js/prompt-organize.js');

// Realistic prompt fixtures matching the DB shape: tags/domain_tags are JSON strings,
// starred/pinned are 0/1, updated_at is ISO.
const NOW = '2026-06-23T12:00:00.000Z';
function mk(over) {
  return Object.assign({
    id: 1, title: 'Untitled', content: '', content_html: '',
    tags: '[]', domain_tags: '[]', starred: 0, pinned: 0,
    lifecycle_status: 'draft', parent_id: null,
    updated_at: '2026-06-01T00:00:00.000Z',
  }, over);
}

describe('parseTags / parseDomains', () => {
  it('parses a JSON array string', () => {
    assert.deepStrictEqual(parseTags(mk({ tags: '["review","ctm"]' })), ['review', 'ctm']);
  });
  it('falls back to comma-split for legacy csv', () => {
    assert.deepStrictEqual(parseTags(mk({ tags: 'review,ctm' })), ['review', 'ctm']);
  });
  it('returns [] for empty/missing', () => {
    assert.deepStrictEqual(parseTags(mk({ tags: '' })), []);
    assert.deepStrictEqual(parseTags(mk({ tags: undefined })), []);
  });
  it('parses domain_tags', () => {
    assert.deepStrictEqual(parseDomains(mk({ domain_tags: '["coding"]' })), ['coding']);
  });
});

describe('unifiedTags — domains folded into one tag axis', () => {
  it('merges user tags and domain tags, tags first, deduped case-insensitively', () => {
    const p = mk({ tags: '["review","Coding"]', domain_tags: '["coding","ops"]' });
    assert.deepStrictEqual(unifiedTags(p), ['review', 'Coding', 'ops']);
  });
  it('handles only-domains', () => {
    assert.deepStrictEqual(unifiedTags(mk({ tags: '[]', domain_tags: '["writing"]' })), ['writing']);
  });
});

describe('isFavorite — star and pin collapsed into one', () => {
  it('true when starred', () => assert.strictEqual(isFavorite(mk({ starred: 1 })), true));
  it('true when pinned (legacy)', () => assert.strictEqual(isFavorite(mk({ pinned: 1 })), true));
  it('false when neither', () => assert.strictEqual(isFavorite(mk({})), false));
});

describe('collectTagFacets', () => {
  it('counts unified tags across prompts, sorted by count then name', () => {
    const prompts = [
      mk({ id: 1, tags: '["review"]', domain_tags: '["coding"]' }),
      mk({ id: 2, tags: '["review"]', domain_tags: '["coding"]' }),
      mk({ id: 3, tags: '["perf"]', domain_tags: '["coding"]' }),
    ];
    assert.deepStrictEqual(collectTagFacets(prompts), [
      { tag: 'coding', count: 3 },
      { tag: 'review', count: 2 },
      { tag: 'perf', count: 1 },
    ]);
  });
  it('returns [] for no prompts', () => assert.deepStrictEqual(collectTagFacets([]), []));
});

describe('promptMatchesQuery — title + body + tags, case-insensitive', () => {
  const p = mk({ title: 'Deep code Review', content_html: '<p>find <b>bugs</b> then cleanups</p>', tags: '["ctm"]' });
  it('matches title', () => assert.strictEqual(promptMatchesQuery(p, 'review'), true));
  it('matches body text (html stripped)', () => assert.strictEqual(promptMatchesQuery(p, 'bugs'), true));
  it('matches a tag', () => assert.strictEqual(promptMatchesQuery(p, 'ctm'), true));
  it('does not match absent text', () => assert.strictEqual(promptMatchesQuery(p, 'zzz'), false));
  it('empty query matches everything', () => assert.strictEqual(promptMatchesQuery(p, ''), true));
});

describe('filterPrompts — view + tag + query combine', () => {
  const prompts = [
    mk({ id: 1, title: 'Deep code review', tags: '["review"]', starred: 1, updated_at: '2026-06-23T10:00:00.000Z' }),
    mk({ id: 2, title: 'PR review checklist', tags: '["review"]', updated_at: '2026-06-22T00:00:00.000Z' }),
    mk({ id: 3, title: 'Write a blog post', tags: '["writing"]', updated_at: '2026-06-20T00:00:00.000Z' }),
    mk({ id: 4, title: 'Old note', tags: '["misc"]', updated_at: '2026-01-01T00:00:00.000Z' }),
  ];
  it('view=all returns all, favorites first then updated desc', () => {
    const r = filterPrompts(prompts, { view: 'all', now: NOW });
    assert.deepStrictEqual(r.map(p => p.id), [1, 2, 3, 4]);
  });
  it('view=favorites returns only favorites', () => {
    const r = filterPrompts(prompts, { view: 'favorites', now: NOW });
    assert.deepStrictEqual(r.map(p => p.id), [1]);
  });
  it('view=recent sorts by updated desc and caps to recentLimit', () => {
    const r = filterPrompts(prompts, { view: 'recent', now: NOW, recentLimit: 2 });
    assert.deepStrictEqual(r.map(p => p.id), [1, 2]);
  });
  it('tag filter narrows to a tag', () => {
    const r = filterPrompts(prompts, { view: 'all', tag: 'review', now: NOW });
    assert.deepStrictEqual(r.map(p => p.id), [1, 2]);
  });
  it('query filter narrows by search', () => {
    const r = filterPrompts(prompts, { view: 'all', query: 'blog', now: NOW });
    assert.deepStrictEqual(r.map(p => p.id), [3]);
  });
  it('tag + query + view compose', () => {
    const r = filterPrompts(prompts, { view: 'favorites', tag: 'review', query: 'deep', now: NOW });
    assert.deepStrictEqual(r.map(p => p.id), [1]);
  });
});

describe('viewCounts', () => {
  it('reports all/favorites/recent counts', () => {
    const prompts = [
      mk({ id: 1, starred: 1, updated_at: '2026-06-23T00:00:00.000Z' }),
      mk({ id: 2, updated_at: '2026-06-22T00:00:00.000Z' }),
    ];
    const c = viewCounts(prompts, { now: NOW, recentLimit: 20 });
    assert.strictEqual(c.all, 2);
    assert.strictEqual(c.favorites, 1);
    assert.strictEqual(c.recent, 2);
  });
});

describe('highlightTitle — escape-safe <mark>', () => {
  it('wraps the matched span in <mark> and escapes html', () => {
    assert.strictEqual(highlightTitle('Deep review', 'review'), 'Deep <mark>review</mark>');
  });
  it('escapes html in the title', () => {
    assert.strictEqual(highlightTitle('<script>x</script>', ''), '&lt;script&gt;x&lt;/script&gt;');
  });
  it('escapes a title even while highlighting', () => {
    assert.strictEqual(highlightTitle('a <b> c', 'b'), 'a &lt;<mark>b</mark>&gt; c');
  });
  it('no match returns escaped title unchanged', () => {
    assert.strictEqual(highlightTitle('hello', 'zzz'), 'hello');
  });
});

// ---- #5: Frequent view (lifecycle "frequent" auto-derived from use_count) ----
describe('filterPrompts — frequent view', () => {
  it('keeps only prompts at or above FREQUENT_MIN uses, sorted by use_count desc', () => {
    const a = mk({ id: 1, title: 'a', use_count: 1 });
    const b = mk({ id: 2, title: 'b', use_count: FREQUENT_MIN });
    const c = mk({ id: 3, title: 'c', use_count: FREQUENT_MIN + 5 });
    const out = filterPrompts([a, b, c], { view: 'frequent' });
    assert.deepStrictEqual(out.map(p => p.id), [3, 2]);
  });
  it('is empty when nothing meets the threshold', () => {
    const a = mk({ id: 1, use_count: 0 });
    const b = mk({ id: 2, use_count: FREQUENT_MIN - 1 });
    assert.strictEqual(filterPrompts([a, b], { view: 'frequent' }).length, 0);
  });
  it('still honors tag + query within the frequent view', () => {
    const a = mk({ id: 1, title: 'review bugs', use_count: FREQUENT_MIN, tags: '["x"]' });
    const b = mk({ id: 2, title: 'refactor', use_count: FREQUENT_MIN, tags: '["y"]' });
    const out = filterPrompts([a, b], { view: 'frequent', query: 'review' });
    assert.deepStrictEqual(out.map(p => p.id), [1]);
  });
});

describe('viewCounts — frequent', () => {
  it('counts prompts meeting the frequent threshold', () => {
    const list = [mk({ id: 1, use_count: 0 }), mk({ id: 2, use_count: FREQUENT_MIN }), mk({ id: 3, use_count: FREQUENT_MIN + 1 })];
    assert.strictEqual(viewCounts(list).frequent, 2);
  });
});

// ---- #10: body-match snippet highlight ----
describe('highlightSnippet', () => {
  it('returns escaped snippet with the match wrapped in <mark>', () => {
    const p = mk({ content: 'Please review the server.js file for bugs' });
    const out = highlightSnippet(p, 'server.js');
    assert.ok(out.includes('<mark>server.js</mark>'), out);
  });
  it('reads body from content_html when present (tags stripped)', () => {
    const p = mk({ content_html: '<p>Refactor the <b>auth</b> module carefully</p>' });
    const out = highlightSnippet(p, 'auth');
    assert.ok(out.includes('<mark>auth</mark>'), out);
    assert.ok(!out.includes('<b>'), 'html tags should be stripped: ' + out);
  });
  it('returns empty string when the body does not contain the query', () => {
    const p = mk({ content: 'nothing relevant here' });
    assert.strictEqual(highlightSnippet(p, 'zzz'), '');
  });
  it('returns empty string for empty query', () => {
    const p = mk({ content: 'anything' });
    assert.strictEqual(highlightSnippet(p, ''), '');
  });
  it('escapes html in the body so the snippet is injection-safe', () => {
    const p = mk({ content: 'danger <script>alert(1)</script> needle here' });
    const out = highlightSnippet(p, 'needle');
    assert.ok(!out.includes('<script>'), 'must escape: ' + out);
    assert.ok(out.includes('<mark>needle</mark>'), out);
  });
});
