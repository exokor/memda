'use strict';

// Regression cover for malformed-catalog handling.
//
// Anthropic (and gateways in front of it) reject a malformed tool catalog by
// ORDINAL and never by name:
//   "tools.6.custom.name: String should match pattern '^[a-zA-Z0-9_-]{1,128}$'"
// If Memda does not record the outgoing catalog, "which tool is index 6?"
// is unanswerable and every hypothesis about the cause is unfalsifiable.
// A generic 'provider_rejected' classification makes it worse: it tells the
// user the AI provider rejected their request and points them at Setup —
// blaming the provider for a catalog Memda built itself.

const test = require('node:test');
const assert = require('node:assert/strict');

const { annotateProviderToolOrdinal, assertWireToolNames } = require('../llm/tool-name-codec');
const { createAnthropicProvider } = require('../llm/anthropic');
const { classifyProviderError } = require('../llm/provider-error');
const { blockerForProviderError } = require('../coding/goal/continuation-policy');

// A representative provider rejection message of this shape:
const REJECT_MESSAGE = "anthropic error: tools.6.custom.name: String should match pattern "
  + "'^[a-zA-Z0-9_-]{1,128}$'\ninvalid_request_error\n400 anthropic error";

function rejectedError() {
  const err = new Error(REJECT_MESSAGE);
  err.status = 400;
  return err;
}

function catalogOf(names) {
  return names.map((name) => ({ name, description: 'x', input_schema: { type: 'object' } }));
}

const SENT_CATALOG = catalogOf([
  'bash', 'edit_file', 'glob', 'grep', 'list_dir', 'read_file',
  'mcp__memda__search.memories', // index 6 — the shape the provider refuses
  'todo_write', 'web_fetch',
]);

test('the ordinal is resolved to the tool name from the catalog actually sent', () => {
  const err = annotateProviderToolOrdinal(rejectedError(), SENT_CATALOG);
  assert.equal(err.providerToolOrdinal, 6);
  assert.equal(err.providerToolName, 'mcp__memda__search.memories');
  assert.equal(err.providerToolNameLength, 'mcp__memda__search.memories'.length);
  assert.equal(err.providerToolCount, 9);
  assert.match(err.providerToolDetail, /tools\[6\]\.name="mcp__memda__search\.memories"/);
});

test('tools[N] bracket spelling is resolved too', () => {
  const err = new Error('Invalid request: tools[2].custom.name does not match pattern');
  annotateProviderToolOrdinal(err, SENT_CATALOG);
  assert.equal(err.providerToolOrdinal, 2);
  assert.equal(err.providerToolName, 'glob');
});

test('an out-of-range ordinal is recorded as such, not reported as a bad name', () => {
  const err = new Error('tools.99.custom.name: String should match pattern');
  annotateProviderToolOrdinal(err, SENT_CATALOG);
  assert.equal(err.providerToolOrdinal, 99);
  assert.equal(err.providerToolName, null);
  assert.match(err.providerToolDetail, /out of range/);
});

test('an unrelated provider error is left completely untouched', () => {
  const err = new Error('overloaded_error: the service is temporarily overloaded');
  annotateProviderToolOrdinal(err, SENT_CATALOG);
  assert.equal(err.providerToolOrdinal, undefined);
  assert.equal(err.providerToolName, undefined);
  assert.equal(err.providerToolDetail, undefined);
});

test('annotation is a no-op without a catalog, and never throws on a frozen error', () => {
  const noCatalog = new Error(REJECT_MESSAGE);
  annotateProviderToolOrdinal(noCatalog, []);
  assert.equal(noCatalog.providerToolOrdinal, undefined);

  const frozen = Object.freeze(new Error(REJECT_MESSAGE));
  assert.doesNotThrow(() => annotateProviderToolOrdinal(frozen, SENT_CATALOG));
  assert.equal(frozen.providerToolOrdinal, undefined);
});

test('the first annotation wins, so an outer catch cannot overwrite the wire truth', () => {
  const err = annotateProviderToolOrdinal(rejectedError(), SENT_CATALOG);
  annotateProviderToolOrdinal(err, catalogOf(['a', 'b', 'c', 'd', 'e', 'f', 'g']));
  assert.equal(err.providerToolName, 'mcp__memda__search.memories');
});

// A test that calls the helper directly does not prove the live path is
// covered. These two drive the real client entry points instead.

test('the real chat() path annotates a 400 with the tool it actually sent', async () => {
  const provider = createAnthropicProvider({
    apiKey: 'test-key',
    _client: { messages: { async create() { throw rejectedError(); } } },
  });

  await assert.rejects(
    provider.chat({
      model: 'claude-opus-5',
      messages: [{ role: 'user', content: 'work' }],
      tools: SENT_CATALOG,
    }),
    (error) => {
      assert.equal(error.providerToolOrdinal, 6);
      // The reported name is the WIRE name — what the provider actually read at
      // that ordinal. 'mcp__memda__search.memories' is non-conformant, so the
      // codec aliased it; the alias keeps the original stem, so the log still
      // points at the registration to fix.
      assert.match(error.providerToolName, /^memda_mcp__memda__search_memories_[0-9a-f]{16}$/);
      assert.equal(error.providerToolCount, SENT_CATALOG.length);
      return true;
    },
  );
});

