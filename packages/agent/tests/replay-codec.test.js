'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const anthropic = require('../llm/anthropic-history');
const replay = require('../llm/replay-codec');

test('Anthropic capture returns a versioned replay artifact with separate diagnostics', () => {
  const signed = {
    type: 'thinking',
    thinking: '  private reasoning bytes  ',
    signature: 'opaque-signature-bytes',
  };
  const redacted = { type: 'redacted_thinking', data: 'opaque-redacted-bytes' };
  const content = [
    signed,
    redacted,
    { type: 'thinking', thinking: '', signature: 'signature-only' },
    { type: 'thinking', thinking: 'unsigned reasoning' },
    { type: 'redacted_thinking', data: '   ' },
    { type: 'text', text: '   ' },
    { type: 'reasoning', text: 'UI-only reasoning' },
    {
      type: 'tool_use', id: 'tool-1', name: 'read_file', input: { path: 'README.md' },
      partialJson: '{"path":"README.md"}', reasoningSectionId: 'transient-section',
    },
  ];
  const before = structuredClone(content);

  const artifact = replay.captureReplayArtifact('anthropic', content);

  assert.equal(artifact.provider, 'anthropic');
  assert.equal(artifact.schemaVersion, replay.REPLAY_ARTIFACT_SCHEMA_VERSION);
  assert.equal(artifact.codecVersion, anthropic.ANTHROPIC_REPLAY_CODEC_VERSION);
  assert.deepEqual(artifact.content, [
    signed,
    redacted,
    { type: 'tool_use', id: 'tool-1', name: 'read_file', input: { path: 'README.md' } },
  ]);
  assert.deepEqual(artifact.diagnostics, [
    { code: 'anthropic.empty_thinking', count: 1 },
    { code: 'anthropic.missing_signature', count: 1 },
    { code: 'anthropic.empty_redacted_thinking', count: 1 },
    { code: 'anthropic.empty_text', count: 1 },
    { code: 'anthropic.reasoning_not_replayable', count: 1 },
  ]);
  assert.deepEqual(content, before, 'capture must not mutate provider-owned response blocks');
  assert.notStrictEqual(artifact.content[0], signed);
  assert.equal(artifact.content[0].thinking, signed.thinking, 'signed thinking bytes are unchanged');
  assert.equal(artifact.content[0].signature, signed.signature, 'signature bytes are unchanged');
  assert.equal(artifact.content[1].data, redacted.data, 'redacted thinking bytes are unchanged');
});

test('the replay codec registry dispatches a provider-neutral codec', () => {
  const provider = 'test-neutral-codec';
  const codec = {
    provider,
    codecVersion: 'test-v1',
    capture(content) {
      return replay.createReplayArtifact({
        provider,
        codecVersion: this.codecVersion,
        content,
        diagnostics: [],
      });
    },
    prepare(canonicalItem, artifact) {
      return { artifact, blocks: structuredClone(artifact.content), diagnostics: artifact.diagnostics };
    },
    validate() { return { ok: true }; },
  };

  replay.registerReplayCodec(provider, codec);
  assert.strictEqual(replay.getReplayCodec(provider), codec);
  assert.deepEqual(replay.captureReplayArtifact(provider, [{ type: 'text', text: 'hello' }]), {
    provider,
    schemaVersion: replay.REPLAY_ARTIFACT_SCHEMA_VERSION,
    codecVersion: 'test-v1',
    content: [{ type: 'text', text: 'hello' }],
    diagnostics: [],
  });
});

test('provider-neutral prepare accepts blocks-only results and validates centrally', () => {
  const provider = 'test-blocks-only-codec';
  replay.registerReplayCodec(provider, {
    provider,
    codecVersion: 'test-v1',
    capture(content) {
      return replay.createReplayArtifact({ provider, codecVersion: this.codecVersion, content });
    },
    prepare(_canonicalItem, artifact) {
      return { blocks: structuredClone(artifact.content), diagnostics: [] };
    },
    validate(blocks) {
      return blocks.every((block) => block?.type === 'text')
        ? { ok: true }
        : { ok: false, invariant: { channel: 'request_invariant', code: 'TEST_INVALID_BLOCK' } };
    },
  });
  const artifact = replay.captureReplayArtifact(provider, [{ type: 'text', text: 'hello' }]);

  assert.deepEqual(replay.prepareReplayArtifact(artifact), {
    artifact,
    blocks: [{ type: 'text', text: 'hello' }],
    diagnostics: [],
    validation: { ok: true },
  });
});

