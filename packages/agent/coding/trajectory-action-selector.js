'use strict';

const fs = require('fs');
const path = require('path');

const MEMORY_TOOLS = new Set(['apply_patch', 'edit_file', 'write_file']);

function loadTrajectoryActionMemory(filePaths = [], { maxRows = 20000 } = {}) {
  const files = Array.isArray(filePaths) ? filePaths : [filePaths];
  const candidates = [];
  const seen = new Set();
  for (const filePath of files.map((file) => String(file || '')).filter(Boolean)) {
    if (!fs.existsSync(filePath)) continue;
    const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter((line) => line.trim());
    for (const line of lines) {
      if (candidates.length >= maxRows) break;
      let row = null;
      try { row = JSON.parse(line); } catch { continue; }
      const target = targetToolCallFromExample(row);
      if (!target || !MEMORY_TOOLS.has(target.name)) continue;
      const signature = actionStateSignature(row);
      const key = [
        target.name,
        row.labels?.workflow_family_id || '',
        signature.sequence || '',
        stableStringify(target.args || {}),
      ].join('\0');
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({
        id: row.id || `memory_${candidates.length + 1}`,
        tool: target.name,
        input: target.args || {},
        familyId: row.labels?.workflow_family_id || null,
        repo: row.labels?.workflow_repo || null,
        intent: row.labels?.workflow_intent || null,
        replayLane: row.labels?.replay_lane || row.labels?.replay_eval_lane || null,
        sequence: signature.sequence || null,
        lastTool: signature.lastTool || null,
        taskFingerprint: signature.taskFingerprint || null,
        targetHint: targetHintForCall(target.name, target.args || {}),
        sourceFile: path.resolve(filePath),
      });
    }
  }
  return candidates;
}

function defaultActionMemoryFilesForEval(evalFile) {
  const file = String(evalFile || '');
  if (!file) return [];
  const replayDir = path.basename(path.dirname(file)) === 'replay-eval'
    ? path.dirname(file)
    : null;
  if (!replayDir) return [];
  const root = path.dirname(replayDir);
  const canonical = path.join(root, 'dataset', 'canonical.jsonl');
  return fs.existsSync(canonical) ? [canonical] : [];
}

function applyTrajectoryActionSelection(example = {}, prediction = null, {
  memory = [],
  actionMemoryStore = null,
  rawText = '',
  maxCandidates = 24,
  memoryLimit = 200,
  minScore = 100,
} = {}) {
  const intendedTool = inferIntendedTool({ prediction, rawText });
  if (!MEMORY_TOOLS.has(intendedTool)) return { prediction, selection: null, candidates: [] };
  const actionMemory = loadActionMemoryCandidatesForExample(example, {
    actionMemoryStore,
    intendedTool,
    prediction,
    limit: memoryLimit,
  });
  const candidates = buildTrajectoryActionCandidates(example, {
    memory: mergeMemoryCandidates(actionMemory, memory),
    intendedTool,
    prediction,
    maxCandidates,
  });
  const selection = selectTrajectoryActionCandidate(candidates, { minScore });
  if (!selection?.input) return { prediction, selection, candidates };
  return {
    prediction: {
      name: intendedTool,
      input: { ...selection.input },
    },
    selection,
    candidates,
  };
}

function buildTrajectoryActionCandidates(example = {}, {
  memory = [],
  intendedTool = null,
  prediction = null,
  maxCandidates = 24,
} = {}) {
  const current = { ...actionStateSignature(example), intendedTool };
  const predictedInput = prediction?.input || {};
  return (memory || [])
    .filter((candidate) => !intendedTool || candidate.tool === intendedTool)
    .map((candidate) => {
      const scored = scoreCandidate(candidate, current, predictedInput);
      return { ...candidate, score: scored.score, reasons: scored.reasons };
    })
    .filter((candidate) => candidate.score > 0)
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return String(left.id).localeCompare(String(right.id));
    })
    .slice(0, maxCandidates);
}

