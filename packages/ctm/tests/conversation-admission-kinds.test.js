'use strict';

// The durable admission
// contract after provenance-typed user rows, durable reasoning, mid-turn
// narration and per-entry activity lines. Table-driven so a future kind cannot
// be added without a row here.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DURABLE_KINDS,
  DURABLE_ITEM_KEYS,
  MAX_REASONING_BYTES,
  admitDurableText,
  classifyNativePart,
  isDurableKind,
} = require('@memda/shared/conversation-admission');
const { PROVENANCE } = require('@memda/shared/conversation-provenance');

const SESSION = 'session-1';
const TURN = 'turn-1';

function base(overrides = {}) {
  return {
    stableKey: 'stable-1',
    sessionId: SESSION,
    turnId: TURN,
    kind: 'assistant_final',
    text: 'Final text.',
    provider: 'claude',
    model: null,
    createdAtMs: 1_000,
    positionKey: '0001',
    ...overrides,
  };
}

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
    model: null,
    createdAtMs: 1_000,
    positionKey: '0001',
  });
}

test('the durable kind set is exactly the eight conversation-view kinds (activity_summary retired)', () => {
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
  for (const kind of ['reasoning', 'tool_result', 'thinking', '']) {
    assert.equal(isDurableKind(kind), false);
  }
});

test('provenance is a durable item field and every admitted item carries it', () => {
  assert.equal(DURABLE_ITEM_KEYS.has('provenance'), true);
  const admitted = admitDurableText(base());
  assert.equal(admitted.action, 'persist_text');
  assert.deepEqual(Object.keys(admitted.item).sort(), [
    'createdAtMs', 'kind', 'model', 'positionKey', 'provenance', 'provider',
    'sessionId', 'stableKey', 'text', 'turnId',
  ]);
  assert.equal(admitted.item.provenance, '');
});

test('user_prompt requires provenance human; context_note requires any non-human provenance', () => {
  const rows = [
    { kind: 'user_prompt', provenance: 'human', action: 'persist_text' },
    { kind: 'user_prompt', provenance: 'peer', action: 'drop' },
    { kind: 'user_prompt', provenance: '', action: 'drop' },
    { kind: 'user_prompt', provenance: undefined, action: 'drop' },
    { kind: 'user_prompt', provenance: 'not-a-provenance', action: 'drop' },
    { kind: 'context_note', provenance: 'human', action: 'drop' },
    { kind: 'context_note', provenance: '', action: 'drop' },
  ];
  for (const provenance of PROVENANCE) {
    rows.push({ kind: 'context_note', provenance, action: provenance === 'human' ? 'drop' : 'persist_text' });
  }
  for (const row of rows) {
    const result = admitDurableText(base({ kind: row.kind, provenance: row.provenance, text: 'text' }));
    assert.equal(result.action, row.action,
      `${row.kind}/${String(row.provenance)} expected ${row.action}, got ${result.action}:${result.reason || ''}`);
    if (row.action === 'drop') assert.equal(result.reason, 'invalid_provenance');
    else assert.equal(result.item.provenance, row.provenance);
  }
});

test('every non-user kind must carry the empty provenance', () => {
  for (const kind of DURABLE_KINDS) {
    if (kind === 'user_prompt' || kind === 'context_note') continue;
    assert.equal(admitDurableText(base({ kind, text: 'text' })).action, 'persist_text', kind);
    const stamped = admitDurableText(base({ kind, text: 'text', provenance: 'human' }));
    assert.equal(stamped.action, 'drop', kind);
    assert.equal(stamped.reason, 'invalid_provenance', kind);
  }
});

test('empty text is admissible only for reasoning_hidden, which persists the empty string', () => {
  for (const kind of DURABLE_KINDS) {
    const provenance = kind === 'user_prompt' ? 'human' : (kind === 'context_note' ? 'peer' : undefined);
    const result = admitDurableText(base({ kind, text: '', provenance }));
    if (kind === 'reasoning_hidden') {
      assert.equal(result.action, 'persist_text');
      assert.equal(result.item.text, '');
    } else {
      assert.equal(result.action, 'drop', kind);
      assert.equal(result.reason, 'empty_text', kind);
    }
  }
  assert.equal(admitDurableText(base({ kind: 'reasoning_hidden', text: '   \n ' })).item.text, '   \n ');
});

test('assistant_reasoning is capped at 8 KiB', () => {
  for (const [kind, cap] of [['assistant_reasoning', MAX_REASONING_BYTES]]) {
    assert.equal(admitDurableText(base({ kind, text: 'x'.repeat(cap) })).action, 'persist_text', kind);
    assert.equal(admitDurableText(base({ kind, text: 'x'.repeat(cap + 1) })).action, 'drop', kind);
    assert.equal(admitDurableText(base({ kind, text: '🙂'.repeat((cap / 4) + 1) })).reason, 'text_too_large', kind);
  }
  // assistant_final keeps the 1 MiB general cap.
  assert.equal(admitDurableText(base({ text: 'x'.repeat(MAX_REASONING_BYTES + 1) })).action, 'persist_text');
});

