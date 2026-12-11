'use strict';

// ── the ONE declaration of the public/index.html line ceiling ──────────────
//
// The ceiling has exactly ONE home: lint/file-size-freeze.json, the ledger ../../tools/file-size-lint.js
// enforces. A second literal in a test file is the defect this module exists to prevent -- the two
// homes drift apart, and the looser one hides a growth the fast chain reports. The page carried three
// independent pins once -- one in tests/owner-asks-inbox.test.js, another in
// tests/recent-session-groups.test.js and a third value read from the ledger, all against the same
// file (this module collapses the rest).
//
// The repo root comes from the shared marker walk (packages/shared/repo-root.js), never a hand-counted
// `__dirname` depth: the OSS export moves this file to packages/ctm/tests/helpers/, where the depth
// changes and the marker does not. The project directory comes from the one layout table
// (tools/lib-repo-layout.js projectDirs), so no directory name is spelled here either.
//
// READ MEASURE: `lineCount` is the lint's own rule (a trailing newline is not a line), NOT
// `source.split('\n').length`, which counts the newline as an extra empty last line. Any ceiling
// compared against `lineCount` is therefore one BELOW the same bound written for `split('\n').length`.

const fs = require('node:fs');
const path = require('node:path');

const { resolveRepoRoot } = require('@memda/shared/repo-root');
const { projectDirs } = require('../../../../tools/lib-repo-layout');

const REPO_ROOT = resolveRepoRoot(__dirname);
// The ledger ../../tools/file-size-lint.js reads (packages/ctm/lint/file-size-freeze.json). The
// `lint` and `file-size-freeze.json` segments are not renamed by the OSS export, so they are safe to
// spell; the CTM directory prefix is NOT spelled -- it differs between the source tree and the
// exported tree, so it comes from the layout table.
const FREEZE_LEDGER = path.join(REPO_ROOT, projectDirs(REPO_ROOT).ctm, 'lint', 'file-size-freeze.json');

const INDEX_HTML = 'public/index.html';

// Bounds the TREND, not one landing (AGENTS.md: a ceiling bounds a trend; the exact-count pins these
// readers replaced froze one landing's own measurement and went red on the next legitimate one). This
// page is a frozen, shrink-only monolith whose ordinary landing adds about a line, so 16 is roughly
// eight ordinary landings of slack -- a lineage of landings tripped a ceiling pinned to the exact
// count, which is the failure this headroom exists to absorb.
const HEADROOM = 16;

let _ledger = null;

function ledger() {
  if (_ledger === null) _ledger = JSON.parse(fs.readFileSync(FREEZE_LEDGER, 'utf8'));
  return _ledger;
}

// The frozen count of `file`, exactly as the ledger records it: `files` is the ledger's own map (the
// flat top-level map is the pre-`version` shape, kept so both readers' `(freeze.files || freeze)`
// access still resolves). Undefined for a file the ledger does not carry -- a caller that treats
// absence as a signal (a split entry) says so itself.
function frozenCeiling(file) {
  const files = ledger().files || ledger();
  return files[file];
}

// The lint's own line rule (../../tools/file-size-lint.js#lineCount): a trailing newline is not a line.
// `split('\n').length` is one MORE than this for a file that ends with a newline.
function lineCount(source) {
  if (!source) return 0;
  const trimmed = source.endsWith('\n') ? source.slice(0, -1) : source;
  if (trimmed === '') return source === '' ? 0 : 1;
  return trimmed.split('\n').length;
}

// public/index.html's ceiling, in `lineCount`'s measure: the ledger value plus HEADROOM. The number
// lives in the ledger, so a ledger bump moves every reader of this page at once and every
// reader pins the same value.
//
// NO `+ 1` HERE. The two collapsed readers (tests/user-groups.test.js,
// tests/recent-session-groups.test.js) carried `ledger + 1 + HEADROOM` because they measured with
// `split('\n').length`, which counts the trailing newline as an extra (empty) line. `lineCount` above
// is the lint's rule and does NOT count it, so the same bound is `ledger + HEADROOM`. Keeping the +1
// would silently loosen every reader by one line -- the opposite of what this module is for.
function indexHtmlCeiling() {
  const frozen = frozenCeiling(INDEX_HTML);
  if (!Number.isInteger(frozen)) {
    throw new Error(`lint/file-size-freeze.json has no integer entry for ${INDEX_HTML} (got ${JSON.stringify(frozen)})`);
  }
  return frozen + HEADROOM;
}

module.exports = { HEADROOM, FREEZE_LEDGER, INDEX_HTML, frozenCeiling, lineCount, indexHtmlCeiling };
