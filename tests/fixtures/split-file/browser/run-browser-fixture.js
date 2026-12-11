#!/usr/bin/env node
'use strict';

// Run one browser fixture and print a deterministic JSON of its observable behaviour.
//
//   node tests/fixtures/split-file/browser/run-browser-fixture.js <page.html | file.js>
//
// The test runs this against the fixture BEFORE the split and again against the split copy, and asserts
// the two JSON documents are deep-equal. Classic scripts (inline and `<script src>`) all run in ONE vm
// context, in document order, sharing one global object — exactly the environment the split preserves — so a
// load-order or hoisting mistake shows up as a different JSON, not as a silent pass.
//
// Nothing here may print an absolute path: the observable JSON is `{ observations, surface, globals }`.
// The splitter's own `window.__<Name>Core` namespace objects are excluded from `globals` (they are the
// split mechanism, not fixture behaviour).

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SCRIPT_PATTERN = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
const INTERNAL = /^__/;
const SEEDED = new Set(['console', 'window', 'log', '__observations']);

function makeContext() {
  const sandbox = {
    console,
    __observations: [],
    log(label, value) { sandbox.__observations.push([label, value]); },
  };
  vm.createContext(sandbox);
  sandbox.window = sandbox; // a classic script's `window` IS the global object
  return sandbox;
}

function runScript(sandbox, text, label) {
  try {
    vm.runInContext(text, sandbox, { filename: label });
  } catch (error) {
    sandbox.__observations.push([`!!throw:${label}`, String(error && error.message)]);
  }
}

function runPage(pagePath) {
  const dir = path.dirname(pagePath);
  const html = fs.readFileSync(pagePath, 'utf8');
  const sandbox = makeContext();
  const pattern = new RegExp(SCRIPT_PATTERN.source, 'gi');
  let match = pattern.exec(html);
  while (match !== null) {
    const attrs = match[1] || '';
    if (/\btype\s*=\s*["']module["']/i.test(attrs)) {
      match = pattern.exec(html);
      continue;
    }
    const srcMatch = /src\s*=\s*["']([^"']+)["']/i.exec(attrs);
    if (srcMatch) {
      const src = srcMatch[1].split('?')[0].replace(/^\//, '');
      const file = path.resolve(dir, src);
      if (!fs.existsSync(file)) {
        sandbox.__observations.push([`!!missing:${src}`, null]);
      } else {
        runScript(sandbox, fs.readFileSync(file, 'utf8'), src);
      }
    } else {
      runScript(sandbox, match[2], 'inline');
    }
    match = pattern.exec(html);
  }
  return sandbox;
}

function runFile(filePath) {
  const sandbox = makeContext();
  runScript(sandbox, fs.readFileSync(filePath, 'utf8'), path.basename(filePath));
  return sandbox;
}

function replacer(_key, value) {
  if (typeof value === 'function') return '[function]';
  if (value instanceof RegExp) return `[${String(value)}]`;
  return value;
}

function main(argv) {
  const target = argv[0];
  if (!target) {
    process.stderr.write('usage: run-browser-fixture.js <page.html|file.js>\n');
    return 2;
  }
  const sandbox = /\.html?$/i.test(target) ? runPage(path.resolve(target)) : runFile(path.resolve(target));
  const api = sandbox.MemdaSession || sandbox.CtmMobile || null;
  const surface = api && typeof api === 'object' ? Object.keys(api).sort() : [];
  const globals = Object.keys(sandbox)
    .filter((name) => !INTERNAL.test(name) && !SEEDED.has(name))
    .sort();
  const document = {
    observations: sandbox.__observations,
    surface,
    globals,
  };
  process.stdout.write(`${JSON.stringify(document, replacer, 2)}\n`);
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { runPage, runFile, main };
