'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DURABLE_KINDS,
  MAX_REASONING_BYTES,
  MAX_PROGRESS_SUMMARY_BYTES,
  admitDurableText,
  canonicalizeText,
  classifyNativePart,
  contentHash,
  isDurableKind,
  stableKeyFor,
} = require('../conversation-admission');
const { normalizeBudgetTarget, resolveBudgetPeriod, computeBudgetReport, forecastBudgetPeriod } = require('../usage-budget');

const SESSION = 'session-1';
const TURN = 'turn-1';

function classify(provider, role, part, options = {}) {
  return classifyNativePart({
    provider,
    role,
    part,
    sessionId: SESSION,
    turnId: TURN,
    terminal: options.terminal ?? true,
    provenance: options.provenance,
    publicSummaryKind: options.publicSummaryKind || null,
    stableKey: options.stableKey || `${provider}:${role}:${part.type || 'unknown'}`,
    model: options.model || null,
    createdAtMs: 1_000,
    positionKey: options.positionKey || '0001',
  });
}

function persisted(result, kind, text) {
  assert.equal(result.action, 'persist_text');
  assert.equal(result.item.kind, kind);
  assert.equal(result.item.text, text);
  assert.deepEqual(Object.keys(result.item).sort(), [
    'createdAtMs',
    'kind',
    'model',
    'positionKey',
    'provenance',
    'provider',
    'sessionId',
    'stableKey',
    'text',
    'turnId',
  ]);
}

test('durable kinds are a closed nine-value set', () => {
  assert.deepEqual([...DURABLE_KINDS], [
    'user_prompt',
    'context_note',
    'assistant_final',
    'assistant_progress',
    'assistant_reasoning',
    'reasoning_hidden',
    'assistant_progress_summary',
    'assistant_context_summary',
  ]);
  for (const kind of DURABLE_KINDS) assert.equal(isDurableKind(kind), true);
  assert.equal(isDurableKind('reasoning'), false);
  assert.equal(isDurableKind('tool_result'), false);
});

test('Claude accepts only human text, terminal assistant text, and explicit host summaries', () => {
  persisted(classify('claude', 'user', { type: 'text', text: 'Please inspect it.' }, { provenance: 'human' }), 'user_prompt', 'Please inspect it.');
  persisted(classify('claude', 'user', { type: 'text', text: '[relay body]' }, { provenance: 'peer' }), 'context_note', '[relay body]');
  persisted(classify('anthropic', 'assistant', { type: 'text', text: 'It is fixed.' }), 'assistant_final', 'It is fixed.');
  persisted(classify('claude', 'assistant', { type: 'text', text: 'Reading the file.' }, { terminal: false }), 'assistant_progress', 'Reading the file.');
  persisted(classify('claude', 'assistant', { type: 'host_public_summary', text: 'Checked two paths.' }, {
    publicSummaryKind: 'assistant_progress_summary',
  }), 'assistant_progress_summary', 'Checked two paths.');

  // Reasoning is durable now — but its CONTENT only ever comes from
  // part.text: a thinking block with no text is the empty reasoning_hidden.
  persisted(classify('claude', 'assistant', { type: 'thinking', thinking: 'private reasoning canary' }), 'reasoning_hidden', '');
  persisted(classify('claude', 'assistant', { type: 'redacted_thinking', data: 'signed canary' }), 'reasoning_hidden', '');
  persisted(classify('claude', 'assistant', { type: 'thinking', text: 'weighing options' }), 'assistant_reasoning', 'weighing options');

  for (const part of [
    { type: 'tool_use', id: 'tool-id-canary', name: 'Bash', input: { command: 'secret command canary' } },
    { type: 'tool_result', tool_use_id: 'tool-id-canary', content: 'tool output canary' },
    { type: 'server_tool_use', name: 'web_search', input: 'query canary' },
  ]) {
    assert.notEqual(classify('claude', part.type === 'tool_result' ? 'user' : 'assistant', part).action, 'persist_text');
  }
});

