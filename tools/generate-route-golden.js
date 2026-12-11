#!/usr/bin/env node
'use strict';

// Route inventory generator for the handleApi extraction. Produces
// <ctm dir>/lint/route-golden.json:
//   { chain: [...ordered specs from the legacy if/else chain...],
//     table: [...ordered specs registered via lib/api-router.js...],
//     union: [...sorted distinct path specs across chain + table...] }
//
// "chain" is built by statically scanning the LOGICAL server.js's `_handleHttpRequest`
// and `handleApi` function bodies (brace-matched, in that order — HTTP
// dispatch enters _handleHttpRequest first, which calls handleApi) for
// three literal dispatch idioms, IN THE ORDER THEY APPEAR:
//   url.pathname === '...'          (exact)
//   url.pathname.startsWith('...')  (prefix)
//   url.pathname.match(/.../)       (regex)
// "table" is built by requiring every lib/api/*.js module (each exposing a
// `register()` that calls registerApiRoutes()) and then reading
// listRegisteredRoutes() off lib/api-router.js.
//
// Regenerating <ctm dir>/lint/route-golden.json is ONLY done by explicitly running this
// script (`node tools/generate-route-golden.js`) — nothing else writes it, and
// the parity test (tests/api-router-parity.test.js) only READS it.
//
// The CTM project's own directory is DERIVED from the tree, never written as a literal
// (tools/lib-repo-layout.js): this checkout keeps it at `packages/ctm/`, the OSS export
// moves it to `packages/ctm/` and renames this script's own directory to `tools/`, so a
// literal join resolves to a path that does not exist there.

const fs = require('node:fs');
const path = require('node:path');
const { projectDirs } = require('./lib-repo-layout.js');

// The root is THIS script's own tree, never lib-repo-layout's: parity's L2 goldens run the generator
// as a real-file copy inside a symlinked shadow tree (parity/l2/goldens.js), and a required module
// resolves through its symlink to the checked-in tree, so its REPO_ROOT would point the write at the
// real golden instead of the shadow.
const REPO_ROOT = path.resolve(__dirname, '..');

function ctmDir() {
  const dir = projectDirs(REPO_ROOT).ctm;
  if (!dir) throw new Error(`generate-route-golden: no CTM package directory under ${REPO_ROOT} (tools/lib-repo-layout.js)`);
  return dir;
}

const CTM_DIR = ctmDir();
const CTM_ROOT = path.join(REPO_ROOT, CTM_DIR);
const SERVER_JS_PATH = path.join(CTM_ROOT, 'server.js');
const GOLDEN_PATH = path.join(CTM_ROOT, 'lint', 'route-golden.json');
const API_DIR = path.join(CTM_ROOT, 'lib', 'api');
// Repo-root-relative and posix: the spelling tools/logical-source.js's manifest index is keyed on
// (each manifest's own `entry` field, which the export path-maps like every other path).
const SERVER_ENTRY_REL = path.posix.join(CTM_DIR, 'server.js');

// Once server.js is split, the text the chain scan parses is the LOGICAL source (tools/logical-source.js:
// the manifest-declared parts/init files, reassembled in the original statement order) rather than
// the file on disk, which by then is only the dispatcher. On an unsplit tree there is no manifest
// and this is exactly the file, byte for byte. Used by main() below and by
// tests-integration/api-router-parity.test.js, so the golden and the parity check read the same
// text.
//
// `{ root: REPO_ROOT }` is the same root CTM_DIR was resolved from (tools/lib-repo-layout.js), so the
// manifest lookup cannot disagree with the directory this script scans -- logical-source.js's own
// `.git`-walking default is a different mechanism and would re-resolve the tree on its own.
function readServerSource() {
  // eslint-disable-next-line global-require
  const { manifestFor, readLogicalSource } = require('./logical-source.js');
  const opts = { root: REPO_ROOT };
  return manifestFor(SERVER_ENTRY_REL, opts)
    ? readLogicalSource(SERVER_ENTRY_REL, opts)
    : fs.readFileSync(SERVER_JS_PATH, 'utf8');
}

// --- Chain scan (static parse of server.js) --------------------------------

function extractFunctionBody(source, startPattern) {
  const match = startPattern.exec(source);
  if (!match) throw new Error(`pattern not found in the logical server.js source: ${startPattern}`);
  const openBraceIndex = source.indexOf('{', match.index);
  if (openBraceIndex === -1) throw new Error(`no opening brace after match at ${match.index}`);
  let depth = 0;
  for (let i = openBraceIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(openBraceIndex, i + 1);
    }
  }
  throw new Error('unbalanced braces scanning function body');
}

// Chain-scan regexes deliberately mirror the exact idioms handleApi uses.
// They intentionally do NOT match lib/api-router.js's own `dispatchApi` call
// or dotted sub-router `.handle()` lines — only the three literal string/regex
// dispatch forms server.js's legacy chain still uses.
const EXACT_RE = /url\.pathname\s*===\s*'([^']*)'/g;
const PREFIX_RE = /url\.pathname\.startsWith\('([^']*)'\)/g;
const REGEX_RE = /url\.pathname\.match\((\/(?:\\.|[^/\\])+\/[a-z]*)\)/g;

function scanChain(body) {
  const found = []; // { index, kind, spec }
  for (const re of [EXACT_RE, PREFIX_RE, REGEX_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(body))) {
      const kind = re === EXACT_RE ? 'exact' : re === PREFIX_RE ? 'prefix' : 'regex';
      found.push({ index: m.index, kind, spec: m[1] });
    }
  }
  found.sort((a, b) => a.index - b.index);
  return found.map(({ kind, spec }) => ({ kind, spec }));
}

