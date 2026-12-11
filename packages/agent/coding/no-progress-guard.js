'use strict';

const path = require('node:path');
const crypto = require('node:crypto');

// Three identical tool calls is the ask/stop boundary. A second identical call still
// gets a nudge, but does not hard-stop legitimate polling/debugging loops.
const DEFAULT_REPEAT_THRESHOLD = 3;
const DEFAULT_MAX_HISTORY = 200;
const DEFAULT_COMPACTION_MIN_CHARS = 1200;
const DEFAULT_COMPACTION_KEEP_LATEST = 1;

const INSPECTION_TOOL_NAMES = new Set([
  'read_file',
  'list_directory',
  'glob',
  'grep_files',
  'lsp_symbols',
  'lsp_references',
  'lsp_definition',
]);

function toolName(call = {}) {
  return String(call.name || call.tool || '');
}

function callInput(call = {}) {
  return call.input || call.args || {};
}

function finiteNumber(value, fallback = undefined) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function normalizePathValue(value, cwd = '') {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const base = cwd || process.cwd();
  return path.normalize(path.isAbsolute(raw) ? raw : path.join(base, raw));
}

function normalizeBoolean(value) {
  if (value === undefined || value === null) return undefined;
  return Boolean(value);
}

function stripUndefined(obj = {}) {
  return Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined));
}

function normalizedInspectionInput(name, input = {}, { cwd = '' } = {}) {
  switch (name) {
    case 'read_file':
      return stripUndefined({
        file_path: normalizePathValue(input.file_path || input.path, cwd),
        offset: finiteNumber(input.offset, 1),
        limit: finiteNumber(input.limit, 2000),
      });
    case 'list_directory':
      return stripUndefined({
        directory: normalizePathValue(input.directory || input.path || input.file_path || '.', cwd),
        depth: finiteNumber(input.depth, undefined),
        recursive: normalizeBoolean(input.recursive),
        limit: finiteNumber(input.limit, undefined),
      });
    case 'glob':
      return stripUndefined({
        directory: normalizePathValue(input.directory || input.path || '.', cwd),
        pattern: String(input.pattern || input.glob || input.file_pattern || ''),
      });
    case 'grep_files':
      return stripUndefined({
        directory: normalizePathValue(input.directory || input.path || '.', cwd),
        pattern: String(input.pattern || input.query || ''),
        file_pattern: String(input.file_pattern || input.glob || ''),
        case_sensitive: normalizeBoolean(input.case_sensitive),
      });
    case 'lsp_symbols':
    case 'lsp_references':
    case 'lsp_definition':
      return stripUndefined({
        file_path: normalizePathValue(input.file_path || input.path || '', cwd),
        symbol: String(input.symbol || input.name || input.query || ''),
        line: finiteNumber(input.line, undefined),
        column: finiteNumber(input.column, undefined),
      });
    default:
      return null;
  }
}

function normalizeGenericInput(input = {}, { cwd = '' } = {}) {
  return normalizeGenericValue(input, { cwd });
}