function loadActionMemoryCandidatesForExample(example = {}, {
  actionMemoryStore = null,
  intendedTool = null,
  prediction = null,
  limit = 200,
} = {}) {
  if (!actionMemoryStore || typeof actionMemoryStore.searchActionMemoryCandidates !== 'function') return [];
  const context = actionStateSignature(example);
  try {
    return actionMemoryStore.searchActionMemoryCandidates({
      context: { ...context, intendedTool },
      prediction,
      toolName: intendedTool,
      limit,
    });
  } catch {
    return [];
  }
}

function mergeMemoryCandidates(primary = [], fallback = []) {
  const out = [];
  const seen = new Set();
  for (const candidate of [...(primary || []), ...(fallback || [])]) {
    const key = [
      candidate.tool,
      stableStringify(candidate.input || {}),
      candidate.familyId || '',
      candidate.sequence || '',
    ].join('\0');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(candidate);
  }
  return out;
}

function selectTrajectoryActionCandidate(candidates = [], { minScore = 100 } = {}) {
  const top = candidates[0] || null;
  if (!top || top.score < minScore) return top ? {
    id: top.id,
    tool: top.tool,
    score: top.score,
    reasons: top.reasons,
    accepted: false,
  } : null;
  return {
    id: top.id,
    tool: top.tool,
    input: top.input,
    score: top.score,
    reasons: top.reasons,
    sourceFile: top.sourceFile,
    sourceRowId: top.sourceRowId,
    sourceSessionId: top.sourceSessionId,
    sourceToolCallId: top.sourceToolCallId,
    targetHint: top.targetHint,
    accepted: true,
  };
}

function scoreTrajectoryActionCandidates(expected = {}, candidates = [], selection = null) {
  const expectedTool = expected.name || expected.tool || '';
  const expectedArgs = expected.args || {};
  const exactIndex = candidates.findIndex((candidate) => (
    candidate.tool === expectedTool && stableStringify(candidate.input || {}) === stableStringify(expectedArgs)
  ));
  const targetIndex = candidates.findIndex((candidate) => (
    candidate.tool === expectedTool && targetArgMatchesForMemory(expectedTool, expectedArgs, candidate.input || {})
  ));
  const selectedIndex = selection?.id
    ? candidates.findIndex((candidate) => candidate.id === selection.id)
    : -1;
  return {
    expectedExactPresent: exactIndex >= 0,
    expectedExactRank: exactIndex >= 0 ? exactIndex + 1 : null,
    expectedTargetPresent: targetIndex >= 0,
    expectedTargetRank: targetIndex >= 0 ? targetIndex + 1 : null,
    selectedRank: selectedIndex >= 0 ? selectedIndex + 1 : null,
    selectedExact: exactIndex >= 0 && selectedIndex === exactIndex,
    selectedTarget: targetIndex >= 0 && selectedIndex === targetIndex,
    candidateCount: candidates.length,
  };
}

function scoreCandidate(candidate = {}, current = {}, predictedInput = {}) {
  let score = 0;
  const reasons = [];
  if (candidate.familyId && candidate.familyId === current.familyId) {
    score += 70;
    reasons.push('same_family');
  }
  if (candidate.tool && candidate.tool === current.intendedTool) {
    score += 20;
    reasons.push('same_tool');
  }
  if (candidate.sequence && candidate.sequence === current.sequence) {
    score += 35;
    reasons.push('same_state_sequence');
  }
  if (candidate.lastTool && candidate.lastTool === current.lastTool) {
    score += 10;
    reasons.push('same_last_tool');
  }
  if (candidate.repo && candidate.repo === current.repo) {
    score += 8;
    reasons.push('same_repo');
  }
  if (candidate.intent && candidate.intent === current.intent) {
    score += 8;
    reasons.push('same_intent');
  }
  if (candidate.taskFingerprint && candidate.taskFingerprint === current.taskFingerprint) {
    score += 14;
    reasons.push('same_task_fingerprint');
  }
  const predictedTarget = targetHintForInput(predictedInput);
  if (predictedTarget && candidate.targetHint && samePathish(candidate.targetHint, predictedTarget)) {
    score += 12;
    reasons.push('same_predicted_target');
  }
  return { score, reasons };
}

