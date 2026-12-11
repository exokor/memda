#!/usr/bin/env node
'use strict';

// client/server boundary lint.
//
// Two directions:
//   1. public/ source (browser JS, no build step) may not require/import
//      server internals (server.js, lib/ outside the small allowlist of
//      public/js mirrors that are GENERATED from a server-side source of
//      truth, e.g. public/js/protocol.js <- protocol/message-table.json via
//      bin/generate-protocol-table.js — that's a build-time mirror, not a
//      runtime require, so it's allowlisted here rather than flagged).
//   2. server may not read public/ internals except (a) serving bytes
//      (static file serving is a runtime fs read of a REQUEST path, not a
//      `require()`, so it never trips this lint) and (b) the mirror-gen
//      script itself (bin/generate-protocol-table.js), which legitimately
//      writes into public/js/.
//
// This is a hard-fail lint (no ratchet/baseline) — a recon expects
// zero current violations. If a legitimate one is ever found, it should be
// baselined explicitly (add to ALLOWLIST below with a comment), not ignored.
//
// Usage: node bin/client-server-boundary-lint.js

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode } = require('../../../tools/lib/lint-mask');

const ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');

// Files under public/ that are permitted to exist as a generated mirror of
// server-side logic. They do NOT require() server internals at runtime —
// this allowlist exists so a future contributor adding a genuine violation
// next to protocol.js doesn't get a false pass by proximity.
const PUBLIC_MIRROR_ALLOWLIST = new Set([
  'public/js/protocol.js',
]);

const REQUIRE_RE = /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;
const IMPORT_RE = /\bimport\s[^;]*?from\s+['"]([^'"]+)['"]/g;

function walk(dir, exts, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      walk(full, exts, out);
    } else if (exts.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

function relFromRoot(p) {
  return path.relative(ROOT, p).replace(/\\/g, '/');
}

function findImportPaths(text) {
  const masked = maskNonCode(text);
  const found = [];
  let m;
  REQUIRE_RE.lastIndex = 0;
  while ((m = REQUIRE_RE.exec(masked))) found.push(m[1]);
  IMPORT_RE.lastIndex = 0;
  while ((m = IMPORT_RE.exec(masked))) found.push(m[1]);
  return found;
}

// Direction 1: public/ -> server internals.
function checkPublicToServer() {
  const violations = [];
  const files = walk(PUBLIC_DIR, new Set(['.js']));
  for (const file of files) {
    const rel = relFromRoot(file);
    if (PUBLIC_MIRROR_ALLOWLIST.has(rel)) continue;
    const text = fs.readFileSync(file, 'utf8');
    for (const importPath of findImportPaths(text)) {
      // A relative import that, resolved from this file, lands OUTSIDE
      // public/ entirely is the violation shape (reaching back into
      // server.js or lib/). node_modules-style bare specifiers (no leading
      // '.') are not a boundary violation (browser code has none anyway;
      // no build step per project constraints).
      if (!importPath.startsWith('.')) continue;
      const resolved = path.normalize(path.join(path.dirname(file), importPath));
      if (!resolved.startsWith(PUBLIC_DIR)) {
        violations.push({ file: rel, importPath, resolved: relFromRoot(resolved) });
      }
    }
  }
  return violations;
}

// Direction 2: server (server.js, lib/) -> public/ internals via require().
// Static byte-serving (fs.readFile/createReadStream on a request path) is
// NOT a require() and is intentionally out of scope.
function checkServerToPublic() {
  const violations = [];
  const serverFiles = [
    path.join(ROOT, 'server.js'),
    ...walk(path.join(ROOT, 'lib'), new Set(['.js'])),
  ];
  for (const file of serverFiles) {
    if (!fs.existsSync(file)) continue;
    const rel = relFromRoot(file);
    const text = fs.readFileSync(file, 'utf8');
    for (const importPath of findImportPaths(text)) {
      if (!importPath.startsWith('.')) continue;
      const resolved = path.normalize(path.join(path.dirname(file), importPath));
      if (resolved.startsWith(PUBLIC_DIR)) {
        violations.push({ file: rel, importPath, resolved: relFromRoot(resolved) });
      }
    }
  }
  return violations;
}

function main() {
  const publicToServer = checkPublicToServer();
  const serverToPublic = checkServerToPublic();
  const violations = [...publicToServer, ...serverToPublic];
  if (violations.length) {
    console.error('[client-server-boundary-lint] FAIL — boundary violations found:');
    for (const v of violations) {
      console.error(`  ${v.file} imports ${v.importPath} (-> ${v.resolved})`);
    }
    process.exit(1);
  }
  console.log(`[client-server-boundary-lint] OK — 0 boundary violations (checked ${PUBLIC_MIRROR_ALLOWLIST.size} allowlisted mirror(s))`);
}

main();
