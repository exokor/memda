'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  assertProviderMessages,
  assertToolPairing,
  assertWireMessages,
  guardProviderFactory,
  toWireMessages,
  withProviderMessageGuard,
} = require('../llm/message-guard');
const client = require('../llm/client');
const providerRegistry = require('../llm/registry');
const { applyPostCompactionGrounding } = require('../coding/compaction-service');
const { inputItemToMessage } = require('../coding/input-queue');
const { withUsageAccounting, withUsageContext, getUsageContext } = require('../llm/usage-accounting');

const WIRE_MESSAGE_KEYS = new Set(['role', 'content']);
const WIRE_BLOCK_KEYS = new Set([
  'type', 'text', 'tool_use_id', 'id', 'name', 'input', 'content', 'is_error',
  'source', 'cache_control', 'thinking', 'signature',
  'data',
]);

const legacyUsageReceipt = (rows) => ({ inserted: rows.length, duplicates: 0, conflicts: [] });

function assertStrictWireMessages(messages) {
  assert.ok(Array.isArray(messages));
  for (const message of messages) {
    assert.ok(Object.keys(message).every((key) => WIRE_MESSAGE_KEYS.has(key)), JSON.stringify(message));
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      assert.ok(Object.keys(block).every((key) => WIRE_BLOCK_KEYS.has(key)), JSON.stringify(block));
      if (block.type === 'tool_use') {
        assert.ok(typeof block.id === 'string' && block.id.length > 0);
        assert.ok(typeof block.name === 'string' && block.name.length > 0);
        assert.ok(block.input && typeof block.input === 'object' && !Array.isArray(block.input));
      } else if (block.type === 'tool_result') {
        assert.ok(typeof block.tool_use_id === 'string' && block.tool_use_id.length > 0);
        assert.ok(Object.prototype.hasOwnProperty.call(block, 'content'));
      } else if (block.type === 'text') {
        assert.ok(typeof block.text === 'string' && block.text.length > 0);
      } else if (block.type === 'thinking') {
        assert.ok(typeof block.thinking === 'string' && block.thinking.length > 0);
      } else if (block.type === 'reasoning') {
        assert.ok(
          (typeof block.text === 'string' && block.text.length > 0)
          || (typeof block.content === 'string' && block.content.length > 0),
        );
      } else if (block.type === 'image' || block.type === 'document' || block.type === 'audio') {
        assert.ok(block.source && typeof block.source === 'object' && !Array.isArray(block.source));
      }
    }
  }
}

test('assertProviderMessages rejects empty provider payloads with a local invariant error', () => {
  assert.throws(
    () => assertProviderMessages([], { provider: 'anthropic', model: 'claude-opus-4-7' }),
    (err) => {
      assert.equal(err.code, 'MEMDA_EMPTY_PROVIDER_MESSAGES');
      assert.equal(err.status, 400);
      assert.equal(err.providerError.type, 'request_invariant');
      assert.equal(err.providerError.provider, 'anthropic');
      return true;
    }
  );
});

test('withProviderMessageGuard blocks chat before the underlying provider is called', async () => {
  let called = false;
  const guarded = withProviderMessageGuard({
    type: 'deepseek',
    async chat() {
      called = true;
      return { content: 'unreachable' };
    },
  });

  await assert.rejects(
    () => guarded.chat({ model: 'deepseek-v4-pro', messages: [] }),
    /messages must contain at least one non-empty chat message/
  );
  assert.equal(called, false);
});

test('withProviderMessageGuard allows normal chat payloads', async () => {
  let seenMessages = null;
  const guarded = withProviderMessageGuard({
    type: 'openai',
    async chat(opts) {
      seenMessages = opts.messages;
      return { content: 'ok' };
    },
  });

  const response = await guarded.chat({
    model: 'gpt-5.5',
    messages: [{ role: 'user', content: 'hello' }],
  });

  assert.equal(response.content, 'ok');
  assert.deepEqual(seenMessages, [{ role: 'user', content: 'hello' }]);
});

test('Anthropic wire replay uses native provider history while other providers use portable content', () => {
  const message = {
    role: 'assistant',
    content: [
      { type: 'text', text: 'portable answer' },
      { type: 'tool_use', id: 'tool-1', name: 'read_file', input: { path: 'README.md' } },
    ],
    _memdaProviderHistory: {
      provider: 'anthropic',
      content: [
        { type: 'thinking', thinking: 'private', signature: 'signed' },
        { type: 'text', text: 'portable answer' },
        { type: 'tool_use', id: 'tool-1', name: 'read_file', input: { path: 'README.md' } },
      ],
    },
  };

  assert.deepEqual(toWireMessages([message], { provider: 'anthropic' }), [{
    role: 'assistant',
    content: message._memdaProviderHistory.content,
  }]);
  assert.deepEqual(toWireMessages([message], { provider: 'openai' }), [{
    role: 'assistant',
    content: message.content,
  }]);
});

test('Anthropic wire replay repairs persisted empty thinking without discarding tool use', () => {
  const message = {
    role: 'assistant',
    content: [
      { type: 'tool_use', id: 'tool-1', name: 'run_shell', input: { command: 'pwd' } },
    ],
    _memdaProviderHistory: {
      provider: 'anthropic',
      content: [
        { type: 'thinking', thinking: '', signature: 'signature-without-thinking' },
        { type: 'tool_use', id: 'tool-1', name: 'run_shell', input: { command: 'pwd' } },
      ],
    },
  };
  const before = structuredClone(message);

  assert.deepEqual(toWireMessages([message], { provider: 'anthropic' }), [{
    role: 'assistant',
    content: [
      { type: 'tool_use', id: 'tool-1', name: 'run_shell', input: { command: 'pwd' } },
    ],
  }]);
  assert.deepEqual(message, before);
});

test('Anthropic wire replay preserves malformed tool use for the typed strict guard', async () => {
  let called = false;
  const guarded = withProviderMessageGuard({
    type: 'anthropic',
    async chat() { called = true; return { content: 'unreachable' }; },
  });
  const message = {
    role: 'assistant',
    content: [{ type: 'tool_use', id: '', name: 'run_shell', input: [] }],
    _memdaProviderHistory: {
      provider: 'anthropic',
      content: [
        { type: 'thinking', thinking: '', signature: 'signature-only' },
        { type: 'tool_use', id: '', name: 'run_shell', input: [] },
      ],
    },
  };
  const before = structuredClone(message);

  await assert.rejects(
    () => guarded.chat({ model: 'claude-test', messages: [message] }),
    (error) => {
      assert.equal(error.code, 'MEMDA_REPLAY_REQUEST_INVARIANT');
      assert.equal(error.providerError.type, 'request_invariant');
      assert.equal(error.replayInvariant.code, 'ANTHROPIC_TOOL_USE_ID_REQUIRED');
      assert.equal(error.replayInvariant.path, 'content[0].id');
      return true;
    },
  );
  assert.equal(called, false);
  assert.deepEqual(message, before);
});

