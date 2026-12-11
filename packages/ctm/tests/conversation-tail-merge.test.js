'use strict';

const assert = require('assert');
const { test } = require('node:test');

const {
  mergeMessagesWithStreamEvents,
  mergeMessageTail,
  streamEventToMessage,
  timestampValue,
} = require('../lib/conversation-tail-merge');

test('mergeMessagesWithStreamEvents appends fresh stream turns without duplicating cached turns', () => {
  const cached = [
    { role: 'user', text: 'Old prompt', timestamp: '2026-05-15T17:20:19.191Z' },
    { role: 'assistant', text: 'Old answer', timestamp: '2026-05-15T17:23:12.921Z' },
  ];
  const events = [
    {
      type: 'assistant',
      timestamp: Date.parse('2026-05-15T17:23:12.921Z'),
      data: { text: 'Old answer' },
      eventId: 'agent:1:assistant',
    },
    {
      type: 'user',
      timestamp: Date.parse('2026-05-16T20:01:00.000Z'),
      data: { text: 'and merge to main' },
      eventId: 'agent:2:user',
    },
    {
      type: 'assistant',
      timestamp: Date.parse('2026-05-16T20:03:00.000Z'),
      data: { text: 'Merged to main.' },
      eventId: 'agent:3:assistant',
    },
    {
      type: 'summary',
      timestamp: Date.parse('2026-05-16T20:04:00.000Z'),
      data: { text: 'Summarize latest work' },
      eventId: 'agent:4:summary',
    },
  ];

  const merged = mergeMessagesWithStreamEvents(cached, events);

  assert.equal(merged.added, 2);
  assert.deepEqual(merged.messages.map(m => m.text), [
    'Old prompt',
    'Old answer',
    'and merge to main',
    'Merged to main.',
  ]);
  assert.equal(merged.messages[2].timestamp, '2026-05-16T20:01:00.000Z');
  assert.equal(merged.messages[2].streamEventId, 'agent:2:user');
});

test('streamEventToMessage ignores non-conversation events and normalizes timestamps', () => {
  assert.equal(streamEventToMessage({ type: 'summary', data: { text: 'not a turn' } }), null);
  assert.equal(
    timestampValue(Date.parse('2026-05-16T20:01:00.000Z')),
    '2026-05-16T20:01:00.000Z'
  );
  assert.deepEqual(
    streamEventToMessage({
      role: 'assistant',
      timestamp: '2026-05-16T20:02:00.000Z',
      text: 'hello',
    }),
    {
      role: 'assistant',
      text: 'hello',
      timestamp: '2026-05-16T20:02:00.000Z',
      source: 'session-stream',
    }
  );
});

test('mergeMessagesWithStreamEvents returns chronological order when stream events arrive late', () => {
  const merged = mergeMessagesWithStreamEvents(
    [
      { role: 'user', text: 'May 23 prompt', timestamp: '2026-05-23T16:03:12.280Z' },
      { role: 'assistant', text: 'May 23 answer', timestamp: '2026-05-23T16:04:00.000Z' },
    ],
    [
      {
        type: 'user',
        timestamp: Date.parse('2026-05-18T17:51:13.511Z'),
        data: { text: 'May 18 prompt' },
      },
      {
        type: 'assistant',
        timestamp: Date.parse('2026-05-18T17:52:00.000Z'),
        data: { text: 'May 18 answer' },
      },
    ]
  );

  assert.deepEqual(merged.messages.map((message) => message.text), [
    'May 18 prompt',
    'May 18 answer',
    'May 23 prompt',
    'May 23 answer',
  ]);
});

test('mergeMessagesWithStreamEvents replaces cached long prefix with full stream turn', () => {
  const timestamp = '2026-05-30T17:46:07.178Z';
  const fullText = [
    'This session is being continued from a previous conversation that ran out of context.',
    'The summary below covers the earlier portion of the conversation.',
    '',
    'Summary:',
    '1. Primary Request and Intent:',
    'The conversation spans several distinct requests in a CTM + Memda codebase.',
    'A'.repeat(7000),
  ].join('\n');
  const cached = [
    { role: 'user', text: fullText.slice(0, 5000), timestamp },
  ];
  const events = [
    {
      type: 'user',
      timestamp: Date.parse(timestamp),
      data: {
        text: fullText,
        parentUuid: 'claude-user-row-1',
      },
      eventId: 'claude-jsonl:1:user',
    },
  ];

  const merged = mergeMessagesWithStreamEvents(cached, events);

  assert.equal(merged.added, 0);
  assert.equal(merged.replaced, 1);
  assert.equal(merged.messages.length, 1);
  assert.equal(merged.messages[0].text, fullText);
  assert.equal(merged.messages[0].streamEventId, 'claude-jsonl:1:user');
});

