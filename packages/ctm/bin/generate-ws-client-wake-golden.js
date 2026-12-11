#!/usr/bin/env node
'use strict';
// @test-inputs: ../public/index.html ../public/js/index/

const fs = require('node:fs');
const path = require('node:path');

const CTM_ROOT = path.join(__dirname, '..');
const INDEX_PATH = path.join(CTM_ROOT, 'public', 'index.html');
const DISPATCH_PATH = path.join(CTM_ROOT, 'public', 'js', 'ws', 'wake-digest-dispatch.js');
const GOLDEN_PATH = path.join(CTM_ROOT, 'lint', 'ws-client-wake-golden.json');
// Once index.html is split, its inline block is a run of
// `<script src="js/index/…">` tags and the handler this golden scans lives in one of those files. The
// source the scan sees is the page plus every such file in tag order -- which IS the logical source
// -- read from public/ directly, so the shipped copy of this generator
// (create-memda payload, runtime-closure-policy) depends on nothing outside the payload. Before a
// split there are no such tags and the page is read byte for byte as before.
const INDEX_PART_TAG_RE = /<script\s+src="(js\/index\/[^"?]+)(?:\?[^"]*)?"[^>]*><\/script>/g;

function readIndexSource() {
  const page = fs.readFileSync(INDEX_PATH, 'utf8');
  const parts = [...page.matchAll(INDEX_PART_TAG_RE)].map((match) => match[1]);
  if (!parts.length) return page;
  const chunks = parts.map((rel) => `// @@part ${rel}\n${fs.readFileSync(path.join(CTM_ROOT, 'public', rel), 'utf8')}`);
  return `${page}\n${chunks.join('\n')}`;
}

function extractFunctionBody(source, functionName) {
  const marker = `function ${functionName}(`;
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`missing ${marker}`);
  const open = source.indexOf('{', start + marker.length);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}' && --depth === 0) return source.slice(open, index + 1);
  }
  throw new Error(`unbalanced ${functionName} body`);
}

function scanCaseLabels(body) {
  return [...body.matchAll(/case\s+'([^']*)'\s*:/g)].map((match) => match[1]);
}

function defaultModuleTypes() {
  if (!fs.existsSync(DISPATCH_PATH)) return [];
  delete require.cache[require.resolve(DISPATCH_PATH)];
  const dispatch = require(DISPATCH_PATH);
  return Array.isArray(dispatch.WAKE_MEMDA_TYPES) ? [...dispatch.WAKE_MEMDA_TYPES] : [];
}

function buildWakeGolden(indexSource, options = {}) {
  const switchTypes = scanCaseLabels(extractFunctionBody(indexSource, '_applyWakeDigestEvent'));
  const moduleTypes = options.moduleTypes == null ? defaultModuleTypes() : [...options.moduleTypes];
  const switchSet = new Set(switchTypes);
  const overlap = moduleTypes.filter((type) => switchSet.has(type)).sort();
  const union = [...new Set([...switchTypes, ...moduleTypes])].sort();
  return {
    version: 1,
    context: 'wake-digest',
    sourceFunction: '_applyWakeDigestEvent',
    unknownBehavior: 'ignore',
    replayPolicy: 'deferred-digest',
    switch: switchTypes,
    module: moduleTypes,
    overlap,
    union,
  };
}

function main() {
  const golden = buildWakeGolden(readIndexSource());
  fs.writeFileSync(GOLDEN_PATH, `${JSON.stringify(golden, null, 2)}\n`);
  console.log(`wake switch: ${golden.switch.length}`);
  console.log(`wake module: ${golden.module.length}`);
  console.log(`wake union: ${golden.union.length}`);
  console.log(`wrote ${path.relative(process.cwd(), GOLDEN_PATH)}`);
}

if (require.main === module) main();

module.exports = { buildWakeGolden, extractFunctionBody, scanCaseLabels };
