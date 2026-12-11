'use strict';

const crypto = require('node:crypto');

const REPLAY_ARTIFACT_SCHEMA_VERSION = 1;
const MAX_REPLAY_DIAGNOSTIC_COUNT = 100;
const codecs = new Map();

function clone(value) {
  if (value === undefined || value === null) return value;
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}

function providerKey(provider) {
  return String(provider || '').trim().toLowerCase();
}

function createReplayArtifact({ provider, codecVersion, content = [], diagnostics = [] } = {}) {
  const normalizedProvider = providerKey(provider);
  if (!normalizedProvider) throw new TypeError('Replay artifact provider is required.');
  if (typeof codecVersion !== 'string' || codecVersion.trim().length === 0) {
    throw new TypeError('Replay artifact codecVersion is required.');
  }
  return {
    provider: normalizedProvider,
    schemaVersion: REPLAY_ARTIFACT_SCHEMA_VERSION,
    codecVersion,
    content: clone(content),
    diagnostics: clone(Array.isArray(diagnostics) ? diagnostics : []),
  };
}

function registerReplayCodec(provider, codec) {
  let normalizedProvider = providerKey(provider);
  let candidate = codec;
  if (provider && typeof provider === 'object' && codec === undefined) {
    candidate = provider;
    normalizedProvider = providerKey(candidate.provider);
  }
  if (!normalizedProvider) throw new TypeError('Replay codec provider is required.');
  if (!candidate || typeof candidate !== 'object') throw new TypeError('Replay codec is required.');
  for (const method of ['capture', 'prepare', 'validate']) {
    if (typeof candidate[method] !== 'function') {
      throw new TypeError(`Replay codec ${normalizedProvider} must implement ${method}().`);
    }
  }
  if (typeof candidate.codecVersion !== 'string' || candidate.codecVersion.trim().length === 0) {
    throw new TypeError(`Replay codec ${normalizedProvider} must declare codecVersion.`);
  }
  codecs.set(normalizedProvider, candidate);
  return candidate;
}

function getReplayCodec(provider) {
  return codecs.get(providerKey(provider)) || null;
}

function sanitizeCodecDiagnostics(codec, diagnostics) {
  const allowedCodes = new Set(Array.isArray(codec?.diagnosticCodes)
    ? codec.diagnosticCodes.filter((code) => typeof code === 'string' && code.length > 0)
    : []);
  if (allowedCodes.size === 0) return [];

  const counts = new Map();
  for (const diagnostic of Array.isArray(diagnostics) ? diagnostics : []) {
    const code = typeof diagnostic === 'string' ? diagnostic : diagnostic?.code;
    if (!allowedCodes.has(code)) continue;
    const count = Number.isInteger(diagnostic?.count) && diagnostic.count > 0
      ? diagnostic.count
      : 1;
    counts.set(code, Math.min(
      MAX_REPLAY_DIAGNOSTIC_COUNT,
      (counts.get(code) || 0) + Math.min(count, MAX_REPLAY_DIAGNOSTIC_COUNT),
    ));
  }
  return [...counts].map(([code, count]) => ({ code, count }));
}

function sanitizeReplayDiagnostics(provider, diagnostics) {
  return sanitizeCodecDiagnostics(getReplayCodec(provider), diagnostics);
}

function requireReplayCodec(provider) {
  const normalizedProvider = providerKey(provider);
  const codec = getReplayCodec(normalizedProvider);
  if (!codec) {
    throw unsupportedArtifactError(
      normalizedProvider || 'unknown',
      'no replay codec is registered for the claimed provider history',
    );
  }
  return { provider: normalizedProvider, codec };
}

function unsupportedArtifactError(provider, detail) {
  const error = new Error(`Replay artifact for ${provider} is not supported: ${detail}`);
  error.code = 'MEMDA_UNSUPPORTED_REPLAY_ARTIFACT';
  error.status = 400;
  error.providerError = {
    code: 'AI_PROVIDER_ERROR',
    type: 'request_invariant',
    severity: 'error',
    title: 'Memda request invariant failed',
    message: `Memda refused an unsupported ${provider} replay artifact. No provider call was made.`,
    rawMessage: detail,
    status: 400,
    provider,
  };
  return error;
}

function assertSupportedInputArtifact(artifact, provider, codec) {
  const hasSchemaVersion = artifact?.schemaVersion !== undefined;
  const hasCodecVersion = artifact?.codecVersion !== undefined;
  if (!hasSchemaVersion && !hasCodecVersion) return;
  if (artifact?.schemaVersion !== REPLAY_ARTIFACT_SCHEMA_VERSION) {
    throw unsupportedArtifactError(provider, 'schemaVersion is unsupported');
  }
  if (artifact?.codecVersion !== codec.codecVersion) {
    throw unsupportedArtifactError(provider, 'codecVersion is unsupported');
  }
}

function replayRequestInvariantError(invariant, diagnostics = []) {
  const provider = providerKey(invariant?.provider) || 'unknown';
  const code = String(invariant?.code || 'UNKNOWN_REPLAY_INVARIANT');
  const path = String(invariant?.path || 'content');
  const error = new Error(`Replay artifact for ${provider} violates ${code} at ${path}.`);
  error.code = 'MEMDA_REPLAY_REQUEST_INVARIANT';
  error.status = 400;
  error.replayInvariant = clone(invariant);
  error.replayDiagnostics = sanitizeReplayDiagnostics(provider, diagnostics);
  error.providerError = {
    code: 'AI_PROVIDER_ERROR',
    type: 'request_invariant',
    severity: 'error',
    title: 'Memda request invariant failed',
    message: `Memda refused invalid ${provider} replay history. No provider call was made.`,
    rawMessage: `${code} at ${path}`,
    status: 400,
    provider,
  };
  return error;
}

