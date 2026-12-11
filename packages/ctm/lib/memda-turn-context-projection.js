'use strict';

const {
  buildMemdaLlmContextMessagesFromHistory,
  projectMemdaBranchMessages,
  readMemdaCtmTurnSource,
} = require('./memda-ctm-history');
const { findLastMemdaTurnTerminal } = require('./memda-turn-terminal');

const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_STRING_CHARS = 40_000;
const DEFAULT_MAX_ARRAY_ITEMS = 128;
const DEFAULT_MAX_OBJECT_ENTRIES = 128;

function serializedBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function truncateString(value, maxChars, stats) {
  if (value.length <= maxChars) return value;
  stats.strings += 1;
  const marker = `\n[+${value.length - maxChars} chars truncated for turn context]\n`;
  const available = Math.max(0, maxChars - marker.length);
  const head = Math.ceil(available / 2);
  const tail = Math.floor(available / 2);
  return `${value.slice(0, head)}${marker}${tail ? value.slice(-tail) : ''}`;
}

function cloneBoundedValue(value, limits, stats, seen = new WeakSet()) {
  if (typeof value === 'string') return truncateString(value, limits.maxStringChars, stats);
  if (value == null || typeof value !== 'object') return value;
  if (seen.has(value)) {
    stats.cycles += 1;
    return '[circular value omitted from turn context]';
  }
  seen.add(value);
  if (Array.isArray(value)) {
    const selected = value.length > limits.maxArrayItems
      ? value.slice(0, limits.maxArrayItems)
      : value;
    if (selected.length < value.length) stats.arrays += 1;
    const result = selected.map(item => cloneBoundedValue(item, limits, stats, seen));
    seen.delete(value);
    return result;
  }
  const result = {};
  const entries = Object.entries(value);
  const selected = entries.length > limits.maxObjectEntries
    ? entries.slice(0, limits.maxObjectEntries)
    : entries;
  if (selected.length < entries.length) stats.objects += 1;
  for (const [key, item] of selected) {
    result[key] = cloneBoundedValue(item, limits, stats, seen);
  }
  seen.delete(value);
  return result;
}

function cloneBoundedSequence(values, limits, stats) {
  return (Array.isArray(values) ? values : [])
    .map(value => cloneBoundedValue(value, limits, stats));
}

function latestUserTurnWindow(messages, maxTurns) {
  const input = Array.isArray(messages) ? messages : [];
  const userIndexes = [];
  for (let index = 0; index < input.length; index += 1) {
    if (input[index]?.role === 'user') userIndexes.push(index);
  }
  if (!userIndexes.length || userIndexes.length <= maxTurns) return input;
  return input.slice(userIndexes[userIndexes.length - maxTurns]);
}

function branchProjection(fullHistory, parentUuid) {
  const explicitParent = String(parentUuid || '').trim();
  if (explicitParent) {
    return projectMemdaBranchMessages(fullHistory, { parentUuid: explicitParent });
  }
  const latestDisplayedUuid = [...fullHistory].reverse().find(message => message?.uuid)?.uuid;
  if (!latestDisplayedUuid) return fullHistory;
  const projected = projectMemdaBranchMessages(fullHistory, { parentUuid: latestDisplayedUuid });
  return projected.length ? projected : fullHistory;
}

function boundedCompaction(compaction, limits, stats) {
  if (!compaction) return null;
  return {
    data: {
      ...compaction.data,
      messages: cloneBoundedSequence(compaction.data?.messages, limits, stats),
    },
    afterUuids: compaction.afterUuids,
  };
}

function buildCandidate(branchHistory, embeddedCompaction, {
  turnLimit,
  maxStringChars,
  maxArrayItems,
  maxObjectEntries,
}) {
  const stats = { strings: 0, arrays: 0, objects: 0, cycles: 0 };
  const limits = { maxStringChars, maxArrayItems, maxObjectEntries };
  const selected = latestUserTurnWindow(branchHistory, turnLimit);
  const history = cloneBoundedSequence(selected, limits, stats);
  const compaction = boundedCompaction(embeddedCompaction, limits, stats);
  const projectedLlmContext = buildMemdaLlmContextMessagesFromHistory(history, {
    maxTurns: turnLimit,
    embeddedCompaction: compaction,
  });
  const llmContext = cloneBoundedSequence(projectedLlmContext, limits, stats);
  return { history, llmContext, stats, selectedCount: selected.length };
}

function withBudget(result, budget) {
  const payload = { ...result, budget: { ...budget, returnedBytes: 0 } };
  let previous = -1;
  for (let pass = 0; pass < 3; pass += 1) {
    const bytes = serializedBytes(payload);
    payload.budget.returnedBytes = bytes;
    if (bytes === previous) break;
    previous = bytes;
  }
  return payload;
}