test('Anthropic provider guard rejects native history that omits a canonical action', async () => {
  let called = false;
  const guarded = withProviderMessageGuard({
    type: 'anthropic',
    async chat() { called = true; return { content: 'unreachable' }; },
  });
  const message = {
    role: 'assistant',
    content: [
      { type: 'text', text: 'portable answer' },
      { type: 'tool_use', id: 'tool-1', name: 'read_file', input: { path: 'README.md' } },
    ],
    _memdaProviderHistory: {
      provider: 'anthropic',
      content: [{ type: 'text', text: 'portable answer' }],
    },
  };
  const before = structuredClone(message);

  await assert.rejects(
    () => guarded.chat({ model: 'claude-test', messages: [message] }),
    (error) => error.code === 'MEMDA_REPLAY_REQUEST_INVARIANT'
      && error.providerError?.type === 'request_invariant'
      && error.replayInvariant?.code === 'ANTHROPIC_CANONICAL_TOOL_USE_MISSING',
  );
  assert.equal(called, false);
  assert.deepEqual(message, before);
});

test('Anthropic provider guard rejects native history that omits canonical media', async () => {
  let called = false;
  const guarded = withProviderMessageGuard({
    type: 'anthropic',
    async chat() { called = true; return { content: 'unreachable' }; },
  });
  const image = { type: 'image', source: { type: 'url', url: 'https://example.invalid/image.png' } };
  const message = {
    role: 'assistant',
    content: [image],
    _memdaProviderHistory: { provider: 'anthropic', content: [{ type: 'text', text: 'native' }] },
  };

  await assert.rejects(
    () => guarded.chat({ model: 'claude-test', messages: [message] }),
    (error) => error.providerError?.type === 'request_invariant'
      && error.replayInvariant?.code === 'ANTHROPIC_CANONICAL_MEDIA_MISSING',
  );
  assert.equal(called, false);
});

test('same-provider native history requires a registered replay codec', async () => {
  let called = false;
  const guarded = withProviderMessageGuard({
    type: 'provider-without-replay-codec',
    async chat() { called = true; return { content: 'unreachable' }; },
  });

  await assert.rejects(
    () => guarded.chat({
      messages: [{
        role: 'assistant',
        content: 'portable answer',
        _memdaProviderHistory: {
          provider: 'provider-without-replay-codec',
          content: [{ type: 'text', text: 'claimed native answer' }],
        },
      }],
    }),
    (error) => error.code === 'MEMDA_UNSUPPORTED_REPLAY_ARTIFACT'
      && error.providerError?.type === 'request_invariant',
  );
  assert.equal(called, false);
});

test('native history still requires its replay codec when wire sanitizing is disabled', { concurrency: false }, async () => {
  const previous = process.env.MEMDA_WIRE_SANITIZE;
  process.env.MEMDA_WIRE_SANITIZE = '0';
  let called = false;
  try {
    const guarded = withProviderMessageGuard({
      type: 'provider-without-replay-codec-disabled-sanitize',
      async chat() { called = true; return { content: 'unreachable' }; },
    });
    await assert.rejects(
      () => guarded.chat({
        messages: [{
          role: 'assistant',
          content: 'portable answer',
          _memdaProviderHistory: {
            provider: 'provider-without-replay-codec-disabled-sanitize',
            content: [{ type: 'text', text: 'claimed native answer' }],
          },
        }],
      }),
      (error) => error.code === 'MEMDA_UNSUPPORTED_REPLAY_ARTIFACT'
        && error.providerError?.type === 'request_invariant',
    );
  } finally {
    if (previous === undefined) delete process.env.MEMDA_WIRE_SANITIZE;
    else process.env.MEMDA_WIRE_SANITIZE = previous;
  }
  assert.equal(called, false);
});

test('same-provider native claims with missing or non-array content fail before provider calls', async () => {
  for (const nativeHistory of [
    { provider: 'anthropic' },
    { provider: 'anthropic', content: 'not-an-array' },
  ]) {
    let called = false;
    const guarded = withProviderMessageGuard({
      type: 'anthropic',
      async chat() { called = true; return { content: 'unreachable' }; },
    });

    await assert.rejects(
      () => guarded.chat({
        model: 'claude-test',
        messages: [{
          role: 'assistant',
          content: 'portable answer',
          _memdaProviderHistory: nativeHistory,
        }],
      }),
      (error) => error.code === 'MEMDA_REPLAY_REQUEST_INVARIANT'
        && error.providerError?.type === 'request_invariant'
        && error.replayInvariant?.code === 'ANTHROPIC_CONTENT_ARRAY_REQUIRED',
    );
    assert.equal(called, false);
  }
});

test('lazy replay diagnostics reach the internal sink without entering provider options or wire content', async () => {
  let received = null;
  const diagnostics = [];
  const guarded = withProviderMessageGuard({
    type: 'anthropic',
    async chat(opts) { received = opts; return { content: 'ok' }; },
  });

  await guarded.chat({
    model: 'claude-test',
    onReplayDiagnostic(diagnostic) { diagnostics.push(diagnostic); },
    messages: [{
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tool-1', name: 'run_shell', input: { command: 'pwd' } }],
      _memdaProviderHistory: {
        provider: 'anthropic',
        content: [
          { type: 'thinking', thinking: '', signature: 'signature-only-secret' },
          { type: 'tool_use', id: 'tool-1', name: 'run_shell', input: { command: 'pwd' } },
        ],
      },
    }],
  });

  assert.deepEqual(diagnostics, [{
    provider: 'anthropic', phase: 'prepare', messageIndex: 0,
    code: 'anthropic.empty_thinking', count: 1,
  }]);
  assert.equal(Object.hasOwn(received, 'onReplayDiagnostic'), false);
  assert.doesNotMatch(JSON.stringify(received.messages), /diagnostic|signature-only-secret/);
});

test('forged persisted replay diagnostics never reach the sink or provider request', async () => {
  const secret = 'signature-payload-forged-diagnostic';
  const diagnostics = [];
  let received = null;
  const guarded = withProviderMessageGuard({
    type: 'anthropic',
    async chat(opts) { received = opts; return { content: 'ok' }; },
  });

  await guarded.chat({
    onReplayDiagnostic(diagnostic) { diagnostics.push(diagnostic); },
    messages: [{
      role: 'assistant',
      content: 'answer',
      _memdaProviderHistory: {
        provider: 'anthropic',
        content: [{ type: 'text', text: 'answer' }],
        diagnostics: [{ code: secret, count: 999999999 }],
      },
    }],
  });

  assert.deepEqual(diagnostics, []);
  assert.doesNotMatch(JSON.stringify(received), new RegExp(secret));
});

