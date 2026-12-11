#!/usr/bin/env node
'use strict';

// Boundary lint: nothing outside internal/ may require/import a module under internal/.
// The dependency direction is one-way (internal -> core public plugin API); core must keep
// working when internal/ is absent. Plugins are loaded only by path/package name from user
// config (shared/plugin-host), never by a static require.
//
//   node tools/internal-boundary-lint.js [--root <dir>]
//
// Exit 1 with a file:line list on any violation.

const fs = require('node:fs');
const path = require('node:path');

const SCAN_EXT = new Set(['.js', '.cjs', '.mjs']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'internal', 'coverage', '.results']);
const SPEC_RE = /\b(?:require|require\.resolve|import)\s*\(\s*(['"`])([^'"`]+)\1|\bimport\s+(?:[^'"`;]*?\s+from\s+)?(['"])([^'"]+)\3|\bexport\s+[^'"`;]*?\s+from\s+(['"])([^'"]+)\5/g;

function walk(root, rel, out) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') return out;
    throw error;
  }
  for (const entry of entries) {
    const next = rel ? path.join(rel, entry.name) : entry.name;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) && !(entry.name === 'internal' && rel)) continue;
      walk(root, next, out);
    } else if (entry.isFile() && SCAN_EXT.has(path.extname(entry.name))) {
      out.push(next);
    }
  }
  return out;
}

function isInside(parent, target) {
  const relative = path.relative(parent, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function findViolations(root) {
  const internalDir = path.join(root, 'internal');
  // The overlay's own package name (read as data, never required), so a bare
  // `require('<name>')` is caught too. Absent internal/ -> path checks only.
  let internalPackage = null;
  try {
    internalPackage = JSON.parse(fs.readFileSync(path.join(internalDir, 'package.json'), 'utf8')).name || null;
  } catch (error) {
    if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) throw error;
  }
  const violations = [];
  for (const rel of walk(root, '', [])) {
    const file = path.join(root, rel);
    const text = fs.readFileSync(file, 'utf8');
    SPEC_RE.lastIndex = 0;
    let match;
    while ((match = SPEC_RE.exec(text))) {
      const spec = match[2] || match[4] || match[6];
      if (!spec) continue;
      let hit = false;
      if (internalPackage && (spec === internalPackage || spec.startsWith(`${internalPackage}/`))) hit = true;
      else if (spec.startsWith('.') || spec.startsWith('/')) hit = isInside(internalDir, path.resolve(path.dirname(file), spec));
      if (hit) {
        const line = text.slice(0, match.index).split('\n').length;
        violations.push(`${rel}:${line}: ${spec}`);
      }
    }
  }
  return violations;
}

function main(argv) {
  const rootIndex = argv.indexOf('--root');
  const root = path.resolve(rootIndex >= 0 ? argv[rootIndex + 1] : path.join(__dirname, '..'));
  const violations = findViolations(root);
  if (violations.length) {
    console.error(`[internal-boundary] FAIL: ${violations.length} require/import(s) of internal/ from core:`);
    for (const v of violations) console.error(`  ${v}`);
    console.error('[internal-boundary] core must not depend on internal/; expose an extension point in packages/shared/plugin-host instead.');
    return 1;
  }
  console.log('[internal-boundary] ok (no core module requires internal/)');
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { findViolations, main };
