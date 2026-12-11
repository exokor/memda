'use strict';
const S = require('../state');
const collectHeader = require('../parts/01-collect-header');
const readLogical = require('../parts/02-read-logical');



// After a file is split by tools/split-file.js, the ORIGINAL text of the
// entry file no longer exists in one place: it lives as the manifest-declared emitted files
// (load order: parts, then init files). This module reconstructs that "logical source" so the
// 270 test files that read packages/ctm/server.js as TEXT (and 107 that read
// public/index.html, 18 db.js) keep finding the functions they slice by name, and so the
// source pins that target a split file keep resolving.
//
// The plan says the part bodies are "spliced back at the original declaration positions". The RAW
// view (`{ normalized: false }`) is LOAD-ORDER CONCATENATION with a `// @@part <path>` marker line
// before each file -- what `split-file.js verify` and the goldens read. The NORMALIZED view (the
// default, plus the first real split's findings) is the plan as written: every emitted top-level
// statement put back at its original position, from the plan's per-statement line ranges
// (`parts[].ranges` / `init[].ranges`, each `[previousEnd, end]`), with a marker whenever the file
// changes. Measured on the first real split: 76 CTM unit tests slice a function together with the
// `let`/`const` declared beside it, or assert "declared above", and only the original order keeps
// them meaningful. The pairing needs statement boundaries, so it parses each file
// with acorn (the splitter's own copy, packages/ctm/node_modules); without acorn, or when a
// plan cannot be reconciled with the emitted files, the normalized view falls back to load order
// and says so once on stderr.
//
// No new runtime dependency: node builtins, plus acorn when present (optional, see above). Nothing here imports tools/split-file/ (the splitter is
// a producer of the manifest JSON read below, never a runtime dependency of the reader).
//
// Manifest (written by the splitter at lint/split-manifests/<slug>.json):
//   { "version": 1, "entry": "packages/ctm/server.js", "kind": "cjs",
//     "planSha256": "<hex>", "state": "packages/ctm/server/state.js",
//     "files": ["packages/ctm/server/parts/01-boot-env.js", "...", "packages/ctm/server/init/01.js"],
//     "names": { "_runBootSequence": "packages/ctm/server/parts/48-run-boot.js" },
//     "splices": [ { "file": "...", "name": "_resolveEnvPath", "originalLine": 12 } ] }
// All paths are repo-root-relative, posix.
//
// The DEFAULT view is the NORMALIZED one. A `must` pattern in
// lint/source-pins.json was written against the PRE-split text, but the emitted files spell four
// things the surface rewrite changed (`S.<bound>`, `<alias>.<fn>`, a rebased relative `require`, and a
// declaration turned into `S.<name> = `). normalizeEmittedFile() undoes exactly those four, per
// emitted file, from the plan of record (lint/split-plans/<slug>.json, the file `split-file.js
// plan` wrote) -- never by guessing. `{ normalized: false }` is the RAW view, byte for byte what
// was produced; `split-file.js verify` and the goldens keep reading it.
//
// A manifest WITHOUT its plan is a BROKEN SPLIT, not a pre-split tree, so the
// normalized view is loud about it. A split commit must stage both
// lint/split-manifests/<slug>.json and lint/split-plans/<planSlug>.json, and the two slugs differ
// for an html entry (`packages-ctm-public-index.html.json` vs
// `packages-ctm-public-index.json`), so the pairing cannot be inferred from the file name:
// it is checked. With a manifest present and no plan, the default view throws naming the plan path
// (`planPathFor`, the same spelling tools/check-isolated-commit.js stages); `{ normalized: false }`
// needs no plan and keeps reading the raw bytes.




{ const __split_t = require('../../lib/lint-mask.js'); S.maskNonCode = __split_t.maskNonCode; }

S.MANIFEST_DIR_SEGMENTS = ['lint', 'split-manifests'];
S.PLAN_DIR_SEGMENTS = ['lint', 'split-plans'];
// The statement-positions sidecar. It records the pairing a SUCCESSFUL span
// pairing produced for every emitted file, keyed by statement, so a later hand edit that changes a
// statement's line count (the post-split way to change a split entry) can be paired by key instead of
// by line span. It sits OUTSIDE the manifest on purpose: it is not part of `split-file.js verify`'s
// proof, and a stale one degrades gracefully (see alignFromSidecar).
S.POSITIONS_DIR_SEGMENTS = ['lint', 'split-positions'];



S.cachedRepoRoot = null;

// One directory scan per (root, dir mtime+size). A tree with no lint/split-manifests directory
// (today's unsplit tree, most fixtures) caches the empty index under a null stamp.
S.manifestIndexCache = new Map();

// planFor(entryRelPath, { root }) -> the parsed plan, or null when the tree holds none. Read once
// per (root, entry, mtime+size) so a pin lint over dozens of pins parses it once.
S.planCache = new Map();

// positionsFor(entryRelPath, { root }) -> the parsed sidecar, or null. Read once per (root, entry,
// mtime+size). No freshness enforcement: a sidecar the plan moved on from is simply not applicable
// (its planSha256 will not match) and the read falls back to today's span pairing and note.
S.positionsCache = new Map();

