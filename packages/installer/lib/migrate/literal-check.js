'use strict';

/*
 * literal-check.js — after mapping, every functional tag value must occur
 * as a string literal in the target build's code; a value the code never spells is a value the new
 * build cannot match, and the migration refuses rather than writing a tag nothing recognises.
 *
 * Shipped beside the migrator, so it may require ONLY node: builtins, ../brand.js and siblings in
 * packages/installer/lib/migrate.
 */

const fs = require('node:fs');
const path = require('node:path');

const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.json']);
// A variable tail (`memda_draft_<uuid>`) is checked by the prefix that ends at its last separator.
const SEPARATORS = new Set(['_', '-', '.', ':']);

function isTestDir(name) {
  return name === 'node_modules' || name.startsWith('tests');
}

function walk(root, out) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return out; // HANDLE: an absent tree has no literals
    throw err;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (isTestDir(entry.name)) continue;
      walk(full, out);
    } else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

// `value` as a quoted string literal, or as a template-literal prefix ending right before `${`.
function presentIn(text, value) {
  if (!value) return false;
  for (const quote of ["'", '"', '`']) {
    if (text.includes(`${quote}${value}${quote}`)) return true;
  }
  return text.includes('`' + value + '${');
}

// The longest proper prefix of `value` that ends in a separator (`memda_draft_` for
// `memda_draft_<uuid>`), or '' when the value has no such prefix.
function prefixTag(value) {
  for (let i = value.length - 1; i > 0; i -= 1) {
    if (SEPARATORS.has(value[i - 1])) return value.slice(0, i);
  }
  return '';
}

/**
 * @param {{ values: string[], treeRoot: string }} opts
 * @returns {{ missing: string[] }} the values no source file under treeRoot spells
 */
function literalCheck({ values, treeRoot } = {}) {
  if (!treeRoot) throw new TypeError('literalCheck: treeRoot is required');
  const files = walk(treeRoot, []);
  const texts = files.map((file) => fs.readFileSync(file, 'utf8'));
  const missing = [];
  for (const value of new Set((values || []).filter((v) => typeof v === 'string' && v))) {
    if (texts.some((text) => presentIn(text, value))) continue;
    const prefix = prefixTag(value);
    if (prefix && texts.some((text) => text.includes('`' + prefix + '${'))) continue;
    missing.push(value);
  }
  return { missing };
}

module.exports = { literalCheck, presentIn, prefixTag };