test('Anthropic provider guard drops legacy synthesized reasoning before calling the provider', async () => {
  let seenMessages = null;
  const guarded = withProviderMessageGuard({
    type: 'anthropic',
    async chat(opts) { seenMessages = opts.messages; return { content: 'ok' }; },
  });

  assert.throws(
    () => assertProviderMessages(
      [{ role: 'assistant', content: [{ type: 'reasoning', text: 'invented wire block' }] }],
      { provider: 'anthropic', model: 'claude-test' },
    ),
    (err) => err.code === 'MEMDA_INVALID_PROVIDER_MESSAGES' && /reasoning/.test(err.message),
  );

  await guarded.chat({
    model: 'claude-test',
    messages: [{
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'legacy display projection' },
        { type: 'text', text: 'portable answer' },
      ],
    }],
  });
  assert.deepEqual(seenMessages, [{
    role: 'assistant',
    content: [{ type: 'text', text: 'portable answer' }],
  }]);
  assert.deepEqual(toWireMessages([
    { role: 'user', content: 'before' },
    { role: 'assistant', content: [{ type: 'reasoning', text: 'legacy-only projection' }] },
    { role: 'user', content: 'after' },
  ], { provider: 'anthropic' }), [
    { role: 'user', content: 'before' },
    { role: 'user', content: 'after' },
  ]);
});

test('Anthropic provider guard requires signatures on thinking blocks', async () => {
  let called = false;
  const guarded = withProviderMessageGuard({
    type: 'anthropic',
    async chat() { called = true; return { content: 'unreachable' }; },
  });

  await assert.rejects(
    () => guarded.chat({
      model: 'claude-test',
      messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'unsigned' }] }],
    }),
    (err) => err.code === 'MEMDA_INVALID_PROVIDER_MESSAGES' && /signature/.test(err.message),
  );
  assert.equal(called, false);
});

test('Anthropic provider guard accepts redacted thinking as opaque native replay state', async () => {
  let seenMessages = null;
  const guarded = withProviderMessageGuard({
    type: 'anthropic',
    async chat(opts) { seenMessages = opts.messages; return { content: 'ok' }; },
  });

  await guarded.chat({
    model: 'claude-test',
    messages: [{ role: 'assistant', content: [{ type: 'redacted_thinking', data: 'opaque' }] }],
  });
  assert.deepEqual(seenMessages, [{
    role: 'assistant',
    content: [{ type: 'redacted_thinking', data: 'opaque' }],
  }]);
});

test('createClient returns providers guarded at the factory boundary', async () => {
  const provider = client.createClient('openai', { apiKey: 'sk-fake-test' });

  await assert.rejects(
    () => provider.chat({ model: 'gpt-5.5', messages: [] }),
    (err) => {
      assert.equal(err.code, 'MEMDA_EMPTY_PROVIDER_MESSAGES');
      return true;
    }
  );
});

test('assertToolPairing throws MEMDA_UNPAIRED_TOOL_BLOCKS when a tool_use is not answered in the immediately following message', () => {
  const messages = [
    { role: 'user', content: 'do the thing' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'X1', name: 'run_shell', input: {} }] },
    { role: 'assistant', content: [{ type: 'text', text: 'also' }, { type: 'tool_use', id: 'X2', name: 'run_shell', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'X2', content: 'ok' }] },
  ];
  assert.throws(
    () => assertToolPairing(messages, { provider: 'anthropic', model: 'claude-opus-4-7', strict: true }),
    (err) => {
      assert.equal(err.code, 'MEMDA_UNPAIRED_TOOL_BLOCKS');
      assert.equal(err.status, 400);
      assert.equal(err.providerError.type, 'request_invariant');
      assert.equal(err.providerError.provider, 'anthropic');
      assert.match(err.providerError.message, /invalid tool-call sequence/);
      assert.match(err.message, /messages\[1\]\.content\[0\]/);
      return true;
    }
  );
});

test('assertToolPairing throws when a tool_result references a missing tool_use', () => {
  const messages = [
    { role: 'user', content: 'start' },
    { role: 'assistant', content: 'thinking' },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ghost', content: 'nope' }] },
  ];
  assert.throws(
    () => assertToolPairing(messages, { provider: 'anthropic', strict: true }),
    (err) => {
      assert.equal(err.code, 'MEMDA_UNPAIRED_TOOL_BLOCKS');
      assert.match(err.message, /messages\[2\]\.content\[0\]/);
      return true;
    }
  );
});

test('assertToolPairing names the exact unpaired block when one of several tool calls is unanswered', () => {
  const messages = [
    { role: 'user', content: 'start' },
    { role: 'assistant', content: [
      { type: 'tool_use', id: 'paired', name: 'read_file', input: {} },
      { type: 'tool_use', id: 'missing', name: 'run_shell', input: {} },
    ] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'paired', content: 'ok' }] },
  ];

  assert.throws(
    () => assertToolPairing(messages, { provider: 'anthropic', strict: true }),
    (err) => {
      assert.equal(err.code, 'MEMDA_UNPAIRED_TOOL_BLOCKS');
      assert.match(err.message, /messages\[1\]\.content\[1\]/);
      assert.match(err.message, /tool_use missing/);
      return true;
    },
  );
});

test('assertToolPairing passes a well-formed, adjacency-correct payload', () => {
  const messages = [
    { role: 'user', content: 'start' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'W1', name: 'run_shell', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'W1', content: 'ok' }] },
    { role: 'assistant', content: 'done' },
  ];
  assert.doesNotThrow(() => assertToolPairing(messages, { provider: 'anthropic' }));
});

test('assertToolPairing repairs a missing result by default and strict mode still throws', () => {
  const messages = [
    { role: 'user', content: 'start' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'missing', name: 'run_shell', input: {} }] },
  ];

  assert.throws(
    () => assertToolPairing(structuredClone(messages), { provider: 'anthropic', strict: true }),
    (err) => err.code === 'MEMDA_UNPAIRED_TOOL_BLOCKS',
  );

  const original = structuredClone(messages);
  const repaired = assertToolPairing(messages, { provider: 'anthropic' });
  assert.notStrictEqual(repaired, messages, 'repair uses a provider-request clone');
  assert.deepEqual(messages, original, 'orchestrator-owned history is not mutated');
  assert.deepEqual(repaired[2], {
    role: 'user',
    content: [{
      type: 'tool_result',
      tool_use_id: 'missing',
      is_error: true,
      content: '[result lost — interrupted or compacted]',
    }],
  });
  assert.doesNotThrow(() => assertToolPairing(repaired, { provider: 'anthropic', strict: true }));
});

