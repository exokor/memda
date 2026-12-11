'use strict';

const path = require('node:path');

function resolveToolPath(filePath, root) {
  if (path.isAbsolute(filePath)) return path.resolve(filePath);
  return path.resolve(root || process.cwd(), filePath);
}

function inferPatchPaths(patchText, cwd = process.cwd()) {
  const files = [];
  for (const line of String(patchText || '').split('\n')) {
    const match = line.match(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/);
    if (!match) continue;
    files.push(resolveToolPath(match[1].trim(), cwd));
  }
  return [...new Set(files)];
}

module.exports = { inferPatchPaths, resolveToolPath };
