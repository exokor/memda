'use strict';

const crypto = require('node:crypto');
const { types: utilTypes } = require('node:util');
const errorSink = require('../lib/error-sink');
const { assertToolPairing, assertWireMessages, toWireMessages } = require('../llm/message-guard');
const { recordContextCompaction } = require('./execution-trace');
const { newId } = require('./model-message');

const COMPACTION_REASONS = Object.freeze([
  'manual',
  'token_pressure',
  'context_overflow',
  'model_transition',
]);

const COMPACTION_REASON_SET = new Set(COMPACTION_REASONS);
const LEGACY_REASON_ALIASES = Object.freeze({
  user_compact: 'manual',
  context_threshold: 'token_pressure',
  stream_pre_turn: 'token_pressure',
  hard_context_overflow: 'context_overflow',
});

// A reservation covers the await in durable persistence. Without it, two
// preparations from the same source could both pass a pre-persist hash check
// and write competing "completed" rows before either swaps live history.
const commitReservations = new WeakMap();

function clone(value) {
  return value == null ? value : structuredClone(value);
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = canonicalize(value[key]);
  }
  return out;
}

function stableCompactionSourceHash(messages) {
  const serialized = JSON.stringify(canonicalize(Array.isArray(messages) ? messages : []));
  return `compaction-source:v1:${crypto.createHash('sha256').update(serialized).digest('hex')}`;
}

function selectPreparationSource(canonical, prepareMessages, selectPrepareMessages) {
  let selected = canonical;
  if (typeof selectPrepareMessages === 'function') {
    selected = selectPrepareMessages(clone(canonical));
    if (selected && typeof selected.then === 'function') {
      throw new TypeError('selectPrepareMessages must be synchronous.');
    }
    if (!Array.isArray(selected)) {
      throw new TypeError('selectPrepareMessages must return a messages array.');
    }
  } else if (Array.isArray(prepareMessages)) {
    if (stableCompactionSourceHash(prepareMessages) !== stableCompactionSourceHash(canonical)) {
      const error = new Error('Precomputed compaction preparation messages do not match the captured canonical source.');
      error.code = 'COMPACTION_SOURCE_CHANGED';
      throw error;
    }
    selected = prepareMessages;
  }
  return clone(selected);
}

function invalidReasonError(reason) {
  const error = new TypeError(`Unknown compaction reason: ${String(reason || '')}`);
  error.code = 'MEMDA_INVALID_COMPACTION_REASON';
  error.reason = String(reason || '');
  return error;
}

function normalizeCompactionReason(reason) {
  const input = String(reason || '').trim();
  const normalized = LEGACY_REASON_ALIASES[input] || input;
  if (!COMPACTION_REASON_SET.has(normalized)) throw invalidReasonError(input);
  return normalized;
}

function readGeneration(messages, state, fallback = 0) {
  for (const value of [
    state?._compactionGeneration,
    state?.compactionGeneration,
    messages?._compactionGeneration,
    messages?.compactionGeneration,
    fallback,
  ]) {
    const number = Number(value);
    if (Number.isFinite(number) && number >= 0) return Math.floor(number);
  }
  return 0;
}

