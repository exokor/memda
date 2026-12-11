#!/usr/bin/env node
'use strict';

// Detector-reader lint.
//
// Every freeze-family diagnostic event recorded through `recordDiagnostic` /
// `recordSessionDiagnostic` (a bare identifier, or a member access such as
// `wsOutbound.recordSessionDiagnostic`) whose name matches FAMILY_RE -- a keyword anchored to the
// start of a hyphen-separated segment, `/(?:^|-)(?:stall|slow|latency|lag|freeze|block|drop|rate-limit|refused)/`
// -- must have a reader. The reader is the freeze instrument's registry: `FREEZE_EVENT_TABLE` in
// bin/freeze-census.js, which `--events` counts over the telemetry window — so a registered name is
// genuinely read. A name that is not in the registry must be listed in
// lint/freeze-detector-reader-baseline.json (today's unread detectors); the baseline may only shrink.
// Anything else FAILS.
//
// This is NOT reader-literal detection: comments, SQL template literals and any other text are
// irrelevant — only the AST argument passed as the event name is inspected, and the registry is
// the sole source of "read".
//
// Known scope gaps (deliberate, NOT enforced by this lint):
//   * The server's client-event funnel. lib/client-diag-handler.js records every client beacon as
//     `recordDiagnostic(msg.id, \`client-${event}\`, …)` (e.g. :326/:354/:363/:390/:405) — a template
//     literal with an expression, so no static name is collected — and the client sources that send
//     those beacons live under public/, which EXCLUDE_DIR_NAMES skips. So a client event stored as
//     `client-paint-stall` (or `client-state-sync-apply-pipeline-stalled`) can land unread and this
//     lint stays green. This is the main blind spot, not merely a "genuinely dynamic name".
//   * A genuinely dynamic name — an identifier, a call result, a template literal with expressions —
//     yields no static name (see literalNames).
//   * A third session-scoped writer, `dbModule.addSessionDiagnostic(scope, 'event-name', row)` (its
//     event name is argument 1; e.g. lib/mainloop-observability.js:542, lib/ctm-boot-lifecycle.js:245),
//     is not in CALLEES — the lint names only recordDiagnostic/recordSessionDiagnostic.
//   * Computed member access (`obj['recordSessionDiagnostic'](…)`) is not recognised — calleeName
//     only matches a non-computed MemberExpression property.
//
// The baseline (lint/freeze-detector-reader-baseline.json) is keyed by NAME, not file:line, and is
// only-down: --write-baseline may only REMOVE rows, and check mode FAILS on a baseline row whose
// name is no longer emitted anywhere. A NEW emit site of an already-baselined name is therefore not
// caught — only a name leaving the tree is.
//
// Exit codes: 0 clean · 1 an unregistered freeze-family name was emitted (or a baseline row is no
// longer emitted) · 2 lint error (fails closed — never skips silently).
//
// Usage:
//   node bin/freeze-detector-reader-lint.js [--root <dir>] [--report|--write-baseline] [--help]
//
//   --root <dir>      scan <dir>/{server,lib,db,workers,bin} and resolve <dir>/bin/freeze-census.js
//                     (the registry) and <dir>/lint/freeze-detector-reader-baseline.json against it.
//                     Default: this script's parent directory. Set it at a fixture tree in tests.
//   --report          print every freeze-family site and its status; never fails.
//   --write-baseline  create the baseline if missing; otherwise only REMOVE entries. Aborts with
//                     exit 2 and names any entry it would ADD (mirrors bin/read-pool-caller-lint.js).
//   --help            this text.

const fs = require('node:fs');
const path = require('node:path');

let acorn = null;
try { acorn = require('acorn'); } catch (_e) { acorn = null; /* reported by runCli as exit 2 */ }

