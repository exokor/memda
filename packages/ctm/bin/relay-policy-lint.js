#!/usr/bin/env node
'use strict';

// Relay-policy declaration lint.
//
// ONE rule: every relay-capable peer dial declares a `purpose` that lib/relay-budget-registry.js
// resolves to a REGISTERED feature, so no bulk/background sender can cross the relay with an
// undeclared policy (the 56-GiB-a-day replica is exactly such a sender). This lint walks each file
// under lib/** and server/** with acorn and reports two shapes:
//
//   (a) a dial whose init object literal carries a `purpose` value that `featureForPurpose` resolves
//       to `unspecified` — the value names no registered feature (a NEW bulk value fails here). A
//       template literal resolves by its static prefix (`hub-bridge:${op}` -> `hub-bridge:`); a
//       `purpose` that is an identifier naming a same-file string const (`purpose: REPLICA_PURPOSE`,
//       `const REPLICA_PURPOSE = 'box-replica'`) resolves to that const's value, so a dial that names
//       its purpose through a constant is read, not guessed; any other value is a finding.
//   (b) a call to `peerFetch` / `peerRowFetch` / a `createRowPinnedFetch(...)` result / `peerCall`
//       whose init object literal has NO `purpose` property, or whose init is not an object literal
//       at all (a variable/parameter — the purpose cannot be verified). `peerCall`'s purpose is
//       derived from its `op` field, so a `peerCall` request needs `op`, not `purpose`.
//
// A site is a (file, enclosing function) pair — never a line number — so edits above a site do not
// churn the baseline. A site not listed in lint/relay-policy-baseline.json fails; a baseline row
// whose site is gone fails as "stale; remove this row"; the row COUNT may only shrink (the ceiling is
// stored in the same file, its count ratchet).
//
// The chokepoint owners are excluded: lib/peer-transport.js and its parts define `peerFetch` /
// `createRowPinnedFetch`, and lib/peer-row-fetch.js wraps the row-pinned fetch — the purpose is
// declared at the dial SITE, not inside the transport. A re-export wrapper (`require('...').peerFetch`)
// is likewise not a site.
//
// Two things are resolved rather than reported, because reporting them would be noise, not policy:
//
//   * a same-file string const named by a `purpose: NAME` (see (a)). A name that is NOT a string const
//     in this file stays a finding. A shadowing redeclaration of the same name is not modelled — the
//     file's last `const NAME = '<string>'` wins.
//   * a CALLABLE ALIAS, so the purpose is read where the dial is actually made: `const dial = <cond> ?
//     fetchImpl : (t, init) => peerFetch(t, init, { row })` followed by `dial(target, { purpose: … })`.
//     The alias's own definition is deferred (it declares no init of its own) and each in-file call
//     site is checked in its place. Deferral is only taken when the alias has at least one in-file call
//     site to check and its dial forwards the alias's OWN parameter — a pass-through alias bound but
//     never called in this file is still reported at its definition, so an unverifiable wrapper cannot
//     silently hide a dial.
//
// Failure modes (documented on purpose): a purpose handed to a wrapper that is not one of the named
// dial functions (e.g. an injected `fetchImpl`/`rawForward` that reaches the transport later) is not
// resolved here; an inline object literal whose purpose arrives through a spread (`{ ...init() }`)
// cannot be read by this lint and is reported; an alias called only from another file keeps its
// definition-site finding.
//
// CLI: `node bin/relay-policy-lint.js [--root <dir>] [--report] [--write-baseline [--force]]`.
// Exit 0 clean, 1 a finding (or a stale/grown baseline), 2 a usage/lint-internal error (nothing was
// decided). A fixture passes its temp root to `scan({root})`; there is no env-var override, so this
// file adds no `process.env` surface for the flag lints to register.

const fs = require('node:fs');
const path = require('node:path');

let acorn = null;
try {
  acorn = require('acorn');
} catch (_ctm) { /* expected: a checkout without the CTM package's dependencies installed; try the repo-root copy */
  try { acorn = require('../../../node_modules/acorn'); } catch (_root) { acorn = null; /* expected: reported below */ }
}
if (!acorn) {
  process.stderr.write('[relay-policy-lint] FATAL: acorn is not installed in node_modules\n');
  process.exit(2);
}