function setGeneration(target, generation) {
  if (!target || typeof target !== 'object') return;
  Object.defineProperty(target, '_compactionGeneration', {
    value: generation,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  if (Object.prototype.hasOwnProperty.call(target, 'compactionGeneration')) {
    Object.defineProperty(target, 'compactionGeneration', {
      ...Object.getOwnPropertyDescriptor(target, 'compactionGeneration'),
      value: generation,
    });
  }
}

function canWriteProperty(target, key) {
  if (!target || typeof target !== 'object') return false;
  const own = Object.getOwnPropertyDescriptor(target, key);
  if (own) return Object.hasOwn(own, 'value') && own.writable === true && own.configurable !== false;
  return Object.isExtensible(target);
}

function assertMutableCommitTargets(messages, state) {
  if (utilTypes.isProxy(messages) || (state && utilTypes.isProxy(state))) {
    const error = new TypeError('Compaction cannot prove atomic mutation safety for proxied commit targets.');
    error.code = 'COMPACTION_TARGET_IMMUTABLE';
    throw error;
  }
  if (Object.isFrozen(messages) || Object.isSealed(messages) || !Object.isExtensible(messages)) {
    const error = new TypeError('Canonical messages array cannot accept an atomic compaction checkpoint.');
    error.code = 'COMPACTION_TARGET_IMMUTABLE';
    throw error;
  }
  for (let index = 0; index < messages.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(messages, String(index));
    if (descriptor && (descriptor.writable === false || descriptor.configurable === false)) {
      const error = new TypeError('Canonical messages array contains immutable slots.');
      error.code = 'COMPACTION_TARGET_IMMUTABLE';
      throw error;
    }
  }
  const length = Object.getOwnPropertyDescriptor(messages, 'length');
  if (length?.writable === false) {
    const error = new TypeError('Canonical messages array has an immutable length.');
    error.code = 'COMPACTION_TARGET_IMMUTABLE';
    throw error;
  }
  for (const key of ['_compactionGeneration', 'compactionGeneration']) {
    const descriptor = Object.getOwnPropertyDescriptor(messages, key);
    if (descriptor && (!Object.hasOwn(descriptor, 'value')
      || descriptor.writable !== true || descriptor.configurable !== true)) {
      const error = new TypeError(`Canonical messages cannot safely update ${key}.`);
      error.code = 'COMPACTION_TARGET_IMMUTABLE';
      throw error;
    }
  }
  if (state && typeof state === 'object') {
    if (Object.isFrozen(state) || Object.isSealed(state)
      || !canWriteProperty(state, '_lastCompactionSummary')
      || !canWriteProperty(state, '_compactionGeneration')) {
      const error = new TypeError('Compaction state cannot accept the committed checkpoint metadata.');
      error.code = 'COMPACTION_TARGET_IMMUTABLE';
      throw error;
    }
    for (const key of ['compactionGeneration', '_compactionRolloverCount']) {
      const descriptor = Object.getOwnPropertyDescriptor(state, key);
      if (descriptor && (!Object.hasOwn(descriptor, 'value')
        || descriptor.writable !== true || descriptor.configurable !== true)) {
        const error = new TypeError(`Compaction state cannot safely update ${key}.`);
        error.code = 'COMPACTION_TARGET_IMMUTABLE';
        throw error;
      }
    }
  }
}

function lifecycleEmitter(callback, base) {
  return (status, detail = {}) => {
    try {
      callback?.({ ...base, ...detail, status });
    } catch (error) {
      errorSink.report('compaction-transaction:lifecycle', error, { operationId: base.operationId, status });
    }
  };
}

function failedResult({ operationId, reason, sourceGeneration, code, message, prepared = null }) {
  return {
    ...(prepared && typeof prepared === 'object' ? prepared : {}),
    compacted: false,
    status: 'failed',
    operationId,
    reason,
    sourceGeneration,
    code,
    message,
    historyUnchanged: true,
  };
}

function providerContext(provider, model, service) {
  const value = provider || service?.provider || null;
  return {
    provider: typeof value === 'string'
      ? value
      : value?.type || value?.provider || value?.providerType || '',
    model: model || service?.model || value?.model || '',
  };
}

function assertCompactionCandidate(messages, context) {
  if (!Array.isArray(messages) || messages.length === 0) {
    const error = new Error('Compaction candidate must contain messages.');
    error.code = 'COMPACTION_CANDIDATE_INVALID';
    throw error;
  }
  assertToolPairing(messages, { ...context, strict: true });
  const wire = toWireMessages(messages, context);
  assertWireMessages(wire, context);
  assertToolPairing(wire, { ...context, strict: true });
  return messages;
}

function scheduleCommittedJournal(journal, prepared, context) {
  if (!journal?.runId) return;
  const { extractDecisionContent, scheduleJournalSegment } = require('./session-journal');
  scheduleJournalSegment(journal.brain, {
    runId: journal.runId,
    sessionId: journal.sessionId || context.sessionId,
    internalSessionId: context.sessionId,
    repoKey: journal.repoKey || context.cwd,
    compactionId: context.operationId,
    summary: prepared.summary || '',
    decisionContent: extractDecisionContent(prepared.summaryMessages || []),
    reason: context.reason,
    timestamp: context.timestamp,
  }, {
    dispatcher: journal.dispatcher,
    onError: journal.onError,
  });
}

async function runCompactionTransaction({
  messages,
  prepareMessages = null,
  selectPrepareMessages = null,
  compactionService,
  reason,
  sessionId = '',
  cwd = '',
  transcript = null,
  durability = '',
  state = null,
  trace = null,
  journal = null,
  sessionMemory = null,
  signal = null,
  generation = 0,
  sourceSnapshotId = '',
  provider = '',
  model = '',
  onLifecycle = null,
  prepareOptions = {},
} = {}) {
  // Type the reason before taking a snapshot or invoking any caller/provider.
  const normalizedReason = normalizeCompactionReason(reason);
  const operationId = String(prepareOptions.operationId || newId('compaction'));
  const requestedDurability = String(durability || '').trim();
  const durabilityMode = requestedDurability === 'ephemeral' ? 'ephemeral' : 'durable';
  const earlyFailure = (code, message) => failedResult({
    operationId,
    reason: normalizedReason,
    sourceGeneration: Number(generation) || 0,
    code,
    message,
  });
  if (utilTypes.isProxy(messages) || (state && utilTypes.isProxy(state))) {
    return earlyFailure('COMPACTION_TARGET_IMMUTABLE', 'Compaction cannot prove atomic mutation safety for proxied commit targets.');
  }
  if (!Array.isArray(messages)) throw new TypeError('Compaction requires a caller-owned messages array.');
  if (!compactionService) throw new TypeError('Compaction requires a preparation service.');
  const prepare = typeof compactionService.prepare === 'function'
    ? compactionService.prepare.bind(compactionService)
    : typeof compactionService.compact === 'function'
      ? compactionService.compact.bind(compactionService)
      : null;
  if (!prepare) throw new TypeError('Compaction service must expose prepare().');
  if (durabilityMode === 'durable' && !transcript) {
    return earlyFailure('COMPACTION_DURABILITY_REQUIRED', 'Durable compaction requires a transcript checkpoint; use durability:"ephemeral" explicitly for headless operation.');
  }
  if (durabilityMode === 'durable'
    && (typeof transcript.commitCompactionCheckpoint !== 'function'
      || typeof transcript.captureCompactionSource !== 'function')) {
    return earlyFailure('COMPACTION_DURABILITY_UNSUPPORTED', 'Configured transcript does not support atomic compaction checkpoints.');
  }

  try {
    assertMutableCommitTargets(messages, state);
  } catch (error) {
    return earlyFailure('COMPACTION_TARGET_IMMUTABLE', error?.message || String(error));
  }

  let source;
  let preparationSource;
  let sourceHash;
  let sourceGeneration;
  let durableSourceToken = null;
  let capturedSourceChanged = false;
  try {
    if (durabilityMode === 'durable') {
      const captured = await transcript.captureCompactionSource({
        sessionId,
        cwd,
        snapshotLive: () => {
          const canonical = clone(messages);
          return {
            source: canonical,
            preparationSource: selectPreparationSource(canonical, prepareMessages, selectPrepareMessages),
            sourceHash: stableCompactionSourceHash(canonical),
            sourceGeneration: readGeneration(messages, state, generation),
          };
        },
      });
      durableSourceToken = captured?.durableSourceToken || null;
      capturedSourceChanged = Boolean(captured?.sourceChanged);
      ({ source, preparationSource, sourceHash, sourceGeneration } = captured?.snapshot || {});
    } else {
      source = clone(messages);
      preparationSource = selectPreparationSource(source, prepareMessages, selectPrepareMessages);
      sourceHash = stableCompactionSourceHash(source);
      sourceGeneration = readGeneration(messages, state, generation);
    }
  } catch (error) {
    return earlyFailure('COMPACTION_PERSISTENCE_FAILED', error?.message || String(error));
  }
  const replacementGeneration = sourceGeneration + 1;
  const base = { operationId, reason: normalizedReason, sourceGeneration, sourceHash };
  const emitLifecycle = lifecycleEmitter(onLifecycle, base);
  emitLifecycle('started');

  if (capturedSourceChanged) {
    const failed = failedResult({
      ...base,
      code: 'COMPACTION_SOURCE_CHANGED',
      message: 'Durable transcript changed while compaction source was being captured.',
    });
    emitLifecycle('failed', { code: failed.code });
    return failed;
  }

  const cancelled = () => Boolean(signal?.aborted);
  if (cancelled()) {
    const failed = failedResult({
      ...base,
      code: 'COMPACTION_CANCELLED',
      message: 'Context compaction was cancelled before preparation.',
    });
    emitLifecycle('failed', { code: failed.code });
    return failed;
  }

  let prepared;
  try {
    if (sessionMemory && typeof sessionMemory.precompact === 'function') {
      await sessionMemory.precompact({
        messages: clone(preparationSource),
        sessionId,
        cwd,
        reason: normalizedReason,
        signal,
      });
      if (cancelled()) {
        const failed = failedResult({
          ...base,
          code: 'COMPACTION_CANCELLED',
          message: 'Context compaction was cancelled during the precompact hook.',
        });
        emitLifecycle('failed', { code: failed.code });
        return failed;
      }
    }
    prepared = await prepare(preparationSource, {
      ...prepareOptions,
      operationId,
      sessionId,
      cwd,
      reason: normalizedReason,
      signal,
    });
  } catch (error) {
    const failed = failedResult({
      ...base,
      code: error?.code === 'MEMDA_INVALID_COMPACTION_REASON'
        ? error.code
        : 'COMPACTION_PREPARATION_FAILED',
      message: error?.message || String(error),
    });
    emitLifecycle('failed', { code: failed.code });
    return failed;
  }

  if (!prepared?.compacted || !Array.isArray(prepared.messages)) {
    const failed = failedResult({
      ...base,
      code: prepared?.code || 'COMPACTION_NOT_NEEDED',
      message: prepared?.message || 'Context did not have a compactable prefix.',
      prepared,
    });
    emitLifecycle('failed', { code: failed.code });
    return failed;
  }

  emitLifecycle('prepared', {
    tokensBefore: prepared.tokensBeforeCompaction,
    tokensAfter: prepared.tokensAfterCompaction,
  });

  try {
    assertCompactionCandidate(prepared.messages, providerContext(provider, model, compactionService));
  } catch (error) {
    const failed = failedResult({
      ...base,
      code: 'COMPACTION_CANDIDATE_INVALID',
      message: error?.message || String(error),
    });
    emitLifecycle('failed', { code: failed.code });
    return failed;
  }

  if (cancelled()) {
    const failed = failedResult({
      ...base,
      code: 'COMPACTION_CANCELLED',
      message: 'Context compaction was cancelled before commit.',
    });
    emitLifecycle('failed', { code: failed.code });
    return failed;
  }

  const sourceStillMatches = stableCompactionSourceHash(messages) === sourceHash
    && readGeneration(messages, state, sourceGeneration) === sourceGeneration;
  const reservation = commitReservations.get(messages);
  if (!sourceStillMatches || reservation) {
    const failed = failedResult({
      ...base,
      code: 'COMPACTION_SOURCE_CHANGED',
      message: 'Canonical context changed while compaction was preparing.',
    });
    emitLifecycle('failed', { code: failed.code });
    return failed;
  }

  const reservationToken = Object.freeze({ operationId, sourceHash, sourceGeneration });
  commitReservations.set(messages, reservationToken);
  const timestamp = prepared.metadata?.timestamp || new Date().toISOString();
  const metadata = {
    ...(prepared.metadata || {}),
    compactionId: operationId,
    operation_id: operationId,
    status: 'completed',
    reason: normalizedReason,
    sessionId,
    cwd,
    timestamp,
    source_generation: sourceGeneration,
    generation: replacementGeneration,
    source_snapshot_id: String(sourceSnapshotId || ''),
    source_hash: sourceHash,
    target_hash: stableCompactionSourceHash(prepared.messages),
    tokens_before: prepared.tokensBeforeCompaction || 0,
    tokens_after: prepared.tokensAfterCompaction || 0,
    summary: prepared.summary || '',
    summary_degraded: Boolean(prepared.summaryDegraded),
    summary_degraded_reason: prepared.summaryDegradedReason || null,
    messages: clone(prepared.messages),
  };

  const row = { sessionId, cwd, partType: 'compaction', data: metadata };
  let liveFailureCode = '';
  let applied = false;
  const validateLive = () => {
    if (cancelled()) {
      liveFailureCode = 'COMPACTION_CANCELLED';
      return false;
    }
    let matches = false;
    try {
      matches = commitReservations.get(messages) === reservationToken
        && stableCompactionSourceHash(messages) === sourceHash
        && readGeneration(messages, state, sourceGeneration) === sourceGeneration;
    } catch {
      matches = false;
    }
    if (!matches) liveFailureCode = 'COMPACTION_SOURCE_CHANGED';
    return matches;
  };
  const applyLive = () => {
    if (!validateLive()) return false;
    messages.splice(0, messages.length, ...clone(prepared.messages));
    setGeneration(messages, replacementGeneration);
    if (state && typeof state === 'object') {
      Object.defineProperty(state, '_lastCompactionSummary', {
        value: prepared.summary || '', enumerable: true, configurable: true, writable: true,
      });
      setGeneration(state, replacementGeneration);
      if (Number.isFinite(prepared.metadata?.rollover_count)) {
        Object.defineProperty(state, '_compactionRolloverCount', {
          value: prepared.metadata.rollover_count, enumerable: false, configurable: true, writable: true,
        });
      }
    }
    applied = true;
    return true;
  };

  let checkpoint;
  try {
    if (durabilityMode === 'ephemeral') {
      checkpoint = validateLive() && applyLive()
        ? { committed: true, durability: 'ephemeral' }
        : { committed: false, code: liveFailureCode };
    } else {
      checkpoint = await transcript.commitCompactionCheckpoint({
        sessionId,
        cwd,
        operationId,
        expectedDurableSourceToken: durableSourceToken,
        targetHash: metadata.target_hash,
        row,
        validateLive,
        applyLive,
      });
    }
  } catch (error) {
    const failed = failedResult({
      ...base,
      code: error?.code === 'COMPACTION_SOURCE_CHANGED' || error?.code === 'COMPACTION_CANCELLED'
        ? error.code
        : 'COMPACTION_PERSISTENCE_FAILED',
      message: error?.message || String(error),
    });
    emitLifecycle('failed', { code: failed.code });
    return failed;
  } finally {
    if (commitReservations.get(messages) === reservationToken) commitReservations.delete(messages);
  }

  if (!checkpoint?.committed || !applied) {
    const code = liveFailureCode || checkpoint?.code || 'COMPACTION_PERSISTENCE_FAILED';
    const failed = failedResult({
      ...base,
      code,
      message: code === 'COMPACTION_CANCELLED'
        ? 'Context compaction was cancelled before its durable checkpoint.'
        : code === 'COMPACTION_SOURCE_CHANGED'
          ? 'Canonical context changed before its durable checkpoint.'
          : 'The compaction checkpoint was not committed.',
    });
    emitLifecycle('failed', { code });
    return failed;
  }

  emitLifecycle('committed', { replacementGeneration });

  try {
    scheduleCommittedJournal(journal, prepared, { operationId, reason: normalizedReason, sessionId, cwd, timestamp });
  } catch (error) {
    errorSink.report('compaction-transaction:journal', error, { operationId, sessionId });
  }
  const result = {
    ...prepared,
    compacted: true,
    status: 'completed',
    operationId,
    sourceGeneration,
    replacementGeneration,
    durability: durabilityMode,
    historyUnchanged: false,
    metadata,
  };
  try {
    recordContextCompaction(trace, result);
  } catch (error) {
    errorSink.report('compaction-transaction:trace', error, { operationId, sessionId });
  }
  emitLifecycle('completed', {
    replacementGeneration,
    tokensBefore: prepared.tokensBeforeCompaction,
    tokensAfter: prepared.tokensAfterCompaction,
  });
  return result;
}

module.exports = {
  COMPACTION_REASONS,
  normalizeCompactionReason,
  runCompactionTransaction,
  stableCompactionSourceHash,
  _private: { assertCompactionCandidate },
};
