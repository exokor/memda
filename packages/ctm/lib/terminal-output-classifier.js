'use strict';

const { performance } = require('node:perf_hooks');
const {
  OUTPUT_FLUSH_BULK_INPUT_MAX_BYTES,
  planCappedOutputAppend,
  summarizeTerminalControlMarkersIncremental,
} = require('./terminal-output-flush');
const {
  DEFAULT_TAIL_BYTES,
  hasClaudeTuiMarkers,
  hasCodexSyncTuiMarkers,
  markerTailText,
} = require('./flush-redraw-markers');
const { stripAnsi } = require('../workers/state-detectors/base');

const DEFAULT_CONTROL_CARRY_BYTES = 4096;

function boundedUtf8Suffix(value, maxBytes) {
  const limit = Math.max(0, Math.floor(Number(maxBytes) || 0));
  const encoded = Buffer.from(String(value || ''), 'utf8');
  if (!limit || encoded.length <= limit) return encoded.toString('utf8');
  let start = encoded.length - limit;
  while (start < encoded.length && (encoded[start] & 0xc0) === 0x80) start += 1;
  return encoded.subarray(start).toString('utf8');
}

function boundedControlStringSuffix(value, maxBytes) {
  const raw = String(value || '');
  const limit = Math.max(4, Math.floor(Number(maxBytes) || 0));
  if (Buffer.byteLength(raw, 'utf8') <= limit) return raw;
  return `${raw.slice(0, 2)}${boundedUtf8Suffix(raw.slice(2), limit - 2)}`;
}

function incompleteTerminalControlSuffix(value, maxBytes = DEFAULT_CONTROL_CARRY_BYTES) {
  const raw = String(value || '');
  let controlStringStart = -1;
  for (const opener of ['\x1b]', '\x1bP', '\x1bX', '\x1b^', '\x1b_']) {
    controlStringStart = Math.max(controlStringStart, raw.lastIndexOf(opener));
  }
  if (controlStringStart >= 0) {
    const controlString = raw.slice(controlStringStart);
    if (!controlString.includes('\x07') && !controlString.includes('\x1b\\')) {
      return boundedControlStringSuffix(controlString, maxBytes);
    }
  }
  const esc = raw.lastIndexOf('\x1b');
  if (esc < 0) return '';
  const suffix = raw.slice(esc);
  if (suffix === '\x1b') return suffix;
  const kind = suffix[1];
  if (kind === '[') {
    for (let index = 2; index < suffix.length; index += 1) {
      const code = suffix.charCodeAt(index);
      if (code >= 0x40 && code <= 0x7e) return '';
    }
    return boundedUtf8Suffix(suffix, maxBytes);
  }
  if (kind && kind.charCodeAt(0) >= 0x20 && kind.charCodeAt(0) <= 0x2f) {
    for (let index = 2; index < suffix.length; index += 1) {
      const code = suffix.charCodeAt(index);
      if (code >= 0x30 && code <= 0x7e) return '';
    }
    return boundedUtf8Suffix(suffix, maxBytes);
  }
  return '';
}

function classifyTerminalControlChunk(chunk, carry = '', maxCarryBytes = DEFAULT_CONTROL_CARRY_BYTES) {
  const input = `${String(carry || '')}${String(chunk || '')}`;
  return {
    input,
    summary: summarizeTerminalControlMarkersIncremental(input),
    carry: incompleteTerminalControlSuffix(input, maxCarryBytes),
  };
}

function createTerminalClassifierCarry(maxCarryBytes = DEFAULT_CONTROL_CARRY_BYTES) {
  let carry = '';
  return {
    get carry() {
      return carry;
    },
    advance(chunk) {
      const result = classifyTerminalControlChunk(chunk, carry, maxCarryBytes);
      carry = result.carry;
      return result;
    },
    reset() {
      carry = '';
    },
  };
}

function runTerminalOutputStages(options = {}) {
  const pipeline = {
    classifierFan: false,
    holds: false,
    outputBudget: false,
  };
  pipeline.classifierFan = true;
  const verdict = options.classifyFan();
  pipeline.holds = true;
  const held = options.holds(verdict) === true;
  if (!held) {
    pipeline.outputBudget = true;
    options.outputBudget(verdict);
  }
  return { verdict, held, pipeline };
}

function runIsolatedWp5OutputDiagnostic(chunks, options = {}) {
  const maxBytes = Math.max(
    4,
    Math.floor(Number(options.maxBytes) || OUTPUT_FLUSH_BULK_INPUT_MAX_BYTES),
  );
  let pending = '';
  let pendingBytes = 0;
  let carry = '';
  let outputBudgetUsed = 0;
  const diagnostic = {
    productionPath: true,
    pipeline: {
      flushOutput: false,
      classifierFan: false,
      holds: false,
      outputBudget: false,
    },
    flushes: 0,
    classifySegments: 0,
    maxClassifyMs: 0,
    maxBatchBytes: 0,
    codexRedraw: false,
  };

  const flush = (batch) => {
    const text = String(batch || '');
    if (!text) return;
    diagnostic.flushes += 1;
    diagnostic.pipeline.flushOutput = true;
    diagnostic.maxBatchBytes = Math.max(
      diagnostic.maxBatchBytes,
      Buffer.byteLength(text, 'utf8'),
    );
    const startedAt = performance.now();
    const control = classifyTerminalControlChunk(text, carry);
    carry = control.carry;
    const stages = runTerminalOutputStages({
      classifyFan: () => {
        const visible = markerTailText(control.input, stripAnsi, DEFAULT_TAIL_BYTES);
        return {
          codex: !!(
            control.summary.syncOn
            && (control.summary.erase2J || control.summary.erase3J || control.summary.cursorHome)
            && hasCodexSyncTuiMarkers(visible)
          ),
          claude: !!(
            (control.summary.syncAny || control.summary.claudeCursor)
            && hasClaudeTuiMarkers(visible)
          ),
        };
      },
      holds: () => false,
      outputBudget: () => {
        outputBudgetUsed += Buffer.byteLength(text, 'utf8');
      },
    });
    diagnostic.pipeline.classifierFan ||= stages.pipeline.classifierFan;
    diagnostic.pipeline.holds ||= stages.pipeline.holds;
    diagnostic.pipeline.outputBudget ||= stages.pipeline.outputBudget;
    diagnostic.codexRedraw ||= stages.verdict.codex;
    diagnostic.classifySegments += 1;
    diagnostic.maxClassifyMs = Math.max(
      diagnostic.maxClassifyMs,
      performance.now() - startedAt,
    );
  };

  for (const chunk of Array.isArray(chunks) ? chunks : []) {
    const plan = planCappedOutputAppend(pending, String(chunk || ''), maxBytes, pendingBytes);
    for (const batch of plan.flushes) flush(batch);
    pending = plan.pending;
    pendingBytes = plan.pendingBytes;
  }
  flush(pending);
  return {
    ...diagnostic,
    bytes: (Array.isArray(chunks) ? chunks : []).reduce(
      (total, chunk) => total + Buffer.byteLength(String(chunk || ''), 'utf8'),
      0,
    ),
    outputBudgetUsed,
    carryBytes: Buffer.byteLength(carry, 'utf8'),
  };
}

module.exports = {
  DEFAULT_CONTROL_CARRY_BYTES,
  classifyTerminalControlChunk,
  createTerminalClassifierCarry,
  incompleteTerminalControlSuffix,
  runIsolatedWp5OutputDiagnostic,
  runTerminalOutputStages,
};