// The registry is policy (global), not the scanned tree: a fixture scans its own temp root but the
// feature table is always the real one. A loader that cannot resolve it is a lint-internal error.
let registry = null;
try {
  registry = require('../lib/relay-budget-registry');
} catch (_etypo) {
  registry = null; /* expected: reported by main() below */
}

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_BASELINE_REL = 'lint/relay-policy-baseline.json';
const SCAN_ROOTS = Object.freeze(['lib', 'server']);
const SOURCE_EXTENSIONS = new Set(['.js', '.cjs', '.mjs']);
const EXCLUDE_DIRS = new Set(['node_modules', '.git']);
// The transport chokepoint the purpose is declared FOR, never AT.
const CHOKEPOINT_RELS = Object.freeze(['lib/peer-transport.js', 'lib/peer-row-fetch.js']);
const CHOKEPOINT_DIR = 'lib/peer-transport/';
// A fetch-shaped dial: the init is the SECOND argument.
const FETCH_DIAL_NAMES = new Set(['peerFetch', 'peerRowFetch']);
// `peerCall`'s request carries `op`; its purpose is `hub-bridge:<op>` derived internally.
const PEER_CALL_NAME = 'peerCall';
const ROW_FETCH_FACTORY = 'createRowPinnedFetch';

const posix = (value) => value.split(path.sep).join('/');

function walk(current, files = []) {
  let entries;
  try {
    entries = fs.readdirSync(current, { withFileTypes: true });
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return files; // expected: raced with a concurrent teardown
    throw error;
  }
  for (const entry of entries) {
    if (EXCLUDE_DIRS.has(entry.name)) continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) walk(full, files);
    else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) files.push(full);
  }
  return files;
}

function parse(code) {
  const opts = { ecmaVersion: 'latest', locations: true, allowHashBang: true, allowReturnOutsideFunction: true };
  try {
    return acorn.parse(code, { ...opts, sourceType: 'script' });
  } catch (_scriptError) {
    return acorn.parse(code, { ...opts, sourceType: 'module' }); // expected: a file that only parses as a module
  }
}

function childNodes(node) {
  const out = [];
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'type' || key === 'start' || key === 'end' || key.startsWith('__')) continue;
    const value = node[key];
    if (Array.isArray(value)) { for (const item of value) if (item && typeof item.type === 'string') out.push(item); }
    else if (value && typeof value.type === 'string') out.push(value);
  }
  return out;
}

function isFunction(node) {
  return node && (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression');
}

/** The name a function node is known by, from its own id or the position it sits in, or null. */
function functionNameOf(node, parent) {
  if (node.id && node.id.name) return node.id.name;
  if (!parent) return null;
  switch (parent.type) {
    case 'VariableDeclarator':
      return parent.id && parent.id.type === 'Identifier' ? parent.id.name : null;
    case 'Property':
      return !parent.computed && parent.key && parent.key.type === 'Identifier' ? parent.key.name : null;
    case 'MethodDefinition':
    case 'PropertyDefinition':
      return !parent.computed && parent.key && parent.key.type === 'Identifier' ? parent.key.name : null;
    case 'AssignmentExpression':
      if (parent.left.type === 'Identifier') return parent.left.name;
      if (parent.left.type === 'MemberExpression' && !parent.left.computed && parent.left.property.type === 'Identifier') return parent.left.property.name;
      return null;
    default:
      return null;
  }
}

/**
 * Map every function node to its scope name: its own id / the position it sits in, else the nearest
 * enclosing function's name (so an inline arrow such as ``: (target, init) => peerFetch(...)`` reports
 * under the function that owns it, never `'<anonymous>'`). Module top level is `'<module>'`.
 */
function scopeNames(ast) {
  const names = new Map();
  (function visit(node, parent, enclosing) {
    if (!node || typeof node.type !== 'string') return;
    if (isFunction(node)) {
      const name = functionNameOf(node, parent) || enclosing || '<anonymous>';
      names.set(node, name);
      for (const child of childNodes(node)) visit(child, node, name);
      return;
    }
    for (const child of childNodes(node)) visit(child, node, enclosing);
  })(ast, null, '<module>');
  return names;
}

/** The literal string a `purpose` value resolves to, or `{dynamic:true}` when it cannot be read. */
function staticValueOf(node, constStrings) {
  if (!node) return { dynamic: true };
  if (node.type === 'Literal' && typeof node.value === 'string') return { value: node.value };
  // A purpose named through a same-file string const (`purpose: REPLICA_PURPOSE`) is the const's value.
  if (node.type === 'Identifier' && constStrings && constStrings.has(node.name)) {
    return { value: constStrings.get(node.name), viaConst: node.name };
  }
  if (node.type === 'TemplateLiteral') {
    // A template with no expressions is its whole text; with expressions, the STATIC PREFIX (the first
    // quasi) is what the transport's fold keeps (`hub-bridge:${op}` -> `hub-bridge:`).
    const first = node.quasis && node.quasis[0] ? (node.quasis[0].value.cooked || node.quasis[0].value.raw || '') : '';
    if (!node.expressions || node.expressions.length === 0) return { value: first };
    return first ? { value: first, prefix: true } : { dynamic: true };
  }
  return { dynamic: true };
}

/** Every same-file `const NAME = '<string literal>'` (or a no-expression template literal) by name. */
function collectStringConsts(ast) {
  const out = new Map();
  (function visit(node) {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
      const literal = staticStringLiteralOf(node.init);
      if (literal !== null) out.set(node.id.name, literal);
    }
    for (const child of childNodes(node)) visit(child);
  })(ast);
  return out;
}

