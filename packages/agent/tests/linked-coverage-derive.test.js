'use strict';

// lib/linked-coverage-derive.js derives the coverage envelope of every remaining reader from
// facts already in its result. Per adopted tool: one case at the limit (a gap with the next call)
// and one under it (complete), plus the cursor/truncated shapes, a failed backing source, and the
// two never-touch rules (error results, non-object results). Every adopted case also asserts the
// pre-existing fields survive byte-for-byte — the envelope is additive.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  attachDerivedCoverage,
  DERIVED_TOOL_NAMES,
} = require('../lib/linked-coverage-derive');
const {
  COVERAGE_PENDING,
  LINKED_SOURCE_READ_TOOLS,
  COVERAGE_SCHEMA,
  coverageNoticeLines,
} = require('../lib/linked-coverage');

/**
 * Every field of `result` is still there, unchanged, on the adopted result. A
 * result whose coverage carries gaps also gains `coverage_notice` — and nothing else moves.
 */
function assertAdditive(result, adopted) {
  for (const [key, value] of Object.entries(result)) {
    assert.deepEqual(adopted[key], value, `field ${key} is untouched`);
  }
  const expected = [...Object.keys(result), 'coverage'];
  if (adopted.coverage && adopted.coverage.gaps.length > 0) expected.push('coverage_notice');
  assert.deepEqual(Object.keys(adopted).sort(), expected.sort());
}

function codes(coverage) {
  return coverage.gaps.map((gap) => gap.code);
}

/** `n` indistinguishable rows for a list-shaped result. */
function times(n) {
  return Array.from({ length: n }, (_, index) => ({ id: `x${index}` }));
}

function assertAnchor(coverage, kind, id) {
  assert.deepEqual(coverage.anchor, { kind, id });
  assert.equal(coverage.complete, coverage.gaps.length === 0);
}

test('the derived set is exactly the readers that adopted the envelope (COVERAGE_PENDING is empty)', () => {
  const readers = new Set(LINKED_SOURCE_READ_TOOLS);
  for (const name of DERIVED_TOOL_NAMES) {
    assert.ok(readers.has(name), `${name} is a linked-source reader`);
    assert.ok(!COVERAGE_PENDING.includes(name), `${name} left COVERAGE_PENDING by adopting the envelope`);
  }
  // the three adopted Slack readers + the derived readers are all of them: nothing is pending
  const slack = ['memda_slack_read_permalink', 'memda_slack_read_thread', 'memda_slack_search'];
  assert.deepEqual(
    [...slack, ...DERIVED_TOOL_NAMES, ...COVERAGE_PENDING].sort(),
    [...LINKED_SOURCE_READ_TOOLS].sort()
  );
  assert.deepEqual([...COVERAGE_PENDING], [], 'adopted the last reader: nothing has no honest basis');
});

test('a tool with no derivation, a non-object result and an error result are returned as-is', () => {
  const unchanged = { foo: 'bar' };
  assert.equal(attachDerivedCoverage('remember', {}, unchanged), unchanged);
  assert.equal(attachDerivedCoverage('memda_slack_search', {}, unchanged), unchanged, 'the Slack readers own their envelope');
  assert.equal(attachDerivedCoverage('entity_graph', {}, unchanged), unchanged, 'a non-graph result has no entity_graph derivation');
  const arrayResult = ['not', 'an', 'object'];
  assert.equal(attachDerivedCoverage('search_memories', {}, arrayResult), arrayResult);
  assert.equal(attachDerivedCoverage('search_memories', {}, null), null);
  assert.equal(attachDerivedCoverage('search_memories', {}, 'nope'), 'nope');
});

test('an error shape is never decorated (refusal, imessage bad_argument, entity_graph miss)', () => {
  const refusal = { error: { code: 'slack_api', detail: 'boom' } };
  assert.equal(attachDerivedCoverage('memda_get_session', {}, refusal), refusal);
  assert.equal(attachDerivedCoverage('memda_imessage_read_chat', {}, refusal), refusal);
  const miss = { error: 'Entity "x" not found' };
  assert.equal(attachDerivedCoverage('entity_search', {}, miss), miss);
  assert.equal(attachDerivedCoverage('entity_graph', { entity_name: 'x' }, miss), miss, 'the entity_graph miss is never decorated');
  // ... and so is a result that already carries coverage (the reader adopted it itself)
  const own = { results: [], coverage: { anchor: { kind: 'x', id: 'y' }, shape: 'ranked', fetched: { count: 0 }, complete: true, gaps: [] } };
  assert.equal(attachDerivedCoverage('search_memories', {}, own), own);
});

test('memda_imessage_search: rows == limit is a gap, fewer is complete (imessage-read.js:114, clamp 20/100)', () => {
  const atLimit = attachDerivedCoverage('memda_imessage_search', { query: 'dinner', limit: 2 }, { query: 'dinner', messages: times(2) });
  assertAdditive({ query: 'dinner', messages: times(2) }, atLimit);
  assert.deepEqual(codes(atLimit.coverage), ['more_results']);
  assert.deepEqual(atLimit.coverage.gaps[0].next, { tool: 'memda_imessage_search', args: { query: 'dinner', limit: 4 } });
  assert.match(atLimit.coverage.gaps[0].detail, /returned the limit \(2\)/);
  assertAnchor(atLimit.coverage, 'memda_imessage_search', 'dinner');

  const under = attachDerivedCoverage('memda_imessage_search', { query: 'dinner', limit: 5 }, { query: 'dinner', messages: times(2) });
  assert.deepEqual(codes(under.coverage), []);
  assert.equal(under.coverage.complete, true);

  // the default limit is 20 when the caller passes none
  const defaulted = attachDerivedCoverage('memda_imessage_search', { query: 'dinner' }, { query: 'dinner', messages: times(20) });
  assert.deepEqual(codes(defaulted.coverage), ['more_results']);
  assert.equal(defaulted.coverage.gaps[0].next.args.limit, 40);
});

test('memda_imessage_read_chat: next_cursor is more_after with the cursor arg; no cursor and a short page is complete', () => {
  const paged = attachDerivedCoverage('memda_imessage_read_chat', { chat: 'Maya', limit: 2 }, { chat: 'Maya', messages: times(2), next_cursor: 'CURSOR1' });
  assertAdditive({ chat: 'Maya', messages: times(2), next_cursor: 'CURSOR1' }, paged);
  assert.deepEqual(codes(paged.coverage), ['more_after']);
  assert.deepEqual(paged.coverage.gaps[0].next, { tool: 'memda_imessage_read_chat', args: { chat: 'Maya', limit: 2, cursor: 'CURSOR1' } });
  assert.equal(paged.coverage.complete, false);

  const last = attachDerivedCoverage('memda_imessage_read_chat', { chat: 'Maya', limit: 2 }, { chat: 'Maya', messages: times(1), next_cursor: null });
  assert.deepEqual(codes(last.coverage), []);
  assert.equal(last.coverage.complete, true);
});

test('memda_imessage_list_chats: a full page caps out at 200', () => {
  const full = attachDerivedCoverage('memda_imessage_list_chats', { limit: 3 }, { chats: times(3) });
  assert.deepEqual(codes(full.coverage), ['more_results']);
  assert.equal(full.coverage.gaps[0].next.args.limit, 6);

  const maxed = attachDerivedCoverage('memda_imessage_list_chats', { limit: 200 }, { chats: times(200) });
  assert.deepEqual(codes(maxed.coverage), ['more_results']);
  assert.equal(maxed.coverage.gaps[0].next, null, 'at the tool max no call reads further');
});

test('memda_get_session: has_more follows range.direction, truncated_reason is a size cut (no behaviour change)', () => {
  const older = attachDerivedCoverage('memda_get_session', { session_id: 'S1', limit: 2 }, {
    ok: true, session_id: 'S1', messages: times(2), has_more: true, next_cursor: 'CUR', truncated_reason: null, range: { direction: 'older' },
  });
  assert.deepEqual(codes(older.coverage), ['more_before']);
  assert.deepEqual(older.coverage.gaps[0].next, { tool: 'memda_get_session', args: { session_id: 'S1', limit: 2, cursor: 'CUR' } });
  assert.equal(older.coverage.complete, false);

  const newer = attachDerivedCoverage('memda_get_session', { source_id: 'SRC' }, {
    source: { adapterId: 'x', sourceId: 'SRC' }, records: times(3), has_more: true, next_cursor: 'CUR2', truncated_reason: 'row_limit',
  });
  assert.deepEqual(codes(newer.coverage), ['more_after', 'truncated_bytes'], 'the direct/memory page path pages forward and reports its cut');
  assert.equal(newer.coverage.fetched.count, 3);

  const done = attachDerivedCoverage('memda_get_session', { session_id: 'S1' }, {
    ok: true, session_id: 'S1', messages: times(1), has_more: false, next_cursor: null, truncated_reason: null, range: { direction: 'older' },
  });
  assert.deepEqual(codes(done.coverage), []);
  assert.equal(done.coverage.complete, true);
});