test('collapses a live-ring partial against the cached final turn via parentUuid (divergent timestamps)', () => {
  // The screenshot bug: the conversation-cache import lags the live stream ring during a
  // long turn, so the cache holds a PARTIAL (earlier timestamp) while the ring holds the
  // FINAL (later timestamp). They share a parentUuid — the only timestamp-independent key.
  const finalText = 'Done. Here is the full chase, end to end.\n' + 'Z'.repeat(2600);
  const cachedPartial = {
    role: 'assistant',
    text: finalText.slice(0, 900),
    timestamp: '2026-06-05T21:59:18.304Z', // cache lagged ~4s behind
    parentUuid: 'claude-row-1',
  };
  const events = [{
    type: 'assistant',
    timestamp: Date.parse('2026-06-05T21:59:22.304Z'),
    data: { text: finalText, parentUuid: 'claude-row-1' },
    eventId: 'claude-jsonl:7:assistant',
  }];

  const merged = mergeMessagesWithStreamEvents([cachedPartial], events);
  assert.equal(merged.messages.length, 1, 'partial + final collapse to one turn');
  assert.equal(merged.replaced, 1);
  assert.equal(merged.messages[0].text, finalText, 'the longer (final) text wins');
});

test('collapses a SUB-512 partial against its final turn when they share a parentUuid', () => {
  // A short partial is not a >=512 prefix, so the prefix gate cannot help — only the
  // shared parentUuid identifies them as the same provider row.
  const finalText = 'A'.repeat(2000);
  const merged = mergeMessagesWithStreamEvents(
    [{ role: 'assistant', text: 'A'.repeat(300), timestamp: '2026-06-05T21:59:18.304Z', parentUuid: 'row-9' }],
    [{ type: 'assistant', timestamp: Date.parse('2026-06-05T21:59:22.304Z'), data: { text: finalText, parentUuid: 'row-9' } }]
  );
  assert.equal(merged.messages.length, 1);
  assert.equal(merged.messages[0].text, finalText);
});

test('content-hash collapses an exact-duplicate long turn with no shared parentUuid/timestamp', () => {
  // Provider-side hazards (stream-json duplicate rows, non-streaming fallback re-bundling,
  // session resume rewriting history) can emit the SAME text with fresh uuids + timestamps.
  const dup = 'The exact same long assistant answer. ' + 'Q'.repeat(400);
  const merged = mergeMessagesWithStreamEvents(
    [{ role: 'assistant', text: dup, timestamp: '2026-06-05T10:00:00.000Z', parentUuid: 'uuid-A' }],
    [{ type: 'assistant', timestamp: Date.parse('2026-06-05T10:05:00.000Z'), data: { text: dup, parentUuid: 'uuid-B' } }]
  );
  assert.equal(merged.messages.length, 1, 'identical long text collapses across different uuids/timestamps');
});

// --- image-token dedup divergence (the "duplicate user prompt / no response yet" bug) ---
//
// Same user turn, two copies that diverge ONLY by their `[Image #N]` tokens: the structured
// row store renders the image content block as a per-message label ("[Image #5] [Image #1]")
// while the live stream-ring copy keeps the raw session-accumulated prompt text ("[Image #5]")
// and has no parentUuid. Same role + exact millisecond timestamp = the same turn. Before the
// fix these failed to collapse (provider key one-sided, content key <200, prefix gate <512),
// so the prompt rendered twice and the duplicate showed "no response yet".
const TS = '2026-05-04T09:15:00.000Z';
const ROW_TEXT = "the report still shows the stale rows [Image #6] let's review them together first [Image #1]";
const RAW_TEXT = "the report still shows the stale rows [Image #6] let's review them together first";