/** The string a literal/template-with-no-expressions node is, or null for anything else. */
function staticStringLiteralOf(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && (!node.expressions || node.expressions.length === 0)) {
    return node.quasis && node.quasis[0] ? (node.quasis[0].value.cooked || node.quasis[0].value.raw || '') : '';
  }
  return null;
}

/** Every function-expression operand of a binding init (`f`, or `cond ? f : g`, or `a || f`). */
function functionOperandsOf(init, out = []) {
  if (!init) return out;
  if (isFunction(init)) { out.push(init); return out; }
  if (init.type === 'ConditionalExpression') {
    functionOperandsOf(init.consequent, out);
    functionOperandsOf(init.alternate, out);
    return out;
  }
  if (init.type === 'LogicalExpression') {
    functionOperandsOf(init.left, out);
    functionOperandsOf(init.right, out);
  }
  return out;
}

/**
 * Local identifiers bound to a PASS-THROUGH dial alias: a function whose own dial call forwards one of
 * its own parameters as the init (`const dial = … ? fetchImpl : (target, init) => peerFetch(target, init,
 * { row })`). Maps the binding name to `{ fn, dialCall, paramNames }`, so `scanSource` can defer the
 * definition and check the alias's call sites instead.
 */
function dialAliasBindings(ast, isFetchDial) {
  const out = new Map();
  (function visit(node) {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
      for (const fn of functionOperandsOf(node.init)) {
        const dialCall = dialCallIn(fn, isFetchDial);
        if (dialCall) out.set(node.id.name, { fn, dialCall, paramNames: new Set((fn.params || []).map((p) => p.name).filter(Boolean)) });
      }
    }
    for (const child of childNodes(node)) visit(child);
  })(ast);
  return out;
}

/** The first call in `fn`'s own body (not a nested function) that dials with one of `fn`'s params. */
function dialCallIn(fn, isFetchDial) {
  const paramNames = new Set((fn.params || []).map((p) => p.name).filter(Boolean));
  let found = null;
  (function visit(node) {
    if (found || !node || typeof node.type !== 'string') return;
    if (node !== fn && isFunction(node)) return; // the alias's own dial, never a nested function's
    if (node.type === 'CallExpression') {
      const info = calleeInfo(node.callee);
      const init = node.arguments[1];
      if (info && !info.reexport && isFetchDial(info.name) && init && init.type === 'Identifier' && paramNames.has(init.name)) {
        found = node;
        return;
      }
    }
    for (const child of childNodes(node)) visit(child);
  })(fn);
  return found;
}

/** The `purpose` Property of an object literal, or null; a spread makes the shape unreadable. */
function purposeProperty(objectNode) {
  let spread = false;
  for (const prop of objectNode.properties || []) {
    if (prop.type === 'SpreadElement') { spread = true; continue; }
    if (prop.type !== 'Property' || prop.computed) continue;
    const key = prop.key;
    const name = key.type === 'Identifier' ? key.name : (key.type === 'Literal' && typeof key.value === 'string' ? key.value : null);
    if (name === 'purpose') return prop;
  }
  return spread ? { spread: true } : null;
}

