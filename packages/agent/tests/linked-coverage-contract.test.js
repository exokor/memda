'use strict';

// The coverage contract over the CORE surface of mcp-contract.js's MCP_TOOLS (plugin-exposed MCP
// tools are partitioned out — see CORE_MCP_TOOLS below).
//
//   (a) every served tool name is in exactly one of LINKED_SOURCE_READ_TOOLS /
//       NON_READER_TOOLS, and no name in either list is missing from MCP_TOOLS —
//       a new reader added without a bucket fails.
//   (b) every reader that is NOT in COVERAGE_PENDING declares `coverage` in its
//       success outputSchema (the non-error branch of a `oneOf`). Vacuous today
//       (every reader is still pending) and enforced as readers are adopted.
//   (c) COVERAGE_PENDING ⊆ LINKED_SOURCE_READ_TOOLS.
//
// Each checker is exercised on a synthetic list/schema too, so the test proves the
// checker fails on a fake untagged reader rather than merely passing vacuously.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { MCP_TOOLS } = require('../mcp-contract');
const { partitionServedTools } = require('./helpers/mcp-plugin-surface');
const {
  LINKED_SOURCE_READ_TOOLS,
  NON_READER_TOOLS,
  COVERAGE_PENDING,
  COVERAGE_NOTICE_SCHEMA,
} = require('../lib/linked-coverage');

// MCP_TOOLS is the CORE surface plus any MCP-exposed plugin tool (packages/shared/plugin-host
// tools.register({ mcp: { expose: true } }) — the voice plugin in this tree). The coverage
// contract is about the CORE reader surface: the OSS export has no `plugins/`, so a plugin tool is
// not classified here (it carries its plugin-declared annotation, never a core bucket).
const { core: CORE_MCP_TOOLS } = partitionServedTools(MCP_TOOLS);

/**
 * Names that are in both buckets or in neither — i.e. not classified exactly once.
 * @returns {Array<{name: string, reason: 'in_both'|'in_neither'}>}
 */
function partitionViolations(names, readers, nonReaders) {
  const readerSet = new Set(readers);
  const nonReaderSet = new Set(nonReaders);
  const violations = [];
  for (const name of names) {
    const inReaders = readerSet.has(name);
    const inNonReaders = nonReaderSet.has(name);
    if (inReaders === inNonReaders) {
      violations.push({ name, reason: inReaders ? 'in_both' : 'in_neither' });
    }
  }
  return violations;
}

/** Names listed in either bucket that MCP_TOOLS does not serve (stale/typo entries). */
function namesMissingFromContract(names, readers, nonReaders) {
  const known = new Set(names);
  return [...readers, ...nonReaders].filter((name) => !known.has(name));
}

/**
 * The success branch of a tool's outputSchema: for a `oneOf`/`anyOf` union it is the
 * branch that does not require `error` (mcp-tool-registry.js's slackReadOutput pairs a
 * success schema with the error schema).
 */
function successOutputBranch(schema) {
  if (!schema || typeof schema !== 'object') return null;
  for (const unionKey of ['oneOf', 'anyOf']) {
    const branches = schema[unionKey];
    if (!Array.isArray(branches)) continue;
    const success = branches.filter((branch) => !(branch
      && typeof branch === 'object'
      && Array.isArray(branch.required)
      && branch.required.includes('error')));
    return success.length > 0 ? success[0] : null;
  }
  return schema;
}

/** True when the tool declares `coverage` in its success outputSchema. */
function declaresCoverage(tool) {
  if (!tool || typeof tool !== 'object') return false;
  const branch = successOutputBranch(tool.outputSchema);
  return Boolean(branch && branch.properties && branch.properties.coverage);
}

/** True when the tool declares `coverage_notice` in its success outputSchema. */
function declaresCoverageNotice(tool) {
  if (!tool || typeof tool !== 'object') return false;
  const branch = successOutputBranch(tool.outputSchema);
  return Boolean(branch && branch.properties && branch.properties.coverage_notice);
}

const SERVED_NAMES = CORE_MCP_TOOLS.map((tool) => tool.name);