// Anchor each keyword to the start of a hyphen-separated segment, so an event name is a freeze-family
// name only when a whole segment carries the keyword -- a substring hit (e.g. "in-stall-" inside
// "install") is NOT a match. `github-launcher-install-failed` is therefore out of scope, while
// `resume-stalled` / `frame-fanout-drop-first` / `topup-refused` stay in.
const FAMILY_RE = /(?:^|-)(?:stall|slow|latency|lag|freeze|block|drop|rate-limit|refused)/;
const CALLEES = new Set(['recordDiagnostic', 'recordSessionDiagnostic']);
const SOURCE_EXTENSIONS = new Set(['.js', '.cjs', '.mjs']);
const SCAN_DIRS = ['server', 'lib', 'db', 'workers', 'bin'];
const EXCLUDE_DIR_NAMES = new Set(['node_modules', 'docs', 'public', 'vendored', 'vendor', '.git', 'coverage']);

function isExcludedDirName(name) {
  // tests/, tests-integration/, tests-e2e/, tests-slow/ -- a fixture may legitimately emit a name
  // the production tree must not; the lint never scans a test tree.
  return EXCLUDE_DIR_NAMES.has(name) || /^tests/.test(name);
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function parse(code, file) {
  const opts = { ecmaVersion: 'latest', locations: true, allowHashBang: true, allowReturnOutsideFunction: true };
  try {
    return acorn.parse(code, { ...opts, sourceType: 'script' });
  } catch (scriptError) { // HANDLE: a file that only parses as a module is retried below
    try {
      return acorn.parse(code, { ...opts, sourceType: 'module' });
    } catch (moduleError) {
      throw new Error(`unparseable source: ${file}: ${moduleError.message}`); // RETHROW: a file the lint cannot parse is exit 2
    }
  }
}

function calleeName(callee) {
  if (!callee) return null;
  if (callee.type === 'Identifier') return callee.name;
  if (callee.type === 'MemberExpression' && !callee.computed && callee.property && callee.property.type === 'Identifier') {
    return callee.property.name;
  }
  return null;
}

// A string literal, or a template literal with no expressions (`\`foo\``). Everything else is not
// a static name (a variable, a concatenation, a computed template) and is ignored.
function literalName(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked;
  }
  return null;
}

// Every static name the argument can take. A bare literal/template yields one; a ConditionalExpression
// (`cond ? 'a-stall' : 'b-lag'`, e.g. host-health-revive.js's refused ? 'host-unresponsive-refused' :
// 'host-unresponsive') or a LogicalExpression (`'a-stall' || 'b-lag'`) yields one per static branch,
// recursively -- so a conditional event name is not invisible to the lint. A genuinely dynamic form
// (an identifier, a call result, a template literal with expressions) yields none; that stays the
// documented blind spot.
function literalNames(node) {
  const single = literalName(node);
  if (single !== null) return [single];
  if (!node) return [];
  if (node.type === 'ConditionalExpression') return [...literalNames(node.consequent), ...literalNames(node.alternate)];
  if (node.type === 'LogicalExpression') return [...literalNames(node.left), ...literalNames(node.right)];
  return [];
}

// The event name(s) a diagnostic call can record -- one per static string-literal branch.
function eventNamesOf(call, callee) {
  const arg0 = call.arguments[0];
  const arg1 = call.arguments[1];
  if (callee === 'recordSessionDiagnostic') return literalNames(arg1);
  // recordDiagnostic appears in two shapes. `recordDiagnostic('event-name', details)` puts the name in
  // argument 0 (e.g. lib/machine-health-grace.js). The injected session-scoped recorder may instead
  // take a leading session id: `d.recordDiagnostic('', 'event-name', details)` /
  // `d.recordDiagnostic('__host__', 'event-name', ...)` (e.g. lib/session-status-runtime.js), putting a
  // literal session id in argument 0 and the real name in argument 1. Collect BOTH arguments' literal
  // names (arg0 first, then arg1; the caller dedupes via its `seen` set) so a literal session id in
  // argument 0 cannot hide the event name in argument 1. A session id ('', '__host__', 'global', a
  // UUID) never matches FAMILY_RE, so this adds no false positive.
  return [...literalNames(arg0), ...literalNames(arg1)];
}

