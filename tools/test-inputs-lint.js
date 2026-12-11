#!/usr/bin/env node
'use strict';

// test-inputs-lint: lists every file (test, helper, or closure member) that reads product source through a
// path the impact graph cannot resolve (graph.undeclaredSourceReads) and has no
// `// @test-inputs:` header. Such a file's result-cache digest is blind to the
// file it reads, so the adapter refuses to cache it until the header exists.
//
//   node tools/test-inputs-lint.js --root <repo-root> [--report]
//
// A site is listed (and fails the lint) only when its file is in the require
// closure of at least one test file; other files go under the
// `unreachable (not in any test closure)` heading. Reads whose base comes from
// a function parameter / process.argv are `unknown-base`: not product source of
// this tree, never counted. Exit 1 when any site is listed; --report lists but exits 0.

const path = require('node:path');
const graphLib = require('./test-impact-graph');
const digestLib = require('./test-input-digest');
// Match the planner and dynamic-require lint: declarations can resolve installer
// and repository test helpers as well as the two applications.
const ROOTS = [...graphLib.DEFAULT_ROOTS, 'tests', 'tests-integration', 'storage', 'create-memda'];

function sortedEntries(map) {
  return [...(map || new Map())].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function testClosureMembers(graph) {
  const members = new Set();
  for (const file of graph.edges.keys()) {
    if (!file.endsWith('.test.js')) continue;
    for (const member of digestLib.closureFor(graph, file)) members.add(member);
  }
  return members;
}

// findSites(root) -> { undeclared: [...], unreachable: [...], unknownBase: [...] }
function findSites(root) {
  const { graph } = graphLib.loadOrBuildGraph(root, { roots: ROOTS });
  const reachable = testClosureMembers(graph);
  const undeclared = [];
  const unreachable = [];
  for (const [file, reads] of sortedEntries(graph.undeclaredSourceReads)) {
    if (digestLib.parseDeclaredInputs(path.resolve(root, file)).length > 0) continue;
    for (const read of reads) (reachable.has(file) ? undeclared : unreachable).push({ file, line: read.line, text: read.text });
  }
  const unknownBase = [];
  for (const [file, reads] of sortedEntries(graph.unknownBaseReads)) {
    for (const read of reads) unknownBase.push({ file, line: read.line, text: read.text });
  }
  return { undeclared, unreachable, unknownBase };
}

function findUndeclared(root) {
  return findSites(root).undeclared;
}

function main(argv) {
  const rootIndex = argv.indexOf('--root');
  const root = path.resolve(rootIndex < 0 ? process.cwd() : argv[rootIndex + 1]);
  const report = argv.includes('--report');
  const { undeclared, unreachable, unknownBase } = findSites(root);
  for (const site of undeclared) process.stdout.write(`${site.file}:${site.line}  ${site.text}\n`);
  if (report) {
    process.stdout.write(`\nunknown-base (base from a parameter / process.argv; not this tree's product source) [${unknownBase.length}]\n`);
    for (const site of unknownBase) process.stdout.write(`  ${site.file}:${site.line}  ${site.text}\n`);
    process.stdout.write(`\nunreachable (not in any test closure) [${unreachable.length}]\n`);
    for (const site of unreachable) process.stdout.write(`  ${site.file}:${site.line}  ${site.text}\n`);
    process.stdout.write(`\nundeclared [${undeclared.length}]\n`);
  }
  if (undeclared.length && !report) {
    process.stderr.write(`[test-inputs-lint] ${undeclared.length} undeclared source read(s); add a // @test-inputs: header\n`);
    return 1;
  }
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { findUndeclared, findSites, main };