test('every MCP_TOOLS name is classified in exactly one bucket', () => {
  assert.deepEqual(partitionViolations(SERVED_NAMES, LINKED_SOURCE_READ_TOOLS, NON_READER_TOOLS), []);
  assert.deepEqual(namesMissingFromContract(SERVED_NAMES, LINKED_SOURCE_READ_TOOLS, NON_READER_TOOLS), []);

  // the partition is exact: disjoint, and together they are the served surface
  assert.equal(LINKED_SOURCE_READ_TOOLS.length + NON_READER_TOOLS.length, SERVED_NAMES.length);
  const union = new Set([...LINKED_SOURCE_READ_TOOLS, ...NON_READER_TOOLS]);
  assert.equal(union.size, SERVED_NAMES.length);
  for (const name of SERVED_NAMES) assert.ok(union.has(name), `${name} is classified`);
});

test('the checker fails on a synthetic untagged reader (the fake this test must catch)', () => {
  const FAKE_READER = 'memda_fake_reader_without_a_bucket';
  const withFake = [...SERVED_NAMES, FAKE_READER];
  const violations = partitionViolations(withFake, LINKED_SOURCE_READ_TOOLS, NON_READER_TOOLS);
  assert.deepEqual(violations, [{ name: FAKE_READER, reason: 'in_neither' }]);

  // ... and the complementary direction: a name in both buckets is not a classification
  assert.deepEqual(
    partitionViolations(['a_reader', 'a_writer'], ['a_reader'], ['a_reader', 'a_writer']),
    [{ name: 'a_reader', reason: 'in_both' }]
  );

  // a bucket entry the contract does not serve is stale and must be reported
  assert.deepEqual(namesMissingFromContract(SERVED_NAMES, [...LINKED_SOURCE_READ_TOOLS, 'memda_ghost_tool'], []), ['memda_ghost_tool']);
});

test('every adopted reader declares coverage in its success outputSchema', () => {
  const adopted = LINKED_SOURCE_READ_TOOLS.filter((name) => !COVERAGE_PENDING.includes(name));
  const byName = new Map(CORE_MCP_TOOLS.map((tool) => [tool.name, tool]));
  const missing = adopted.filter((name) => !declaresCoverage(byName.get(name)));
  assert.deepEqual(missing, [], 'a reader left COVERAGE_PENDING without coverage in its success outputSchema');

  // the ratchet only moves one way: every reader is either adopted (checked above) or pending
  assert.ok(adopted.length > 0, 'adopted the Slack readers; adoption cannot fall back to zero');
  assert.equal(COVERAGE_PENDING.length + adopted.length, LINKED_SOURCE_READ_TOOLS.length);
});

test('the coverage checker reads the non-error branch of a oneOf schema', () => {
  const ERROR_SCHEMA = {
    type: 'object',
    properties: { error: { type: 'object', properties: { code: { type: 'string' } } } },
    required: ['error'],
    additionalProperties: false,
  };
  const successWithout = { type: 'object', properties: { messages: { type: 'array' } }, required: ['messages'], additionalProperties: false };
  const successWith = { ...successWithout, properties: { ...successWithout.properties, coverage: { type: 'object' } } };

  assert.equal(declaresCoverage({ name: 'x', outputSchema: { oneOf: [successWith, ERROR_SCHEMA] } }), true);
  assert.equal(declaresCoverage({ name: 'x', outputSchema: { oneOf: [successWithout, ERROR_SCHEMA] } }), false);
  // coverage on the ERROR branch is not adoption
  assert.equal(declaresCoverage({ name: 'x', outputSchema: { oneOf: [successWithout, { ...ERROR_SCHEMA, properties: { ...ERROR_SCHEMA.properties, coverage: { type: 'object' } } }] } }), false);
  // a plain (non-union) schema is its own success branch
  assert.equal(declaresCoverage({ name: 'x', outputSchema: successWith }), true);
  assert.equal(declaresCoverage({ name: 'x', outputSchema: successWithout }), false);
  assert.equal(declaresCoverage({ name: 'x' }), false);
  assert.equal(declaresCoverage(null), false);
});

