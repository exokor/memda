#!/usr/bin/env node
'use strict';

// layout-literal-lint: a TEST file that spells this repository's layout in a string literal fails.
//
// The public export (the export routing registry pathMap) moves each private project directory to
// its export spelling and makes the root an npm workspace of
// `packages/*`. A test that spells those paths literally goes red in the destination -- the shape
// this lint catches: a fixture laying out private project directories, a
// `path.join(root, 'bin', ...)` join, an expectation like `'packages/ctm/package-lock.json'`.
//
// WHAT COUNTS (literal content, comments masked; one rule per literal, first match wins):
//   1. `project-literal` -- the value IS a project directory, or starts with it + `/` or `\`;
//   2. `path-contains`   -- the value contains `packages/ctm/` or `packages/agent/` anywhere;
//   3. `join-segment`    -- one `path.join`/`path.resolve` argument IS the bin, shared or a project
//      directory, or starts with `<bin dir>/`.
// `require('../../bin/x')` / `require('../../shared/x')` are NOT hits: the export rewrites module
// specifiers (the export's path-literals module) and `..`-relative joins.
//
// SCOPE: test files only -- `tests/`, `tests-integration/`, `tests-e2e/`, `tests-slow/` under the
// repo root and its ctm and agent projects (`tests/rendering/` sits inside `tests/`), plus
// `*.test.js`/`*.spec.js` anywhere. tools/repo-root-join-lint.js already owns these literals
// repo-wide, but only on a base it can PROVE is the repo root; a fixture modeling the repository in
// a temp dir is invisible to it, so this lint is base-agnostic and narrows itself to the test tree.
// Where both fire, both are shrink-only ratchets; the burn-down may take either.
//
// WIRED FROM BOTH PROJECT CHAINS (packages/ctm/lint/lint-chain.json, packages/agent/lint/
// lint-chain.json), so an invocation resolves the repo root from THIS FILE's own location, never
// from cwd; each run checks the whole repository, so both may report the same failure.
// EXPORT-SAFE BY CONSTRUCTION: the script spells no layout name of its own (terms and scope come
// from tools/lib-repo-layout.js, packages/shared/repo-root.js and `__dirname`), so the exported tree resolves
// its OWN names; only the baseline's per-file counts are tree-specific, and it is already in the
// export's regenerate class (the export routing registry `regenerate`: `**/lint/*baseline*.json`), so
// the destination owns it and rewrites it with `--write` there.
//
// Usage: node tools/layout-literal-lint.js [--root <repo>] [--baseline <json>] [--write] [--report]
//                                       [--relocate-baseline <source=dest,...>] [-- <files...>]
// `--write` is the baseline's only update path (AGENTS.md: baselines ratchet down); `--report`
// prints every site plus per-rule/per-project totals and exits 0. Without files the walk is
// `git ls-files --cached --others --exclude-standard` (so a new, untracked test file is checked) and
// falls back to a filesystem walk outside a work tree.
//
// `--relocate-baseline <source>=<dest>,...` is the SPLITTER's mode:
// the scan runs over the whole root, the cohort's RECORDED ceiling follows the code into
// `<dest>/parts` and `<dest>/init` through packages/ctm/lib/baseline-relocation.js, and only
// the cohort's rows are rewritten. Every unrelated row, and every top-level or row field this lint does
// not interpret, is carried through -- re-serialized by this lint's own writer, so the result has this
// file's formatting rather than the input's bytes -- and nothing else is forgiven. A cohort that
// outgrew its recorded ceiling, a malformed or missing specification, a combination with
// `--write`/`--report`/an explicit file list, and a relocation whose cohort already violates the
// ceiling its own `relocations` rows record (a forged per-file count, or a live cohort above it -- the
// ceiling it would otherwise re-record from those rows) are all refused with exit 2 and no write.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { maskNonCode, stripComments } = require('./lib/lint-mask');
const { binDirName, resolveRepoRoot } = require('../packages/shared/repo-root.js');
const { projectDirs, projectOf } = require('./lib-repo-layout.js');
const {
  applyRelocation,
  parseRelocationSpecification,
  relocationViolations,
} = require('../packages/ctm/lib/baseline-relocation');

