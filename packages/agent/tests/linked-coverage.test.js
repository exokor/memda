'use strict';

// Unit contract for the shared coverage envelope. Reads the module the way mcp-server.js
// and its callers will, with no I/O and no fixtures.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  GAP_CODES,
  buildCoverage,
  coverageNoticeLines,
  toolResultContent,
  withCoverageSchema,
  COVERAGE_SCHEMA,
  COVERAGE_NOTICE_SCHEMA,
  LINKED_SOURCE_READ_TOOLS,
  NON_READER_TOOLS,
  COVERAGE_PENDING,
} = require('../lib/linked-coverage');

const ANCHOR = { kind: 'slack_message', id: 'C123:1700000000.000100', url: 'https://example.slack.com/archives/C123/p1700000000000100' };
const FETCHED = { count: 1, first: '1700000000.000100', last: '1700000000.000100' };

function gap(overrides = {}) {
  return { code: 'more_after', detail: 'newer messages exist', next: null, ...overrides };
}

test('the module exports exactly the documented surface (+ withCoverageSchema, COVERAGE_NOTICE_SCHEMA)', () => {
  const api = require('../lib/linked-coverage');
  assert.deepEqual(Object.keys(api).sort(), [
    'COVERAGE_NOTICE_SCHEMA',
    'COVERAGE_PENDING',
    'COVERAGE_SCHEMA',
    'GAP_CODES',
    'LINKED_SOURCE_READ_TOOLS',
    'NON_READER_TOOLS',
    'buildCoverage',
    'coverageNoticeLines',
    'toolResultContent',
    'withCoverageSchema',
  ]);
});

// The notice field's schema, and the decorator that declares it.
test('COVERAGE_NOTICE_SCHEMA is an optional string, declared by withCoverageSchema', () => {
  assert.deepEqual(COVERAGE_NOTICE_SCHEMA, { type: 'string' });
  assert.ok(Object.isFrozen(COVERAGE_NOTICE_SCHEMA), 'COVERAGE_NOTICE_SCHEMA is frozen');

  const decorated = withCoverageSchema({
    type: 'object',
    properties: { messages: { type: 'array' } },
    required: ['messages'],
    additionalProperties: false,
  });
  assert.equal(decorated.properties.coverage, COVERAGE_SCHEMA);
  assert.equal(decorated.properties.coverage_notice, COVERAGE_NOTICE_SCHEMA);
  assert.deepEqual(decorated.properties.messages, { type: 'array' }, 'existing properties survive');
  assert.deepEqual(decorated.required, ['messages'], 'the notice is never required');
  assert.equal(decorated.additionalProperties, false);

  // no schema at all: an open object with both declared, still nothing required
  const fromNothing = withCoverageSchema(undefined);
  assert.equal(fromNothing.type, 'object');
  assert.equal(fromNothing.properties.coverage_notice, COVERAGE_NOTICE_SCHEMA);
  assert.equal(fromNothing.required, undefined);
});

test('complete === (gaps.length === 0), and never inferred from a short page', () => {
  const complete = buildCoverage({ anchor: ANCHOR, shape: 'single', fetched: { count: 1 } });
  assert.equal(complete.complete, true);
  assert.deepEqual(complete.gaps, []);
  assert.equal(complete.fetched.count, 1, 'a 1-item page is complete only because gaps is empty');

  const incomplete = buildCoverage({ anchor: ANCHOR, shape: 'window', fetched: FETCHED, gaps: [gap()] });
  assert.equal(incomplete.complete, false);
  assert.equal(incomplete.gaps.length, 1);

  // gaps defaults to [] — an omitted list is the earned-complete case, not a silent gap.
  assert.equal(buildCoverage({ anchor: ANCHOR, shape: 'ranked', fetched: { count: 0 } }).complete, true);
});

test('the envelope carries anchor/shape/fetched/complete/gaps in that order', () => {
  const coverage = buildCoverage({ anchor: ANCHOR, shape: 'thread', fetched: FETCHED, gaps: [gap({ code: 'more_replies', next: { tool: 'memda_slack_read_thread', args: { channel: 'C123', ts: '1.0' } } })] });
  assert.deepEqual(Object.keys(coverage), ['anchor', 'shape', 'fetched', 'complete', 'gaps']);
  assert.deepEqual(coverage.anchor, { kind: 'slack_message', id: ANCHOR.id, url: ANCHOR.url });
  assert.equal(coverage.shape, 'thread');
  assert.deepEqual(coverage.fetched, { count: 1, first: FETCHED.first, last: FETCHED.last });
  assert.deepEqual(coverage.gaps[0], {
    code: 'more_replies',
    detail: 'newer messages exist',
    next: { tool: 'memda_slack_read_thread', args: { channel: 'C123', ts: '1.0' } },
  });
});

