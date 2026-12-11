'use strict';

// Which non-test source files call a function, listed the same way in every layout (model
// registry, and any caller-list gate like it). Two roots, wherever the layout puts them:
// this project, and the shared package exactly as this project loads it (the directory of a
// shared module the caller already required, so the export's @memda/shared mapping finds it).
// Each file is read the way the lints read it (tools/lib/a4-virtual.js readLintSource): an A4 link
// entry as its virtual (pre-split) text and a link section as '', so a split file is listed once,
// under its entry, and a split's generated link code is never mistaken for a call. Shared files
// carry the non-path label `shared-package:`, so an expected-list literal is the same text in
// both trees.
const fs = require('node:fs');
const path = require('node:path');
const { readLintSource } = require('../../../../tools/lib/a4-virtual');

// sharedModule: the exports of a loaded shared module; sharedModuleRel: its path inside the shared
// package (e.g. 'storage/pg-backend.js'), which is the same in both trees.
function sourceFilesCalling(needle, { projectRoot, sharedModule, sharedModuleRel }) {
  const sharedFile = Object.keys(require.cache).find((key) => require.cache[key].exports === sharedModule);
  const rel = sharedModuleRel.split('/').join(path.sep);
  if (!sharedFile || !sharedFile.endsWith(path.sep + rel)) {
    throw new Error(`sourceFilesCalling: no loaded module at <shared>/${sharedModuleRel}`);
  }
  const sharedRoot = sharedFile.slice(0, -(rel.length + 1));
  const files = new Set();
  const walk = (root, label, dir = root) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || abs === sharedRoot) continue;
        if (dir === root && entry.name.startsWith('tests')) continue;
        walk(root, label, abs);
      } else if (entry.isFile() && entry.name.endsWith('.js') && readLintSource(abs).includes(needle)) {
        files.add(label + path.relative(root, abs).split(path.sep).join('/'));
      }
    }
  };
  walk(projectRoot, '');
  walk(sharedRoot, 'shared-package:');
  return [...files].sort();
}

module.exports = { sourceFilesCalling };
