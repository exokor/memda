'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Git mode120000 authenticates link text, not the bytes its consumers execute.
// Generated dependency links are untracked and validated by their separate owner.
function assertSourceLinkBoundary(root, relative) {
  const refusal = () => new Error(`source link boundary refused: ${JSON.stringify(relative)}`);
  if (typeof relative !== 'string' || !relative || path.isAbsolute(relative)) throw refusal();
  try {
    const canonical = fs.realpathSync(root);
    const full = path.resolve(root, relative);
    const lexical = path.relative(path.resolve(root), full);
    if (!lexical || lexical === '..' || lexical.startsWith(`..${path.sep}`) || path.isAbsolute(lexical)
        || !fs.lstatSync(full).isSymbolicLink()) throw refusal();
    const resolved = fs.realpathSync(full);
    const inside = path.relative(canonical, resolved);
    if (inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) throw refusal();
    const stat = fs.statSync(resolved);
    if (!stat.isFile() && !stat.isDirectory()) throw refusal();
  } catch {
    // Broken/looping links and OS errors must not leak private referent paths.
    throw refusal();
  }
}

module.exports = { assertSourceLinkBoundary };