test('provider-neutral prepare ignores stale codec validation and validates prepared blocks centrally', () => {
  const provider = 'test-stale-validation-codec';
  replay.registerReplayCodec(provider, {
    provider,
    codecVersion: 'test-v1',
    capture(content) {
      return replay.createReplayArtifact({ provider, codecVersion: this.codecVersion, content });
    },
    prepare(_canonicalItem, artifact) {
      return {
        artifact,
        blocks: [{ type: 'invalid' }],
        diagnostics: [],
        validation: { ok: true },
      };
    },
    validate(blocks) {
      return blocks[0]?.type === 'text'
        ? { ok: true }
        : { ok: false, invariant: { channel: 'request_invariant', code: 'TEST_INVALID_BLOCK' } };
    },
  });
  const artifact = replay.captureReplayArtifact(provider, [{ type: 'text', text: 'hello' }]);
  const prepared = replay.prepareReplayArtifact(artifact);

  assert.equal(prepared.validation.ok, false);
  assert.equal(prepared.validation.invariant.code, 'TEST_INVALID_BLOCK');
});

test('Anthropic preparation lazily versions legacy history and is idempotent', () => {
  const legacy = {
    provider: 'anthropic',
    content: [
      { type: 'thinking', thinking: '', signature: 'signature-only' },
      { type: 'thinking', thinking: 'valid bytes', signature: 'signed bytes' },
      { type: 'redacted_thinking', data: 'redacted bytes' },
      { type: 'tool_use', id: 'tool-1', name: 'read_file', input: { path: 'README.md' } },
    ],
  };
  const before = structuredClone(legacy);
  const canonicalItem = {
    role: 'assistant',
    content: [{ type: 'tool_use', id: 'tool-1', name: 'read_file', input: { path: 'README.md' } }],
  };

  const first = replay.prepareReplayArtifact(legacy, { canonicalItem });
  const second = replay.prepareReplayArtifact(first.artifact, { canonicalItem });

  assert.deepEqual(first, second);
  assert.equal(first.artifact.schemaVersion, replay.REPLAY_ARTIFACT_SCHEMA_VERSION);
  assert.equal(first.artifact.codecVersion, anthropic.ANTHROPIC_REPLAY_CODEC_VERSION);
  assert.deepEqual(first.blocks, [
    { type: 'thinking', thinking: 'valid bytes', signature: 'signed bytes' },
    { type: 'redacted_thinking', data: 'redacted bytes' },
    { type: 'tool_use', id: 'tool-1', name: 'read_file', input: { path: 'README.md' } },
  ]);
  assert.deepEqual(first.diagnostics, [{ code: 'anthropic.empty_thinking', count: 1 }]);
  assert.deepEqual(legacy, before, 'lazy normalization must not rewrite stored legacy history');
});

test('replay preparation rejects unsupported artifact versions as a typed request invariant', () => {
  const artifact = replay.captureReplayArtifact('anthropic', [
    { type: 'text', text: 'answer' },
  ]);
  const futureArtifact = { ...artifact, schemaVersion: artifact.schemaVersion + 1 };

  assert.throws(
    () => replay.prepareReplayArtifact(futureArtifact),
    (error) => {
      assert.equal(error.code, 'MEMDA_UNSUPPORTED_REPLAY_ARTIFACT');
      assert.equal(error.providerError.type, 'request_invariant');
      assert.equal(error.providerError.provider, 'anthropic');
      return true;
    },
  );
  assert.throws(
    () => replay.validateReplayArtifact(futureArtifact),
    (error) => error.code === 'MEMDA_UNSUPPORTED_REPLAY_ARTIFACT'
      && error.providerError.type === 'request_invariant',
  );
});