function normalizeGenericValue(value, { cwd = '', key = '' } = {}) {
  if (Array.isArray(value)) return value.map((item) => normalizeGenericValue(item, { cwd }));
  if (!value || typeof value !== 'object') {
    if (typeof value === 'string' && /(?:^|_)(cwd|path|file_path|directory)$/.test(key)) {
      return normalizePathValue(value, cwd);
    }
    return value;
  }
  const out = {};
  for (const [childKey, childValue] of Object.entries(value)) {
    out[childKey] = normalizeGenericValue(childValue, { cwd, key: childKey });
  }
  return stripUndefined(out);
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function shortHash(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex').slice(0, 12);
}

function describeTarget(name, input = {}) {
  if (name === 'read_file') return input.file_path || 'file';
  if (name === 'list_directory') return input.directory || 'directory';
  if (name === 'glob') return `${input.pattern || '*'} in ${input.directory || 'workspace'}`;
  if (name === 'grep_files') return `${input.pattern || 'pattern'} in ${input.directory || 'workspace'}`;
  if (name.startsWith('lsp_')) return input.file_path || input.symbol || 'symbol lookup';
  return name;
}

function toolCallSignature(call = {}, { cwd = '', inspectionOnly = false } = {}) {
  const name = toolName(call);
  if (inspectionOnly && !INSPECTION_TOOL_NAMES.has(name)) return null;
  const input = normalizedInspectionInput(name, callInput(call), { cwd }) || normalizeGenericInput(callInput(call), { cwd });
  if (!input) return null;
  const inputKey = stableStringify(input);
  return {
    key: `${name}:${inputKey}`,
    hash: shortHash(`${name}:${inputKey}`),
    name,
    input,
    target: describeTarget(name, input),
  };
}

function trailingSameSignature(history = [], signatureKey = '') {
  const records = [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const record = history[i];
    if (!record || record.signatureKey !== signatureKey) break;
    if (record.ok === false && !record.blocked) break;
    records.push(record);
  }
  return records.reverse();
}

function countTrailingSameSignature(history = [], signatureKey = '') {
  return trailingSameSignature(history, signatureKey).length;
}

function resultFingerprint(result) {
  return shortHash(stableStringify(normalizeResultForFingerprint(result)));
}

function normalizeResultForFingerprint(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(normalizeResultForFingerprint);
  if (typeof value !== 'object') return value;
  const out = {};
  for (const [key, raw] of Object.entries(value)) {
    if (/^(elapsedMs|durationMs|timestamp|createdAt|updatedAt|id)$/.test(key)) continue;
    out[key] = normalizeResultForFingerprint(raw);
  }
  return out;
}

function outputsDiffer(records = []) {
  // Records the guard itself created (blocked === true) carry a synthetic
  // block-result hash, not a real tool output. Comparing those against real
  // results always looks like "different output" and would permanently
  // defeat the guard for that signature after the first block. Only real
  // tool outputs count toward the progress comparison.
  const hashes = records
    .filter((record) => record && !record.blocked)
    .map((record) => record.resultHash)
    .filter(Boolean);
  return new Set(hashes).size > 1;
}

function noProgressAskEnabled() {
  return process.env.MEMDA_CODING_DOOM_ASK !== '0' && process.env.MEMDA_DOOM_LOOP_ASK !== '0';
}

function buildNoProgressBlock(signature, repeatCount, threshold, { ask = false } = {}) {
  const nextAction = nextActionFor(signature.name, signature.target);
  return {
    blocked: !ask,
    verdict: ask ? 'ask' : 'block',
    permission: ask ? 'doom_loop' : '',
    allowAlways: ask,
    name: signature.name,
    target: signature.target,
    signatureKey: signature.key,
    signatureHash: signature.hash,
    normalizedInput: signature.input,
    repeatCount,
    threshold,
    nextAction,
    message: ask
      ? `Repeated ${signature.name} with identical input and output ${repeatCount} times. Continue?`
      : `No-progress guard: ${signature.name} for ${signature.target} was requested ${repeatCount} consecutive times. ${nextAction}`,
  };
}

function nextActionFor(name, target = '') {
  if (name === 'read_file') {
    return `Use edit_file/apply_patch if the needed location is visible, or grep_files with a new pattern. Do not re-read ${target}.`;
  }
  if (name === 'list_directory' || name === 'glob') {
    return 'Open a specific file, search with a narrower pattern, edit, or explain the blocker. Do not repeat the same directory scan.';
  }
  if (name === 'grep_files') {
    return 'Open a specific matching file, change the search pattern, edit, or explain the blocker. Do not repeat the same search.';
  }
  return 'Use a different tool or explain the blocker. Do not repeat the same inspection call.';
}

function createNoProgressGuard({
  cwd = '',
  threshold = DEFAULT_REPEAT_THRESHOLD,
  maxHistory = DEFAULT_MAX_HISTORY,
  enabled = true,
  askEnabled = noProgressAskEnabled(),
  headless = false,
} = {}) {
  const state = {
    cwd,
    threshold: Math.max(2, Number(threshold) || DEFAULT_REPEAT_THRESHOLD),
    maxHistory: Math.max(10, Number(maxHistory) || DEFAULT_MAX_HISTORY),
    enabled: enabled !== false,
    askEnabled: askEnabled !== false,
    headless: Boolean(headless),
    history: [],
  };

  return {
    get threshold() { return state.threshold; },
    get history() { return state.history.slice(); },

    check(call = {}, context = {}) {
      if (!state.enabled) return null;
      const signature = toolCallSignature(call, { cwd: context.cwd || state.cwd });
      if (!signature) return null;
      const recent = trailingSameSignature(state.history, signature.key);
      if (outputsDiffer(recent)) return null;
      const priorRepeats = recent.length;
      const repeatCount = priorRepeats + 1;
      if (repeatCount < state.threshold) return null;
      return buildNoProgressBlock(signature, repeatCount, state.threshold, {
        ask: state.askEnabled && !state.headless,
      });
    },

    record(call = {}, { ok = undefined, result = undefined, blocked = false, cwd: recordCwd = '' } = {}) {
      if (!state.enabled) return null;
      const signature = toolCallSignature(call, { cwd: recordCwd || state.cwd });
      if (!signature) return null;
      const repeatCount = countTrailingSameSignature(state.history, signature.key) + 1;
      const record = {
        name: signature.name,
        target: signature.target,
        signatureKey: signature.key,
        signatureHash: signature.hash,
        normalizedInput: signature.input,
        repeatCount,
        threshold: state.threshold,
        ok,
        blocked: Boolean(blocked),
        result,
        resultHash: resultFingerprint(result),
      };
      state.history.push(record);
      if (state.history.length > state.maxHistory) {
        state.history.splice(0, state.history.length - state.maxHistory);
      }
      return record;
    },
  };
}

function blockedToolResult(block = {}) {
  return {
    ok: false,
    error: block.message || 'No-progress guard blocked a repeated inspection call.',
    noProgressGuard: true,
    noProgressAsk: block.verdict === 'ask',
    verdict: block.verdict || 'block',
    permission: block.permission || '',
    tool: block.name || '',
    target: block.target || '',
    repeatCount: block.repeatCount || 0,
    threshold: block.threshold || DEFAULT_REPEAT_THRESHOLD,
    signatureHash: block.signatureHash || '',
    nextAction: block.nextAction || '',
  };
}

function buildBlockedToolExecution(call = {}, block = {}) {
  const result = blockedToolResult(block);
  return {
    ok: false,
    blocked: true,
    denied: false,
    input: callInput(call),
    finalInput: block.normalizedInput || callInput(call),
    evidenceInput: block.normalizedInput || callInput(call),
    result,
    evidence: {
      name: toolName(call),
      input: block.normalizedInput || callInput(call),
      inputHash: stableStringify(block.normalizedInput || callInput(call)).slice(0, 500),
      result,
      ok: false,
    },
  };
}

function buildNoProgressNudge(record = {}) {
  if (!record || record.blocked) return '';
  if (!record.repeatCount || !record.threshold || record.repeatCount < record.threshold - 1) return '';
  const nextAction = nextActionFor(record.name, record.target);
  return `\n\n[SYSTEM] No-progress warning: ${record.name} has now inspected ${record.target} ${record.repeatCount} consecutive times. ${nextAction}`;
}

function collectToolUseSignatures(messages = [], { cwd = '' } = {}) {
  const byId = new Map();
  for (const message of messages || []) {
    if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (!part || part.type !== 'tool_use') continue;
      const id = String(part.id || part.tool_use_id || '');
      if (!id) continue;
      const signature = toolCallSignature({ name: part.name, input: part.input }, { cwd, inspectionOnly: true });
      if (signature) byId.set(id, signature);
    }
  }
  return byId;
}