test('assertToolPairing drops orphan results and preserves an interleaved real result', () => {
  const misplaced = { type: 'tool_result', tool_use_id: 'moved', content: 'real audit evidence' };
  const messages = [
    { role: 'user', content: 'start' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'moved', name: 'read_file', input: {} }] },
    { role: 'assistant', content: 'I continued too soon' },
    { role: 'user', content: [
      misplaced,
      { type: 'tool_result', tool_use_id: 'ghost', content: 'orphan' },
      { type: 'text', text: 'keep this note' },
    ] },
  ];

  const original = structuredClone(messages);
  const repaired = assertToolPairing(messages, { provider: 'anthropic' });
  assert.deepEqual(messages, original, 'repair does not mutate the caller history');
  assert.equal(repaired[2].role, 'user');
  assert.deepEqual(repaired[2].content, [misplaced], 'the original result payload is moved, not replaced');
  assert.doesNotMatch(JSON.stringify(repaired), /ghost|orphan/);
  assert.match(JSON.stringify(repaired), /keep this note/);
  assert.doesNotThrow(() => assertToolPairing(repaired, { provider: 'anthropic', strict: true }));
});

test('withProviderMessageGuard repairs an unpaired clone before the provider is called', async () => {
  let seenMessages = null;
  const guarded = withProviderMessageGuard({
    type: 'anthropic',
    async chat(opts) {
      seenMessages = opts.messages;
      return { content: 'recovered' };
    },
  });
  const history = [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'T1', name: 'run_shell', input: {} }] },
  ];

  const response = await guarded.chat({ model: 'claude-opus-4-7', messages: history });
  assert.equal(response.content, 'recovered');
  assert.equal(seenMessages[2].content[0].tool_use_id, 'T1');
  assert.equal(history.length, 2, 'history remains unchanged');
});

test('MEMDA_PAIR_REPAIR=off preserves strict throw behavior', { concurrency: false }, async () => {
  const previous = process.env.MEMDA_PAIR_REPAIR;
  process.env.MEMDA_PAIR_REPAIR = 'off';
  try {
    const messages = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'T1', name: 'run_shell', input: {} }] },
    ];
    assert.throws(
      () => assertToolPairing(messages, { provider: 'anthropic' }),
      (err) => err.code === 'MEMDA_UNPAIRED_TOOL_BLOCKS',
    );
  } finally {
    if (previous === undefined) delete process.env.MEMDA_PAIR_REPAIR;
    else process.env.MEMDA_PAIR_REPAIR = previous;
  }
});

test('wire sanitizer kill switch repairs a clone without dropping internal keys', { concurrency: false }, async () => {
  const previousWire = process.env.MEMDA_WIRE_SANITIZE;
  const previousPair = process.env.MEMDA_PAIR_REPAIR;
  process.env.MEMDA_WIRE_SANITIZE = '0';
  delete process.env.MEMDA_PAIR_REPAIR;
  try {
    let seen = null;
    const guarded = withProviderMessageGuard({
      type: 'anthropic',
      async chat(opts) { seen = opts.messages; return { content: 'ok' }; },
    });
    const history = [
      { role: 'user', content: 'go', _memdaSynthetic: 'audit-marker' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'T1', name: 'run_shell', input: {} }] },
    ];
    await guarded.chat({ messages: history });
    assert.equal(seen[0]._memdaSynthetic, 'audit-marker');
    assert.equal(seen[2].content[0].tool_use_id, 'T1');
    assert.equal(history.length, 2);
  } finally {
    if (previousWire === undefined) delete process.env.MEMDA_WIRE_SANITIZE;
    else process.env.MEMDA_WIRE_SANITIZE = previousWire;
    if (previousPair === undefined) delete process.env.MEMDA_PAIR_REPAIR;
    else process.env.MEMDA_PAIR_REPAIR = previousPair;
  }
});

test('toWireMessages strips arbitrary message and content-block keys without mutating history', () => {
  const source = [{
    role: 'user',
    content: [{
      type: 'text',
      text: 'continue',
      cache_control: { type: 'ephemeral' },
      _memdaBlockMarker: 'internal',
      arbitrary: true,
    }],
    _memdaSynthetic: 'post_compaction_grounding',
    _memdaSource: 'steering',
    _memdaQueuedAt: 123,
    futureInternalKey: { retainedOnlyInHistory: true },
  }];

  const wire = toWireMessages(source);

  assert.deepEqual(wire, [{
    role: 'user',
    content: [{
      type: 'text',
      text: 'continue',
      cache_control: { type: 'ephemeral' },
    }],
  }]);
  assert.notStrictEqual(wire, source);
  assert.notStrictEqual(wire[0], source[0]);
  assert.notStrictEqual(wire[0].content, source[0].content);
  assert.notStrictEqual(wire[0].content[0], source[0].content[0]);
  assert.equal(source[0]._memdaSynthetic, 'post_compaction_grounding');
  assert.equal(source[0].content[0]._memdaBlockMarker, 'internal');
});

test('toWireMessages retains exactly the provider content-block field contract', () => {
  const input = { command: 'pwd' };
  const source = { type: 'base64', media_type: 'image/png', data: 'AA==' };
  const cacheControl = { type: 'ephemeral' };
  const block = {
    type: 'tool_use',
    text: 'text',
    tool_use_id: 'result-1',
    id: 'tool-1',
    name: 'run_shell',
    input,
    content: 'result',
    is_error: false,
    source,
    cache_control: cacheControl,
    thinking: 'reasoning',
    signature: 'signature',
    unknown: 'strip me',
  };

  const [message] = toWireMessages([{ role: 'assistant', content: [block], marker: true }]);

  assert.deepEqual(Object.keys(message), ['role', 'content']);
  assert.deepEqual(Object.keys(message.content[0]), [
    'type', 'text', 'tool_use_id', 'id', 'name', 'input', 'content', 'is_error',
    'source', 'cache_control', 'thinking', 'signature',
  ]);
  assert.strictEqual(message.content[0].input, input, 'sanitizer is a shallow copy');
  assert.strictEqual(message.content[0].source, source, 'sanitizer is a shallow copy');
  assert.strictEqual(message.content[0].cache_control, cacheControl, 'sanitizer is a shallow copy');
});

test('withProviderMessageGuard sends cloned sanitized options to chat and chatStream', async () => {
  const received = [];
  const provider = {
    type: 'anthropic',
    async chat(opts) {
      received.push({ method: 'chat', opts });
      return { content: 'ok' };
    },
    async *chatStream(opts) {
      received.push({ method: 'chatStream', opts });
      yield { type: 'text', text: 'ok' };
    },
  };
  const guarded = withProviderMessageGuard(provider);
  const chatOpts = {
    model: 'claude-opus-4-7',
    requestMarker: 'keep option',
    messages: [{ role: 'user', content: 'hello', _memdaSynthetic: true }],
  };
  const streamOpts = {
    model: 'claude-opus-4-7',
    requestMarker: 'keep stream option',
    messages: [{
      role: 'user',
      content: [{ type: 'text', text: 'stream', _memdaSource: 'queue' }],
      _memdaQueuedAt: 456,
    }],
  };

  await guarded.chat(chatOpts);
  const chunks = [];
  for await (const chunk of guarded.chatStream(streamOpts)) chunks.push(chunk);

  assert.deepEqual(chunks, [{ type: 'text', text: 'ok' }]);
  assert.notStrictEqual(received[0].opts, chatOpts);
  assert.notStrictEqual(received[1].opts, streamOpts);
  assert.deepEqual(received[0].opts, {
    ...chatOpts,
    messages: [{ role: 'user', content: 'hello' }],
  });
  assert.deepEqual(received[1].opts, {
    ...streamOpts,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'stream' }] }],
  });
  assert.equal(chatOpts.messages[0]._memdaSynthetic, true);
  assert.equal(streamOpts.messages[0]._memdaQueuedAt, 456);
  assert.equal(streamOpts.messages[0].content[0]._memdaSource, 'queue');
});

