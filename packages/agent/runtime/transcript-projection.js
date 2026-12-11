'use strict';

const REPLAYABLE_PART_TYPES = new Set([
  'message',
  'user',
  'assistant',
  'text',
  'reasoning',
  'tool',
  'diagnostic',
  'compaction',
]);

const DURABLE_NON_REPLAY_PART_TYPES = new Set([
  'artifact',
  'prompt_manifest',
  'snapshot',
  'step_start',
  'step_finish',
  'runtime_thread',
  'runtime_turn',
  'runtime_item',
  'runtime_event',
  'lane_event',
]);

function isReplayableRuntimePart(partType) {
  return REPLAYABLE_PART_TYPES.has(String(partType || ''));
}

function isDurableRuntimePart(partType) {
  const type = String(partType || '');
  return REPLAYABLE_PART_TYPES.has(type) || DURABLE_NON_REPLAY_PART_TYPES.has(type);
}

function isReplayOnlyDiagnostic(record = {}) {
  const data = record && typeof record === 'object' && record.data && typeof record.data === 'object'
    ? record.data
    : {};
  const reason = String(data.reason || data.omittedReason || data.omitted_reason || data.code || '').toLowerCase();
  const evidence = String(data.evidence || '').toLowerCase();
  return Boolean(data.replayOnly || data.replay_only || data.codecOnly || data.codec_only)
    || evidence === 'codec_only'
    || /(?:^|_)(?:replay|history|codec)(?:_|$)/.test(reason);
}

function runtimeProjectionFlags(partType, record = {}) {
  const type = String(partType || '');
  const replayOnlyDiagnostic = type === 'diagnostic' && isReplayOnlyDiagnostic(record);
  return {
    partType: type,
    durable: isDurableRuntimePart(type),
    replayable: replayOnlyDiagnostic ? false : isReplayableRuntimePart(type),
    ctmProjectable: replayOnlyDiagnostic ? false : type !== 'progress',
  };
}

function attachProjectionFlags(record = {}, partType = record.partType || record.type) {
  return {
    ...record,
    runtimeProjection: runtimeProjectionFlags(partType, record),
  };
}

module.exports = {
  DURABLE_NON_REPLAY_PART_TYPES,
  REPLAYABLE_PART_TYPES,
  attachProjectionFlags,
  isDurableRuntimePart,
  isReplayableRuntimePart,
  runtimeProjectionFlags,
};
