'use strict';

/*
 * The REAL MCP
 * `tools/call` contracts of the FINAL model-facing bound (`memory/model-context-pack.js`).
 *
 * WHY THIS LIVES HERE. The host suite (`tests-integration/mcp-server.test.js`) is exactly at its
 * file-size freeze, so the cohesive `MCP Server: resources` case that seeds a CTM context DB and calls
 * the session tools was EXTRACTED into this helper — the host file keeps one registration line and
 * SHRINKS. Registration is the host file's job; the cases and their fixtures are this file's job.
 *
 * WHAT IS ACTUALLY MEASURED. Cases 2-5 go through the REAL `handleMcp` `tools/call` path — reader,
 * `lib/linked-coverage-derive.js#attachDerivedCoverage`, `lib/linked-coverage.js#toolResultContent`
 * resource composition, then the boundary — and measure the COMPLETE `{content, structuredContent}`
 * envelope the model would receive (JSON escaping and both representations included, outer JSON-RPC
 * identity excluded). Cases 6-9 are the same production composition without the HTTP-shaped wrapper,
 * for inputs the seeded CTM fixture cannot express (>200 rows, >3 reader gap codes, a reader that
 * reports its own truncation, a pathological failure).
 */

const { GAP_CODES, toolResultContent } = require('../../lib/linked-coverage');
const { attachDerivedCoverage } = require('../../lib/linked-coverage-derive');
const {
  boundContextPackToolResult,
  composeModelToolResult,
  byteLimitFor,
  normalizeModelTokenBudget,
  STRUCTURAL_FLOOR_BYTES,
  MODEL_PACK_KEYS,
  MAX_MODEL_ROWS,
  MAX_REBUILT_GAPS,
  MAX_POINTER_ROWS,
  CONTEXT_PACK_TOOL,
  LOOKUP_TOOL,
  HINT_TOOL,
  PREFLIGHT_OMISSION_REASON,
} = require('../../memory/model-context-pack');

// Every closed key this boundary must never forward: the authenticated alias maps, the backend path,
// raw search results and raw transport/provider payloads.
const FORBIDDEN_PACK_KEYS = Object.freeze([
  'session_aliases', 'selected_session_aliases', 'search_results', 'raw_transport',
  'provider_payload', 'db_path', 'active_source',
]);
// The closed pack vocabulary plus the reader envelope's rebuilt coverage (pack scope only; the
// `coverage_notice` structured mirror is deliberately not re-emitted — its text is the first
// `content` item, and a third copy would spend floor the fixed protocol structure may need).
const PACK_ENVELOPE_KEYS = Object.freeze([...MODEL_PACK_KEYS, 'coverage']);
// The fixed detail literals the rebuilt coverage may carry (never raw reader prose or an exception).
const FIXED_GAP_DETAILS = Object.freeze([
  'older items exist', 'newer items exist', 'thread incomplete', 'more results exist',
  'trimmed to the byte envelope', 'ids lack names', 'source unreadable', 'permission denied',
  'the reader reported an incomplete result',
]);