test('memda_search_sessions: a full ranked page plus one gap per failed leg (mcp-server.js:933)', () => {
  const result = {
    results: times(2),
    machines: [{ machine_name: 'hub', status: 'ok' }],
    deduped: true,
    sources: {
      ctm_db: { ok: false, reason: 'ctm_unreachable', count: 0 },
      memda_memory: { searched: true, ok: true, count: 0 },
    },
  };
  const adopted = attachDerivedCoverage('memda_search_sessions', { query: 'parser', limit: 2 }, result);
  assertAdditive(result, adopted);
  assert.deepEqual(codes(adopted.coverage), ['more_results', 'source_unavailable']);
  assert.equal(adopted.coverage.gaps[1].next, null);
  assert.match(adopted.coverage.gaps[1].detail, /ctm_db.*ctm_unreachable/);
  assert.equal(adopted.coverage.gaps[0].next.args.limit, 4);
  assertAnchor(adopted.coverage, 'memda_search_sessions', 'parser');

  const under = attachDerivedCoverage('memda_search_sessions', { query: 'parser', limit: 20 }, {
    results: times(2), sources: { ctm_db: { ok: true }, memda_memory: { searched: true, ok: true } },
  });
  assert.deepEqual(codes(under.coverage), []);
});

test('memda_context_pack: the pack reports its own ok and token-budget trim (ctm-session-context.js:629)', () => {
  const trimmed = attachDerivedCoverage('memda_context_pack', { task: 't', token_budget: 12000 }, {
    ok: true, source: 'ctm-db', messages: times(2), transfer: { truncated: true, token_budget: 12000 },
  });
  assert.deepEqual(codes(trimmed.coverage), ['truncated_bytes']);
  assert.deepEqual(trimmed.coverage.gaps[0].next, { tool: 'memda_context_pack', args: { task: 't', token_budget: 24000 } });

  const refused = attachDerivedCoverage('memda_context_pack', { task: 't' }, {
    ok: false, reason: 'ctm-db-missing', messages: [], transfer: {},
  });
  assert.deepEqual(codes(refused.coverage), ['source_unavailable']);
  assert.match(refused.coverage.gaps[0].detail, /ctm-db-missing/);
});

test('hub_session_read / hub_read_file / hub_list: the hub op result carries the cut (hub-bridge-ops.js:290, 420, 470)', () => {
  const session = attachDerivedCoverage('hub_session_read', { ref: 'R', max_messages: 5 }, {
    ok: true, result: { session: { id: 'R' }, messages: times(5), truncated: true },
  });
  assertAdditive({ ok: true, result: { session: { id: 'R' }, messages: times(5), truncated: true } }, session);
  assert.deepEqual(codes(session.coverage), ['more_results']);
  assert.deepEqual(session.coverage.gaps[0].next, { tool: 'hub_session_read', args: { ref: 'R', max_messages: 10 } });

  const file = attachDerivedCoverage('hub_read_file', { path: '/tmp/a.log', offset: 0, limit: 2 }, {
    ok: true, result: { path: '/tmp/a.log', lines: ['a', 'b'], total_lines: 9, truncated: true },
  });
  assert.deepEqual(codes(file.coverage), ['truncated_bytes']);
  assert.deepEqual(file.coverage.gaps[0].next, { tool: 'hub_read_file', args: { path: '/tmp/a.log', offset: 2, limit: 2 } });
  assert.equal(file.coverage.shape, 'window');

  const fileEnd = attachDerivedCoverage('hub_read_file', { path: '/tmp/a.log', offset: 0 }, {
    ok: true, result: { path: '/tmp/a.log', lines: ['a'], total_lines: 1, truncated: false },
  });
  assert.deepEqual(codes(fileEnd.coverage), []);

  const dir = attachDerivedCoverage('hub_list', { path: '/tmp' }, { ok: true, result: { path: '/tmp', entries: times(2000), truncated: true } });
  assert.deepEqual(codes(dir.coverage), ['more_results']);
  assert.equal(dir.coverage.gaps[0].next, null, 'fs.list has no offset/limit: no call closes it');
  assert.match(dir.coverage.gaps[0].detail, /2000/);
});

test('search_memories: a full page plus an unavailable source (mcp-server.js:466)', () => {
  const result = {
    results: times(3),
    filters_applied: {},
    vector_search_used: true,
    source: { searched: true, ok: true, source: 'memda-memory', reason: '', error: '', count: 3 },
  };
  const adopted = attachDerivedCoverage('search_memories', { query: 'gpu-box', limit: 3 }, result);
  assertAdditive(result, adopted);
  assert.deepEqual(codes(adopted.coverage), ['more_results']);
  assert.equal(adopted.coverage.complete, false);
  assertAnchor(adopted.coverage, 'search_memories', 'gpu-box');

  const degraded = attachDerivedCoverage('search_memories', { query: 'gpu-box' }, {
    results: [], filters_applied: {}, vector_search_used: false,
    source: { searched: true, ok: false, source: 'memda-memory', reason: 'fts_unavailable', error: '', count: 0 },
    warnings: [{ ok: false, reason: 'fts_unavailable' }],
  });
  assert.deepEqual(codes(degraded.coverage), ['source_unavailable']);
  assert.match(degraded.coverage.gaps[0].detail, /fts_unavailable/);

  const under = attachDerivedCoverage('search_memories', { query: 'gpu-box', limit: 10 }, { results: times(2), source: { ok: true } });
  assert.deepEqual(codes(under.coverage), []);
});

test('knowledge_query / knowledge_timeline: the handler clamps are the effective limits (100 / 500)', () => {
  const query = attachDerivedCoverage('knowledge_query', { query: 'q', limit: 2 }, { entries: times(2) });
  assert.deepEqual(codes(query.coverage), ['more_results']);
  assert.equal(query.coverage.gaps[0].next.args.limit, 4);
  const queryMax = attachDerivedCoverage('knowledge_query', { query: 'q', limit: 100 }, { entries: times(100) });
  assert.equal(queryMax.coverage.gaps[0].next, null);

  const timeline = attachDerivedCoverage('knowledge_timeline', { subject: 'Atlas' }, { subject: 'Atlas', timeline: times(100) });
  assert.deepEqual(codes(timeline.coverage), ['more_results'], 'the default limit is 100');
  assert.equal(timeline.coverage.gaps[0].next.args.limit, 200);
  assertAnchor(timeline.coverage, 'knowledge_timeline', 'Atlas');

  const short = attachDerivedCoverage('knowledge_timeline', { subject: 'Atlas', limit: 5 }, { subject: 'Atlas', timeline: times(3) });
  assert.deepEqual(codes(short.coverage), []);
});

test('entity_search / list_people: a full page gaps, an exact name match does not (mcp-server.js:590, 530)', () => {
  const listed = attachDerivedCoverage('entity_search', { limit: 2 }, { entities: times(2) });
  assertAdditive({ entities: times(2) }, listed);
  assert.deepEqual(codes(listed.coverage), ['more_results']);
  assert.equal(listed.coverage.gaps[0].next.args.limit, 4);

  // an explicit name resolves one entity: the count says nothing about the limit, so no gap
  const byName = attachDerivedCoverage('entity_search', { name: 'Maya', limit: 1 }, { entities: [{ id: '1', name: 'Maya' }] });
  assert.deepEqual(codes(byName.coverage), []);

  const people = attachDerivedCoverage('list_people', { relationship: 'team' }, { people: times(50) });
  assert.deepEqual(codes(people.coverage), ['more_results'], 'the default limit is 50');
  assert.equal(people.coverage.gaps[0].next.args.limit, 100);
  const peopleShort = attachDerivedCoverage('list_people', {}, { people: times(2) });
  assert.deepEqual(codes(peopleShort.coverage), []);
});

test('memda_diary_read: a full page means OLDER entries exist (clamp 20/100)', () => {
  const full = attachDerivedCoverage('memda_diary_read', { agent: 'claude' }, { entries: times(20) });
  assertAdditive({ entries: times(20) }, full);
  assert.deepEqual(codes(full.coverage), ['more_before']);
  assert.deepEqual(full.coverage.gaps[0].next, { tool: 'memda_diary_read', args: { agent: 'claude', limit: 40 } });
  assert.equal(full.coverage.complete, false);
  assertAnchor(full.coverage, 'memda_diary_read', 'claude');

  const maxed = attachDerivedCoverage('memda_diary_read', { limit: 100 }, { entries: times(100) });
  assert.equal(maxed.coverage.gaps[0].next, null);
  const short = attachDerivedCoverage('memda_diary_read', { limit: 20 }, { entries: times(3) });
  assert.deepEqual(codes(short.coverage), []);
});

