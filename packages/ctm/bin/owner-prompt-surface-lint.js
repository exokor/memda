#!/usr/bin/env node
'use strict';

// Owner-prompt-surface lint.
//
// Every "your prompt" surface must ask the ONE origin predicate (public/js/core/message-origin.js)
// before it shows, chooses or counts a user row. This lint is the enforcement: it walks every file under
// `public/js/` and `lib/` with acorn and reports each comparison that PICKED A PROMPT BY ROLE/KIND —
// i.e. a BinaryExpression testing `<x>.role` against the literal `'user'`, or `<x>.kind` against
// `'user_prompt'` — grouped by (file, enclosing function).
//
// It is an allow-list, not a baseline: every site that legitimately needs ALL user rows (a raw
// transcript reader, the predicate itself, a store writer) carries a row in
// lint/owner-prompt-surface.config.json with a one-line reason. A new site that is not listed fails the
// lint — the fix is either to ask messageOrigin/isOwnerPrompt (preferred) or to add a reasoned row.
//
// Why acorn and not grep: the site table names sites by file:line, and `role === 'user'` also
// appears in unrelated code (`payload.role`, tool-result plumbing, provider adapters). A grep cannot
// tell a prompt picker from a protocol check, and it cannot name the enclosing function, which is what
// an allow-list row is keyed on. The walk is syntactic, so a site that moves within its function does
// not churn the config.
//
// Failure mode (documented on purpose): a site reached through an alias (`const k = 'user'`), a
// computed property (`x['role']`), or a helper that takes the comparison as data passes unnoticed.
// Those are rare here, and the rule is stated in terms of the two literal comparisons.
//
// A4 (tools/lib/a4-virtual.js; docs/contributing/split-files.md): a file the codemod split reads as its
// link-VIRTUAL text -- the entry plus the sections moved out of it -- and a section file reads as ''.
// A config row is keyed by (file, function), so without this a site that moved into
// `<entry>/part-NN.js` would be reported under the section's path and the generated `a4Section`
// wrapper's name, neither of which any row can name: the fix belongs to the walk, not to the config
// (the same resolution the sibling lints use: main-thread-lint.js, memory-guard-default-lint.js,
// conversation-provenance-lint.js).
//
// Usage:
//   node bin/owner-prompt-surface-lint.js                 # lint the tree (exit 1 on a new site)
//   node bin/owner-prompt-surface-lint.js --report        # list every site and its allow-list verdict
//   node bin/owner-prompt-surface-lint.js --root DIR --config FILE   # lint another tree (used by tests)

const fs = require('node:fs');
const path = require('node:path');

const acorn = require('acorn');
const { readLintSource } = require('../../../tools/lib/a4-virtual');

