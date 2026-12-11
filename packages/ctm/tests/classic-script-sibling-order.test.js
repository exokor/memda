'use strict';

// A page that loads classic
// <script src> files in document order must load a sibling BEFORE the script that reads
// it through its global-first fallback `: require('./x')`. In the browser `require` is
// undefined, so that fallback throws at the script's top level; every later top-level
// `let`/`const` in the same script then stays in the temporal dead zone for the life of
// the page (ECMA-262 GlobalDeclarationInstantiation). Splitting a classic script into a
// `// @split-classic-entry` entry plus parts is exactly how this page list drifts out of
// date, so the check expands split entries to their parts before scanning.
//
// @test-inputs: ../public/index.html ../public/m/index.html ../public/js/core/grant-card.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const REPO_ROOT = path.join(ROOT, '..', '..');
const PAGES = ['index.html', 'm/index.html'];
const SPLIT_HEADER = '// @split-classic-entry';
const FALLBACK_RE = /^\s*:\s*require\('(\.\/[^']+)'\)/gm;

function scriptSources(html) {
  return [...html.matchAll(/<script[^>]*\bsrc="([^"?]+)/g)].map((m) => m[1].replace(/^\//, ''));
}

// The text the browser executes for one <script src>: the file itself, or -- for a split
// classic entry -- its parts concatenated in manifest order.
function servedText(rel) {
  const file = path.join(PUBLIC, rel);
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8');
  if (!text.startsWith(SPLIT_HEADER)) return text;
  const manifest = JSON.parse(text.split('\n')[1].slice(3));
  return manifest.members
    .map((member) => fs.readFileSync(path.join(REPO_ROOT, member.file), 'utf8'))
    .join('\n');
}

test('a page loads every classic script before the sibling it reads as a global', () => {
  let checked = 0;
  const violations = [];

  for (const page of PAGES) {
    const html = fs.readFileSync(path.join(PUBLIC, page), 'utf8');
    const srcs = scriptSources(html);
    const loadedEarlier = new Set();

    for (const src of srcs) {
      const text = servedText(src);
      if (text !== null) {
        const dir = path.posix.dirname(src);
        for (const match of text.matchAll(FALLBACK_RE)) {
          checked += 1;
          const relative = match[1].endsWith('.js') ? match[1] : `${match[1]}.js`;
          const sibling = path.posix.normalize(path.posix.join(dir, relative));
          if (!loadedEarlier.has(sibling)) {
            violations.push(
              `${page}: ${src} needs ${sibling} loaded earlier — `
              + (srcs.includes(sibling) ? 'loaded LATER' : 'NOT LOADED'));
          }
        }
      }
      loadedEarlier.add(src);
    }
  }

  // Anti-vacuous: a parse failure that silently found nothing must not pass.
  assert.ok(checked >= 8, `expected at least 8 global-first fallbacks checked, saw ${checked}`);
  assert.equal(violations.length, 0,
    `classic script load-order violations:\n${violations.join('\n')}`);
});
