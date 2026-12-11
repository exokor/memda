'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { CONTROL } = require('../lib/published-composer-control');

function validateArtifactLayout(root) {
  const resolved = path.resolve(String(root || ''));
  const reasons = [];
  let manifest = null;
  try { manifest = JSON.parse(fs.readFileSync(path.join(resolved, 'package.json'), 'utf8')); }
  catch { reasons.push('artifact is missing readable package.json'); }
  if (manifest && String(manifest.name || '') !== 'memda') reasons.push('artifact package.json name must be memda');
  if (manifest && String(manifest.version || '') !== CONTROL.version) {
    reasons.push('artifact package.json version must be ' + CONTROL.version);
  }
  for (const relative of ['packages/ctm/server.js', 'packages/ctm/public/index.html']) {
    if (!fs.statSync(path.join(resolved, relative), { throwIfNoEntry: false })?.isFile()) {
      reasons.push('artifact is missing ' + relative);
    }
  }
  return { valid: reasons.length === 0, reasons };
}

module.exports = { validateArtifactLayout };