test('OpenAI and Codex accept input/output text items but reject agent trajectory items', () => {
  persisted(classify('openai', 'user', { type: 'input_text', text: 'Review the database.' }, { provenance: 'human' }), 'user_prompt', 'Review the database.');
  persisted(classify('codex', 'assistant', { type: 'output_text', text: 'The review is complete.' }), 'assistant_final', 'The review is complete.');

  persisted(classify('openai', 'assistant', { type: 'reasoning', text: 'reasoning canary' }), 'assistant_reasoning', 'reasoning canary');

  for (const type of [
    'function_call',
    'function_call_output',
    'mcp_call',
    'mcp_call_output',
    'computer_call',
    'computer_call_output',
    'command_execution',
    'file_change',
  ]) {
    assert.notEqual(classify('openai', type.endsWith('_output') ? 'user' : 'assistant', {
      type,
      text: `${type} canary`,
      name: 'tool-name-canary',
      arguments: 'tool-arguments-canary',
      output: 'tool-output-canary',
    }).action, 'persist_text');
  }
});

test('Gemini, OpenCode, Cursor, Aider, and Memda mappings are part-aware and fail closed', () => {
  persisted(classify('gemini', 'user', { type: 'text', text: 'Summarize this.' }, { provenance: 'human' }), 'user_prompt', 'Summarize this.');
  persisted(classify('gemini', 'model', { type: 'text', text: 'Summary.' }), 'assistant_final', 'Summary.');
  assert.notEqual(classify('gemini', 'model', { type: 'text', text: 'thought canary', thought: true }).action, 'persist_text');
  assert.notEqual(classify('gemini', 'model', { type: 'functionCall', name: 'fn-canary', args: { x: 'arg-canary' } }).action, 'persist_text');
  assert.notEqual(classify('gemini', 'user', { type: 'functionResponse', response: 'result-canary' }).action, 'persist_text');

  persisted(classify('opencode', 'user', { type: 'text', text: 'Make the change.' }, { provenance: 'human' }), 'user_prompt', 'Make the change.');
  persisted(classify('opencode', 'assistant', { type: 'text', text: 'Change made.' }), 'assistant_final', 'Change made.');
  persisted(classify('opencode', 'assistant', { type: 'compaction', text: 'Prior goals and conclusions.' }, {
    publicSummaryKind: 'assistant_context_summary',
  }), 'assistant_context_summary', 'Prior goals and conclusions.');
  for (const type of ['tool', 'step-start', 'step-finish', 'patch', 'command']) {
    assert.notEqual(classify('opencode', 'assistant', { type, text: `${type} canary` }).action, 'persist_text');
  }

  persisted(classify('cursor', 'user', { type: 'text', text: 'Cursor prompt.' }, { provenance: 'human' }), 'user_prompt', 'Cursor prompt.');
  persisted(classify('cursor', 'assistant', { type: 'text', text: 'Cursor final.' }), 'assistant_final', 'Cursor final.');
  assert.notEqual(classify('cursor', 'assistant', { type: 'tool_call', text: 'cursor tool canary' }).action, 'persist_text');

  persisted(classify('aider', 'user', { type: 'text', text: 'Aider prompt.' }, { provenance: 'human' }), 'user_prompt', 'Aider prompt.');
  persisted(classify('aider', 'assistant', { type: 'text', text: 'Aider final.' }), 'assistant_final', 'Aider final.');
  assert.notEqual(classify('aider', 'assistant', { type: 'command', text: 'aider command canary' }).action, 'persist_text');

  persisted(classify('memda', 'user', { type: 'memda_user', text: 'Hello.' }, { provenance: 'human' }), 'user_prompt', 'Hello.');
  persisted(classify('memda', 'assistant', { type: 'memda_assistant', text: 'Hi.' }), 'assistant_final', 'Hi.');
  for (const type of ['memda_part', 'tool_call', 'tool_result', 'runtime_event', 'provider_replay_state']) {
    assert.notEqual(classify('memda', 'assistant', { type, text: `${type} canary` }).action, 'persist_text');
  }
});

