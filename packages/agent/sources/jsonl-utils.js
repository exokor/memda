'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');

const { applyTransforms } = require('./transforms');

const DEFAULT_JSONL_READ_CHUNK_BYTES = 256 * 1024;
const DEFAULT_JSONL_MAX_LINE_CHARS = 4 * 1024 * 1024;

function jsonlMaxLineChars(env = process.env) {
  const n = Number(env.MEMDA_SOURCE_JSONL_MAX_LINE_CHARS);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_JSONL_MAX_LINE_CHARS;
  return Math.max(4096, Math.trunc(n));
}

function jsonlReadChunkBytes(env = process.env) {
  const n = Number(env.MEMDA_SOURCE_JSONL_READ_CHUNK_BYTES);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_JSONL_READ_CHUNK_BYTES;
  return Math.max(4096, Math.min(2 * 1024 * 1024, Math.trunc(n)));
}

function _processJsonlLine({ line, lineNo, events, diagnostics, filePath, maxLineChars }) {
  if (!line || !line.trim()) return;
  if (line.length > maxLineChars) {
    diagnostics.push({
      level: 'warn',
      message: `Skipping oversized JSONL line ${lineNo}: ${line.length} chars exceeds ${maxLineChars}`,
      filePath,
      line: lineNo,
      code: 'jsonl_line_too_large',
    });
    return;
  }
  try {
    events.push({ line: lineNo, event: JSON.parse(line) });
  } catch (err) {
    diagnostics.push({ level: 'warn', message: `Malformed JSONL line ${lineNo}: ${err.message}`, filePath, line: lineNo });
  }
}

function readJsonlFile(filePathOrFd, opts = {}) {
  const events = [];
  const diagnostics = [];
  const suppliedFd = Number.isInteger(filePathOrFd);
  const filePath = opts.filePath || (suppliedFd ? `fd:${filePathOrFd}` : filePathOrFd);
  const maxLineChars = opts.maxLineChars || jsonlMaxLineChars(opts.env || process.env);
  const chunkBytes = opts.chunkBytes || jsonlReadChunkBytes(opts.env || process.env);
  const maxBytes = Number.isFinite(Number(opts.maxBytes))
    ? Math.max(0, Math.trunc(Number(opts.maxBytes)))
    : Number.POSITIVE_INFINITY;
  let fd = suppliedFd ? filePathOrFd : null;
  if (!suppliedFd) {
    try {
      fd = fs.openSync(filePath, 'r');
    } catch (err) {
      return { events, diagnostics: [{ level: 'error', message: err.message, filePath }] };
    }
  }

  const decoder = new StringDecoder('utf8');
  const buffer = Buffer.allocUnsafe(chunkBytes);
  let pending = '';
  let lineNo = 1;
  let skippingOversize = false;
  let position = suppliedFd ? 0 : null;
  let bytesConsumed = 0;
  try {
    while (true) {
      const remaining = maxBytes - bytesConsumed;
      if (remaining <= 0) break;
      const bytesRead = fs.readSync(fd, buffer, 0, Math.min(buffer.length, remaining), position);
      if (bytesRead <= 0) break;
      if (position != null) position += bytesRead;
      bytesConsumed += bytesRead;
      pending += decoder.write(buffer.subarray(0, bytesRead));
      let newlineIndex;
      while ((newlineIndex = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, newlineIndex).replace(/\r$/, '');
        pending = pending.slice(newlineIndex + 1);
        if (skippingOversize) {
          skippingOversize = false;
          lineNo += 1;
          continue;
        }
        _processJsonlLine({ line, lineNo, events, diagnostics, filePath, maxLineChars });
        lineNo += 1;
      }
      if (pending.length > maxLineChars) {
        diagnostics.push({
          level: 'warn',
          message: `Skipping oversized JSONL line ${lineNo}: exceeds ${maxLineChars} chars while streaming`,
          filePath,
          line: lineNo,
          code: 'jsonl_line_too_large',
        });
        pending = '';
        skippingOversize = true;
      }
    }
    pending += decoder.end();
    if (!skippingOversize) {
      _processJsonlLine({ line: pending.replace(/\r$/, ''), lineNo, events, diagnostics, filePath, maxLineChars });
    }
  } catch (err) {
    diagnostics.push({ level: 'error', message: err.message, filePath });
  } finally {
    if (!suppliedFd) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  return { events, diagnostics };
}

function readJsonlSource(source = {}) {
  const filePath = source.sourceFile || source.uri;
  const metadata = source.metadata && typeof source.metadata === 'object' ? source.metadata : {};
  const verifiedFd = metadata.verifiedTranscriptFd;
  const input = Number.isInteger(verifiedFd) ? verifiedFd : filePath;
  const bounds = [];
  if (Number.isFinite(Number(metadata.readMaxBytes))) {
    bounds.push(Math.max(0, Math.trunc(Number(metadata.readMaxBytes))));
  }
  if (Number.isInteger(verifiedFd) && Number.isFinite(Number(metadata.verifiedTranscriptSize))) {
    bounds.push(Math.max(0, Math.trunc(Number(metadata.verifiedTranscriptSize))));
  }
  return {
    input,
    filePath,
    ...readJsonlFile(input, {
      filePath,
      maxBytes: bounds.length ? Math.min(...bounds) : undefined,
    }),
  };
}

function fileVersion(filePathOrFd) {
  try {
    const stat = Number.isInteger(filePathOrFd)
      ? fs.fstatSync(filePathOrFd)
      : fs.statSync(filePathOrFd);
    return `mtime:${Math.round(stat.mtimeMs)}:size:${stat.size}`;
  } catch {
    return 'missing';
  }
}

function sourceIdFromFile(prefix, filePath) {
  const base = path.basename(filePath || 'unknown', '.jsonl');
  const hash = crypto.createHash('sha1').update(path.resolve(filePath || base)).digest('hex').slice(0, 12);
  return `${prefix}:${base}:${hash}`;
}

function extractMessageText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return extractBlocksText(value);
  if (typeof value !== 'object') return String(value);
  if (value.message?.content != null) return extractMessageText(value.message.content);
  if (value.content != null) return extractMessageText(value.content);
  if (value.text != null) return String(value.text);
  if (value.parts != null) return extractMessageText(value.parts);
  return '';
}

