'use strict';

// Structured-capture rendering in public/js/message-renderer.js (MR):
// - MR.messageMeta normalizes message/event metadata (v1+ kinds only)
// - classifyMessage is meta-first; unknown/drifted kinds → 'unknown-kind'
//   (an inspectable raw-JSON card), KNOWN kinds without a card renderer yet
//   fall through to the legacy text pipeline (zero visual regression)
// - legacy rows (no metadata.kind) classify and render byte-identically.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

if (typeof globalThis.escHtml !== 'function') {
  globalThis.escHtml = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const rendererPath = path.resolve(__dirname, '../public/js/message-renderer.js');
delete require.cache[rendererPath];
const MR = require(rendererPath);

test('messageMeta reads message metadata and event data.metadata; rejects legacy/invalid', () => {
  const meta = { v: 1, kind: 'tool_call', tool: 'Bash', callId: 'c1' };
  assert.equal(MR.messageMeta({ role: 'system', text: '[Tool: Bash]', metadata: meta }), meta);
  assert.equal(MR.messageMeta({ type: 'stream-event', data: { type: 'system', metadata: meta } }), meta);
  assert.equal(MR.messageMeta({ role: 'system', text: 'x', metadata: { sourceKind: 'subagent' } }), null, 'legacy metadata without kind/v');
  assert.equal(MR.messageMeta({ role: 'system', text: 'x', metadata: { kind: 'tool_call' } }), null, 'missing version');
  assert.equal(MR.messageMeta({ role: 'user', text: 'plain' }), null);
  assert.equal(MR.messageMeta(null), null);
});

test('unknown / drifted kinds classify as unknown-kind and render a raw-JSON card', () => {
  const m = {
    role: 'system',
    text: '[Unrecorded event: image_generation_call]',
    timestamp: '2026-06-10T10:00:00Z',
    metadata: { v: 1, kind: 'unknown', kindHint: 'image_generation_call', raw: '{"type":"image_generation_call","x":1}' },
  };
  assert.equal(MR.classifyMessage(m, m.text, false), 'unknown-kind');
  const html = MR.renderReviewMsg(m, 7);
  assert.match(html, /unknown-kind/);
  assert.match(html, /Unrecorded event/);
  assert.match(html, /kind: image_generation_call/);
  assert.match(html, /image_generation_call&quot;/, 'raw JSON escaped into the body');
  assert.match(html, /data-raw-json=/);
  assert.match(html, /msg-raw-btn/);

  const drifted = { role: 'system', text: '[??]', metadata: { v: 1, kind: 'brand_new_kind' } };
  assert.equal(MR.classifyMessage(drifted, '[??]', false), 'unknown-kind');
  assert.match(MR.renderReviewMsg(drifted, 0), /kind: brand_new_kind/);
});

test('every KNOWN v1 kind now has a dedicated msgType (no legacy fall-through left)', () => {
  const kinds = {
    reasoning: 'thinking',
    tool_call: 'tool-card',
    tool_result: 'tool-card-result',
    shell: 'tool-card',
    patch: 'tool-card',
    web_search: 'tool-card',
    compact_boundary: 'compact-boundary',
    compact_summary: 'compact-summary',
  };
  for (const [kind, expected] of Object.entries(kinds)) {
    assert.equal(
      MR.classifyMessage({ role: 'system', text: 'x', metadata: { v: 1, kind } }, 'x', false),
      expected,
      `kind ${kind}`
    );
  }
});

test('renderThinkingHtml: collapsed pill with preview; encrypted variant is inert', () => {
  const m = { role: 'system', text: '[Reasoning]\nLet me think about the parser.', timestamp: 't1', metadata: { v: 1, kind: 'reasoning', provider: 'claude' } };
  const html = MR.renderReviewMsg(m, 2);
  assert.match(html, /thinking-block/);
  assert.match(html, /Thinking/);
  assert.match(html, /Let me think about the parser\./);
  assert.match(html, /msg-raw-btn/);

  const enc = MR.renderReviewMsg({ role: 'system', text: '[Reasoning (encrypted)]', metadata: { v: 1, kind: 'reasoning', encrypted: true } }, 0);
  assert.match(enc, /encrypted/);
  assert.match(enc, /\(encrypted by the provider\)/);
});

test('renderCompactBoundaryHtml: full-width divider with trigger + token label', () => {
  const html = MR.renderReviewMsg({
    role: 'system', text: '[Conversation compacted]', timestamp: 't1',
    metadata: { v: 1, kind: 'compact_boundary', provider: 'claude', trigger: 'auto', preTokens: 142000 },
  }, 0);
  assert.match(html, /compact-divider/);
  assert.match(html, /Context compacted — auto, 142k tokens/);
  assert.doesNotMatch(html, /review-msg/, 'divider is not a message bubble');
});

test('renderCompactBoundaryHtml: lifecycle metadata shows status, mode, generation, and before-after tokens', () => {
  const html = MR.renderReviewMsg({
    role: 'system', text: '[Conversation compacted]', timestamp: 't1',
    metadata: {
      v: 1,
      kind: 'compact_boundary',
      status: 'completed',
      trigger: 'token_pressure',
      mode: 'full_summarize',
      sourceGeneration: 3,
      generation: 4,
      preTokens: 180000,
      postTokens: 72000,
    },
  }, 0);
  assert.match(html, /Context compacted — token_pressure, full_summarize, gen 3 → 4, 180k → 72k tokens/);
});

test('renderCompactSummaryHtml: collapsed "Compacted context" pill', () => {
  const html = MR.renderReviewMsg({
    role: 'system', text: 'This session is being continued from a previous conversation…', timestamp: 't1',
    metadata: { v: 1, kind: 'compact_summary', provider: 'claude' },
  }, 0);
  assert.match(html, /compact-summary/);
  assert.match(html, /Compacted context/);
});

test('renderCodingSummaryHtml: read-only answers get a useful completion envelope', () => {
  const html = MR.renderCodingSummaryHtml({
    status: 'read_only_answer',
    reason: 'answer_delivered',
    cwd: '/ws/proj',
    changedFiles: [],
    previewUrls: [],
    activity: {
      toolCount: 2,
      sources: [
        { tool: 'read_file', detail: 'packages/ctm/public/js/memda-session.js' },
        { tool: 'run_shell', detail: 'rg renderLiveActivity packages/ctm/public/js' },
      ],
    },
  });
  assert.match(html, /coding-summary-card/);
  assert.match(html, /Answered/);
  assert.match(html, /No files changed/);
  assert.match(html, /Sources checked/);
  assert.match(html, /read_file/);
  assert.match(html, /memda-session\.js/);
  assert.match(html, /cwd: \/ws\/proj/);
});

// --- render truth ---

test('any outcome other than verified emits a visible qualifier; "Answered" never appears unqualified', () => {
  const html = MR.renderCodingSummaryHtml({
    status: 'read_only_answer',
    reason: 'answer_delivered',
    verifiedState: 'unverified',
    changedFiles: [],
    previewUrls: [],
    activity: { toolCount: 0, sources: [] },
  });
  assert.match(html, /Answered/);
  assert.match(html, /csum-verify warn">unverified/, 'the unverified qualifier is present alongside the badge');
  // The badge text alone (without a verify span following it) must never be
  // the whole story — assert the qualifier span exists in the same card.
  assert.match(html, /csum-badge ok">Answered<\/span><span class="csum-verify/);
});

test('answered_from_context renders its own distinct copy', () => {
  const html = MR.renderCodingSummaryHtml({
    status: 'answered_from_context',
    reason: 'no_new_evidence',
    verifiedState: 'unverified',
    changedFiles: [],
    previewUrls: [],
    activity: { toolCount: 0, sources: [] },
  });
  assert.match(html, /coding-summary-card/);
  assert.match(html, /Answered from context/, 'distinct badge label, not the plain "Answered"');
  assert.match(html, /Answered from earlier context — no new work this turn\./);
  assert.doesNotMatch(html, /No files changed\. Memda delivered an answer only\./, 'must not reuse the read_only_answer copy');
});

test('partial_answer renders incomplete-but-successful copy, not failure styling', () => {
  const html = MR.renderCodingSummaryHtml({
    status: 'partial_answer',
    reason: 'coverage_gap',
    verifiedState: 'unverified',
    changedFiles: [],
    previewUrls: [],
    activity: { toolCount: 3, sources: [] },
  });
  assert.match(html, /coding-summary-card/);
  assert.match(html, /csum-badge warn">Partial/, 'not styled as an error badge (err)');
  assert.doesNotMatch(html, /csum-badge err/, 'partial_answer must not use failure styling');
  assert.match(html, /Partially answered — some requirements could not be verified this turn\./);
});

test('read_only_answer with verifiedState:unverified renders the verify badge (un-gating regression pin)', () => {
  const html = MR.renderCodingSummaryHtml({
    status: 'read_only_answer',
    reason: 'answer_delivered',
    verifiedState: 'unverified',
    cwd: '/ws/proj',
    changedFiles: [],
    previewUrls: [],
    activity: { toolCount: 1, sources: [] },
  });
  assert.match(html, /<span class="csum-verify warn">unverified<\/span>/, 'the badge is rendered, not suppressed');
});

test('completed_with_changes verify-badge behavior is unchanged (no-regression guard)', () => {
  const verifiedHtml = MR.renderCodingSummaryHtml({
    status: 'completed_with_changes',
    reason: 'changed_and_verified',
    verified: true,
    changedFiles: [{ path: 'a.js', abs: '/ws/proj/a.js' }],
    previewUrls: [],
    activity: { toolCount: 2, sources: [] },
  });
  assert.match(verifiedHtml, /csum-badge changed">Changed/);
  assert.match(verifiedHtml, /<span class="csum-verify ok">verified<\/span>/);

  const unverifiedHtml = MR.renderCodingSummaryHtml({
    status: 'completed_with_changes',
    reason: 'changed_unverified',
    verified: false,
    changedFiles: [{ path: 'a.js', abs: '/ws/proj/a.js' }],
    previewUrls: [],
    activity: { toolCount: 2, sources: [] },
  });
  assert.match(unverifiedHtml, /<span class="csum-verify warn">unverified<\/span>/);
});

test('legacy rows classify and render exactly as before (no meta gate interference)', () => {
  const user = { role: 'user', text: 'please fix the bug', timestamp: '2026-06-10T10:00:00Z' };
  assert.equal(MR.classifyMessage(user, user.text, false), 'key');
  assert.match(MR.renderReviewMsg(user, 0), /review-msg user/);

  const sys = { role: 'system', text: '[Tool result: Bash]\nok', timestamp: '2026-06-10T10:00:01Z' };
  assert.equal(MR.classifyMessage(sys, sys.text, false), 'self-thought');

  const subagent = {
    role: 'system', text: 'Explore the repo', timestamp: '2026-06-10T10:00:02Z',
    metadata: { sourceKind: 'subagent', originalRole: 'user', promptKind: 'subagent' },
  };
  assert.equal(MR.classifyMessage(subagent, subagent.text, false), 'subagent-prompt');
});

test('uncontracted first-person tool preambles classify like their contracted form', () => {
  const text = 'I will verify the destination first.';
  assert.equal(MR.classifyMessage({ role: 'assistant', text }, text, false), 'self-thought');
});

test('renderMetaCardHtml returns "" for legacy messages (no metadata.kind)', () => {
  assert.equal(MR.renderMetaCardHtml({ role: 'user', text: 'hi' }, 0), '');
  assert.equal(MR.renderMetaCardHtml({ role: 'system', text: 'x', metadata: { sourceKind: 'subagent' } }, 0), '');
});

// --- Tool cards ---

const CALL = {
  role: 'system', text: '[Tool: Bash]', timestamp: '2026-06-10T10:00:00Z',
  metadata: { v: 1, kind: 'tool_call', provider: 'claude', tool: 'Bash', callId: 'toolu_1', argsPreview: '{"command":"npm test"}' },
};
const RESULT = {
  role: 'system', text: '[Tool result]\nall 12 tests passed', timestamp: '2026-06-10T10:00:05Z',
  metadata: { v: 1, kind: 'tool_result', provider: 'claude', callId: 'toolu_1', exitCode: 0, durationMs: 1500 },
};

test('tool_call/shell/patch/web_search classify as tool-card; tool_result as tool-card-result', () => {
  assert.equal(MR.classifyMessage(CALL, '', true), 'tool-card');
  assert.equal(MR.classifyMessage({ role: 'system', text: '[Shell] ls', metadata: { v: 1, kind: 'shell', command: 'ls' } }, '', false), 'tool-card');
  assert.equal(MR.classifyMessage(RESULT, '', false), 'tool-card-result');
});

test('prettifyToolName expands MCP triplets', () => {
  assert.equal(MR.prettifyToolName('mcp__memda__search_memories'), 'memda: search_memories');
  assert.equal(MR.prettifyToolName('Bash'), 'Bash');
  assert.equal(MR.prettifyToolName(''), 'tool');
});

test('renderToolCardHtml: paired call+result renders one card with status, input, output', () => {
  const html = MR.renderToolCardHtml(CALL, RESULT, 3);
  assert.match(html, /data-call-id="toolu_1"/);
  assert.match(html, /data-status="ok"/);
  assert.match(html, /tool-card-name">Bash</);
  assert.match(html, /npm test/);
  assert.match(html, /all 12 tests passed/);
  assert.match(html, /took 1\.5 s/);
  assert.match(html, /msg-raw-btn/);
});

test('renderToolCardHtml: error result shows exit code + error status', () => {
  const errResult = { ...RESULT, metadata: { ...RESULT.metadata, exitCode: 1 } };
  const html = MR.renderToolCardHtml(CALL, errResult, 0);
  assert.match(html, /data-status="error"/);
  assert.match(html, /exit 1 · took 1\.5 s/);
});

test('renderToolCardHtml: call-only renders pending; result-only renders completed standalone', () => {
  assert.match(MR.renderToolCardHtml(CALL, null, 0), /data-status="pending"/);
  const solo = MR.renderToolCardHtml(null, RESULT, 0);
  assert.match(solo, /data-status="ok"/);
  assert.match(solo, /all 12 tests passed/);
});

test('groupMessages pairs call+result by callId (non-adjacent) and skips the claimed result row', () => {
  const reasoningBetween = { role: 'system', text: '[Reasoning]\nhm', metadata: { v: 1, kind: 'reasoning' } };
  const groups = MR.groupMessages([
    { role: 'user', text: 'run tests', timestamp: 't0' },
    CALL,
    reasoningBetween,
    RESULT,
    { role: 'assistant', text: 'All green, the suite is fully passing now and we can proceed to the next step of the plan with confidence in the current implementation state overall.', timestamp: 't9' },
  ]);
  const toolGroups = groups.filter(g => g.type === 'tool-card');
  assert.equal(toolGroups.length, 1, 'ONE card for the pair');
  assert.ok(toolGroups[0].call && toolGroups[0].result);
  const html = MR.renderGroup(toolGroups[0]);
  assert.match(html, /data-status="ok"/);
  assert.match(html, /all 12 tests passed/);
});

test('groupMessages renders an orphaned tool_result as a standalone completed card', () => {
  const groups = MR.groupMessages([RESULT]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].type, 'tool-card');
  assert.equal(groups[0].call, null);
});

// "Delete the folding of thinking into tool groups" —
// _isOperationalActivityGroup no longer treats a 'thinking' message as
// operational, so each reasoning row breaks the run of tool-cards around it
// and renders as its own standalone "Thinking" disclosure OUTSIDE any
// agent-step-group; only the (now-adjacent) tool calls still fold into
// their own tools-only group(s).
test('renderGroups: reasoning rows stand alone; only the tool calls fold into their own group(s)', () => {
  const reasoning = (t, ts) => ({ role: 'system', text: '[Reasoning]\n' + t, timestamp: ts, metadata: { v: 1, kind: 'reasoning', provider: 'codex' } });
  const shell = (cmd, ts) => ({ role: 'system', text: '[Shell] ' + cmd, timestamp: ts, metadata: { v: 1, kind: 'shell', command: cmd } });
  const messages = [
    { role: 'user', text: 'do the thing', timestamp: 't0' },
    reasoning('plan it', 't1'),
    shell('ls', 't2'),
    reasoning('now look closer', 't3'),
    shell('cat a', 't4'),
    reasoning('done', 't5'),
    { role: 'assistant', text: 'Here is the substantive final answer that is long enough to be a key message and stays visible on its own, outside any collapsed tool group, exactly as a real reply should.', timestamp: 't6' },
  ];
  const html = MR.renderGroups(MR.groupMessages(messages));
  assert.equal((html.match(/agent-step-group/g) || []).length, 2, 'each single-tool run gets its own tools-only group — reasoning no longer bridges them into one');
  assert.equal((html.match(/thinking-block/g) || []).length, 3, 'all three reasoning rows render as standalone cards');
  assert.equal((html.match(/agent-step-card/g) || []).length, 2, 'one tools-only card per shell run');
  assert.match(html, /tool-card/, 'tool details remain inspectable');
  assert.match(html, /substantive final answer/, 'the real answer is not swallowed by any group');
});

test('renderGroups: a lone reasoning row renders as a standalone thinking-block, not wrapped in an agent-step-group', () => {
  const messages = [
    { role: 'user', text: 'hi', timestamp: 't0' },
    { role: 'system', text: '[Reasoning]\njust one thought', timestamp: 't1', metadata: { v: 1, kind: 'reasoning' } },
    { role: 'assistant', text: 'A sufficiently long substantive reply so it is treated as a key message rather than short self-thought narration here, and renders on its own.', timestamp: 't2' },
  ];
  const html = MR.renderGroups(MR.groupMessages(messages));
  assert.match(html, /thinking-block/);
  assert.doesNotMatch(html, /agent-step-group/, 'a reasoning row is never wrapped in the tool-group component any more');
});

// Reasoning is never folded into a Tools disclosure any more —
// each assistant_reasoning renders its OWN standalone "Thinking" card with
// its own truthful timing, and a following tool call/result renders its own
// separate tool group with ITS OWN duration. (Previously
// _isOperationalActivityGroup folded a leading reasoning row into the same
// agent-step-group as the tool call/result that followed it, so the group's
// reported duration spanned from the reasoning row's timestamp through the
// tool result's — that folding is deleted.)
test('renderGroups: reasoning renders its own card; a following tool result does not extend its timing', () => {
  const reasoning = {
    role: 'system', text: '[Reasoning]\nRun the test.', timestamp: '2026-06-10T10:00:00.000Z',
    metadata: { v: 1, kind: 'reasoning', provider: 'codex' },
  };
  const call = {
    role: 'system', text: '[Tool: Bash]', timestamp: '2026-06-10T10:00:05.000Z',
    metadata: { v: 1, kind: 'tool_call', provider: 'codex', tool: 'Bash', callId: 'timed', argsPreview: '{}' },
  };
  const result = {
    role: 'system', text: '[Tool result]\nok', timestamp: '2026-06-10T10:00:25.000Z',
    metadata: { v: 1, kind: 'tool_result', provider: 'codex', callId: 'timed', durationMs: 20000 },
  };
  const html = MR.renderGroups(MR.groupMessages([reasoning, call, result]));
  assert.match(html, /thinking-block/, 'reasoning keeps its own standalone card');
  assert.match(html, /data-duration-ms="20000"/, 'the tool group times only the tool call/result, not the reasoning row');
  assert.doesNotMatch(html, /data-duration-ms="25000"/, 'reasoning is never folded into the following tool group any more');
});

test('fillToolCardResult fills a live DOM card in place', () => {
  if (typeof document === 'undefined') return; // node env without DOM — covered by Playwright spec
});

// --- Diff renderer ---

const APPLY_PATCH = [
  '*** Begin Patch',
  '*** Update File: src/a.js',
  '@@ function go()',
  ' const x = 1;',
  '-const y = old();',
  '+const y = fresh();',
  '*** Add File: docs/new.md',
  '+# Title',
  '+body line',
  '*** Delete File: tmp/junk.txt',
  '*** End Patch',
].join('\n');

test('parseApplyPatchText: update/add/delete files with hunks and ops', () => {
  const files = MR.parseApplyPatchText(APPLY_PATCH);
  assert.equal(files.length, 3);
  assert.deepEqual(files.map(f => [f.op, f.path]), [
    ['update', 'src/a.js'], ['add', 'docs/new.md'], ['delete', 'tmp/junk.txt'],
  ]);
  assert.equal(files[0].hunks[0].header, 'function go()');
  assert.deepEqual(files[0].hunks[0].lines.map(l => l.type), ['ctx', 'del', 'add']);
  assert.equal(files[1].hunks[0].lines.length, 2);
  assert.deepEqual(MR.parseApplyPatchText('no patch here'), []);
});

test('normalizeStructuredPatch converts jsdiff hunks with line numbers', () => {
  const files = MR.normalizeStructuredPatch({
    filePath: '/x/a.js',
    structuredPatch: [{ oldStart: 10, oldLines: 2, newStart: 10, newLines: 2, lines: [' ctx', '-old', '+new'] }],
  });
  assert.equal(files.length, 1);
  assert.equal(files[0].path, '/x/a.js');
  assert.equal(files[0].hunks[0].oldStart, 10);
  assert.deepEqual(files[0].hunks[0].lines.map(l => [l.type, l.text]), [['ctx', 'ctx'], ['del', 'old'], ['add', 'new']]);
  assert.deepEqual(MR.normalizeStructuredPatch({}), []);
});

test('renderDiffHtml emits cr-diff rows, per-file headers, stats, and line numbers', () => {
  const html = MR.renderDiffHtml(MR.normalizeStructuredPatch({
    filePath: '/x/a.js',
    structuredPatch: [{ oldStart: 10, oldLines: 2, newStart: 10, newLines: 2, lines: [' ctx', '-old', '+new'] }],
  }));
  assert.match(html, /mr-diff-file/);
  assert.match(html, /mr-diff-path">\/x\/a\.js/);
  assert.match(html, /mr-diff-stat">\+1 −1/);
  assert.match(html, /cr-diff-line add/);
  assert.match(html, /cr-diff-line del/);
  assert.match(html, /cr-line-num">10</, 'old line number rendered');
  assert.match(html, /cr-line-content">new</);
});

test('renderDiffHtml reuses git diff content with optional anchored comment gutters', () => {
  const html = MR.renderDiffHtml([{
    path: 'src/review.js',
    hunks: [{ oldStart: 8, newStart: 8, header: 'function review()', lines: [
      { type: 'del', content: 'return oldValue;' },
      { type: 'add', content: 'return newValue;' },
    ] }],
  }], { commentable: true });
  assert.match(html, /data-file="src\/review\.js" data-line="8" data-side="old"/);
  assert.match(html, /data-file="src\/review\.js" data-line="8" data-side="new"/);
  assert.match(html, /cr-diff-comment-button/);
  assert.match(html, /cr-line-content">return newValue;</);
  assert.match(html, /colspan="5"/);
});

// "One badge vocabulary": the turn header's
// badges are {Running, No response yet, No response recorded, duration, N
// details, Thinking N (M hidden)} — "N replies" is gone, and the old aggregate token-chip badge on the
// turn header was retired (MR.renderReviewTurns/groupMessagesIntoTurns are
// gone; MR.buildTurns + MR.renderReviewTurn is the one turn builder/renderer
// for both the Review string path and the Conversation DOM path). Per-message
// usage totals (MR.usageTokensTotal/usageTitle) are unchanged — see the
// 'usage helpers' test below.
test('turn header badges use the single badge vocabulary; the turn-level token chip was retired', () => {
  const turns = MR.buildTurns([
    { kind: 'user_prompt', provenance: 'human', role: 'user', text: 'do the thing', timestamp: 't0', turnId: 't1' },
    {
      kind: 'assistant_final', role: 'assistant', text: 'Done with the thing.', timestamp: 't1', turnId: 't1',
      metadata: { usage: { input_tokens: 11000, output_tokens: 1400, cache_read_input_tokens: 90000 }, model: 'claude-fable-5' },
    },
  ], { runtimeLive: false, latestTurnId: 't1', importState: 'in_sync', sessionId: 's1' });
  assert.equal(turns.length, 1);
  const html = MR.renderReviewTurn(turns[0]);
  assert.doesNotMatch(html, /repl(y|ies)/, 'no reply count');
  assert.doesNotMatch(html, /token-chip/, 'the turn-level token aggregate was retired from the badge vocabulary');
});

test('usage helpers: totals exclude cache reads; titles break everything down', () => {
  const usage = { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 25, cache_read_input_tokens: 9000 };
  assert.equal(MR.usageTokensTotal(usage), 175);
  assert.equal(MR.usageTitle(usage), 'in 100 · out 50 · cache write 25 · cache read 9k');
  assert.equal(MR.usageTokensTotal(null), 0);
});

test('patch tool cards embed the diff; structuredPatch results embed it in the output section', () => {
  const patchCall = {
    role: 'system',
    text: '[Patch] src/a.js\n' + APPLY_PATCH,
    timestamp: 't1',
    metadata: { v: 1, kind: 'patch', provider: 'codex', files: ['src/a.js'], callId: 'c7' },
  };
  const cardHtml = MR.renderToolCardHtml(patchCall, null, 0);
  assert.match(cardHtml, /cr-diff-table/, 'patch input renders as a real diff');
  assert.match(cardHtml, /fresh\(\)/);

  const editResult = {
    role: 'system',
    text: '[Tool result]\nedited',
    timestamp: 't2',
    metadata: {
      v: 1, kind: 'tool_result', provider: 'claude', callId: 'toolu_2', filePath: '/x/a.js',
      structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }],
    },
  };
  const resultHtml = MR.renderToolCardHtml(null, editResult, 0);
  assert.match(resultHtml, /cr-diff-table/, 'structuredPatch result renders as a diff');
  assert.match(resultHtml, /cr-line-content">b</);
});