test('usage accounting records one intent and one final revision without provider payloads', async () => {
  const observations = [];
  const provider = withUsageAccounting({
    type: 'test-provider',
    async chat() { return { id: 'response-1', model: 'served-model', usage: { input_tokens: 3, output_tokens: 2 }, content: 'secret' }; },
  }, { recordObservations: async (rows) => { observations.push(...rows); return legacyUsageReceipt(rows); }, now: () => '2026-09-27T00:00:00.000Z', idFactory: (() => { let n = 0; return () => `attempt-${++n}`; })() });
  await withUsageContext({ sessionId: 'session-a', originPromptId: 'prompt-a', executionId: 'run-a' }, () => provider.chat({ model: 'requested-model', messages: [{ role: 'user', content: 'secret request' }] }));
  assert.equal(observations.length, 2);
  assert.equal(observations[0].attempt_id, observations[1].attempt_id);
  assert.notEqual(observations[0].id, observations[1].id);
  assert.equal(observations[1].served_model, 'served-model');
  assert.equal(observations[0].requested_model_source, 'api_request');
  assert.equal(observations[1].served_model_source, 'response_record');
  assert.equal(observations[1].response_id, 'response-1');
  assert.equal(observations[1].agent_role, 'unknown');
  assert.equal(observations[1].usage.input_total, 3);
  assert.equal(observations[1].usage.output_total, 2);
  assert.equal(JSON.stringify(observations).includes('secret'), false);
});

test('custom usage sinks retain rows after an unverified receipt and replay them before later rows', async () => {
  const received = []; let calls = 0;
  const receipt = (rows) => ({ inserted: rows.length, duplicates: 0, conflicts: [] });
  const provider = withUsageAccounting({
    type: 'test-provider',
    async chat() { return { model: 'served-model', usage: { input_tokens: 1, output_tokens: 1 } }; },
  }, { recordObservations: async (rows) => {
    calls += 1; received.push(rows.map((row) => row.status));
    return calls === 1 ? undefined : receipt(rows);
  }, diagnostic: () => {}, now: () => '2026-10-07T00:00:00.000Z', idFactory: (() => { let n = 0; return () => `receipt-${++n}`; })() });
  await provider.chat({ model: 'requested-model' });
  assert.deepEqual(received, [['started'], ['started', 'completed']], 'the retained intent is replayed first in the next complete batch');
});

test('a child usage context does not inherit its parent primary-role proof', async () => {
  const sink = async rows => ({ inserted: rows.length, duplicates: 0, conflicts: [] });
  let child;
  await withUsageContext({ session_id: 'role-session', agent_run_id: 'root-run', agent_role: 'primary', role_source: 'explicit_root_mapping', recordObservations: sink }, async () => {
    await withUsageContext({ recordObservations: sink }, async () => { child = getUsageContext(); });
    assert.equal(getUsageContext().agent_role, 'primary');
  });
  assert.equal(child.agent_role, 'subagent');
  assert.equal(child.role_source, 'explicit_parent_link');
  assert.equal(child.parent_agent_run_id, 'root-run');
  assert.notEqual(child.agent_run_id, 'root-run');
});

test('usage accounting labels configured requests separately from an explicit response model and never aliases request IDs', async () => {
  const rows = [];
  const provider = withUsageAccounting({
    type: 'test-provider', model: 'configured-model',
    async chat() { return { request_id: 'provider-request-only', model: 'response-model', usage: { input_tokens: 1, output_tokens: 1 } }; },
  }, { recordObservations: async (items) => { rows.push(...items); return legacyUsageReceipt(items); }, idFactory: (() => { let n = 0; return () => `configured-${++n}`; })() });
  await provider.chat({ client_request_id: 'client-request-id' });
  const final = rows.at(-1);
  assert.equal(final.requested_model, 'configured-model');
  assert.equal(final.requested_model_source, 'turn_configuration');
  assert.equal(final.served_model, 'response-model');
  assert.equal(final.served_model_source, 'response_record');
  assert.equal(final.provider_request_id, 'provider-request-only');
  assert.equal(final.client_request_id, 'client-request-id');
  assert.equal(final.response_id, null);
});

test('usage accounting emits non-additive Claude SDK model counters with the originating context', async () => {
  const rows = [];
  const provider = withUsageAccounting({ type: 'claude-cli', async chat() {
    return { model: 'root', usage: { input: 5, output: 2 }, usageProvided: true, aggregateUsage: [
      { model: 'root', usage: { input_total: 5, output_total: 2, cache_read_input: null, cache_write_input: null, reasoning_output: null }, clientEstimate: 0.01, metadata: { scope_identity: 'sdk_tree_snapshot', aggregate: true, comparable: false } },
      { model: 'child', usage: { input_total: null, output_total: 3, cache_read_input: 1, cache_write_input: null, reasoning_output: null }, clientEstimate: 0.02, metadata: { scope_identity: 'sdk_tree_snapshot', aggregate: true, comparable: false } },
    ] };
  } }, { recordObservations: async (items) => { rows.push(...items); return legacyUsageReceipt(items); }, now: () => '2026-09-27T00:00:00.000Z', monotonicNow: (() => { let n = 0; return () => ++n; })(), idFactory: (() => { let n = 0; return () => `id-${++n}`; })() });
  await withUsageContext({ sessionId: 'session-sdk', originPromptId: 'prompt-sdk', executionId: 'execution-sdk' }, () => provider.chat({ model: 'requested' }));
  const counters = rows.filter((row) => row.observation_type === 'counter');
  assert.equal(rows.filter((row) => row.observation_type === 'attempt').length, 2);
  assert.equal(counters.length, 2);
  assert.notEqual(counters[0].source_record_id, counters[1].source_record_id);
  assert.ok(counters.every((row) => row.logical_call_id === rows[0].logical_call_id && row.execution_id === 'execution-sdk'));
  assert.ok(counters.every((row) => row.accounting_metadata.aggregate === true && row.accounting_metadata.comparable === false));
  assert.equal(counters[1].usage.input_total, null);
});