function buildChain(serverJsSource) {
  const httpBody = extractFunctionBody(serverJsSource, /^async function _handleHttpRequest\(/m);
  const apiBody = extractFunctionBody(serverJsSource, /^async function handleApi\(/m);
  // _handleHttpRequest dispatches first; whatever inside it eventually invokes
  // handleApi, so handleApi's own matches are logically "later" in the chain.
  return [...scanChain(httpBody), ...scanChain(apiBody)];
}

// --- Table scan (load lib/api-router.js + every lib/api/*.js module) -------

function buildTable() {
  const apiRouter = require(path.join(CTM_ROOT, 'lib', 'api-router.js'));
  const files = fs.existsSync(API_DIR)
    ? fs.readdirSync(API_DIR).filter((f) => f.endsWith('.js')).sort()
    : [];
  for (const file of files) {
    const mod = require(path.join(API_DIR, file));
    if (typeof mod.register === 'function') mod.register();
  }
  return apiRouter.listRegisteredRoutes().map((route) => ({
    group: route.group,
    method: route.method,
    kind: route.kind,
    spec: route.spec,
  }));
}

// --- The table's ORDER, as a rule a tree that cannot execute its modules can apply ---

// buildTable() returns entries in the order this generator's own loop produces them: lib/api/*.js in
// `readdirSync().sort()` order, each module's `register()` run as it is reached -- so a module that
// registers ANOTHER module's groups itself (`require('./other').register()`: models.js -> usage.js ->
// usage-reporting.js) inserts them at ITS position, not at the file that declares them. The order is
// therefore a function of the api FILE NAMES, and the OSS export renames some of them
// (`memda-bridge.js` -> `memda-bridge.js`), which moves them in the sort. The exported golden has to
// be re-ordered by this same rule in a tree where requiring the modules is not available (see
// the export's route-golden module), so the rule is stated once, here, and read from both.
//
// `apiDir` is the directory whose file names decide the order (the DESTINATION's lib/api in the
// export), and the group mentions/delegations are read in source order. Idempotent, and stable for
// anything the scan cannot place, so an unreadable tree reproduces the incoming order rather than
// inventing one.
function registrationOrder(apiDir = API_DIR) {
  let files = [];
  try {
    files = fs.readdirSync(apiDir).filter((file) => file.endsWith('.js')).sort();
  } catch {
    return []; // expected: a tree with no api directory has no registration order
  }
  const sources = new Map();
  for (const file of files) {
    try {
      sources.set(file, fs.readFileSync(path.join(apiDir, file), 'utf8'));
    } catch {
      /* expected: an unreadable module contributes no groups */
    }
  }
  const order = [];
  const seen = new Set();
  const walk = (file, depth) => {
    const text = sources.get(file);
    if (text === undefined || depth > 16) return; // depth bound: a delegation cycle cannot spin
    const steps = [];
    const mention = /registerApiRoutes\(\s*['"]([^'"]+)['"]/g;
    for (let m = mention.exec(text); m; m = mention.exec(text)) steps.push({ at: m.index, group: m[1] });
    const delegate = /require\(\s*['"]\.\/([\w.-]+)['"]\s*\)\s*\.register\(\)/g;
    for (let m = delegate.exec(text); m; m = delegate.exec(text)) steps.push({ at: m.index, file: m[1].endsWith('.js') ? m[1] : `${m[1]}.js` });
    steps.sort((a, b) => a.at - b.at);
    for (const step of steps) {
      if (step.file) { walk(step.file, depth + 1); continue; }
      if (seen.has(step.group)) continue;
      seen.add(step.group);
      order.push(step.group);
    }
  };
  for (const file of files) walk(file, 0);
  return order;
}

// `table` in the generator's own order, for a caller holding a table read from a WRITTEN tree. A
// group the scan cannot place keeps its incoming relative order, after every group it can place.
function orderTable(table, { apiDir = API_DIR } = {}) {
  const rank = new Map(registrationOrder(apiDir).map((group, index) => [group, index]));
  const unplaced = rank.size;
  return table
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => (rank.get(a.entry.group) ?? unplaced) - (rank.get(b.entry.group) ?? unplaced) || a.index - b.index)
    .map(({ entry }) => entry);
}

// --- Main --------------------------------------------------------------

function specOf(entry) { return entry.spec; }

function main() {
  const serverJsSource = readServerSource();
  const chain = buildChain(serverJsSource);
  const table = buildTable();
  const union = Array.from(new Set([...chain.map(specOf), ...table.map(specOf)])).sort();

  const golden = { chain, table, union };
  fs.mkdirSync(path.dirname(GOLDEN_PATH), { recursive: true });
  fs.writeFileSync(GOLDEN_PATH, JSON.stringify(golden, null, 2) + '\n');

  console.log(`chain: ${chain.length} entries`);
  console.log(`table: ${table.length} entries`);
  console.log(`union: ${union.length} distinct path specs`);
  console.log(`wrote ${path.relative(process.cwd(), GOLDEN_PATH)}`);
}

if (require.main === module) {
  main();
}

module.exports = {
  buildChain, buildTable, extractFunctionBody, scanChain, readServerSource,
  registrationOrder, orderTable,
  CTM_DIR, CTM_ROOT, GOLDEN_PATH, SERVER_ENTRY_REL, API_DIR, ctmDir,
};
