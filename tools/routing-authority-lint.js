#!/usr/bin/env node
'use strict';

// Routing-authority
// lint. An AUTOMATIC provider pick must read the stored fallback list, never enumerate provider rows
// and rank them. So inside the routing scope (config.scope) every call to a forbidden enumerator
// (config.forbiddenCalls) -- and every use of the read-op name 'chatFallbackRegistry' as a
// readApi/readBrain/runApiReadOperation argument or a `case` label -- must sit inside a config
// anchor { file, function, [case], reason }. Parsed with acorn (comments and strings are never
// mistaken for calls). Baseline is ZERO: there is no count ceiling and no baseline file.
//
// Fails on: (1) a hit outside every anchor, (2) an anchor whose file or function no longer exists
// (missing-anchor -- a rename cannot silently widen the allowlist), (3) an anchor that no
// longer contains any forbidden hit (stale anchor, so the allowlist cannot stay wide).
//
// Usage: node tools/routing-authority-lint.js [--config <path>] [--root <repoRoot>]
//   --root drives a scratch tree (tests); default is this repo.

const fs = require('node:fs');
const path = require('node:path');
const { readLintSource } = require('./lib/a4-virtual');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_CONFIG = path.join(REPO_ROOT, 'packages', 'agent', 'lint', 'routing-authority.config.json');

function loadAcorn() {
  return require('../node_modules/acorn');
}

function walk(dir, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(js|cjs|mjs)$/.test(entry.name)) out.push(full);
  }
}

// scope entries: "dir/" (recursive), "file.js", or "prefix*" (siblings whose name starts with prefix:
// matching files and directories, recursively).
function expandScope(root, scope) {
  const files = [];
  for (const entry of scope) {
    if (entry.endsWith('*')) {
      const prefixPath = path.join(root, entry.slice(0, -1));
      const parent = path.dirname(prefixPath);
      const prefix = path.basename(prefixPath);
      let names = [];
      try { names = fs.readdirSync(parent); } catch (err) { if (err.code !== 'ENOENT') throw err; }
      for (const name of names.filter((n) => n.startsWith(prefix))) {
        const full = path.join(parent, name);
        if (fs.statSync(full).isDirectory()) walk(full, files);
        else if (/\.(js|cjs|mjs)$/.test(name)) files.push(full);
      }
    } else if (entry.endsWith('/')) {
      walk(path.join(root, entry), files);
    } else if (fs.existsSync(path.join(root, entry))) {
      files.push(path.join(root, entry));
    }
  }
  return [...new Set(files)].map((f) => path.relative(root, f).replace(/\\/g, '/')).sort();
}

function collectSources(root, config) {
  const sources = new Map();
  for (const rel of expandScope(root, config.scope)) sources.set(rel, readLintSource(path.join(root, rel)));
  // anchored files outside the scan scope still need to exist/parse (missing-anchor check).
  for (const anchor of config.anchors) {
    const full = path.join(root, anchor.file);
    if (!sources.has(anchor.file) && fs.existsSync(full)) sources.set(anchor.file, readLintSource(full));
  }
  return sources;
}

function parse(source) {
  const acorn = loadAcorn();
  const opts = { ecmaVersion: 'latest', locations: true, allowHashBang: true, allowReturnOutsideFunction: true };
  try { return acorn.parse(source, { ...opts, sourceType: 'script' }); } catch (scriptErr) {
    /* expected: ESM syntax (import/export) fails the script parse; retry as a module and surface that error if it also fails */
    return acorn.parse(source, { ...opts, sourceType: 'module' });
  }
}

function keyName(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'Literal') return String(node.value);
  if (node.type === 'PrivateIdentifier') return `#${node.name}`;
  return null;
}