const OWN_ROOT = resolveRepoRoot(__dirname);
const BASELINE_REL = 'lint/layout-literal-baseline.json';
const SOURCE_RE = /\.(?:js|cjs|mjs|ts|mts|cts)$/;
const TEST_FILE_RE = /\.(?:test|spec)\.(?:js|cjs|mjs|ts|mts|cts)$/;
const TESTS_DIR_NAMES = Object.freeze(['tests', 'tests-integration', 'tests-e2e', 'tests-slow']);
const SKIP_DIRS = Object.freeze(new Set(['.git', 'node_modules']));

// The literal terms for a tree whose layout names are `dirs` ({ ctm, agent, installer, shared, bin }).
// The default set is the tree this script lives in (see the header): the project directories from the
// layout table, the bin directory name from packages/shared/repo-root.js. The export view (below) builds a
// second set from the destination's names.
function makeTerms({ ctm, agent, installer, shared, bin }) {
  return Object.freeze({
    prefix: [ctm, agent, installer].filter(Boolean),
    contains: [ctm, agent].filter(Boolean),
    segment: [bin, shared, ctm, agent].filter(Boolean),
    joinPrefix: [bin, shared].filter(Boolean),
  });
}
const OWN_DIRS = Object.freeze((() => {
  const dirs = projectDirs(OWN_ROOT);
  return { ctm: dirs.ctm, agent: dirs['memda'], installer: dirs['create-memda'], shared: dirs['shared-storage'], bin: binDirName(__dirname) };
})());
const TERMS = makeTerms(OWN_DIRS);

// The test-tree prefixes, relative to the scanned root: the root itself plus the ctm and agent
// projects (their directory names come from the layout table, so both trees work).
const SCOPE_PREFIXES = Object.freeze((() => {
  const dirs = projectDirs(OWN_ROOT);
  return ['', dirs.ctm, dirs['memda']]
    .flatMap((dir) => TESTS_DIR_NAMES.map((name) => (dir === '' ? `${name}/` : `${dir}/${name}/`)));
})());

function inTestScope(rel) {
  return TEST_FILE_RE.test(rel) || SCOPE_PREFIXES.some((prefix) => rel.startsWith(prefix));
}

function parseArgs(argv) {
  const opts = { root: OWN_ROOT, baseline: null, write: false, report: false, relocate: null, files: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') opts.root = argv[++i];
    else if (arg === '--baseline') opts.baseline = argv[++i];
    else if (arg === '--write') opts.write = true;
    else if (arg === '--report') opts.report = true;
    else if (arg === '--relocate-baseline') opts.relocate = argv[++i];
    else if (arg === '--') { opts.files = argv.slice(i + 1); break; }
    else throw new Error(`layout-literal-lint: unknown argument ${arg}`);
  }
  if (typeof opts.root !== 'string' || opts.root === '') throw new Error('layout-literal-lint: --root needs a directory');
  if (opts.relocate !== null) {
    if (typeof opts.relocate !== 'string' || opts.relocate === '') {
      throw new Error('layout-literal-lint: --relocate-baseline needs <source=destination,...>');
    }
    // Malformed specifications fail here, before any scan and before any write.
    parseRelocationSpecification(opts.relocate);
    for (const [flag, set] of [['--write', opts.write], ['--report', opts.report], ['an explicit file list', Array.isArray(opts.files)]]) {
      if (set) throw new Error(`layout-literal-lint: --relocate-baseline cannot be combined with ${flag}`);
    }
  }
  opts.root = path.resolve(opts.root);
  opts.baseline = opts.baseline === null ? path.join(opts.root, BASELINE_REL) : path.resolve(opts.baseline);
  return opts;
}

function walkFiles(root) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // expected: an unreadable directory names no test file
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) walk(abs); }
      else if (entry.isFile()) out.push(path.relative(root, abs).split(path.sep).join('/'));
    }
  };
  walk(root);
  return out;
}