test('every GAP_CODES member is accepted, for every shape', () => {
  for (const code of GAP_CODES) {
    for (const shape of ['single', 'window', 'thread', 'page', 'ranked', 'composite']) {
      const coverage = buildCoverage({ anchor: ANCHOR, shape, fetched: { count: 2 }, gaps: [gap({ code })] });
      assert.equal(coverage.gaps[0].code, code);
      assert.equal(coverage.complete, false);
    }
  }
  assert.ok(Object.isFrozen(GAP_CODES), 'GAP_CODES is frozen');
  assert.equal(new Set(GAP_CODES).size, GAP_CODES.length, 'GAP_CODES has no duplicates');
});

test('buildCoverage throws TypeError on every programming error', () => {
  // unknown gap code
  assert.throws(
    () => buildCoverage({ anchor: ANCHOR, shape: 'page', fetched: { count: 1 }, gaps: [gap({ code: 'more_somewhere' })] }),
    (err) => err instanceof TypeError && /unknown gap code: more_somewhere/.test(err.message)
  );
  // unknown shape
  assert.throws(
    () => buildCoverage({ anchor: ANCHOR, shape: 'neighborhood', fetched: { count: 1 } }),
    (err) => err instanceof TypeError && /unknown shape: neighborhood/.test(err.message)
  );
  // missing shape
  assert.throws(() => buildCoverage({ anchor: ANCHOR, fetched: { count: 1 } }), TypeError);
  // non-string detail
  assert.throws(() => buildCoverage({ anchor: ANCHOR, shape: 'page', fetched: { count: 1 }, gaps: [gap({ detail: 7 })] }), TypeError);
  assert.throws(() => buildCoverage({ anchor: ANCHOR, shape: 'page', fetched: { count: 1 }, gaps: [{ code: 'more_after', next: null }] }), TypeError);
  // next without a string tool and object args
  assert.throws(() => buildCoverage({ anchor: ANCHOR, shape: 'page', fetched: { count: 1 }, gaps: [gap({ next: { args: {} } })] }), TypeError);
  assert.throws(() => buildCoverage({ anchor: ANCHOR, shape: 'page', fetched: { count: 1 }, gaps: [gap({ next: { tool: 3, args: {} } })] }), TypeError);
  assert.throws(() => buildCoverage({ anchor: ANCHOR, shape: 'page', fetched: { count: 1 }, gaps: [gap({ next: { tool: 'memda_slack_search', args: 'query' } })] }), TypeError);
  assert.throws(() => buildCoverage({ anchor: ANCHOR, shape: 'page', fetched: { count: 1 }, gaps: [gap({ next: { tool: 'memda_slack_search', args: ['query'] } })] }), TypeError);
  assert.throws(() => buildCoverage({ anchor: ANCHOR, shape: 'page', fetched: { count: 1 }, gaps: [gap({ next: { tool: 'memda_slack_search', args: null } })] }), TypeError);
  assert.throws(() => buildCoverage({ anchor: ANCHOR, shape: 'page', fetched: { count: 1 }, gaps: [gap({ next: 'memda_slack_search' })] }), TypeError);
  // malformed anchor / fetched
  assert.throws(() => buildCoverage({ shape: 'page', fetched: { count: 1 } }), TypeError);
  assert.throws(() => buildCoverage({ anchor: { kind: 'slack_message' }, shape: 'page', fetched: { count: 1 } }), TypeError);
  assert.throws(() => buildCoverage({ anchor: { ...ANCHOR, url: 42 }, shape: 'page', fetched: { count: 1 } }), TypeError);
  assert.throws(() => buildCoverage({ anchor: ANCHOR, shape: 'page', fetched: {} }), TypeError);
  assert.throws(() => buildCoverage({ anchor: ANCHOR, shape: 'page', fetched: { count: '1' } }), TypeError);
  // non-array gaps / non-object gap
  assert.throws(() => buildCoverage({ anchor: ANCHOR, shape: 'page', fetched: { count: 1 }, gaps: 'nope' }), TypeError);
  assert.throws(() => buildCoverage({ anchor: ANCHOR, shape: 'page', fetched: { count: 1 }, gaps: ['more_after'] }), TypeError);
});

