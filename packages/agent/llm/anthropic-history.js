'use strict';

const { isDeepStrictEqual } = require('node:util');
const { normalizeToolCall } = require('./text-tool-calls');

const {
  captureReplayArtifact,
  createReplayArtifact,
  registerReplayCodec,
  replayRequestInvariantError,
} = require('./replay-codec');

const ANTHROPIC_REPLAY_CODEC_VERSION = 'anthropic-replay-v1';
const MAX_DIAGNOSTIC_COUNT = 100;
const TRANSIENT_FIELDS = Object.freeze(['partialJson', 'reasoningSectionId']);
const ANTHROPIC_REPLAY_DIAGNOSTIC_CODES = Object.freeze([
  'anthropic.reasoning_not_replayable',
  'anthropic.empty_thinking',
  'anthropic.missing_signature',
  'anthropic.empty_redacted_thinking',
  'anthropic.empty_text',
  'anthropic.invalid_tool_use',
  'anthropic.invalid_media',
  'anthropic.invalid_block',
]);
const ANTHROPIC_REPLAY_DIAGNOSTIC_CODE_SET = new Set(ANTHROPIC_REPLAY_DIAGNOSTIC_CODES);
const ANTHROPIC_REPLAY_BLOCK_TYPES = new Set([
  'text',
  'tool_use',
  'image',
  'document',
  'audio',
  'thinking',
  'redacted_thinking',
]);

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function clone(value) {
  if (value === undefined || value === null) return value;
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}

function mergeDiagnostics(...groups) {
  const merged = new Map();
  for (const diagnostics of groups) {
    const groupCounts = new Map();
    for (const diagnostic of Array.isArray(diagnostics) ? diagnostics : []) {
      const code = typeof diagnostic === 'string' ? diagnostic : diagnostic?.code;
      if (!ANTHROPIC_REPLAY_DIAGNOSTIC_CODE_SET.has(code)) continue;
      const count = Number.isInteger(diagnostic?.count) && diagnostic.count > 0 ? diagnostic.count : 1;
      groupCounts.set(code, Math.min(
        MAX_DIAGNOSTIC_COUNT,
        (groupCounts.get(code) || 0) + Math.min(count, MAX_DIAGNOSTIC_COUNT),
      ));
    }
    for (const [code, count] of groupCounts) {
      merged.set(code, Math.max(merged.get(code) || 0, count));
    }
  }
  return [...merged].map(([code, count]) => ({ code, count }));
}

function normalizeAnthropicContent(content) {
  const source = Array.isArray(content)
    ? content
    : (content === undefined || content === null ? [] : [content]);
  const blocks = [];
  const diagnostics = [];
  for (const original of source) {
    if (original && typeof original === 'object' && !Array.isArray(original)) {
      if (original.type === 'reasoning') {
        diagnostics.push({ code: 'anthropic.reasoning_not_replayable' });
        continue;
      }
      if (original.type === 'thinking') {
        if (!nonEmptyString(original.thinking)) {
          diagnostics.push({ code: 'anthropic.empty_thinking' });
          continue;
        }
        if (!nonEmptyString(original.signature)) {
          diagnostics.push({ code: 'anthropic.missing_signature' });
          continue;
        }
      }
      if (original.type === 'redacted_thinking' && !nonEmptyString(original.data)) {
        diagnostics.push({ code: 'anthropic.empty_redacted_thinking' });
        continue;
      }
      if (original.type === 'text' && !nonEmptyString(original.text)) {
        diagnostics.push({ code: 'anthropic.empty_text' });
        continue;
      }
    }

    const block = clone(original);
    if (block && typeof block === 'object' && !Array.isArray(block)) {
      for (const field of TRANSIENT_FIELDS) delete block[field];
    }
    blocks.push(block);
  }
  return { blocks, diagnostics: mergeDiagnostics(diagnostics) };
}

function invariant(code, path, blockType, field) {
  return {
    channel: 'request_invariant',
    code,
    path,
    provider: 'anthropic',
    blockType: blockType || null,
    field: field || null,
  };
}