const SOURCE_EXTENSIONS = new Set(['.js']);
const ROLE_PROPERTY = 'role';
const ROLE_LITERAL = 'user';
const KIND_PROPERTY = 'kind';
const KIND_LITERAL = 'user_prompt';
const COMPARISON_OPERATORS = new Set(['===', '==', '!==', '!=']);
const TOP_LEVEL_SCOPE = '(top-level)';

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function globRegex(glob) {
  const clean = String(glob).replace(/\\/g, '/');
  let pattern = '';
  for (let index = 0; index < clean.length; index += 1) {
    const char = clean[index];
    if (char === '*' && clean[index + 1] === '*') {
      if (clean[index + 2] === '/') { pattern += '(?:.*/)?'; index += 2; } else { pattern += '.*'; index += 1; }
    } else if (char === '*') {
      pattern += '[^/]*';
    } else if (char === '?') {
      pattern += '[^/]';
    } else {
      pattern += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${pattern}$`);
}

function matchesGlobPath(rel, pattern) {
  const clean = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  if (!clean) return false;
  if (/[*?]/.test(clean)) return globRegex(clean).test(rel);
  return rel === clean || rel.startsWith(`${clean}/`);
}

function listFiles(root, relDir) {
  const abs = path.join(root, relDir);
  let entries;
  try {
    entries = fs.readdirSync(abs, { withFileTypes: true });
  } catch {
    return []; // expected: an optional root (e.g. public/js in a trimmed checkout) that is not present
  }
  const out = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'vendor') continue;
      out.push(...listFiles(root, rel));
    } else if (SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(rel);
    }
  }
  return out;
}

function parse(code) {
  const opts = { ecmaVersion: 'latest', locations: true, allowHashBang: true, allowReturnOutsideFunction: true };
  try {
    return acorn.parse(code, { ...opts, sourceType: 'script' });
  } catch (_scriptError) {
    return acorn.parse(code, { ...opts, sourceType: 'module' }); // expected: a file that only parses as a module
  }
}

function isFunction(node) {
  return !!node && (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression'
    || node.type === 'ArrowFunctionExpression');
}

function childNodes(node) {
  const out = [];
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'type' || key === 'start' || key === 'end' || key === 'parent') continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const item of value) if (item && typeof item.type === 'string') out.push(item);
    } else if (value && typeof value.type === 'string') {
      out.push(value);
    }
  }
  return out;
}

/** The name a function is bound to: its own id, the variable/property it is assigned to, else ''. */
function functionOwnName(node, parent) {
  if (node.id && node.id.name) return node.id.name;
  if (!parent) return '';
  if (parent.type === 'VariableDeclarator' && parent.id && parent.id.name) return parent.id.name;
  if (parent.type === 'Property' && parent.key) {
    if (parent.key.name) return parent.key.name;
    if (parent.key.type === 'Literal') return String(parent.key.value);
  }
  if ((parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition') && parent.key) {
    return parent.key.name || String(parent.key.value || '');
  }
  if (parent.type === 'AssignmentExpression' && parent.left) {
    if (parent.left.name) return parent.left.name;
    if (parent.left.property && parent.left.property.name) return parent.left.property.name;
  }
  return '';
}

function isLiteralString(node, value) {
  return !!node && node.type === 'Literal' && node.value === value;
}

function isMemberProperty(node, property) {
  return !!node && node.type === 'MemberExpression' && !node.computed
    && node.property && (node.property.name === property || node.property.value === property);
}

/**
 * A comparison that picks a prompt row by its stored role/kind, or `null`.
 * `x.role === 'user'` / `'user' === x.role` / `x.kind === 'user_prompt'` and their negations.
 */
function comparisonKind(node) {
  if (!node || node.type !== 'BinaryExpression' || !COMPARISON_OPERATORS.has(node.operator)) return null;
  const pairs = [[node.left, node.right], [node.right, node.left]];
  for (const [member, literal] of pairs) {
    if (isMemberProperty(member, ROLE_PROPERTY) && isLiteralString(literal, ROLE_LITERAL)) {
      return { property: ROLE_PROPERTY, value: ROLE_LITERAL };
    }
    if (isMemberProperty(member, KIND_PROPERTY) && isLiteralString(literal, KIND_LITERAL)) {
      return { property: KIND_PROPERTY, value: KIND_LITERAL };
    }
  }
  return null;
}

/**
 * Every (file, scope, line) site under `code`. Exported for the tests.
 *
 * The scope is the nearest enclosing NAMED function (qualified through any named functions around it),
 * so a comparison inside a `.filter((row) => …)` callback is keyed on the function a reader can find —
 * an unnamed function contributes no name of its own. A file with no named function above the site is
 * `(top-level)`.
 */
function findSitesInSource(code, relFile) {
  const ast = parse(code);
  const sites = [];
  const walk = (node, parent, scopeNames) => {
    let nextScope = scopeNames;
    if (isFunction(node)) {
      const own = functionOwnName(node, parent);
      if (own) nextScope = [...scopeNames, own];
    }
    const comparison = comparisonKind(node);
    if (comparison) {
      sites.push({
        file: relFile,
        scope: scopeNames.length ? scopeNames.join('.') : TOP_LEVEL_SCOPE,
        line: node.loc ? node.loc.start.line : 0,
        detail: `.${comparison.property} ${node.operator} '${comparison.value}'`,
      });
    }
    for (const child of childNodes(node)) walk(child, node, nextScope);
  };
  walk(ast, null, []);
  return sites;
}

function siteKey(site) {
  return `${site.file}::${site.scope}`;
}

/** Sites whose (file, scope) carries no allow-list row. */
function checkSites(sites, config) {
  const allowed = new Set((config?.allow || []).map((row) => `${row.file}::${row.scope}`));
  return sites.filter((site) => !allowed.has(siteKey(site)));
}

function allowedRowsFor(config, site) {
  return (config?.allow || []).find((row) => `${row.file}::${row.scope}` === siteKey(site)) || null;
}

function collectSites({ root, config }) {
  const files = [];
  for (const relRoot of config.roots || ['lib', 'public/js']) {
    files.push(...listFiles(root, relRoot));
  }
  const excluded = config.exclude || [];
  const sites = [];
  for (const rel of files) {
    if (excluded.some((pattern) => matchesGlobPath(rel, pattern))) continue;
    let code;
    try {
      code = readLintSource(path.join(root, rel));
    } catch (error) {
      if (error && error.code === 'ENOENT') continue; // HANDLE: a path that vanished between listing and reading
      throw new Error(`failed to read ${rel}: ${error.message}`); // REPORT: a broken split entry is a defect, never a skip
    }
    let found;
    try {
      found = findSitesInSource(code, rel);
    } catch (error) {
      throw new Error(`failed to parse ${rel}: ${error.message}`);
    }
    sites.push(...found);
  }
  return sites;
}

/**
 * The whole CLI as a function of (args, io): `run` is what `main` calls with the real streams and what
 * tests call in-process (the failure path is the same code either way). Returns the exit status.
 */
function run(args, io) {
  const out = io || { stdout: (text) => process.stdout.write(text), stderr: (text) => process.stderr.write(text) };
  const here = path.resolve(__dirname, '..');
  const root = path.resolve(option(args, '--root') || here);
  const configPath = path.resolve(option(args, '--config') || path.join(here, 'lint/owner-prompt-surface.config.json'));
  const config = readJson(configPath);
  const sites = collectSites({ root, config });

  if (args.includes('--report')) {
    out.stdout(`[owner-prompt-surface-lint] ${sites.length} site(s) in ${config.roots.join(', ')}\n`);
    for (const site of sites) {
      const row = allowedRowsFor(config, site);
      out.stdout(`  ${site.file}:${site.line} ${site.scope} ${site.detail} — ${row ? `allow: ${row.reason}` : 'NOT ALLOWED'}\n`);
    }
    return 0;
  }

  const failures = checkSites(sites, config);
  if (failures.length) {
    out.stderr('[owner-prompt-surface-lint] failed\n');
    for (const site of failures) {
      out.stderr(`  - ${site.file}:${site.line} ${site.detail} in ${site.scope} — a "your prompt" surface must ask\n`
        + '    public/js/core/message-origin.js (isOwnerPrompt / messageOrigin), or carry a reasoned row in\n'
        + '    lint/owner-prompt-surface.config.json\n');
    }
    return 1;
  }
  out.stdout(`[owner-prompt-surface-lint] ok (${sites.length} site(s), all allow-listed)\n`);
  return 0;
}

function main() {
  process.exitCode = run(process.argv.slice(2));
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[owner-prompt-surface-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  run,
  findSitesInSource,
  checkSites,
  collectSites,
  matchesGlobPath,
  comparisonKind,
  siteKey,
};