test('buildCoverage returns fresh objects and never aliases its inputs', () => {
  const anchor = { ...ANCHOR };
  const fetched = { ...FETCHED };
  const next = { tool: 'memda_slack_read_permalink', args: { url: ANCHOR.url, after: 40 } };
  const gaps = [gap({ next })];
  const coverage = buildCoverage({ anchor, shape: 'window', fetched, gaps });

  assert.notEqual(coverage.anchor, anchor);
  assert.notEqual(coverage.fetched, fetched);
  assert.notEqual(coverage.gaps, gaps);
  assert.notEqual(coverage.gaps[0], gaps[0]);
  assert.notEqual(coverage.gaps[0].next, next);
  assert.notEqual(coverage.gaps[0].next.args, next.args);

  anchor.url = 'mutated';
  anchor.id = 'mutated';
  fetched.count = 99;
  next.args.after = 999;
  gaps.push(gap({ code: 'more_before' }));
  gaps[0].detail = 'mutated';

  assert.equal(coverage.anchor.url, ANCHOR.url);
  assert.equal(coverage.anchor.id, ANCHOR.id);
  assert.equal(coverage.fetched.count, FETCHED.count);
  assert.equal(coverage.gaps[0].next.args.after, 40);
  assert.equal(coverage.gaps.length, 1);
  assert.equal(coverage.gaps[0].detail, 'newer messages exist');
});

test('notice lines — exact text, next vs null next', () => {
  const withNext = buildCoverage({
    anchor: ANCHOR,
    shape: 'window',
    fetched: FETCHED,
    gaps: [gap({ code: 'more_after', detail: '3 newer messages exist after the anchor', next: { tool: 'memda_slack_read_permalink', args: { url: ANCHOR.url, after: 40 } } })],
  });
  assert.deepEqual(coverageNoticeLines(withNext), [
    `Context incomplete: more_after — 3 newer messages exist after the anchor (next: memda_slack_read_permalink {"url":"${ANCHOR.url}","after":40})`,
  ]);

  const nullNext = buildCoverage({
    anchor: ANCHOR,
    shape: 'window',
    fetched: FETCHED,
    gaps: [gap({ code: 'names_unresolved', detail: '2 user ids could not be resolved', next: null })],
  });
  assert.deepEqual(coverageNoticeLines(nullNext), [
    'Context incomplete: names_unresolved — 2 user ids could not be resolved (no tool can fetch this)',
  ]);
});

test('notice lines are empty for a complete or absent coverage', () => {
  assert.deepEqual(coverageNoticeLines(buildCoverage({ anchor: ANCHOR, shape: 'single', fetched: { count: 1 } })), []);
  assert.deepEqual(coverageNoticeLines({ anchor: ANCHOR, shape: 'single', fetched: { count: 1 }, complete: true, gaps: [] }), []);
  assert.deepEqual(coverageNoticeLines(null), []);
  assert.deepEqual(coverageNoticeLines(undefined), []);
  assert.deepEqual(coverageNoticeLines({}), []);
});

test('at most max lines, then the "+N more" summary', () => {
  const codes = ['more_before', 'more_after', 'more_replies', 'more_results', 'truncated_bytes'];
  const coverage = buildCoverage({
    anchor: ANCHOR,
    shape: 'composite',
    fetched: { count: 5 },
    gaps: codes.map((code, index) => gap({ code, detail: `gap ${index}` })),
  });

  const lines = coverageNoticeLines(coverage);
  assert.equal(lines.length, 4, '3 gap lines + the summary');
  assert.deepEqual(lines.slice(0, 3), [
    'Context incomplete: more_before — gap 0 (no tool can fetch this)',
    'Context incomplete: more_after — gap 1 (no tool can fetch this)',
    'Context incomplete: more_replies — gap 2 (no tool can fetch this)',
  ]);
  assert.equal(lines[3], '+2 more gap(s) in coverage.gaps');

  assert.deepEqual(coverageNoticeLines(coverage, { max: 1 })[1], '+4 more gap(s) in coverage.gaps');
  assert.equal(coverageNoticeLines(coverage, { max: 1 }).length, 2);
  assert.deepEqual(coverageNoticeLines(coverage, { max: 0 }), ['+5 more gap(s) in coverage.gaps']);

  // exactly max gaps → no summary line
  const two = buildCoverage({ anchor: ANCHOR, shape: 'page', fetched: { count: 2 }, gaps: [gap(), gap({ code: 'more_before' })] });
  assert.equal(coverageNoticeLines(two).length, 2);
});

