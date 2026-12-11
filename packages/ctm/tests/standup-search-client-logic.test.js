'use strict';

// The Overview client is a
// monolithic browser script (public/index.html) with no module boundary, same constraint noted
// in tests/standup-desired-restore-sentinel.test.js. Two pieces of the client wiring
// are small enough, and important enough (one is XSS-adjacent), to extract by brace-balancing
// and run for real in a vm sandbox rather than reimplementing them here (which could drift from
// the shipped code):
//   - standupSanitizeServerSnippet: server search snippets can embed literal <mark>...</mark>
//     spans from FTS5 highlight() output — this must escape everything else and re-allow ONLY
//     that exact tag, never pass through arbitrary server-supplied HTML.
//   - standupServerActiveMatchIndex: the id -> {matchField, matchSnippet} lookup the client
//     unions Tier-1 local matches against, gated on the server response actually answering the
//     CURRENT query (never a stale in-flight response for an older keystroke).

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const { extractFunctionSource } = require('./helpers/source-slice');

const INDEX_HTML_PATH = path.join(__dirname, '..', 'public', 'index.html');
const CORE_UTIL_PATH = path.join(__dirname, '..', 'public', 'js', 'core', '01-util.js');


let html;
let coreUtil;
before(() => {
  assert.ok(fs.existsSync(INDEX_HTML_PATH), 'public/index.html must exist');
  html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
  coreUtil = fs.readFileSync(CORE_UTIL_PATH, 'utf8');
});

describe('standupSanitizeServerSnippet (server snippet sanitization)', () => {
  function run(text) {
    const source = [
      extractFunctionSource(coreUtil, 'escHtml').text,
      extractFunctionSource(html, 'standupEsc').text,
      extractFunctionSource(html, 'standupSanitizeServerSnippet').text,
    ].join('\n');
    const sandbox = {};
    const context = vm.createContext(sandbox);
    vm.runInContext(`${source}\nthis.__result = standupSanitizeServerSnippet(${JSON.stringify(text)});`, context);
    return sandbox.__result;
  }

  it('re-allows a literal <mark> highlight span from the engine', () => {
    assert.equal(run('the <mark>postgres</mark> migration ran fine'), 'the <mark class="standup-search-hit">postgres</mark> migration ran fine');
  });

  it('escapes an arbitrary injected <script> tag rather than passing it through', () => {
    const out = run('<script>alert(1)</script> hi');
    assert.equal(out.includes('<script>'), false);
    assert.match(out, /&lt;script&gt;/);
  });

  it('escapes an injected onerror-bearing <img> tag', () => {
    const out = run('<img src=x onerror=alert(1)>');
    assert.equal(out.includes('<img'), false);
    assert.match(out, /&lt;img/);
  });

  it('escapes a fake <mark onclick=...> attribute attempt — only bare <mark> is re-allowed', () => {
    const out = run('<mark onclick="evil()">text</mark>');
    // The literal string "<mark onclick=..." does NOT match the exact &lt;mark&gt; sequence
    // the sanitizer re-allows, so it stays fully escaped rather than becoming a real tag.
    assert.equal(out.includes('<mark onclick'), false);
    assert.match(out, /&lt;mark onclick/);
  });

  it('handles plain text with no mark tags (the analysisFts source strips tags server-side)', () => {
    assert.equal(run('plain snippet text'), 'plain snippet text');
  });

  it('handles multiple mark spans in one snippet', () => {
    assert.equal(
      run('<mark>foo</mark> and <mark>bar</mark>'),
      '<mark class="standup-search-hit">foo</mark> and <mark class="standup-search-hit">bar</mark>',
    );
  });

  it('handles null/undefined without throwing', () => {
    assert.equal(run(null), '');
    assert.equal(run(undefined), '');
  });
});

describe('standupServerActiveMatchIndex (active union index)', () => {
  function run(query, searchState) {
    const source = extractFunctionSource(html, 'standupServerActiveMatchIndex').text;
    const sandbox = {
      state: { standup: { search: searchState } },
      __query: query,
    };
    const context = vm.createContext(sandbox);
    vm.runInContext(`${source}\nthis.__result = Array.from(standupServerActiveMatchIndex(this.__query).entries());`, context);
    return new Map(sandbox.__result);
  }

  it('builds an id -> match entry map when the server response answers the current query', () => {
    const index = run('postgres', {
      serverQuery: 'postgres',
      active: [{ id: 'ctm-1', matchField: 'message', matchSnippet: 'hit' }],
    });
    assert.equal(index.size, 1);
    assert.deepEqual(index.get('ctm-1'), { id: 'ctm-1', matchField: 'message', matchSnippet: 'hit' });
  });

  it('returns an empty index when the server response is for a DIFFERENT (stale) query', () => {
    const index = run('postgres', {
      serverQuery: 'old-query',
      active: [{ id: 'ctm-1', matchField: 'message', matchSnippet: 'hit' }],
    });
    assert.equal(index.size, 0);
  });

  it('returns an empty index for an empty query', () => {
    const index = run('', { serverQuery: '', active: [{ id: 'ctm-1' }] });
    assert.equal(index.size, 0);
  });

  it('skips active entries with no id', () => {
    const index = run('postgres', {
      serverQuery: 'postgres',
      active: [{ matchField: 'message' }, { id: 'ctm-2' }],
    });
    assert.deepEqual([...index.keys()], ['ctm-2']);
  });
});