function listFiles(root) {
  let listed = null;
  try {
    listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    listed = null; // expected: --root is not a git work tree (a fixture), so walk instead
  }
  const files = listed === null ? walkFiles(root) : listed.split('\0').filter(Boolean);
  return files.filter((rel) => SOURCE_RE.test(rel) && inTestScope(rel)).sort();
}

// The offset just past the quoted string that opens at `start`, or the newline that ends an
// unterminated one. Escapes are honoured so a `\'` inside the value does not close it early.
function endOfQuoted(src, start, quote) {
  let i = start + 1;
  while (i < src.length) {
    const char = src[i];
    if (char === '\\') { i += 2; continue; }
    if (char === quote) return i + 1;
    if (char === '\n' || char === '\r') return i;
    i += 1;
  }
  return src.length;
}

// The offset just past the template literal that opens at `start`, skipping over `${ ... }`
// expressions (with their own strings, templates and comments).
function endOfTemplate(src, start) {
  let i = start + 1;
  let depth = 0;
  while (i < src.length) {
    const char = src[i];
    if (depth === 0) {
      if (char === '\\') { i += 2; continue; }
      if (char === '`') return i + 1;
      if (char === '$' && src[i + 1] === '{') { depth = 1; i += 2; continue; }
      i += 1;
    } else if (char === '`') { i = endOfTemplate(src, i); }
    else if (char === "'" || char === '"') { i = endOfQuoted(src, i, char); }
    else if (char === '/' && src[i + 1] === '/') { const nl = src.indexOf('\n', i); i = nl < 0 ? src.length : nl + 1; }
    else if (char === '/' && src[i + 1] === '*') { const end = src.indexOf('*/', i + 2); i = end < 0 ? src.length : end + 2; }
    else { if (char === '{') depth += 1; else if (char === '}') depth -= 1; i += 1; }
  }
  return src.length;
}

// Every string literal in `src`, located from the masks rather than re-scanned by hand: in
// maskNonCode output a hidden position is inside a comment, a regex or a literal, and stripComments()
// separates the comment case; a hidden position that is neither is a regex or a template's raw part,
// skipped whole, so only genuine openers become spans.
//
// Both masks run over `dense`, a copy whose non-newline whitespace is a `\u0001` sentinel: hide()
// never blanks whitespace, so in the original text a space inside a comment or a literal would look
// like the end of its run. Whitespace changes nothing in the masker's state machine (newlines, which
// do, are preserved), so `dense` masks exactly like `src` and every offset still lines up.
function literalSpans(src) {
  const dense = src.replace(/[^\S\r\n]/g, '\u0001');
  const hidden = maskNonCode(dense);
  const code = stripComments(dense);
  const spans = [];
  let i = 0;
  while (i < src.length) {
    if (hidden[i] !== ' ') { i += 1; continue; }
    if (code[i] === ' ') { while (i < src.length && code[i] === ' ') i += 1; continue; }
    const quote = src[i];
    if (quote === "'" || quote === '"' || quote === '`') {
      const end = quote === '`' ? endOfTemplate(src, i) : endOfQuoted(src, i, quote);
      spans.push({ start: i, end, quote, closed: src[end - 1] === quote && end - 1 > i });
      i = end;
      continue;
    }
    while (i < src.length && hidden[i] === ' ') i += 1;
  }
  return spans;
}

// The literal's text, or null when it is not a plain value (an interpolated or escaped template: a
// `${}` hole is code, not layout). Quoted escapes are kept raw, so a prefix comparison against a
// term still sees the term.
function literalValue(src, span) {
  if (!span.closed) return null;
  const raw = src.slice(span.start + 1, span.end - 1);
  return span.quote === '`' && (raw.includes('${') || raw.includes('\\')) ? null : raw;
}