test('unknown providers, types, role confusion, system text, and unstamped user text fail closed', () => {
  assert.equal(classify('future-provider', 'user', { type: 'text', text: 'unknown provider canary' }, { provenance: 'human' }).action, 'drop');
  assert.equal(classify('claude', 'user', { type: 'future_block', text: 'unknown block canary' }, { provenance: 'human' }).action, 'drop');
  assert.notEqual(classify('claude', 'user', { type: 'tool_result', content: [{ type: 'text', text: 'role confusion canary' }] }).action, 'persist_text');
  assert.notEqual(classify('openai', 'system', { type: 'input_text', text: 'system canary' }).action, 'persist_text');
  assert.notEqual(classify('openai', 'developer', { type: 'input_text', text: 'developer canary' }).action, 'persist_text');
  // A user part the parser never stamped is a parser bug, not a prompt.
  assert.equal(classify('openai', 'user', { type: 'input_text', text: 'unstamped canary' }).reason, 'missing_provenance');
  // Non-terminal assistant text is durable narration now, not a drop.
  persisted(classify('openai', 'assistant', { type: 'output_text', text: 'partial canary' }, { terminal: false }), 'assistant_progress', 'partial canary');
});

test('durable validator rejects unknown fields, empty text, and provider reasoning promotion', () => {
  const valid = {
    stableKey: 'stable-1',
    sessionId: SESSION,
    turnId: TURN,
    kind: 'assistant_final',
    text: 'Final text.',
    provider: 'claude',
    model: null,
    createdAtMs: 1_000,
    positionKey: '0001',
  };
  assert.equal(admitDurableText(valid).action, 'persist_text');
  assert.equal(admitDurableText({ ...valid, text: '' }).action, 'drop');
  assert.equal(admitDurableText({ ...valid, kind: 'reasoning' }).action, 'drop');
  // Only reasoning_hidden may persist empty text.
  assert.equal(admitDurableText({ ...valid, kind: 'reasoning_hidden', text: '' }).action, 'persist_text');
  // Provenance belongs to the two user-role kinds and nowhere else.
  assert.equal(admitDurableText({ ...valid, provenance: 'human' }).reason, 'invalid_provenance');
  assert.equal(admitDurableText({ ...valid, kind: 'user_prompt', provenance: 'human' }).action, 'persist_text');
  assert.equal(admitDurableText({ ...valid, kind: 'user_prompt', provenance: 'peer' }).reason, 'invalid_provenance');
  assert.equal(admitDurableText({ ...valid, kind: 'context_note', provenance: 'peer' }).action, 'persist_text');
  assert.equal(admitDurableText({ ...valid, kind: 'context_note' }).reason, 'invalid_provenance');
  assert.equal(admitDurableText({ ...valid, toolCalls: [] }).action, 'drop');
  assert.equal(admitDurableText({ ...valid, providerReasoning: true }).action, 'drop');
});

test('canonical text and content hash depend only on kind and normalized text', () => {
  assert.equal(canonicalizeText('a\r\nb\rc\u0000\ud800'), 'a\nb\nc��');
  const a = contentHash('assistant_final', 'a\r\nb');
  const b = contentHash('assistant_final', 'a\nb');
  assert.equal(a, b);
  assert.notEqual(a, contentHash('user_prompt', 'a\nb'));

  const keyA = stableKeyFor({ provider: 'claude', sessionId: SESSION, turnId: TURN, sourceEventKey: 'event-1', kind: 'assistant_final' });
  const keyB = stableKeyFor({ provider: 'claude', sessionId: SESSION, turnId: TURN, sourceEventKey: 'event-1', kind: 'assistant_final', toolName: 'ignored' });
  assert.equal(keyA, keyB);
  assert.doesNotMatch(keyA, /claude|event|tool/i);
});