test('memda_lookup_context / memda_context_hint / memda_ctm_context: one gap per failed source, and nothing else', () => {
  const lookup = attachDerivedCoverage('memda_lookup_context', { query: 'parser' }, {
    route: {}, query: 'parser', memory_results: times(1),
    sources: {
      memories: { searched: true, ok: true, count: 1 },
      knowledge: { searched: true, count: 0 },
      ctm_sessions: { searched: true, ok: false, reason: 'ctm_session_search_timeout', count: 0 },
      entities: { searched: false, ok: false, count: 0 },
    },
  });
  assert.deepEqual(codes(lookup.coverage), ['source_unavailable']);
  assert.match(lookup.coverage.gaps[0].detail, /ctm_sessions.*ctm_session_search_timeout/);
  assert.equal(lookup.coverage.shape, 'composite');
  assert.equal(lookup.coverage.complete, false);
  assertAnchor(lookup.coverage, 'memda_lookup_context', 'parser');

  const hint = attachDerivedCoverage('memda_context_hint', { query: 'parser' }, {
    route: {}, recommended_tools: ['search_memories'],
    sources: {
      profile: { included: false, evidence_count: 0 },
      lookup: { memories: { searched: true, ok: false, reason: 'memda_memory_search_timeout', count: 0 } },
      landing: { ok: false, error: 'ctm_unreachable' },
    },
  });
  assert.deepEqual(codes(hint.coverage), ['source_unavailable', 'source_unavailable']);
  assert.match(hint.coverage.gaps[1].detail, /landing.*ctm_unreachable/);

  const clean = attachDerivedCoverage('memda_context_hint', { query: 'parser' }, {
    route: {}, recommended_tools: [], sources: { profile: { included: false }, lookup: { memories: { searched: true, ok: true, count: 0 } } },
  });
  assert.deepEqual(codes(clean.coverage), []);
  assert.equal(clean.coverage.complete, true);

  const ctm = attachDerivedCoverage('memda_ctm_context', { query: 'is CTM up?' }, {
    required: true, ok: false, query: 'is CTM up?', session_results: [],
    sources: {
      remote_access: { searched: true, ok: false, reason: 'ctm_api_unreachable' },
      ctm_sessions: { searched: true, ok: true, count: 0 },
    },
  });
  assert.deepEqual(codes(ctm.coverage), ['source_unavailable']);
  assert.equal(ctm.coverage.shape, 'composite');
});

// ---------------------------------------------------------------------------------------------
// lookup-home-gap: a federated read whose block carries
// its OWN coverage must surface THOSE gaps, not the generic `home_unavailable`. The lookup memory
// leg on a pool box answers through the CTM fan-out (`remoteMemorySearch` -> `readMembers`), whose
// coverage names every member that did not answer (`member_unavailable`); the local-first late path
// names `home_read_late`. Before this, `failedSourceGaps` collapsed ANY partial block to
// `home_unavailable`, which was false whenever the home itself answered.
// ---------------------------------------------------------------------------------------------

/** The `sources.memories` block the fan-out leg builds: home ok, m2 unreachable, block partial. */
function fanoutMemoriesBlock() {
  return {
    searched: true,
    ok: true,
    source: 'memda-memory',
    count: 1,
    partial: true,
    readThrough: {
      operation: 'memory.search',
      mode: 'fanout',
      ok: true,
      members: [
        { instanceId: 'home-1', name: 'home-1', ok: true, count: 1, code: '', ms: 373 },
        { instanceId: 'm2', name: 'm2', ok: false, count: 0, code: 'member_unreachable', ms: 0 },
      ],
    },
    coverage: { complete: false, gaps: [{ code: 'member_unavailable', detail: 'm2: member_unreachable', next: null }] },
  };
}

test('memda_lookup_context: a fan-out partial block surfaces its own member gap, never home_unavailable', () => {
  const base = { route: {}, query: 'parser', memory_results: times(1), sources: { memories: fanoutMemoriesBlock(), entities: { searched: true, ok: true, count: 0 } } };
  const adopted = attachDerivedCoverage('memda_lookup_context', { query: 'parser' }, base);
  assertAdditive(base, adopted);
  assert.equal(adopted.coverage.complete, false);
  assert.ok(!codes(adopted.coverage).includes('home_unavailable'), 'the home answered; home_unavailable is false here');
  const members = adopted.coverage.gaps.filter((gap) => gap.code === 'member_unavailable');
  assert.equal(members.length, 1, 'the one unreachable member is named');
  assert.equal(members[0].detail, 'source "memories": m2: member_unreachable', 'the leg is named and the fan-out detail is kept');
  assert.equal(members[0].next, null);
});

test('memda_context_hint: the same fan-out block under sources.lookup is named by its own gap', () => {
  const base = { route: {}, recommended_tools: [], sources: { profile: { included: false }, lookup: { memories: fanoutMemoriesBlock() } } };
  const adopted = attachDerivedCoverage('memda_context_hint', { query: 'parser' }, base);
  assert.equal(adopted.coverage.complete, false);
  assert.ok(!codes(adopted.coverage).includes('home_unavailable'));
  const members = adopted.coverage.gaps.filter((gap) => gap.code === 'member_unavailable');
  assert.equal(members.length, 1);
  assert.equal(members[0].detail, 'source "memories": m2: member_unreachable');
});

test('a single-home refusal partial block (no coverage of its own) still yields home_unavailable', () => {
  const result = attachDerivedCoverage('memda_lookup_context', { query: 'parser' }, {
    memory_results: [],
    sources: { memories: { ok: true, partial: true, answered_by: 'local-replica', readThrough: { ok: true, partial: true } } },
  });
  assert.equal(result.coverage.complete, false);
  assert.deepEqual(codes(result.coverage), ['home_unavailable'], 'the old behaviour is kept when the block names no cause');
  assert.match(result.coverage.gaps[0].detail, /memories/);
});

test('local-first late: a block whose own coverage names home_read_late surfaces home_read_late', () => {
  const result = attachDerivedCoverage('memda_lookup_context', { query: 'parser' }, {
    memory_results: times(1),
    sources: {
      memories: {
        ok: true, partial: true, count: 1,
        coverage: { complete: false, gaps: [{ code: 'home_read_late', detail: 'read-through exceeded 60ms; local brain answered', next: null }] },
      },
    },
  });
  assert.equal(result.coverage.complete, false);
  assert.deepEqual(codes(result.coverage), ['home_read_late'], 'the precise cause replaces the generic home_unavailable');
  assert.equal(result.coverage.gaps[0].detail, 'source "memories": read-through exceeded 60ms; local brain answered');
});

test('a partial block whose own coverage names only an unknown code falls back to home_unavailable', () => {
  // Failure path of the surface-own-gaps call: a code outside the closed gap vocabulary cannot ride
  // the envelope (buildCoverage rejects it), so the block is treated as naming no cause of its own.
  const result = attachDerivedCoverage('memda_lookup_context', { query: 'parser' }, {
    memory_results: [],
    sources: { memories: { ok: true, partial: true, coverage: { complete: false, gaps: [{ code: 'not_a_gap_code', detail: 'x', next: null }] } } },
  });
  assert.deepEqual(codes(result.coverage), ['home_unavailable']);
});

test('entity_graph: a frontier beyond the depth cap is more_results with the depth+1 walk', () => {
  // frontier_count > 0 and depth < 4: the next call walks one level deeper
  const cut = attachDerivedCoverage('entity_graph', { entity_name: 'Maya', depth: 2 }, {
    entity: 'Maya', depth: 2, frontier_count: 1, dangling_count: 0, nodes: [{ id: '1' }, { id: '2' }], edges: [],
  });
  assertAdditive({ entity: 'Maya', depth: 2, frontier_count: 1, dangling_count: 0, nodes: [{ id: '1' }, { id: '2' }], edges: [] }, cut);
  assert.deepEqual(codes(cut.coverage), ['more_results']);
  assert.equal(cut.coverage.gaps[0].detail, '1 entities lie beyond depth 2');
  assert.deepEqual(cut.coverage.gaps[0].next, { tool: 'entity_graph', args: { entity_name: 'Maya', depth: 3 } });
  assert.equal(cut.coverage.shape, 'composite');
  assert.equal(cut.coverage.complete, false);
  assertAnchor(cut.coverage, 'entity_graph', 'Maya');

  // a complete walk (no frontier): no gap; the anchor falls back to '' with no entity_name
  const done = attachDerivedCoverage('entity_graph', { entity_name: 'Maya', depth: 2 }, {
    entity: 'Maya', depth: 2, frontier_count: 0, dangling_count: 0, nodes: times(3), edges: [],
  });
  assert.deepEqual(codes(done.coverage), []);
  assert.equal(done.coverage.complete, true);
  assert.equal(done.coverage.fetched.count, 3);
  assertAnchor(done.coverage, 'entity_graph', 'Maya');

  // dangling_count is integrity data, never a gap
  const dangling = attachDerivedCoverage('entity_graph', { entity_name: 'Ghost' }, {
    entity: 'Ghost', depth: 2, frontier_count: 0, dangling_count: 2, nodes: [{ id: '1' }], edges: [],
  });
  assert.deepEqual(codes(dangling.coverage), []);
  assert.equal(dangling.coverage.complete, true);
});

test('entity_graph: at the maximum depth 4 the frontier gap has next: null', () => {
  const maxed = attachDerivedCoverage('entity_graph', { entity_name: 'Maya', depth: 4 }, {
    entity: 'Maya', depth: 4, frontier_count: 3, dangling_count: 0, nodes: [{ id: '1' }], edges: [],
  });
  assert.deepEqual(codes(maxed.coverage), ['more_results']);
  assert.equal(maxed.coverage.gaps[0].detail, '3 entities lie beyond the maximum depth 4');
  assert.equal(maxed.coverage.gaps[0].next, null, 'no deeper walk exists past the cap');
  assert.equal(maxed.coverage.complete, false);
});

