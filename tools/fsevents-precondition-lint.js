#!/usr/bin/env node
'use strict';

// Every test file that calls the REAL `fs.watch` on a
// directory must either declare the host precondition (`requireHostFsEvents(t)`) or carry a
// written reason in `lint/fsevents-precondition.allow.json`.
//
// Why: a real `fs.watch` is FSEvents on macOS, and a degraded fseventsd silently drops events.
// A test that waits on one delivery then reports a HOST fault as
// an ordinary red test is the failure this guards against. The helper
// turns that into a skip, and the gate turns the skip into rc 3 (INCONCLUSIVE), never PASS.
//
// A file is a site when its source calls `.watch(...)` on an identifier bound to
// `require('fs')` / `require('node:fs')`, or calls a `{ watch }` destructured from those.
// Injected fakes (`watch: (dir, opts, cb) => ...`, a parameter) and `fs.watchFile` are NOT
// sites: polling is the detector there, not FSEvents.
//
// Usage: node tools/fsevents-precondition-lint.js [--root <dir>] [--json]
// Exit 0 clean, 1 when any site is unguarded and unlisted.

const fs = require('node:fs');
const path = require('node:path');

// acorn ships with packages/ctm (a dependency of the CTM toolchain); resolve it from
// THIS file so `--root` can point at a planted tree with no node_modules of its own.
function loadAcorn() {
  try {
    return require('acorn');
  } catch {
    /* expected: the top-level node_modules may not hoist acorn -- fall through to the CTM copy */
  }
  // A literal path (not a computed one), so dynamic-require-lint can see it -- the same form as
  // tools/transcript-open-lint.js:27.
  return require('../node_modules/acorn');
}

const SCAN_DIRS = [
  'tests',
  'tests-integration',
  'packages/ctm/tests',
  'packages/ctm/tests-integration',
  'packages/agent/tests',
  'packages/agent/tests-integration',
];
const ALLOW_BASENAME = path.join('lint', 'fsevents-precondition.allow.json');
const REAL_FS_MODULES = new Set(['fs', 'node:fs']);
const GUARD_CALL = /(^|[^.\w])requireHostFsEvents\s*\(/;

function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) walkAst(child, visit);
    return;
  }
  if (typeof node.type === 'string') visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
    walkAst(node[key], visit);
  }
}

function isRealFsRequire(node) {
  return Boolean(
    node
      && node.type === 'CallExpression'
      && node.callee
      && node.callee.type === 'Identifier'
      && node.callee.name === 'require'
      && node.arguments.length === 1
      && node.arguments[0].type === 'Literal'
      && REAL_FS_MODULES.has(node.arguments[0].value),
  );
}

// Collect the local names bound to `require('fs')` / `require('node:fs')` -- both the
// namespace form (`const fs = require('node:fs')`) and the destructured form
// (`const { watch } = require('fs')`).
function collectBindings(ast) {
  const namespaces = new Set();
  const watchFns = new Set();
  walkAst(ast, (node) => {
    if (node.type !== 'VariableDeclarator' || !isRealFsRequire(node.init)) return;
    if (node.id.type === 'Identifier') namespaces.add(node.id.name);
    else if (node.id.type === 'ObjectPattern') {
      for (const prop of node.id.properties) {
        if (prop.type !== 'Property' || prop.computed) continue;
        const key = prop.key && (prop.key.name || prop.key.value);
        if (key !== 'watch') continue;
        if (prop.value.type === 'Identifier') watchFns.add(prop.value.name);
      }
    }
  });
  return { namespaces, watchFns };
}

function findWatchSites(ast) {
  const { namespaces, watchFns } = collectBindings(ast);
  const sites = [];
  walkAst(ast, (node) => {
    if (node.type !== 'CallExpression') return;
    const callee = node.callee;
    if (!callee) return;
    if (callee.type === 'Identifier' && watchFns.has(callee.name)) {
      sites.push({ line: node.loc ? node.loc.start.line : 0, via: callee.name });
      return;
    }
    if (
      callee.type === 'MemberExpression'
      && !callee.computed
      && callee.property
      && callee.property.name === 'watch'
      && callee.object
      && callee.object.type === 'Identifier'
      && namespaces.has(callee.object.name)
    ) {
      sites.push({ line: node.loc ? node.loc.start.line : 0, via: `${callee.object.name}.watch` });
    }
  });
  return sites;
}

