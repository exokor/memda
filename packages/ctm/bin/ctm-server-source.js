'use strict';
// @test-inputs: ../server.js ../server/ ../db.js ../db/ ../lib/module-link.js ../../shared/module-link.js
// A4 (docs/contributing/split-files.md): the LOGICAL text of server.js -- the entry with every
// section moved out by tools/split-section.js spliced back at its original position and the
// generated link code reversed. Byte-identical to the pre-split server.js at split time, so
// tests and lints that read server.js source keep asserting the same text. Read physical
// files only when a test is about the physical layout.

const fs = require('node:fs');
const path = require('node:path');
const { readVirtualSource, isLinkSectionFile } = require('../../../tools/lib/a4-virtual');

const SERVER_JS = path.join(__dirname, '..', 'server.js');

// A split loader (tools/split-file.js) keeps no statements: its program lives in
// <entry>/state.js, <entry>/parts/* and <entry>/init/*, which the loader requires in load order.
// Return that composed program, exactly what the tools-side readers return
// (tests/helpers/source-slice.js readLogicalSource): the manifest's logical source when the entry
// has a split manifest (markers and entry seams restored), the loader's own required files
// otherwise. `null` means the file is not a split loader, so the caller keeps its A4 rule.
function readD4Source(abs) {
  const raw = fs.readFileSync(abs, 'utf8');
  // eslint-disable-next-line global-require
  const { isSplitLoader, readSplitSource } = require('../lib/split-logical-source');
  if (!isSplitLoader(raw)) return null;
  // eslint-disable-next-line global-require
  const logical = require('../../../tools/logical-source.js');
  const root = logical.repoRoot();
  const rel = path.relative(root, abs).split(path.sep).join('/');
  return logical.manifestFor(rel, { root }) ? logical.readLogicalSource(rel, { root }) : readSplitSource(abs);
}

function readCtmServerSource() {
  const composed = readD4Source(SERVER_JS);
  return composed === null ? readVirtualSource(SERVER_JS) : composed;
}

const DB_JS = path.join(__dirname, '..', 'db.js');

function readCtmDbSource() {
  const composed = readD4Source(DB_JS);
  return composed === null ? readVirtualSource(DB_JS) : composed;
}

// Virtual (pre-split) text of ANY file: a split entry (server.js, db.js, ...) is rebuilt from its
// sections, a generated section file reads as '' (its code is already part of its entry's V, the
// same rule as tools/lib/a4-test-fs.js, so tree walks never count moved code twice or under the
// section's path), every other file reads as-is. A split-loader entry (workers/read-pool-worker.js,
// ...) reads as its composed program for the same reason. Shared tests use this in local `read(rel)`
// helpers.
function readCtmSource(file) {
  const abs = path.resolve(file);
  if (fs.readFileSync(abs, { encoding: 'utf8', flag: 'r' }).startsWith('// @a4-section ')) return '';
  const composed = readD4Source(abs);
  return composed === null ? readVirtualSource(abs) : composed;
}

module.exports = { readCtmServerSource, readCtmDbSource, readCtmSource, isLinkSectionFile, SERVER_JS, DB_JS };