// The notice also rides inside the result, as
// the FIRST key, so a client that reads only structuredContent (Claude Code 2.1.318) sees it too.
test('a derived result with gaps carries coverage_notice first, byte-equal to coverageNoticeLines', () => {
  const result = { query: 'dinner', messages: times(2) };
  const adopted = attachDerivedCoverage('memda_imessage_search', { query: 'dinner', limit: 2 }, result);

  assert.notEqual(adopted, result, 'a gapped result is a copy');
  assert.equal(Object.keys(adopted)[0], 'coverage_notice');
  assert.equal(adopted.coverage_notice, coverageNoticeLines(adopted.coverage).join('\n'));
  assert.match(adopted.coverage_notice, /^Context incomplete: more_results — returned the limit \(2\)/);
  assert.match(adopted.coverage_notice, /next: memda_imessage_search \{"query":"dinner","limit":4\}/);
  // the original keys keep their order, immediately after the notice
  assert.deepEqual(Object.keys(adopted), ['coverage_notice', 'query', 'messages', 'coverage']);
  // ...and the extra line count matches the gap count for a one-gap result
  assert.equal(adopted.coverage_notice.split('\n').length, 1);
});

// Complete, error, non-object and non-reader results are unchanged — the same reference
// wherever the earlier code returned one.
test('complete / error / non-object / non-reader results are returned unchanged (no coverage_notice)', () => {
  const complete = attachDerivedCoverage('memda_imessage_search', { query: 'dinner', limit: 5 }, { query: 'dinner', messages: times(2) });
  assert.equal(complete.coverage_notice, undefined, 'a complete read says nothing');
  assert.deepEqual(Object.keys(complete), ['query', 'messages', 'coverage'], 'no notice key at all');

  const error = { error: { code: 'slack_api', detail: 'boom' }, coverage: { complete: false, gaps: [{ code: 'more_after', detail: 'x', next: null }] } };
  assert.equal(attachDerivedCoverage('memda_slack_read_permalink', {}, error), error, 'an error result is never decorated');

  const array = ['not', 'an', 'object'];
  assert.equal(attachDerivedCoverage('search_memories', {}, array), array);
  assert.equal(attachDerivedCoverage('search_memories', {}, null), null);

  // a non-reader that happens to carry a coverage (no such tool today) stays untouched
  const writer = { ok: true, coverage: { complete: false, gaps: [{ code: 'more_after', detail: 'x', next: null }] } };
  assert.equal(attachDerivedCoverage('remember', {}, writer), writer, 'writers are not readers');
});

// The Slack readers build their own envelope; the notice is added to those too, in place.
test('a Slack-shaped result with its own coverage gains the notice; an existing one is replaced, not duplicated', () => {
  const coverage = {
    anchor: { kind: 'slack_message', id: 'C1:1.0' },
    shape: 'window',
    fetched: { count: 3 },
    complete: false,
    gaps: [{
      code: 'more_before',
      detail: 'older messages exist before this window',
      next: { tool: 'memda_slack_read_permalink', args: { url: 'https://x.slack.com/archives/C1/p1', before_ts: '1.0' } },
    }],
  };
  const result = { channel: 'C1', ts: '1.0', messages: times(1), before: times(2), after: [], thread: [], coverage };

  const adopted = attachDerivedCoverage('memda_slack_read_permalink', { url: 'https://x.slack.com/archives/C1/p1' }, result);
  assert.notEqual(adopted, result, 'the notice needs a new object');
  assert.equal(Object.keys(adopted)[0], 'coverage_notice');
  assert.deepEqual(Object.keys(adopted), ['coverage_notice', 'channel', 'ts', 'messages', 'before', 'after', 'thread', 'coverage']);
  assert.equal(adopted.coverage_notice, coverageNoticeLines(coverage).join('\n'));
  assert.match(adopted.coverage_notice, /^Context incomplete: more_before — older messages exist before this window/);
  assert.equal(adopted.coverage, coverage, "the reader's own envelope is carried through, not rebuilt");

  // an existing coverage_notice is replaced in place, never duplicated and never moved
  const already = { ...result, coverage_notice: 'stale notice' };
  const replaced = attachDerivedCoverage('memda_slack_read_permalink', { url: 'u' }, already);
  assert.equal(Object.keys(replaced).filter((key) => key === 'coverage_notice').length, 1);
  assert.equal(Object.keys(replaced)[0], 'coverage_notice');
  assert.equal(replaced.coverage_notice, coverageNoticeLines(coverage).join('\n'));
  assert.deepEqual(Object.keys(replaced), ['coverage_notice', 'channel', 'ts', 'messages', 'before', 'after', 'thread', 'coverage']);

  // a complete Slack read is returned unchanged (same reference): no gap, no notice
  const complete = { channel: 'C1', ts: '1.0', messages: times(1), coverage: { ...coverage, complete: true, gaps: [] } };
  assert.equal(attachDerivedCoverage('memda_slack_read_permalink', { url: 'u' }, complete), complete);
  // ...and neither is a Slack result that carries no envelope at all
  const bare = { channel: 'C1', ts: '1.0', messages: times(1) };
  assert.equal(attachDerivedCoverage('memda_slack_search', { query: 'q' }, bare), bare);
});

// shared-agent-memory (lib/agent-memory-tools.js): the two scoped readers. Bounds are the
// tool's own declared maxima (limit 10, budget 8000) and the failure codes are the tool's own
// content-free envelopes — permission_denied for an unverified identity, source_unavailable for an
// unresolvable scope/store. `not_found` and a malformed argument carry NO envelope, so "missing"
// can never be read as a degraded source (and vice versa).
test('memda_memory_recall: a full candidate page is a gap capped at limit 10, and a bounded brief is a gap capped at budget 8000', () => {
  const page = { status: 'ok', notes: times(2), prompt_context: 'ctx', included_ids: ['x0'], omitted_count: 0, sources: { count: 0, source_ids: [], stale: 0 }, diagnostics: [] };
  const atLimit = attachDerivedCoverage('memda_memory_recall', { query: 'tabs', limit: 2 }, page);
  assertAdditive(page, atLimit);
  assert.deepEqual(codes(atLimit.coverage), ['more_results']);
  assert.deepEqual(atLimit.coverage.gaps[0].next, { tool: 'memda_memory_recall', args: { query: 'tabs', limit: 4 } });
  assert.match(atLimit.coverage.gaps[0].detail, /returned the limit \(2\); more matching notes may exist/);
  assertAnchor(atLimit.coverage, 'memda_memory_recall', 'tabs');
  assert.equal(atLimit.coverage.shape, 'ranked');
  assert.equal(Object.keys(atLimit).indexOf('coverage_notice'), 0, 'the notice rides inside the result');
  assert.match(atLimit.coverage_notice, /Context incomplete: more_results/);

  // The default limit is 5, and at the supported maximum the corpus is still not exhausted: next null.
  const defaulted = attachDerivedCoverage('memda_memory_recall', { query: 'tabs' }, { ...page, notes: times(5) });
  assert.deepEqual(codes(defaulted.coverage), ['more_results']);
  assert.equal(defaulted.coverage.gaps[0].next.args.limit, 10);
  const maxed = attachDerivedCoverage('memda_memory_recall', { query: 'tabs', limit: 10 }, { ...page, notes: times(10) });
  assert.deepEqual(codes(maxed.coverage), ['more_results']);
  assert.equal(maxed.coverage.gaps[0].next, null, 'limit 10 is the tool maximum: no wider scan exists');
  assert.match(maxed.coverage.gaps[0].detail, /more matching notes may exist/);

  // Under both bounds nothing was left out.
  const under = attachDerivedCoverage('memda_memory_recall', { query: 'tabs', limit: 5 }, { ...page, notes: times(2) });
  assert.deepEqual(codes(under.coverage), []);
  assert.equal(under.coverage.complete, true);
  assert.equal(under.coverage.fetched.count, 2);
});

test('memda_memory_recall: notes the brief could not render are a gap, and the next call never exceeds a supported max', () => {
  const omitted = {
    status: 'empty', notes: times(1), prompt_context: '', included_ids: [], omitted_count: 1,
    sources: { count: 0, source_ids: [], stale: 0 }, diagnostics: [{ code: 'standing_guidance', count: 1 }],
  };
  // An explicit budget of 0 renders nothing: the note is still reported as omitted, never silently dropped.
  const zero = attachDerivedCoverage('memda_memory_recall', { query: 'tabs', budget: 0 }, omitted);
  assert.deepEqual(codes(zero.coverage), ['more_results']);
  assert.match(zero.coverage.gaps[0].detail, /1 recalled note\(s\) were not rendered into prompt_context within the 0-character budget/);
  assert.deepEqual(zero.coverage.gaps[0].next, { tool: 'memda_memory_recall', args: { query: 'tabs', budget: 1800 } });
  assert.equal(zero.coverage.complete, false);

  // From the declared default a doubled budget is the next step; at the tool maximum there is no
  // wider budget, so the next step becomes the exact read of a note the brief left out.
  const doubled = attachDerivedCoverage('memda_memory_recall', { query: 'tabs' }, { ...omitted, omitted_count: 3 });
  assert.deepEqual(doubled.coverage.gaps[0].next, { tool: 'memda_memory_recall', args: { query: 'tabs', budget: 3600 } });
  assert.match(doubled.coverage.gaps[0].detail, /3 recalled note\(s\)/);
  const maxed = attachDerivedCoverage('memda_memory_recall', { query: 'tabs', budget: 8000 }, omitted);
  assert.deepEqual(codes(maxed.coverage), ['more_results']);
  assert.deepEqual(maxed.coverage.gaps[0].next, { tool: 'memda_memory_read', args: { id: 'x0' } });
  // A clamped-down overshoot is reported at the value the tool actually used.
  const clamped = attachDerivedCoverage('memda_memory_recall', { query: 'tabs', budget: 99999 }, omitted);
  assert.deepEqual(clamped.coverage.gaps[0].next, { tool: 'memda_memory_read', args: { id: 'x0' } });
  assert.match(clamped.coverage.gaps[0].detail, /8000-character budget/);

  // Both bounds can be reached at once: one gap per bound, neither claiming the corpus is exhausted.
  const both = attachDerivedCoverage('memda_memory_recall', { query: 'tabs', limit: 2, budget: 100 }, { ...omitted, notes: times(2) });
  assert.deepEqual(codes(both.coverage), ['more_results', 'more_results']);
  assert.deepEqual(both.coverage.gaps[0].next.args, { query: 'tabs', limit: 4, budget: 100 });
  assert.deepEqual(both.coverage.gaps[1].next.args, { query: 'tabs', limit: 2, budget: 200 });
});