function childNodes(node) {
  const out = [];
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'type' || key === 'start' || key === 'end') continue;
    const value = node[key];
    if (Array.isArray(value)) { for (const item of value) if (item && typeof item.type === 'string') out.push(item); }
    else if (value && typeof value.type === 'string') out.push(value);
  }
  return out;
}

// Every freeze-family site under `file`, as { file, line, name }. Walks the whole AST, so a call
// nested in any expression is found; comments and SQL are never visited (they are not calls).
function collectSites(file, relFile) {
  const code = fs.readFileSync(file, 'utf8');
  const ast = parse(code, relFile);
  const sites = [];
  const stack = [ast];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (node.type === 'CallExpression') {
      const callee = calleeName(node.callee);
      if (CALLEES.has(callee)) {
        const seen = new Set();
        for (const name of eventNamesOf(node, callee)) {
          if (FAMILY_RE.test(name) && !seen.has(name)) {
            seen.add(name);
            sites.push({ file: relFile, line: node.loc.start.line, name });
          }
        }
      }
    }
    for (const child of childNodes(node)) stack.push(child);
  }
  return sites;
}

function listSourceFiles(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return out; // expected: a scan dir that does not exist in this tree
    throw error; // RETHROW: an unreadable scan dir is exit 2
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (!isExcludedDirName(entry.name)) listSourceFiles(full, out); }
    else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name)) && !entry.name.endsWith('.min.js')) out.push(full);
  }
  return out;
}

function scan(root) {
  const sites = [];
  for (const sub of SCAN_DIRS) {
    const dir = path.join(root, sub);
    for (const file of listSourceFiles(dir).sort()) {
      const rel = path.relative(root, file).split(path.sep).join('/');
      sites.push(...collectSites(file, rel));
    }
  }
  return sites;
}

// A static string property value (`{ name: 'x' }`) from an ObjectExpression, or null. Only a plain
// string literal counts -- a computed key or a non-literal value is not a static name/reader.
function staticStringProperty(objectExpression, keyName) {
  if (!objectExpression || objectExpression.type !== 'ObjectExpression') return null;
  for (const prop of objectExpression.properties) {
    if (!prop || prop.type !== 'Property' || prop.computed) continue;
    const key = prop.key;
    const keyMatches = key && ((key.type === 'Identifier' && key.name === keyName) || (key.type === 'Literal' && key.value === keyName));
    if (!keyMatches) continue;
    const value = prop.value;
    return value && value.type === 'Literal' && typeof value.value === 'string' ? value.value : null;
  }
  return null;
}

// Locate the FREEZE_EVENT_TABLE array by reading bin/freeze-census.js as source (no require -- a
// computed specifier is a dynamic-require site and the module would run at lint time). The name is
// bound either by the production declaration `const FREEZE_EVENT_TABLE = [...]` or by an
// object-property form `{ FREEZE_EVENT_TABLE: [...] }` (a fixture's module.exports). Returns
// { found, value }: found=false means no binding of that name exists; otherwise value prefers a
// binding whose initializer is an ArrayExpression (so a later `module.exports = { FREEZE_EVENT_TABLE }`
// shorthand reference cannot shadow the real declaration).
function findFreezeEventTable(ast) {
  let found = false;
  let arrayValue = null;
  let anyValue = null;
  const record = (value) => {
    found = true;
    if (anyValue === null) anyValue = value;
    if (arrayValue === null && value && value.type === 'ArrayExpression') arrayValue = value;
  };
  const stack = [ast];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (node.type === 'VariableDeclarator' && node.id && node.id.type === 'Identifier' && node.id.name === 'FREEZE_EVENT_TABLE') {
      record(node.init);
    } else if (node.type === 'Property' && !node.computed) {
      const key = node.key;
      const keyMatches = key && ((key.type === 'Identifier' && key.name === 'FREEZE_EVENT_TABLE') || (key.type === 'Literal' && key.value === 'FREEZE_EVENT_TABLE'));
      if (keyMatches) record(node.value);
    }
    for (const child of childNodes(node)) stack.push(child);
  }
  return { found, value: arrayValue || anyValue };
}