/** Property names present on an object literal (its own, non-computed keys). */
function ownKeys(objectNode) {
  const keys = new Set();
  for (const prop of objectNode.properties || []) {
    if (prop.type !== 'Property' || prop.computed) continue;
    if (prop.key.type === 'Identifier') keys.add(prop.key.name);
    else if (prop.key.type === 'Literal' && typeof prop.key.value === 'string') keys.add(prop.key.value);
  }
  return keys;
}

/** Every name assigned from a `createRowPinnedFetch(...)` call (the row-pinned fetch seam). */
function rowFetchVarNames(ast) {
  const names = new Set();
  (function visit(node) {
    if (node.type === 'VariableDeclarator' && node.init && node.id.type === 'Identifier') {
      if (isRowFetchFactoryCall(node.init)) names.add(node.id.name);
    }
    if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier' && node.right) {
      if (isRowFetchFactoryCall(node.right)) names.add(node.left.name);
    }
    for (const child of childNodes(node)) visit(child);
  })(ast);
  return names;
}

function isRowFetchFactoryCall(node) {
  if (!node || node.type !== 'CallExpression') return false;
  const callee = node.callee;
  if (callee.type === 'Identifier') return callee.name === ROW_FETCH_FACTORY;
  return callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier' && callee.property.name === ROW_FETCH_FACTORY;
}

/** `{ name, member, reexport }` for a callee expression, or null. */
function calleeInfo(callee) {
  if (!callee) return null;
  if (callee.type === 'Identifier') return { name: callee.name, member: false, reexport: false };
  if (callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier') {
    const obj = callee.object;
    const reexport = obj.type === 'CallExpression' || (obj.type === 'Identifier' && obj.name === 'require');
    return { name: callee.property.name, member: true, reexport };
  }
  return null;
}

/**
 * Every relay-dial finding in one source file.
 *
 * @param {string} source the file text
 * @param {string} rel the POSIX path relative to the scan root (for reporting)
 * @param {{exclude?:boolean}} [options] `exclude:true` skips the transport chokepoint files
 * @returns {{rel:string,line:number,scope:string,rule:'a'|'b',message:string,purpose?:string}[]}
 */
function scanSource(source, rel = '<fixture>', options = {}) {
  const ast = parse(source);
  const names = scopeNames(ast);
  const rowFetchVars = rowFetchVarNames(ast);
  const constStrings = collectStringConsts(ast);
  const findings = [];

  const isFetchDial = (name) => FETCH_DIAL_NAMES.has(name) || rowFetchVars.has(name);

  // A pass-through dial alias (`const dial = … ? fetchImpl : (t, init) => peerFetch(t, init, { row })`):
  // its definition declares no init, so the finding belongs at its call sites — but only where there is
  // at least one in-file call site to read. An alias bound and never called here stays reported at its
  // definition, so an unverifiable wrapper cannot hide a dial.
  const aliases = dialAliasBindings(ast, isFetchDial);
  const aliasCallCount = new Map();
  (function count(node) {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && aliases.has(node.callee.name)) {
      aliasCallCount.set(node.callee.name, (aliasCallCount.get(node.callee.name) || 0) + 1);
    }
    for (const child of childNodes(node)) count(child);
  })(ast);
  const deferredDialCalls = new Set();
  for (const [aliasName, alias] of aliases) {
    if ((aliasCallCount.get(aliasName) || 0) > 0) deferredDialCalls.add(alias.dialCall);
  }

  (function visit(node, scope) {
    if (!node || typeof node.type !== 'string') return;
    if (isFunction(node)) {
      const name = names.get(node) || '<anonymous>';
      for (const child of childNodes(node)) visit(child, name);
      return;
    }
    if (node.type === 'CallExpression') {
      const info = calleeInfo(node.callee);
      if (info && !info.reexport) {
        if (aliases.has(info.name)) {
          // A call of a pass-through alias IS a dial site: its init is checked here, where it is made.
          const finding = checkFetchDial(node, rel, scope, info.name, constStrings);
          if (finding) findings.push(finding);
        } else if (isFetchDial(info.name) && !deferredDialCalls.has(node)) {
          const finding = checkFetchDial(node, rel, scope, info.name, constStrings);
          if (finding) findings.push(finding);
        } else if (info.name === PEER_CALL_NAME) {
          const finding = checkPeerCall(node, rel, scope);
          if (finding) findings.push(finding);
        }
      }
    }
    for (const child of childNodes(node)) visit(child, scope);
  })(ast, '<module>');

  return findings;
}

