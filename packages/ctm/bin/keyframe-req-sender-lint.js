#!/usr/bin/env node
'use strict';

// The keyframe-request sender gate:
// _requestStateSyncKeyframe (public/js/terminal/runtime-16.js) is the ONLY sender of a raw
// `{ type: 'keyframe-req', ... }` wire message -- every other browser-side call site must go
// through it (with a `reason`) so the discipline state (keyframeRequestDiscipline) sees every
// request and can enforce the one-budget-per-session rate limit. A second raw sender bypasses
// that budget the same way the four call sites this lint guards did. This lint keeps a fifth one
// from ever being added: any `type: 'keyframe-req'` literal outside the allow-listed sender file
// fails the commit gate.

const fs = require('node:fs');
const path = require('node:path');
const { stripComments } = require('../../../tools/lib/lint-mask');

const ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const SOURCE_EXTENSIONS = new Set(['.html', '.js', '.cjs', '.mjs']);

// The ONE legitimate sender -- _requestStateSyncKeyframe's priority-bypass branch and its
// ordinary discipline 'send' branch both live here and both count as the single admitted site.
const ALLOWED_FILES = new Set(['public/js/terminal/runtime-16.js']);

const KEYFRAME_REQ_RE = /\btype\s*:\s*['"]keyframe-req['"]/g;

function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (SOURCE_EXTENSIONS.has(path.extname(entry.name))) out.push(full);
  }
  return out;
}

function relFromRoot(file) {
  return path.relative(ROOT, file).replace(/\\/g, '/');
}

function countSites(text) {
  const masked = stripComments(text);
  const matches = masked.match(KEYFRAME_REQ_RE);
  return matches ? matches.length : 0;
}

// sources: Map<relativePathFromRoot, fileContents> -- lets the test drive a fixture tree
// without touching disk, and lets the CLI drive the real public/ tree.
function analyze(sources) {
  const violations = [];
  let allowedCount = 0;
  for (const [relPath, text] of sources) {
    const count = countSites(text);
    if (!count) continue;
    if (ALLOWED_FILES.has(relPath)) {
      allowedCount += count;
      continue;
    }
    violations.push({ file: relPath, count });
  }
  return { violations, allowedCount, ok: violations.length === 0 };
}

function collectSources(publicDir = PUBLIC_DIR) {
  const sources = new Map();
  for (const file of walk(publicDir)) {
    sources.set(relFromRoot(file), fs.readFileSync(file, 'utf8'));
  }
  return sources;
}

function main() {
  const sources = collectSources();
  const result = analyze(sources);
  if (!result.ok) {
    console.error('[keyframe-req-sender-lint] FAIL -- raw keyframe-req sender(s) outside '
      + [...ALLOWED_FILES].join(', ') + ':');
    for (const violation of result.violations) {
      console.error(`  ${violation.file}: ${violation.count} site(s)`);
    }
    console.error('Route the request through _requestStateSyncKeyframe(id, { reason, ... }) '
      + 'instead of sending type:\'keyframe-req\' directly.');
    process.exit(1);
  }
  console.log(`[keyframe-req-sender-lint] OK -- ${result.allowedCount} admitted site(s) in `
    + [...ALLOWED_FILES].join(', '));
}

if (require.main === module) main();

module.exports = { analyze, countSites, collectSources, ALLOWED_FILES };