test('usage accounting retains isolated async contexts and closes a native stream on cancellation', async () => {
  const rows = []; let closed = false;
  const provider = withUsageAccounting({
    type: 'test-provider',
    async *chatStream() { try { yield { usage: { input: 1, output: 1 } }; yield { type: 'text', text: 'later' }; } finally { closed = true; } },
  }, { recordObservations: async (items) => { rows.push(...items); return legacyUsageReceipt(items); }, now: () => '2026-09-27T00:00:00.000Z', idFactory: (() => { let n = 0; return () => `stream-${++n}`; })() });
  await withUsageContext({ sessionId: 'session-stream', originPromptId: 'prompt-stream' }, async () => {
    for await (const _chunk of provider.chatStream({ model: 'm' })) break;
  });
  assert.equal(closed, true);
  assert.equal(rows.length, 3);
  assert.equal(rows[1].status, 'streaming');
  assert.equal(rows[2].status, 'cancelled');
  assert.equal(rows[2].session_id, 'session-stream');
});

test('usage accounting recognizes finish data usage and keeps missing usage unknown', async () => {
  const rows = [];
  const provider = withUsageAccounting({ type: 'anthropic', async *chatStream() {
    yield { type: 'usage', data: { usage: { input_tokens: 10, output_tokens: 4 }, model: 'served' } };
    yield { type: 'finish', data: { usage: { input_tokens: 10, output_tokens: 4 }, model: 'served' } };
  } }, { recordObservations: async (items) => { rows.push(...items); return legacyUsageReceipt(items); }, now: () => '2026-09-27T00:00:00.000Z', idFactory: (() => { let n = 0; return () => `finish-${++n}`; })() });
  for await (const _chunk of provider.chatStream({ model: 'requested' })) {}
  const terminal = rows.at(-1);
  assert.equal(terminal.usage.input_total, 10);
  assert.equal(terminal.usage.output_total, 4);
  assert.equal(terminal.served_model, 'served');
});

test('parallel accounted providers keep attempt identities distinct', async () => {
  const rows = [];
  const ids = (() => { let n = 0; return () => `parallel-${++n}`; })();
  const make = () => withUsageAccounting({ type: 'test', async chat() { return { usage: { input: 0, output: 0 } }; } }, { recordObservations: async (items) => { rows.push(...items); return legacyUsageReceipt(items); }, now: () => '2026-09-27T00:00:00.000Z', idFactory: ids });
  await Promise.all([make().chat({ model: 'm' }), make().chat({ model: 'm' })]);
  const finals = rows.filter((row) => row.status === 'completed');
  assert.equal(finals.length, 2);
  assert.notEqual(finals[0].attempt_id, finals[1].attempt_id);
});

test('wire sanitizing is default-on and its call-time kill switch passes original keys through', async () => {
  const seen = [];
  const guarded = withProviderMessageGuard({
    type: 'anthropic',
    async chat(opts) {
      seen.push(opts.messages);
      if (opts.messages.some((message) => Object.keys(message).some((key) => !WIRE_MESSAGE_KEYS.has(key)))) {
        const err = new Error('messages.0._memdaSynthetic: Extra inputs are not permitted');
        err.status = 400;
        throw err;
      }
      return { content: 'ok' };
    },
  });
  const originalValue = process.env.MEMDA_WIRE_SANITIZE;
  try {
    delete process.env.MEMDA_WIRE_SANITIZE;
    await guarded.chat({ messages: [{ role: 'user', content: 'one', _memdaSynthetic: true }] });
    process.env.MEMDA_WIRE_SANITIZE = '0';
    await assert.rejects(
      () => guarded.chat({ messages: [{ role: 'user', content: 'two', _memdaSynthetic: true }] }),
      (err) => {
        assert.equal(err.status, 400);
        assert.match(err.message, /messages\.0\._memdaSynthetic/);
        return true;
      },
    );
    process.env.MEMDA_WIRE_SANITIZE = '1';
    await guarded.chat({ messages: [{ role: 'user', content: 'three', _memdaSynthetic: true }] });
  } finally {
    if (originalValue === undefined) delete process.env.MEMDA_WIRE_SANITIZE;
    else process.env.MEMDA_WIRE_SANITIZE = originalValue;
  }

  assert.equal(seen[0][0]._memdaSynthetic, undefined);
  assert.equal(seen[1][0]._memdaSynthetic, true);
  assert.equal(seen[2][0]._memdaSynthetic, undefined);
  assert.equal(seen.length, 3);
});

test('explicit strict wire lint reports exact forbidden top-level and block key paths', () => {
  assert.throws(
    () => assertWireMessages([{
      role: 'user',
      content: 'continue',
      _memdaSynthetic: 'post_compaction_grounding',
    }]),
    (err) => {
      assert.equal(err.code, 'MEMDA_INVALID_PROVIDER_MESSAGES');
      assert.match(err.message, /messages\[0\]\._memdaSynthetic/);
      return true;
    },
  );

  assert.throws(
    () => assertWireMessages([{
      role: 'user',
      content: [{ type: 'text', text: 'continue', future_block_marker: true }],
    }]),
    (err) => {
      assert.equal(err.code, 'MEMDA_INVALID_PROVIDER_MESSAGES');
      assert.match(err.message, /messages\[0\]\.content\[0\]\.future_block_marker/);
      return true;
    },
  );
});

test('structural request lint requires indexed tool and media block fields', () => {
  const invalidCases = [
    {
      label: 'tool_use.id',
      block: { type: 'tool_use', id: '   ', name: 'run_shell', input: {} },
      path: /messages\[0\]\.content\[0\]\.id/,
    },
    {
      label: 'tool_use.name',
      block: { type: 'tool_use', id: 'tool-1', name: '', input: {} },
      path: /messages\[0\]\.content\[0\]\.name/,
    },
    {
      label: 'tool_use.input',
      block: { type: 'tool_use', id: 'tool-1', name: 'run_shell', input: [] },
      path: /messages\[0\]\.content\[0\]\.input/,
    },
    {
      label: 'tool_result.tool_use_id',
      block: { type: 'tool_result', tool_use_id: '   ', content: 'ok' },
      path: /messages\[0\]\.content\[0\]\.tool_use_id/,
    },
    {
      label: 'tool_result.content',
      block: { type: 'tool_result', tool_use_id: 'tool-1' },
      path: /messages\[0\]\.content\[0\]\.content/,
    },
    {
      label: 'image.source',
      block: { type: 'image' },
      path: /messages\[0\]\.content\[0\]\.source/,
    },
    {
      label: 'image.source.data',
      block: { type: 'image', source: { type: 'base64', media_type: 'image/png' } },
      path: /messages\[0\]\.content\[0\]\.source\.data/,
    },
    {
      label: 'document.source',
      block: { type: 'document', source: {} },
      path: /messages\[0\]\.content\[0\]\.source\.type/,
    },
    {
      label: 'audio.source',
      block: { type: 'audio', source: null },
      path: /messages\[0\]\.content\[0\]\.source/,
    },
  ];

  for (const { label, block, path } of invalidCases) {
    assert.throws(
      () => assertProviderMessages([{ role: 'user', content: [block] }]),
      (err) => {
        assert.equal(err.code, 'MEMDA_INVALID_PROVIDER_MESSAGES', label);
        assert.match(err.message, path, label);
        return true;
      },
      label,
    );
  }
});