// The top-level argument spans of every `path.join(...)` / `path.resolve(...)` call, trimmed of the
// whitespace `masked` no longer distinguishes.
const CALL_RE = /(?<![\w$])path\.(?:posix\.)?(?:join|resolve)\s*\(/g;
function callArgs(masked, src) {
  const args = [];
  const trim = (span) => {
    const text = src.slice(span.s, span.e);
    return { s: span.s + (text.length - text.trimStart().length), e: span.e - (text.length - text.trimEnd().length) };
  };
  CALL_RE.lastIndex = 0;
  let match;
  while ((match = CALL_RE.exec(masked))) {
    let depth = 0;
    let start = match.index + match[0].length;
    for (let i = start - 1; i < masked.length; i += 1) {
      const char = masked[i];
      if (char === '(' || char === '[' || char === '{') depth += 1;
      else if (char === ')' || char === ']' || char === '}') {
        depth -= 1;
        if (depth === 0) { args.push(trim({ s: start, e: i })); break; }
      } else if (char === ',' && depth === 1) {
        args.push(trim({ s: start, e: i }));
        start = i + 1;
      }
    }
  }
  return args;
}

function startsWithTerm(value, term) {
  return value === term || value.startsWith(`${term}/`) || value.startsWith(`${term}\\`);
}

// The rule a literal breaks, or null. Order is the header's: a project-directory prefix first, then
// a project directory anywhere in the path, then a join segment -- so one literal is counted once.
function classifyLiteral(value, isJoinArg, terms = TERMS) {
  if (terms.prefix.some((term) => startsWithTerm(value, term))) return 'project-literal';
  if (terms.contains.some((term) => value.includes(`${term}/`) || value.includes(`${term}\\`))) return 'path-contains';
  if (isJoinArg && (terms.segment.includes(value) || terms.joinPrefix.some((term) => startsWithTerm(value, term)))) {
    return 'join-segment';
  }
  return null;
}

function lineOf(src, offset) {
  let line = 1;
  for (let i = 0; i < offset; i += 1) if (src.charCodeAt(i) === 10) line += 1;
  return line;
}

function scanFile(rel, src, terms = TERMS) {
  const args = callArgs(maskNonCode(src), src);
  const hits = [];
  for (const span of literalSpans(src)) {
    const value = literalValue(src, span);
    if (value === null || value === '') continue;
    const isJoinArg = args.some((arg) => span.start >= arg.s && span.end <= arg.e);
    const rule = classifyLiteral(value, isJoinArg, terms);
    if (rule) hits.push({ file: rel, line: lineOf(src, span.start), rule, literal: value });
  }
  return hits;
}

function collect(files, root) {
  const hits = [];
  let scanned = 0;
  for (const rel of files) {
    let src;
    try {
      src = fs.readFileSync(path.join(root, rel), 'utf8');
    } catch {
      continue; // expected: a listed file deleted between the walk and the read
    }
    if (!src.includes("'") && !src.includes('"') && !src.includes('`')) continue;
    scanned += 1;
    hits.push(...scanFile(rel, src));
  }
  return { hits, scanned };
}

const keyOf = (hit) => `${hit.file}\0${hit.rule}`;
const asLine = (counts) => [...counts.entries()].sort().map(([name, n]) => `${name}=${n}`).join(' ');

function countBy(values, key) {
  const counts = new Map();
  for (const value of values) counts.set(key(value), (counts.get(key(value)) || 0) + 1);
  return counts;
}

function report(hits, files, root) {
  const sorted = [...hits].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  for (const hit of sorted) console.log(`${hit.file}:${hit.line} ${hit.rule} ${JSON.stringify(hit.literal)}`);
  const perFile = new Set(hits.map((hit) => hit.file)).size;
  console.log(`layout-literal-lint: --report ${hits.length} literal site(s) in ${perFile} of ${files.length} test file(s) under ${root}`);
  if (!hits.length) return 0;
  console.log(`layout-literal-lint: --report by rule: ${asLine(countBy(hits, (hit) => hit.rule))}`);
  console.log(`layout-literal-lint: --report by project: ${asLine(countBy(hits, (hit) => projectOf(hit.file, root)))}`);
  return 0;
}

// The baseline document as written, or null when there is no readable one. The `counts` rows are the
// lint's own schema (one `{file, rule, count}` row per line); `relocations` is the splitter's recorded
// cohort ceiling (packages/ctm/lib/baseline-relocation.js), which the ratchet enforces
// independently of the per-row ceilings.
function loadBaselineDocument(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null; // expected: no baseline yet (or an unreadable one) -- every hit then fails
  }
}