function listTestFiles(root) {
  const files = [];
  const visit = (relDir) => {
    let entries;
    try {
      entries = fs.readdirSync(path.join(root, relDir), { withFileTypes: true });
    } catch {
      /* expected: the scan dir only exists in the repo it belongs to (a planted tree has none) */
      return;
    }
    for (const entry of entries) {
      const rel = path.posix.join(relDir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        visit(rel);
      } else if (entry.isFile() && entry.name.endsWith('.test.js')) {
        files.push(rel);
      }
    }
  };
  for (const dir of SCAN_DIRS) visit(dir);
  return files.sort();
}

function readAllow(root) {
  const file = path.join(root, ALLOW_BASENAME);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed.files === 'object' && parsed.files ? parsed.files : {};
  } catch {
    /* expected: no allowlist (or an unreadable one) means no file is allowed -- fail closed */
    return {};
  }
}

function parseArgs(argv) {
  const opts = { root: path.resolve(__dirname, '..'), json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root' && argv[i + 1]) { opts.root = path.resolve(argv[i + 1]); i += 1; }
    else if (arg.startsWith('--root=')) opts.root = path.resolve(arg.slice('--root='.length));
    else if (arg === '--json') opts.json = true;
    else if (!arg.startsWith('-')) opts.root = path.resolve(arg);
  }
  return opts;
}

function run({ root, json }) {
  const acorn = loadAcorn();
  const allow = readAllow(root);
  const sites = [];
  const offenders = [];
  for (const rel of listTestFiles(root)) {
    const source = fs.readFileSync(path.join(root, rel), 'utf8');
    // Cheap pre-filter: a file with no `watch(` token cannot hold a site, and the CTM/memda
    // trees carry thousands of test files (acorn-parsing every one would dominate the gate).
    if (!/\bwatch\s*\(/.test(source)) continue;
    let ast;
    try {
      ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', locations: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowHashBang: true });
    } catch (error) {
      // A parse failure must not silently pass a file that could hold a site.
      offenders.push({ file: rel, line: 0, reason: `unparseable: ${(error && error.message) || error}` });
      continue;
    }
    const found = findWatchSites(ast);
    if (!found.length) continue;
    sites.push({ file: rel, lines: found.map((s) => s.line) });
    if (GUARD_CALL.test(source)) continue;
    if (Object.prototype.hasOwnProperty.call(allow, rel)) continue;
    offenders.push({ file: rel, line: found[0].line, reason: `fs.watch at line ${found[0].line} (${found[0].via}) with no requireHostFsEvents guard and no allowlist entry` });
  }
  if (json) {
    process.stdout.write(`${JSON.stringify({ root, sites, offenders }, null, 2)}\n`);
  } else {
    for (const site of sites) {
      process.stdout.write(`[fsevents-precondition] site ${site.file} (fs.watch at ${site.lines.join(', ')})\n`);
    }
    for (const off of offenders) {
      process.stdout.write(`[fsevents-precondition] UNGUARDED ${off.file}: ${off.reason}\n`);
    }
    if (offenders.length) {
      process.stdout.write(`[fsevents-precondition] ${offenders.length} unguarded fs.watch test file(s); add "if (!(await requireHostFsEvents(t))) return;" as the first statement, or an entry in ${ALLOW_BASENAME}\n`);
    } else {
      process.stdout.write(`[fsevents-precondition] ok: ${sites.length} fs.watch test file(s) guarded or allowlisted\n`);
    }
  }
  return offenders.length ? 1 : 0;
}

if (require.main === module) {
  process.exitCode = run(parseArgs(process.argv.slice(2)));
}

module.exports = { run, findWatchSites, listTestFiles, SCAN_DIRS, ALLOW_BASENAME };