/** Rule (a)+(b) for a fetch-shaped dial (`peerFetch`/`peerRowFetch`/row-pinned fetch/its alias). */
function checkFetchDial(call, rel, scope, name, constStrings) {
  const init = call.arguments[1];
  const line = call.loc ? call.loc.start.line : 0;
  if (!init) {
    return { rel, line, scope, rule: 'b', message: `${name}(...) has no init argument; declare purpose: '<feature>'` };
  }
  if (init.type !== 'ObjectExpression') {
    return { rel, line, scope, rule: 'b', message: `${name}(...) init is not an object literal, so its purpose cannot be verified; declare purpose: '<feature>' inline (or baseline this site)` };
  }
  const prop = purposeProperty(init);
  if (!prop) {
    return { rel, line, scope, rule: 'b', message: `${name}(...) init has no purpose property; add purpose: '<feature>'` };
  }
  if (prop.spread) {
    return { rel, line, scope, rule: 'b', message: `${name}(...) init spreads an object, so a literal purpose cannot be read; declare purpose: '<feature>' inline (or baseline this site)` };
  }
  const value = staticValueOf(prop.value, constStrings);
  if (value.dynamic) {
    return { rel, line, scope, rule: 'a', message: `${name}(...) purpose is not a static string and cannot be resolved to a feature` };
  }
  const via = value.viaConst ? ` (via const ${value.viaConst})` : '';
  const feature = registry ? registry.featureForPurpose(value.value).feature : 'unspecified';
  if (feature === 'unspecified') {
    return { rel, line, scope, rule: 'a', purpose: value.value, message: `${name}(...) purpose ${JSON.stringify(value.value)}${via} resolves to the \`unspecified\` feature (no row names it)` };
  }
  return null;
}

/** Rule (b) for `peerCall`: the request must carry `op` (the feature is `hub-bridge:<op>`). */
function checkPeerCall(call, rel, scope) {
  const request = call.arguments[0];
  const line = call.loc ? call.loc.start.line : 0;
  if (!request) return { rel, line, scope, rule: 'b', message: 'peerCall(...) has no request argument; pass op: <name>' };
  if (request.type !== 'ObjectExpression') {
    return { rel, line, scope, rule: 'b', message: 'peerCall(...) request is not an object literal, so its op (the dial purpose) cannot be verified; pass op: <name> inline (or baseline this site)' };
  }
  if (!ownKeys(request).has('op')) {
    return { rel, line, scope, rule: 'b', message: 'peerCall(...) request has no op property; the dial purpose is `hub-bridge:<op>`' };
  }
  return null;
}

/** Every relay-dial finding under `<root>/lib/**` and `<root>/server/**`, minus the chokepoint files. */
function scan(options = {}) {
  const root = path.resolve(options.root || ROOT);
  const findings = [];
  for (const rel of SCAN_ROOTS) {
    const dir = path.join(root, rel);
    if (!fs.existsSync(dir)) continue;
    for (const file of walk(dir)) {
      const fileRel = posix(path.relative(root, file));
      if (CHOKEPOINT_RELS.includes(fileRel) || fileRel.startsWith(CHOKEPOINT_DIR)) continue;
      findings.push(...scanSource(fs.readFileSync(file, 'utf8'), fileRel));
    }
  }
  findings.sort((a, b) => a.rel.localeCompare(b.rel) || a.line - b.line);
  return findings;
}

const rowKey = (r) => `${r.rel}\t${r.scope}`;

function baselinePathFor(root) {
  return path.join(root, DEFAULT_BASELINE_REL);
}

function readBaseline(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed?.version !== 1 || !Array.isArray(parsed.rows)) throw new Error(`invalid relay-policy baseline: ${file}`);
    return parsed;
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return { version: 1, ceiling: 0, rows: [] };
    throw error;
  }
}

