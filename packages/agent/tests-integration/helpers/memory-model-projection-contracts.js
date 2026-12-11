'use strict';

/*
 * The behavioural contracts of the FINAL model-facing bound on one MCP tool result
 * (`memory/model-context-pack.js#boundContextPackToolResult`).
 *
 * The helper owns the CASES; the host file owns the runner wiring —
 * `tests-integration/ctm-session-context.test.js` calls
 * `registerMemoryModelProjectionContracts({ test, assert })` — so this coverage needs no new
 * `.test.js` entry and no file-size-ceiling change.
 *
 * THE COMPOSITION IS THE PRODUCTION ONE. Every case builds the tool-result envelope exactly the way
 * `mcp-server.js`'s `tools/call` does — the reader's own result run through the REAL
 * `lib/linked-coverage-derive.js#attachDerivedCoverage` and then the REAL
 * `lib/linked-coverage.js#toolResultContent` — and only then applies the boundary under test. The
 * full MCP surface (`callMcp` -> tools/call) is exercised separately in `mcp-server.test.js`.
 *
 * SYNTHETIC, NOT CAPTURED. The 5.16 MB alias pack reproduces the production-module synthetic probe of
 * the defect (5,000 authenticated alias pairs at ~1 KB per pair, 20 characters of note text,
 * `token_budget: 100`) — no live session or production host was involved; its alias envelope is produced
 * by the REAL `brain/session-summary-aliases.js#createProvenSessionAliases`
 * over the same bundle shape CTM resolves. No real session, no database, no filesystem.
 */

const ctmSessionContext = require('../../memory/ctm-session-context');
const { attachDerivedCoverage } = require('../../lib/linked-coverage-derive');
const { toolResultContent } = require('../../lib/linked-coverage');
const {
  boundContextPackToolResult,
  projectModelContextPack,
  normalizeModelTokenBudget,
  byteLimitFor,
  MODEL_PACK_KEYS,
  SESSION_ROW_KEYS,
  SUMMARY_ROW_KEYS,
  MESSAGE_ROW_KEYS,
  TRANSFER_KEYS,
  OMISSION_REASON,
  BYTE_BUDGET_SCOPE,
  STRUCTURAL_FLOOR_BYTES,
  DEFAULT_TOKEN_BUDGET,
  CONTEXT_PACK_TOOL,
} = require('../../memory/model-context-pack');
const { createProvenSessionAliases } = require('../../brain/session-summary-aliases');

const ALIAS_ROOT = 'ctm-root-wp8';
const ALIAS_PROVIDER = 'provider-session-wp8';
// 5,000 alias pairs is the REAL producer's own pair cap (`SESSION_ALIAS_PAIR_LIMIT`): the measured
// production pack sat exactly at the bound, so the synthetic pack does too — one short root bundle
// (root + provider alias = 2 claims) plus 4,998 long single-claim bundles = exactly 5,000 pairs.
const ALIAS_PAIR_COUNT = 5000;
const ALIAS_EXTRA_BUNDLES = ALIAS_PAIR_COUNT - 2;
const LONG_ALIAS_LENGTH = 490; // <= the producer's 512-character exact-id bound
const NOTE_TEXT = 'twenty chars of note!';