test('guard preserves valid required fields for every supported block family', async () => {
  let received = null;
  const guarded = withProviderMessageGuard({
    type: 'strict-anthropic',
    async chat(opts) {
      assertStrictWireMessages(opts.messages);
      received = opts.messages;
      return { content: 'ok' };
    },
  });
  const messages = [{
    role: 'user',
    content: [
      { type: 'text', text: 'inspect attachments' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'AA==' } },
      { type: 'audio', source: { type: 'base64', media_type: 'audio/mpeg', data: 'AA==' } },
    ],
  }, {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'inspect', signature: 'signed' },
      { type: 'reasoning', text: 'inspect' },
      { type: 'tool_use', id: 'tool-1', name: 'read_file', input: { path: 'README.md' } },
    ],
  }, {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'contents' }],
  }];

  await guarded.chat({ messages });

  assertStrictWireMessages(received);
});

test('provider request lint rejects unknown roles with the exact message index locally', () => {
  assert.throws(
    () => assertProviderMessages([{ role: 'system', content: 'not a provider message' }]),
    (err) => {
      assert.equal(err.code, 'MEMDA_INVALID_PROVIDER_MESSAGES');
      assert.match(err.message, /messages\[0\]\.role/);
      assert.match(err.message, /system/);
      return true;
    },
  );
});

test('provider request lint rejects unknown block types with exact message and block indexes', () => {
  assert.throws(
    () => assertProviderMessages([{
      role: 'user',
      content: [{ type: 'future_internal_block', content: 'not provider-facing' }],
    }]),
    (err) => {
      assert.equal(err.code, 'MEMDA_INVALID_PROVIDER_MESSAGES');
      assert.match(err.message, /messages\[0\]\.content\[0\]\.type/);
      assert.match(err.message, /future_internal_block/);
      return true;
    },
  );
});

test('provider request lint accepts every provider-neutral attachment and reasoning block type', () => {
  assert.doesNotThrow(() => assertProviderMessages([{
    role: 'user',
    content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'AA==' } },
      { type: 'audio', source: { type: 'base64', media_type: 'audio/mpeg', data: 'AA==' } },
    ],
  }, {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'inspect the evidence', signature: 'signed' },
      { type: 'reasoning', text: 'inspect the evidence' },
    ],
  }]));
});

test('provider request lint rejects each empty message with its exact index', () => {
  assert.throws(
    () => assertProviderMessages([
      { role: 'user', content: 'valid' },
      { role: 'assistant', content: [] },
    ]),
    (err) => {
      assert.equal(err.code, 'MEMDA_EMPTY_PROVIDER_MESSAGES');
      assert.match(err.message, /messages\[1\]\.content/);
      return true;
    },
  );
});

test('provider request lint rejects whitespace-only message and text-like payloads', () => {
  const invalidCases = [
    {
      label: 'string message content',
      messages: [{ role: 'user', content: ' \n\t ' }],
      path: /messages\[0\]\.content/,
    },
    {
      label: 'text block',
      messages: [{ role: 'user', content: [{ type: 'text', text: '   ' }] }],
      path: /messages\[0\]\.content\[0\]\.text/,
    },
    {
      label: 'thinking block',
      messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: '\n\t', signature: 'signed' }] }],
      path: /messages\[0\]\.content\[0\]\.thinking/,
    },
    {
      label: 'reasoning text',
      messages: [{ role: 'assistant', content: [{ type: 'reasoning', text: ' ', content: '\n' }] }],
      path: /messages\[0\]\.content\[0\]/,
    },
  ];

  for (const { label, messages, path } of invalidCases) {
    assert.throws(
      () => assertProviderMessages(messages),
      (err) => {
        assert.equal(err.code, 'MEMDA_EMPTY_PROVIDER_MESSAGES', label);
        assert.match(err.message, path, label);
        return true;
      },
      label,
    );
  }
});

