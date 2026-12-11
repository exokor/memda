#!/usr/bin/env node
'use strict';

// Phone CSS floor lint.
//
// Reads the CSS files named by the config (`cssFiles`, an array; `cssFile`, a single string, is
// still honoured for a one-file config) and fails (exit 1, one `file:line rule` line each) on:
//   - a `font-size` declaration below `minFontPx` (px; rem/em are multiplied by 16);
//   - a `min-height` or `height` below `minTargetPx` inside a rule whose selector targets one of the
//     config's `interactiveSelectors` (the hand-kept list of the phone's button / link / select classes).
// There is no baseline: the CSS must pass with zero exemptions. The rendered 44 x 44 / 12 px truth is
// measured by tests/rendering/scenarios/mobile-ergonomics.spec.js; this is the fast static tripwire.
//
// STALE-FAILURE MODE: a new interactive class that is not added to `interactiveSelectors` is not
// checked for its height here (font-size is checked for every rule). Values that are not plain
// px/rem/em (calc(), clamp(), var() of a non-px custom property) are skipped, not guessed.

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_CONFIG_PATH = path.join(__dirname, '..', 'lint', 'mobile-css-floor.config.json');

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
}

// Walks the CSS and returns `{ selector, prop, value, line }` for every declaration. `selector` is the
// header of the innermost enclosing block ('' at the top level); @-rule headers are kept as written.
function parseDeclarations(css) {
  const text = stripComments(css);
  const out = [];
  const stack = [];
  let buffer = '';
  let line = 1;
  let bufferLine = 1;
  const note = (ch) => { if (!buffer.trim() && !/\s/.test(ch)) bufferLine = line; };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '{') {
      stack.push(buffer.trim());
      buffer = '';
    } else if (ch === '}' || ch === ';') {
      const colon = buffer.indexOf(':');
      if (colon > 0 && stack.length) {
        out.push({
          selector: stack[stack.length - 1],
          prop: buffer.slice(0, colon).trim().toLowerCase(),
          value: buffer.slice(colon + 1).trim(),
          line: bufferLine,
        });
      }
      buffer = '';
      if (ch === '}') stack.pop();
    } else {
      note(ch);
      buffer += ch;
    }
    if (ch === '\n') line += 1;
  }
  return out;
}

function customProperties(declarations) {
  const props = new Map();
  for (const d of declarations) if (d.prop.startsWith('--')) props.set(d.prop, d.value);
  return props;
}

// px for a plain length (px/rem/em), resolving one level of var(--name[, fallback]); null when unknown.
function toPx(value, props) {
  let v = String(value).replace(/!important/i, '').trim();
  const variable = v.match(/^var\(\s*(--[\w-]+)\s*(?:,\s*([^)]+))?\)$/);
  if (variable) v = String(props.get(variable[1]) ?? variable[2] ?? '').trim();
  const m = v.match(/^(-?\d*\.?\d+)(px|rem|em)$/);
  if (!m) return null;
  return Number(m[1]) * (m[2] === 'px' ? 1 : 16);
}

// Last compound selector of each comma-separated selector, e.g. `.a .b:hover` -> `.b:hover`.
function lastCompounds(header) {
  return header.split(',').map((part) => {
    const compounds = part.trim().split(/\s+|\s*[>+~]\s*/).filter(Boolean);
    return compounds[compounds.length - 1] || '';
  });
}

function matchesInteractive(header, interactiveSelectors) {
  if (!header || header.startsWith('@')) return false;
  return lastCompounds(header).some((compound) => !compound.includes('::') && interactiveSelectors.some((entry) => {
    if (entry.startsWith('.') || entry.startsWith('#')) {
      const escaped = entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(^|[^\\w-])${escaped}(?![\\w-])`).test(compound);
    }
    if (entry.startsWith('[')) return compound.includes(entry);
    return new RegExp(`^${entry}(?![\\w-])`).test(compound);
  }));
}

function checkCss(css, config, file = 'app.css') {
  const minFont = Number(config.minFontPx ?? 12);
  const minTarget = Number(config.minTargetPx ?? 44);
  const interactive = Array.isArray(config.interactiveSelectors) ? config.interactiveSelectors : [];
  const declarations = parseDeclarations(css);
  const props = customProperties(declarations);
  const violations = [];
  for (const d of declarations) {
    if (d.prop === 'font-size') {
      const px = toPx(d.value, props);
      if (px !== null && px < minFont) {
        violations.push({ file, line: d.line, rule: `font-size ${d.value} is below ${minFont}px (${d.selector.replace(/\s+/g, ' ')})` });
      }
    } else if ((d.prop === 'min-height' || d.prop === 'height') && matchesInteractive(d.selector, interactive)) {
      const px = toPx(d.value, props);
      if (px !== null && px < minTarget) {
        violations.push({ file, line: d.line, rule: `${d.prop} ${d.value} is below ${minTarget}px on an interactive selector (${d.selector.replace(/\s+/g, ' ')})` });
      }
    }
  }
  return violations;
}

function run(root = path.join(__dirname, '..'), configPath = DEFAULT_CONFIG_PATH) {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const rels = Array.isArray(config.cssFiles) && config.cssFiles.length
    ? config.cssFiles
    : [config.cssFile || 'public/m/app.css'];
  const violations = [];
  for (const rel of rels) {
    violations.push(...checkCss(fs.readFileSync(path.join(root, rel), 'utf8'), config, rel));
  }
  const lines = violations.map((v) => `${v.file}:${v.line} ${v.rule}`);
  if (violations.length) {
    return { ok: false, violations, output: `mobile-css-floor-lint: FAILED (${violations.length})\n${lines.join('\n')}` };
  }
  return { ok: true, violations, output: `mobile-css-floor-lint: passed (${rels.join(', ')}: no font-size below ${config.minFontPx}px, no interactive height below ${config.minTargetPx}px)` };
}

if (require.main === module) {
  const result = run();
  (result.ok ? console.log : console.error)(result.output);
  if (!result.ok) process.exitCode = 1;
}

module.exports = { run, checkCss, parseDeclarations, toPx, matchesInteractive };
