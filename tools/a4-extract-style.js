#!/usr/bin/env node
'use strict';

// A4 (docs/contributing/split-files.md): verbatim extraction of a page's single inline <style> block
// into a stylesheet file. The block (a `<style>` line, the CSS lines, a `</style>` line) becomes
// one line at the same position, so the cascade order against every other <link>/<style> is kept:
//   <link rel="stylesheet" href="HREF"><!-- @a4-style REL -->
// REL is the CSS file path relative to the page's directory. tools/lib/a4-virtual.js expands the
// marker back into the original block when it composes the page's virtual (pre-split) text, so
// tests, pins and lints keep reading the original page text. The CSS file holds the lines between
// the tags, unchanged (a trailing newline added by the file format).
//
//   node tools/a4-extract-style.js <page.html> --css <out.css> --href </css/x.css> [--check]

const fs = require('node:fs');
const path = require('node:path');
const { expandStyleMarkers } = require('./lib/a4-virtual');

function extractStyle(pageText) {
  const lines = pageText.split('\n');
  const open = lines.map((l, i) => (l === '<style>' ? i : -1)).filter(i => i >= 0);
  if (open.length !== 1) throw new Error(`expected exactly one bare "<style>" line, found ${open.length}`);
  const close = lines.indexOf('</style>', open[0]);
  if (close < 0) throw new Error('no bare "</style>" line after <style>');
  if (lines.slice(open[0] + 1, close).some(l => /<\/?style[\s>]/i.test(l))) throw new Error('nested style tag inside the block');
  const css = lines.slice(open[0] + 1, close).join('\n') + '\n';
  return { css, before: lines.slice(0, open[0]), after: lines.slice(close + 1) };
}

function main(argv) {
  const page = argv[0];
  const flag = (n) => { const i = argv.indexOf(n); return i < 0 ? null : argv[i + 1]; };
  const cssPath = flag('--css');
  const href = flag('--href');
  if (!page || !cssPath || !href) throw new Error('usage: a4-extract-style.js <page.html> --css <out.css> --href </css/x.css>');
  const pageAbs = path.resolve(page);
  const cssAbs = path.resolve(cssPath);
  const original = fs.readFileSync(pageAbs, 'utf8');
  const { css, before, after } = extractStyle(original);
  const rel = path.relative(path.dirname(pageAbs), cssAbs).split(path.sep).join('/');
  const marker = `<link rel="stylesheet" href="${href}"><!-- @a4-style ${rel} -->`;
  const next = [...before, marker, ...after].join('\n');
  // round-trip proof before writing anything
  const back = expandStyleMarkers(next, pageAbs, () => css);
  if (back !== original) throw new Error('round-trip failed: expanded page differs from the original');
  fs.mkdirSync(path.dirname(cssAbs), { recursive: true });
  fs.writeFileSync(cssAbs, css);
  fs.writeFileSync(pageAbs, next);
  process.stdout.write(`extracted ${css.split('\n').length - 1} CSS lines -> ${cssPath}; page ${original.split('\n').length} -> ${next.split('\n').length} lines; round-trip OK\n`);
}

if (require.main === module) {
  try { main(process.argv.slice(2)); } catch (error) { process.stderr.write(`[a4-extract-style] ${error.message}\n`); process.exit(1); }
}
module.exports = { extractStyle };