function loadBaselineCounts(document) {
  const counts = new Map();
  for (const row of (document && document.counts) || []) counts.set(`${row.file}\0${row.rule}`, row.count || 0);
  return counts;
}

// The shared module's normal form is a counts TABLE (`{file: {rule: n}}`); this lint's baseline is a
// row LIST. The converters below are the whole adaptation, and they read the LIVE scan (never a
// re-counted or invented number) so a relocation moves exactly what the split moved. A file name is
// DATA, not a property, so both tables are built with a null prototype: a path spelled `__proto__` or
// `constructor` is an ordinary key here instead of a write to an inherited one.
function tableOfRows(rows) {
  const table = Object.create(null);
  for (const row of rows || []) {
    if (!row || typeof row.file !== 'string' || typeof row.rule !== 'string') continue;
    if (!table[row.file]) table[row.file] = Object.create(null);
    table[row.file][row.rule] = row.count || 0;
  }
  return table;
}

function tableOfHits(hits) {
  const table = Object.create(null);
  for (const [key, count] of countBy(hits, keyOf)) {
    const [file, rule] = key.split('\0');
    if (!table[file]) table[file] = Object.create(null);
    table[file][rule] = count;
  }
  return table;
}

// A baseline ROW may carry fields beyond `{file, rule, count}` (a reviewer's note, a reason). The shared
// helper's normal form is counts-only, so those fields are held aside by `file\0rule` and put back on
// the rows that survive a rewrite: a relocation refreshes counts, it never drops an annotation.
function rowExtras(rows) {
  const extras = new Map();
  for (const row of rows || []) {
    if (!row || typeof row.file !== 'string' || typeof row.rule !== 'string') continue;
    extras.set(`${row.file}\0${row.rule}`, row);
  }
  return extras;
}

function rowsOfTable(table, extras = null) {
  const rows = [];
  for (const file of Object.keys(table || {}).sort((a, b) => a.localeCompare(b))) {
    for (const rule of Object.keys(table[file] || {}).sort((a, b) => a.localeCompare(b))) {
      const count = Number(table[file][rule]) || 0;
      const original = extras && extras.get(`${file}\0${rule}`);
      // `{...original, count}` keeps the row's own key order and every extra field; it is byte-identical
      // to the canonical `{file, rule, count}` for a row that has none.
      rows.push(original ? { ...original, count } : { file, rule, count });
    }
  }
  return rows;
}

function rowsOfHits(hits, extras = null) {
  return rowsOfTable(tableOfHits(hits), extras);
}

// The one-line-per-row shape keeps a ~1400-row ledger diffable; the fix guidance per rule lives in
// the `rules` map rather than being repeated on every row.
const RULE_FIX = Object.freeze({
  'project-literal': 'a literal IS a project directory: take it from projectDirs() (tools/lib-repo-layout.js) or NAME_TO_PROJECT for a no-workspace fixture tree',
  'path-contains': 'a literal contains a project directory: take the directory from projectDirs() (tools/lib-repo-layout.js)',
  'join-segment': 'a path.join/resolve argument is a layout segment: use binScript()/resolveBinDir()/binDirName() (packages/shared/repo-root.js) or projectDirs()',
});

const NOTE = 'tools/layout-literal-lint.js grandfathered test-file layout literals, per (file, rule). Shrink only: a test file that gains a literal spelling of the tools layout fails. Regenerate with --write (AGENTS.md: this is the baseline\'s only update path).';

// A fresh document for `hits`, carrying `relocations` through when one is recorded: the recorded
// cohort ceiling is what a later --write must NOT drop, because dropping it is exactly the growth it
// exists to catch.
function baselineDocument(hits, relocations = []) {
  const document = { version: 1, note: NOTE, rules: { ...RULE_FIX }, counts: rowsOfHits(hits) };
  if (relocations.length) document.relocations = relocations;
  return document;
}

