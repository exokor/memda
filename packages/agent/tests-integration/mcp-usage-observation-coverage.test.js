'use strict';

// The EXPLICIT read tools record a real semantic outcome.
//
// Most explicit MCP calls were recorded `unknown` and none `ok`, because the
// observer only read a top-level string `status` — while the read tools answer
// `{results|memory_results|entities|entries|timeline, coverage}`. This file pins the coverage fallback
// at the observer AND at the dispatcher seam that has to hand it the tool name, and it pins the
// enforcement: the set of tools the coverage fallback can count must be a DECIDED set against the
// derivation table, so a new derived read tool cannot land undecided.
//
// Nothing here boots a brain, listens on a port or touches the live data dir: the observer is pure and
// the dispatcher is driven through its injected recorder.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const observation = require('../lib/mcp-usage-observation');
const dispatch = require('../lib/mcp-usage-dispatch');
const { GAP_CODES } = require('../lib/linked-coverage');
const { DERIVED_TOOL_NAMES, attachDerivedCoverage } = require('../lib/linked-coverage-derive');

const { RESULT_COUNT } = observation;

// One fixture builder per counted tool: the SAME row field the derivation reads
// (lib/linked-coverage-derive.js:407-447). Asserted against the real map below, so a renamed field
// fails here instead of silently classifying every call `unknown`.
const ROWS_FIELD = Object.freeze({
  search_memories: 'results',
  memda_lookup_context: 'memory_results',
  entity_search: 'entities',
  knowledge_query: 'entries',
  knowledge_timeline: 'timeline',
});

function resultWithRows(tool, rows, coverage) {
  const field = ROWS_FIELD[tool];
  const result = { [field]: rows };
  if (coverage !== undefined) result.coverage = coverage;
  return result;
}

const complete = (gaps = []) => ({ complete: gaps.length === 0, gaps });

/**
 * The tools that carry a derived coverage envelope but are deliberately NOT in RESULT_COUNT, with the
 * one-line reason each one is not counted. This list is the decision record — a NEW tool in the
 * derivation table matching neither map fails the enforcement test below, and a tool may not appear in
 * both (that would be two contradictory decisions).
 */
const COVERAGE_ONLY = Object.freeze({
  // The result carries its own top-level `status`, so the status path classifies it and a row count
  // could only ever agree or contradict it.
  memda_memory_recall: 'top-level status (ok|empty|degraded) already classifies it',
  memda_memory_read: 'top-level status + found flag; a single note, not a row array',
  // A single anchored object: there is no row array whose length distinguishes empty from ok.
  memda_get_session: 'one session object; no row array to count',
  hub_session_read: 'one session object; no row array to count',
  hub_read_file: 'one file body; the gap codes (truncated_bytes) say what was cut',
  memda_ctm_context: 'one composite snapshot object; no row array to count',
  // A page whose size is bounded by the cursor, not by "how many exist": only the gap codes say
  // whether more lies beyond the fetched range.
  memda_search_sessions: 'cursor-paged (more_before/more_after); 0 rows is a legitimate page',
  hub_list: 'directory listing, truncated by the hub; gaps carry the truth',
  memda_imessage_search: 'cursor-paged message page; gaps carry the truth',
  memda_imessage_read_chat: 'one chat window; gaps carry the truth',
  memda_imessage_list_chats: 'cursor-paged chat list; gaps carry the truth',
  // Ranked/composite readers whose zero rows cannot be told from a filtered-out answer by length
  // alone (the caller's filters are not part of the result), so the count would claim more than it
  // knows.
  entity_graph: 'composite walk; frontier_count (a gap) decides, not node count',
  list_people: 'name/relationship filtered: 0 rows is not an empty store',
  memda_diary_read: 'date/agent filtered page; 0 rows is not an empty diary',
  memda_context_pack: 'multi-leg pack: per-leg gaps decide, never the fused count',
  memda_context_hint: 'multi-leg hint: per-leg gaps decide, never the fused count',
  memda_github_read: 'one file/issue/PR resource; no row array to count',
  memda_github_search: 'kind-dependent search page (repositories|issues|code); gaps carry the truth',
});

/**
 * Enforcement: the derived read tools that no decision covers. An empty array is the passing
 * state; a tool added to lib/linked-coverage-derive.js without an entry here (or in RESULT_COUNT)
 * shows up by name, so the failure message says exactly what to decide.
 */
function undecidedDerivedTools(derivedNames) {
  const decided = new Set([...Object.keys(RESULT_COUNT), ...Object.keys(COVERAGE_ONLY)]);
  return [...derivedNames].filter((name) => !decided.has(name)).sort();
}