// Load and validate FREEZE_EVENT_TABLE. Any structural problem is exit 2 (fail closed), so a
// broken registry can never be read as "everything is read".
function loadRegistry(root) {
  const censusPath = path.join(root, 'bin', 'freeze-census.js');
  if (!fs.existsSync(censusPath)) throw new Error(`the census registry is missing: ${censusPath}`);
  let ast;
  try {
    ast = parse(fs.readFileSync(censusPath, 'utf8'), censusPath);
  } catch (error) {
    throw new Error(`could not load the census registry ${censusPath}: ${error.message}`); // RETHROW: an unparseable registry is exit 2
  }
  const { value } = findFreezeEventTable(ast);
  const table = value;
  if (!table || table.type !== 'ArrayExpression') throw new Error(`FREEZE_EVENT_TABLE in ${censusPath} is not an array`);
  if (table.elements.length === 0) throw new Error(`FREEZE_EVENT_TABLE in ${censusPath} is empty`);
  const names = new Set();
  for (const element of table.elements) {
    const row = { name: staticStringProperty(element, 'name'), reader: staticStringProperty(element, 'reader') };
    if (!row.name || row.name.trim() === '') throw new Error(`FREEZE_EVENT_TABLE row has an empty name: ${JSON.stringify(row)}`);
    if (!row.reader || row.reader.trim() === '') throw new Error(`FREEZE_EVENT_TABLE row "${row.name}" has an empty reader`);
    if (names.has(row.name)) throw new Error(`FREEZE_EVENT_TABLE has a duplicate name: ${row.name}`);
    names.add(row.name);
  }
  return names;
}

function baselinePath(root) {
  return path.join(root, 'lint', 'freeze-detector-reader-baseline.json');
}

// null when the file is absent (an empty baseline). A malformed file is exit 2.
function readBaseline(file) {
  if (!fs.existsSync(file)) return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`malformed baseline ${file}: ${error.message}`); // RETHROW: unparseable baseline is exit 2
  }
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.rows)) throw new Error(`malformed baseline ${file}: expected { version: 1, rows: [...] }`);
  const names = new Set();
  for (const row of parsed.rows) {
    if (!row || typeof row.name !== 'string' || row.name.trim() === '') throw new Error(`malformed baseline row in ${file}: ${JSON.stringify(row)}`);
    if (names.has(row.name)) throw new Error(`duplicate baseline name in ${file}: ${row.name}`);
    names.add(row.name);
  }
  return names;
}

// The names emitted in the tree but absent from the registry -- the candidates a baseline must list.
function unreadNames(sites, registry) {
  const names = new Set();
  for (const site of sites) if (!registry.has(site.name)) names.add(site.name);
  return [...names].sort();
}