/** Rows rebuilt from the current findings, carrying status/reason/owner over from a matching prior row. */
function baselineRowsFrom(findings, previous) {
  const prior = new Map();
  for (const row of (previous && previous.rows) || []) prior.set(`${row.file}\t${row.function}`, row);
  const seen = new Set();
  const rows = [];
  for (const finding of findings) {
    const key = rowKey(finding);
    if (seen.has(key)) continue;
    seen.add(key);
    const carried = prior.get(`${finding.rel}\t${finding.scope}`);
    rows.push({
      file: finding.rel,
      function: finding.scope,
      status: carried ? carried.status : 'pending',
      reason: carried ? carried.reason : 'TODO: review this relay dial site',
      ...(carried && carried.owner ? { owner: carried.owner } : {}),
    });
  }
  rows.sort((a, b) => a.file.localeCompare(b.file) || a.function.localeCompare(b.function));
  return rows;
}

/**
 * Findings that are not covered by the baseline, plus baseline rows whose site is gone, plus a count
 * ratchet breach. A `(file, function)` row covers every dial site in that function.
 */
function violations(findings, baseline) {
  const allow = new Map();
  for (const row of baseline.rows) allow.set(`${row.file}\t${row.function}`, row);
  const seenKeys = new Set();
  const failures = [];
  for (const finding of findings) {
    const key = rowKey(finding);
    seenKeys.add(key);
    if (!allow.has(key)) failures.push(`${finding.rel}:${finding.line}: ${finding.message}`);
  }
  for (const row of baseline.rows) {
    if (!seenKeys.has(`${row.file}\t${row.function}`)) {
      failures.push(`${row.file}: baseline row for \`${row.function}\` is stale (no such dial site any more); remove this row`);
    }
  }
  const ceiling = Number.isInteger(baseline.ceiling) ? baseline.ceiling : baseline.rows.length;
  if (baseline.rows.length > ceiling) {
    failures.push(`baseline grew to ${baseline.rows.length} rows (ceiling ${ceiling}); the count may only shrink`);
  }
  return failures;
}

function report(findings, root) {
  process.stdout.write(`[relay-policy-lint] inventory (${root})\n`);
  if (!findings.length) process.stdout.write('  (no relay dial site without a registered purpose)\n');
  for (const finding of findings) {
    process.stdout.write(`  ${finding.rel}:${finding.line} [${finding.rule}] ${finding.scope} — ${finding.message}\n`);
  }
  process.stdout.write(`  total: ${findings.length}\n`);
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function optionValue(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function main() {
  if (!registry) throw new Error('relay-budget-registry is not loadable (run from packages/ctm)');
  const args = process.argv.slice(2);
  const root = path.resolve(optionValue(args, '--root') || ROOT);
  const baselinePath = baselinePathFor(root);
  const findings = scan({ root });

  if (args.includes('--report')) { report(findings, root); return; }

  if (args.includes('--write-baseline')) {
    const exists = fs.existsSync(baselinePath);
    const previous = exists ? readBaseline(baselinePath) : null;
    const rows = baselineRowsFrom(findings, previous);
    const priorCeiling = previous && Number.isInteger(previous.ceiling) ? previous.ceiling : rows.length;
    if (exists && !args.includes('--force') && rows.length > priorCeiling) {
      throw new Error(`baseline update aborted; would grow from ${priorCeiling} to ${rows.length} rows (use --force only when the lint itself learned to see more)`);
    }
    writeJson(baselinePath, { version: 1, ceiling: rows.length, rows });
    process.stdout.write(`[relay-policy-lint] wrote ${path.relative(root, baselinePath)} (${rows.length} rows)\n`);
    return;
  }

  const baseline = readBaseline(baselinePath);
  const failures = violations(findings, baseline);
  if (failures.length) {
    process.stderr.write('[relay-policy-lint] failed\n');
    for (const failure of failures) process.stderr.write(`  - ${failure}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`[relay-policy-lint] ok (${findings.length} sites, ${baseline.rows.length} baselined)\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[relay-policy-lint] ${error.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = {
  ROOT,
  DEFAULT_BASELINE_REL,
  CHOKEPOINT_RELS,
  scan,
  scanSource,
  readBaseline,
  baselineRowsFrom,
  violations,
  main,
};
