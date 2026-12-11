'use strict';

const crypto = require('node:crypto');

const MAX_ARGS_BYTES = 64 * 1024;
const UNSAFE_KEY = /^(?:__proto__|prototype|constructor)$/i;

function stableValue(value, path = 'args') {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map((item, index) => stableValue(item, `${path}[${index}]`));
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError(`${path} must be plain JSON`);
  }
  const output = {};
  for (const key of Object.keys(value).sort()) {
    if (UNSAFE_KEY.test(key)) throw new TypeError(`${path} contains unsafe key ${key}`);
    output[key] = stableValue(value[key], `${path}.${key}`);
  }
  return output;
}

function normalizeArgs(value) {
  const args = stableValue(value == null ? {} : value);
  const json = JSON.stringify(args);
  if (Buffer.byteLength(json) > MAX_ARGS_BYTES) throw new TypeError(`args exceed ${MAX_ARGS_BYTES} bytes`);
  return { args, json, argsDigest: crypto.createHash('sha256').update(json).digest('hex') };
}

function continuationRef({ operationName, providerTurnId, toolCallId }) {
  const identity = { operationName: String(operationName), providerTurnId: String(providerTurnId), toolCallId: String(toolCallId) };
  if (Object.values(identity).some((value) => !value.trim())) throw new TypeError('continuation identity is incomplete');
  return `continuation_${crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`;
}

function continuationResultDigest(result) {
  return crypto.createHash('sha256').update(JSON.stringify(stableValue({
    text: String(result?.text || ''), source: String(result?.source || 'registered_continuation'),
  }, 'result'))).digest('hex');
}

function typedContinuationReceipt(binding, result, receipt = {}) {
  return {
    receiptId: String(receipt.receiptId || ''),
    idempotencyKey: String(receipt.idempotencyKey || ''),
    operationName: String(binding.operationName || ''),
    argsDigest: String(binding.argsDigest || ''),
    resultDigest: continuationResultDigest(result),
  };
}

class ContinuationResolverRegistry {
  constructor({ operations = [] } = {}) {
    this.operations = new Map();
    for (const operation of operations) this.register(operation);
  }

  register(operation = {}) {
    const operationName = String(operation.operationName || '').trim();
    if (!operationName || operationName.length > 128) throw new TypeError('operationName is required');
    const safeRecovery = operation.idempotent === true
      || (operation.idempotent === false && operation.recovery === 'explicit_retry_after_unknown');
    if (operation.replayable !== true || !safeRecovery || typeof operation.executeOnce !== 'function') {
      throw new TypeError('continuation operations must declare a safe replay policy and implement executeOnce');
    }
    this.operations.set(operationName, Object.freeze({ ...operation, operationName }));
    return this;
  }

  createBinding({ operationName, args, providerTurnId, toolCallId }) {
    if (!this.operations.has(String(operationName))) {
      const error = new Error(`operation ${operationName} is not registered for durable replay`);
      error.code = 'GOAL_CONTINUATION_OPERATION_NOT_REPLAYABLE';
      throw error;
    }
    const normalized = normalizeArgs(args);
    return {
      operationName: String(operationName), args: normalized.args, argsDigest: normalized.argsDigest,
      retryOperationRef: continuationRef({ operationName, providerTurnId, toolCallId }),
      callIdentity: { providerTurnId: String(providerTurnId), toolCallId: String(toolCallId) },
    };
  }

  async resolve(binding = {}) {
    const operation = this.operations.get(String(binding.operationName || ''));
    if (!operation) {
      const error = new Error(`registered continuation operation ${binding.operationName || ''} is unavailable`);
      error.code = 'GOAL_CONTINUATION_RESOLVER_UNAVAILABLE';
      throw error;
    }
    const normalized = normalizeArgs(binding.args);
    if (normalized.argsDigest !== binding.argsDigest
      || continuationRef({ operationName: binding.operationName, ...binding.callIdentity }) !== binding.retryOperationRef) {
      const error = new Error('continuation binding integrity check failed');
      error.code = 'GOAL_CONTINUATION_BINDING_INVALID';
      throw error;
    }
    const fallback = binding.resolution;
    const protectedFallback = fallback?.fallbackPayload;
    const protectedContent = protectedFallback?.content;
    const protectedDigest = typeof protectedContent === 'string'
      ? crypto.createHash('sha256').update(protectedContent).digest('hex') : '';
    if (['paste', 'upload', 'retry'].includes(fallback?.action)
      && ['manual', 'connector'].includes(fallback?.source)
      && fallback?.metadata?.bypassOriginalOperation === true
      && typeof fallback?.metadata?.revision === 'string' && fallback.metadata.revision
      && protectedFallback?.source === fallback.source
      && protectedFallback?.revision === fallback.metadata.revision
      && typeof protectedContent === 'string' && protectedContent.trim()
      && Buffer.byteLength(protectedContent) === protectedFallback.byteLength
      && Buffer.byteLength(protectedContent) <= 2 * 1024 * 1024
      && protectedDigest === protectedFallback.contentDigest) {
      const result = { text: fallback.text, source: fallback.source };
      return {
        result,
        protectedFallbackPayload: { content: protectedContent, source: fallback.source,
          revision: protectedFallback.revision, contentDigest: protectedDigest },
        receipt: {
          receiptId: `fallback_receipt_${crypto.createHash('sha256').update(`${binding.interactionId}:${binding.idempotencyKey}:${protectedDigest}`).digest('hex')}`,
          idempotencyKey: binding.idempotencyKey,
          operationName: binding.operationName,
          argsDigest: binding.argsDigest,
          resultDigest: continuationResultDigest(result),
        },
      };
    }
    const executed = await operation.executeOnce({ ...binding, args: normalized.args });
    const receipt = executed?.receipt;
    const result = executed?.result;
    const normalizedResult = result && { text: result.text, source: result.source || 'registered_continuation' };
    if (!receipt || receipt.idempotencyKey !== binding.idempotencyKey
      || typeof receipt.receiptId !== 'string' || !receipt.receiptId.trim()
      || !result || typeof result.text !== 'string' || !result.text.trim()
      || receipt.operationName !== binding.operationName
      || receipt.argsDigest !== binding.argsDigest
      || receipt.resultDigest !== continuationResultDigest(normalizedResult)) {
      const error = new Error('continuation executeOnce returned an invalid durable receipt');
      error.code = 'GOAL_CONTINUATION_RECEIPT_INVALID';
      throw error;
    }
    return { result: normalizedResult, receipt };
  }
}

module.exports = { ContinuationResolverRegistry, normalizeContinuationArgs: normalizeArgs, continuationRef,
  continuationResultDigest, typedContinuationReceipt };