test('progress summaries are bounded to 8 KiB after UTF-8 normalization', () => {
  const base = {
    stableKey: 'progress-1',
    sessionId: SESSION,
    turnId: TURN,
    kind: 'assistant_progress_summary',
    provider: 'host',
    model: null,
    createdAtMs: 1_000,
    positionKey: '0001',
  };
  assert.equal(admitDurableText({ ...base, text: 'x'.repeat(MAX_PROGRESS_SUMMARY_BYTES) }).action, 'persist_text');
  assert.equal(admitDurableText({ ...base, text: 'x'.repeat(MAX_PROGRESS_SUMMARY_BYTES + 1) }).action, 'drop');
  assert.equal(admitDurableText({ ...base, text: '🙂'.repeat((MAX_PROGRESS_SUMMARY_BYTES / 4) + 1) }).action, 'drop');
});

test('reasoning and activity lines carry their own byte caps', () => {
  const base = {
    stableKey: 'capped-1',
    sessionId: SESSION,
    turnId: TURN,
    kind: 'assistant_reasoning',
    provider: 'claude',
    model: null,
    createdAtMs: 1_000,
    positionKey: '0001',
  };
  assert.equal(admitDurableText({ ...base, text: 'x'.repeat(MAX_REASONING_BYTES) }).action, 'persist_text');
  assert.equal(admitDurableText({ ...base, text: 'x'.repeat(MAX_REASONING_BYTES + 1) }).reason, 'text_too_large');
  // activity_summary is RETIRED (tool calls are never durable rows): not a
  // durable kind, so admission refuses it at any size.
  assert.equal(admitDurableText({ ...base, kind: 'activity_summary', text: '1 tool call: Bash ×1' }).action, 'drop');
  assert.equal(isDurableKind('activity_summary'), false);
});

test('usage budgets report decimal spending without affecting execution', () => {
  const target = normalizeBudgetTarget({ budget_id: 'budget-a', name: 'Test', target_amount: '100', currency: 'USD', scope_kind: 'session', scope_identity: 's1', period_rule: 'fixed_interval', from: '2026-03-01T00:00:00Z', to: '2026-04-01T00:00:00Z' });
  assert.equal(target.cost_basis, 'model_estimate', 'existing targets retain their declared v1 default');
  const report = computeBudgetReport(target, { now: '2026-03-15T00:00:00Z', coverage: { complete: true }, settlement: { settled: true, incomplete: false }, attempts: [{ id: 'obs-a', owner: 'owner-a', attempt_id: 'a', session_id: 's1', occurred_at: '2026-03-02T00:00:00Z', usage_final: true, cost_decimal: '112.5', currency: 'USD', price_view: 'original_estimate', cost_basis: 'model_estimate' }] });
  assert.equal(report.known_spend, '112.5');
  assert.equal(report.remaining_on_known_spend, '-12.5');
  assert.equal(report.utilization_on_known_spend, '1.125');
  assert.equal(report.execution_effect, 'none');
  assert.equal(computeBudgetReport({ ...target, target_amount: '0' }, { now: '2026-03-15T00:00:00Z' }).utilization_on_known_spend, null);
  assert.throws(() => normalizeBudgetTarget({ ...target, dispatch_mode: 'block' }));
});

