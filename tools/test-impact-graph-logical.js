'use strict';

// tools/test-impact-graph.js v15 (first real split): the read edge a
// `readLogicalSource('<repo-relative entry>')` call creates. Split out of the (frozen) graph module;
// the parse-time half runs inside walkRequires, the assembly-time half after the declared inputs.

const path = require('node:path');

// A `readLogicalSource('<repo-relative entry>')` call (tools/logical-source.js through
// tests/helpers/source-slice.js -- what `split-file.js apply --retarget-tests` turns every
// `fs.readFileSync(<entry>)` into) reads the entry's PRE-SPLIT program: the entry itself and every
// file its split manifest lists. At parse time only the entry becomes a read spec, spelled relative
// to the reading file so the resolver and every consumer see the same `../server.js` spec the raw
// read produced before the split; the manifest files are added at ASSEMBLY by
// expandLogicalReadEdges (the record is cached by the test file's blob, and a manifest can change
// without the test changing -- the same reason declared inputs expand at assembly).
function logicalReadSpec(entryRelPath, fromRelPath) {
  const fromDir = path.posix.dirname(String(fromRelPath).split(path.sep).join('/'));
  const relative = path.posix.relative(fromDir, entryRelPath);
  return relative.startsWith('.') ? relative : `./${relative}`;
}
function isLogicalReadCallee(callee) {
  if (callee.type === 'Identifier') return callee.name === 'readLogicalSource' || callee.name === 'readLogicalSourceMasked';
  if (callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier') {
    return callee.property.name === 'readLogicalSource' || callee.property.name === 'readLogicalSourceMasked';
  }
  return false;
}
// The portable retarget form retains the original filename expression. The shared path
// resolver supplies file-relative specs; normalize those back to manifest entry keys.
// Keep ordinary read specs even when a path escapes the tree, but never expand an
// out-of-tree path as though it were a repository-owned split entry.
function resolvedLogicalReads(specs, fromRelPath) {
  const entries = [];
  for (const spec of specs) {
    if (!spec.startsWith('.')) continue;
    const entry = path.posix.normalize(path.posix.join(path.posix.dirname(fromRelPath), spec));
    if (entry !== '..' && !entry.startsWith('../')) entries.push(entry);
  }
  return [...new Set(entries)];
}
// Shared by raw filesystem reads and the portable logical-source wrapper. Resolvable
// filenames create terminal read edges, never executable import edges. Unresolved
// arguments keep the filesystem reader's source-like and temporary-base classification:
// logical readers also accept paths created by fixtures, which are not product inputs.
function recordSourceRead(argument, context, output) {
  const { resolve, classify, scope, source, fromRelPath, logical, isSourceLike, lineOf } = context;
  const value = resolve(argument, scope);
  if (value !== null) {
    const specs = Array.isArray(value) ? value : [value];
    output.readSpecs.push(...specs);
    if (logical && fromRelPath) output.logicalReads.push(...resolvedLogicalReads(specs, fromRelPath));
    return;
  }
  if (!argument) return;
  const kind = classify(argument, scope);
  if (kind === 'tmp') return;
  const text = source.slice(argument.start, argument.end).replace(/\s+/g, ' ').slice(0, 120);
  if (!isSourceLike(text)) return;
  const sites = kind === 'unknown' ? output.unknownBaseReads : output.undeclaredSourceReads;
  sites.push({ line: lineOf(source, argument.start), text });
}
// expandLogicalReadEdges(graph, files, records, rootDir) -> graph
// A record's `logicalReads` (the entries its `readLogicalSource('<entry>')` calls name, v15) read
// the entry's PRE-SPLIT program, so every file the entry's split manifest lists
// (lint/split-manifests under rootDir, read through tools/logical-source.js) is a read edge too. Done
// at assembly, never in the cached record: the manifest changes when the entry is split again or
// re-split, while the test file -- and so its blob-keyed record -- does not. No manifest (an unsplit
// tree, or a fixture) leaves the entry edge the parser already produced.
function expandLogicalReadEdges(graph, files, records, rootDir) {
  const reading = files.filter((f) => (records[f.relPath]?.logicalReads || []).length > 0);
  const logical = reading.length ? require('./logical-source.js') : null;
  const manifestFiles = new Map();
  for (const f of reading) {
    for (const entry of records[f.relPath].logicalReads) {
      if (!manifestFiles.has(entry)) {
        let listed = [];
        let manifest = null;
        try {
          manifest = logical.manifestFor(entry, { root: rootDir });
          if (manifest && Array.isArray(manifest.files)) listed = manifest.files;
        } catch (_error) { /* expected: an unreadable manifest index leaves the entry edge alone */ }
        if (manifest?.version === 2 && manifest.kind === 'browser-iife'
          || manifest?.version === 3 && manifest.kind === 'browser-classic') {
          const { readBrowserFile, slugFor } = require('./split-file/browser-common');
          const manifestPath = `lint/split-manifests/${slugFor(entry)}.json`;
          const fresh = JSON.parse(readBrowserFile(rootDir, manifestPath));
          // Invalid v2 metadata is a discovery failure, never an entry-only cache hit.
          logical.readLogicalSource(entry, { root: rootDir });
          listed = [...fresh.files, ...(fresh.metadataFiles || []), logical.planPathFor(entry, { root: rootDir }), manifestPath];
        }
        manifestFiles.set(entry, listed);
      }
      for (const relPath of manifestFiles.get(entry)) {
        if (relPath === f.relPath) continue;
        if (!graph.readEdges.has(f.relPath)) graph.readEdges.set(f.relPath, new Set());
        graph.readEdges.get(f.relPath).add(relPath);
        if (!graph.readReverse.has(relPath)) graph.readReverse.set(relPath, new Set());
        graph.readReverse.get(relPath).add(f.relPath);
      }
    }
  }
  return expandClassicDeclaredInputs(graph, rootDir);
}

// A declared read of a served classic entry consumes its complete response cohort,
// including the immutable metadata that determines those bytes. This also covers
// forwarded/parameterized frontend readers without inventing an executable edge.
function expandClassicDeclaredInputs(graph, rootDir) {
  const fs = require('node:fs');
  const marker = Buffer.from('// @split-classic-entry');
  for (const [entry, readers] of [...(graph.readReverse || [])]) {
    if (!/(?:^|\/)public\/.*\.js$/.test(entry)) continue;
    let prefix;
    let fd;
    try {
      fd = fs.openSync(path.resolve(rootDir, entry), 'r');
      prefix = Buffer.alloc(marker.length);
      const count = fs.readSync(fd, prefix, 0, prefix.length, 0);
      if (count !== marker.length || !prefix.equals(marker)) continue;
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    // Missing, stale, unsafe or downgraded metadata is a discovery failure.
    const owner = require('./split-file/classic-metadata').readClassicOwner(entry, { root: rootDir });
    const inputs = [...owner.manifest.files, owner.planPath,
      require('./logical-classic-source').classicManifestPath(entry)];
    for (const reader of [...readers]) for (const file of inputs) {
      if (file === reader) continue;
      if (!graph.readEdges.has(reader)) graph.readEdges.set(reader, new Set());
      graph.readEdges.get(reader).add(file);
      if (!graph.readReverse.has(file)) graph.readReverse.set(file, new Set());
      graph.readReverse.get(file).add(reader);
    }
  }
  return graph;
}

module.exports = { logicalReadSpec, isLogicalReadCallee, recordSourceRead, expandLogicalReadEdges };