function inferIntendedTool({ prediction = null, rawText = '' } = {}) {
  if (prediction?.name) return prediction.name;
  const match = String(rawText || '').match(/^\s*\{\s*"tool"\s*:\s*"([^"]+)"/);
  return match ? match[1] : null;
}

function actionStateSignature(example = {}) {
  const userContent = (example.messages || [])
    .filter((message) => message.role === 'user')
    .map((message) => message.content || '')
    .join('\n');
  const sequence = firstLineValue(userContent, 'tool sequence');
  const lastToolLine = firstLineValue(userContent, 'last tool');
  return {
    familyId: example.labels?.workflow_family_id || null,
    repo: example.labels?.workflow_repo || null,
    intent: example.labels?.workflow_intent || null,
    intendedTool: example.labels?.tool_name || null,
    sequence: sequence || null,
    lastTool: lastToolLine ? lastToolLine.split(/\s+/)[0] : null,
    taskFingerprint: taskFingerprint(userContent),
  };
}

function firstLineValue(text = '', label = '') {
  const re = new RegExp(`^\\s*-\\s*${escapeRegExp(label)}:\\s*(.+)$`, 'im');
  const match = String(text || '').match(re);
  return match ? match[1].trim() : null;
}

function taskFingerprint(userContent = '') {
  const task = String(userContent || '').split(/\nCurrent Memda state:/)[0]
    .replace(/^Task:\s*/i, '')
    .replace(/<image[\s\S]*?<\/image>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
  return task ? shaish(task) : null;
}

function targetToolCallFromExample(example = {}) {
  for (let i = (example.messages || []).length - 1; i >= 0; i -= 1) {
    const message = example.messages[i];
    if (message?.role !== 'assistant' || !Array.isArray(message.tool_calls) || !message.tool_calls.length) continue;
    const call = message.tool_calls[0];
    const name = call.function?.name || call.name || '';
    const args = parseToolArguments(call.function?.arguments || call.arguments || call.input || {});
    return name ? { name, args, messageIndex: i } : null;
  }
  return null;
}

function parseToolArguments(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(String(value));
  } catch {
    return {};
  }
}

function targetHintForCall(tool, input = {}) {
  if (tool === 'apply_patch') return firstPatchFile(input.patch_text || '');
  return targetHintForInput(input);
}

function targetHintForInput(input = {}) {
  return input.file_path || input.path || input.target_file || input.targetFile || null;
}

function firstPatchFile(patchText = '') {
  const match = String(patchText || '').match(/^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/m);
  return match ? match[1].trim() : null;
}

function targetArgMatchesForMemory(toolName, expectedArgs = {}, predictedArgs = {}) {
  if (toolName === 'apply_patch') return Boolean(predictedArgs.patch_text);
  if (toolName === 'edit_file' || toolName === 'write_file') {
    return samePathish(expectedArgs.file_path, predictedArgs.file_path);
  }
  return stableStringify(expectedArgs) === stableStringify(predictedArgs);
}

function samePathish(a, b) {
  const left = normalizePathish(a);
  const right = normalizePathish(b);
  return Boolean(left && right && (left === right || left.endsWith(`/${right}`) || right.endsWith(`/${left}`)));
}

function normalizePathish(value) {
  return String(value || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '') || '';
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function shaish(value = '') {
  let hash = 2166136261;
  for (const ch of String(value)) {
    hash ^= ch.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function escapeRegExp(value = '') {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

module.exports = {
  applyTrajectoryActionSelection,
  buildTrajectoryActionCandidates,
  defaultActionMemoryFilesForEval,
  inferIntendedTool,
  loadActionMemoryCandidatesForExample,
  loadTrajectoryActionMemory,
  mergeMemoryCandidates,
  scoreTrajectoryActionCandidates,
  selectTrajectoryActionCandidate,
};