test('usage budgets preserve scope, half-open periods, and calendar boundaries', () => {
  const model = normalizeBudgetTarget({ budget_id: 'model', version: 7, name: 'M', target_amount: '1', currency: 'USD', scope_kind: 'model', scope_identity: 'm1', period_rule: 'fixed_interval', from: '2026-03-01T00:00:00Z', to: '2026-03-02T00:00:00Z' });
  const report = computeBudgetReport(model, { now: '2026-03-01T12:00:00Z', attempts: [
    { id: 'one', owner: 'a', attempt_id: 'one', served_model: 'm1', occurred_at: '2026-03-01T00:00:00Z', cost_decimal: '1', currency: 'USD', price_view: 'original_estimate', cost_basis: 'model_estimate' },
    { id: 'two', owner: 'a', attempt_id: 'two', served_model: 'm1', occurred_at: '2026-03-02T00:00:00Z', cost_decimal: '3', currency: 'USD', price_view: 'original_estimate', cost_basis: 'model_estimate' },
    { id: 'three', owner: 'b', attempt_id: 'three', served_model: 'm2', occurred_at: '2026-03-01T00:00:00Z', cost_decimal: '9', currency: 'EUR', price_view: 'original_estimate', cost_basis: 'model_estimate' },
  ] });
  assert.equal(report.target_version, 7); assert.equal(report.known_spend, '1');
  const revision = computeBudgetReport({ ...model, scope_kind: 'session', scope_identity: 's1' }, { now: '2026-03-01T12:00:00Z', attempts: [
    { id: 'rev', owner: 'a', attempt_id: 'same', session_id: 's1', revision: 1, occurred_at: '2026-03-01T01:00:00Z', usage: { input: 1 }, cost_decimal: '1', currency: 'USD', price_view: 'original_estimate', cost_basis: 'model_estimate' },
    { id: 'rev', owner: 'a', attempt_id: 'same', session_id: 's1', revision: 2, occurred_at: '2026-03-01T01:00:00Z', usage: { input: 1 }, cost_decimal: '2', currency: 'USD', price_view: 'original_estimate', cost_basis: 'model_estimate' },
  ] });
  assert.equal(revision.known_spend, '2');
  const spring = resolveBudgetPeriod({ ...model, period_rule: 'calendar_day', timezone: 'America/Los_Angeles' }, { now: '2026-03-08T12:00:00Z' });
  assert.equal((Date.parse(spring.to) - Date.parse(spring.from)) / 3600000, 23);
  const fall = resolveBudgetPeriod({ ...model, period_rule: 'calendar_day', timezone: 'America/Los_Angeles' }, { now: '2026-11-01T12:00:00Z' });
  assert.equal((Date.parse(fall.to) - Date.parse(fall.from)) / 3600000, 25);
  const feb = resolveBudgetPeriod({ ...model, period_rule: 'month', timezone: 'UTC' }, { now: '2024-02-12T00:00:00Z' });
  assert.equal(feb.to, '2024-03-01T00:00:00.000Z');
  assert.throws(() => resolveBudgetPeriod({ ...model, timezone: 'Invalid/Zone' }, { now: '2026-03-01T00:00:00Z' }));
});

test('usage budget forecasts require complete comparable evidence', () => {
  const period = { from: '2026-03-01T00:00:00.000Z', to: '2026-03-31T00:00:00.000Z' };
  assert.equal(forecastBudgetPeriod({ period, knownSpend: '7', currency: 'USD', now: '2026-03-10T00:00:00Z', pricingComplete: false, coverageComplete: true }).forecast, null);
  const history = Array.from({ length: 7 }, (_, i) => ({ date: `2026-03-${String(i + 1).padStart(2, '0')}`, amount_decimal: '1', currency: 'USD', complete: true, clock_basis: 'occurred', cost_basis: 'model_estimate' }));
  const forecast = forecastBudgetPeriod({ period, knownSpend: '9', currency: 'USD', now: '2026-03-10T00:00:00Z', pricingComplete: true, coverageComplete: true, costBasis: 'model_estimate', dailyHistory: history });
  assert.equal(forecast.forecast.method, 'simple_linear');
  assert.equal(forecast.forecast.coverage.complete_daily_records, 7);
});