describe('coverage fallback: explicit read outcomes', () => {
  it('every counted tool reports empty for 0 rows, ok for 2 rows', () => {
    for (const [tool, field] of Object.entries(ROWS_FIELD)) {
      // The fixture field IS the field the production counter reads.
      assert.deepEqual(RESULT_COUNT[tool]({ [field]: [1, 2] }), 2, `${tool} counts ${field}`);
      assert.deepEqual(observation.observeToolResult(resultWithRows(tool, [], complete()), { tool }),
        { outcome: 'empty', reason: '' }, `${tool} with 0 rows`);
      assert.deepEqual(observation.observeToolResult(resultWithRows(tool, [{ id: 'a' }, { id: 'b' }], complete()), { tool }),
        { outcome: 'ok', reason: '' }, `${tool} with 2 rows`);
    }
  });

  it('an incomplete coverage is degraded with the FIRST gap code as reason', () => {
    for (const tool of Object.keys(ROWS_FIELD)) {
      const result = resultWithRows(tool, [], { complete: false, gaps: [{ code: 'member_unavailable' }] });
      assert.deepEqual(observation.observeToolResult(result, { tool }),
        { outcome: 'degraded', reason: 'member_unavailable' }, `${tool} member_unavailable`);
      // The other gap codes the derivations emit do not collapse to `other`.
      for (const code of GAP_CODES) {
        assert.deepEqual(observation.observeToolResult(resultWithRows(tool, [], { complete: false, gaps: [{ code }] }), { tool }),
          { outcome: 'degraded', reason: code }, `${tool} gap ${code}`);
      }
    }
  });

  it('search_memories answering from the local replica records degraded/home_unavailable', () => {
    // How a home refusal reaches the observer: population-readthrough marks the answer partial and
    // attaches the coverage gap.
    const result = {
      results: [{ id: 'local-row' }],
      coverage: { complete: false, gaps: [{ code: 'home_unavailable', detail: 'the home was unreachable', next: null }] },
    };
    assert.deepEqual(observation.observeToolResult(result, { tool: 'search_memories' }),
      { outcome: 'degraded', reason: 'home_unavailable' });
    // A hub/member that was never asked is the same degraded class, with its own code.
    const notSearched = { results: [], coverage: { complete: false, gaps: [{ code: 'machine_not_searched' }] } };
    assert.deepEqual(observation.observeToolResult(notSearched, { tool: 'search_memories' }),
      { outcome: 'degraded', reason: 'machine_not_searched' });
  });

  it('a recognised top-level status keeps priority over the coverage fallback', () => {
    const incomplete = { complete: false, gaps: [{ code: 'member_unavailable' }] };
    assert.deepEqual(observation.observeToolResult({ status: 'ok', coverage: incomplete }), { outcome: 'ok', reason: '' });
    assert.deepEqual(observation.observeToolResult({ status: 'degraded', reason: 'recall_degraded', coverage: incomplete }),
      { outcome: 'degraded', reason: 'recall_degraded' });
    // An agent-memory result is unchanged: `memda_memory_recall`'s own status + reason.
    for (const reason of ['no_signal_terms', 'no_candidates', 'budget_omitted', 'candidates_withheld']) {
      assert.deepEqual(observation.observeToolResult({ status: 'empty', reason }), { outcome: 'empty', reason });
    }
    assert.deepEqual(observation.observeToolResult({ status: 'ok', included_ids: ['n1'], prompt_context: 'x' }),
      { outcome: 'ok', reason: '' });
    // A coverage-bearing result the counter cannot measure is still not guessed at.
    assert.deepEqual(observation.observeToolResult({ nodes: [] , coverage: complete() }, { tool: 'entity_graph' }),
      { outcome: 'unknown', reason: '' });
    assert.deepEqual(observation.observeToolResult({ results: [] }, { tool: 'search_memories' }),
      { outcome: 'unknown', reason: '' }, 'no coverage, no status: still unknown');
  });

  it('the new reasons are members of the closed vocabulary', () => {
    for (const code of ['no_signal_terms', 'no_candidates', 'budget_omitted', 'candidates_withheld', 'caller_deadline', 'member_unavailable']) {
      assert.equal(observation.normalizeReason(code), code, `${code} must survive normalization`);
    }
    // Every gap a derivation can emit is a legal observation reason, so a degraded read never
    // collapses to `other` when the closed list and the gap vocabulary drift apart.
    for (const code of GAP_CODES) {
      assert.ok(observation.REASON_VALUES.includes(code), `${code} is missing from REASON_VALUES`);
    }
    // …and the set is still CLOSED: unknown text is not carried through.
    assert.equal(observation.normalizeReason('http_503'), 'other');
  });

  it('the real derivation feeds the fallback with the fields the counter reads (end to end)', () => {
    // The production path: attachDerivedCoverage runs BEFORE the completion owner
    // (mcp-server/parts/05-format-source.js:789/791), so the observer is handed a result the
    // derivation, not the test, built.
    const cases = [
      ['search_memories', { results: [] }, { results: [{ id: 'a' }, { id: 'b' }] }],
      ['memda_lookup_context', { sources: {}, memory_results: [] }, { sources: {}, memory_results: [{ id: 'a' }, { id: 'b' }] }],
      ['entity_search', { entities: [] }, { entities: [{ id: 'a' }, { id: 'b' }] }],
      ['knowledge_query', { entries: [] }, { entries: [{ id: 'a' }, { id: 'b' }] }],
      ['knowledge_timeline', { timeline: [] }, { timeline: [{ id: 'a' }, { id: 'b' }] }],
    ];
    for (const [tool, emptyBody, twoBody] of cases) {
      const empty = attachDerivedCoverage(tool, { query: 'x' }, emptyBody);
      assert.ok(empty.coverage && empty.coverage.complete === true, `${tool}: a derived envelope`);
      assert.deepEqual(observation.observeToolResult(empty, { tool }), { outcome: 'empty', reason: '' });
      const two = attachDerivedCoverage(tool, { query: 'x' }, twoBody);
      assert.deepEqual(observation.observeToolResult(two, { tool }), { outcome: 'ok', reason: '' });
    }
    // …and a read that had to fall back to this box carries the gap the degrade is derived from.
    const partial = attachDerivedCoverage('search_memories', { query: 'x' }, {
      results: [],
      coverage: { complete: false, gaps: [{ code: 'home_unavailable', detail: 'the home was unreachable', next: null }] },
    });
    assert.deepEqual(observation.observeToolResult(partial, { tool: 'search_memories' }),
      { outcome: 'degraded', reason: 'home_unavailable' });
  });

  it('the dispatcher hands the requested tool name to the observer', () => {
    const recorded = [];
    const completeCall = dispatch.createToolCallCompletion({
      tool: 'search_memories',
      context: { memoryTelemetry: { client: 'claude', surface: 'explicit' } },
      recordToolCall: (row) => recorded.push(row),
      now: () => 0,
    });
    const envelope = { ok: true };
    const returned = completeCall({ results: [], coverage: complete() }, envelope, { thrown: false, unknownTool: false });
    assert.equal(returned, envelope, 'the exact response envelope is returned');
    assert.equal(recorded.length, 1);
    assert.deepEqual(
      { tool: recorded[0].tool, outcome: recorded[0].outcome, reason: recorded[0].reason, client: recorded[0].client },
      { tool: 'search_memories', outcome: 'empty', reason: '', client: 'claude' },
    );
  });
});