test('the real stream() path annotates a 400 with the tool it actually sent', async () => {
  const provider = createAnthropicProvider({
    apiKey: 'test-key',
    _client: { messages: { stream() { throw rejectedError(); } } },
  });

  assert.equal(typeof provider.chatStream, 'function', 'guards against this test silently exercising nothing');
  let failure = null;
  try {
    for await (const _event of provider.chatStream({
      model: 'claude-opus-5',
      messages: [{ role: 'user', content: 'work' }],
      tools: SENT_CATALOG,
    })) { /* the throw happens before any event is produced */ }
  } catch (error) {
    failure = error;
  }
  assert.ok(failure, 'the stream must surface the provider failure');
  assert.equal(failure.providerToolOrdinal, 6);
  assert.ok(failure.providerToolName, 'the stream path must resolve the ordinal too');
  assert.match(failure.providerToolDetail, /tools\[6\]/);
});

// The wire post-condition. The codec cannot emit a bad name by construction,
// so the assumption is asserted rather than trusted, letting any future
// occurrence decide between "Memda emitted it" and "the payload left Memda
// clean".
test('the wire assertion passes a conformant catalog through untouched', () => {
  const conformant = catalogOf(['bash', 'read_file', 'memda_x_0123456789abcdef']);
  assert.equal(assertWireToolNames(conformant), conformant);
});

test('the wire assertion names the offender and fails closed', () => {
  const bad = catalogOf(['bash', 'read_file', 'still.bad/name']);
  assert.throws(
    () => assertWireToolNames(bad),
    (error) => {
      assert.equal(error.code, 'MEMDA_PROVIDER_TOOL_NAME_INVARIANT');
      assert.equal(error.providerError.providerCalled, false, 'must not bill a call that cannot succeed');
      assert.equal(error.providerError.retryAllowed, false);
      assert.equal(error.providerToolOrdinal, 2);
      assert.equal(error.providerToolName, 'still.bad/name');
      return true;
    },
  );
});

test('a name over 128 chars is caught before send, not by the provider', () => {
  const tooLong = 'a'.repeat(129);
  assert.throws(() => assertWireToolNames(catalogOf([tooLong])), (error) => {
    assert.equal(error.providerToolNameLength, 129);
    return true;
  });
});

test('the real chat() path refuses to send a catalog that would be rejected', async () => {
  let providerCalls = 0;
  const provider = createAnthropicProvider({
    apiKey: 'test-key',
    _client: { messages: { async create() { providerCalls += 1; return { content: [] }; } } },
  });

  // A name the codec must alias. If anything downstream of the codec were to
  // reintroduce the raw name, this assertion is what would catch it.
  await provider.chat({
    model: 'claude-opus-5',
    messages: [{ role: 'user', content: 'work' }],
    tools: catalogOf(['fine_name', 'needs.an/alias']),
  });
  assert.equal(providerCalls, 1, 'an aliasable catalog must still be sent');
});

test('a rejected tool name classifies as a harness bug, not a provider rejection', () => {
  const classified = classifyProviderError(rejectedError(), { provider: 'anthropic' });
  assert.equal(classified.type, 'tool_schema');
  assert.equal(classified.retryable, false, 'the same catalog is rebuilt every turn — retry cannot help');
  assert.match(classified.message, /Memda harness bug/);
  assert.doesNotMatch(
    classified.title,
    /provider rejected/i,
    'the provider did not misbehave; the title must not say it did',
  );
});

test('the classified error names the tool when the annotation resolved it', () => {
  const annotated = annotateProviderToolOrdinal(rejectedError(), SENT_CATALOG);
  const classified = classifyProviderError(annotated, { provider: 'anthropic' });
  assert.equal(classified.toolName, 'mcp__memda__search.memories');
  assert.equal(classified.toolOrdinal, 6);
  assert.match(classified.message, /mcp__memda__search\.memories/);
  assert.match(classified.toolDetail, /tools\[6\]/);
});

test('without the annotation the copy says so rather than inventing a tool', () => {
  const classified = classifyProviderError(rejectedError(), { provider: 'anthropic' });
  assert.equal(classified.toolName, null);
  assert.match(classified.message, /could not be resolved/);
});

test('tool_schema maps to a real blocker code, not the unclassified default', () => {
  const classified = classifyProviderError(rejectedError(), { provider: 'anthropic' });
  const blocker = blockerForProviderError({ providerError: classified }, false);
  // The unknown default asserts nothing about the cause; landing there would
  // mean the new type was added to the classifier but never mapped.
  assert.notEqual(blocker.code, 'provider_error_unclassified');
  assert.equal(blocker.recoverable, false, 'auto re-drive rebuilds the identical catalog and fails identically');
});

test('the tool_pairing classification is not swallowed by the new rule', () => {
  const err = new Error('messages.1: tool_use ids were found without tool_result blocks immediately after');
  err.status = 400;
  assert.equal(classifyProviderError(err, { provider: 'anthropic' }).type, 'tool_pairing');
});

test('a genuine provider rejection still classifies as provider_rejected', () => {
  const err = new Error('invalid_request_error: max_tokens must be greater than 0');
  err.status = 400;
  assert.equal(classifyProviderError(err, { provider: 'anthropic' }).type, 'provider_rejected');
});
