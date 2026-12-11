'use strict';

// packages/installer/tests/helpers/legacy-brand-fixture.js
//
// Points `MEMDA_LEGACY_BRAND_FILE` at a temp file holding a MADE-UP legacy brand, so a test that needs
// non-empty legacy values runs against a brand that is NOT the product's former one. The former brand
// is private data read at run time (packages/installer/lib/legacy-names.js); a test must therefore
// never spell it. Require this module at the VERY TOP of a test file — before any product module — so
// legacy-names.js reads the fixture when it first loads.
//
// The values are exactly the ones legacy-names.js derives from `stem`/`final`, plus the invented
// `repos` block below:
//   bare word         'zorbo'          (stem + final, lower case)
//   identity prefix   'zorbo-'
//   tools layout      { agentDir: 'zorb-o', installerDir: 'create-zorbo', ctmDir: 'zorb-tools-ctm' }
//   relay origins     https://r.zorbo.invalid, https://relay.zorbo.invalid, https://m.zorbo.invalid
// The twelve spellings are on the exported `spellings` array below.
//
// The `repos` block names the old repository / tools-checkout directories that are NOT a function of the
// brand word. Only `ctmDir` needs one here (the export layout names the CTM project `ctm`, so the tools
// checkout's own name must differ for a layout-parity test to tell the two apart); `oss`/`private` and
// the agent/installer directories keep their brand-derived spellings, which legacy-names.test.js pins.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const STEM = 'zorb';
const FINAL = 'o';
const BARE = STEM + FINAL;

const DATA = Object.freeze({
  contract: 'memda-legacy-brand/1',
  stem: STEM,
  final: FINAL,
  keepSpanSources: Object.freeze([
    Object.freeze({ source: 'zorbonaut', flags: 'g' }),
  ]),
  // The invented repository spellings that the brand letters cannot reproduce. `ctmDir` is the one that
  // matters: it must differ from the export layout's `ctm` so a layout-parity test can tell them apart.
  repos: Object.freeze({
    oss: `${BARE}-oss`,
    private: `${BARE}-private`,
    ctmDir: 'zorb-tools-ctm',
    agentDir: `${STEM}-${FINAL}`,
    installerDir: `create-${BARE}`,
  }),
});

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-legacy-brand-'));
const file = path.join(dir, 'legacy-brand.json');
fs.writeFileSync(file, JSON.stringify(DATA));
process.env.MEMDA_LEGACY_BRAND_FILE = file;

// The CTM runner preloads packages/shared/live-data-shield.cjs, whose live-data guard requires
// packages/installer/lib/brand.js and, through it, packages/installer/lib/legacy-names.js -- BEFORE a
// test file's own body runs, i.e. before the line above exists. Those modules read the brand once at
// load, so their cached exports hold the empty (no-brand) shape. Drop the cache entry of every module
// that reads a legacy value at load time; the next require re-evaluates it against the brand above. A
// no-op wherever they were never loaded (a bare `node --test`, the installer/shared runners).
const BRAND_READER_SUFFIXES = Object.freeze([
  '/lib/legacy-names.js',
  '/lib/brand.js', // the installer's brand module (also reached as create-memda/lib/brand.js)
  'packages/shared/repo-root.js',
  'packages/shared/session-id.js',
  'packages/shared/transcript-record-type.js',
]);
for (const cachedPath of Object.keys(require.cache)) {
  if (BRAND_READER_SUFFIXES.some((suffix) => cachedPath.endsWith(suffix))) delete require.cache[cachedPath];
}

// The twelve spellings, in the migrator's order (longest spelling of each case first).
const spellings = Object.freeze([
  'Zorb-O', 'Zorb-o', 'Zorb_O', 'ZorbO', 'Zorbo',
  'ZORB-O', 'ZORB_O', 'ZORBO',
  'zorb-o', 'zorb_o', 'zorbO', 'zorbo',
]);

module.exports = Object.freeze({
  DATA,
  dir,
  file,
  stem: STEM,
  final: FINAL,
  bare: BARE,
  spellings,
  // The tools-checkout CTM directory name from the `repos` block, so a test that names a legacy
  // checkout can take it from here instead of spelling an old layout name.
  ctmDir: DATA.repos.ctmDir,
});
