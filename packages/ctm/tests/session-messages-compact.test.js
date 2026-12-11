'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const {
  compactConversationMessages,
  applyConversationCompactionToPage,
} = require('../lib/session-messages-projection');

describe('conversation message compaction', () => {
  test('omits operational rows from the transcript without hiding user prompts or assistant prose', () => {
    const messages = [];
    for (let turn = 0; turn < 20; turn += 1) {
      messages.push({ role: 'user', text: `prompt ${turn}`, timestamp: `2026-06-17T10:${turn}:00Z` });
      for (let i = 0; i < 75; i += 1) {
        messages.push({
          role: 'system',
          text: `[Tool result] row ${turn}.${i} ${'x'.repeat(120)}`,
          timestamp: `2026-06-17T10:${turn}:01Z`,
          metadata: { kind: 'tool_result', provider: 'codex' },
        });
      }
      messages.push({ role: 'assistant', text: 'Let me inspect that output before continuing.' });
    }
    messages.push({ role: 'assistant', text: 'Final answer: the important conclusion is preserved with enough detail for review.' });

    const compact = compactConversationMessages(messages);

    assert.equal(compact.original_count, 1541);
    // Only the 1500 tool_result/system rows disappear; every assistant message
    // (the 20 per-turn notes + the final answer) is kept as conversation.
    assert.equal(compact.collapsed_count, 1500);
    assert.equal(compact.messages.filter((m) => m.role === 'user').length, 20);
    assert.equal(
      compact.messages.filter((m) => m.role === 'assistant' && !(m.metadata && m.metadata.compacted)).length,
      21,
    );
    assert.equal(compact.messages.length, 41);
    assert.ok(compact.messages.some((m) => /Final answer/.test(m.text)));
    assert.equal(compact.summary_count, 0);
    assert.ok(!compact.messages.some((m) => m.metadata?.sourceKind === 'ctm-activity-summary'));
  });

  test('keeps EVERY substantive assistant message in a turn, collapsing only tool/system activity', () => {
    // A single agentic Claude turn: many substantive prose chunks interleaved with
    // tool activity. All assistant prose is the conversation and must survive; only
    // the tool_call/tool_result/system rows collapse. (Regression: the old keep-last
    // rule swept every non-final assistant chunk into the activity summary.)
    const messages = [
      { role: 'user', text: 'investigate this', timestamp: '2026-06-20T10:00:00Z' },
      { role: 'assistant', text: 'First finding: the data is intact and correctly ordered.' },
      { role: 'system', text: '[Tool: Bash]', metadata: { kind: 'tool_call', tool: 'Bash' } },
      { role: 'system', text: '[Tool result] ok', metadata: { kind: 'tool_result' } },
      { role: 'assistant', text: 'Second finding: the projection collapses the assistant prose.' },
      { role: 'system', text: '[Tool: Read]', metadata: { kind: 'tool_call', tool: 'Read' } },
      { role: 'system', text: '[Tool result] more', metadata: { kind: 'tool_result' } },
      { role: 'assistant', text: 'Third finding: the root cause is the keep-last-assistant rule.' },
    ];

    const compact = compactConversationMessages(messages);
    const keptProse = compact.messages.filter(
      (m) => m.role === 'assistant' && !(m.metadata && m.metadata.compacted),
    );

    assert.equal(keptProse.length, 3, 'all three assistant findings are kept');
    assert.ok(compact.messages.some((m) => /First finding/.test(m.text)));
    assert.ok(compact.messages.some((m) => /Second finding/.test(m.text)));
    assert.ok(compact.messages.some((m) => /Third finding/.test(m.text)));
    // the four tool/system rows are retained only in activity diagnostics
    assert.equal(compact.collapsed_count, 4);
    assert.equal(compact.summary_count, 0);
    assert.ok(!compact.messages.some((m) => m.metadata?.sourceKind === 'ctm-activity-summary'));
  });

  test('assistant prose that starts with an activity-prefix word is still kept', () => {
    // "Running the suite…" begins with a token the activity-prefix heuristic matches,
    // but it is assistant prose and must survive (it is not a tool/system row).
    const messages = [
      { role: 'user', text: 'go' },
      { role: 'assistant', text: 'Running the suite now to confirm the fix lands cleanly.' },
      { role: 'system', text: '[Tool result] 41 passed', metadata: { kind: 'tool_result' } },
      { role: 'assistant', text: 'Read the output — all green.' },
    ];
    const compact = compactConversationMessages(messages);
    const kept = compact.messages.filter((m) => m.role === 'assistant' && !(m.metadata && m.metadata.compacted));
    assert.equal(kept.length, 2);
    assert.ok(kept.some((m) => /Running the suite/.test(m.text)));
    assert.ok(kept.some((m) => /Read the output/.test(m.text)));
    assert.equal(compact.collapsed_count, 1); // only the tool_result row
  });

  test('keeps runtime diagnostics first-class while collapsing ordinary activity', () => {
    const diagnostic = {
      role: 'system',
      text: 'Memda runtime: Tool failed: read_skill_file — permission denied.',
      runtimeDiagnostic: true,
      metadata: { repeatCount: 2 },
    };
    const compact = compactConversationMessages([
      { role: 'user', text: 'go' },
      { role: 'system', text: '[Tool result] ok', metadata: { kind: 'tool_result' } },
      diagnostic,
      { role: 'assistant', text: 'Done.' },
    ]);

    assert.ok(compact.messages.includes(diagnostic));
    assert.equal(compact.messages.find((message) => message.runtimeDiagnostic)?.metadata.repeatCount, 2);
    assert.equal(compact.collapsed_count, 1);
  });

  test('an empty-text assistant row is collapsed (no empty prose bubble)', () => {
    const messages = [
      { role: 'user', text: 'hi' },
      { role: 'assistant', text: '   ' },
      { role: 'system', text: '[Tool: x]', metadata: { kind: 'tool_call' } },
      { role: 'assistant', text: 'Real answer.' },
    ];
    const compact = compactConversationMessages(messages);
    const keptProse = compact.messages.filter(
      (m) => m.role === 'assistant' && !(m.metadata && m.metadata.compacted),
    );
    assert.equal(keptProse.length, 1, 'only the non-empty assistant survives');
    assert.equal(keptProse[0].text, 'Real answer.');
  });

  test('adds compact metadata to paginated responses only when requested', () => {
    const page = {
      messages: [
        { role: 'user', text: 'hello' },
        { role: 'system', text: '[Tool: exec_command]', metadata: { kind: 'tool_call' } },
      ],
      total: 1,
      has_more: false,
      next_offset: 1,
    };

    const full = applyConversationCompactionToPage(page, { compactConversation: false });
    const compact = applyConversationCompactionToPage(page, { compactConversation: true });

    assert.equal(full, page);
    assert.equal(compact.messages.length, 1);
    assert.equal(compact.conversationCompact.collapsedMessages, 1);
    assert.equal(compact.conversationCompact.originalMessages, 2);
    assert.equal(compact.conversationCompact.mode, 'activity-hidden');
    assert.equal(compact.conversationCompact.summaryMessages, 0);
  });

  test('hidden operational activity does not leak text or synthetic transcript records', () => {
    const activity = (uuid, index) => ({
      recordKey: `row:${uuid}`,
      historyRowUuid: uuid,
      historyIndex: index,
      orderKey: `0:${index}`,
      role: 'system',
      text: '[Tool result] identical',
      timestamp: '2026-08-10T10:00:00.000Z',
      metadata: { kind: 'tool_result' },
    });
    const compact = compactConversationMessages([
      { role: 'user', text: 'Continue.' },
      activity('u1', 1),
      { ...activity('u2', 2), text: 'Continue debugging this issue by testing fixes live.' },
      { role: 'assistant', text: 'Completed.' },
    ]);
    assert.deepEqual(compact.messages.map(message => message.text), ['Continue.', 'Completed.']);
    assert.equal(compact.collapsed_count, 2);
    assert.equal(compact.summary_count, 0);
  });

  test('bounds a giant compacted turn while preserving its prompt and latest answer', () => {
    const messages = [{ role: 'user', text: 'Investigate the giant session.' }];
    for (let i = 0; i < 9000; i += 1) {
      messages.push(i % 2 === 0
        ? { role: 'assistant', text: `Finding ${i}: ${'x'.repeat(180)}` }
        : { role: 'system', text: `[Tool result] ${i}: ${'y'.repeat(180)}`, metadata: { kind: 'tool_result' } });
    }
    messages.push({ role: 'assistant', text: 'Final answer: the bounded response keeps this conclusion.' });
    const page = {
      messages,
      total: 1,
      total_messages: messages.length,
      first_message_index: 0,
      end_message_index: messages.length,
      has_more: false,
      next_offset: 1,
    };

    const result = applyConversationCompactionToPage(page, {
      compactConversation: true,
      maxMessages: 180,
      maxBytes: 128 * 1024,
    });

    assert.ok(result.messages.length <= 180, `expected <=180 messages, got ${result.messages.length}`);
    assert.ok(Buffer.byteLength(JSON.stringify(result.messages)) <= 128 * 1024);
    assert.match(result.messages[0].text, /Investigate the giant session/);
    assert.ok(result.messages.some((message) => /Final answer/.test(message.text)));
    assert.ok(result.messages.some((message) => message.metadata?.sourceKind === 'ctm-page-budget-summary'));
    assert.equal(result.conversationBudget.truncated, true);
    assert.ok(
      result.conversationBudget.omittedMessages + result.conversationCompact.collapsedMessages > 8000,
    );
    assert.deepEqual(result.conversationBudget.detail, { offset: 0, endOffset: messages.length });
  });

  test('keeps the byte limit when the prompt and final answer are individually oversized', () => {
    const page = {
      messages: [
        { role: 'user', text: `Prompt start ${'p'.repeat(200000)}` },
        { role: 'assistant', text: `Final answer start ${'a'.repeat(200000)}` },
      ],
      total_messages: 2,
      first_message_index: 0,
      end_message_index: 2,
    };
    const result = applyConversationCompactionToPage(page, {
      compactConversation: true,
      maxMessages: 20,
      maxBytes: 32 * 1024,
    });
    assert.ok(Buffer.byteLength(JSON.stringify(result.messages)) <= 32 * 1024);
    assert.match(result.messages[0].text, /^Prompt start/);
    assert.ok(result.messages.some((message) => /^Final answer start/.test(message.text)));
    assert.ok(result.messages.filter((message) => message.metadata?.sourceKind === 'ctm-budget-preview').length >= 2);
  });
});