test('memda_memory_recall: at the maximum budget the next step is the exact read of an unrendered note the result itself named', () => {
  // executeRecall returns EVERY selected note projection beside the ids the brief rendered, so the
  // notes it left out are identifiable as `notes` minus `included_ids` — the gap can name the exact
  // memda_memory_read that fetches one of them, instead of stopping at a null next.
  const page = {
    status: 'ok', notes: times(3), prompt_context: 'ctx', included_ids: ['x0'], omitted_count: 2,
    sources: { count: 0, source_ids: [], stale: 0 }, diagnostics: [],
  };
  const atCap = attachDerivedCoverage('memda_memory_recall', { query: 'tabs', budget: 8000 }, page);
  assert.deepEqual(codes(atCap.coverage), ['more_results']);
  assert.deepEqual(atCap.coverage.gaps[0].next, { tool: 'memda_memory_read', args: { id: 'x1' } });
  assert.match(atCap.coverage_notice, /\(next: memda_memory_read \{"id":"x1"\}\)$/m);

  // Following that call closes the gap FOR THAT NOTE: the read is complete for the id it names and
  // carries no notice of its own.
  const read = attachDerivedCoverage('memda_memory_read', { id: 'x1' }, {
    status: 'ok', found: true, id: 'x1', revision: 1, row_status: 'active', scope: 'owner', valid_from: null, valid_to: null,
    note: { summary: 'kept' }, evidence: [], sources: { count: 0, source_ids: [], stale: 0 },
  });
  assert.equal(read.coverage.complete, true);
  assert.deepEqual(read.coverage.gaps, []);
  assert.deepEqual(read.coverage.anchor, { kind: 'memda_memory_read', id: 'x1' });
  assert.equal(Object.prototype.hasOwnProperty.call(read, 'coverage_notice'), false);

  // ...and the recall gap is still honest: a second unrendered note exists, and the next call remains
  // within what was returned (never a claim that the corpus is exhausted, never a second invented id).
  assert.match(atCap.coverage.gaps[0].detail, /2 recalled note\(s\) were not rendered into prompt_context within the 8000-character budget/);
  assert.equal(atCap.coverage.complete, false);

  // Nothing to name — no usable id on any unrendered note — means next stays null at the maximum:
  // no id is ever inferred from omitted_count, and a rendered id is never named.
  for (const notes of [[{ id: 7 }], [{}], [{ id: '' }], [null], [{ id: 'x0' }], []]) {
    const fixture = { ...page, notes, included_ids: ['x0'], omitted_count: 1 };
    const gap = attachDerivedCoverage('memda_memory_recall', { query: 'tabs', budget: 8000 }, fixture).coverage.gaps[0];
    assert.deepEqual(codes({ gaps: [gap] }), ['more_results'], `the budget gap is still reported for ${JSON.stringify(notes)}`);
    assert.equal(gap.next, null, `no readable unrendered id in ${JSON.stringify(notes)}`);
  }

  // A result that does not report what it rendered (`included_ids` missing) claims nothing about what
  // was left out, so no id is named either.
  const unreported = { ...page, notes: times(1), included_ids: undefined, omitted_count: 1 };
  assert.equal(attachDerivedCoverage('memda_memory_recall', { query: 'tabs', budget: 8000 }, unreported).coverage.gaps[0].next, null);

  // Below the maximum nothing changes: the honest next step is still the supported widening.
  const below = attachDerivedCoverage('memda_memory_recall', { query: 'tabs', budget: 4000 }, page);
  assert.deepEqual(below.coverage.gaps[0].next, { tool: 'memda_memory_recall', args: { query: 'tabs', budget: 8000 } });
});

test('memda_memory_recall: a refused caller is permission_denied and an unreadable scope/store is source_unavailable (content-free)', () => {
  const refused = attachDerivedCoverage('memda_memory_recall', { query: 'secret query' }, {
    status: 'refused', reason: 'caller_unresolved', notes: [], prompt_context: '', included_ids: [], omitted_count: 0,
    sources: { count: 0, source_ids: [], stale: 0 }, diagnostics: [{ code: 'caller_unresolved' }],
  });
  assert.deepEqual(codes(refused.coverage), ['permission_denied']);
  assert.equal(refused.coverage.gaps[0].next, null);
  assert.equal(refused.coverage.fetched.count, 0);
  assert.equal(refused.coverage.complete, false);
  assert.match(refused.coverage.gaps[0].detail, /caller_unresolved/);
  assert.deepEqual(refused.notes, [], 'the refusal stays content-free');
  assert.equal(refused.prompt_context, '');

  const scopeDown = attachDerivedCoverage('memda_memory_recall', { query: 'tabs' }, {
    status: 'degraded', reason: 'scope_unavailable', notes: [], prompt_context: '', included_ids: [], omitted_count: 0,
    sources: { count: 0, source_ids: [], stale: 0 }, diagnostics: [],
  });
  assert.deepEqual(codes(scopeDown.coverage), ['source_unavailable']);
  assert.match(scopeDown.coverage.gaps[0].detail, /scope_unavailable/);

  // The store's own degradation has no `reason`: the diagnostic code is the honest detail.
  const storeDown = attachDerivedCoverage('memda_memory_recall', { query: 'tabs' }, {
    status: 'degraded', notes: [], prompt_context: '', included_ids: [], omitted_count: 0,
    sources: { count: 0, source_ids: [], stale: 0 }, diagnostics: [{ code: 'search_unavailable' }],
  });
  assert.deepEqual(codes(storeDown.coverage), ['source_unavailable']);
  assert.match(storeDown.coverage.gaps[0].detail, /search_unavailable/);

  // A malformed argument is the caller's own error: no gap code describes it, so no claim is made.
  const badBudget = { status: 'refused', reason: 'invalid_budget', notes: [], prompt_context: '', included_ids: [], omitted_count: 0, sources: { count: 0, source_ids: [], stale: 0 }, diagnostics: [{ code: 'invalid_budget' }] };
  assert.equal(attachDerivedCoverage('memda_memory_recall', { query: 'tabs', budget: -1 }, badBudget), badBudget);
});

test('memda_memory_read: one stored note is complete for that note; missing and refused are distinguished from degraded', () => {
  const read = {
    status: 'ok', found: true, id: 'note-1', revision: 2, row_status: 'active',
    scope: { kind: 'repository', id: '/repo/a' }, valid_from: null, valid_to: null,
    note: { key: 'k', type: 'preference', summary: 's', body: 'b' },
    evidence: [{ source_id: 'mem-1', revision: 'abc', role: 'user', quote: 'q' }],
    sources: { count: 1, source_ids: ['mem-1'], stale: 0 },
  };
  const complete = attachDerivedCoverage('memda_memory_read', { id: 'note-1' }, read);
  assertAdditive(read, complete);
  assert.equal(complete.coverage.complete, true);
  assert.deepEqual(complete.coverage.gaps, []);
  assert.equal(complete.coverage.fetched.count, 1);
  assert.equal(complete.coverage.shape, 'single');
  assertAnchor(complete.coverage, 'memda_memory_read', 'note-1');
  // ...and it claims nothing about the cited source transcript the reader never fetched.
  assert.equal('coverage_notice' in complete, false);
  assert.equal(JSON.stringify(complete.coverage).includes('mem-1'), false);

  // A `not_found` id is NOT a degraded source: no envelope at all, so nothing claims completeness.
  const missing = { status: 'empty', reason: 'not_found', found: false, notes: [], prompt_context: '', included_ids: [], omitted_count: 0, sources: { count: 0, source_ids: [], stale: 0 }, diagnostics: [{ code: 'not_found' }] };
  assert.equal(attachDerivedCoverage('memda_memory_read', { id: 'ghost' }, missing), missing);

  const foreign = attachDerivedCoverage('memda_memory_read', { id: 'note-9' }, {
    status: 'refused', reason: 'scope_not_permitted', found: false, notes: [], prompt_context: '', included_ids: [],
    omitted_count: 0, sources: { count: 0, source_ids: [], stale: 0 }, diagnostics: [],
  });
  assert.deepEqual(codes(foreign.coverage), ['permission_denied']);
  assert.deepEqual(foreign.coverage.anchor, { kind: 'memda_memory_read', id: 'note-9' });

  const degraded = attachDerivedCoverage('memda_memory_read', { id: 'note-1' }, {
    status: 'degraded', reason: 'scope_unavailable', found: false, notes: [], prompt_context: '', included_ids: [],
    omitted_count: 0, sources: { count: 0, source_ids: [], stale: 0 }, diagnostics: [],
  });
  assert.deepEqual(codes(degraded.coverage), ['source_unavailable']);

  // An invalid id is the caller's own error again: no claim.
  const badId = { status: 'refused', reason: 'invalid_id', found: false, notes: [], prompt_context: '', included_ids: [], omitted_count: 0, sources: { count: 0, source_ids: [], stale: 0 }, diagnostics: [] };
  assert.equal(attachDerivedCoverage('memda_memory_read', { id: '' }, badId), badId);
});