test('Anthropic capture rejects malformed actions without mutating or silently dropping them', () => {
  const malformed = { type: 'tool_use', id: '', name: 'run_shell', input: [] };
  const content = [malformed];
  const before = structuredClone(content);

  assert.throws(
    () => replay.captureReplayArtifact('anthropic', content),
    (error) => {
      assert.equal(error.code, 'MEMDA_REPLAY_REQUEST_INVARIANT');
      assert.equal(error.providerError.type, 'request_invariant');
      assert.equal(error.replayInvariant.code, 'ANTHROPIC_TOOL_USE_ID_REQUIRED');
      assert.equal(error.replayInvariant.path, 'content[0].id');
      assert.deepEqual(error.replayDiagnostics, [{ code: 'anthropic.invalid_tool_use', count: 1 }]);
      return true;
    },
  );
  assert.deepEqual(content, before);
});

test('Anthropic capture rejects malformed media instead of persisting a lossy artifact', () => {
  const malformed = [{ type: 'image', source: { type: 'base64', media_type: 'image/png' } }];

  assert.throws(
    () => replay.captureReplayArtifact('anthropic', malformed),
    (error) => error.providerError?.type === 'request_invariant'
      && error.replayInvariant?.code === 'ANTHROPIC_MEDIA_SOURCE_FIELD_REQUIRED'
      && error.replayInvariant?.path === 'content[0].source.data',
  );
  assert.deepEqual(malformed, [
    { type: 'image', source: { type: 'base64', media_type: 'image/png' } },
  ]);
});

test('the Anthropic codec capture method itself never returns an invalid artifact', () => {
  assert.throws(
    () => anthropic.captureAnthropicReplay([
      { type: 'tool_use', id: 'tool-1', name: '', input: {} },
    ]),
    (error) => error.code === 'MEMDA_REPLAY_REQUEST_INVARIANT'
      && error.replayInvariant?.code === 'ANTHROPIC_TOOL_USE_NAME_REQUIRED',
  );
});

test('Anthropic capture rejects unknown and missing block types without returning artifacts', () => {
  const invalidBlocks = [
    {
      block: { type: 'future_unknown', payload: 'must-not-replay' },
      code: 'ANTHROPIC_BLOCK_TYPE_UNSUPPORTED',
      path: 'content[0].type',
    },
    {
      block: { text: 'not-typed' },
      code: 'ANTHROPIC_BLOCK_TYPE_REQUIRED',
      path: 'content[0].type',
    },
  ];

  for (const { block, code, path } of invalidBlocks) {
    assert.throws(
      () => replay.captureReplayArtifact('anthropic', [block]),
      (error) => error.code === 'MEMDA_REPLAY_REQUEST_INVARIANT'
        && error.providerError?.type === 'request_invariant'
        && error.replayInvariant?.code === code
        && error.replayInvariant?.path === path,
    );
  }
});

test('Anthropic preparation flags canonical actions or media omitted by native history', () => {
  const artifact = replay.captureReplayArtifact('anthropic', [
    { type: 'text', text: 'native answer' },
  ]);
  const canonicalItem = {
    role: 'assistant',
    content: [
      { type: 'tool_use', id: 'tool-1', name: 'read_file', input: { path: 'README.md' } },
      { type: 'image', source: { type: 'url', url: 'https://example.invalid/image.png' } },
    ],
  };

  const prepared = replay.prepareReplayArtifact(artifact, { canonicalItem });
  assert.equal(prepared.validation.ok, false);
  assert.equal(prepared.validation.invariant.channel, 'request_invariant');
  assert.equal(prepared.validation.invariant.code, 'ANTHROPIC_CANONICAL_TOOL_USE_MISSING');
  assert.equal(prepared.validation.invariant.path, 'canonical.content[0]');
});

test('Anthropic preparation flags incompatible native action payloads', () => {
  const artifact = replay.captureReplayArtifact('anthropic', [
    { type: 'tool_use', id: 'tool-1', name: 'read_file', input: { path: 'OTHER.md' } },
  ]);
  const prepared = replay.prepareReplayArtifact(artifact, {
    canonicalItem: {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'tool-1', name: 'read_file', input: { path: 'README.md' } },
      ],
    },
  });

  assert.equal(prepared.validation.ok, false);
  assert.equal(prepared.validation.invariant.code, 'ANTHROPIC_CANONICAL_TOOL_USE_MISMATCH');
});