// The lint's own writer: `version`, `note`, `rules` and `counts` (one row per line, so a ~1400-row
// ledger stays diffable), then every OTHER top-level field the document carries -- the recorded
// `relocations` and any metadata this lint does not interpret -- in insertion order, so a rewrite can
// never silently drop one. Values are re-serialized by this writer, never copied byte for byte.
const WRITTEN_KEYS = Object.freeze(['version', 'note', 'rules', 'counts']);

function serializeBaseline(document) {
  const rules = document.rules || RULE_FIX;
  const ruleLines = Object.keys(rules).map((rule) => `    ${JSON.stringify(rule)}: ${JSON.stringify(rules[rule])}`).join(',\n');
  const rows = (document.counts || []).map((row) => `    ${JSON.stringify(row)}`).join(',\n');
  const rest = Object.keys(document)
    .filter((key) => !WRITTEN_KEYS.includes(key) && document[key] !== undefined)
    .map((key) => `,\n  ${JSON.stringify(key)}: ${JSON.stringify(document[key], null, 2).split('\n').join('\n  ')}`)
    .join('');
  return `{\n  "version": ${Number(document.version) || 1},\n  "note": ${JSON.stringify(document.note === undefined ? NOTE : document.note)},\n  "rules": {\n${ruleLines}\n  },\n  "counts": [\n${rows}\n  ]${rest}\n}\n`;
}

function writeBaselineDocument(file, document) {
  const text = serializeBaseline(document);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return document.counts || [];
}

// `--relocate-baseline <source>=<dest>,...` moves the cohort's ceiling onto the files
// the code moved into, through the SAME shared arithmetic every other count lint uses
// (packages/ctm/lib/baseline-relocation.js) -- this lint only adapts its own row-list schema to
// the shared counts table and back. Pure: it returns the next document and never writes, so a cohort
// that outgrew its recorded ceiling throws (exit 2, nothing written) instead of being forgiven.
//
// A second guard closes the laundering hole: the ceiling this move records is derived from the STORED
// rows, so a per-file count already forged above the ceiling the relocation's own `relocations` rows
// record -- or a LIVE cohort already above it -- would otherwise be re-recorded as a legitimate ceiling.
// Both tables are checked against the recorded ceilings with the shared relocationViolations, before
// anything is rewritten.
function relocateBaselineDocument(baseline, hits, specification) {
  const rows = (baseline && baseline.counts) || [];
  const recorded = (baseline && baseline.relocations) || [];
  const laundering = [...new Set([
    ...relocationViolations(tableOfRows(rows), recorded),
    ...relocationViolations(tableOfHits(hits), recorded),
  ])];
  if (laundering.length) throw new Error(laundering.join('\n'));

  const extras = rowExtras(rows);
  const result = applyRelocation(baseline, specification, {
    files: (document) => tableOfRows(document.counts),
    setFiles: (document, table) => ({ ...document, counts: rowsOfTable(table, extras) }),
    scanTable: tableOfHits(hits),
  });
  if (result.failures.length) throw new Error(result.failures.join('\n'));
  return result.baseline;
}

// The recorded cohort ceilings, checked on their own: a tampered per-file row (a count raised above
// what the cohort ever held) must not buy the cohort room to grow.
function assertRelocationsWithinCeilings(hits, relocations) {
  const failures = relocationViolations(tableOfHits(hits), relocations);
  if (failures.length) throw new Error(failures.join('\n'));
}

function ratchet(hits, baseline, files, relocations = []) {
  const groups = new Map();
  for (const hit of hits) {
    if (!groups.has(keyOf(hit))) groups.set(keyOf(hit), []);
    groups.get(keyOf(hit)).push(hit);
  }
  const failures = [];
  let baselined = 0;
  let shrinkable = 0;
  for (const [key, sites] of groups) {
    const allowed = baseline.get(key) || 0;
    if (sites.length > allowed) failures.push(...sites.slice(allowed));
    baselined += Math.min(sites.length, allowed);
    if (sites.length < allowed) shrinkable += allowed - sites.length;
  }
  const scanned = new Set(files);
  for (const [key, allowed] of baseline) {
    if (!groups.has(key) && scanned.has(key.split('\0')[0])) shrinkable += allowed;
  }
  return {
    failures: failures.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
    relocationFailures: relocationViolations(tableOfHits(hits), relocations),
    baselined,
    shrinkable,
  };
}

