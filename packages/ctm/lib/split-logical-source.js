'use strict';

// After the server.js split the entry is an 82-line LOADER: the code
// moved into server/state.js, server/parts/NN-*.js and server/init/NN.js, which the loader
// `require('./...')`s in load order. A CTM lint that used to read server.js as TEXT must keep
// scanning that moved code, so this module reconstructs the loader's "split source": the
// concatenation of every file its top-level `require('./...')` calls name, in load order, each
// preceded by a `// @@part <path relative to packages/ctm/>` marker (the marker
// convention, mirroring the repo-root tools/logical-source.js). The loader IS the manifest:
// no manifest file, no plan, no repo-root lookup -- nothing to keep in sync.
//
// This file lives under packages/ctm/lib/ on purpose: these lint scripts ship in the
// create-memda payload, whose runtime-closure guard refuses a relative load that leaves the
// payload, so `require('../../../tools/logical-source.js')` here would fail the bundled-skill-count
// integration test. node builtins only; no new dependency.
// A file that is not a split entry loader returns its own text unchanged, so on an unsplit tree
// every call site keeps exactly today's behaviour.

const fs = require('node:fs');
const path = require('node:path');

// This file is packages/ctm/lib/split-logical-source.js, so `..` is packages/ctm/ --
// the directory the `// @@part` marker path is relative to.
const PROJECT_ROOT = path.resolve(__dirname, '..');
const LOADER_PREFIX = '// Split entry loader for ';
const PART_MARKER = '// @@part';
// The loader's shape: `const S = require('./server/state');` plus one bare `require('./...')` per
// emitted file. The `./` filter keeps a bare builtin require (`require('node:fs')`) out.
const REQUIRE_RE = /require\s*\(\s*(['"])([^'"]+)\1\s*\)/g;

// isSplitLoader(text): the split entry's first line is stamped and nothing else in the tree starts
// with that prefix, so this is the whole loader test (no manifest, no naming convention to guess). An
// executable entry keeps its `#!` line above the stamp (packages/installer/bin/create-memda.js), so one
// leading shebang line is skipped first.
const SHEBANG_RE = /^#![^\n]*\n/;
function isSplitLoader(text) {
  return typeof text === 'string' && text.replace(SHEBANG_RE, '').startsWith(LOADER_PREFIX);
}

// Length-preserving comment blanking: a `require('./x')` quoted in a loader comment must never be
// read as a load, and every byte position stays comparable to the raw text. A loader's header IS a
// comment block, so this is load-bearing, not defensive.
function blankComments(text) {
  let out = '';
  let index = 0;
  while (index < text.length) {
    const ch = text[index];
    if (ch === '/' && text[index + 1] === '/') {
      while (index < text.length && text[index] !== '\n') { out += ' '; index += 1; }
    } else if (ch === '/' && text[index + 1] === '*') {
      out += '  ';
      index += 2;
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) {
        out += text[index] === '\n' ? '\n' : ' ';
        index += 1;
      }
      if (index < text.length) { out += '  '; index += 2; }
    } else {
      out += ch;
      index += 1;
    }
  }
  return out;
}

// The loader's top-level `require('./<rel>')` specifiers, in source order. "Top-level" is brace
// depth 0, so a require nested inside a block would not be mistaken for an emitted file.
function topLevelSpecifiers(code) {
  const specs = [];
  let depth = 0;
  let index = 0;
  let match = REQUIRE_RE.exec(code);
  while (index < code.length) {
    const ch = code[index];
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    while (match && match.index === index) {
      if (depth === 0) specs.push(match[2]);
      match = REQUIRE_RE.exec(code);
    }
    index += 1;
  }
  return specs;
}

// splitSourceFiles(absPath) -> the loaded files' absolute paths in load order ([] when absPath is
// not a split entry loader). `.js` is appended when the specifier carries no extension, matching
// how Node resolves it.
function splitSourceFiles(absPath) {
  const text = fs.readFileSync(absPath, 'utf8');
  if (!isSplitLoader(text)) return [];
  const loaderDir = path.dirname(absPath);
  return topLevelSpecifiers(blankComments(text))
    .filter((specifier) => specifier.startsWith('./'))
    .map((specifier) => {
      const resolved = path.resolve(loaderDir, specifier);
      return path.extname(resolved) ? resolved : `${resolved}.js`;
    });
}

// readSplitSource(absPath) -> the file's text, or -- when it is a split entry loader -- the
// concatenation of every file its top-level requires name, in load order, each preceded by
// `// @@part <path relative to packages/ctm/>\n`. A require naming a file that does not
// exist throws naming that path (a broken loader is loud, never a silent partial read).
function readSplitSource(absPath) {
  const text = fs.readFileSync(absPath, 'utf8');
  if (!isSplitLoader(text)) return text;
  const chunks = [];
  for (const file of splitSourceFiles(absPath)) {
    let view;
    try {
      view = fs.readFileSync(file, 'utf8');
    } catch (error) {
      throw new Error(`split-logical-source: required file ${file} not found (from ${absPath}): ${error.message}`);
    }
    const rel = path.relative(PROJECT_ROOT, file).split(path.sep).join('/');
    chunks.push(`${PART_MARKER} ${rel}\n${view.endsWith('\n') ? view : `${view}\n`}`);
  }
  return chunks.join('');
}

module.exports = { readSplitSource, isSplitLoader, splitSourceFiles };