test('durable tail: image-token-divergent copies of one user turn collapse to a single turn', () => {
  const base = [
    { role: 'user', parentUuid: 'bfc', text: ROW_TEXT, timestamp: TS },
    { role: 'assistant', parentUuid: 'a1', text: 'Let me walk through the plan before changing anything.', timestamp: '2026-06-13T21:53:10.255Z' },
  ];
  const tail = [
    { role: 'user', text: RAW_TEXT, timestamp: TS }, // raw stream-ring copy, no parentUuid
  ];
  const merged = mergeMessageTail(base, tail);
  const users = merged.messages.filter((m) => m.role === 'user');
  assert.equal(users.length, 1, 'the duplicated user turn collapses to one');
  assert.equal(merged.added, 0, 'the raw stream copy is not added as a new turn');
  assert.ok(merged.messages.some((m) => m.role === 'assistant'), 'assistant response retained');
  // The richer row-store copy (with its image label) is what survives.
  assert.equal(users[0].text, ROW_TEXT, 'keeps the richer copy');
});

test('stream tail: image-token-divergent copy of one user turn does not duplicate', () => {
  const base = [{ role: 'user', parentUuid: 'bfc', text: ROW_TEXT, timestamp: TS }];
  const merged = mergeMessagesWithStreamEvents(
    base,
    [{ type: 'user', timestamp: Date.parse(TS), data: { text: RAW_TEXT } }]
  );
  assert.equal(merged.messages.filter((m) => m.role === 'user').length, 1, 'no duplicate from the stream ring');
});

test('image-token-divergent prompts at DIFFERENT timestamps stay distinct (no false merge)', () => {
  const base = [{ role: 'user', text: 'look at this screenshot [Image #1]', timestamp: '2026-06-13T10:00:00.000Z' }];
  const tail = [{ role: 'user', text: 'look at this screenshot [Image #2]', timestamp: '2026-06-13T10:05:00.000Z' }];
  const merged = mergeMessageTail(base, tail);
  assert.equal(merged.messages.filter((m) => m.role === 'user').length, 2, 'different timestamps → two turns');
});

test('image-only user messages are not collapsed into an unrelated turn', () => {
  // Two image-only prompts (normalized text empty) at different timestamps must stay separate.
  const base = [{ role: 'user', text: '[Image #1]', timestamp: '2026-06-13T10:00:00.000Z' }];
  const tail = [{ role: 'user', text: '[Image #7]', timestamp: '2026-06-13T10:09:00.000Z' }];
  const merged = mergeMessageTail(base, tail);
  assert.equal(merged.messages.filter((m) => m.role === 'user').length, 2, 'image-only prompts not cross-collapsed');
});

test('does NOT collapse two genuinely different long turns that share no real key', () => {
  const merged = mergeMessagesWithStreamEvents(
    [{ role: 'assistant', text: 'A'.repeat(900), timestamp: '2026-06-05T10:00:00.000Z', parentUuid: 'P1' }],
    [{ type: 'assistant', timestamp: Date.parse('2026-06-05T10:05:00.000Z'), data: { text: 'B'.repeat(900), parentUuid: 'P2' } }]
  );
  assert.equal(merged.messages.length, 2, 'different parentUuid + different text stays two turns');
});

test('does NOT collapse a legitimately-repeated short turn (identical text, different timestamps)', () => {
  const merged = mergeMessagesWithStreamEvents(
    [{ role: 'user', text: 'yes', timestamp: '2026-06-05T10:00:00.000Z' }],
    [{ type: 'user', timestamp: Date.parse('2026-06-05T10:05:00.000Z'), data: { text: 'yes', parentUuid: 'u2' } }]
  );
  assert.equal(merged.messages.length, 2, 'short repeats below the content-identity floor stay distinct');
});

test('passes through system base messages when stream events exist (structured rows survive a hot tail)', () => {
  const cached = [
    { role: 'user', text: 'Run the tests', timestamp: '2026-06-09T10:00:00.000Z' },
    {
      role: 'system',
      text: '[Tool: Bash]',
      timestamp: '2026-06-09T10:00:05.000Z',
      metadata: { v: 1, kind: 'tool_call', tool: 'Bash', callId: 'toolu_1' },
    },
    {
      role: 'system',
      text: '[Tool result: Bash]\nall green',
      timestamp: '2026-06-09T10:00:09.000Z',
      metadata: { v: 1, kind: 'tool_result', callId: 'toolu_1' },
    },
    { role: 'assistant', text: 'Tests pass.', timestamp: '2026-06-09T10:00:12.000Z' },
  ];
  const events = [
    {
      type: 'assistant',
      timestamp: Date.parse('2026-06-09T10:00:20.000Z'),
      data: { text: 'Anything else?' },
      eventId: 'agent:9:assistant',
    },
  ];

  const merged = mergeMessagesWithStreamEvents(cached, events);

  assert.deepEqual(merged.messages.map(m => m.text), [
    'Run the tests',
    '[Tool: Bash]',
    '[Tool result: Bash]\nall green',
    'Tests pass.',
    'Anything else?',
  ]);
  assert.equal(merged.messages[1].metadata.kind, 'tool_call', 'metadata survives the merge');
  assert.equal(merged.added, 1);
});