function compactRepeatedInspectionToolResults(messages = [], {
  cwd = '',
  minChars = DEFAULT_COMPACTION_MIN_CHARS,
  keepLatest = DEFAULT_COMPACTION_KEEP_LATEST,
} = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return { compacted: 0, groups: 0 };
  const signaturesById = collectToolUseSignatures(messages, { cwd });
  if (signaturesById.size === 0) return { compacted: 0, groups: 0 };

  const groups = new Map();
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const message = messages[messageIndex];
    if (!message || message.role !== 'user' || !Array.isArray(message.content)) continue;
    for (let partIndex = 0; partIndex < message.content.length; partIndex += 1) {
      const part = message.content[partIndex];
      if (!part || part.type !== 'tool_result') continue;
      const id = String(part.tool_use_id || part.id || '');
      const signature = signaturesById.get(id);
      if (!signature || typeof part.content !== 'string') continue;
      if (part.content.length < minChars) continue;
      if (/Repeated .* result compacted by Memda/i.test(part.content)) continue;
      const rows = groups.get(signature.key) || [];
      rows.push({ messageIndex, partIndex, part, signature });
      groups.set(signature.key, rows);
    }
  }

  let compacted = 0;
  for (const rows of groups.values()) {
    if (rows.length <= keepLatest) continue;
    const rowsToCompact = rows.slice(0, Math.max(0, rows.length - keepLatest));
    for (const row of rowsToCompact) {
      row.part.content = `[SYSTEM] Repeated ${row.signature.name} result compacted by Memda for ${row.signature.target}. The latest matching tool result remains in context.`;
      compacted += 1;
    }
  }

  return {
    compacted,
    groups: Array.from(groups.values()).filter((rows) => rows.length > keepLatest).length,
  };
}

module.exports = {
  INSPECTION_TOOL_NAMES,
  toolCallSignature,
  resultFingerprint,
  outputsDiffer,
  createNoProgressGuard,
  blockedToolResult,
  buildBlockedToolExecution,
  buildNoProgressNudge,
  compactRepeatedInspectionToolResults,
  stableStringify,
};
