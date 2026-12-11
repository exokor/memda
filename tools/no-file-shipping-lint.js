#!/usr/bin/env node
'use strict';

// The "no file shipping" ratchet lint.
//
// Background: a transcript file must never move between machines on its own.
//
// WHY. No code may ship a transcript FILE, a transcript CHUNK or a transcript MANIFEST between
// machines. The producer (`enqueueTranscriptFilesForSession`), the planners (`planTranscriptFileOps`,
// `planTranscriptManifest`, `planTranscriptChunks`) and the chunk transport (`pushTranscriptChunks`,
// `transcriptWantsFor`) were all deleted; the sync-apply consumer keeps its `case 'transcript_file'` /
// `case 'transcript_manifest'` labels only to ACKNOWLEDGE and DROP a not-yet-upgraded peer's entry
// (`{ materialized: false, retired: 'transcript_copy_removed' }`). This lint stops a NEW enqueue /
// producer site from reappearing.
//
// THE TWO SITES IT COUNTS (acorn AST, no scope analysis — the same shape as tools/real-cli-spawn-lint.js):
//   A PRODUCER OBJECT: any object-literal property whose value is the string `transcript_file`,
//        `transcript_manifest`, `transcriptChunk` or `transcriptWants` — the shape an enqueue payload
//        or a plan entry is built from (`{ entityType: 'transcript_file', ... }`, `{ op: 'transcriptChunk' }`).
//        The value may also be an Identifier the same file binds to such a literal (a `const`).
//   A PRODUCER CALL: a call whose callee NAME starts with `enqueue` / `plan` / `push` / `ship` /
//        `seed` and continues with one of the transcript-entity tokens (`TranscriptFile`,
//        `TranscriptManifest`, `TranscriptChunk`, `TranscriptWants`) — e.g.
//        `enqueueTranscriptFilesForSession(...)`, `planTranscriptManifest(...)`, `pushTranscriptChunks(...)`.
//
// WHAT IT DELIBERATELY ALLOWS (the narrow, documented retired-consumer rule):
//   * `case 'transcript_file':` / `case 'transcript_manifest':` in packages/ctm/db/parts/27-set-session.js
//     — a `case` label is neither an object property nor a producer call, so a retired
//     consumer that returns the retirement answer is structurally invisible to this rule.
//   * the receiver's op allow-lists (`CLOSED_OPS`/`BULK_OPS` in lib/population-history-transport.js and
//     lib/api/population-history.js) — an ARRAY of op names is a vocabulary, not an enqueue; the ops must
//     stay in the CLOSED set so an old peer's frame is acked rather than 400'd.
//   * the retired `transcript_file`/`transcript_manifest` READ constants and comparisons in
//     lib/core-db-shrink.js, lib/storage/population-history-compaction.js and
//     lib/storage/population-history-rearm.js — they only COMPARE against the type, never build a payload.
//   * local transcript STORE code (lib/transcript-store/**, the `transcript_files` table) — a DIFFERENT
//     literal; same-machine ingest is out of scope.
//
// Usage:
//   node tools/no-file-shipping-lint.js [--report]
//   node tools/no-file-shipping-lint.js --update-baseline [--allow-grow]
//   node tools/no-file-shipping-lint.js --root <path> ...   (fixture testing only)

const fs = require('node:fs');
const path = require('node:path');
const graphLib = require('./test-impact-graph');
const { readLintSource } = require('./lib/a4-virtual');

const REPO_ROOT = path.resolve(__dirname, '..');
// The baseline lives with CTM's other lint baselines, beside the lint chain that runs this tool.
const BASELINE_PATH = path.join(REPO_ROOT, 'packages', 'ctm', 'lint', 'no-file-shipping-baseline.json');

// The scanned roots (repo-relative): CTM's non-test SERVER source. A test file ships nothing.
const SCAN_ROOTS = Object.freeze(['packages/ctm/lib', 'packages/ctm/db', 'packages/ctm/server']);

const JS_EXTENSIONS = Object.freeze(['.js']);
const SKIP_DIR_NAMES = Object.freeze(new Set(['node_modules', 'fixtures', '.results', 'tests', 'tests-integration']));

// The four entity/op literals that may never be an enqueue payload's type.
const SHIPPED_TYPES = Object.freeze(new Set([
  'transcript_file', 'transcript_manifest', 'transcriptChunk', 'transcriptWants',
]));

// A producer call is a verb glued DIRECTLY to one of the transcript-entity tokens — the exact
// shape the deleted producers had (`enqueueTranscriptFilesForSession`, `planTranscriptFileOps`,
// `planTranscriptManifest`, `planTranscriptChunks`, `pushTranscriptChunks`, `seedTranscriptFilesForSession`).
// A same-machine store helper whose verb and token are separated (`seedBakTranscriptFileCursor`) is
// NOT a shipping call and is deliberately not matched (local ingest is untouched).
const PRODUCER_CALLEE_RE = /^(enqueue|plan|push|ship|seed)(TranscriptFile|TranscriptManifest|TranscriptChunk|TranscriptWants)/;