function buildMemdaTurnContextProjection(filePath, {
  parentUuid = null,
  maxTurns = 40,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  maxStringChars = DEFAULT_MAX_STRING_CHARS,
  maxArrayItems = DEFAULT_MAX_ARRAY_ITEMS,
  maxObjectEntries = DEFAULT_MAX_OBJECT_ENTRIES,
} = {}) {
  const source = readMemdaCtmTurnSource(filePath);
  const fullHistory = source.history || [];
  const lastTurnTerminal = findLastMemdaTurnTerminal(fullHistory);
  const branchHistory = branchProjection(fullHistory, parentUuid);
  const sourceBytes = (() => {
    try { return require('node:fs').statSync(filePath).size; } catch { return 0; }
  })();
  const embeddedCompaction = source.embeddedCompaction;
  const userTurns = branchHistory.reduce((count, message) => count + (message?.role === 'user' ? 1 : 0), 0);
  const firstTurnLimit = Math.max(1, Math.min(
    Number.isFinite(maxTurns) && maxTurns > 0 ? Math.floor(maxTurns) : 40,
    userTurns || 1,
  ));
  const byteLimit = Number.isFinite(maxOutputBytes) && maxOutputBytes > 64 * 1024
    ? Math.floor(maxOutputBytes)
    : DEFAULT_MAX_OUTPUT_BYTES;
  const configuredStringLimit = Number.isFinite(maxStringChars) && maxStringChars >= 256
    ? Math.floor(maxStringChars)
    : DEFAULT_MAX_STRING_CHARS;
  const configuredArrayLimit = Number.isFinite(maxArrayItems) && maxArrayItems >= 4
    ? Math.floor(maxArrayItems)
    : DEFAULT_MAX_ARRAY_ITEMS;
  const configuredObjectLimit = Number.isFinite(maxObjectEntries) && maxObjectEntries >= 4
    ? Math.floor(maxObjectEntries)
    : DEFAULT_MAX_OBJECT_ENTRIES;

  for (let stringLimit = configuredStringLimit; stringLimit >= 500; stringLimit = Math.floor(stringLimit / 2)) {
    for (let turnLimit = firstTurnLimit; turnLimit >= 1; turnLimit -= 1) {
      const candidate = buildCandidate(branchHistory, embeddedCompaction, {
        turnLimit,
        maxStringChars: stringLimit,
        maxArrayItems: configuredArrayLimit,
        maxObjectEntries: configuredObjectLimit,
      });
      const payload = withBudget({
        history: candidate.history,
        llmContext: candidate.llmContext,
        lastTurnTerminal,
      }, {
        truncated: branchHistory.length < fullHistory.length
          || candidate.selectedCount < branchHistory.length
          || candidate.stats.strings > 0
          || candidate.stats.arrays > 0
          || candidate.stats.objects > 0,
        sourceHistoryCount: fullHistory.length,
        branchHistoryCount: branchHistory.length,
        returnedHistoryCount: candidate.history.length,
        sourceBytes,
        maxOutputBytes: byteLimit,
        turnLimit,
        maxStringChars: stringLimit,
        stringTruncations: candidate.stats.strings,
        arrayTruncations: candidate.stats.arrays,
        objectTruncations: candidate.stats.objects,
        fallback: false,
      });
      if (serializedBytes(payload) <= byteLimit) return payload;
    }
  }

  const fallbackSource = branchHistory
    .filter(message => message?.role === 'user' || message?.role === 'assistant')
    .slice(-4);
  const stats = { strings: 0, arrays: 0, objects: 0, cycles: 0 };
  const fallbackLimits = {
    maxStringChars: 500,
    maxArrayItems: 8,
    maxObjectEntries: 8,
  };
  const fallbackHistory = cloneBoundedSequence(fallbackSource, fallbackLimits, stats);
  const fallbackLlm = cloneBoundedSequence(
    buildMemdaLlmContextMessagesFromHistory(fallbackHistory, { maxTurns: 2 }),
    fallbackLimits,
    stats,
  );
  const fallback = withBudget({
    history: fallbackHistory,
    llmContext: fallbackLlm,
    lastTurnTerminal,
  }, {
    truncated: true,
    sourceHistoryCount: fullHistory.length,
    branchHistoryCount: branchHistory.length,
    returnedHistoryCount: fallbackHistory.length,
    sourceBytes,
    maxOutputBytes: byteLimit,
    turnLimit: 2,
    maxStringChars: 500,
    stringTruncations: stats.strings,
    arrayTruncations: stats.arrays,
    objectTruncations: stats.objects,
    fallback: true,
  });
  if (serializedBytes(fallback) <= byteLimit) return fallback;
  return withBudget({
    history: [],
    llmContext: [],
    lastTurnTerminal,
  }, {
    truncated: true,
    sourceHistoryCount: fullHistory.length,
    branchHistoryCount: branchHistory.length,
    returnedHistoryCount: 0,
    sourceBytes,
    maxOutputBytes: byteLimit,
    turnLimit: 0,
    maxStringChars: 0,
    stringTruncations: stats.strings,
    arrayTruncations: stats.arrays,
    objectTruncations: stats.objects,
    fallback: true,
    emergency: true,
  });
}

module.exports = {
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_MAX_OBJECT_ENTRIES,
  buildMemdaTurnContextProjection,
  cloneBoundedValue,
  latestUserTurnWindow,
};