// The sha256 of the plan of record's BYTES -- the same digest the manifest carries. An
// unreadable plan has no digest, and a sidecar can then never apply.
S.planDigestCache = new Map();

// The emitted header is generated text: `const S = require('<rel>/state')`, one alias
// require per referenced peer part, and the duplicated pure consts (an initializer may wrap onto
// continuation lines), separated from the body by the emitter's blank line (tools/split-file/emit-cjs.js).
// The emitted footer is the trailing run of `exports.<name> = <name>;` lines. Nothing in either was
// ever written the pre-split way, so the normalized view DROPS both: a pin written against the
// pre-split text cannot match generated lines, and keeping them left the concatenation unparseable
// as one program (`S`, every alias and every duplicated pure const re-declared once per file --
// `Identifier 'S' has already been declared`, measured on the first real split). The entry loader
// and the state file are generated in full and are dropped from the normalized view the same way.




// acorn is optional: the source-order reassembly needs statement boundaries, nothing else does.
// Resolved the way tools/split-file/analyze.js resolves it (the splitter's own copy under
// packages/ctm/node_modules, then a root install); absent, the view stays in load order.
S.acornModule = undefined;

// Rule 6: a destructuring declaration (`const { a, b: c } = require('./x');`) was rewritten by
// tools/split-file/rewrite-ops.js into one block `{ const __split_t = <init>; S.a = __split_t.a;
// S.c = __split_t.b; }` (destructured bindings assign the state object member by member).
// After rule 1 the members are bare again; this puts the declaration back on one line with the
// kind the plan records for its bindings. A block whose bindings disagree on kind is left alone.


// The header's duplicated pure consts are the ONLY surviving copies of those declarations (the
// emitter removes the original statement), so the first copy of each is kept
// for the reassembly to put back at the original position. A copy may continue over several
// lines (a wrapped string initializer); a continuation is any header line that does not itself
// start a header entry.
// The header is parsed when acorn is available: a line test cannot tell a header entry from a line
// INSIDE a multi-line initializer that looks like one -- a template literal whose continuation line
// is itself `const fs = require('node:fs');` would be cut to its first line, so the dropped range's
// surplus came out too large and the init file could not be paired. Each top-level
// `const <pure> = ...` declaration contributes its own full source lines.


S.collapseWhitespace = (text) => String(text).replace(/\s+/g, ' ').trim();

S.fallbackNoted = new Set();

// readLogicalSource(entryRelPath, { root, normalized }) -> the emitted files' current text.
// `normalized` (default true) is the pre-split program: the surface rewrites undone (rules
// 1-6), every generated header/footer dropped, the two generated files (the entry loader and the
// state file) left out, and the statements in ORIGINAL order with a `// @@part <path>` marker
// wherever the file changes -- one parseable program again. `{ normalized: false }` is the raw
// emitted bytes of every manifest file in load order, loader and state included, one marker per
// file. Throws `no split manifest for <entry>` on a tree that was never split, and the
// error above when the manifest is there but its plan is not. `{ normalized: false }` needs no plan.
S.viewCache = new Map();

// entryDigests({ root }) -> Map<sha256 of an entry file's CURRENT bytes, entryRelPath>, one
// entry per manifest. Digest computation is cached per (root, entry) by the entry file's
// mtime+size, so a rewrite of the entry invalidates exactly that one row.
S.entryDigestCache = new Map();

// `node tools/logical-source.js --write-positions <entry>`. Every existing export and
// signature is unchanged; this is the only CLI this module has.
if (S.__require.main === S.__module) {
  const argv = process.argv.slice(2);
  const flag = argv.indexOf('--write-positions');
  const entry = flag >= 0 ? argv[flag + 1] : null;
  if (flag < 0 || !entry || entry.startsWith('--')) {
    process.stderr.write('usage: node tools/logical-source.js --write-positions <entry>\n');
    process.exitCode = 2;
  } else {
    try {
      const written = readLogical.writePositions(entry, { root: process.cwd() });
      process.stdout.write(`positions: ${written.path}\n`);
    } catch (error) {
      process.stderr.write(`logical-source: ${error.message}\n`);
      process.exitCode = 2;
    }
  }
}

S.__module.exports = {
  loadManifestIndex: collectHeader.loadManifestIndex, // the manifest index itself, for census tests that must skip a split entry's emitted files
  generatedHeaderText: collectHeader.generatedHeaderText, readLogicalSource: readLogical.readLogicalSource, readLogicalSourceMasked: readLogical.readLogicalSourceMasked, manifestFor: collectHeader.manifestFor, planFor: collectHeader.planFor, planPathFor: collectHeader.planPathFor, planSlug: collectHeader.planSlug, entryDigests: readLogical.entryDigests, repoRoot: collectHeader.repoRoot,
  writePositions: readLogical.writePositions, positionsPathFor: collectHeader.positionsPathFor,
};