describe('enforcement: the counted-tool decision set', () => {
  it('RESULT_COUNT plus the coverage-only allow-list decides every derived read tool', () => {
    assert.deepEqual(Object.keys(RESULT_COUNT).sort(),
      Object.keys(ROWS_FIELD).sort(), 'the counted map is exactly the tools this file fixtures');
    assert.deepEqual(undecidedDerivedTools(DERIVED_TOOL_NAMES), [],
      'a derived read tool with neither a result count nor a coverage-only reason must be decided here');
    // Every allow-list row carries a reason, so the list is a record of decisions, not a hole — and
    // every row names a tool the derivation table really has (a rename must not leave a stale row
    // silently deciding nothing).
    const derived = new Set(DERIVED_TOOL_NAMES);
    for (const [name, reason] of Object.entries(COVERAGE_ONLY)) {
      assert.equal(typeof reason, 'string');
      assert.ok(reason.trim().length > 0, `${name} needs a one-line reason`);
      assert.ok(derived.has(name), `${name} is not a derived read tool any more`);
    }
    // No tool is in both maps: two contradictory decisions is the failure this catches.
    for (const name of Object.keys(RESULT_COUNT)) {
      assert.ok(!(name in COVERAGE_ONLY), `${name} is decided twice`);
    }
  });

  it('the check FAILS when a derived read tool is added without a decision', () => {
    // Demonstrated in-test rather than by editing the source: the same call the test above makes,
    // fed one extra derived tool — exactly what adding an entry to DERIVATIONS produces.
    assert.deepEqual(undecidedDerivedTools([...DERIVED_TOOL_NAMES, 'memda_fake_new_read_tool']),
      ['memda_fake_new_read_tool']);
  });
});
