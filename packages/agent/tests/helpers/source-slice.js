'use strict';

// Thin wrapper around the shared function-source slicer (tools/source-slice.js is
// shared by both memda and CTM -- see
// packages/ctm/tests/helpers/source-slice.js for the sibling copy). Replaces ~59 ad-hoc local
// `extractFunction`-style helpers.
//
// A
// source that does not contain the named function but whose sha256 equals a split
// entry file's CURRENT bytes (tools/logical-source.js) is retried against that
// entry's logical source. Unlike the CTM sibling there is no
// composed-dashboard arm here -- Memda has no extracted HTML client.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const core = require('../../../../tools/source-slice.js');

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function extractFunctionSource(source, name, opts = {}) {
  try { return core.extractFunctionSource(source, name, opts); }
  catch (error) {
    if (typeof source !== 'string' || !/not found$/.test(error.message)) throw error;
    // eslint-disable-next-line global-require
    const { entryDigests, readLogicalSource, repoRoot } = require('../../../../tools/logical-source.js');
    const root = opts.root || repoRoot();
    const entry = entryDigests({ root }).get(sha256(source));
    if (!entry) throw error;
    return core.extractFunctionSource(readLogicalSource(entry, { root }), name, { ...opts, maskedSource: undefined });
  }
}

// Used by `--retarget-tests`:
// the ONE reader a rewritten test calls instead of `fs.readFileSync(<entry>, 'utf8')`; the plain
// file text when the entry has no split manifest, so the rewrite is a no-op before a split.
//
// The retarget pass hands the ORIGINAL read expression to `require('node:path').resolve(...)`, so the
// entry may arrive as an ABSOLUTE filename; the manifest index and tools/logical-source.js are keyed by
// repository-relative POSIX paths, so an absolute entry is normalized against the resolved root
// first. A repository-relative entry keeps working exactly as before.
function readLogicalSource(entryPath, opts = {}) {
  // eslint-disable-next-line global-require
  const logical = require('../../../../tools/logical-source.js');
  const root = opts.root || logical.repoRoot();
  const entryRelPath = path.isAbsolute(entryPath) ? path.relative(root, entryPath).split(path.sep).join('/') : entryPath;
  if (!logical.manifestFor(entryRelPath, { root })) {
    return fs.readFileSync(path.resolve(root, entryRelPath), 'utf8');
  }
  return logical.readLogicalSource(entryRelPath, { root });
}

module.exports = { extractFunctionSource, readLogicalSource, maskStringsAndComments: core.maskStringsAndComments };