// The notice is a served field, so every reader's SUCCESS schema must
// declare it — a strict schema (`additionalProperties: false`) would otherwise reject it.
test('every reader declares coverage_notice in its success outputSchema (optional string)', () => {
  const byName = new Map(MCP_TOOLS.map((tool) => [tool.name, tool]));
  const missing = LINKED_SOURCE_READ_TOOLS.filter((name) => !declaresCoverageNotice(byName.get(name)));
  assert.deepEqual(missing, [], 'a reader whose success outputSchema drops the in-result notice');

  for (const name of LINKED_SOURCE_READ_TOOLS) {
    const branch = successOutputBranch(byName.get(name).outputSchema);
    assert.deepEqual(branch.properties.coverage_notice, COVERAGE_NOTICE_SCHEMA, `${name} declares the notice as a plain string`);
    const required = Array.isArray(branch.required) ? branch.required : [];
    assert.equal(required.includes('coverage_notice'), false, `${name}: a complete read carries no notice`);
  }

  // the checker reads the non-error branch, and needs a `properties` bag to find anything
  const ERROR_SCHEMA = { type: 'object', properties: { error: { type: 'object' } }, required: ['error'], additionalProperties: false };
  const success = { type: 'object', properties: { coverage_notice: { type: 'string' } }, additionalProperties: false };
  assert.equal(declaresCoverageNotice({ name: 'x', outputSchema: { oneOf: [success, ERROR_SCHEMA] } }), true);
  assert.equal(declaresCoverageNotice({ name: 'x', outputSchema: { oneOf: [{ type: 'object', properties: {} }, ERROR_SCHEMA] } }), false);
  // a notice only on the ERROR branch is not a declaration
  assert.equal(declaresCoverageNotice({ name: 'x', outputSchema: { oneOf: [{ type: 'object', properties: {} }, { ...ERROR_SCHEMA, properties: { coverage_notice: { type: 'string' } } }] } }), false);
  assert.equal(declaresCoverageNotice({ name: 'x', outputSchema: success }), true);
  assert.equal(declaresCoverageNotice({ name: 'x' }), false);
  assert.equal(declaresCoverageNotice(null), false);
});

// shared-agent-memory (lib/agent-memory-tools.js): an explicit pin of the intent behind
// the three new served names, so the generic partition above cannot hide a flip — recall and read
// are scoped readers (bounded ranked page / one stored note, both derived in
// lib/linked-coverage-derive.js) and record is the writer of the family.
test('the shared-agent-memory tools are classified reader/reader/writer', () => {
  for (const name of ['memda_memory_recall', 'memda_memory_read']) {
    assert.ok(LINKED_SOURCE_READ_TOOLS.includes(name), `${name} is a linked-source reader`);
    assert.equal(NON_READER_TOOLS.includes(name), false, `${name} is not a writer/status tool`);
  }
  assert.ok(NON_READER_TOOLS.includes('memda_memory_record'), 'memda_memory_record writes, it does not read a source');
  assert.equal(LINKED_SOURCE_READ_TOOLS.includes('memda_memory_record'), false);
});

test('COVERAGE_PENDING is a subset of LINKED_SOURCE_READ_TOOLS', () => {
  const readers = new Set(LINKED_SOURCE_READ_TOOLS);
  const strays = COVERAGE_PENDING.filter((name) => !readers.has(name));
  assert.deepEqual(strays, []);
  assert.equal(new Set(COVERAGE_PENDING).size, COVERAGE_PENDING.length, 'COVERAGE_PENDING has no duplicates');
});

// github-connected-accounts: the three served GitHub names are classified reader/reader/status,
// and the two readers adopt
// the envelope on the day they are declared (lib/linked-coverage-derive.js derives it), so nothing
// is left pending and the ratchet above cannot go vacuous.
test('the GitHub tools are classified reader/reader/non-reader', () => {
  for (const name of ['memda_github_read', 'memda_github_search']) {
    assert.ok(LINKED_SOURCE_READ_TOOLS.includes(name), `${name} is a linked-source reader`);
    assert.equal(NON_READER_TOOLS.includes(name), false, `${name} is not a status tool`);
    assert.equal(COVERAGE_PENDING.includes(name), false, `${name} adopts the envelope on the day it is declared`);
  }
  assert.ok(NON_READER_TOOLS.includes('memda_github_accounts'), 'memda_github_accounts is local configuration/status metadata');
  assert.equal(LINKED_SOURCE_READ_TOOLS.includes('memda_github_accounts'), false);
});