test('the served contract declares coverage for every adopted reader (COVERAGE_PENDING is empty)', () => {
  // mcp-contract.js's applyMcpToolMetadata derives the set from LINKED_SOURCE_READ_TOOLS \
  // COVERAGE_PENDING (it must not require the derive module — see its header note), and
  // mcp-tool-registry.js declares it per iMessage success branch. Both are checked here.
  const { MCP_TOOLS } = require('../mcp-contract');
  const byName = new Map(MCP_TOOLS.map((tool) => [tool.name, tool]));
  const successBranch = (schema) => (Array.isArray(schema.oneOf)
    ? schema.oneOf.find((branch) => !(branch.required || []).includes('error'))
    : schema);
  for (const name of DERIVED_TOOL_NAMES) {
    const branch = successBranch(byName.get(name).outputSchema);
    assert.deepEqual(branch.properties.coverage, COVERAGE_SCHEMA, `${name} declares the envelope`);
  }
  // entity_graph is adopted too — its success outputSchema carries the envelope, is open
  // (additionalProperties: true) and does NOT require coverage, so the `{ error: 'Entity "x" not
  // found' }` miss result still validates against it.
  const graphSchema = byName.get('entity_graph').outputSchema;
  assert.deepEqual(graphSchema.properties.coverage, COVERAGE_SCHEMA);
  assert.equal(graphSchema.additionalProperties, true);
  assert.equal(graphSchema.required, undefined, 'coverage is optional: the error result has no envelope');
});

// github-connected-accounts: the two read-only GitHub readers report the SAME envelope, derived
// from github/tools.js's own
// answer — the scope is the EXACT requested item or query, never "the repository". Every case below
// is a result shape github/tools.js can actually return (its `envelope()` adds resource/owner/repo/
// number/path/ref around GitHub's raw `data`).
test('memda_github_read/repo: one repository\'s metadata is complete; an unverifiable answer claims nothing', () => {
  assert.ok(DERIVED_TOOL_NAMES.includes('memda_github_read'), 'the GitHub readers are declared here');
  assert.ok(DERIVED_TOOL_NAMES.includes('memda_github_search'));

  const result = { ok: true, resource: 'repo', owner: 'acme', repo: 'example-repo', number: null, path: null, ref: null, data: { id: 1, name: 'example-repo', full_name: 'acme/example-repo', private: true } };
  const repo = attachDerivedCoverage('memda_github_read', { resource: 'repo', owner: 'acme', repo: 'example-repo' }, result);
  assert.notEqual(repo, result, 'a successful read gains the envelope on a copy');
  assertAdditive(result, repo);
  assert.equal(repo.data, result.data, 'GitHub\'s own data is never copied or rewritten');
  assert.equal(repo.coverage.complete, true);
  assert.deepEqual(repo.coverage.gaps, []);
  assert.equal(repo.coverage.fetched.count, 1);
  assertAnchor(repo.coverage, 'memda_github_read', 'github.com/acme/example-repo');
  assert.equal('coverage_notice' in repo, false, 'a complete read carries no notice');

  // The scope is that ONE repository: nothing about the envelope claims the repository, its
  // issues, its pull requests or any other resource was read.
  assert.equal(JSON.stringify(repo.coverage).includes('private'), false, 'no repository payload rides the envelope');

  // An unrecognized resource and a malformed `data` are never a completeness claim.
  const unknownResource = { ok: true, resource: 'users', owner: 'acme', repo: 'example-repo', data: {} };
  assert.equal(attachDerivedCoverage('memda_github_read', { resource: 'users' }, unknownResource), unknownResource);
  const malformed = { ok: true, resource: 'repo', owner: 'acme', repo: 'example-repo', data: null };
  const unverified = attachDerivedCoverage('memda_github_read', { resource: 'repo', owner: 'acme', repo: 'example-repo' }, malformed);
  assert.equal(unverified.coverage.complete, false);
  assert.equal(unverified.coverage.fetched.count, 0);
  assert.deepEqual(codes(unverified.coverage), ['more_results']);
  assert.equal(unverified.coverage.gaps[0].next, null);
  assert.match(unverified.coverage.gaps[0].detail, /could not be verified for completeness/);

  // The refusal shape stays byte-identical (the dispatcher guard, not this module, owns it).
  const refusal = { ok: false, error: { code: 'repo_forbidden', message: 'no access' } };
  assert.equal(attachDerivedCoverage('memda_github_read', { resource: 'repo' }, refusal), refusal);
  const okFalse = { ok: false, resource: 'repo', owner: 'acme', repo: 'example-repo', data: {} };
  assert.equal(attachDerivedCoverage('memda_github_read', { resource: 'repo' }, okFalse), okFalse, 'a non-success result makes no claim');
});

test('memda_github_read/issue|pull_request: comments are more_replies with no invented next tool', () => {
  const args = { resource: 'issue', owner: 'acme', repo: 'example-repo', number: 7 };
  const result = { ok: true, resource: 'issue', owner: 'acme', repo: 'example-repo', number: 7, path: null, ref: null, data: { number: 7, title: 'flaky test', comments: 3 } };
  const chatty = attachDerivedCoverage('memda_github_read', args, result);
  assertAdditive(result, chatty);
  assert.equal(chatty.coverage.complete, false);
  assert.equal(chatty.coverage.fetched.count, 1, 'the item itself WAS fetched');
  assert.equal(chatty.coverage.shape, 'single');
  assertAnchor(chatty.coverage, 'memda_github_read', 'github.com/acme/example-repo#7');
  assert.deepEqual(codes(chatty.coverage), ['more_replies']);
  assert.equal(chatty.coverage.gaps[0].next, null, 'no call in this tool reads an issue\'s comments');
  assert.match(chatty.coverage.gaps[0].detail, /3 comment\(s\)/);
  assert.match(chatty.coverage_notice, /no tool can fetch this/);
  assert.equal(JSON.stringify(chatty.coverage).includes('"tool"'), false, 'no invented child tool or resource');

  // A pull request's review comments are the same omitted children.
  const prArgs = { resource: 'pull_request', owner: 'acme', repo: 'example-repo', number: 8 };
  const pr = attachDerivedCoverage('memda_github_read', prArgs, { ok: true, resource: 'pull_request', owner: 'acme', repo: 'example-repo', number: 8, path: null, ref: null, data: { number: 8, comments: 0, review_comments: 2 } });
  assert.deepEqual(codes(pr.coverage), ['more_replies']);
  assert.match(pr.coverage.gaps[0].detail, /2 review comment\(s\)/);

  // ...and an item with no comments at all is complete for that item.
  const quiet = attachDerivedCoverage('memda_github_read', prArgs, { ok: true, resource: 'pull_request', owner: 'acme', repo: 'example-repo', number: 8, path: null, ref: null, data: { number: 8, comments: 0, review_comments: 0 } });
  assert.equal(quiet.coverage.complete, true);

  // A missing or malformed comment count cannot prove there are no omitted replies.
  for (const data of [{ number: 7 }, { number: 7, comments: '3' }, { number: 7, comments: 0, review_comments: 'x' }]) {
    const unknown = attachDerivedCoverage('memda_github_read', args, { ok: true, resource: 'issue', owner: 'acme', repo: 'example-repo', number: 7, path: null, ref: null, data });
    assert.equal(unknown.coverage.complete, false, JSON.stringify(data));
    assert.deepEqual(codes(unknown.coverage), ['more_results']);
    assert.equal(unknown.coverage.gaps[0].next, null);
  }
});