test('toolResultContent is byte-identical to today when there is no coverage', () => {
  const plain = { ok: true, sources: [{ name: 'claude-code' }] };
  const links = [{ type: 'resource_link', uri: 'memda-session://ctm/x/compact' }];
  const today = (result, extra) => [{ type: 'text', text: JSON.stringify(result) }].concat(extra);

  assert.equal(JSON.stringify(toolResultContent(plain, links)), JSON.stringify(today(plain, links)));
  assert.deepEqual(toolResultContent(plain, links), today(plain, links));
  assert.deepEqual(toolResultContent(plain, links), toolResultContent(plain, links));
  // no extra content at all, and the null/undefined result the tools/call guard can never reach
  assert.equal(JSON.stringify(toolResultContent(plain)), JSON.stringify(today(plain, [])));
  assert.equal(JSON.stringify(toolResultContent(null, [])), JSON.stringify(today(null, [])));
  // a coverage WITHOUT gaps is still byte-identical (complete results say nothing)
  const complete = { ...plain, coverage: buildCoverage({ anchor: ANCHOR, shape: 'single', fetched: { count: 1 } }) };
  assert.equal(JSON.stringify(toolResultContent(complete, links)), JSON.stringify(today(complete, links)));
});

test('notice items precede the JSON item, which precedes the caller content', () => {
  const result = {
    ok: false,
    coverage: buildCoverage({
      anchor: ANCHOR,
      shape: 'window',
      fetched: FETCHED,
      gaps: [gap({ code: 'more_after', detail: '3 newer messages exist', next: { tool: 'memda_slack_read_permalink', args: { url: ANCHOR.url, after: 40 } } })],
    }),
  };
  const links = [{ type: 'resource_link', uri: 'memda-session://ctm/x/compact' }];
  const content = toolResultContent(result, links);

  assert.equal(content.length, 3);
  assert.deepEqual(content[0], {
    type: 'text',
    text: `Context incomplete: more_after — 3 newer messages exist (next: memda_slack_read_permalink {"url":"${ANCHOR.url}","after":40})`,
  });
  assert.deepEqual(content[1], { type: 'text', text: JSON.stringify(result) });
  assert.equal(content[2], links[0]);
  // the caller's array is not mutated (no notice items leak into it)
  assert.equal(links.length, 1);
});

test('COVERAGE_SCHEMA is closed at every level and pins the gap-code enum', () => {
  assert.equal(COVERAGE_SCHEMA.type, 'object');
  assert.equal(COVERAGE_SCHEMA.additionalProperties, false);
  assert.deepEqual([...COVERAGE_SCHEMA.required].sort(), ['anchor', 'complete', 'fetched', 'gaps', 'shape']);
  assert.deepEqual([...COVERAGE_SCHEMA.properties.shape.enum], ['single', 'window', 'thread', 'page', 'ranked', 'composite']);

  for (const [name, subschema] of Object.entries(COVERAGE_SCHEMA.properties)) {
    assert.equal(typeof subschema, 'object', `schema for ${name}`);
    if (subschema.type === 'object') assert.equal(subschema.additionalProperties, false, `${name} is closed`);
  }

  const items = COVERAGE_SCHEMA.properties.gaps.items;
  assert.equal(items.type, 'object');
  assert.equal(items.additionalProperties, false);
  assert.deepEqual([...items.properties.code.enum], [...GAP_CODES]);
  assert.deepEqual([...items.required].sort(), ['code', 'detail', 'next']);

  const branches = items.properties.next.oneOf;
  assert.equal(branches.length, 2);
  assert.deepEqual(branches[0], { type: 'null' });
  assert.deepEqual(branches[1].required, ['tool', 'args']);
  assert.equal(branches[1].additionalProperties, false);

  // the envelope this module produces validates against the schema it publishes
  const coverage = buildCoverage({ anchor: ANCHOR, shape: 'ranked', fetched: FETCHED, gaps: [gap({ next: { tool: 'memda_slack_search', args: { query: 'x' } } })] });
  assert.deepEqual(Object.keys(coverage).sort(), [...COVERAGE_SCHEMA.required].sort());
  assert.ok(Object.isFrozen(COVERAGE_SCHEMA), 'COVERAGE_SCHEMA is deep-frozen');
});

test('the three tool arrays are frozen and unique; COVERAGE_PENDING is empty', () => {
  assert.ok(LINKED_SOURCE_READ_TOOLS.length > 0 && NON_READER_TOOLS.length > 0, 'both partitions are non-empty');
  assert.deepEqual([...COVERAGE_PENDING], [], 'adopted the last pending reader (entity_graph)');
  for (const [name, list] of [['LINKED_SOURCE_READ_TOOLS', LINKED_SOURCE_READ_TOOLS], ['NON_READER_TOOLS', NON_READER_TOOLS], ['COVERAGE_PENDING', COVERAGE_PENDING]]) {
    assert.ok(Object.isFrozen(list), `${name} is frozen`);
    assert.equal(new Set(list).size, list.length, `${name} has no duplicates`);
    for (const entry of list) assert.equal(typeof entry, 'string', `${name} holds strings`);
  }
});
