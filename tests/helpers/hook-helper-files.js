'use strict';

// The runtime helper files a shell hook needs beside it, read OUT OF the hook itself: every library
// it SOURCES, plus every script those name in turn (tools/lib-tree-subs.sh reads tools/deps-doctor.js).
// Never a pinned list, which silently stops covering the hook the moment a helper is renamed or
// moved -- and never the scripts the hook INVOKES directly: those are guarded with `[ -f ... ]`, and
// a fixture that needs one copies it WITH its dependency closure (tests/helpers/bin-closure.js), so a
// bare copy of the file alone would install a script whose own requires cannot resolve.
//
// Extracted from tests-integration/pre-commit-index-state.test.js (its fixture is what calls this):
// the derivation is a helper module because that file sits at the file-size ceiling.
//
//   hookHelperFiles({ hookPath, binDirName }) -> bare paths, relative to the hook's own bin dir
//
// `hookPath` is the real hook (its dir is the base everything is resolved and trimmed against);
// `binDirName` is that dir's name in THIS tree's layout ('bin' here, 'tools' in the OSS export).

const fs = require('node:fs');
const path = require('node:path');

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Every `$ROOT/<bin>/<file>.sh|.js` the text names, with whether it was SOURCED (`. "$ROOT/..."`)
// rather than invoked. The extension carries a `(?![\w])` boundary: without it
// `$ROOT/bin/<export>/routing.json` matches greedily as `.../routing.js`, and a fixture then copies a
// path that does not exist.
function references(text) {
  return [...String(text).matchAll(/\$ROOT\/([\w./-]+\.(?:sh|js))(?![\w])/g)].map((match) => ({
    rel: match[1],
    sourced: new RegExp(`\\.\\s+["']?\\$ROOT/${escapeRegExp(match[1])}`).test(text),
  }));
}

function hookHelperFiles({ hookPath, binDirName }) {
  const hookDir = path.dirname(hookPath);
  const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  const helpers = new Set();
  for (const { rel, sourced } of references(read(hookPath))) {
    if (!rel.startsWith(`${binDirName}/`)) continue;
    const bare = rel.slice(binDirName.length + 1);
    if (sourced) helpers.add(bare);
  }
  for (const bare of [...helpers]) {
    for (const { rel } of references(read(path.join(hookDir, bare)))) {
      if (rel.startsWith(`${binDirName}/`)) helpers.add(rel.slice(binDirName.length + 1));
    }
  }
  return [...helpers];
}

module.exports = { hookHelperFiles };