function extractBlocksText(blocks) {
  const parts = [];
  for (const block of blocks || []) {
    if (!block || typeof block !== 'object') continue;
    const type = String(block.type || '').toLowerCase();
    if (type === 'text' || type === 'input_text' || type === 'output_text') {
      if (block.thought === true || block.thinking === true
          || block.signature != null || block.thoughtSignature != null) continue;
      if (typeof block.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('\n').trim();
}

function extractToolCalls(value) {
  const calls = [];
  const blocks = Array.isArray(value?.content) ? value.content
    : Array.isArray(value) ? value
      : [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'tool_use' || block.type === 'function_call') {
      calls.push({
        name: block.name || block.function?.name || 'tool',
        input: parseToolInput(block.input ?? block.arguments ?? {}),
      });
    }
  }
  return calls;
}

function parseToolInput(value) {
  if (value == null) return {};
  if (typeof value === 'object') return value;
  if (typeof value !== 'string') return { value: String(value) };
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : { value: parsed };
  } catch {
    return { raw: value };
  }
}

function summarizeToolInput(toolName, input) {
  const parsed = parseToolInput(input);
  if (!parsed || typeof parsed !== 'object') return '';
  const direct = parsed.file_path || parsed.filePath || parsed.path || parsed.command || parsed.cmd || parsed.pattern || parsed.query || parsed.raw;
  if (direct) return truncate(String(direct), 160);
  const keys = Object.keys(parsed);
  if (keys.length === 0) return '';
  return truncate(JSON.stringify(parsed), 160);
}

function cleanUserText(text) {
  if (!text) return '';
  return String(text)
    .replace(/\r\n/g, '\n')
    .replace(/^\s*<environment_context>[\s\S]*?<\/environment_context>\s*/gi, '')
    .replace(/^\s*<permissions instructions>[\s\S]*?<\/permissions instructions>\s*/gi, '')
    .replace(/^\s*<skills_instructions>[\s\S]*?<\/skills_instructions>\s*/gi, '')
    .replace(/^\s*<plugins_instructions>[\s\S]*?<\/plugins_instructions>\s*/gi, '')
    .replace(/^\s*<skill>[\s\S]*?<\/skill>\s*/gi, '')
    .trim();
}

function looksLikeToolResult(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return true;
  const head = trimmed.slice(0, 600);
  return [
    /^\[Request interrupted/i,
    /^<tool_use_error>/i,
    /^<system-reminder>/i,
    /^<local-command-/i,
    /^<command-/i,
    /^<task-notification>/i,
    /^<environment_context>/i,
    /^<permissions instructions>/i,
    /^<skills_instructions>/i,
    /^<plugins_instructions>/i,
    /^Base directory for this skill:/i,
  ].some((re) => re.test(head));
}

function cleanedContent(raw, transforms, context = {}) {
  return applyTransforms(raw, transforms, context);
}

function truncate(value, max) {
  const text = String(value || '');
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function toIso(value) {
  if (!value) return new Date().toISOString();
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

module.exports = {
  cleanUserText,
  cleanedContent,
  extractBlocksText,
  extractMessageText,
  extractToolCalls,
  fileVersion,
  looksLikeToolResult,
  parseToolInput,
  readJsonlFile,
  readJsonlSource,
  jsonlMaxLineChars,
  jsonlReadChunkBytes,
  sourceIdFromFile,
  summarizeToolInput,
  toIso,
  truncate,
};
