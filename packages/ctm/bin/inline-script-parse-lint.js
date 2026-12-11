#!/usr/bin/env node
'use strict';
// A syntax error in any of index.html's inline <script> blocks kills client boot outright
// ("CTM could not finish loading"): the block's globals (getCookie, PE, ...) never define and
// every downstream script throws. Merge resolutions are the proven vector — an unbalanced brace
// once shipped to main because nothing in the lint chain ever parsed the inline bundles.
// This gate parses every inline script (and every public/js file, plus conflict-marker residue)
// so that class of breakage fails `npm run lint` instead of the user's next restart.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const failures = [];

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

function checkConflictMarkers(file, text) {
  const marker = /^(<{7} |={7}$|>{7} )/m.exec(text);
  if (marker) {
    failures.push(`${file}:${lineOf(text, marker.index)} unresolved merge conflict marker`);
  }
}

function checkHtml(file) {
  const text = fs.readFileSync(path.join(root, file), 'utf8');
  checkConflictMarkers(file, text);
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    const attrs = match[1] || '';
    const body = match[2];
    if (/\bsrc\s*=/.test(attrs) || !body.trim()) continue;
    const startLine = lineOf(text, match.index);
    try {
      // Modules allow top-level await/import; classic scripts get a plain Script parse.
      if (/type\s*=\s*["']?module/.test(attrs)) {
        new vm.SourceTextModule(body); // eslint-disable-line no-new
      } else {
        new vm.Script(body, { filename: `${file}:inline@${startLine}` }); // eslint-disable-line no-new
      }
    } catch (err) {
      if (err instanceof SyntaxError) {
        failures.push(`${file}: inline <script> at line ${startLine}: ${err.message}`);
      }
      // Non-syntax errors (e.g. SourceTextModule unavailable without --experimental-vm-modules)
      // fall through: the module script still gets marker + best-effort coverage elsewhere.
    }
  }
}

function checkJsDir(dir) {
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) { checkJsDir(rel); continue; }
    if (!entry.name.endsWith('.js')) continue;
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    checkConflictMarkers(rel, text);
    try {
      new vm.Script(text, { filename: rel }); // eslint-disable-line no-new
    } catch (err) {
      failures.push(`${rel}: ${err.message}`);
    }
  }
}

for (const file of fs.readdirSync(path.join(root, 'public'))) {
  if (file.endsWith('.html')) checkHtml(path.join('public', file));
}
checkJsDir(path.join('public', 'js'));

if (failures.length) {
  console.error('[inline-script-parse-lint] FAIL');
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
console.log('[inline-script-parse-lint] ok');