// Pure CLI body: returns { code, stdout, stderr } and writes nothing to the process streams or
// process.exitCode, so the test can exercise every exit path in-process (unit tier, no spawn).
function runCli(argv) {
  const out = [];
  const err = [];
  const result = (code) => ({ code, stdout: out.join(''), stderr: err.join('') });

  if (!acorn) {
    err.push('[freeze-detector-reader-lint] FATAL: acorn is not installed (require(\'acorn\') failed)\n');
    return result(2);
  }

  try {
    const args = argv;
    if (args.includes('--help') || args.includes('-h')) {
      out.push(`usage: node bin/freeze-detector-reader-lint.js [--root <dir>] [--report|--write-baseline]\n\n`
        + `A freeze-family event name (matching ${FAMILY_RE}) recorded via recordDiagnostic/recordSessionDiagnostic must\n`
        + 'appear in bin/freeze-census.js FREEZE_EVENT_TABLE or in lint/freeze-detector-reader-baseline.json.\n');
      return result(0);
    }
    const root = path.resolve(option(args, '--root') || path.join(__dirname, '..'));
    const registry = loadRegistry(root);
    const sites = scan(root);
    const baseline = readBaseline(baselinePath(root));

    // A baseline row that names a registered event is contradictory -- the ratchet is stale.
    if (baseline) {
      const both = [...baseline].filter((name) => registry.has(name)).sort();
      if (both.length) throw new Error(`baseline rows are already in FREEZE_EVENT_TABLE (remove them): ${both.join(', ')}`);
    }

    if (args.includes('--report')) {
      const unread = unreadNames(sites, registry);
      out.push(`[freeze-detector-reader-lint] root=${root} registry=${registry.size} sites=${sites.length} unreadNames=${unread.length}\n`);
      for (const site of sites) {
        const status = registry.has(site.name) ? 'read' : (baseline && baseline.has(site.name) ? 'baselined' : 'UNREAD');
        out.push(`  ${status}  ${site.file}:${site.line} ${site.name}\n`);
      }
      return result(0);
    }

    if (args.includes('--write-baseline')) {
      const file = baselinePath(root);
      if (!fs.existsSync(file)) {
        const rows = unreadNames(sites, registry).map((name) => ({ name }));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `${JSON.stringify({ version: 1, rows }, null, 2)}\n`);
        out.push(`[freeze-detector-reader-lint] baseline written: ${file} (${rows.length} rows)\n`);
        return result(0);
      }
      const existing = baseline || new Set();
      const current = new Set(unreadNames(sites, registry));
      const added = [...current].filter((name) => !existing.has(name)).sort();
      if (added.length) throw new Error(`--write-baseline may only remove entries; it would ADD:\n  - ${added.join('\n  - ')}`);
      const rows = [...existing].filter((name) => current.has(name)).sort().map((name) => ({ name }));
      fs.writeFileSync(file, `${JSON.stringify({ version: 1, rows }, null, 2)}\n`);
      out.push(`[freeze-detector-reader-lint] baseline lowered: ${file} (${rows.length} rows)\n`);
      return result(0);
    }

    // Only-down, enforced: a baseline row whose name is emitted nowhere is stale (its last emitter was
    // deleted), so the exemption is dead weight and hides that the list is not really shrinking. This
    // is keyed by name, so it does NOT catch a new emit site of an already-baselined name.
    const emitted = new Set(sites.map((site) => site.name));
    const stale = baseline ? [...baseline].filter((name) => !emitted.has(name)).sort() : [];
    if (stale.length) {
      err.push('[freeze-detector-reader-lint] FAIL: baseline row(s) name a freeze-family event that is no longer emitted anywhere\n');
      for (const name of stale) err.push(`  ${name}\n`);
      err.push('  -> run `node bin/freeze-detector-reader-lint.js --write-baseline` to drop the stale row(s).\n');
      return result(1);
    }

    const failures = sites.filter((site) => !registry.has(site.name) && !(baseline && baseline.has(site.name)));
    if (failures.length) {
      err.push('[freeze-detector-reader-lint] FAIL: freeze-family event name(s) with no reader\n');
      for (const site of failures) err.push(`  ${site.file}:${site.line} ${site.name}\n`);
      err.push('  -> register the name in bin/freeze-census.js FREEZE_EVENT_TABLE (with its reader),\n'
        + '     or remove the emit site; do not add it to the baseline (that only ratchets down).\n');
      return result(1);
    }
    out.push('[freeze-detector-reader-lint] OK\n');
    return result(0);
  } catch (error) {
    err.push(`[freeze-detector-reader-lint] ERROR: ${error.message}\n`);
    return result(2);
  }
}

// Thin entrypoint: run, then mirror the result onto the process streams and exit code.
function main() {
  const { code, stdout, stderr } = runCli(process.argv.slice(2));
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  if (code) process.exitCode = code;
}

module.exports = { runCli, collectSites, loadRegistry, scan, unreadNames, literalNames, FAMILY_RE, SCAN_DIRS };

if (require.main === module) {
  main();
}