// The export view: the changed test files of this work tree, scanned as the oss export spells them
// AND as this tree does, against their merge-base with main (the export's layout-literal view
// states the rule). The module is tools-only, so it is an optional require: in the destination tree it
// is absent and this check has nothing to add there. Returns 1 when it found a new site, else 0.
function exportViewCheck(root, load = null) {
  let view = null;
  try {
    view = load ? load() : require('./export/lib/layout-literal-export-view'); // export: optional (tools/export is not exported; the destination has no export view)
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return 0;
  }
  const readText = (rel) => {
    try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return null; } // expected: a deleted file has no bytes to scan
  };
  const result = view.exportViewDelta({ root, inTestScope, scanFile, makeTerms, toolsDirs: OWN_DIRS, readText });
  if (result.skip) {
    console.log(`layout-literal-lint: export view SKIPPED -- ${result.skip}`);
    return 0;
  }
  // `source` is the ref the search picked, or `LAYOUT_LITERAL_BASE=<rev>` when the operator chose it: an
  // override is named on both the ok and the failure line, never shown as a bare ref.
  const where = `${result.checked} changed test file(s) since merge-base ${result.base.slice(0, 10)} (${result.source || result.ref})`;
  if (result.narrowed) {
    console.log(`layout-literal-lint: export view NARROWED -- ${result.source} is HEAD; only uncommitted changes checked`);
  }
  if (!result.failures.length) {
    console.log(`ok: layout-literal-lint export view: ${where}, no new layout literal`);
    return 0;
  }
  for (const hit of result.failures) {
    const as = hit.view === 'export' && hit.as !== hit.file ? ` (exported as ${hit.as})` : '';
    console.error(`${hit.file}:${hit.line} ${hit.view}-view ${hit.rule} ${JSON.stringify(hit.literal)}${as}`);
  }
  console.error(`layout-literal-lint export view: ${result.failures.length} new literal layout spelling(s) in ${where}`);
  console.error('the oss export re-spells this tree\'s layout (packages/ctm/ -> packages/ctm/, tools/ -> tools/, ...): a literal that names either spelling goes red in the destination; derive it from projectDirs()/binDirName(), or rename a fixture that only collides with a destination name');
  return 1;
}