test('memda_github_read/file: inline content, a directory listing and the size-0 empty-file proof', () => {
  const args = { resource: 'file', owner: 'acme', repo: 'example-repo', path: 'docs/a.txt' };
  const body = 'hello world\n';
  const complete = { ok: true, resource: 'file', owner: 'acme', repo: 'example-repo', path: 'docs/a.txt', ref: null, data: { type: 'file', encoding: 'base64', size: Buffer.byteLength(body), name: 'a.txt', path: 'docs/a.txt', content: Buffer.from(body, 'utf8').toString('base64') } };
  const file = attachDerivedCoverage('memda_github_read', args, complete);
  assertAdditive(complete, file);
  assert.equal(file.coverage.complete, true);
  assert.equal(file.coverage.fetched.count, 1);
  assertAnchor(file.coverage, 'memda_github_read', 'github.com/acme/example-repo/docs/a.txt');

  // Base64 that decodes to less than the declared size is a byte-truncated read.
  const short = attachDerivedCoverage('memda_github_read', args, { ok: true, resource: 'file', owner: 'acme', repo: 'example-repo', path: 'docs/a.txt', ref: null, data: { type: 'file', encoding: 'base64', size: 4096, content: Buffer.from('abc', 'utf8').toString('base64') } });
  assert.deepEqual(codes(short.coverage), ['truncated_bytes']);
  assert.equal(short.coverage.gaps[0].next, null);
  assert.match(short.coverage.gaps[0].detail, /decodes to 3 of 4096 bytes/);

  // No inline content beside a POSITIVE size is GitHub's "too large to inline", never an empty file.
  const noInline = attachDerivedCoverage('memda_github_read', args, { ok: true, resource: 'file', owner: 'acme', repo: 'example-repo', path: 'docs/a.txt', ref: null, data: { type: 'file', encoding: 'none', size: 2_000_000, content: '' } });
  assert.deepEqual(codes(noInline.coverage), ['truncated_bytes']);
  assert.equal(noInline.coverage.gaps[0].next, null);
  assert.equal(noInline.coverage.complete, false);

  // ...whereas a declared size of 0 IS the proof that the missing content is the whole file.
  const empty = attachDerivedCoverage('memda_github_read', args, { ok: true, resource: 'file', owner: 'acme', repo: 'example-repo', path: 'docs/a.txt', ref: null, data: { type: 'file', encoding: 'none', size: 0, content: '' } });
  assert.equal(empty.coverage.complete, true);
  assert.equal(empty.coverage.fetched.count, 1);

  // A VALID inline entry proves the file whole: the empty payload, and a payload wrapped at 60
  // columns the way the API wraps it (only legal base64 whitespace is normalized away).
  const validEmpty = attachDerivedCoverage('memda_github_read', args, { ok: true, resource: 'file', owner: 'acme', repo: 'example-repo', path: 'docs/a.txt', ref: null, data: { type: 'file', encoding: 'base64', size: 0, content: '' } });
  assert.equal(validEmpty.coverage.complete, true);
  const wrapped = Buffer.from(body, 'utf8').toString('base64').replace(/(.{4})/g, '$1\n');
  const lineBroken = attachDerivedCoverage('memda_github_read', args, { ok: true, resource: 'file', owner: 'acme', repo: 'example-repo', path: 'docs/a.txt', ref: null, data: { type: 'file', encoding: 'base64', size: Buffer.byteLength(body), content: wrapped } });
  assert.equal(lineBroken.coverage.complete, true, 'a line-broken payload is the same bytes');

  // Non-canonical base64 can decode to the same byte count; that is a contradiction, not a proof.
  const canonical = attachDerivedCoverage('memda_github_read', args, { ok: true, resource: 'file', owner: 'acme', repo: 'example-repo', path: 'docs/a.txt', ref: null, data: { type: 'file', encoding: 'base64', size: 1, content: 'YQ==' } });
  assert.equal(canonical.coverage.complete, true);
  const nonCanonical = attachDerivedCoverage('memda_github_read', args, { ok: true, resource: 'file', owner: 'acme', repo: 'example-repo', path: 'docs/a.txt', ref: null, data: { type: 'file', encoding: 'base64', size: 1, content: 'YR==' } });
  assert.equal(nonCanonical.coverage.complete, false, '"YR==" decodes to the same byte count but is not canonical base64');
  assert.deepEqual(codes(nonCanonical.coverage), ['truncated_bytes']);
  assert.equal(nonCanonical.coverage.gaps[0].next, null);
  assert.match(nonCanonical.coverage.gaps[0].detail, /not canonical base64/);

  // More bytes than the entry declares is contradictory metadata, not a whole file.
  const oversize = attachDerivedCoverage('memda_github_read', args, { ok: true, resource: 'file', owner: 'acme', repo: 'example-repo', path: 'docs/a.txt', ref: null, data: { type: 'file', encoding: 'base64', size: 3, content: Buffer.from('abcd', 'utf8').toString('base64') } });
  assert.equal(oversize.coverage.complete, false);
  assert.deepEqual(codes(oversize.coverage), ['truncated_bytes']);
  assert.match(oversize.coverage.gaps[0].detail, /decodes to 4 of 3 bytes/);
  assert.equal(JSON.stringify(oversize.coverage).includes('YWJjZA=='), false, 'no raw content rides the envelope');
  assert.match(oversize.coverage_notice, /decodes to 4 of 3 bytes/);

  // An explicit truncation outranks the empty-file proof: size 0 alone is no longer enough.
  for (const data of [
    { type: 'file', encoding: 'none', size: 0, content: '', truncated: true },
    { type: 'file', encoding: 'base64', size: 0, content: '', truncated: true },
  ]) {
    const cut = attachDerivedCoverage('memda_github_read', args, { ok: true, resource: 'file', owner: 'acme', repo: 'example-repo', path: 'docs/a.txt', ref: null, data });
    assert.equal(cut.coverage.complete, false, JSON.stringify(data));
    assert.deepEqual(codes(cut.coverage), ['truncated_bytes']);
    assert.equal(cut.coverage.gaps[0].next, null);
    assert.match(cut.coverage.gaps[0].detail, /truncated/);
  }

  // A DIRECTORY is answered as an array of immediate entries: a partial, non-recursive listing.
  const listing = attachDerivedCoverage('memda_github_read', { ...args, path: 'docs' }, { ok: true, resource: 'file', owner: 'acme', repo: 'example-repo', path: 'docs', ref: null, data: [{ type: 'file', size: 1 }, { type: 'dir', size: 0 }] });
  assert.equal(listing.coverage.shape, 'page');
  assert.equal(listing.coverage.fetched.count, 2);
  assert.deepEqual(codes(listing.coverage), ['more_results']);
  assert.equal(listing.coverage.gaps[0].next, null);
  assert.match(listing.coverage.gaps[0].detail, /not recursive/);

  // An unrecognized entry shape never claims to be a whole file.
  const unknown = attachDerivedCoverage('memda_github_read', args, { ok: true, resource: 'file', owner: 'acme', repo: 'example-repo', path: 'docs/a.txt', ref: null, data: 'not an entry' });
  assert.equal(unknown.coverage.complete, false);
  assert.equal(unknown.coverage.fetched.count, 0);
  assert.deepEqual(codes(unknown.coverage), ['truncated_bytes']);
  assert.equal(unknown.coverage.gaps[0].next, null);
});