function bytesOf(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/** The JSON text item of a `tools/call` result: notice items may precede it, resource links follow. */
function jsonItem(assert, result) {
  const items = result.content.filter((item) => item.type === 'text' && item.text.startsWith('{'));
  assert.equal(items.length, 1, 'exactly one JSON content item');
  return JSON.parse(items[0].text);
}

async function callTool(callMcp, assert, name, args, id) {
  const { status, body } = await callMcp({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  assert.equal(status, 200, `${name} answered HTTP ${status}`);
  assert.ok(body && body.result, `${name} answered without a result`);
  return body.result;
}

/** Every measured byte of the complete tool-result envelope, and the bound it must satisfy. */
function measureToolResult(assert, result, tokenBudget) {
  const limit = byteLimitFor(normalizeModelTokenBudget(tokenBudget));
  const bytes = bytesOf(result);
  assert.ok(bytes <= limit, `the complete tool result is ${bytes} bytes, over the disclosed ${limit}`);
  const pack = jsonItem(assert, result);
  assert.equal(pack.transfer.serialized_bytes, bytes,
    'serialized_bytes is the exact fixed point of the complete envelope, digits included');
  assert.equal(pack.transfer.byte_budget, limit);
  assert.equal(pack.transfer.byte_budget_scope, 'mcp_tool_result');
  assert.equal(pack.transfer.structural_floor_bytes, STRUCTURAL_FLOOR_BYTES);
  assert.deepEqual(pack, result.structuredContent,
    'the content JSON item and the structured form are the SAME closed document');
  for (const key of FORBIDDEN_PACK_KEYS) {
    assert.ok(!(key in pack), `internal field ${key} never reaches the model`);
  }
  // The closed vocabulary, plus the failure-only `reason` — present exactly when the pack is a refusal.
  assert.equal('reason' in pack, pack.ok === false,
    'the failure-only reason field is present exactly when the pack is a refusal');
  assert.ok(Object.keys(pack).every((key) => PACK_ENVELOPE_KEYS.includes(key)
    || (pack.ok === false && key === 'reason')),
  `closed pack vocabulary (saw ${Object.keys(pack).join(',')})`);
  return { pack, bytes, limit };
}

/** Assert the rebuilt coverage is closed: known codes only, fixed details only, retained ids only. */
function assertClosedCoverage(assert, pack) {
  if (!pack.coverage) return;
  for (const gap of pack.coverage.gaps) {
    assert.ok(GAP_CODES.includes(gap.code), `gap code ${gap.code} is not in the closed set`);
    assert.ok(FIXED_GAP_DETAILS.includes(gap.detail), `gap detail ${JSON.stringify(gap.detail)} is not fixed`);
    if (gap.next) {
      for (const id of gap.next.args.session_ids) {
        assert.ok(pack.selected_session_ids.includes(id), `continuation cited the dropped id ${id}`);
      }
    }
  }
}

/** The production composition without the HTTP-shaped wrapper. */
function composeToolCall(toolName, args, pack) {
  const result = attachDerivedCoverage(toolName, args, pack);
  return { content: toolResultContent(result, []), structuredContent: result };
}

function runBoundary(toolName, args, pack) {
  return boundContextPackToolResult(toolName, args, composeToolCall(toolName, args, pack));
}

/**
 * The boundary as the lead measured it: the caller's own pack handed straight in (no derive step), so a
 * reader-supplied `coverage.gaps` list reaches this boundary verbatim. `attachDerivedCoverage` would
 * replace it with its own derived envelope, which is why the gap-code contracts use this entry point.
 */
function runRawBoundary(args, pack) {
  return boundContextPackToolResult(CONTEXT_PACK_TOOL, args, { structuredContent: pack });
}

function closedPack(extra = {}) {
  return {
    ok: true,
    source: 'ctm-db',
    task: 'wp8',
    query: '',
    mode: 'auto',
    selected_session_ids: [],
    sessions: [],
    summaries: [],
    messages: [],
    text: '',
    transfer: { truncated: false },
    ...extra,
  };
}

function gapCodes(count) {
  return {
    gaps: Array.from({ length: count }, (_unused, index) => ({
      code: GAP_CODES[index % GAP_CODES.length],
      detail: `reader prose ${index} `.repeat(40),
      next: null,
    })),
    shape: 'page',
  };
}

/**
 * A lookup result carrying every INTERNAL field: the CTM database path, the active
 * source, the alias maps and the raw search/provider payloads — plus a pack whose own transfer budget is
 * the real 6,000, not the tool argument.
 */
function lookupFixture({ sessionCount = 8, extra = {} } = {}) {
  const lookup = {
    degraded: false,
    code: null,
    route: { route: 'memda_session_context', primary_tools: [LOOKUP_TOOL] },
    query: 'parser regression decision',
    memory_results: Array.from({ length: 40 }, (_unused, index) => ({
      memory_id: `m${index}`, content: 'M'.repeat(2000), provider_payload: { raw: 'R'.repeat(2000) },
    })),
    session_results: Array.from({ length: sessionCount }, (_unused, index) => ({
      session_id: `ctm-${index}`, title: `Session ${index}`, search_results: [{ raw: 'S'.repeat(2000) }],
    })),
    entity_results: [],
    knowledge: [],
    ctm_operational_context: null,
    context_pack: {
      ok: true,
      source: 'ctm-db',
      task: 'parser regression',
      query: 'parser regression',
      mode: 'compact',
      selected_session_ids: ['ctm-0'],
      sessions: [{ session_id: 'ctm-0', title: 'Session 0' }],
      summaries: [],
      messages: [],
      text: 'rendered',
      transfer: { token_budget: 6000, truncated: false, served_from: 'conversation_text_items_v2' },
      db_path: '/tmp/wp8-never-serialized.sqlite',
      active_source: 'ctm-db',
      session_aliases: { 'ctm-root': ['provider-1'] },
      selected_session_aliases: ['provider-1'],
      search_results: [{ raw: 'search payload' }],
    },
    sources: {
      // A leg with NO count and one with NO ok flag: neither may be invented (count 0 / ok true).
      memories: { searched: true, ok: true },
      knowledge: { searched: false, count: 0 },
      ctm_sessions: { searched: true, ok: true, count: sessionCount, source: 'ctm-db' },
      ctm_context_pack: { searched: true, ok: true, count: 1, reason: '' },
      entities: { searched: true, ok: false, count: 0, reason: 'entity_search_failed' },
    },
    ...extra,
  };
  lookup.coverage = {
    anchor: { kind: LOOKUP_TOOL, id: lookup.query },
    shape: 'composite',
    fetched: { count: lookup.memory_results.length },
    complete: true,
    gaps: [],
  };
  return lookup;
}

// The derived envelope `attachDerivedCoverage` builds for the hint: its anchor is the RAW query and its
// gap details quote the raw source error — which is exactly why a preflight rebuild must not keep it.
const DERIVED_HINT_ANCHOR = 'RAW-QUERY-ANCHOR parser regression decision';
const PRIVATE_ERROR_MARKER = 'ECONNREFUSED /fixture-private/should-never-reach-the-model.sqlite';

function derivedHintCoverage() {
  return {
    anchor: { kind: HINT_TOOL, id: DERIVED_HINT_ANCHOR },
    shape: 'composite',
    fetched: { count: 1 },
    complete: false,
    gaps: [
      { code: 'source_unavailable', detail: `source "ctm_sessions" is unavailable: ${PRIVATE_ERROR_MARKER}`, next: null },
      { code: 'permission_denied', detail: `source "entities" is unavailable: ${PRIVATE_ERROR_MARKER}`, next: null },
      { code: 'source_unavailable', detail: 'a duplicate code is deduplicated', next: null },
    ],
  };
}

/** A context-hint result whose embedded lookup is the full raw payload (the default hint). */
function hintFixture({ lookup = lookupFixture(), coverage, extra = {} } = {}) {
  const derived = coverage === undefined ? derivedHintCoverage() : coverage;
  const result = {
    route: { route: 'memda_session_context', primary_tools: [LOOKUP_TOOL] },
    confidence: 0.9,
    must_use_memda_before_answer: true,
    should_inject_context: true,
    recommended_tools: [LOOKUP_TOOL],
    skipped_reason: '',
    compact_profile: { summary: 'compact' },
    lookup,
    prompt_context: 'P'.repeat(1785),
    sources: { profile: { included: true, evidence_count: 1 }, lookup: lookup ? lookup.sources : null },
    ...extra,
  };
  if (derived) {
    result.coverage = derived;
    result.coverage_notice = derived.gaps.map((gap) => `Context incomplete: ${gap.code} — ${gap.detail}`).join('\n');
  }
  return result;
}

function registerMcpContextPackBoundaryContracts({ it, assert, callMcp }) {
  it('serves cached CTM context through session tools before memory fallback', async () => {
    const session = await callMcp({
      jsonrpc: '2.0',
      id: 24,
      method: 'tools/call',
      params: { name: 'memda_get_session', arguments: { session_id: 'ctm-r', limit: 0 } },
    });
    // The JSON item, not `content[0]`: a coverage notice item may precede it.
    const sessionData = jsonItem(assert, session.body.result);
    assert.equal(sessionData.source, 'ctm-db');
    assert.equal(sessionData.transfer.jsonl_fallback_used, false);
    assert.equal(sessionData.transfer.served_from, 'conversation_text_items_v2');
    assert.equal(sessionData.transfer.full_context_supported, false);
    assert.ok(sessionData.encoded_bytes <= 512 * 1024);
    assert.ok(sessionData.messages.some((message) => /stale cached session rows/i.test(message.content)));

    const search = await callMcp({
      jsonrpc: '2.0',
      id: 25,
      method: 'tools/call',
      params: { name: 'memda_search_sessions', arguments: { query: 'parser regression', limit: 5 } },
    });
    const searchData = jsonItem(assert, search.body.result);
    assert.equal(searchData.results[0].source_layer, 'ctm-db');
    assert.equal(searchData.results[0].session_id, 'ctm-r');
    assert.ok(search.body.result.structuredContent);
    assert.ok(search.body.result.content.some(item => item.type === 'resource_link' && item.uri === 'memda-session://ctm/ctm-r/compact'));

    const pack = await callMcp({
      jsonrpc: '2.0',
      id: 26,
      method: 'tools/call',
      params: { name: 'memda_context_pack', arguments: { task: 'continue parser regression work', limit: 3 } },
    });
    const packData = jsonItem(assert, pack.body.result);
    assert.equal(packData.source, 'ctm-db');
    assert.match(packData.text, /Parser bug repair/);

    const lookup = await callMcp({
      jsonrpc: '2.0',
      id: 27,
      method: 'tools/call',
      params: { name: 'memda_lookup_context', arguments: { query: 'What did we decide last time about the parser regression?', limit: 3 } },
    });
    const lookupData = lookup.body.result.structuredContent;
    assert.equal(lookupData.route.route, 'memda_session_context');
    assert.ok(lookupData.session_results.some((item) => item.session_id === 'ctm-r'));
    assert.match(lookupData.context_pack.text, /Parser bug repair/);
  });

  it('bounds the real memda_context_pack tool result to the disclosed envelope', async () => {
    const result = await callTool(callMcp, assert, CONTEXT_PACK_TOOL,
      { task: 'continue parser regression work', limit: 3 }, 30);
    const { pack } = measureToolResult(assert, result, undefined);
    assert.equal(pack.ok, true);
    assert.equal(pack.source, 'ctm-db');
    assert.equal(pack.transfer.token_budget, 12000, 'the default budget is the existing 12000');
    assert.match(pack.text, /Parser bug repair/);
    assertClosedCoverage(assert, pack);
    assert.ok(!JSON.stringify(result).includes(process.env.CTM_DB_PATH),
      'the CTM database path is a backend detail, never part of the model result');
  });

  it('bounds a minimum-budget huge escaped task at the real tools/call boundary', async () => {
    // Quotes, backslashes, tabs, newlines, emoji and CJK: every one of them is JSON-escaped, so the
    // measured bytes — not the character count — are what the bound has to survive.
    const task = `WP8-TASK-MARKER ${'"\\\t\n'.repeat(15000)}${'🙂汉字，。！？'.repeat(4000)}`;
    const result = await callTool(callMcp, assert, CONTEXT_PACK_TOOL,
      { task, token_budget: 1, limit: 2 }, 31);
    const { pack, bytes, limit } = measureToolResult(assert, result, 1);
    assert.equal(limit, STRUCTURAL_FLOOR_BYTES, 'a 1-token budget is the disclosed 4096-byte floor');
    assert.ok(bytes <= STRUCTURAL_FLOOR_BYTES);
    // MANDATORY machine coverage + human notice, whichever shape the REAL reader produced here: a refusal
    // (which is what a 1-token byte budget produces — the read cannot fit its own response budget, so the
    // pack is `ok:false` with a `reason`) or a bounded success that had to drop the task.
    assert.ok(pack.coverage, 'machine-readable coverage survives the floor');
    const codes = pack.coverage.gaps.map((gap) => gap.code);
    if (pack.ok === false) {
      assert.deepEqual(codes, ['source_unavailable'], 'a refusal names the unreadable source');
      assert.equal(typeof pack.reason, 'string');
      assert.equal(pack.text, '', 'a refusal renders nothing');
    } else {
      assert.equal(pack.transfer.truncated, true, 'an oversize task cannot be served whole');
      assert.ok(codes.includes('truncated_bytes'), 'the drop is disclosed');
    }
    assert.equal(pack.transfer.omission_reason, pack.transfer.truncated ? 'model_byte_budget' : null);
    assert.ok(result.content.some((item) => item.type === 'text'
      && new RegExp(`^Context incomplete: ${codes[0]}\\b`).test(item.text)),
    'the human content notice is emitted');
    assert.ok(!JSON.stringify(result).includes('WP8-TASK-MARKER'),
      'oversize task prose is dropped or kept whole, never clipped into a side channel');
    assertClosedCoverage(assert, pack);
  });

  it('discloses coverage truncation from fixed gap codes and bounded anchors', async () => {
    const result = await callTool(callMcp, assert, CONTEXT_PACK_TOOL,
      { task: 'parser regression', token_budget: 1, limit: 1 }, 32);
    const { pack } = measureToolResult(assert, result, 1);
    if (!pack.coverage) {
      // The only honest way to carry no coverage: nothing was dropped and the reader reported nothing.
      assert.equal(pack.transfer.truncated, false, 'a truncated result always carries coverage');
    } else {
      assert.ok(pack.coverage.gaps.length <= MAX_REBUILT_GAPS, 'the rebuilt code set stays bounded');
      assert.equal(pack.coverage.anchor.kind, CONTEXT_PACK_TOOL);
      assert.equal(typeof pack.coverage.anchor.id, 'string');
      assert.ok(pack.coverage.anchor.id.length <= 200, 'the anchor is bounded, never raw task prose');
      assert.ok(result.content.some((item) => item.type === 'text' && /^Context incomplete: /.test(item.text)),
        'the notice text is emitted in content');
      assert.equal(pack.coverage_notice, undefined,
        'the structured notice mirror is intentionally not re-emitted (machine coverage + content notice only)');
    }
  });

  it('leaves every other tool envelope byte-compatible', async () => {
    const result = await callTool(callMcp, assert, 'memda_lookup_context',
      { query: 'What did we decide about the parser regression?', limit: 3 }, 33);
    const data = result.structuredContent;
    assert.ok(data.route && data.session_results && data.context_pack,
      'a non-context-pack tool keeps its own full result shape');
    assert.ok(!('transfer' in data) || data.transfer.byte_budget_scope !== 'mcp_tool_result',
      'the boundary never re-projects another tool');
    assert.deepEqual(jsonItem(assert, result), data, 'the JSON item is still the tool\'s own result');
  });

  it('recomputes a continuation from the retained rows, never from a dropped selection', () => {
    // A budget where the geometric drop stops PART WAY: some preselected ids survive, the rest do not.
    const ids = Array.from({ length: MAX_MODEL_ROWS }, (_unused, index) => `ctm-${String(index).padStart(3, '0')}`);
    const idPack = runBoundary(CONTEXT_PACK_TOOL, { task: 'x', token_budget: 1024 },
      closedPack({ task: 'x', selected_session_ids: ids }));
    const idJson = jsonItem(assert, idPack);
    const retained = idJson.selected_session_ids;
    const dropped = ids.filter((id) => !retained.includes(id));
    assert.ok(retained.length > 0 && dropped.length > 0,
      `the budget must drop some preselected ids and keep some (retained ${retained.length}, dropped ${dropped.length})`);
    const continuations = (idJson.coverage ? idJson.coverage.gaps : []).map((gap) => gap.next).filter(Boolean);
    assert.ok(continuations.length > 0, 'a useful continuation is offered for the retained ids');
    for (const next of continuations) {
      assert.deepEqual(Object.keys(next.args).sort(), ['mode', 'session_ids', 'token_budget']);
      for (const id of next.args.session_ids) {
        assert.ok(retained.includes(id), `continuation cited the dropped id ${id}`);
        assert.ok(!dropped.includes(id));
      }
    }
    // A dropped id must not survive anywhere else in the document either (no side channel).
    for (const id of dropped) {
      assert.ok(!JSON.stringify(idPack).includes(JSON.stringify(id)), `dropped id ${id} appears in the result`);
    }

    // The same rule for rows: only a RETAINED session can be named by a resource link.
    const rows = Array.from({ length: MAX_MODEL_ROWS }, (_unused, index) => ({ session_id: `sess-${index}`, title: 't' }));
    const rowPack = runBoundary(CONTEXT_PACK_TOOL, { task: 'x', token_budget: 1024 },
      closedPack({ task: 'x', sessions: rows }));
    const rowJson = jsonItem(assert, rowPack);
    const retainedRows = rowJson.sessions.map((session) => session.session_id);
    const droppedRows = rows.map((row) => row.session_id).filter((id) => !retainedRows.includes(id));
    assert.ok(retainedRows.length > 0 && droppedRows.length > 0);
    const links = rowPack.content.filter((item) => item.type === 'resource_link');
    assert.ok(links.length > 0, 'a retained row really is linked');
    for (const link of links) {
      assert.ok(link.uri.startsWith('memda-session://ctm/'));
      const id = decodeURIComponent(link.uri.slice('memda-session://ctm/'.length, -'/compact'.length));
      assert.ok(retainedRows.includes(id), `a resource link cited the dropped row ${id}`);
      assert.ok(!droppedRows.includes(id));
    }
  });

  it('discloses preselection loss: over-cap rows, ids and reader gap codes', () => {
    // >200 rows with a byte-rich budget: the rows FIT, but the caller-supplied tail is not represented,
    // so the result must disclose incompleteness instead of claiming completeness.
    const rows = Array.from({ length: MAX_MODEL_ROWS + 25 }, (_unused, index) => ({
      session_id: `s${index}`,
      title: 't',
    }));
    const many = runBoundary(CONTEXT_PACK_TOOL, { task: 't', token_budget: 200000 }, closedPack({ sessions: rows }));
    const manyJson = jsonItem(assert, many);
    assert.equal(manyJson.sessions.length, MAX_MODEL_ROWS, 'the retained row set is bounded');
    assert.equal(manyJson.transfer.truncated, true, 'a silent preselection cut is not allowed');
    assert.equal(manyJson.transfer.omission_reason, 'model_byte_budget');
    assert.ok(manyJson.coverage.gaps.some((gap) => gap.code === 'truncated_bytes'));

    // >200 selected ids.
    const ids = Array.from({ length: MAX_MODEL_ROWS + 40 }, (_unused, index) => `id-${index}`);
    const idPack = runBoundary(CONTEXT_PACK_TOOL, { task: 't', token_budget: 200000 },
      closedPack({ selected_session_ids: ids }));
    assert.equal(jsonItem(assert, idPack).transfer.truncated, true);

    // More reader gap codes than the rebuilt coverage can carry: the lowest-priority ones are dropped,
    // which is itself a loss and is disclosed alongside the codes that survive.
    const overCodes = runBoundary(CONTEXT_PACK_TOOL, { task: 't', token_budget: 200000 },
      closedPack({ coverage: gapCodes(MAX_REBUILT_GAPS + 3) }));
    const overJson = jsonItem(assert, overCodes);
    assert.ok(overJson.coverage.gaps.length <= MAX_REBUILT_GAPS);
    assert.equal(overJson.coverage.gaps[0].code, 'truncated_bytes', 'the disclosure leads the code list');
    assert.equal(overJson.transfer.truncated, true, 'a dropped reader code is disclosed');

    // An unknown code is reader-reported incompleteness this boundary cannot represent: also disclosed.
    const unknown = runBoundary(CONTEXT_PACK_TOOL, { task: 't', token_budget: 200000 },
      closedPack({ coverage: { gaps: [{ code: 'not_a_gap_code', detail: 'x' }], shape: 'page' } }));
    assert.equal(jsonItem(assert, unknown).transfer.truncated, true);
  });

  it('preserves the reader truncation signal in both places it reports it', () => {
    const transferOnly = runBoundary(CONTEXT_PACK_TOOL, { task: 't', token_budget: 12000 },
      closedPack({ transfer: { truncated: true } }));
    const transferJson = jsonItem(assert, transferOnly);
    assert.equal(transferJson.transfer.truncated, true);
    assert.equal(transferJson.transfer.omission_reason, 'model_byte_budget');
    assert.ok(transferJson.coverage.gaps.some((gap) => gap.code === 'truncated_bytes'));

    const topLevel = runBoundary(CONTEXT_PACK_TOOL, { task: 't', token_budget: 12000 },
      closedPack({ truncated: true }));
    assert.equal(jsonItem(assert, topLevel).transfer.truncated, true);

    // A complete read still claims nothing.
    const complete = runBoundary(CONTEXT_PACK_TOOL, { task: 't', token_budget: 12000 }, closedPack());
    const completeJson = jsonItem(assert, complete);
    assert.equal(completeJson.transfer.truncated, false);
    assert.equal(completeJson.transfer.omission_reason, null);
    assert.equal(completeJson.coverage, undefined);
  });

  it('keeps the measured adversarial min-budget inputs, a failure and a pathological pack inside the floor', () => {
    // REGRESSION (measured by the lead on the removed last-resort path): these three min-budget inputs
    // came back with `coverage === undefined` and NO notice — a small, honest-looking result that had
    // silently erased its own disclosure. Machine coverage and its human notice are MANDATORY.
    const allGaps = { gaps: GAP_CODES.map((code) => ({ code })) };
    assert.ok(GAP_CODES.length > MAX_REBUILT_GAPS, 'the all-codes fixture really does exceed the rebuilt bound');

    const gapsOnly = runRawBoundary({ token_budget: 1 }, { ok: true, source: 'ctm-db', coverage: allGaps });
    const gapsJson = jsonItem(assert, gapsOnly);
    assert.ok(bytesOf(gapsOnly) <= STRUCTURAL_FLOOR_BYTES, `all-codes pack was ${bytesOf(gapsOnly)} bytes`);
    assert.equal(gapsJson.coverage.gaps[0].code, 'truncated_bytes', 'the model omission is disclosed FIRST');
    assert.equal(gapsJson.transfer.truncated, true);
    assert.equal(gapsJson.transfer.omission_reason, 'model_byte_budget');
    assert.ok(gapsOnly.content.some((item) => item.type === 'text' && /^Context incomplete: truncated_bytes/.test(item.text)),
      'the human content notice is emitted for the all-codes fixture');

    const failedCjk = runRawBoundary({ token_budget: 1 }, { ok: false, source: '😀'.repeat(32), reason: '😀'.repeat(60) });
    const failedCjkJson = jsonItem(assert, failedCjk);
    assert.ok(bytesOf(failedCjk) <= STRUCTURAL_FLOOR_BYTES, `failed CJK pack was ${bytesOf(failedCjk)} bytes`);
    assert.deepEqual(failedCjkJson.coverage.gaps.map((gap) => gap.code), ['source_unavailable']);
    assert.ok(failedCjk.content.some((item) => item.type === 'text' && /^Context incomplete: source_unavailable/.test(item.text)),
      'an unreadable source keeps its notice');

    const okCjk = runRawBoundary({ token_budget: 1 },
      { ok: true, source: '😀'.repeat(32), transfer: { truncated: true, served_from: '😀'.repeat(32) } });
    const okCjkJson = jsonItem(assert, okCjk);
    assert.ok(bytesOf(okCjk) <= STRUCTURAL_FLOOR_BYTES, `ok CJK pack was ${bytesOf(okCjk)} bytes`);
    assert.ok(okCjkJson.coverage.gaps.some((gap) => gap.code === 'truncated_bytes'),
      'the reader\'s own truncation is disclosed as truncated_bytes');
    assert.equal(okCjkJson.transfer.truncated, true);
    assert.ok(okCjk.content.some((item) => item.type === 'text' && /^Context incomplete: truncated_bytes/.test(item.text)),
      'the human content notice is emitted for the CJK reader-truncation fixture');

    // Max-length failure reason and source, hundreds of rows, non-ascii punctuation: the refusal has to
    // stay inside the 4096-byte floor too, and it must not echo the exception text.
    const failed = runBoundary(CONTEXT_PACK_TOOL, { task: 'x', token_budget: 1 }, {
      ok: false,
      reason: 'R'.repeat(5000),
      source: 'S'.repeat(5000),
      error: 'eeee'.repeat(20000),
      sessions: Array.from({ length: 300 }, (_unused, index) => ({ session_id: `s${index}` })),
      coverage: gapCodes(9),
    });
    const failedJson = jsonItem(assert, failed);
    assert.equal(failedJson.ok, false);
    assert.equal(failedJson.reason, 'ctm_context_unavailable', 'an over-long reason falls back, never truncates');
    assert.ok(bytesOf(failed) <= STRUCTURAL_FLOOR_BYTES, `failure was ${bytesOf(failed)} bytes`);
    assert.equal(failedJson.transfer.serialized_bytes, bytesOf(failed));
    assert.ok(!JSON.stringify(failed).includes('eeee'), 'exception text never reaches the model');
    assert.deepEqual(failedJson.coverage.gaps.map((gap) => gap.code), ['source_unavailable']);

    // A byte-rich, escaping-heavy, over-cap pack composed by the REAL builder.
    const escaped = '"\\\n\t🙂汉字，。！？';
    const pathological = runBoundary(CONTEXT_PACK_TOOL, { task: escaped, token_budget: 1 }, {
      ...closedPack({
        source: 'S'.repeat(4000),
        task: escaped.repeat(4000),
        query: escaped.repeat(4000),
        selected_session_ids: Array.from({ length: 400 }, (_unused, index) => `${'i'.repeat(300)}${index}`),
        sessions: Array.from({ length: 300 }, (_unused, index) => ({
          session_id: `s${index}`,
          cwd: '/'.repeat(4000),
          title: `${escaped}${index}`,
          agent_session_ids: Array.from({ length: 300 }, (_unused2, alias) => `a${index}-${alias}`),
        })),
        summaries: Array.from({ length: 300 }, (_unused, index) => ({
          summary_type: 'coding_journal',
          session_id: `s${index}`,
          content: escaped.repeat(200),
        })),
        messages: Array.from({ length: 300 }, (_unused, index) => ({
          session_id: `s${index}`,
          role: 'user',
          content: escaped.repeat(200),
        })),
      }),
      coverage: gapCodes(40),
    });
    const pathologicalJson = jsonItem(assert, pathological);
    assert.ok(bytesOf(pathological) <= STRUCTURAL_FLOOR_BYTES, `pathological pack was ${bytesOf(pathological)} bytes`);
    assert.equal(pathologicalJson.transfer.serialized_bytes, bytesOf(pathological));
    assert.ok(pathologicalJson.coverage, 'an over-cap pathological pack still carries machine coverage');
    assert.ok(pathologicalJson.coverage.gaps.some((gap) => gap.code === 'truncated_bytes'));
    assert.ok(pathological.content.some((item) => item.type === 'text' && /^Context incomplete: /.test(item.text)),
      'the human content notice survives the pathological pack');
    assertClosedCoverage(assert, pathologicalJson);
  });

  it('rejects unpaired-surrogate labels to the fixed fallback instead of escaping them past the floor', () => {
    // REGRESSION (measured on the pure production projector): 64 lone leading surrogates in
    // source/served_from measured 4,549 bytes and a 120-unit lone-surrogate failure reason measured
    // 4,801 — both OVER the 4,096 floor, because JSON.stringify escapes an unpaired surrogate as SIX
    // ASCII bytes per unit in every copy of the document. An ill-formed label now takes the existing
    // fixed fallback path: never a normalization into a look-alike identifier, never a raised floor.
    const leading = '\ud800'.repeat(64);
    const trailing = '\udc00'.repeat(64);
    const loneReason = '\udc00'.repeat(120);
    const allGaps = { gaps: GAP_CODES.map((code) => ({ code })) };

    const okLone = runRawBoundary({ token_budget: 1 },
      { ok: true, source: leading, served_from: trailing, coverage: allGaps });
    const okLoneJson = jsonItem(assert, okLone);
    assert.ok(bytesOf(okLone) <= STRUCTURAL_FLOOR_BYTES,
      `lone leading/trailing surrogate labels measured ${bytesOf(okLone)} bytes`);
    assert.equal(okLoneJson.source, 'ctm-db', 'an ill-formed label falls back, never a look-alike');
    assert.equal(okLoneJson.transfer.served_from, null, 'an ill-formed served_from is dropped, not escaped');
    assert.equal(okLoneJson.coverage.gaps[0].code, 'truncated_bytes');
    assert.equal(okLoneJson.transfer.serialized_bytes, bytesOf(okLone));
    assert.ok(okLone.content.some((item) => item.type === 'text' && /^Context incomplete: truncated_bytes/.test(item.text)),
      'the human content notice survives');
    assert.ok(!JSON.stringify(okLone).includes('\\ud800'), 'no escaped lone surrogate reaches the model');

    // A failed pack with a max-length lone-surrogate reason: the refusal keeps coverage and notice.
    const failedLone = runRawBoundary({ token_budget: 1 }, { ok: false, source: leading, reason: loneReason });
    const failedLoneJson = jsonItem(assert, failedLone);
    assert.ok(bytesOf(failedLone) <= STRUCTURAL_FLOOR_BYTES,
      `lone-surrogate failure reason measured ${bytesOf(failedLone)} bytes`);
    assert.equal(failedLoneJson.reason, 'ctm_context_unavailable', 'an ill-formed reason falls back, never escapes');
    assert.deepEqual(failedLoneJson.coverage.gaps.map((gap) => gap.code), ['source_unavailable']);
    assert.ok(failedLone.content.some((item) => item.type === 'text' && /^Context incomplete: source_unavailable/.test(item.text)));

    // An ill-formed ID is not a representable citation: it is dropped AND the loss is disclosed.
    const badId = runRawBoundary({ token_budget: 1 }, closedPack({ selected_session_ids: [leading, 'ctm-ok'] }));
    const badIdJson = jsonItem(assert, badId);
    assert.deepEqual(badIdJson.selected_session_ids, ['ctm-ok']);
    assert.equal(badIdJson.transfer.truncated, true, 'a dropped citation is disclosed');

    // Valid scalar Unicode is NOT rejected: paired emoji (32 pairs = 64 units), max-length CJK, and
    // quotes/backslashes all stay, inside the floor.
    const punctuation = '"\\"\''.repeat(16);
    for (const label of ['😀'.repeat(32), '漢'.repeat(64), punctuation]) {
      const ok = runRawBoundary({ token_budget: 1 },
        { ok: true, source: label, served_from: label, transfer: { truncated: true } });
      const okJson = jsonItem(assert, ok);
      assert.ok(bytesOf(ok) <= STRUCTURAL_FLOOR_BYTES, `a valid label measured ${bytesOf(ok)} bytes`);
      assert.equal(okJson.source, label, 'valid astral/CJK/punctuation labels are never rejected');
      assert.ok(okJson.coverage.gaps.some((gap) => gap.code === 'truncated_bytes'));
    }
  });

  it('composes lazily: the governed pack is never raw-serialized and no raw link is built', () => {
    // The previous wiring built `toolResultContent(result, buildToolResourceLinks(...))` for
    // the complete raw pack and the boundary then discarded it — a measured waste, and a raw link set
    // derived from rows the projection may omit. A work counter (not elapsed time) proves the governed
    // branch never touches either.
    let serializations = 0;
    let linkCalls = 0;
    const raw = {
      ...closedPack({
        selected_session_ids: ['s1'],
        sessions: [{ session_id: 's1', title: 'T' }],
        transfer: { token_budget: 100 },
      }),
      db_path: '/tmp/wp8-never-serialized.sqlite',
      session_aliases: { root: ['alias'] },
      metadata: { toJSON() { serializations += 1; return { marker: 'RAW-SERIALIZED' }; } },
    };
    const composed = composeModelToolResult(CONTEXT_PACK_TOOL, { token_budget: 100 }, raw,
      () => { linkCalls += 1; return []; });
    assert.equal(serializations, 0, 'the raw pack is never serialized for the governed tool');
    assert.equal(linkCalls, 0, 'no raw resource link is built for the governed tool');
    const pack = jsonItem(assert, composed);
    assert.deepEqual(pack, composed.structuredContent);
    assert.ok(bytesOf(composed) <= byteLimitFor(100));
    assert.ok(!JSON.stringify(composed).includes('RAW-SERIALIZED'));
    assert.ok(!JSON.stringify(composed).includes('wp8-never-serialized'));

    // Every other tool keeps the original composition: exactly one raw serialization, callback once.
    let otherSerializations = 0;
    let otherLinks = 0;
    const otherRaw = { ok: true, results: [], metadata: { toJSON() { otherSerializations += 1; return { m: 1 }; } } };
    const other = composeModelToolResult('memda_search_sessions', {}, otherRaw, () => {
      otherLinks += 1;
      return [{ type: 'resource_link', uri: 'memda-session://ctm/x/compact' }];
    });
    assert.equal(otherSerializations, 1, 'another tool still serializes its own result exactly once');
    assert.equal(otherLinks, 1);
    assert.equal(other.structuredContent, otherRaw, 'another tool keeps its own structured object');
  });

  it('keeps the original composer envelope for every non-governed tool and malformed result', () => {
    // An early `result === null || typeof result !== 'object'` return replaced the
    // long-standing `{content, structuredContent}` envelope with the bare value, so a tool answering
    // null/string/number/boolean/array lost both its JSON content item and its structured value. Every
    // tool other than the governed pack keeps the ORIGINAL envelope, whatever the result type is.
    for (const value of [null, 'plain-text', 7, true, false, ['a', 'b'], { ok: true, results: [] }]) {
      let calls = 0;
      const composed = composeModelToolResult('memda_search_sessions', {}, value, (name, arg) => {
        calls += 1;
        assert.equal(name, 'memda_search_sessions');
        assert.equal(arg, value);
        return [];
      });
      assert.equal(calls, 1, 'the link callback runs exactly once');
      assert.deepEqual(composed, {
        content: [{ type: 'text', text: JSON.stringify(value) }],
        structuredContent: value,
      }, `envelope for ${JSON.stringify(value)}`);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        assert.equal(composed.structuredContent, value, 'the structured value is the very same value');
        assert.deepEqual(jsonItem(assert, composed), value);
      }
    }

    // A malformed memda_context_pack value never passes through raw: it is the projector's own safe
    // closed refusal, inside the disclosed floor.
    for (const bad of ['RAW'.repeat(100000), null, 0, false, [], undefined]) {
      const refused = composeModelToolResult(CONTEXT_PACK_TOOL, { token_budget: 1 }, bad, () => []);
      assert.equal(refused.structuredContent.ok, false, `a ${String(bad).slice(0, 8)} pack is a closed refusal`);
      assert.deepEqual(refused.structuredContent.coverage.gaps.map((gap) => gap.code), ['source_unavailable']);
      assert.ok(bytesOf(refused) <= STRUCTURAL_FLOOR_BYTES, `malformed pack measured ${bytesOf(refused)} bytes`);
    }
    assert.ok(!JSON.stringify(composeModelToolResult(CONTEXT_PACK_TOOL, { token_budget: 1 }, 'RAW'.repeat(100000), () => []))
      .includes('RAWRAWRAW'), 'a malformed pack body never reaches the model');
  });

  it('keeps a row body whole or omits the whole row, never a title-only shell', () => {
    // The well-formedness guard is the FIXED LABEL/ID guard only. A row body — here an
    // unpaired surrogate, which JSON escapes as six ASCII bytes per unit — is kept WHOLE when it fits,
    // and the ENTIRE row is dropped by the existing byte fit when it does not. Dropping just the body
    // would leave a title-only shell with no evidence that the content was lost.
    const body = `row-body-marker ${'\ud800'} tail`;
    const fits = runBoundary(CONTEXT_PACK_TOOL, { task: 't', token_budget: 12000 }, closedPack({
      messages: [{ session_id: 's1', role: 'user', content: body }],
    }));
    const fitsJson = jsonItem(assert, fits);
    assert.equal(fitsJson.messages.length, 1, 'a row that fits is not dropped');
    assert.equal(fitsJson.messages[0].content, body, 'the row body is preserved literally');
    assert.ok(fitsJson.text.includes('row-body-marker'), 'the rendered body carries it too');

    const huge = runBoundary(CONTEXT_PACK_TOOL, { task: 't', token_budget: 1 }, closedPack({
      messages: [{ session_id: 's1', role: 'user', title: 'ROW-TITLE-MARKER', content: 'B'.repeat(400000) }],
    }));
    const hugeJson = jsonItem(assert, huge);
    assert.equal(hugeJson.messages.length, 0, 'an over-budget body takes the WHOLE row');
    assert.ok(!JSON.stringify(huge).includes('ROW-TITLE-MARKER'),
      'no title-only shell survives the row omission');
    assert.equal(hugeJson.transfer.truncated, true, 'the row omission is disclosed');
    assert.ok(bytesOf(huge) <= STRUCTURAL_FLOOR_BYTES, `over-budget rows measured ${bytesOf(huge)} bytes`);
  });

  it('projects the known embedded packs and never serializes a preflight hint raw lookup', () => {
    // The lookup's embedded pack is projected with the pack-only mechanism, its OWN transfer
    // budget, and the pack byte_budget_scope — never a false whole-lookup guarantee.
    const lookup = lookupFixture();
    const composedLookup = composeModelToolResult(LOOKUP_TOOL, { query: 'x' }, lookup, () => []);
    const embedded = composedLookup.structuredContent.context_pack;
    const lookupJson = JSON.stringify(composedLookup);
    assert.equal(embedded.transfer.byte_budget_scope, 'model_context_pack');
    assert.equal(embedded.transfer.token_budget, 6000, 'the pack carries its own real transfer budget');
    assert.equal(embedded.transfer.byte_budget, byteLimitFor(6000));
    for (const key of FORBIDDEN_PACK_KEYS) {
      assert.ok(!(key in embedded), `the embedded pack leaked ${key}`);
    }
    assert.ok(Object.keys(embedded).every((key) => PACK_ENVELOPE_KEYS.includes(key)),
      `closed embedded-pack vocabulary (saw ${Object.keys(embedded).join(',')})`);
    assert.ok(!lookupJson.includes('wp8-never-serialized'), 'the CTM database path never reaches the model');
    assert.ok(!lookupJson.includes('search payload'));
    assert.equal(composedLookup.structuredContent.route.route, 'memda_session_context', 'the outer route is kept');
    assert.equal(composedLookup.structuredContent.session_results.length, lookup.session_results.length,
      'the outer result arrays are kept');
    assert.equal(lookup.context_pack.db_path, '/tmp/wp8-never-serialized.sqlite',
      'the INTERNAL result is unchanged by the projection');
    assert.deepEqual(composedLookup.structuredContent.coverage, lookup.coverage, 'the derived coverage is retained');

    // A preflight hint omits the raw lookup instead of serializing its evidence.
    const hint = hintFixture();
    const composedHint = composeModelToolResult(HINT_TOOL, { query: 'x' }, hint, () => []);
    const summary = composedHint.structuredContent.lookup;
    const hintJson = JSON.stringify(composedHint);
    assert.equal(summary.omitted, true);
    assert.equal(summary.reason, PREFLIGHT_OMISSION_REASON);
    assert.equal(summary.session_results.length, MAX_POINTER_ROWS, 'at most five bounded pointer rows');
    for (const row of summary.session_results) {
      assert.ok(Object.keys(row).every((key) => ['session_id', 'ctm_session_id', 'agent_session_id', 'title'].includes(key)));
    }
    assert.equal(summary.context_pack, undefined, 'a preflight summary carries no embedded pack');
    assert.equal(summary.ok, null, 'the real lookup carries no ok flag: null, never an invented true');
    assert.ok(!hintJson.includes('M'.repeat(2000)), 'raw memory evidence is never serialized');
    assert.ok(!hintJson.includes('S'.repeat(2000)), 'raw search evidence is never serialized');
    assert.ok(!hintJson.includes('parser regression decision'), 'the raw lookup query is not re-emitted');
    assert.equal(composedHint.structuredContent.prompt_context.length, 1785, 'prompt_context is preserved');
    assert.ok(composedHint.structuredContent.route && composedHint.structuredContent.sources && composedHint.structuredContent.compact_profile);

    // The genuine upstream failures survive (fixed detail, no raw error text), `truncated_bytes` is
    // appended for the projection itself, and the duplicate code is deduplicated.
    const hintCodes = composedHint.structuredContent.coverage.gaps.map((gap) => gap.code);
    assert.deepEqual(hintCodes, ['source_unavailable', 'permission_denied', 'truncated_bytes']);
    for (const gap of composedHint.structuredContent.coverage.gaps) {
      assert.ok(FIXED_GAP_DETAILS.includes(gap.detail), `gap detail ${JSON.stringify(gap.detail)} is not fixed`);
      assert.equal(gap.next, null, 'a rebuilt preflight gap never carries raw next args');
    }
    assert.equal(composedHint.structuredContent.coverage.anchor.id, 'ctm-db',
      'the rebuilt anchor is bounded, never the raw query');
    assert.ok(!hintJson.includes(DERIVED_HINT_ANCHOR), 'the derived raw-query anchor is gone');

    // The DERIVED `coverage_notice` mirror is never kept: it quoted the raw source error, and it must
    // agree with the machine gaps the model actually receives.
    assert.ok(!hintJson.includes('ECONNREFUSED') && !hintJson.includes('should-never-reach-the-model'),
      'the stale derived notice text is discarded');
    const mirror = composedHint.structuredContent.coverage_notice;
    assert.equal(typeof mirror, 'string');
    for (const code of hintCodes) assert.ok(mirror.includes(code), `the rebuilt mirror names ${code}`);
    assert.equal(mirror, [
      'Context incomplete: source_unavailable — source unreadable (no tool can fetch this)',
      'Context incomplete: permission_denied — permission denied (no tool can fetch this)',
      'Context incomplete: truncated_bytes — trimmed to the byte envelope (no tool can fetch this)',
    ].join('\n'),
      'the mirror is the canonical notice text of the NEW coverage');
    assert.ok(composedHint.content.some((item) => item.type === 'text' && /^Context incomplete: truncated_bytes/.test(item.text)),
      'the omission is visible in content');
    assert.equal(hint.lookup.memory_results.length, 40, 'the INTERNAL hint result is unchanged');

    // Bounded per-leg diagnostics: the real `ctm_context_pack` leg is reported, an absent flag/count is
    // not invented, and a bounded reason code survives.
    assert.deepEqual(summary.sources.ctm_context_pack, { searched: true, ok: true, count: 1, reason: null });
    assert.deepEqual(summary.sources.memories, { searched: true, ok: true, count: null, reason: null });
    assert.deepEqual(summary.sources.knowledge, { searched: false, ok: null, count: 0, reason: null });
    assert.deepEqual(summary.sources.entities, { searched: true, ok: false, count: 0, reason: 'entity_search_failed' });

    // A hint whose derived coverage carries no gaps still discloses the projection itself.
    const noUpstream = composeModelToolResult(HINT_TOOL, { query: 'x' },
      hintFixture({ coverage: null }), () => []);
    assert.deepEqual(noUpstream.structuredContent.coverage.gaps.map((gap) => gap.code), ['truncated_bytes']);

    // A genuine lookup failure keeps its degradation AND its source_unavailable evidence.
    const degradedLookup = lookupFixture({ extra: { ok: false, degraded: true, code: 'memda_context_degraded' } });
    const composedDegraded = composeModelToolResult(HINT_TOOL, { query: 'x' },
      hintFixture({ lookup: degradedLookup }), () => []);
    assert.equal(composedDegraded.structuredContent.lookup.degraded, true);
    assert.equal(composedDegraded.structuredContent.lookup.ok, false);
    assert.deepEqual(composedDegraded.structuredContent.coverage.gaps.map((gap) => gap.code),
      ['source_unavailable', 'permission_denied', 'truncated_bytes']);

    // An unrequested lookup stays null — nothing was omitted, so nothing is claimed.
    const nullLookup = composeModelToolResult(HINT_TOOL, { query: 'x' }, hintFixture({ lookup: null }), () => []);
    assert.equal(nullLookup.structuredContent.lookup, null);

    // A PRESENT but malformed embedded pack never bypasses the boundary: it takes the same closed
    // projector, which answers with the safe refusal document.
    const hugePack = 'PACK'.repeat(200000);
    const malformedEmbedded = composeModelToolResult(LOOKUP_TOOL, { query: 'x' }, {
      route: { route: 'memda_session_context' }, context_pack: hugePack, sources: {},
    }, () => []);
    const refusedPack = malformedEmbedded.structuredContent.context_pack;
    assert.equal(refusedPack.ok, false, 'a malformed embedded pack is a closed refusal');
    assert.deepEqual(refusedPack.coverage.gaps.map((gap) => gap.code), ['source_unavailable']);
    assert.equal(refusedPack.transfer.byte_budget_scope, 'model_context_pack');
    assert.ok(bytesOf(malformedEmbedded) < 20000,
      `a malformed embedded pack measured ${bytesOf(malformedEmbedded)} bytes`);
    assert.ok(!JSON.stringify(malformedEmbedded).includes('PACKPACKPACK'));
    assert.equal(malformedEmbedded.structuredContent.coverage, undefined,
      'a lookup without its own coverage envelope gains none');

    // A malformed LOOKUP in a retained mode is still not passed through raw.
    const malformedLookup = composeModelToolResult(HINT_TOOL, { query: 'x', mode: 'full' },
      hintFixture({ lookup: 'LOOKUP'.repeat(50000) }), () => []);
    assert.equal(malformedLookup.structuredContent.lookup.omitted, true);
    assert.equal(malformedLookup.structuredContent.lookup.ok, null);
    assert.ok(!JSON.stringify(malformedLookup).includes('LOOKUPLOOKUP'));

    // evidence/full retain their arrays but project the embedded pack.
    for (const mode of ['evidence', 'full']) {
      const kept = composeModelToolResult(HINT_TOOL, { query: 'x', mode }, hintFixture(), () => []);
      assert.equal(kept.structuredContent.lookup.session_results.length, 8, `${mode} keeps its evidence rows`);
      assert.equal(kept.structuredContent.lookup.omitted, undefined);
      assert.equal(kept.structuredContent.lookup.context_pack.transfer.byte_budget_scope, 'model_context_pack');
      assert.ok(!JSON.stringify(kept).includes('wp8-never-serialized'));
    }

    // A PRESENT-but-malformed pack inside a retained-mode hint is projected too.
    const expected = hintFixture();
    expected.lookup.context_pack = 'EMBEDDED'.repeat(50000);
    const keptMalformed = composeModelToolResult(HINT_TOOL, { query: 'x', mode: 'evidence' }, expected, () => []);
    assert.equal(keptMalformed.structuredContent.lookup.context_pack.ok, false);
    assert.ok(!JSON.stringify(keptMalformed).includes('EMBEDDEDEMBEDDED'));
  });

  it('keeps a legacy memory_type-only historical summary marked by the real renderer', () => {
    // The shared renderer's historical marker reads `summary_type || memory_type`, but the
    // closed summary row vocabulary omitted the legacy field, so a memory_type-only row lost its marker.
    const legacy = runBoundary(CONTEXT_PACK_TOOL, { task: 't', token_budget: 12000 }, closedPack({
      summaries: [
        { memory_type: 'session_analysis', session_id: 's-legacy', content: 'legacy historical body' },
        { summary_type: 'coding_journal', session_id: 's-current', content: 'current body' },
      ],
    }));
    const legacyJson = jsonItem(assert, legacy);
    assert.equal(legacyJson.summaries[0].memory_type, 'session_analysis', 'the legacy field survives projection');
    assert.match(legacyJson.text, /### historical \| summary/,
      'the real renderer marks the memory_type-only row historical');
    assert.ok(!/### historical \| coding_journal/.test(legacyJson.text),
      'a current summary_type is not promoted to historical');
    assert.match(legacyJson.text, /legacy historical body/);
  });

  it('projects the real lookup and hint tool results at the tools/call boundary', async () => {
    const lookup = await callTool(callMcp, assert, LOOKUP_TOOL,
      { query: 'What did we decide last time about the parser regression?', limit: 3 }, 40);
    assert.equal(lookup.structuredContent.route.route, 'memda_session_context');
    assert.ok(lookup.structuredContent.session_results.length > 0, 'the outer evidence arrays are kept');
    const embedded = lookup.structuredContent.context_pack;
    assert.equal(embedded.transfer.byte_budget_scope, 'model_context_pack');
    for (const key of FORBIDDEN_PACK_KEYS) {
      assert.ok(!(key in embedded), `the real embedded pack leaked ${key}`);
    }
    assert.deepEqual(jsonItem(assert, lookup), lookup.structuredContent,
      'the JSON content item is the same closed document');

    // The REAL default preflight hint (the ~1.2 MB measured case) omits its raw lookup.
    const preflight = await callTool(callMcp, assert, HINT_TOOL,
      { query: 'What did we decide last time about the parser regression?', force_memory: true }, 41);
    const hint = preflight.structuredContent;
    assert.equal(hint.lookup.omitted, true);
    assert.equal(hint.lookup.reason, PREFLIGHT_OMISSION_REASON);
    assert.equal(hint.lookup.ok, null, 'the real lookup has no ok flag: null, never an invented true');
    assert.ok(hint.lookup.session_results.length <= MAX_POINTER_ROWS);
    assert.equal(hint.lookup.context_pack, undefined);
    assert.ok('ctm_context_pack' in hint.lookup.sources, 'the real ctm_context_pack leg is reported');
    assert.ok(hint.prompt_context.length > 0 && hint.route, 'route and prompt_context are preserved');
    assert.ok(preflight.content.some((item) => item.type === 'text' && /^Context incomplete: /.test(item.text)),
      'the preflight omission is visible as a notice');
    const realCodes = hint.coverage.gaps.map((gap) => gap.code);
    assert.ok(realCodes.includes('truncated_bytes'), 'the projection itself is disclosed');
    assert.ok(realCodes.every((code) => GAP_CODES.includes(code)), `closed gap codes (saw ${realCodes.join(',')})`);
    assert.equal(typeof hint.coverage_notice, 'string', 'the notice mirror is rebuilt, never the stale one');
    for (const code of realCodes.slice(0, 3)) {
      assert.ok(hint.coverage_notice.includes(code), `the rebuilt mirror names ${code}`);
    }
    const retainedIds = new Set(hint.lookup.session_results.map((row) => row.session_id).filter(Boolean));
    for (const link of preflight.content.filter((item) => item.type === 'resource_link')) {
      const id = decodeURIComponent(link.uri.slice('memda-session://ctm/'.length, -'/compact'.length));
      assert.ok(retainedIds.has(id), `a preflight resource link cited the omitted session ${id}`);
    }
    const hintJson = JSON.stringify(preflight);
    assert.ok(!hintJson.includes('session_aliases') && !hintJson.includes('search_results'),
      'the preflight hint never carries internal backend fields');

    for (const mode of ['evidence', 'full']) {
      const kept = await callTool(callMcp, assert, HINT_TOOL,
        { query: 'What did we decide last time about the parser regression?', mode, force_memory: true }, 42);
      assert.ok(Array.isArray(kept.structuredContent.lookup.session_results), `${mode} keeps its evidence arrays`);
      assert.equal(kept.structuredContent.lookup.omitted, undefined, `${mode} is not an omission summary`);
      if (kept.structuredContent.lookup.context_pack) {
        assert.equal(kept.structuredContent.lookup.context_pack.transfer.byte_budget_scope, 'model_context_pack');
      }
      assert.equal(kept.structuredContent.prompt_context.length > 0, true);
    }
  });
}

module.exports = {
  registerMcpContextPackBoundaryContracts,
  composeModelToolResult,
  bytesOf,
  runBoundary,
  runRawBoundary,
  closedPack,
  gapCodes,
  lookupFixture,
  hintFixture,
  measureToolResult,
};
