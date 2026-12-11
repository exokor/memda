'use strict';

/**
 * Fast token estimation utilities for context compaction.
 * Uses chars/4 with a 1.2x safety margin (overestimates slightly — safer than underestimating).
 */

const CHARS_PER_TOKEN = 4;
const SAFETY_MARGIN = 1.2;
const MIN_CALIBRATION_RATIO = 0.55;
const MAX_CALIBRATION_RATIO = 2.75;
const CALIBRATION_ALPHA = 0.2;

// Full-size image fallback. Anthropic resizes images so the longest edge is
// <=1568px and charges roughly (w*h)/750 tokens, capping near ~1600 for a
// full-size screenshot. When dimensions are known we estimate the scaled area;
// otherwise we use this conservative fallback. This avoids both image-blind
// undercounting for references and base64-payload overcounting for inline data.
const IMAGE_TOKEN_COST = 1600;
const modelCalibration = new Map();
const MODEL_CALIBRATION_MAX_ENTRIES = 256;
const calibrationMetrics = { hits: 0, misses: 0, evictions: 0 };

function calibrationKey({ provider = '', model = '' } = {}) {
  return `${provider || 'default'}:${model || 'default'}`;
}

function clampRatio(ratio) {
  if (!Number.isFinite(ratio) || ratio <= 0) return 1;
  return Math.min(MAX_CALIBRATION_RATIO, Math.max(MIN_CALIBRATION_RATIO, ratio));
}

function recordTokenEstimateFeedback({ provider = '', model = '', estimated, actual } = {}) {
  const est = Number(estimated);
  const act = Number(actual);
  if (!Number.isFinite(est) || est <= 0 || !Number.isFinite(act) || act <= 0) return null;
  const key = calibrationKey({ provider, model });
  const nextRatio = clampRatio(act / est);
  const prev = modelCalibration.get(key);
  const ratio = prev ? (prev.ratio * (1 - CALIBRATION_ALPHA)) + (nextRatio * CALIBRATION_ALPHA) : nextRatio;
  const record = {
    provider,
    model,
    ratio: clampRatio(ratio),
    samples: (prev?.samples || 0) + 1,
    updatedAt: Date.now(),
  };
  if (modelCalibration.has(key)) modelCalibration.delete(key);
  modelCalibration.set(key, record);
  while (modelCalibration.size > MODEL_CALIBRATION_MAX_ENTRIES) {
    modelCalibration.delete(modelCalibration.keys().next().value);
    calibrationMetrics.evictions += 1;
  }
  return record;
}

function calibrationRatio({ provider = '', model = '' } = {}) {
  const key = calibrationKey({ provider, model });
  const value = modelCalibration.get(key);
  if (!value) { calibrationMetrics.misses += 1; return 1; }
  modelCalibration.delete(key);
  modelCalibration.set(key, value);
  calibrationMetrics.hits += 1;
  return value.ratio || 1;
}

function applyCalibration(tokens, opts = {}) {
  const ratio = calibrationRatio(opts);
  return Math.ceil(Number(tokens || 0) * ratio);
}

/**
 * Estimate token count for a string.
 * @param {string} text
 * @returns {number}
 */
function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil((text.length / CHARS_PER_TOKEN) * SAFETY_MARGIN);
}

function estimateImageTokens(block = {}) {
  const width = Number(block.width || block.w || block.image_width || block.source?.width || block.metadata?.width);
  const height = Number(block.height || block.h || block.image_height || block.source?.height || block.metadata?.height);
  if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
    const scaledLongest = Math.min(1568, Math.max(width, height));
    const scale = scaledLongest / Math.max(width, height);
    const scaledPixels = Math.ceil(width * scale) * Math.ceil(height * scale);
    return Math.min(IMAGE_TOKEN_COST, Math.max(256, Math.ceil(scaledPixels / 750)));
  }
  return IMAGE_TOKEN_COST;
}

/**
 * Estimate tokens for a single structured content block. Images are billed at a
 * flat rate (see IMAGE_TOKEN_COST); other blocks fall back to a chars/4 estimate
 * of their text/JSON. tool_result content can itself be an array of blocks
 * (e.g. a screenshot result), so image-bearing nested content is walked too.
 */
function estimateBlockTokens(block) {
  if (block == null) return 0;
  if (typeof block === 'string') return estimateTokens(block);
  if (block.type === 'image' || block.type === 'image_url') return estimateImageTokens(block);
  if (block.type === 'text') return estimateTokens(block.text || '');
  if (block.type === 'tool_use') {
    return estimateTokens(JSON.stringify(block.input || {})) + estimateTokens(block.name || '');
  }
  if (block.type === 'tool_result') {
    const content = block.content;
    if (typeof content === 'string') return estimateTokens(content);
    if (Array.isArray(content)) return content.reduce((sum, b) => sum + estimateBlockTokens(b), 0);
    return estimateTokens(JSON.stringify(content || ''));
  }
  return estimateTokens(JSON.stringify(block));
}

/**
 * Estimate total tokens across an array of messages.
 * Handles both string content and structured content blocks (tool_use, tool_result, image, etc.).
 * @param {Array} messages - Array of { role, content } objects
 * @returns {number}
 */
function estimateMessagesTokens(messages, opts = {}) {
  if (!messages || !Array.isArray(messages)) return 0;
  let total = 0;
  for (const msg of messages) {
    if (!msg) continue;
    if (typeof msg.content === 'string') {
      total += estimateTokens(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content) total += estimateBlockTokens(block);
    }
    // Add small overhead per message for role, etc.
    total += 4;
  }
  return opts.provider || opts.model ? applyCalibration(total, opts) : total;
}

module.exports = {
  estimateTokens,
  estimateMessagesTokens,
  estimateBlockTokens,
  estimateImageTokens,
  recordTokenEstimateFeedback,
  calibrationRatio,
  IMAGE_TOKEN_COST,
};

require('../lib/memory-inventory').registerCache('context.token-calibration', {
  owner: 'context-builder',
  maxBytes: 256 * 1024,
  pressurePolicy: 'clear',
  getStats() {
    return {
      currentBytes: require('../lib/memory-inventory').estimateBytes(modelCalibration),
      entries: modelCalibration.size,
      ...calibrationMetrics,
    };
  },
  clear() {
    calibrationMetrics.evictions += modelCalibration.size;
    modelCalibration.clear();
  },
});
