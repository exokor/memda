// packages/agent/tools/smart-truncation.js
// Smart output truncation for the coding agent.
// Inspired by OpenCode's truncate.ts (packages/opencode/src/tool/truncate.ts).
// Saves full output to temp file and returns a hint to grep/read it.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { strFlag } = require('../lib/env-flags');
const { getDataDir } = require('../lib/ctm-data-dir.js');

// MEMDA_DATA_DIR first (memda's own override), then the canonical resolver for
// the HOME-based default.
const DATA_DIR = strFlag('MEMDA_DATA_DIR', '') || getDataDir();
const TRUNCATION_DIR = path.join(DATA_DIR, 'truncated');
const MAX_LINES = 2000;
const MAX_BYTES = 50 * 1024; // 50KB
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

/**
 * Truncate large tool output. If output exceeds limits, saves full output
 * to a temp file and returns a hint telling the LLM to use read_file/grep_files.
 *
 * Ported from OpenCode's Truncate service (tool/truncate.ts).
 *
 * @param {string} text - Full tool output
 * @param {string} sessionId - Coding session ID
 * @param {string} toolCallId - Tool call ID for unique filename
 * @param {object} [opts]
 * @param {'head'|'tail'|'head+tail'} [opts.direction='head+tail'] - Which side(s) to preserve.
 * @param {boolean} [opts.hasTaskTool=false] - Use delegation-oriented hint text.
 * @returns {{ content: string, truncated: boolean, savedPath?: string }}
 */
function truncateOutput(text, sessionId, toolCallId, opts = {}) {
  const direction = ['head', 'tail', 'head+tail'].includes(opts.direction) ? opts.direction : 'head+tail';
  const lines = text.split('\n');
  const totalBytes = Buffer.byteLength(text, 'utf-8');

  // Check if truncation is needed
  if (lines.length <= MAX_LINES && totalBytes <= MAX_BYTES) {
    return { content: text, truncated: false };
  }

  // Save full output to file
  if (!fs.existsSync(TRUNCATION_DIR)) {
    fs.mkdirSync(TRUNCATION_DIR, { recursive: true });
  }
  const filename = `${sessionId}-${toolCallId}.txt`;
  const savedPath = path.join(TRUNCATION_DIR, filename);
  fs.writeFileSync(savedPath, text, 'utf8');

  const preview = buildPreview(lines, { direction });
  const shown = preview.head.length + preview.tail.length;
  const removed = Math.max(0, lines.length - shown);
  const omitted = direction === 'head+tail'
    ? `[... ${removed} lines omitted; full output saved at ${savedPath} ...]`
    : `...${removed} lines truncated...`;
  const hint = [
    '',
    omitted,
    '',
    `Output truncated. Full output saved to ${savedPath}`,
    opts.hasTaskTool
      ? 'Delegate to the explore agent or use grep_files/read_file on the saved output to inspect the full content.'
      : 'Use read_file with offset/limit or grep_files to search the full content.',
  ].join('\n');

  const content = direction === 'tail'
    ? preview.tail.join('\n') + hint
    : direction === 'head'
      ? preview.head.join('\n') + hint
      : `${preview.head.join('\n')}${hint}\n${preview.tail.join('\n')}`;

  return {
    content,
    truncated: true,
    savedPath,
  };
}

function buildPreview(lines, { direction = 'head+tail' } = {}) {
  if (direction === 'head') return { head: takeFromStart(lines, MAX_LINES, MAX_BYTES), tail: [] };
  if (direction === 'tail') return { head: [], tail: takeFromEnd(lines, MAX_LINES, MAX_BYTES) };

  const headBudgetLines = Math.max(1, Math.floor(MAX_LINES / 2));
  const tailBudgetLines = Math.max(1, MAX_LINES - headBudgetLines);
  const headBudgetBytes = Math.max(1, Math.floor(MAX_BYTES / 2));
  const tailBudgetBytes = Math.max(1, MAX_BYTES - headBudgetBytes);
  const head = takeFromStart(lines, headBudgetLines, headBudgetBytes);
  const tail = takeFromEnd(lines.slice(head.length), tailBudgetLines, tailBudgetBytes);
  return { head, tail };
}

function takeFromStart(lines, maxLines, maxBytes) {
  const out = [];
  let bytes = 0;
  for (let i = 0; i < lines.length && out.length < maxLines; i++) {
    const lineBytes = Buffer.byteLength(lines[i], 'utf-8') + (out.length > 0 ? 1 : 0);
    if (bytes + lineBytes > maxBytes) break;
    out.push(lines[i]);
    bytes += lineBytes;
  }
  return out;
}

function takeFromEnd(lines, maxLines, maxBytes) {
  const out = [];
  let bytes = 0;
  for (let i = lines.length - 1; i >= 0 && out.length < maxLines; i--) {
    const lineBytes = Buffer.byteLength(lines[i], 'utf-8') + (out.length > 0 ? 1 : 0);
    if (bytes + lineBytes > maxBytes) break;
    out.push(lines[i]);
    bytes += lineBytes;
  }
  out.reverse();
  return out;
}

/**
 * Clean up truncation files older than the retention period.
 * @param {number} [retentionMs=RETENTION_MS] - Retention period in milliseconds.
 *   Pass 0 to delete ALL files (test cleanup).
 */
function cleanupTruncationFiles(retentionMs = RETENTION_MS) {
  if (!fs.existsSync(TRUNCATION_DIR)) return;

  const cutoff = Date.now() - retentionMs;
  const entries = fs.readdirSync(TRUNCATION_DIR);

  for (const entry of entries) {
    const filePath = path.join(TRUNCATION_DIR, entry);
    try {
      const stat = fs.statSync(filePath);
      if (stat.mtimeMs < cutoff) {
        fs.unlinkSync(filePath);
      }
    } catch { /* expected: statSync/unlinkSync throw ENOENT when a concurrent sweep already reaped this cache entry, or EPERM on an entry owned by another user; either way that file is not ours to clean, and the loop continues reaping the remaining expired entries. */ }
  }
}

module.exports = {
  truncateOutput,
  buildPreview,
  cleanupTruncationFiles,
  TRUNCATION_DIR,
  MAX_LINES,
  MAX_BYTES,
};
