'use strict';

// This tree's own directory names, for fixtures that model the repository in a temp tree.
// Tools keeps packages/ctm/, packages/agent/ and tools/; the OSS export moves them to packages/ctm/,
// packages/agent/ and tools/. The names are read off the tree (tools/lib-repo-layout.js,
// packages/shared/repo-root.js), never written as literals -- the export's path pass rewrites a literal
// that spells one of them, which is exactly how one side of an assertion goes stale. The project
// IDS are renamed too, so the agent's id is read from this tree's own name table.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { projectDirs, NAME_TO_PROJECT } = require('../../tools/lib-repo-layout');
const { binDirName } = require('../../packages/shared/repo-root');
const { blobShaMap } = require('../../tools/test-input-digest');

const LAYOUT = projectDirs();
const CTM_DIR = LAYOUT.ctm;
const AGENT_DIR = LAYOUT[NAME_TO_PROJECT.get('@memda/agent')];
const BIN_DIR = binDirName(__dirname);
// The digest model carries the repo-root lockfile plus one lockfile per project, and the manifest
// SORTS its rows, so this list (and every expectation built from it) is sorted, not spelling order.
const ALL_LOCKFILES = ['package-lock.json', `${CTM_DIR}/package-lock.json`, `${AGENT_DIR}/package-lock.json`].sort();

// `blobShaMap` when the tree carries git metadata, and the same relPath -> sha shape computed from
// the files on disk when it does not: the OSS export harness writes a plain directory (no .git),
// where `git ls-files` cannot run at all.
function treeBlobShaMap(root) {
  const probe = spawnSync('git', ['rev-parse', '--git-dir'], { cwd: root, stdio: 'ignore' });
  if (!probe.error && probe.status === 0) return blobShaMap(root);
  const map = new Map();
  const walk = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== '.git') walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      map.set(path.relative(root, abs).split(path.sep).join('/'), crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex'));
    }
  };
  walk(root);
  return map;
}

module.exports = { CTM_DIR, AGENT_DIR, BIN_DIR, ALL_LOCKFILES, treeBlobShaMap };