// acorn is the CTM package's dependency, so it must be resolved the way CTM would resolve it (the
// same idiom tools/real-cli-spawn-lint.js uses) — a require rooted at CTM's package.json, never a
// nested dynamic require that tools/test-impact-graph.js's text scan would need declared.
const acornFromCtm = require('node:module').createRequire(path.join(__dirname, '..', 'packages', 'ctm', 'package.json'));
let acornModule = null;

function loadAcorn() {
  if (acornModule === null) acornModule = acornFromCtm('acorn');
  return acornModule;
}

// Same module/script parse fallback as tools/real-cli-spawn-lint.js: a file that parses as neither
// carries no site locations (a scan failure, never a silent pass with sites hidden).
function parse(source) {
  const acorn = loadAcorn();
  try {
    return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true, locations: true });
  } catch {
    /* expected: a CJS file is not a module; the script parse below is the real attempt */
    try {
      return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, returnOutsideFunction: true, locations: true });
    } catch {
      /* expected: unparsable source -- it carries no site locations (see the comment above) */
      return null;
    }
  }
}

function walk(node, visit) {
  if (!node || typeof node.type !== 'string') return;
  visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach((child) => walk(child, visit));
    else if (value && typeof value.type === 'string') walk(value, visit);
  }
}

function stringLiteralValue(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) {
    const quasi = node.quasis[0];
    return typeof quasi?.value?.cooked === 'string' ? quasi.value.cooked : quasi?.value?.raw ?? null;
  }
  return null;
}

function memberPropertyName(node) {
  if (node.computed) return node.property?.type === 'Literal' && typeof node.property.value === 'string' ? node.property.value : null;
  return node.property?.type === 'Identifier' ? node.property.name : null;
}

function calleeName(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression') return memberPropertyName(node);
  return null;
}

// Every `const`/`let`/`var NAME = <shipped-type literal>` declarator in the file, any scope, as
// name -> literal value. One name bound to several literals is kept per value.
function collectShippedBindings(ast) {
  const bindings = new Map();
  walk(ast, (node) => {
    if (node.type !== 'VariableDeclarator' || node.id?.type !== 'Identifier' || !node.init) return;
    const value = stringLiteralValue(node.init);
    if (value === null || !SHIPPED_TYPES.has(value)) return;
    const set = bindings.get(node.id.name) || new Set();
    set.add(value);
    bindings.set(node.id.name, set);
  });
  return bindings;
}

// The shipped type a property VALUE names: the literal itself, or an in-file Identifier binding of one.
function shippedTypeOfValue(node, bindings) {
  const direct = stringLiteralValue(node);
  if (direct !== null) return SHIPPED_TYPES.has(direct) ? direct : null;
  if (node?.type === 'Identifier') {
    const bound = bindings.get(node.name);
    if (bound && bound.size > 0) return [...bound][0];
  }
  return null;
}

function isProducerCallee(name) {
  return typeof name === 'string' && PRODUCER_CALLEE_RE.test(name);
}

/**
 * Pure scanner: every no-file-shipping site in `source`, as [{ line, rule, detail }] in source order.
 * `rule` is 'N-1' (a producer object) or 'N-2' (a producer call).
 */
function noFileShippingSites(source) {
  const ast = parse(source);
  if (!ast) return [];
  const bindings = collectShippedBindings(ast);
  const sites = [];
  walk(ast, (node) => {
    if (node.type === 'ObjectExpression') {
      for (const property of node.properties || []) {
        if (property.type !== 'Property') continue;
        const value = shippedTypeOfValue(property.value, bindings);
        if (!value) continue;
        const key = property.computed ? memberPropertyName(property) : (property.key?.name || stringLiteralValue(property.key));
        sites.push({ line: property.loc.start.line, rule: 'N-1', detail: `${String(key || '?')}: ${value}` });
      }
      return;
    }
    if (node.type === 'CallExpression') {
      const name = calleeName(node.callee);
      if (isProducerCallee(name)) {
        sites.push({ line: node.loc.start.line, rule: 'N-2', detail: `${name}(...)` });
      }
    }
  });
  sites.sort((a, b) => a.line - b.line);
  return sites;
}

function hasSkippedSegment(relPath) {
  return relPath.split('/').some((segment) => SKIP_DIR_NAMES.has(segment));
}