test('user parts are typed by the provenance the parser stamped, never by their text', () => {
  const relay = 'Another Claude session sent a message: please rebase';
  for (const [provider, type] of [['claude', 'text'], ['openai', 'input_text'], ['gemini', 'text'],
    ['opencode', 'text'], ['cursor', 'text'], ['aider', 'text'], ['memda', 'memda_user']]) {
    const human = classify(provider, 'user', { type, text: relay }, { provenance: 'human' });
    assert.equal(human.action, 'persist_text', provider);
    assert.equal(human.item.kind, 'user_prompt', provider);
    assert.equal(human.item.provenance, 'human', provider);

    const note = classify(provider, 'user', { type, text: relay }, { provenance: 'peer' });
    assert.equal(note.item.kind, 'context_note', provider);
    assert.equal(note.item.provenance, 'peer', provider);

    const missing = classify(provider, 'user', { type, text: relay });
    assert.equal(missing.action, 'drop', provider);
    assert.equal(missing.reason, 'missing_provenance', provider);
  }
});

test('reasoning parts become assistant_reasoning, and hidden reasoning becomes an empty reasoning_hidden', () => {
  for (const type of ['reasoning', 'thinking', 'reasoning_summary']) {
    const visible = classify('claude', 'assistant', { type, text: 'weighing two options' });
    assert.equal(visible.item.kind, 'assistant_reasoning', type);
    assert.equal(visible.item.text, 'weighing two options', type);
    assert.equal(visible.item.provenance, '', type);

    const empty = classify('claude', 'assistant', { type, text: '' });
    assert.equal(empty.item.kind, 'reasoning_hidden', type);
    assert.equal(empty.item.text, '', type);

    const encrypted = classify('openai', 'assistant', { type, text: 'ignored', encrypted: true });
    assert.equal(encrypted.item.kind, 'reasoning_hidden', type);
    assert.equal(encrypted.item.text, '', type);
  }
  const redacted = classify('claude', 'assistant', { type: 'redacted_thinking', text: 'ignored' });
  assert.equal(redacted.item.kind, 'reasoning_hidden');
  assert.equal(redacted.item.text, '');

  // A user-role reasoning part is not a thing; it falls through to the user lane.
  assert.equal(classify('claude', 'user', { type: 'reasoning', text: 'x' }, { provenance: 'human' }).reason,
    'unknown_claude_part');
});

// Tool calls are never durable conversation rows: the activity_summary kind is
// purged and must not come back. A part that
// still claims the retired type is dropped for every role, and the kind is not
// admissible directly either.
test('activity_summary is retired: dropped for every role and never admissible', () => {
  assert.equal(classify('claude', 'assistant', { type: 'activity_summary', text: '3 tool calls: Read ×2, Bash ×1' }).action, 'drop');
  assert.equal(classify('claude', 'user', { type: 'activity_summary', text: 'x' }, { provenance: 'human' }).action, 'drop');
  assert.equal(admitDurableText(base({ kind: 'activity_summary', text: '1 tool call: Bash ×1' })).action, 'drop');
});

test('non-terminal Claude and OpenAI assistant text is durable narration, not ephemeral', () => {
  const claude = classify('claude', 'assistant', { type: 'text', text: 'Reading the file now.' }, { terminal: false });
  assert.equal(claude.item.kind, 'assistant_progress');
  const openai = classify('openai', 'assistant', { type: 'output_text', text: 'Running the suite.' }, { terminal: false });
  assert.equal(openai.item.kind, 'assistant_progress');
  assert.equal(classify('claude', 'assistant', { type: 'text', text: 'Done.' }).item.kind, 'assistant_final');

  // Gemini/opencode/cursor/aider non-terminal text is unchanged.
  for (const provider of ['gemini', 'opencode', 'cursor', 'aider']) {
    assert.equal(classify(provider, 'assistant', { type: 'text', text: 'partial' }, { terminal: false }).action,
      'ephemeral', provider);
  }
});

test('tool types stay training_only and system roles stay dropped', () => {
  for (const type of ['tool_use', 'tool_result', 'server_tool_use', 'function_call', 'function_call_output',
    'mcp_call', 'computer_call', 'command_execution', 'file_change', 'patch', 'command', 'tool_call']) {
    const result = classify('claude', 'assistant', { type, text: `${type} canary`, name: 'Bash' });
    assert.equal(result.action, 'training_only', type);
    assert.equal(result.reason, `native_${type}`, type);
  }
  for (const role of ['system', 'developer', 'tool', 'function']) {
    assert.equal(classify('openai', role, { type: 'input_text', text: 'canary' }).reason, 'non_conversation_role');
  }
});