// Name of a function node from its syntactic position, or null for an anonymous callback.
function functionName(node, parent) {
  if (node.type === 'FunctionDeclaration' && node.id) return node.id.name;
  if (node.type === 'FunctionExpression' && node.id && !parent) return node.id.name;
  if (!parent) return null;
  if (parent.type === 'VariableDeclarator' && parent.init === node) return keyName(parent.id);
  if (parent.type === 'AssignmentExpression' && parent.right === node) {
    const left = parent.left;
    return left.type === 'MemberExpression' ? keyName(left.property) : keyName(left);
  }
  if ((parent.type === 'Property' || parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition') && parent.value === node) {
    return keyName(parent.key);
  }
  if (node.type === 'FunctionExpression' && node.id) return node.id.name;
  return null;
}

function calleeName(callee) {
  if (callee.type === 'Identifier') return callee.name;
  if (callee.type === 'MemberExpression' && !callee.computed) return callee.property.name;
  if (callee.type === 'MemberExpression' && callee.property.type === 'Literal') return String(callee.property.value);
  return null;
}

// Walks the AST keeping the stack of named functions and enclosing switch-case labels.
// Returns { functions: Set<name>, hits: [{call, line, fn, caseLabel}] }.
function scanFile(source, config) {
  const ast = parse(source);
  const forbidden = new Set(config.forbiddenCalls);
  const opName = config.readOpName;
  const opCallers = new Set(config.readOpCallers);
  const functions = new Set();
  const hits = [];
  const fnStack = [];
  const caseStack = [];

  function visit(node, parent) {
    if (!node || typeof node.type !== 'string') return;
    const isFn = node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression';
    let pushed = false;
    if (isFn) {
      const name = functionName(node, parent);
      if (name) { functions.add(name); fnStack.push(name); pushed = true; }
    }
    let casePushed = false;
    if (node.type === 'SwitchCase' && node.test && node.test.type === 'Literal') {
      caseStack.push(String(node.test.value));
      casePushed = true;
    }
    const here = () => ({ fn: fnStack.length ? fnStack[fnStack.length - 1] : '<module>', caseLabel: caseStack.length ? caseStack[caseStack.length - 1] : null });
    if (node.type === 'CallExpression') {
      const name = calleeName(node.callee);
      if (name && forbidden.has(name)) hits.push({ call: `${name}(`, line: node.loc.start.line, ...here() });
      if (name && opCallers.has(name)) {
        for (const arg of node.arguments) {
          if (arg.type === 'Literal' && arg.value === opName) hits.push({ call: `'${opName}'`, line: arg.loc.start.line, ...here() });
        }
      }
    }
    // a `case 'chatFallbackRegistry':` label defines the read op itself; the label is the hit.
    if (node.type === 'SwitchCase' && node.test && node.test.type === 'Literal' && node.test.value === opName) {
      hits.push({ call: `case '${opName}'`, line: node.test.loc.start.line, fn: fnStack.length ? fnStack[fnStack.length - 1] : '<module>', caseLabel: opName });
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc') continue;
      const child = node[key];
      if (Array.isArray(child)) { for (const c of child) if (c && typeof c.type === 'string') visit(c, node); } else if (child && typeof child.type === 'string') visit(child, node);
    }
    if (pushed) fnStack.pop();
    if (casePushed) caseStack.pop();
  }
  visit(ast, null);
  return { functions, hits };
}

function analyze(sources, config) {
  const violations = [];
  const scans = new Map();
  for (const [rel, text] of sources) {
    try { scans.set(rel, scanFile(text, config)); } catch (err) {
      violations.push(`${rel}: cannot parse (${err.message})`);
    }
  }
  const used = new Set();
  for (const [rel, scan] of scans) {
    for (const hit of scan.hits) {
      const idx = config.anchors.findIndex((a) => a.file === rel && a.function === hit.fn && (!a.case || a.case === hit.caseLabel));
      if (idx === -1) {
        violations.push(`${rel}:${hit.line}: ${hit.call} in ${hit.fn}() is outside every routing-authority anchor -- an automatic pick must read the stored fallback list (getFallbackRoutes), not enumerate provider rows; add a {file, function, reason} anchor only for an admin listing or explicit-pin resolver`);
      } else used.add(idx);
    }
  }
  config.anchors.forEach((a, idx) => {
    const label = `anchor {file: ${a.file}, function: ${a.function}${a.case ? `, case: ${a.case}` : ''}}`;
    if (!a.reason || !String(a.reason).trim()) violations.push(`${label}: missing reason`);
    const scan = scans.get(a.file);
    if (!sources.has(a.file)) violations.push(`${label}: MISSING ANCHOR -- file no longer exists`);
    else if (scan && !scan.functions.has(a.function)) violations.push(`${label}: MISSING ANCHOR -- function no longer exists (renamed or deleted; update the config in the same commit)`);
    else if (scan && !used.has(idx)) violations.push(`${label}: STALE ANCHOR -- contains no forbidden call any more; remove it so the allowlist cannot stay wide`);
  });
  return { violations, ok: violations.length === 0 };
}

function main() {
  const args = process.argv.slice(2);
  const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
  const config = JSON.parse(fs.readFileSync(path.resolve(opt('--config') || DEFAULT_CONFIG), 'utf8'));
  const root = path.resolve(opt('--root') || REPO_ROOT);
  const sources = collectSources(root, config);
  const result = analyze(sources, config);
  if (!result.ok) {
    console.error('[routing-authority-lint] FAIL');
    for (const v of result.violations) console.error(`  ${v}`);
    process.exit(1);
  }
  console.log(`[routing-authority-lint] OK -- ${sources.size} file(s) scanned, ${config.anchors.length} anchor(s), no automatic enumeration outside them`);
}

if (require.main === module) main();

module.exports = { analyze, collectSources, loadConfig: (p) => JSON.parse(fs.readFileSync(p, 'utf8')), scanFile, DEFAULT_CONFIG, REPO_ROOT };