function bytesOf(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function longRoot(index) {
  return `ctm-root-${String(index).padStart(6, '0')}-${'r'.repeat(LONG_ALIAS_LENGTH)}`;
}

/** The CTM bundle shape the REAL alias producer consumes. */
function aliasBundles(count) {
  const bundles = [{
    session_id: ALIAS_ROOT,
    ctm_session_id: ALIAS_ROOT,
    agent_session_ids: [ALIAS_PROVIDER],
    conversation_ids: [],
  }];
  for (let index = 0; index < count; index += 1) {
    const root = longRoot(index);
    bundles.push({ session_id: root, ctm_session_id: root, conversation_ids: [] });
  }
  return bundles;
}

/**
 * The measured-defect pack: thousands of authenticated alias pairs, raw search results, the CTM
 * database path, unbounded provider metadata and ONE 20-character note.
 */
function buildAliasHeavyPack({ tokenBudget = 100 } = {}) {
  const aliasEnvelope = createProvenSessionAliases(aliasBundles(ALIAS_EXTRA_BUNDLES));
  if (aliasEnvelope.reason || aliasEnvelope.pairs.length !== ALIAS_PAIR_COUNT) {
    throw new Error(`fixture alias envelope is not the intended ${ALIAS_PAIR_COUNT}-pair bound`);
  }
  const aliases = aliasEnvelope.pairs.map(([alias]) => alias);
  return {
    ok: true,
    source: 'ctm-db',
    db_path: '/tmp/wp8-ctm.db',
    active_source: 'ctm-db',
    task: 'wp8 alias-heavy synthetic task',
    query: 'wp8 alias-heavy synthetic query',
    mode: 'auto',
    search_results: Array.from({ length: 40 }, (_unused, index) => ({
      session_id: `ctm-root-${String(index).padStart(6, '0')}`,
      snippet: 's'.repeat(2000),
      raw_transport: { bytes: 'r'.repeat(4000) },
    })),
    selected_session_ids: aliases.slice(0, 200),
    selected_session_aliases: aliases,
    session_aliases: aliasEnvelope,
    sessions: [{
      session_id: ALIAS_ROOT,
      ctm_session_id: ALIAS_ROOT,
      agent_session_ids: [ALIAS_PROVIDER],
      conversation_ids: [],
      provider: 'codex',
      cwd: '/tmp/wp8',
      branch: 'main',
      title: 'wp8 alias-heavy session',
      created_at: '2026-11-01T00:00:00.000Z',
      updated_at: '2026-11-02T00:00:00.000Z',
      message_count: 2,
      user_msg_count: 1,
      assistant_msg_count: 1,
      replica_origin: '',
      provider_payload: { blob: 'p'.repeat(10000) },
    }],
    summaries: [{
      summary_type: 'coding_journal',
      session_id: ALIAS_ROOT,
      timestamp: '2026-11-02T00:00:00.000Z',
      title: 'wp8 note',
      content: NOTE_TEXT,
      source: 'ctm',
      agent: 'codex',
      cwd: '/tmp/wp8',
      branch: 'main',
      row_id: 7,
      memory_id: 'mem-wp8',
    }],
    messages: [{
      session_id: ALIAS_ROOT,
      ctm_session_id: ALIAS_ROOT,
      agent_session_id: ALIAS_PROVIDER,
      conversation_id: ALIAS_PROVIDER,
      message_index: 3,
      role: 'user',
      timestamp: '2026-11-02T00:00:01.000Z',
      content: NOTE_TEXT,
      content_hash: 'f'.repeat(64),
      metadata: { provider: 'codex', raw: 'm'.repeat(5000) },
    }],
    text: 'stale pre-projection text',
    transfer: {
      full_context_supported: false,
      unbounded_reads_deprecated: true,
      served_from: 'conversation_text_items_v2',
      jsonl_fallback_used: false,
      deduped: true,
      token_budget: tokenBudget,
      truncated: false,
    },
  };
}

/** The production `tools/call` composition: reader result -> attachDerivedCoverage -> content items. */
function composeToolCall(pack, args) {
  const result = attachDerivedCoverage(CONTEXT_PACK_TOOL, args, pack);
  return { content: toolResultContent(result, []), structuredContent: result };
}

/** Run the production composition and the boundary under test, returning both sides of the change. */
function runToolCall(pack, args) {
  const envelope = composeToolCall(pack, args);
  const bounded = boundContextPackToolResult(CONTEXT_PACK_TOOL, args, envelope);
  const budget = normalizeModelTokenBudget(args?.token_budget);
  return { envelope, bounded, limit: byteLimitFor(budget), bytes: bytesOf(bounded), budget };
}

function assertExactSerializedSize(assert, bounded) {
  assert.equal(
    bounded.structuredContent.transfer.serialized_bytes,
    bytesOf(bounded),
    'serialized_bytes is the fixed point of the COMPLETE tool-result envelope, digits included',
  );
}

function registerMemoryModelProjectionContracts({ test, assert }) {
  test('the ~5 MB authenticated-alias tool result is bounded to the disclosed envelope', () => {
    const args = { task: 'x'.repeat(1000), token_budget: 100, mode: 'auto' };
    const pack = buildAliasHeavyPack({ tokenBudget: 100 });
    // The reader's own coverage, as production derives it: two real gap codes that must survive.
    pack.coverage = {
      anchor: { kind: 'memda_context_pack', id: 'wp8' },
      shape: 'page',
      fetched: { count: 1 },
      complete: false,
      gaps: [
        { code: 'more_results', detail: 'task prose that must never be forwarded', next: null },
        { code: 'names_unresolved', detail: 'x'.repeat(5000), next: { tool: CONTEXT_PACK_TOOL, args: { task: 'x'.repeat(20000) } } },
      ],
    };
    const rawBytes = bytesOf(pack);
    assert.ok(rawBytes > 5_000_000, `the synthetic defect must actually be huge (was ${rawBytes} bytes)`);

    const { envelope, bounded, limit, bytes } = runToolCall(pack, args);
    assert.ok(bytesOf(envelope) > 5_000_000, 'the unbounded composition really is the defect');
    assert.ok(bytes <= limit, `bounded ${bytes} bytes must fit max(4096, 4 x 100) = ${limit}`);
    assert.equal(limit, STRUCTURAL_FLOOR_BYTES);
    assert.equal(bounded.structuredContent.transfer.byte_budget, limit);
    assert.equal(bounded.structuredContent.transfer.byte_budget_scope, BYTE_BUDGET_SCOPE.toolResult);
    assert.equal(bounded.structuredContent.transfer.structural_floor_bytes, STRUCTURAL_FLOOR_BYTES);
    assert.equal(bounded.structuredContent.transfer.token_budget, 100);
    assert.equal(bounded.structuredContent.transfer.omission_reason, OMISSION_REASON);
    assert.equal(bounded.structuredContent.transfer.truncated, true);
    assertExactSerializedSize(assert, bounded);

    // No internal reconciliation state, no raw transport, no unbounded metadata, no original text.
    const raw = JSON.stringify(bounded);
    for (const forbidden of ['session_aliases', 'selected_session_aliases', 'db_path', 'search_results', 'raw_transport', 'provider_payload', 'stale pre-projection text']) {
      assert.ok(!raw.includes(forbidden), `${forbidden} must never reach the model`);
    }
    // The disclosure comes FIRST (it can never be crowded out); the reader's own codes are retained
    // only while the hard envelope allows — bounded, deduplicated, never invented.
    const codes = bounded.structuredContent.coverage.gaps.map((gap) => gap.code);
    assert.equal(codes[0], 'truncated_bytes', 'the omission is always disclosed');
    assert.ok(codes.length <= 3, `the rebuilt code set is bounded (was ${codes.length})`);
    assert.deepEqual([...new Set(codes)], codes, 'the rebuilt code set is deduplicated');
    for (const code of codes) {
      assert.ok(['more_results', 'names_unresolved', 'truncated_bytes', 'more_before', 'more_after', 'more_replies', 'source_unavailable', 'permission_denied'].includes(code));
    }
    for (const gap of bounded.structuredContent.coverage.gaps) {
      assert.ok(!String(gap.detail).includes('task prose'), 'the original gap detail is never forwarded');
      assert.ok(!String(gap.detail).includes('xxxx'), 'an unbounded original detail is never forwarded');
    }
    // Rebuilt notices precede the JSON item, exactly as toolResultContent orders them. The human notice
    // is MANDATORY whenever anything was omitted; the JSON item is found by shape, never by position,
    // because retained resource links follow it.
    assert.equal(bounded.content[0].type, 'text');
    const notices = bounded.content.filter((item) => item.type === 'text' && /^Context incomplete: /.test(item.text));
    assert.ok(notices.length >= 1, 'the human content notice survives the byte budget');
    assert.match(notices[0].text, /Context incomplete: truncated_bytes/);
    const jsonItems = bounded.content.filter((item) => item.type === 'text' && item.text.startsWith('{'));
    assert.equal(jsonItems.length, 1, 'exactly one JSON content item');
    assert.equal(jsonItems[0].text, JSON.stringify(bounded.structuredContent),
      'the JSON item mirrors the closed document');
    assert.deepEqual(Object.keys(bounded.structuredContent),
      [...MODEL_PACK_KEYS, 'coverage'], 'closed pack vocabulary, coverage appended last');
  });

  test('a reader gap code is preserved verbatim while the envelope allows it', () => {
    const pack = {
      ok: true,
      source: 'ctm-db',
      task: 't',
      query: '',
      mode: 'auto',
      selected_session_ids: [],
      sessions: [],
      summaries: [],
      messages: [],
      text: '',
      coverage: {
        anchor: { kind: 'memda_context_pack', id: 'original-anchor-that-must-not-be-forwarded' },
        shape: 'page',
        fetched: { count: 9 },
        complete: false,
        gaps: [{ code: 'more_results', detail: 'd'.repeat(4000), next: { tool: 'memda_context_pack', args: { task: 'secret' } } }],
      },
      transfer: { token_budget: 2000, truncated: false },
    };
    const { bounded, bytes, limit } = runToolCall(pack, { task: 't', token_budget: 2000 });
    assert.ok(bytes <= limit);
    const codes = bounded.structuredContent.coverage.gaps.map((gap) => gap.code);
    assert.deepEqual(codes, ['more_results'], 'a single prior code survives; nothing is omitted, so nothing is disclosed');
    assert.equal(bounded.structuredContent.coverage.gaps[0].detail, 'more results exist', 'the detail is a FIXED literal');
    assert.equal(bounded.structuredContent.coverage.gaps[0].next, null, 'the original next args are never forwarded');
    assert.equal(bounded.structuredContent.coverage.anchor.id, 'ctm-db', 'the rebuilt anchor is bounded, never the raw one');
    assert.equal(bounded.structuredContent.coverage.fetched.count, 0, 'the count is what was ACTUALLY retained');
    assert.ok(!JSON.stringify(bounded).includes('original-anchor'), 'the original anchor is never forwarded');
    assert.ok(!JSON.stringify(bounded).includes('secret'), 'the original next args never reach the model');
  });

  test('a 100k-character task and its continuation cannot grow the tool result', () => {
    const task = 'x'.repeat(100000);
    const pack = {
      ok: true,
      source: 'ctm-db',
      task,
      query: '',
      mode: 'auto',
      selected_session_ids: ['ctm-a', 'ctm-b'],
      sessions: [],
      summaries: [],
      messages: [],
      text: '',
      transfer: { token_budget: 100, truncated: true },
    };
    // The production-module probe of the pre-fix expansion: the coverage anchor and the continuation
    // args both retained the raw task text (300,555 bytes for this shape; synthetic, no live incident).
    const { envelope, bounded, limit, bytes } = runToolCall(pack, { task, token_budget: 100 });
    assert.ok(bytesOf(envelope) > 200000, 'the raw anchor/continuation really is the defect');
    assert.ok(bytes <= limit, `bounded ${bytes} must fit ${limit}`);
    assert.equal(bounded.structuredContent.task, '', 'the oversize task is dropped, never clipped beside a full copy');
    assert.ok(!JSON.stringify(bounded).includes('xxxxxxxxxx'), 'no unbounded task prose survives anywhere');
    assert.equal(bounded.structuredContent.coverage.anchor.kind, CONTEXT_PACK_TOOL);
    assert.ok(bounded.structuredContent.coverage.anchor.id.length <= 200, 'the rebuilt anchor is bounded');
    const truncated = bounded.structuredContent.coverage.gaps.find((gap) => gap.code === 'truncated_bytes');
    assert.ok(truncated, 'the omission is disclosed');
    if (truncated.next !== null) {
      assert.deepEqual(Object.keys(truncated.next.args).sort(), ['mode', 'session_ids', 'token_budget']);
      for (const id of truncated.next.args.session_ids) {
        assert.ok(bounded.structuredContent.selected_session_ids.includes(id),
          'a continuation may cite only RETAINED selected ids');
      }
    }
    assertExactSerializedSize(assert, bounded);
  });

  test('quotes, backslashes and multibyte content are counted as their JSON bytes', () => {
    const tricky = `"quoted" \\back\\ \n newline emoji 🙂 汉字 ${'é'.repeat(200)}`;
    const pack = {
      ok: true,
      source: 'ctm-db',
      task: tricky,
      query: tricky,
      mode: 'auto',
      selected_session_ids: ['ctm-a'],
      sessions: [{ session_id: 'ctm-a', title: tricky, cwd: '/tmp/emoji', message_count: 1 }],
      summaries: [{ summary_type: 'coding_journal', session_id: 'ctm-a', timestamp: '2026-11-02T00:00:00.000Z', content: tricky.repeat(20) }],
      messages: [{ role: 'user', session_id: 'ctm-a', timestamp: '2026-11-02T00:00:01.000Z', content: tricky.repeat(20) }],
      text: '',
      transfer: { token_budget: 300, truncated: true },
    };
    const { bounded, limit, bytes } = runToolCall(pack, { task: tricky, token_budget: 300 });
    assert.ok(bytes <= limit, `escaped multibyte content must fit ${limit} (was ${bytes})`);
    assertExactSerializedSize(assert, bounded);
    // The JSON text item is a faithful round trip of the structured form (escaping included); found by
    // shape, because retained resource links follow it.
    const jsonItem = bounded.content.filter((item) => item.type === 'text' && item.text.startsWith('{'))[0];
    assert.deepEqual(JSON.parse(jsonItem.text), bounded.structuredContent,
      'the content JSON item round-trips to the same closed document');
  });

  test('huge row titles and metadata never become a link name, a URI or a side channel', () => {
    const hugeTitle = `TITLE-${'t'.repeat(100000)}`;
    const pack = {
      ok: true,
      source: 'ctm-db',
      task: 't',
      query: '',
      mode: 'auto',
      selected_session_ids: ['ctm-a'],
      sessions: [{ session_id: 'ctm-a', title: hugeTitle, cwd: '/tmp', message_count: 1, provider_payload: { blob: 'p'.repeat(100000) } }],
      summaries: [],
      messages: [],
      text: '',
      transfer: { token_budget: 12000, truncated: false },
    };
    const { bounded, bytes, limit } = runToolCall(pack, { task: 't', token_budget: 12000 });
    assert.ok(bytes <= limit, `huge metadata must not pass through (was ${bytes})`);
    assert.ok(!JSON.stringify(bounded).includes('TITLE-'), 'an oversize row is WHOLE or OMITTED, never clipped');
    for (const item of bounded.content) {
      if (item.type !== 'resource_link') continue;
      assert.ok(!String(item.name).includes('TITLE-'), 'a link name is never taken from the raw row title');
      assert.ok(item.uri.startsWith('memda-session://ctm/'), 'the link URI is the fixed closed form');
    }
  });

  test('minimum budget, an empty result and a failed result all stay small and honest', () => {
    const empty = runToolCall(
      { ok: true, source: 'ctm-db', task: '', query: '', mode: 'auto', selected_session_ids: [], sessions: [], summaries: [], messages: [], text: '', transfer: {} },
      { token_budget: 1 },
    );
    assert.equal(empty.limit, STRUCTURAL_FLOOR_BYTES, 'the 1-token floor is the disclosed 4096 bytes');
    assert.ok(empty.bytes <= STRUCTURAL_FLOOR_BYTES, `an empty result fits the floor (was ${empty.bytes})`);
    assert.equal(empty.bounded.structuredContent.transfer.omission_reason, null, 'nothing was omitted');
    assert.equal(empty.bounded.structuredContent.coverage, undefined, 'a complete result claims no gaps');
    assertExactSerializedSize(assert, empty.bounded);

    const failed = runToolCall(
      { ok: false, source: 'ctm-db', reason: 'ctm_session_tables_missing', error: 'e'.repeat(200000), tables: [] },
      { token_budget: 12000 },
    );
    assert.equal(failed.bounded.structuredContent.ok, false);
    assert.equal(failed.bounded.structuredContent.reason, 'ctm_session_tables_missing');
    assert.deepEqual(failed.bounded.structuredContent.sessions, []);
    assert.equal(failed.bounded.structuredContent.text, '');
    assert.ok(failed.bytes <= failed.limit);
    assert.ok(!JSON.stringify(failed.bounded).includes('eeee'), 'exception text never reaches the model');
    assert.deepEqual(failed.bounded.structuredContent.coverage.gaps.map((gap) => gap.code), ['source_unavailable']);
    assertExactSerializedSize(assert, failed.bounded);
  });

  test('a PRESENT malformed collection is disclosed, never normalised to empty', () => {
    // Each case hands the boundary a collection that IS present and is NOT an array — plus one whose
    // selected primary is present and explicitly `false` while a legacy alias array is also supplied.
    // The boundary cannot represent the contents, so it requires the SAME `truncated_bytes` disclosure
    // a byte-budget omission gets: a result that dropped caller evidence must never read as complete.
    const cases = [
      ['selected_session_ids', { selected_session_ids: false, selected_session_aliases: ['ctm-legacy-alias'] }],
      ['selected_session_ids', { selected_session_ids: 0 }],
      ['selected_session_ids', { selected_session_ids: '' }],
      ['sessions', { sessions: 'S'.repeat(100000) }],
      ['summaries', { summaries: 7 }],
      ['messages', { messages: { rows: [] } }],
    ];
    for (const [field, partial] of cases) {
      const pack = {
        ok: true, source: 'ctm-db', task: 't', query: '', mode: 'auto', text: '',
        transfer: { token_budget: 12000, truncated: false },
        ...partial,
      };
      const { bounded, bytes, limit } = runToolCall(pack, { task: 't', token_budget: 12000 });
      const serialized = JSON.stringify(bounded);
      assert.ok(bytes <= limit, `${field} malformed: ${bytes} bytes must fit ${limit}`);
      assertExactSerializedSize(assert, bounded);
      const codes = (bounded.structuredContent.coverage?.gaps || []).map((gap) => gap.code);
      assert.ok(codes.includes('truncated_bytes'),
        `${field}: a present malformed collection is disclosed (codes: ${codes})`);
      assert.equal(bounded.structuredContent.transfer.truncated, true, `${field}: the envelope reports the loss`);
      assert.equal(bounded.structuredContent.transfer.omission_reason, OMISSION_REASON);
      assert.deepEqual(bounded.structuredContent[field], [], `${field} is emitted empty, never as the raw value`);
      assert.ok(!serialized.includes('ctm-legacy-alias'),
        'a present primary is never silently replaced by the legacy alias array');
      assert.ok(!serialized.includes('SSSSSSSSSS'), 'a malformed collection is never forwarded');
      // The human notice is MANDATORY, and the JSON content item mirrors the closed document.
      const notices = bounded.content.filter((item) => item.type === 'text' && /^Context incomplete: /.test(item.text));
      assert.ok(notices.length >= 1, `${field}: the human content notice survives`);
      assert.match(notices[0].text, /truncated_bytes/);
      const jsonItem = bounded.content.filter((item) => item.type === 'text' && item.text.startsWith('{'))[0];
      assert.deepEqual(JSON.parse(jsonItem.text), bounded.structuredContent);
    }
  });

  test('an ABSENT or empty collection invents no loss', () => {
    // Empty arrays are completeness: nothing was dropped, so nothing is disclosed.
    const empty = runToolCall({
      ok: true, source: 'ctm-db', task: '', query: '', mode: 'auto',
      selected_session_ids: [], sessions: [], summaries: [], messages: [], text: '',
      transfer: { token_budget: 12000, truncated: false },
    }, { token_budget: 12000 });
    assert.equal(empty.bounded.structuredContent.coverage, undefined, 'an empty array is completeness, not a loss');
    assert.equal(empty.bounded.structuredContent.transfer.truncated, false);
    assert.equal(empty.bounded.structuredContent.transfer.omission_reason, null);
    assertExactSerializedSize(assert, empty.bounded);

    // The legitimate compatibility case: the field is simply not supplied at all.
    const absent = runToolCall({
      ok: true, source: 'ctm-db', task: '', query: '', mode: 'auto', text: '',
      transfer: { token_budget: 12000, truncated: false },
    }, { token_budget: 12000 });
    assert.equal(absent.bounded.structuredContent.coverage, undefined, 'a missing field is not a loss');
    assert.equal(absent.bounded.structuredContent.transfer.truncated, false);
    assert.deepEqual(absent.bounded.structuredContent.selected_session_ids, []);

    // Explicit `null`/`undefined` are ABSENT, never malformed.
    const nullish = runToolCall({
      ok: true, source: 'ctm-db', task: '', query: '', mode: 'auto', text: '',
      selected_session_ids: null, sessions: undefined, summaries: null, messages: undefined,
      transfer: { token_budget: 12000, truncated: false },
    }, { token_budget: 12000 });
    assert.equal(nullish.bounded.structuredContent.coverage, undefined, 'null/undefined is absent, not malformed');
    assert.equal(nullish.bounded.structuredContent.transfer.truncated, false);
    assert.ok(nullish.bytes <= nullish.limit);

    // The legacy alias field is still used WHEN the primary is genuinely absent — and is not a loss.
    const legacy = runToolCall({
      ok: true, source: 'ctm-db', task: '', query: '', mode: 'auto', text: '',
      selected_session_aliases: ['ctm-legacy-used'], sessions: [], summaries: [], messages: [],
      transfer: { token_budget: 12000, truncated: false },
    }, { token_budget: 12000 });
    assert.deepEqual(legacy.bounded.structuredContent.selected_session_ids, ['ctm-legacy-used'],
      'the legacy alias array is the selection when the primary is absent');
    assert.equal(legacy.bounded.structuredContent.coverage, undefined, 'using the documented fallback is not a loss');
    assertExactSerializedSize(assert, legacy.bounded);
  });

  test('every other tool is byte-compatible, and the input pack is never mutated', () => {
    const other = { content: [{ type: 'text', text: '{"ok":true}' }], structuredContent: { ok: true } };
    assert.equal(boundContextPackToolResult('memda_search_sessions', { query: 'x' }, other), other,
      'a non-context-pack tool returns the SAME envelope object, byte for byte');
    assert.equal(boundContextPackToolResult(undefined, {}, other), other);
    assert.equal(boundContextPackToolResult(CONTEXT_PACK_TOOL, {}, null), null);

    const pack = buildAliasHeavyPack({ tokenBudget: 100 });
    const before = JSON.stringify(pack);
    runToolCall(pack, { task: 'x', token_budget: 100 });
    assert.equal(JSON.stringify(pack), before, 'the boundary is read-only over its input');
    assert.equal(pack.session_aliases.pairs.length, ALIAS_PAIR_COUNT, 'the internal alias map stays complete');
  });

  test('the pack-only view keeps the same mechanism under its own disclosed scope', () => {
    const pack = buildAliasHeavyPack({ tokenBudget: 12000 });
    const projected = projectModelContextPack(pack, { token_budget: 12000, mode: 'auto' });
    // The closed vocabulary, coverage appended last when the projection has something to disclose. This
    // synthetic pack's alias roots are 506 characters — longer than the bounded id length — so every
    // preselected id is unrepresentable and the projection discloses that preselection loss rather than
    // returning an id list it could not honour.
    assert.deepEqual(Object.keys(projected), [...MODEL_PACK_KEYS, 'coverage'],
      'closed pack vocabulary, coverage appended last');
    assert.equal(projected.selected_session_ids.length, 0);
    assert.equal(projected.transfer.truncated, true);
    assert.deepEqual(projected.coverage.gaps.map((gap) => gap.code), ['truncated_bytes']);
    assert.equal(projected.transfer.byte_budget_scope, BYTE_BUDGET_SCOPE.pack);
    assert.ok(bytesOf(projected) <= byteLimitFor(12000));
    assert.equal(projected.transfer.serialized_bytes, bytesOf(projected));
    for (const key of Object.keys(projected.transfer)) {
      assert.ok(TRANSFER_KEYS.includes(key), `transfer key ${key} is not in the closed whitelist`);
    }
    assert.deepEqual(Object.keys(projected.transfer), [...TRANSFER_KEYS], 'fixed transfer key order');
    for (const row of projected.sessions) {
      for (const key of Object.keys(row)) assert.ok(SESSION_ROW_KEYS.includes(key));
    }
    for (const row of projected.summaries) {
      for (const key of Object.keys(row)) assert.ok(SUMMARY_ROW_KEYS.includes(key));
    }
    for (const row of projected.messages) {
      for (const key of Object.keys(row)) assert.ok(MESSAGE_ROW_KEYS.includes(key));
    }
    // Retained rows are rendered by the REAL renderer (no duplicate renderer).
    const expected = ctmSessionContext.renderContextMarkdown({
      task: projected.task,
      sessions: projected.sessions,
      summaries: projected.summaries,
      messages: projected.messages,
      transfer: { truncated: projected.transfer.truncated },
    }, { compact: true });
    assert.equal(projected.text, expected);
  });

  test('the byte bound comes from the ONE canonical token-budget normalization', () => {
    // This boundary does not own the budget contract: it delegates to
    // `memory/ctm-session-context.js#normalizeTokenBudget`. The table below pins that BEHAVIOURALLY
    // (never as a source-text assertion), so the two implementations can never drift: every rejected
    // or malformed input keeps the canonical answer, and `byteLimitFor` stays `max(4096, 4 x normalized)`.
    const cases = [
      [undefined, 12000], [null, 12000], [NaN, 12000], [Infinity, 12000], [-Infinity, 12000],
      ['nonsense', 12000], [{}, 12000],
      [-5, 1], [0, 1], [0.5, 1], [-7.9, 1], ['', 1], [true, 1], [false, 1],
      [7.9, 7], ['1500', 1500], [1, 1],
      [200000, 200000], [200001, 200000], [1e9, 200000], [Number.MAX_SAFE_INTEGER, 200000],
    ];
    for (const [input, expected] of cases) {
      assert.equal(normalizeModelTokenBudget(input), expected,
        `normalizeModelTokenBudget(${String(input)}) is the canonical answer ${expected}`);
      assert.equal(normalizeModelTokenBudget(input), ctmSessionContext.normalizeTokenBudget(input),
        'the boundary delegates to the canonical normalizer instead of restating its clamps');
      assert.equal(byteLimitFor(expected), Math.max(STRUCTURAL_FLOOR_BYTES, 4 * expected));
    }
    assert.equal(DEFAULT_TOKEN_BUDGET, 12000, 'the exported default is unchanged');
    assert.equal(normalizeModelTokenBudget(undefined), DEFAULT_TOKEN_BUDGET);
    assert.equal(byteLimitFor(1), STRUCTURAL_FLOOR_BYTES, 'the 1-token floor holds');

    // End to end: the same normalization decides the real tool-result bound and the reported budget.
    for (const [input, expected] of [[Infinity, 12000], [-5, 1], [7.9, 7], [1e9, 200000]]) {
      const pack = {
        ok: true, source: 'ctm-db', task: '', query: '', mode: 'auto',
        selected_session_ids: [], sessions: [], summaries: [], messages: [], text: '',
        transfer: { token_budget: expected, truncated: false },
      };
      const { bounded, bytes, limit } = runToolCall(pack, { token_budget: input });
      assert.equal(limit, Math.max(STRUCTURAL_FLOOR_BYTES, 4 * expected));
      assert.equal(bounded.structuredContent.transfer.token_budget, expected);
      assert.equal(bounded.structuredContent.transfer.byte_budget, limit);
      assert.ok(bytes <= limit, `${String(input)} -> ${bytes} bytes must fit ${limit}`);
    }
  });
}

module.exports = {
  registerMemoryModelProjectionContracts,
  buildAliasHeavyPack,
  composeToolCall,
  runToolCall,
  bytesOf,
};