test('system messages never come FROM the stream ring (stream side stays user/assistant-only)', () => {
  const merged = mergeMessagesWithStreamEvents(
    [],
    [{ type: 'system', role: 'system', timestamp: Date.parse('2026-06-09T10:00:00.000Z'), data: { text: '[Tool: Bash]' } }]
  );
  assert.equal(merged.messages.length, 0);
  assert.equal(merged.added, 0);
});

test('exact-duplicate system base rows still dedup by role+timestamp+text', () => {
  const row = {
    role: 'system',
    text: '[Tool: Bash]',
    timestamp: '2026-06-09T10:00:05.000Z',
    metadata: { v: 1, kind: 'tool_call', callId: 'toolu_1' },
  };
  const merged = mergeMessagesWithStreamEvents(
    [row, { ...row }],
    [{ type: 'user', timestamp: Date.parse('2026-06-09T10:01:00.000Z'), data: { text: 'next' } }]
  );
  assert.deepEqual(merged.messages.map(m => m.text), ['[Tool: Bash]', 'next']);
});

test('mergeMessagesWithStreamEvents keeps same-timestamp turns when text is unrelated', () => {
  const timestamp = '2026-05-30T17:46:07.178Z';
  const cachedText = 'A'.repeat(900);
  const streamText = 'B'.repeat(900);

  const merged = mergeMessagesWithStreamEvents(
    [{ role: 'user', text: cachedText, timestamp }],
    [{
      type: 'user',
      timestamp: Date.parse(timestamp),
      data: { text: streamText },
      eventId: 'claude-jsonl:2:user',
    }]
  );

  assert.equal(merged.added, 1);
  assert.equal(merged.replaced, 0);
  assert.deepEqual(merged.messages.map((message) => message.text), [cachedText, streamText]);
});

test('mergeMessageTail surfaces a newer durable JSONL turn the row store missed, deduping overlap', () => {
  // Base = stale row-store page (missing the newest turn). Tail = bounded JSONL
  // parse that overlaps the base AND extends past it with the final answer.
  const base = [
    { role: 'user', text: 'Do the work please.', timestamp: '2026-06-13T10:00:00.000Z', parentUuid: 'u1' },
    { role: 'assistant', text: 'On it.', timestamp: '2026-06-13T10:00:05.000Z', parentUuid: 'a1' },
    { role: 'system', text: '[Tool result] base tool output', timestamp: '2026-06-13T10:00:06.000Z' },
  ];
  const tail = [
    // overlap with base (must dedup, not duplicate)
    { role: 'assistant', text: 'On it.', timestamp: '2026-06-13T10:00:05.000Z', parentUuid: 'a1' },
    // tail-only tool row → dropped (tool/system never merged FROM a tail)
    { role: 'system', text: '[Tool: Bash]', timestamp: '2026-06-13T10:00:30.000Z', metadata: { v: 1, kind: 'tool_call' } },
    // the genuinely-new final answer → must appear
    { role: 'assistant', text: 'All done — here is the final summary you were missing.', timestamp: '2026-06-13T10:00:40.000Z', parentUuid: 'a2' },
  ];
  const merged = mergeMessageTail(base, tail);
  const texts = merged.messages.map((m) => m.text);
  assert.equal(merged.added, 1, 'only the one genuinely-new assistant turn is added');
  assert.equal(texts.filter((t) => t === 'On it.').length, 1, 'overlapping turn is not duplicated');
  assert.ok(texts.includes('All done — here is the final summary you were missing.'), 'final answer surfaces');
  assert.ok(texts.includes('[Tool result] base tool output'), 'base system rows pass through');
  assert.ok(!texts.includes('[Tool: Bash]'), 'tool rows are not merged from the tail');
});