test('memda_github_read/checks: GitHub\'s own total_count is the completeness fact, and a wider page is the next call', () => {
  const runs = times(2);
  const args = { resource: 'checks', owner: 'acme', repo: 'example-repo', ref: 'main', limit: 20 };
  const result = { ok: true, resource: 'checks', owner: 'acme', repo: 'example-repo', number: null, path: null, ref: 'main', data: { total_count: 41, check_runs: runs } };
  const partial = attachDerivedCoverage('memda_github_read', args, result);
  assertAdditive(result, partial);
  assert.equal(partial.coverage.shape, 'page');
  assert.equal(partial.coverage.fetched.count, 2);
  assertAnchor(partial.coverage, 'memda_github_read', 'github.com/acme/example-repo@main');
  assert.deepEqual(codes(partial.coverage), ['more_results']);
  assert.deepEqual(partial.coverage.gaps[0].next, { tool: 'memda_github_read', args: { resource: 'checks', owner: 'acme', repo: 'example-repo', ref: 'main', limit: 40 } });
  assert.match(partial.coverage.gaps[0].detail, /2 of 41 check run\(s\)/);

  // The continuation repeats the caller's PUBLIC typed arguments and a bounded wider limit — and
  // never the internal, proxy-injected caller identity.
  const identityArgs = { account_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', resource: 'checks', owner: 'acme', repo: 'example-repo', ref: 'main', limit: 20, parent_agent_session_id: 'codex-thread' };
  const stripped = attachDerivedCoverage('memda_github_read', identityArgs, { ok: true, resource: 'checks', owner: 'acme', repo: 'example-repo', ref: 'main', data: { total_count: 41, check_runs: runs } });
  assert.deepEqual(stripped.coverage.gaps[0].next, {
    tool: 'memda_github_read',
    args: { account_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', resource: 'checks', owner: 'acme', repo: 'example-repo', ref: 'main', limit: 40 },
  });
  assert.equal('parent_agent_session_id' in stripped.coverage.gaps[0].next.args, false, 'the internal caller identity is never echoed');

  // At the tool's maximum page there is no wider call left: next is null, never an invented page.
  const capped = attachDerivedCoverage('memda_github_read', { ...args, limit: 100 }, { ok: true, resource: 'checks', owner: 'acme', repo: 'example-repo', ref: 'main', data: { total_count: 500, check_runs: runs } });
  assert.deepEqual(codes(capped.coverage), ['more_results']);
  assert.equal(capped.coverage.gaps[0].next, null);

  const whole = attachDerivedCoverage('memda_github_read', args, { ok: true, resource: 'checks', owner: 'acme', repo: 'example-repo', ref: 'main', data: { total_count: 2, check_runs: runs } });
  assert.equal(whole.coverage.complete, true);

  // A page shorter than the requested limit is NOT proof on its own: total_count is required.
  const noTotal = attachDerivedCoverage('memda_github_read', args, { ok: true, resource: 'checks', owner: 'acme', repo: 'example-repo', ref: 'main', data: { check_runs: runs } });
  assert.equal(noTotal.coverage.complete, false);
  assert.deepEqual(codes(noTotal.coverage), ['more_results']);
  assert.equal(noTotal.coverage.gaps[0].next, null);
  assert.match(noTotal.coverage.gaps[0].detail, /no total_count/);

  const noArray = attachDerivedCoverage('memda_github_read', args, { ok: true, resource: 'checks', owner: 'acme', repo: 'example-repo', ref: 'main', data: { total_count: 0 } });
  assert.equal(noArray.coverage.complete, false);
  assert.equal(noArray.coverage.fetched.count, 0);
  assert.match(noArray.coverage.gaps[0].detail, /no check-run array/);

  // A total_count BELOW the runs it came with is contradictory metadata: no wider page is
  // invented for it, and it is not a completeness proof.
  const contradictory = attachDerivedCoverage('memda_github_read', args, { ok: true, resource: 'checks', owner: 'acme', repo: 'example-repo', ref: 'main', data: { total_count: 0, check_runs: runs } });
  assert.equal(contradictory.coverage.complete, false);
  assert.equal(contradictory.coverage.fetched.count, 2);
  assert.deepEqual(codes(contradictory.coverage), ['more_results']);
  assert.equal(contradictory.coverage.gaps[0].next, null);
  assert.match(contradictory.coverage.gaps[0].detail, /total_count below the check runs/);
});

test('memda_github_search: complete only with a total_count AND incomplete_results: false', () => {
  const items = times(2);
  const args = { kind: 'code', query: 'coverage envelope', limit: 20 };
  const result = { ok: true, kind: 'code', query: 'coverage envelope', data: { total_count: 57, incomplete_results: false, items } };
  const short = attachDerivedCoverage('memda_github_search', args, result);
  assertAdditive(result, short);
  assert.equal(short.coverage.shape, 'ranked');
  assert.equal(short.coverage.fetched.count, 2);
  assert.equal(short.data, result.data, 'GitHub\'s own data is never copied or rewritten');
  assert.match(short.coverage.anchor.id, /^github\.com\/search\/code\/[0-9a-f]{16}$/);
  assert.equal(short.coverage.anchor.id.includes('coverage envelope'), false, 'the raw query is never copied into the anchor');
  assert.deepEqual(codes(short.coverage), ['more_results']);
  assert.deepEqual(short.coverage.gaps[0].next, { tool: 'memda_github_search', args: { kind: 'code', query: 'coverage envelope', limit: 40 } });
  assert.match(short.coverage.gaps[0].detail, /2 of 57 match\(es\)/);

  // The search continuation keeps every public typed argument — and drops only the proxy-injected
  // caller identity.
  const identityArgs = { account_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', kind: 'code', query: 'coverage envelope', limit: 20, parent_agent_session_id: 'codex-thread' };
  const stripped = attachDerivedCoverage('memda_github_search', identityArgs, { ok: true, kind: 'code', query: 'coverage envelope', data: { total_count: 57, incomplete_results: false, items } });
  assert.deepEqual(stripped.coverage.gaps[0].next, {
    tool: 'memda_github_search',
    args: { account_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', kind: 'code', query: 'coverage envelope', limit: 40 },
  });
  assert.equal('parent_agent_session_id' in stripped.coverage.gaps[0].next.args, false, 'the internal caller identity is never echoed');

  // The authoritative zero: 0 items, total_count 0, complete.
  const none = attachDerivedCoverage('memda_github_search', args, { ok: true, kind: 'code', query: 'coverage envelope', data: { total_count: 0, incomplete_results: false, items: [] } });
  assert.equal(none.coverage.complete, true);
  assert.equal(none.coverage.fetched.count, 0);

  // An empty (or short) page beside a larger total_count is incomplete — never "no matches".
  const emptyButMore = attachDerivedCoverage('memda_github_search', args, { ok: true, kind: 'code', query: 'coverage envelope', data: { total_count: 9, incomplete_results: false, items: [] } });
  assert.deepEqual(codes(emptyButMore.coverage), ['more_results']);
  assert.equal(emptyButMore.coverage.fetched.count, 0);

  // A total_count BELOW the items it came with is contradictory metadata, even when GitHub's own
  // finish flag says the search completed.
  const contradictory = attachDerivedCoverage('memda_github_search', args, { ok: true, kind: 'code', query: 'coverage envelope', data: { total_count: 0, incomplete_results: false, items } });
  assert.equal(contradictory.coverage.complete, false);
  assert.equal(contradictory.coverage.fetched.count, 2);
  assert.deepEqual(codes(contradictory.coverage), ['more_results']);
  assert.equal(contradictory.coverage.gaps[0].next, null);
  assert.match(contradictory.coverage.gaps[0].detail, /total_count below the items/);

  // GitHub's own "I did not finish" flag: no invented query refinement, next is null.
  const partial = attachDerivedCoverage('memda_github_search', args, { ok: true, kind: 'code', query: 'coverage envelope', data: { total_count: 2, incomplete_results: true, items } });
  assert.deepEqual(codes(partial.coverage), ['more_results']);
  assert.equal(partial.coverage.gaps[0].next, null);
  assert.match(partial.coverage.gaps[0].detail, /incomplete_results/);

  // A missing pagination fact is reported as unknown, not as a finished search.
  for (const [data, pattern] of [
    [{ incomplete_results: false, items }, /no total_count/],
    [{ total_count: 2, items }, /no incomplete_results flag/],
    [{ total_count: 0, incomplete_results: false }, /no items array/],
  ]) {
    const unknown = attachDerivedCoverage('memda_github_search', args, { ok: true, kind: 'code', query: 'coverage envelope', data });
    assert.equal(unknown.coverage.complete, false, JSON.stringify(data));
    assert.equal(unknown.coverage.gaps[0].next, null);
    assert.match(unknown.coverage.gaps[0].detail, pattern);
  }

  // An unknown search kind, a non-success result and a refusal all make no claim at all.
  const unknownKind = { ok: true, kind: 'users', query: 'x', data: { total_count: 0, incomplete_results: false, items: [] } };
  assert.equal(attachDerivedCoverage('memda_github_search', { kind: 'users', query: 'x' }, unknownKind), unknownKind);
  const refusal = { ok: false, error: { code: 'network_unavailable', message: 'offline' } };
  assert.equal(attachDerivedCoverage('memda_github_search', args, refusal), refusal);
});

// The three explicit read tools that reported `unknown` for a complete
// answer — `memda_get_session` (18 calls) and `memda_search_sessions` (3) because their rows
// are not a top-level array, and `search_memories` (1) whenever its page shape hid the count — must
// record `ok` / `empty` / `degraded` for every shape their derivations accept. The unknown
// fall-through must be UNREACHABLE for them.
//
// Driven end to end through the real production order: attachDerivedCoverage builds the envelope,
// then the observer classifies the result the derivation produced (the same order mcp-server's
// completion owner runs them: parts/05-format-source.js).
const { observeToolResult } = require('../lib/mcp-usage-observation');

test('memda_get_session / memda_search_sessions / search_memories never record unknown', () => {
  const cases = [
    // search_memories — counted off its own top-level `results` array (unchanged path).
    ['search_memories', { query: 'q', limit: 10 }, { results: times(2), source: { ok: true } }, 'ok'],
    ['search_memories', { query: 'q', limit: 10 }, { results: [], source: { ok: true } }, 'empty'],
    ['search_memories', { query: 'q' }, { results: [], source: { searched: true, ok: false, reason: 'fts_unavailable' } }, 'degraded'],
    // memda_get_session — one session page: a row array AND the paging fields (mcp-server's own
    // envelope), then the same page with no paging fields at all.
    ['memda_get_session', { session_id: 'S1' }, { ok: true, session_id: 'S1', messages: times(2), has_more: false, next_cursor: null, truncated_reason: null }, 'ok'],
    ['memda_get_session', { session_id: 'S1' }, { ok: true, session_id: 'S1', messages: [], has_more: false, next_cursor: null, truncated_reason: null }, 'empty'],
    ['memda_get_session', { session_id: 'S1' }, { ok: true, session_id: 'S1', messages: times(1) }, 'ok'],
    ['memda_get_session', { session_id: 'S1' }, { ok: true, session_id: 'S1', messages: [] }, 'empty'],
    ['memda_get_session', { source_id: 'SRC' }, { records: times(3), has_more: true, next_cursor: 'CUR' }, 'degraded'],
    // memda_search_sessions — one ranked fleet page.
    ['memda_search_sessions', { query: 'q', limit: 10 }, { results: times(2), sources: { ctm_db: { ok: true, searched: true } } }, 'ok'],
    ['memda_search_sessions', { query: 'q' }, { results: [], sources: {} }, 'empty'],
    ['memda_search_sessions', { query: 'q' }, { results: [], sources: { ctm_db: { ok: false, searched: true, reason: 'ctm_unreachable' } } }, 'degraded'],
  ];
  for (const [tool, args, body, expected] of cases) {
    const adopted = attachDerivedCoverage(tool, args, body);
    assert.ok(adopted.coverage, `${tool}: the derivation claimed the result`);
    const recorded = observeToolResult(adopted, { tool });
    assert.equal(recorded.outcome, expected, `${tool} ${JSON.stringify(body)}`);
    assert.notEqual(recorded.outcome, 'unknown', `${tool} must never record unknown`);
  }
  // …and the guarantee is per-tool: a complete envelope the counter cannot measure is still not
  // guessed at (the neighbouring decision, unchanged).
  assert.deepEqual(observeToolResult({ nodes: [], coverage: { complete: true, gaps: [] } }, { tool: 'entity_graph' }),
    { outcome: 'unknown', reason: '' });
});