test('usage budget empirical weekday scenarios are exact and permutation invariant', () => {
  const period = { from: '2026-03-01T00:00:00.000Z', to: '2026-04-01T00:00:00.000Z' };
  const history = Array.from({ length: 14 }, (_, i) => ({ date: `2026-03-${String(i + 1).padStart(2, '0')}`, amount_decimal: String((i % 7) + 1), currency: 'USD', complete: true, clock_basis: 'occurred', cost_basis: 'model_estimate' }));
  const input = { period, knownSpend: '42', currency: 'USD', now: '2026-03-20T12:00:00.500Z', pricingComplete: true, coverageComplete: true, costBasis: 'model_estimate' };
  const first = forecastBudgetPeriod({ ...input, dailyHistory: history });
  const second = forecastBudgetPeriod({ ...input, dailyHistory: [...history].reverse() });
  assert.equal(first.forecast.method, 'simple_linear_baseline_with_empirical_weekday_scenarios');
  assert.deepEqual(first.forecast.scenarios, second.forecast.scenarios);
  assert.equal(first.forecast.scenarios.low.provenance.method, 'per_weekday_observed_order_statistic');
  assert.throws(() => forecastBudgetPeriod({ ...input, dailyHistory: [...history, { ...history[0] }] }));
  assert.throws(() => forecastBudgetPeriod({ ...input, dailyHistory: [{ ...history[0], date: '2026-02-30' }] }));
  assert.throws(() => forecastBudgetPeriod({ ...input, dailyHistory: [{ ...history[0], date: '2026-03-21' }] }));
});

test('usage budgets leave unknown occurrence and conflicting extensions unallocated', () => {
  const target = { budget_id: 'observed', name: 'Observed', target_amount: '10', currency: 'USD', scope_kind: 'session', scope_identity: 's', period_rule: 'calendar_day', timezone: 'UTC' };
  const base = { id: 'same', owner: 'o', attempt_id: 'a', session_id: 's', revision: 1, occurred_at: '2026-03-04T01:00:00Z', cost_decimal: '2', currency: 'USD', price_view: 'original_estimate', cost_basis: 'model_estimate' };
  const observed = computeBudgetReport(target, { now: '2026-03-04T12:00:00Z', settlement: { settled: true, incomplete: false }, attempts: [{ ...base, accounting_metadata: { clock_basis: 'observed_fallback' } }] });
  assert.equal(observed.known_spend, '0'); assert.equal(observed.observed_unallocated_spend, '2'); assert.equal(observed.coverage_complete, false);
  const conflict = computeBudgetReport({ ...target, period_rule: 'lifetime' }, { now: '2026-03-04T12:00:00Z', attempts: [base, { ...base, cost_decimal: '3' }] });
  assert.equal(conflict.known_spend, '0'); assert.ok(conflict.diagnostics.some((d) => d.code === 'conflicting_selected_extension'));
});

test('usage budgets expose partial, incompatible, and pending evidence', () => {
  const target = { budget_id: 'evidence', name: 'Evidence', target_amount: '0', currency: 'USD', scope_kind: 'session', scope_identity: 's', period_rule: 'lifetime' };
  const row = { id: 'e', owner: 'o', attempt_id: 'e', session_id: 's', price_estimate: { currency: 'USD', view: 'original_estimate', cost_basis: 'model_estimate', known_estimate_decimal: '1', complete: false } };
  const partial = computeBudgetReport(target, { now: '2026-03-04T12:00:00Z', attempts: [row], settlement: { active: true, pending_descendants: ['child'], awaiting_reconciliation: true } });
  assert.equal(partial.known_spend, '1'); assert.equal(partial.pricing_complete, false); assert.equal(partial.coverage_complete, false); assert.equal(partial.active_descendants, 1);
  const wrong = computeBudgetReport(target, { now: '2026-03-04T12:00:00Z', attempts: [{ ...row, price_estimate: { ...row.price_estimate, currency: 'EUR' } }] });
  assert.equal(wrong.known_spend, '0'); assert.ok(wrong.diagnostics.some((d) => d.code === 'incompatible_price'));
});