test('toWireMessages strips randomized future keys while preserving every source object', () => {
  let seed = 0x5eed1234;
  const random = () => {
    seed = ((seed * 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const allowedMessageKeys = new Set(['role', 'content']);
  const allowedBlockKeys = new Set([
    'type', 'text', 'tool_use_id', 'id', 'name', 'input', 'content', 'is_error',
    'source', 'cache_control', 'thinking', 'signature',
  ]);

  for (let iteration = 0; iteration < 200; iteration += 1) {
    const messageKey = random() < 0.5
      ? ['_memdaSynthetic', '_memdaSource', '_memdaQueuedAt'][iteration % 3]
      : `future_message_${Math.floor(random() * 1e9)}`;
    const blockKey = random() < 0.5
      ? `_memdaBlock_${iteration}`
      : `future_block_${Math.floor(random() * 1e9)}`;
    const history = [{
      role: 'user',
      content: [{ type: 'text', text: `turn ${iteration}`, [blockKey]: iteration }],
      [messageKey]: { iteration },
    }];
    const before = JSON.stringify(history);

    const wire = toWireMessages(history);

    assert.equal(JSON.stringify(history), before, `iteration ${iteration} mutated history`);
    assert.ok(Object.keys(wire[0]).every((key) => allowedMessageKeys.has(key)));
    assert.ok(Object.keys(wire[0].content[0]).every((key) => allowedBlockKeys.has(key)));
    assert.equal(messageKey in wire[0], false);
    assert.equal(blockKey in wire[0].content[0], false);
  }
});

test('strict mock-Anthropic accepts post-compaction grounding plus queued steering without history mutation', async () => {
  const compacted = [
    { role: 'user', content: 'Train the model.' },
    { role: 'assistant', content: 'I will inspect the training state.' },
  ];
  const grounded = applyPostCompactionGrounding(compacted, 'Resume the durable training plan.');
  const steering = inputItemToMessage({
    content: 'Continue and finish everything yourself.',
    source: 'queue',
    queuedAt: 1721170000000,
  });
  const history = [...grounded, steering];
  const groundingMessage = history.find((message) => message._memdaSynthetic === 'post-compaction-grounding');
  let received = null;
  const strictAnthropic = withProviderMessageGuard({
    type: 'anthropic',
    async chat(opts) {
      assertStrictWireMessages(opts.messages);
      received = opts.messages;
      return { content: 'training resumed' };
    },
  });

  const response = await strictAnthropic.chat({ model: 'claude-opus-4-7', messages: history });

  assert.equal(response.content, 'training resumed');
  assertStrictWireMessages(received);
  assert.equal(groundingMessage._memdaSynthetic, 'post-compaction-grounding');
  assert.equal(steering._memdaSynthetic, 'steering-input');
  assert.equal(steering._memdaSource, 'queue');
  assert.equal(steering._memdaQueuedAt, 1721170000000);
});

test('guardProviderFactory is idempotent and sanitizes raw provider factories', async () => {
  const received = [];
  const rawFactory = () => ({
    type: 'strict-provider',
    async chat(opts) {
      assertStrictWireMessages(opts.messages);
      received.push(opts.messages);
      return { content: 'ok' };
    },
  });

  const guardedFactory = guardProviderFactory(rawFactory);
  assert.strictEqual(guardProviderFactory(guardedFactory), guardedFactory);
  const provider = guardedFactory();
  await provider.chat({ messages: [{ role: 'user', content: 'hello', _memdaSynthetic: true }] });

  assert.equal(guardedFactory.__memdaProviderFactoryGuarded, true);
  assert.equal(provider.__memdaMessageGuarded, true);
  assertStrictWireMessages(received[0]);
});

test('every registered raw factory export and env factory is guard-decorated', () => {
  providerRegistry.ensureBootstrapped();
  const ids = providerRegistry.ids();
  assert.ok(ids.length > 0);

  for (const id of ids) {
    const entry = providerRegistry.get(id);
    const providerModule = require(entry.manifest.entryFile);
    const exportedFactory = providerModule[entry.manifest.factoryExport];
    assert.equal(
      exportedFactory.__memdaProviderFactoryGuarded,
      true,
      `${id}.${entry.manifest.factoryExport} bypasses the provider message guard`,
    );
    if (entry.manifest.envFactoryExport) {
      const exportedEnvFactory = providerModule[entry.manifest.envFactoryExport];
      assert.equal(
        exportedEnvFactory.__memdaProviderFactoryGuarded,
        true,
        `${id}.${entry.manifest.envFactoryExport} bypasses the provider message guard`,
      );
    }
  }
});

test('registry factory and env-factory seams guard third-party raw providers', async () => {
  const calls = [];
  const rawFactory = () => ({
    type: 'strict-registry-provider',
    async chat(opts) {
      assertStrictWireMessages(opts.messages);
      calls.push(opts.messages);
      return { content: 'ok' };
    },
  });

  providerRegistry._resetForTest();
  try {
    providerRegistry.register({
      id: 'strict-registry-test',
      manifest: { id: 'strict-registry-test' },
      factory: rawFactory,
      envFactory: rawFactory,
      source: 'test',
    });
    const configured = providerRegistry.createProvider('strict-registry-test', {});
    const fromEnv = providerRegistry.createProviderFromEnv('strict-registry-test');
    await configured.chat({ messages: [{ role: 'user', content: 'configured', arbitrary: true }] });
    await fromEnv.chat({ messages: [{ role: 'user', content: 'environment', arbitrary: true }] });
  } finally {
    providerRegistry._resetForTest();
    providerRegistry.ensureBootstrapped();
  }

  assert.equal(calls.length, 2);
  assertStrictWireMessages(calls[0]);
  assertStrictWireMessages(calls[1]);
});


test('usage lineage links each nested operation to its immediate parent run', async () => {
  const { getUsageContext } = require('../llm/usage-accounting');
  const recordObservations = async (rows) => legacyUsageReceipt(rows);
  await withUsageContext({ sessionId: 's', originPromptId: 'p', agentRunId: 'root', recordObservations }, async () => {
    await withUsageContext({ agentRunId: 'child', recordObservations }, async () => {
      assert.equal(getUsageContext().parent_agent_run_id, 'root');
      await withUsageContext({ agentRunId: 'grandchild', recordObservations }, async () => {
        assert.equal(getUsageContext().parent_agent_run_id, 'child');
        assert.equal(getUsageContext().origin_prompt_id, 'p');
        assert.equal(getUsageContext().session_id, 's');
      });
    });
  });
});


test('invalid attribution cannot poison subsequent provider accounting delivery', async () => {
  const delivered = []; const diagnostics = [];
  const sink = async (rows) => { delivered.push(...rows); return legacyUsageReceipt(rows); };
  const provider = withUsageAccounting({ type: 'test', async chat() { return { model: 'Model with spaces', usage: { input_tokens: 1, output_tokens: 1 } }; } }, { recordObservations: sink, diagnostic: (error) => diagnostics.push(error.message) });
  await withUsageContext({ sessionId: 'invalid id', recordObservations: sink }, () => provider.chat({}));
  await withUsageContext({ sessionId: 'valid-id', originPromptId: 'p', recordObservations: sink }, () => provider.chat({}));
  assert.ok(diagnostics.length > 0);
  assert.equal(delivered.filter((row) => row.observation_type === 'attempt').length, 2);
  assert.ok(delivered.every((row) => row.session_id === 'valid-id'));
  assert.equal(delivered.find((row) => row.usage_final).served_model, 'Model with spaces');
});


test('coding usage context and execution agree on session identity for standalone and nested runs', async () => {
  const { withCodingUsageContext } = require('../coding/usage-context');
  const { getUsageContext } = require('../llm/usage-accounting');
  const observe = (_prompt, options) => ({ options, context: { ...getUsageContext() } });
  const standalone = await withCodingUsageContext('synthetic', {}, observe);
  assert.equal(standalone.context.session_id, standalone.options.chatSessionId);
  assert.equal(standalone.context.agent_run_id, standalone.options.runId);
  const sink = async (rows) => legacyUsageReceipt(rows);
  await withUsageContext({ sessionId: 'root-session', originPromptId: 'root-prompt', agentRunId: 'root-run', recordObservations: sink }, async () => {
    const child = await withCodingUsageContext('synthetic', {}, observe);
    assert.equal(child.context.session_id, 'root-session');
    assert.equal(child.options.chatSessionId, 'root-session');
    assert.equal(child.context.origin_prompt_id, 'root-prompt');
    assert.equal(child.context.parent_agent_run_id, 'root-run');
  });
});


test('purged observations cannot block delivery for another prompt', async () => {
  const delivered = [];
  const sink = async (rows) => {
    if (rows.some((row) => row.origin_prompt_id === 'purged')) throw Object.assign(new Error('purged'), { code: 'USAGE_PURGED' });
    delivered.push(...rows);
    return legacyUsageReceipt(rows);
  };
  const provider = withUsageAccounting({ type: 'test', async chat() { return { model: 'm', usage: { input_tokens: 1, output_tokens: 1 } }; } }, { recordObservations: sink, diagnostic: () => {} });
  await withUsageContext({ sessionId: 's', originPromptId: 'purged', recordObservations: sink }, () => provider.chat({}));
  await withUsageContext({ sessionId: 's', originPromptId: 'retained', recordObservations: sink }, () => provider.chat({}));
  assert.equal(delivered.filter((row) => row.observation_type === 'attempt').length, 2);
  assert.ok(delivered.every((row) => row.origin_prompt_id === 'retained'));
});
