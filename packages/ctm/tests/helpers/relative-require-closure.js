'use strict';

const fs = require('node:fs');
const path = require('node:path');

// The files a fixture must copy so that a module tree really loads from the copy: the given roots
// plus every `require('./…')` / `require('../…')` they reach, transitively, inside `baseDir`.
// A hard-coded list breaks as soon as one layout splits a module (the OSS export's A4 link entries
// load a `module-link.js` runtime and `<entry>/part-NN.js` sections the tools tree does not have),
// so a fixture derives its closure from the source it copies instead. Builtins and bare package
// specifiers are not followed; a relative specifier that resolves outside `baseDir` throws, because
// the fixture would then load a file it never copied.
//
// Copy with `copyRelativeRequireClosure`, never with fs.copyFileSync: under the project test runners
// a read of a split link entry yields its logical (whole) text, so the closure walked from that text
// has no section files, and only the bytes the walk read make a self-contained copy.
const REQUIRE_RE = /require\(\s*(['"])(\.{1,2}\/[^'"]+)\1\s*\)/g;

function resolveRelative(fromFile, specifier) {
  const target = path.resolve(path.dirname(fromFile), specifier);
  for (const candidate of [target, `${target}.js`, `${target}.json`, path.join(target, 'index.js')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`relative-require-closure: ${specifier} from ${fromFile} does not resolve`);
}

// Returns the closure as paths relative to `baseDir`, roots first, in discovery order.
function relativeRequireClosure(baseDir, roots) {
  const base = path.resolve(baseDir);
  const seen = new Set();
  const order = [];
  const queue = roots.map((rel) => path.resolve(base, rel));
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    const rel = path.relative(base, file);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`relative-require-closure: ${file} is outside ${base}`);
    }
    seen.add(file);
    order.push(rel);
    if (!file.endsWith('.js')) continue;
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(REQUIRE_RE)) queue.push(resolveRelative(file, match[2]));
  }
  return order;
}

// Writes the closure of `roots` (relative to `baseDir`) under `destDir`, each file with the text
// the walk read, and returns the relative paths written.
function copyRelativeRequireClosure(baseDir, roots, destDir) {
  const closure = relativeRequireClosure(baseDir, roots);
  for (const rel of closure) {
    const target = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // The same utf8 read the walk made: the logical-source view answers a TEXT read of a link entry
    // with its whole text, and a byte read with the entry's own bytes.
    fs.writeFileSync(target, fs.readFileSync(path.join(baseDir, rel), 'utf8'));
  }
  return closure;
}

module.exports = { relativeRequireClosure, copyRelativeRequireClosure };
