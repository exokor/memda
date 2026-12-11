'use strict';

// (session-overview full-history-search design): table-driven coverage for
// the shared query grammar (public/js/session-search-grammar.js, CJS shim
// lib/session-search-grammar.js — same pattern as lib/standup-stale-followup.js). Pure,
// DOM-free parsing: quoted phrases, each field operator, unknown-colon tokens/URLs staying
// plain terms, and the prefixTerm eligibility computation.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { parseSearchQuery, KNOWN_OPERATORS, DEBOUNCE_MS, MIN_CHARS } = require('../lib/session-search-grammar');

describe('parseSearchQuery', () => {
  const cases = [
    {
      name: 'empty query',
      input: '',
      expect: { core: '', phrases: [], filters: {}, prefixTerm: '' },
    },
    {
      name: 'whitespace-only query',
      input: '   ',
      expect: { core: '', phrases: [], filters: {}, prefixTerm: '' },
    },
    {
      name: 'plain terms only',
      input: 'postgres upload',
      expect: { core: 'postgres upload', phrases: [], filters: {}, prefixTerm: 'upload' },
    },
    {
      name: 'single quoted phrase',
      input: '"image upload"',
      expect: { core: '"image upload"', phrases: ['image upload'], filters: {}, prefixTerm: '' },
    },
    {
      name: 'quoted phrase plus plain terms',
      input: 'foo "image upload" bar',
      expect: { core: 'foo "image upload" bar', phrases: ['image upload'], filters: {}, prefixTerm: 'bar' },
    },
    {
      name: 'provider operator',
      input: 'provider:codex',
      expect: { core: '', phrases: [], filters: { provider: 'codex' }, prefixTerm: '' },
    },
    {
      name: 'branch operator',
      input: 'branch:main',
      expect: { core: '', phrases: [], filters: { branch: 'main' }, prefixTerm: '' },
    },
    {
      name: 'project operator',
      input: 'project:tools',
      expect: { core: '', phrases: [], filters: { project: 'tools' }, prefixTerm: '' },
    },
    {
      name: 'lane operator',
      input: 'lane:needs_user',
      expect: { core: '', phrases: [], filters: { lane: 'needs_user' }, prefixTerm: '' },
    },
    {
      name: 'status operator',
      input: 'status:running',
      expect: { core: '', phrases: [], filters: { status: 'running' }, prefixTerm: '' },
    },
    {
      name: 'source operator',
      input: 'source:codex',
      expect: { core: '', phrases: [], filters: { source: 'codex' }, prefixTerm: '' },
    },
    {
      name: 'is operator (live)',
      input: 'is:live',
      expect: { core: '', phrases: [], filters: { is: 'live' }, prefixTerm: '' },
    },
    {
      name: 'is operator (deferred)',
      input: 'is:deferred',
      expect: { core: '', phrases: [], filters: { is: 'deferred' }, prefixTerm: '' },
    },
    {
      name: 'is operator (closed)',
      input: 'is:closed',
      expect: { core: '', phrases: [], filters: { is: 'closed' }, prefixTerm: '' },
    },
    {
      name: 'operators are case-insensitive on the key and lowercased on the value',
      input: 'PROVIDER:Codex STATUS:Running',
      expect: { core: '', phrases: [], filters: { provider: 'codex', status: 'running' }, prefixTerm: '' },
    },
    {
      name: 'operator with a quoted value',
      input: 'branch:"feature/x y" postgres',
      expect: { core: 'postgres', phrases: [], filters: { branch: 'feature/x y' }, prefixTerm: 'postgres' },
    },
    {
      name: 'combined: operator + phrase + plain term (example)',
      input: 'provider:codex "image upload"',
      expect: { core: '"image upload"', phrases: ['image upload'], filters: { provider: 'codex' }, prefixTerm: '' },
    },
    {
      name: 'unknown-key colon token is a plain term, not swallowed',
      input: 'foo:bar',
      expect: { core: 'foo:bar', phrases: [], filters: {}, prefixTerm: 'foobar' },
    },
    {
      name: 'URL with scheme is a plain term (scheme is not a known operator name)',
      input: 'https://example.com/path?x=1',
      expect: { core: 'https://example.com/path?x=1', phrases: [], filters: {} },
    },
    {
      name: 'bare operator with no value falls through as a plain term',
      input: 'provider: postgres',
      expect: { core: 'provider: postgres', phrases: [], filters: {}, prefixTerm: 'postgres' },
    },
    {
      name: 'last token is a phrase -> no prefix eligibility',
      input: 'postgres "db lock"',
      expect: { core: 'postgres "db lock"', phrases: ['db lock'], filters: {}, prefixTerm: '' },
    },
    {
      name: 'last token is an operator -> no prefix eligibility',
      input: 'postgres provider:codex',
      expect: { core: 'postgres', phrases: [], filters: { provider: 'codex' }, prefixTerm: '' },
    },
    {
      name: 'last token under 3 chars -> no prefix eligibility',
      input: 'postgres ab',
      expect: { core: 'postgres ab', phrases: [], filters: {}, prefixTerm: '' },
    },
  ];

  for (const testCase of cases) {
    it(testCase.name, () => {
      const result = parseSearchQuery(testCase.input);
      assert.equal(result.core, testCase.expect.core, 'core mismatch');
      assert.deepEqual(result.phrases, testCase.expect.phrases, 'phrases mismatch');
      assert.deepEqual(result.filters, testCase.expect.filters, 'filters mismatch');
      if (testCase.expect.prefixTerm !== undefined) {
        assert.equal(result.prefixTerm, testCase.expect.prefixTerm, 'prefixTerm mismatch');
      }
    });
  }

  it('exposes the known operator list used for parsing', () => {
    assert.deepEqual(KNOWN_OPERATORS.slice().sort(), ['branch', 'is', 'lane', 'project', 'provider', 'source', 'status']);
  });

  it('exposes the shared debounce/min-chars constants both search surfaces use', () => {
    assert.equal(DEBOUNCE_MS, 300);
    assert.equal(MIN_CHARS, 2);
  });

  it('handles a non-string input without throwing', () => {
    assert.doesNotThrow(() => parseSearchQuery(null));
    assert.doesNotThrow(() => parseSearchQuery(undefined));
    assert.equal(parseSearchQuery(null).core, '');
  });
});