function readBaseline(file) {
  if (!fs.existsSync(file)) return { version: 1, files: {} };
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (parsed?.version !== 1 || typeof parsed.files !== 'object' || parsed.files === null || Array.isArray(parsed.files)) {
    throw new Error(`invalid no-file-shipping baseline: ${file}`);
  }
  return parsed;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

// Reuses tools/test-impact-graph.js's own discovery (git ls-files in a real worktree, a physical walk
// for a fixture root), so the file set cannot drift from the planner's.
function listScannedFiles(rootDir) {
  return graphLib.listRootFiles(rootDir, SCAN_ROOTS)
    .filter((file) => JS_EXTENSIONS.includes(path.extname(file.absPath)))
    .filter((file) => !file.relPath.endsWith('.test.js'))
    .filter((file) => !hasSkippedSegment(file.relPath))
    .sort((a, b) => a.relPath.localeCompare(b.relPath));
}

// relPath -> { count, sites } for every file with at least one site.
function scan(rootDir) {
  const perFile = new Map();
  for (const file of listScannedFiles(rootDir)) {
    let source;
    try {
      source = readLintSource(file.absPath);
    } catch {
      /* expected: a file that vanished mid-scan carries no site; git discovery owns the fail-closed path */
      continue;
    }
    const sites = noFileShippingSites(source);
    if (sites.length > 0) perFile.set(file.relPath, { count: sites.length, sites });
  }
  return perFile;
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

const REMEDY = 'no code may ship a transcript file, chunk or manifest between machines; delete the producer, or let the sync-apply consumer ACKNOWLEDGE and DROP it (return { materialized: false, retired: \'transcript_copy_removed\' })';

function main() {
  const args = process.argv.slice(2);
  const modes = ['--update-baseline', '--report'].filter((mode) => args.includes(mode));
  if (modes.length > 1) throw new Error(`only one mode may be used at a time: ${modes.join(', ')}`);

  // --root is for fixture testing only (tests/no-file-shipping-lint.test.js); the gate runs this with
  // no args, scanning REPO_ROOT.
  const root = option(args, '--root') ? path.resolve(option(args, '--root')) : REPO_ROOT;
  const baselinePath = root === REPO_ROOT
    ? BASELINE_PATH
    : path.join(root, 'packages', 'ctm', 'lint', 'no-file-shipping-baseline.json');
  const perFile = scan(root);

  if (args.includes('--report')) {
    console.log(`[no-file-shipping-lint] ${perFile.size} file(s) with a transcript-shipping site:`);
    for (const [file, entry] of [...perFile].sort()) {
      for (const site of entry.sites) console.log(`  ${file}:${site.line} ${site.rule} ${site.detail}`);
    }
    return;
  }

  if (args.includes('--update-baseline')) {
    const next = { version: 1, files: {} };
    for (const [file, entry] of perFile) next.files[file] = entry.count;
    const exists = fs.existsSync(baselinePath);
    const previous = exists ? readBaseline(baselinePath) : { version: 1, files: {} };
    const grown = exists
      ? Object.entries(next.files).filter(([file, count]) => count > (previous.files[file] || 0))
      : [];
    if (grown.length && !args.includes('--allow-grow')) {
      console.error('[no-file-shipping-lint] --update-baseline refuses to grow the baseline (shrink-only):');
      for (const [file, count] of grown) console.error(`  ${file}: ${previous.files[file] || 0} -> ${count}`);
      console.error('  pass --allow-grow if this growth is deliberate and reviewed.');
      process.exitCode = 1;
      return;
    }
    writeJson(baselinePath, next);
    console.log(`[no-file-shipping-lint] wrote baseline (${Object.keys(next.files).length} file(s)) ${path.relative(root, baselinePath)}`);
    return;
  }

  // Default: enforce.
  const baseline = readBaseline(baselinePath);
  const offenders = [];
  for (const [file, entry] of [...perFile].sort()) {
    const allowed = baseline.files[file] || 0;
    if (entry.count > allowed) offenders.push({ file, entry, allowed });
  }
  for (const [file, allowed] of Object.entries(baseline.files).sort()) {
    const current = perFile.get(file)?.count ?? 0;
    if (current < allowed) {
      console.log(`[no-file-shipping-lint] WARN stale baseline entry ${file} (${allowed} > ${current}): regenerate with --update-baseline in its own commit`);
    }
  }
  if (offenders.length) {
    console.error(`[no-file-shipping-lint] FAIL: ${offenders.length} file(s) exceed their no-file-shipping baseline:`);
    for (const offender of offenders) {
      for (const site of offender.entry.sites) console.error(`  ${offender.file}:${site.line} ${site.rule} ${site.detail}`);
      console.error(`    ${offender.entry.count} site(s), baseline allows ${offender.allowed}. Remedy: ${REMEDY}.`);
    }
    process.exitCode = 1;
    return;
  }
  const total = [...perFile.values()].reduce((sum, entry) => sum + entry.count, 0);
  console.log(`[no-file-shipping-lint] OK: ${total} pre-existing transcript-shipping site(s) in ${perFile.size} file(s) within baseline, 0 new.`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`[no-file-shipping-lint] ${error.stack || error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  noFileShippingSites,
  scan,
  listScannedFiles,
  readBaseline,
  SCAN_ROOTS,
  SHIPPED_TYPES,
  REPO_ROOT,
  BASELINE_PATH,
};