function normalizedArtifact(value, provider, codec) {
  const artifact = value?.artifact || value;
  if (!artifact || typeof artifact !== 'object') {
    throw new TypeError(`Replay codec ${provider} did not return an artifact.`);
  }
  if (providerKey(artifact.provider) !== provider) {
    throw new TypeError(`Replay codec ${provider} returned an artifact for another provider.`);
  }
  if (artifact.schemaVersion !== REPLAY_ARTIFACT_SCHEMA_VERSION) {
    throw new TypeError(`Replay codec ${provider} returned unsupported schemaVersion ${String(artifact.schemaVersion)}.`);
  }
  if (artifact.codecVersion !== codec.codecVersion) {
    throw new TypeError(`Replay codec ${provider} returned unexpected codecVersion ${String(artifact.codecVersion)}.`);
  }
  return createReplayArtifact({
    provider,
    codecVersion: codec.codecVersion,
    content: artifact.content,
    diagnostics: sanitizeCodecDiagnostics(codec, artifact.diagnostics),
  });
}

function normalizedInputArtifact(artifact, provider, codec) {
  if (artifact?.schemaVersion === undefined && artifact?.codecVersion === undefined) {
    return createReplayArtifact({
      provider,
      codecVersion: codec.codecVersion,
      content: artifact?.content,
      diagnostics: sanitizeCodecDiagnostics(codec, artifact?.diagnostics),
    });
  }
  return normalizedArtifact(artifact, provider, codec);
}

function captureReplayArtifact(provider, rawResponse, capabilities = {}) {
  const resolved = requireReplayCodec(provider);
  const captured = resolved.codec.capture(clone(rawResponse), clone(capabilities));
  const artifact = normalizedArtifact(captured, resolved.provider, resolved.codec);
  const validation = resolved.codec.validate(artifact.content, clone(capabilities));
  if (validation?.ok === false) {
    throw replayRequestInvariantError(validation.invariant, artifact.diagnostics);
  }
  return artifact;
}

function prepareReplayArtifact(artifact, { canonicalItem = null, capabilities = {} } = {}) {
  const resolved = requireReplayCodec(artifact?.provider);
  assertSupportedInputArtifact(artifact, resolved.provider, resolved.codec);
  const prepared = resolved.codec.prepare(
    clone(canonicalItem),
    clone(artifact),
    clone(capabilities),
  );
  if (!prepared || typeof prepared !== 'object') {
    throw new TypeError(`Replay codec ${resolved.provider} did not return a prepared result.`);
  }
  const normalized = prepared.artifact === undefined
    ? normalizedInputArtifact(artifact, resolved.provider, resolved.codec)
    : normalizedArtifact(prepared.artifact, resolved.provider, resolved.codec);
  const blocks = Object.prototype.hasOwnProperty.call(prepared, 'blocks')
    ? clone(prepared.blocks)
    : clone(normalized.content);
  const diagnostics = sanitizeCodecDiagnostics(resolved.codec, Array.isArray(prepared.diagnostics)
    ? prepared.diagnostics
    : normalized.diagnostics);
  const validationCapabilities = {
    ...clone(capabilities),
    canonicalItem: clone(canonicalItem),
    replayArtifact: clone(normalized),
  };
  const validation = resolved.codec.validate(blocks, validationCapabilities);
  return { artifact: normalized, blocks, diagnostics, validation: clone(validation) };
}

function validateReplayArtifact(artifact, capabilities = {}) {
  const resolved = requireReplayCodec(artifact?.provider);
  assertSupportedInputArtifact(artifact, resolved.provider, resolved.codec);
  return clone(resolved.codec.validate(clone(artifact?.content), clone(capabilities)));
}

function fingerprintPath(path) {
  return String(path || '')
    .trim()
    .replace(/\[\d+\]/g, '[]')
    .replace(/\d+/g, '#')
    .slice(0, 256);
}

function stableReplayFingerprint(invariant = {}, context = {}) {
  const provider = providerKey(context.provider || invariant.provider) || 'unknown';
  const material = {
    version: 1,
    provider,
    channel: String(invariant.channel || 'request_invariant').trim().toLowerCase(),
    code: String(invariant.code || 'UNKNOWN_REPLAY_INVARIANT').trim().toUpperCase(),
    path: fingerprintPath(invariant.path),
    blockType: String(invariant.blockType || '').trim().toLowerCase(),
    field: String(invariant.field || '').trim().toLowerCase(),
    offendingShape: invariant.offendingShape && typeof invariant.offendingShape === 'object'
      ? invariant.offendingShape
      : null,
    modelFamily: String(context.modelFamily || invariant.modelFamily || '').trim().toLowerCase(),
  };
  const digest = crypto.createHash('sha256').update(JSON.stringify(material)).digest('hex').slice(0, 32);
  return `reqinv:v1:${provider}:${digest}`;
}

module.exports = {
  REPLAY_ARTIFACT_SCHEMA_VERSION,
  captureReplayArtifact,
  createReplayArtifact,
  getReplayCodec,
  prepareReplayArtifact,
  registerReplayCodec,
  replayRequestInvariantError,
  sanitizeReplayDiagnostics,
  stableReplayFingerprint,
  validateReplayArtifact,
};
