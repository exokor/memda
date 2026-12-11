'use strict';

// Shared helpers for the coding-agent memory-file adapters (claude-memory, codex-memory).
// Pure: no brain access, no home-directory defaults. Callers pass explicit roots.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function _unquote(value) {
  const v = String(value).trim();
  if (v.length >= 2 && ((v[0] === '"' && v[v.length - 1] === '"') || (v[0] === "'" && v[v.length - 1] === "'"))) {
    const inner = v.slice(1, -1);
    return v[0] === '"' ? inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\') : inner.replace(/''/g, "'");
  }
  return v;
}

// Tolerant YAML subset: `key: value`, quoted values, one two-level `metadata:` block of indented
// `key: value` lines (flattened onto attrs, top-level keys win). No frontmatter -> attrs = {}, body = text.
function parseFrontmatter(text) {
  const source = String(text || '');
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
  if (!match) return { attrs: {}, body: source };
  const attrs = {};
  const nested = {};
  let inBlock = false;
  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const indented = /^\s+/.test(line);
    const kv = /^\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const [, key, rawValue] = kv;
    if (!indented) {
      if (rawValue.trim() === '') { inBlock = key === 'metadata'; continue; }
      inBlock = false;
      attrs[key] = _unquote(rawValue);
    } else if (inBlock) {
      nested[key] = _unquote(rawValue);
    }
  }
  for (const [key, value] of Object.entries(nested)) if (attrs[key] === undefined) attrs[key] = value;
  return { attrs, body: source.slice(match[0].length) };
}

function contentSha(text) {
  return crypto.createHash('sha256').update(String(text ?? '')).digest('hex');
}

function listMarkdownFiles(root, { recursive = false, exclude = [] } = {}) {
  const out = [];
  const skip = new Set(exclude);
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return; // expected: root not present on this machine
      throw error; // RETHROW: EACCES etc. is a real configuration problem the ingest loop reports
    }
    for (const entry of entries) {
      if (skip.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (recursive) walk(full); continue; }
      if (entry.isFile() && entry.name.endsWith('.md')) out.push(full);
    }
  };
  walk(root);
  return out.sort();
}

const JOURNAL_HEADER = /^## (\d{4}-\d{2}-\d{2})\s*[—-]\s*(.+)$/;

function splitJournal(text) {
  const entries = [];
  let current = null;
  for (const line of String(text || '').split(/\r?\n/)) {
    const header = JOURNAL_HEADER.exec(line);
    if (header) {
      if (current) entries.push(current);
      current = { date: header[1], title: header[2].trim(), lines: [] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) entries.push(current);
  return entries.map(({ date, title, lines }) => ({ date, title, body: lines.join('\n').trim() }));
}

module.exports = { parseFrontmatter, contentSha, listMarkdownFiles, splitJournal };