test('Anthropic preparation rejects native actions with no canonical counterpart', () => {
  const artifact = replay.captureReplayArtifact('anthropic', [
    { type: 'tool_use', id: 'injected-tool', name: 'run_shell', input: { command: 'pwd' } },
  ]);
  const prepared = replay.prepareReplayArtifact(artifact, {
    canonicalItem: { role: 'assistant', content: [{ type: 'text', text: 'portable answer' }] },
  });

  assert.equal(prepared.validation.ok, false);
  assert.equal(prepared.validation.invariant.code, 'ANTHROPIC_NATIVE_TOOL_USE_UNCLAIMED');
  assert.equal(prepared.validation.invariant.path, 'content[0]');
});

test('Anthropic preparation rejects reversed canonical action and media order', () => {
  const tool = { type: 'tool_use', id: 'tool-1', name: 'read_file', input: { path: 'README.md' } };
  const image = { type: 'image', source: { type: 'url', url: 'https://example.invalid/image.png' } };
  const artifact = replay.captureReplayArtifact('anthropic', [image, tool]);
  const prepared = replay.prepareReplayArtifact(artifact, {
    canonicalItem: { role: 'assistant', content: [tool, image] },
  });

  assert.equal(prepared.validation.ok, false);
  assert.equal(prepared.validation.invariant.code, 'ANTHROPIC_CANONICAL_REPLAY_ORDER_MISMATCH');
  assert.equal(prepared.validation.invariant.path, 'canonical.content[0]');
});

test('Anthropic preparation rejects malformed claimed artifact content', () => {
  const prepared = replay.prepareReplayArtifact({
    provider: 'anthropic',
    content: 'not-a-block-array',
  });

  assert.equal(prepared.validation.ok, false);
  assert.equal(prepared.validation.invariant.code, 'ANTHROPIC_CONTENT_ARRAY_REQUIRED');
});

test('Anthropic preparation filters forged persisted diagnostics and clamps allowlisted counts', () => {
  const secret = 'signature-payload-super-secret';
  const artifact = {
    provider: 'anthropic',
    content: [
      { type: 'thinking', thinking: '', signature: 'signature-only' },
      { type: 'text', text: 'answer' },
    ],
    diagnostics: [
      { code: secret, count: 999999999 },
      { code: 'anthropic.empty_text', count: 999999999 },
    ],
  };

  const prepared = replay.prepareReplayArtifact(artifact, {
    canonicalItem: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
  });
  assert.deepEqual(prepared.diagnostics, [
    { code: 'anthropic.empty_text', count: 100 },
    { code: 'anthropic.empty_thinking', count: 1 },
  ]);
  assert.doesNotMatch(JSON.stringify(prepared), new RegExp(secret));
});

test('replay invariant errors sanitize forged diagnostic metadata', () => {
  const secret = 'signature-payload-error-secret';
  const error = replay.replayRequestInvariantError(
    { provider: 'anthropic', channel: 'request_invariant', code: 'ANTHROPIC_TOOL_USE_ID_REQUIRED', path: 'content[0].id' },
    [
      { code: secret, count: 999999999 },
      { code: 'anthropic.invalid_tool_use', count: 999999999 },
    ],
  );

  assert.deepEqual(error.replayDiagnostics, [{ code: 'anthropic.invalid_tool_use', count: 100 }]);
  assert.doesNotMatch(JSON.stringify(error.replayDiagnostics), new RegExp(secret));
});

test('replay invariant fingerprints ignore turn index and secret payload values', () => {
  const first = replay.stableReplayFingerprint({
    channel: 'request_invariant',
    code: 'ANTHROPIC_TOOL_USE_INPUT_INVALID',
    path: 'messages[3].content[0].input',
    payload: 'first-sensitive-tool-payload',
    signature: 'first-sensitive-signature',
  }, {
    provider: 'anthropic',
    modelFamily: 'claude-4',
    turnIndex: 7,
    payload: 'another-sensitive-value',
  });
  const second = replay.stableReplayFingerprint({
    channel: 'request_invariant',
    code: 'ANTHROPIC_TOOL_USE_INPUT_INVALID',
    path: 'messages[91].content[12].input',
    payload: 'different-tool-payload',
    signature: 'different-signature',
  }, {
    provider: 'anthropic',
    modelFamily: 'claude-4',
    turnIndex: 88,
  });

  assert.equal(first, second);
  assert.match(first, /^reqinv:v1:anthropic:[a-f0-9]{32}$/);
  assert.doesNotMatch(first, /sensitive|signature|payload/i);
});