function validateMediaSource(block, index) {
  const path = `content[${index}].source`;
  if (!block.source || typeof block.source !== 'object' || Array.isArray(block.source)) {
    return invariant('ANTHROPIC_MEDIA_SOURCE_REQUIRED', path, block.type, 'source');
  }
  if (!nonEmptyString(block.source.type)) {
    return invariant('ANTHROPIC_MEDIA_SOURCE_TYPE_REQUIRED', `${path}.type`, block.type, 'source.type');
  }
  const field = block.source.type === 'base64'
    ? (!nonEmptyString(block.source.media_type) ? 'media_type' : (!nonEmptyString(block.source.data) ? 'data' : null))
    : (block.source.type === 'url' ? (!nonEmptyString(block.source.url) ? 'url' : null)
      : (block.source.type === 'path' ? (!nonEmptyString(block.source.path) ? 'path' : null) : 'type'));
  return field ? invariant(
    field === 'type' ? 'ANTHROPIC_MEDIA_SOURCE_TYPE_UNSUPPORTED' : 'ANTHROPIC_MEDIA_SOURCE_FIELD_REQUIRED',
    `${path}.${field}`,
    block.type,
    `source.${field}`,
  ) : null;
}

function validateAnthropicReplayContent(content, capabilities = {}) {
  if (!Array.isArray(content)) {
    return { ok: false, invariant: invariant('ANTHROPIC_CONTENT_ARRAY_REQUIRED', 'content') };
  }
  for (let index = 0; index < content.length; index += 1) {
    const block = content[index];
    const path = `content[${index}]`;
    if (!block || typeof block !== 'object' || Array.isArray(block)) {
      return { ok: false, invariant: invariant('ANTHROPIC_BLOCK_OBJECT_REQUIRED', path) };
    }
    if (!nonEmptyString(block.type)) {
      return { ok: false, invariant: invariant(
        'ANTHROPIC_BLOCK_TYPE_REQUIRED',
        `${path}.type`,
        null,
        'type',
      ) };
    }
    if (!ANTHROPIC_REPLAY_BLOCK_TYPES.has(block.type)) {
      return { ok: false, invariant: invariant(
        'ANTHROPIC_BLOCK_TYPE_UNSUPPORTED',
        `${path}.type`,
        block.type,
        'type',
      ) };
    }
    if (block.type === 'tool_use') {
      if (!nonEmptyString(block.id)) {
        return { ok: false, invariant: invariant('ANTHROPIC_TOOL_USE_ID_REQUIRED', `${path}.id`, block.type, 'id') };
      }
      if (!nonEmptyString(block.name)) {
        return { ok: false, invariant: invariant('ANTHROPIC_TOOL_USE_NAME_REQUIRED', `${path}.name`, block.type, 'name') };
      }
      if (!block.input || typeof block.input !== 'object' || Array.isArray(block.input)) {
        return { ok: false, invariant: invariant('ANTHROPIC_TOOL_USE_INPUT_INVALID', `${path}.input`, block.type, 'input') };
      }
    }
    if (block.type === 'image' || block.type === 'document' || block.type === 'audio') {
      const problem = validateMediaSource(block, index);
      if (problem) return { ok: false, invariant: problem };
    }
  }
  if (capabilities?.canonicalItem) {
    const nativeBlocks = Array.isArray(capabilities?.replayArtifact?.content)
      ? capabilities.replayArtifact.content
      : content;
    return validateCanonicalReplay(capabilities.canonicalItem, nativeBlocks);
  }
  return { ok: true };
}

function replaySignificantBlocks(content) {
  if (!Array.isArray(content)) return [];
  return content
    .map((block, index) => ({ block, index }))
    .filter(({ block }) => block && ['tool_use', 'image', 'document', 'audio'].includes(block.type));
}

