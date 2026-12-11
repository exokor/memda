'use strict';

// prompt-embeddings endpoints used to call embeddingsModule.init()
// (full DDL existence checks + provider selection on the sync better-sqlite3
// connection) on every single HTTP request. The fix memoizes success behind
// _ensureEmbeddingsInit() so init() only runs once the provider is actually
// selected, while still allowing retry on a later request if it wasn't.
//
// Handler extraction from api-memda.js's route dispatcher is impractical (the
// route table is one large function, not individually exported handlers), so
// this is a source-scan spec: it asserts the memoization
// helper is wired at both prompt-embeddings call sites and that the raw
// embeddingsModule.init() call is gone everywhere else in the file.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const SOURCE_PATH = path.join(__dirname, '..', 'api-memda.js');
// The handler-extraction refactor moved the
// prompt-embeddings/embeddings route handlers verbatim out of
// handleMemdaApi into http/context-api.js; the memoized helper
// definitions (_ensureEmbeddingsInit, _upsertEmbeddingForEntity) stayed in
// api-memda.js and are threaded to context-api.js as deps. Re-pinned to
// scan the new file for the handler-body assertions below.
const CONTEXT_API_PATH = path.join(__dirname, '..', 'http', 'context-api.js');

describe('api-memda prompt-embeddings init memoization', () => {
  const source = fs.readFileSync(SOURCE_PATH, 'utf8');
  const contextApiSource = fs.readFileSync(CONTEXT_API_PATH, 'utf8');

  it('defines a memoized _ensureEmbeddingsInit helper that only marks success', () => {
    // init() is now async (its DDL routes through brainWrite for a worker job
    // running against a read-only brain — see embeddings.js's createEmbeddingTables),
    // so the helper and its call site are both `async`/`await` now.
    assert.match(source, /async function _ensureEmbeddingsInit\s*\(\s*\)\s*{/,
      '_ensureEmbeddingsInit helper should exist');
    assert.match(source, /_embInitDone\s*=\s*await\s+embeddingsModule\.init\(\)\s*!==\s*false/,
      'helper should memoize only on success (init() returning false must allow retry)');
  });

  it('calls the memoized init helper (directly or via the shared upsert helper) at both prompt-embeddings endpoints', () => {
    const upsertBlock = contextApiSource.slice(contextApiSource.indexOf("'/api/memda/prompt-embeddings/upsert'"));
    const searchBlock = contextApiSource.slice(contextApiSource.indexOf("'/api/memda/prompt-embeddings/search'"));

    // Slice each block down to just its own handler body (up to the next route).
    const upsertHandler = upsertBlock.slice(0, upsertBlock.indexOf("if (p ===", 50));
    const searchHandler = searchBlock.slice(0, searchBlock.indexOf("if (p ===", 50));

    // prompt-embeddings/upsert now delegates to the shared
    // _upsertEmbeddingForEntity() helper (also used by the new generalized
    // /api/memda/embeddings/upsert route), which itself calls
    // _ensureEmbeddingsInit() — asserted separately below.
    assert.match(upsertHandler, /_upsertEmbeddingForEntity\(/,
      'prompt-embeddings/upsert should delegate to the shared embedding-upsert helper');
    assert.match(searchHandler, /_ensureEmbeddingsInit\(\)/,
      'prompt-embeddings/search should call the memoized init helper');

    const helperStart = source.indexOf('async function _upsertEmbeddingForEntity');
    const helperEnd = source.indexOf('\n}', helperStart);
    const helperBody = source.slice(helperStart, helperEnd);
    assert.match(helperBody, /_ensureEmbeddingsInit\(\)/,
      '_upsertEmbeddingForEntity should call the memoized init helper');
  });

  it('never calls embeddingsModule.init() directly outside the memoization helper', () => {
    const codeLines = source.split('\n').filter((line) => !/^\s*\/\//.test(line));
    const directCalls = codeLines.join('\n').match(/embeddingsModule\.init\(\)/g) || [];
    // The only occurrence of `embeddingsModule.init()` in actual code (not
    // comments) must be the one inside _ensureEmbeddingsInit's body.
    assert.equal(directCalls.length, 1,
      `expected exactly 1 embeddingsModule.init() call site (inside _ensureEmbeddingsInit), found ${directCalls.length}`);

    const helperStart = source.indexOf('function _ensureEmbeddingsInit');
    const helperEnd = source.indexOf('\n}', helperStart);
    const helperBody = source.slice(helperStart, helperEnd);
    assert.match(helperBody, /embeddingsModule\.init\(\)/,
      'the single init() call site must live inside _ensureEmbeddingsInit');
  });
});