// The resolve-literal export view (the export's resolve-literal view): a CHANGE that
// hands a RELATIVE string literal to `<expr>.resolve(...)` in a test file the oss export carries. The
// export rewrites a literal `require()`/`require.resolve()` specifier but no other `.resolve(` callee
// (`S.__require.resolve('../packages/shared/release-contract')`, resolved only through a
// `memda/shared` symlink), so a literal that resolves here through a symlink -- or a file the export
// drops -- is MODULE_NOT_FOUND in the destination hours later. Same optional-require shape as the
// export view above: the export tooling stays in tools, so the destination has no such view. Returns 1 when
// it found a new unresolvable site, else 0.
function resolveLiteralViewCheck(root, load = null) {
  let view = null;
  try {
    view = load ? load() : require('./export/lib/resolve-literal-export-view'); // export: optional (tools/export is not exported; the destination has no export view)
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return 0;
  }
  const readText = (rel) => {
    try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return null; } // expected: a deleted file has no bytes to scan
  };
  const result = view.resolveLiteralExportViewDelta({ root, inTestScope, readText });
  if (result.skipped) {
    console.log(`layout-literal-lint: resolve-literal export view SKIPPED -- ${result.skipped}`);
    return 0;
  }
  // `source` is the ref the search picked, or `LAYOUT_LITERAL_BASE=<rev>` when the operator chose it.
  const where = `${result.checked} changed test file(s), ${result.sites} site(s) since merge-base ${result.base.slice(0, 10)} (${result.source || result.ref})`;
  if (!result.failures.length) {
    console.log(`ok: resolve-literal export view: ${where}, none unresolvable in the export`);
    return 0;
  }
  for (const hit of result.failures) {
    console.error(`${hit.file}:${hit.line} ${hit.callee}('${hit.literal}') does not resolve in the export (exported as ${hit.as}; tried ${hit.resolvedTo})`);
  }
  console.error(`resolve-literal export view: ${result.failures.length} relative .resolve() literal(s) unresolvable in the export, in ${where}`);
  console.error('spell the target through a literal require(), or read the loaded module\'s path from require.cache');
  return 1;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const files = (opts.files || listFiles(opts.root)).filter((rel) => inTestScope(rel));
  const { hits, scanned } = collect(files, opts.root);
  if (opts.report) return report(hits, files, opts.root);
  const document = loadBaselineDocument(opts.baseline);
  if (opts.relocate) {
    const next = relocateBaselineDocument(document || baselineDocument([]), hits, opts.relocate);
    const counts = writeBaselineDocument(opts.baseline, next);
    console.log(`layout-literal-lint: relocated ${opts.relocate} -- ${counts.length} file/rule row(s), ${(next.relocations || []).length} recorded relocation(s) in ${opts.baseline}`);
    return 0;
  }
  if (opts.write) {
    const relocations = (document && document.relocations) || [];
    // A scoped scan cannot see the whole cohort, so it cannot re-derive a recorded ceiling: refused
    // rather than silently leaving the cohort's other rows stale.
    if (relocations.length && opts.files) {
      throw new Error('layout-literal-lint: --write refuses an explicit file list while the baseline records relocations');
    }
    // Growth is refused BEFORE anything is written.
    assertRelocationsWithinCeilings(hits, relocations);
    // Recorded cohorts keep their metadata; ordinary v1 regeneration retains its canonical-header
    // behavior when no relocation has ever been recorded.
    const next = relocations.length
      ? { ...document, counts: rowsOfHits(hits, rowExtras(document.counts)) }
      : baselineDocument(hits);
    const counts = writeBaselineDocument(opts.baseline, next);
    console.log(`layout-literal-lint: wrote ${counts.length} file/rule row(s), ${hits.length} literal site(s) to ${opts.baseline}`);
    return 0;
  }
  const { failures, relocationFailures, baselined, shrinkable } = ratchet(
    hits, loadBaselineCounts(document), files, (document && document.relocations) || [],
  );
  const summary = `layout-literal-lint: ${files.length} test file(s) under ${opts.root}, ${scanned} read, ${hits.length} literal site(s), ${baselined} baselined`;
  // Both views run (`|`, never `||`: one run reports every failure it found, not only the first
  // view's), and either one exiting 1 is the run's exit code.
  const delta = exportViewCheck(opts.root) | resolveLiteralViewCheck(opts.root);
  if (failures.length === 0 && relocationFailures.length === 0) {
    console.log(`ok: ${summary}${shrinkable ? ` -- baseline can shrink by ${shrinkable} site(s); regenerate with --write` : ''}`);
    return delta;
  }
  for (const hit of failures) console.error(`${hit.file}:${hit.line} ${hit.rule} ${JSON.stringify(hit.literal)}`);
  for (const message of relocationFailures) console.error(`layout-literal-lint: ${message}`);
  console.error(`layout-literal-lint: ${failures.length} new literal layout spelling(s) in test file(s); ${summary}`);
  console.error('use projectDirs()/NAME_TO_PROJECT (tools/lib-repo-layout.js), binScript()/resolveBinDir()/binDirName() (packages/shared/repo-root.js), readLogicalSource() (packages/ctm/tests/helpers/source-slice.js) or packages/shared/lockfiles.js');
  return 1;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error && error.message ? error.message : error);
    process.exitCode = 2;
  }
}

module.exports = {
  makeTerms,
  OWN_DIRS,
  exportViewCheck,
  resolveLiteralViewCheck,
  scanFile,
  classifyLiteral,
  literalSpans,
  inTestScope,
  relocateBaselineDocument,
  baselineDocument,
  serializeBaseline,
  tableOfHits,
  rowsOfTable,
};