function validateCanonicalReplay(canonicalItem, nativeBlocks) {
  const canonicalBlocks = replaySignificantBlocks(canonicalItem?.content);
  const nativeSignificant = replaySignificantBlocks(nativeBlocks);
  function compatible(canonicalBlock, nativeBlock) {
    if (canonicalBlock.type !== nativeBlock.type) return false;
    if (canonicalBlock.type === 'tool_use') {
      const canonicalCall = normalizeToolCall(canonicalBlock);
      const nativeCall = normalizeToolCall(nativeBlock);
      return nativeBlock.id === canonicalBlock.id
        && nativeCall.name === canonicalCall.name
        && isDeepStrictEqual(nativeCall.input, canonicalCall.input);
    }
    return isDeepStrictEqual(nativeBlock.source, canonicalBlock.source);
  }

  for (let sequenceIndex = 0; sequenceIndex < canonicalBlocks.length; sequenceIndex += 1) {
    const { block, index } = canonicalBlocks[sequenceIndex];
    const native = nativeSignificant[sequenceIndex];
    if (native && compatible(block, native.block)) continue;
    if (nativeSignificant.slice(sequenceIndex + 1).some((entry) => compatible(block, entry.block))) {
      return { ok: false, invariant: invariant(
        'ANTHROPIC_CANONICAL_REPLAY_ORDER_MISMATCH',
        `canonical.content[${index}]`,
        block.type,
      ) };
    }
    if (block.type === 'tool_use') {
      if (!native) {
        return { ok: false, invariant: invariant(
          'ANTHROPIC_CANONICAL_TOOL_USE_MISSING',
          `canonical.content[${index}]`,
          block.type,
        ) };
      }
      const canonicalCall = normalizeToolCall(block);
      const nativeCall = normalizeToolCall(native.block);
      if (native.block.id !== block.id) {
        return { ok: false, invariant: invariant(
          'ANTHROPIC_CANONICAL_TOOL_USE_MISSING',
          `canonical.content[${index}]`,
          block.type,
        ) };
      }
      if (nativeCall.name !== canonicalCall.name
          || !isDeepStrictEqual(nativeCall.input, canonicalCall.input)) {
        return { ok: false, invariant: invariant(
          'ANTHROPIC_CANONICAL_TOOL_USE_MISMATCH',
          `canonical.content[${index}]`,
          block.type,
        ) };
      }
      continue;
    }
    return { ok: false, invariant: invariant(
      'ANTHROPIC_CANONICAL_MEDIA_MISSING',
      `canonical.content[${index}]`,
      block.type,
    ) };
  }
  const unclaimed = nativeSignificant[canonicalBlocks.length];
  if (unclaimed) {
    const action = unclaimed.block.type === 'tool_use';
    return { ok: false, invariant: invariant(
      action ? 'ANTHROPIC_NATIVE_TOOL_USE_UNCLAIMED' : 'ANTHROPIC_NATIVE_MEDIA_UNCLAIMED',
      `content[${unclaimed.index}]`,
      unclaimed.block.type,
    ) };
  }
  return { ok: true };
}

function structuralDiagnostics(validation) {
  if (validation?.ok !== false) return [];
  const blockType = validation.invariant?.blockType;
  const code = blockType === 'tool_use'
    ? 'anthropic.invalid_tool_use'
    : (['image', 'document', 'audio'].includes(blockType)
      ? 'anthropic.invalid_media'
      : 'anthropic.invalid_block');
  return [{ code, count: 1 }];
}

function captureAnthropicReplay(content) {
  const normalized = normalizeAnthropicContent(content);
  const validation = validateAnthropicReplayContent(normalized.blocks);
  const diagnostics = mergeDiagnostics(normalized.diagnostics, structuralDiagnostics(validation));
  if (!validation.ok) throw replayRequestInvariantError(validation.invariant, diagnostics);
  return createReplayArtifact({
    provider: 'anthropic',
    codecVersion: ANTHROPIC_REPLAY_CODEC_VERSION,
    content: normalized.blocks,
    diagnostics,
  });
}

function prepareAnthropicReplay(canonicalItem, artifact) {
  const contentIsArray = Array.isArray(artifact?.content);
  const normalized = normalizeAnthropicContent(artifact?.content);
  const diagnostics = mergeDiagnostics(artifact?.diagnostics, normalized.diagnostics);
  const normalizedArtifact = createReplayArtifact({
    provider: 'anthropic',
    codecVersion: ANTHROPIC_REPLAY_CODEC_VERSION,
    content: normalized.blocks,
    diagnostics,
  });
  const blocks = contentIsArray
    ? (normalized.blocks.length > 0
      ? clone(normalized.blocks)
      : clone(canonicalItem?.content ?? normalized.blocks))
    : clone(artifact?.content);
  const validation = validateAnthropicReplayContent(blocks, {
    canonicalItem,
    replayArtifact: normalizedArtifact,
  });
  return { artifact: normalizedArtifact, blocks, diagnostics, validation };
}

const anthropicReplayCodec = Object.freeze({
  provider: 'anthropic',
  codecVersion: ANTHROPIC_REPLAY_CODEC_VERSION,
  diagnosticCodes: ANTHROPIC_REPLAY_DIAGNOSTIC_CODES,
  capture: captureAnthropicReplay,
  prepare: prepareAnthropicReplay,
  validate: validateAnthropicReplayContent,
});

registerReplayCodec('anthropic', anthropicReplayCodec);

function anthropicProviderHistory(content) {
  return captureReplayArtifact('anthropic', content);
}

function normalizeAnthropicReplayContent(content = []) {
  return normalizeAnthropicContent(content).blocks;
}

module.exports = {
  ANTHROPIC_REPLAY_CODEC_VERSION,
  anthropicProviderHistory,
  anthropicReplayCodec,
  captureAnthropicReplay,
  normalizeAnthropicReplayContent,
  prepareAnthropicReplay,
  validateAnthropicReplayContent,
};
