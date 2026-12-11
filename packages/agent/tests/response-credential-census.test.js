'use strict';

// Response-field credential census (layer 1) — Memda.
//
// The auth matrix records who may call a route, not what it RETURNS, so a handler can leak raw
// provider credentials in its response body without any auth check catching it. This census is that
// guard, on this side of the house: it AST-walks every HTTP handler source of this project, finds
// every call that writes a JSON response body, collects the property keys of the object it writes,
// and fails on any credential-named key whose value is not provably not a credential — unless the
// site is on the REVIEWED allow-list below with a written reason.
//
// It never executes a handler, binds a port or reads the brain: the only inputs are source TEXT.
// Split modules are read through tools/logical-source.js's manifest index (the composed logical
// source), so a re-split never drops a file from the scan.
//
// WHAT THIS CENSUS STILL CANNOT SEE (the gap is a property of reading source, not a TODO):
//   - streamed `res.write` chunks;
//   - Server-Sent Events;
//   - WebSocket frames;
//   - file downloads or other non-JSON bodies;
//   - a payload produced by a call (this pass does not open helper bodies);
//   - an identifier value resolved beyond one level or across files;
//   - a credential under a neutral key name (tests/response-credential-taint.test.js covers that,
//     for the setup / providers / model-admin groups only).
//
// The last tests in this file are the ESCAPE CHECK: they scan every other server source of this
// project for a response writer and fail on any that is not in the scanned trees above, so a new
// directory cannot quietly start serving HTTP outside the census.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');
const { loadManifestIndex, readLogicalSource } = require('../../../tools/logical-source.js');
const { responseWriterCalls } = require('./helpers/credential-census-scan.js');

const MEMDA_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(MEMDA_ROOT, '../..');

// ---------------------------------------------------------------------------------------------
// Response writers: every project-local call shape that writes a JSON response body.
// ---------------------------------------------------------------------------------------------

const WRITER_HELPERS = [
  // `res.end(JSON.stringify(X))` — the raw shape (many handlers).
  { name: 'res.end(JSON.stringify(…))', definedIn: '(inline)' },
  // http/api-utils.js:3 — `jsonResponse(res, data, status = 200)` (payload is the SECOND argument).
  { name: 'jsonResponse', definedIn: 'http/api-utils.js' },
  // http/model-admin-shared.js:20 — `jsonResponse(res, status, data)` (payload is the third).
  { name: '_jsonResponse', definedIn: 'http/sync-api.js' },
  { name: 'sendJson', definedIn: 'http/github-api.js' },
  { name: 'sendError', definedIn: 'http/github-api.js' },
  { name: 'json', definedIn: 'http/plugin-routes.js' },
  { name: '_send', definedIn: 'http/population-read-api.js' },
  { name: 'respondWithApiRead', definedIn: 'api-memda.js' },
  { name: 'send413', definedIn: 'http/api-utils.js' },
  { name: 'sendOnce', definedIn: 'http/model-proxy-providers.js' },
  { name: 'sendJsonError', definedIn: 'http/coding-api.js' },
];

const WRITER_NAMES = [
  'json', 'jsonResponse', '_jsonResponse', 'sendJson', 'sendError', '_send',
  'respondWithApiRead', 'send413', 'sendOnce', 'sendJsonError',
];

const WRITER_NAME = new RegExp(`^(?:${WRITER_NAMES.join('|')})$`);

// A key name that can carry a credential.
const CREDENTIAL_KEY = /^(api_?key|apikey|.*_?token|.*secret.*|password|passwd|private_?key|client_secret|.*headers?_b64|authorization|bearer|cookie|session_?key|refresh|credential)$/i;
// Obvious non-secrets by name.
const NON_SECRET_KEY = [
  /_(masked|set|present|source|id|count|expires_at|label)$/i,
  /Masked$/,
  /^has_/,
  /^token_type$/i,
];

function isCredentialKey(key) {
  if (typeof key !== 'string') return false;
  if (!CREDENTIAL_KEY.test(key)) return false;
  return !NON_SECRET_KEY.some((re) => re.test(key));
}

// ---------------------------------------------------------------------------------------------
// AST helpers.
// ---------------------------------------------------------------------------------------------

function isStatusLike(node) {
  if (!node) return false;
  if (node.type === 'Literal') return typeof node.value === 'number' && Number.isInteger(node.value);
  if (node.type === 'Identifier') return /^(status|statusCode|status_code|code)$/i.test(node.name);
  if (node.type === 'AssignmentPattern') return isStatusLike(node.left);
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') {
    return /^(status|statusCode|code)$/i.test(node.property.name);
  }
  return false;
}

function isResponseObject(node) {
  if (!node) return false;
  if (node.type === 'Identifier') return /^(res|response|_res|resp)$/i.test(node.name);
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') {
    return /^(res|response)$/i.test(node.property.name);
  }
  return false;
}

function calleeName(callee) {
  if (!callee) return null;
  if (callee.type === 'Identifier') return callee.name;
  if (callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier') return callee.property.name;
  return null;
}

// The payload argument of a response-writing call, or null when the call is not one.
function writerPayload(node) {
  const callee = node.callee;
  const name = calleeName(callee);
  const args = node.arguments || [];
  if (callee.type === 'MemberExpression' && name === 'end' && isResponseObject(callee.object)) {
    const first = args[0];
    if (first && first.type === 'CallExpression' && calleeName(first.callee) === 'stringify'
      && first.callee.type === 'MemberExpression'
      && first.callee.object.type === 'Identifier' && first.callee.object.name === 'JSON') {
      return first.arguments[0] || null;
    }
    return null;
  }
  if (!name || !WRITER_NAME.test(name)) return null;
  const resIndex = args.findIndex((arg) => isResponseObject(arg));
  let rest = args.slice(resIndex >= 0 ? resIndex + 1 : 0);
  if (rest.length === 0) rest = args;
  if (rest.length === 0) return null;
  if (isStatusLike(rest[0]) && rest.length > 1) return rest[1];
  return rest[0];
}

// Every property key an object literal (and the object literals nested inside it, and the object
// literals of any array inside it) writes, with the value node of each.
function collectProperties(objectNode, out, prefix, state) {
  if (!objectNode || objectNode.type !== 'ObjectExpression') return;
  for (const property of objectNode.properties) {
    if (property.type === 'SpreadElement') continue;
    if (property.type !== 'Property' || property.computed) continue;
    let key = null;
    if (property.key.type === 'Identifier') key = property.key.name;
    else if (property.key.type === 'Literal') key = String(property.key.value);
    else if (property.key.type === 'TemplateLiteral' && property.key.expressions.length === 0) key = property.key.quasis[0].value.cooked;
    if (key === null) continue;
    const full = prefix ? `${prefix}.${key}` : key;
    out.push({ key, path: full, value: property.value });
    collectNested(property.value, out, full, state);
  }
}

function collectNested(node, out, prefix, state) {
  if (!node) return;
  if (node.type === 'ObjectExpression') { collectProperties(node, out, prefix, state); return; }
  if (node.type === 'ArrayExpression') {
    for (const element of node.elements) {
      if (element && element.type === 'ObjectExpression') collectProperties(element, out, prefix, state);
      else if (element) collectNested(element, out, prefix, state);
    }
    return;
  }
  if (node.type === 'ConditionalExpression') {
    collectNested(node.consequent, out, prefix, state);
    collectNested(node.alternate, out, prefix, state);
    return;
  }
  if (node.type === 'LogicalExpression' && (node.operator === '||' || node.operator === '??')) {
    collectNested(node.left, out, prefix, state);
    collectNested(node.right, out, prefix, state);
    return;
  }
  // A nested value that is an identifier is followed one level (once per name), so an object a
  // helper built and handed back still reads as part of the response body.
  if (node.type === 'Identifier' && state && state.resolve && !state.seen.has(node.name)) {
    state.seen.add(node.name);
    const entry = state.resolve(node.name, state.siteScope);
    if (entry) {
      for (const init of entry.initialisers) collectProperties(init, out, prefix, state);
      for (const assignment of entry.assignments) {
        const full = prefix ? `${prefix}.${assignment.property}` : assignment.property;
        out.push({ key: assignment.property, path: full, value: assignment.value });
      }
    }
  }
}

// A value that is provably not a credential.
function valueIsProvablySafe(node) {
  if (!node) return true;
  switch (node.type) {
    case 'Literal':
      if (typeof node.value === 'number' || typeof node.value === 'boolean' || node.value === null) return true;
      if (typeof node.value === 'string') return node.value.length < 20;
      return false;
    case 'Identifier':
      return node.name === 'DETECTED_CREDENTIAL_TOKEN';
    case 'UnaryExpression':
      return valueIsProvablySafe(node.argument);
    case 'CallExpression':
      return /mask/i.test(calleeName(node.callee) || '');
    case 'ConditionalExpression':
      return valueIsProvablySafe(node.consequent) && valueIsProvablySafe(node.alternate);
    case 'LogicalExpression':
      return (node.operator === '||' || node.operator === '??')
        && valueIsProvablySafe(node.left) && valueIsProvablySafe(node.right);
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Source scan.
// ---------------------------------------------------------------------------------------------

function parse(source, rel) {
  try {
    return acorn.parse(source, {
      ecmaVersion: 'latest', sourceType: 'script', locations: true, allowHashBang: true, allowReturnOutsideFunction: true,
    });
  } catch (error) {
    throw new Error(`acorn failed to parse ${rel}: ${error.message}`);
  }
}

function newScope(parent) { return { parent, bindings: new Map() }; }

function lookupBinding(scope, name) {
  for (let current = scope; current; current = current.parent) {
    if (current.bindings.has(name)) return current.bindings.get(name);
  }
  return null;
}

// One assignment (`X.prop = value`) as a collected property, folding in the object literal an
// object-valued assignment carries.
function pushAssignment(assignment, out, prefix, state) {
  const full = prefix ? `${prefix}.${assignment.property}` : assignment.property;
  out.push({ key: assignment.property, path: full, value: assignment.value });
  collectProperties(assignment.value, out, full, state);
}

function functionNameOf(node, parents) {
  if (node.type === 'FunctionDeclaration' && node.id) return node.id.name;
  if (node.type === 'FunctionExpression' && node.id) return node.id.name;
  const parent = parents.get(node);
  if (parent) {
    if (parent.type === 'VariableDeclarator' && parent.id && parent.id.name) return parent.id.name;
    if (parent.type === 'Property' && parent.key) return parent.key.name || String(parent.key.value);
    if (parent.type === 'MethodDefinition' && parent.key) return parent.key.name;
    if (parent.type === 'AssignmentExpression' && parent.left) {
      return parent.left.name || (parent.left.property && parent.left.property.name) || null;
    }
  }
  return null;
}

// The response-writing calls of one source text: `{writers, findings}`.
function scanSource(source, rel) {
  const ast = parse(source, rel);
  const parents = new WeakMap();
  const sites = [];
  // Every declaration of a name in the file, and every `X.prop = …` assignment on it: the FALLBACK
  // resolution for a payload identifier whose object is built in a helper the writer call sits
  // outside of (http/model-proxy-providers.js:1_exportRowFor -> jsonResponse(res, exported, 200)).
  const fileIndex = new Map();
  const indexOf = (name) => {
    if (!fileIndex.has(name)) fileIndex.set(name, { initialisers: [], assignments: [] });
    return fileIndex.get(name);
  };
  let writers = 0;
  // Resolve a name to the object literals it is built from: the binding the call site can see, plus
  // the name's declarations anywhere in the file, so an object a helper builds (`const x = {…};
  // x.api_key = k; return x;`) and hands back is still read as part of the response body.
  const resolve = (name, scope) => {
    const local = lookupBinding(scope, name);
    const file = fileIndex.get(name);
    if (!local && !file) return null;
    return {
      initialisers: [...(file ? file.initialisers : []), ...(local ? [local.init] : [])]
        .filter((node) => node && node.type === 'ObjectExpression'),
      assignments: [...(file ? file.assignments : []), ...(local ? local.assignments : [])],
    };
  };

  (function visit(node, parent, scope) {
    if (!node || typeof node !== 'object') return;
    parents.set(node, parent);
    let current = scope;
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression'
      || node.type === 'BlockStatement' || node.type === 'CatchClause' || node.type === 'ForStatement'
      || node.type === 'ForOfStatement' || node.type === 'ForInStatement') {
      current = newScope(scope);
    }

    if (node.type === 'VariableDeclarator' && node.id && node.id.type === 'Identifier') {
      current.bindings.set(node.id.name, { init: node.init || null, assignments: [] });
      indexOf(node.id.name).initialisers.push(node.init || null);
    } else if (node.type === 'AssignmentExpression' && node.left) {
      if (node.left.type === 'Identifier') {
        const binding = lookupBinding(current, node.left.name);
        if (binding) binding.init = node.right;
        else current.bindings.set(node.left.name, { init: node.right, assignments: [] });
        indexOf(node.left.name).initialisers.push(node.right);
      } else if (node.left.type === 'MemberExpression' && !node.left.computed
        && node.left.object.type === 'Identifier') {
        const binding = lookupBinding(current, node.left.object.name);
        if (binding) binding.assignments.push({ property: node.left.property.name, value: node.right });
        indexOf(node.left.object.name).assignments.push({ property: node.left.property.name, value: node.right });
      }
    }

    if (node.type === 'CallExpression') {
      const payload = writerPayload(node);
      if (payload) sites.push({ node, payload, scope: current });
    }

    for (const key in node) {
      if (key === 'loc' || key === 'range') continue;
      const value = node[key];
      if (value && typeof value === 'object') {
        if (Array.isArray(value)) {
          for (const child of value) if (child && typeof child === 'object' && child.type) visit(child, node, current);
        } else if (value.type) visit(value, node, current);
      }
    }
  })(ast, null, newScope(null));

  const findings = [];
  for (const site of sites) {
    writers += 1;
    const properties = [];
    const payload = site.payload;
    const state = { resolve: (name) => resolve(name, site.scope), seen: new Set() };
    if (payload.type === 'Identifier') {
      const entry = resolve(payload.name, site.scope);
      if (!entry) continue;
      for (const init of entry.initialisers) collectProperties(init, properties, '', state);
      for (const assignment of entry.assignments) pushAssignment(assignment, properties, '', state);
    } else if (payload.type === 'ObjectExpression') {
      collectProperties(payload, properties, '', state);
    } else if (payload.type === 'ConditionalExpression' || payload.type === 'LogicalExpression') {
      collectNested(payload, properties, '', state);
    } else {
      continue;
    }
    let owner = site.node;
    let fn = null;
    while (owner && !fn) {
      const name = functionNameOf(owner, parents);
      if (name) fn = name;
      owner = parents.get(owner);
    }
    for (const property of properties) {
      if (!isCredentialKey(property.key)) continue;
      findings.push({
        file: rel,
        key: property.key,
        path: property.path,
        fn: fn || '<module>',
        line: site.node.loc.start.line,
        valueText: source.slice(property.value.start, property.value.end).replace(/\s+/g, ' ').slice(0, 100),
        safe: valueIsProvablySafe(property.value),
      });
    }
  }
  const seen = new Set();
  return {
    writers,
    findings: findings.filter((finding) => {
      const key = `${finding.file}#${finding.path}@${finding.fn}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  };
}

// ---------------------------------------------------------------------------------------------
// Scope: the HTTP handler sources of this project — every product source file that can write a
// response, minus the trees OUTSIDE_SCANNED below accounts for.
//
// Layer 1 used to scan `http/**/*.js`, `api-memda.js` and `server.js` only; the escape check found
// the mcp-gateway's own loopback server, the telemetry/process clients and the isolated-http helper
// outside that list, so the tree list below is now the whole product source (http/, lib/, workers/,
// runtime/, tools/, routing/, …). Reading it as one list is the point: a new directory either lands
// inside a scanned tree or fails the escape check.
// ---------------------------------------------------------------------------------------------

const MEMDA_SOURCE_EXCLUDES = [
  'tests/', 'tests-integration/', 'tests-e2e/', 'tests-slow/', 'public/', 'node_modules/', 'docs/',
  'skills/', 'eval/', 'scripts/', 'runtime/fixtures/',
];

function walkJs(dir, out) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJs(abs, out);
    else if (entry.name.endsWith('.js')) out.push(abs);
  }
  return out;
}

function manifestOwnerIndex() {
  const owner = new Map();
  for (const manifest of loadManifestIndex(REPO_ROOT).values()) {
    for (const file of manifest.files) owner.set(file, manifest);
  }
  return owner;
}

const repoRel = (abs) => path.relative(REPO_ROOT, abs).split(path.sep).join('/');

function projectSourceFiles(excludes) {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const abs = path.join(dir, entry.name);
      const projectRelative = path.relative(MEMDA_ROOT, abs).split(path.sep).join('/');
      if (excludes.some((prefix) => `${projectRelative}/`.startsWith(prefix))) continue;
      if (entry.isDirectory()) walk(abs);
      else if (entry.name.endsWith('.js')) files.push(abs);
    }
  };
  walk(MEMDA_ROOT);
  return files;
}

function scopeEntries() {
  const candidates = projectSourceFiles(MEMDA_SOURCE_EXCLUDES);
  const owners = manifestOwnerIndex();
  const entries = new Map();
  for (const absolute of [...candidates].sort()) {
    const rel = repoRel(absolute);
    const manifest = owners.get(rel);
    // A split module is read as its composed logical source, never through today's part names.
    const entryRel = manifest ? manifest.entry : rel;
    if (entries.has(entryRel)) continue;
    entries.set(entryRel, {
      rel: entryRel,
      projectRel: path.relative(MEMDA_ROOT, path.join(REPO_ROOT, entryRel)).split(path.sep).join('/'),
      source: manifest ? readLogicalSource(entryRel, { root: REPO_ROOT }) : fs.readFileSync(path.join(REPO_ROOT, entryRel), 'utf8'),
    });
  }
  return [...entries.values()].sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

// Reading every product source file is not free, and four tests want the same answer: scan once.
let scanned = null;
function scanProject() {
  if (scanned) return scanned;
  const sources = scopeEntries();
  const findings = [];
  let writers = 0;
  for (const entry of sources) {
    const result = scanSource(entry.source, entry.projectRel);
    writers += result.writers;
    findings.push(...result.findings);
  }
  scanned = { sources, writers, findings };
  return scanned;
}

// ---------------------------------------------------------------------------------------------
// REVIEWED: sites on the allow-list, keyed `<file>#<key>@<enclosing function>` (no line numbers),
// each with the reason it is not a credential leak and the exact gate that confines it. A real
// credential reaching a response is never added here.
// ---------------------------------------------------------------------------------------------

const REVIEWED = {
  // A CAPABILITY FLAG, not the secret: `hasClientSecret` is `gwsProfiles.some(p => p.hasClientSecret)`
  // (http/gws-api.js:55-57), a boolean the settings page renders as connected/not.
  'http/gws-api.js#hasClientSecret@handleGwsApi':
    'boolean capability flag (gws-api.js:55-57 `some(p => p.hasClientSecret)`), never the secret value',
  // The one leaf that ships a provider key: refused unless isLoopbackRequest(req)
  // (http/model-proxy-providers.js:227-229), so only the hub reading its own box over loopback
  // receives it; every failure reply is a constant.
  'http/model-proxy-providers.js#api_key@handleProviderExport':
    'loopbackOnly: refused unless isLoopbackRequest(req) (model-proxy-providers.js:227-229); the hub copy leg reads its own row',
  // The anonymous telemetry install token is minted by this very call (`crypto.randomBytes(32)`,
  // http/telemetry-api.js:281) and returned once to the caller that registered; the row stores
  // token_hash only (:284-296), and the comment above the response says the same.
  'http/telemetry-api.js#token@handleTelemetryApi':
    'install token minted for THIS registration and returned once (telemetry-api.js:281-297); row stores token_hash only',
};

const reviewKey = (finding) => `${finding.file}#${finding.key}@${finding.fn}`;

// ---------------------------------------------------------------------------------------------
// OUTSIDE_SCANNED: a tree the scan above does NOT read, keyed `<projectRel>` for one file or
// `<projectRel>/` for a whole directory, each with the reason it cannot carry a credential-bearing
// response. An entry must be ≥40 characters and name WHY (not just "test"); a stale row fails, like
// REVIEWED. Trees that DO serve HTTP responses belong in the scanned set, not here.
// ---------------------------------------------------------------------------------------------

const OUTSIDE_SCANNED = {
  'eval/': 'evaluation fixtures and scored sample projects: throwaway apps the evaluator copies into a temp world, never mounted by the Memda server',
  'runtime/fixtures/': 'sample apps the evaluator copies into a throwaway world and scores; never mounted by the Memda server',
};

// ---------------------------------------------------------------------------------------------
// The escape check: every OTHER server source of this project — everything under packages/agent/ except
// tests*/, public/, node_modules/, docs/ and skills/ (a skill is agent prompt text, not a route).
// ---------------------------------------------------------------------------------------------

const ESCAPE_EXCLUDES = ['tests/', 'tests-integration/', 'tests-e2e/', 'tests-slow/', 'public/', 'node_modules/', 'docs/', 'skills/'];

// The project's own directory name, read from the tree rather than spelled (tools/layout-literal-lint.js
// refuses a test that writes its own layout as a literal).
const PROJECT_PREFIX = `${repoRel(MEMDA_ROOT)}/`;
const projectRel = (repoRelative) => repoRelative.slice(PROJECT_PREFIX.length);

let escape = null;
// `[{file, writers}]` — every unit outside the scanned trees that writes a response body.
function escapeScan() {
  if (escape) return escape;
  const scannedSet = new Set(scanProject().sources.map((entry) => entry.rel));
  const owners = manifestOwnerIndex();
  const isWriterName = (name) => WRITER_NAME.test(name);
  const outside = new Map();
  for (const absolute of projectSourceFiles(ESCAPE_EXCLUDES)) {
    const rel = repoRel(absolute);
    const manifest = owners.get(rel);
    const unitRel = manifest ? manifest.entry : rel;
    if (scannedSet.has(unitRel) || outside.has(unitRel)) continue;
    const source = manifest ? readLogicalSource(unitRel, { root: REPO_ROOT }) : fs.readFileSync(path.join(REPO_ROOT, unitRel), 'utf8');
    const calls = responseWriterCalls(source, unitRel, isWriterName);
    if (calls.length > 0) outside.set(unitRel, calls.length);
  }
  escape = [...outside.entries()]
    .map(([file, writers]) => ({ file: projectRel(file), writers }))
    .sort((a, b) => (a.file < b.file ? -1 : 1));
  return escape;
}

function coveredByOutsideScanned(file) {
  return Object.keys(OUTSIDE_SCANNED).some((key) => (key.endsWith('/') ? file.startsWith(key) : file === key));
}

// `node tests/response-credential-census.test.js` prints the census (used to re-triage REVIEWED);
// under a test runner it is inert.
function report() {
  const result = scanProject();
  console.log(`sources=${result.sources.length} writers=${result.writers} findings=${result.findings.length}`);
  for (const finding of result.findings) {
    console.log(`${finding.safe ? 'SAFE' : 'REVIEW'} ${reviewKey(finding)} :${finding.line} :: ${finding.valueText}`);
  }
  console.log(`outside_writer_units=${escapeScan().length}`);
  for (const entry of escapeScan()) {
    console.log(`${coveredByOutsideScanned(entry.file) ? 'LISTED' : 'UNLISTED'} ${entry.file} writers=${entry.writers}`);
  }
}
if (require.main === module) report();

// ---------------------------------------------------------------------------------------------

test('the scan sees the HTTP handler surface (sanity floor)', () => {
  const result = scanProject();
  assert.ok(result.sources.length > 40, `expected the HTTP handler sources to be enumerated, got ${result.sources.length}`);
  assert.ok(result.writers > 500, `expected the response writers to be recognised, got ${result.writers}`);
});

test('the scanner flags a planted credential field', () => {
  const planted = 'function handler(res, key) { res.end(JSON.stringify({ api_key: key })); }';
  const { writers, findings } = scanSource(planted, 'planted.js');
  assert.equal(writers, 1, 'the planted response writer was not recognised');
  assert.deepEqual(findings.map((f) => f.path), ['api_key']);
  assert.equal(findings[0].safe, false);
});

test('no HTTP response carries a credential-named field outside REVIEWED', () => {
  const findings = scanProject().findings.filter((finding) => !finding.safe);
  const unreviewed = findings.filter((finding) => !(reviewKey(finding) in REVIEWED))
    .map((finding) => `${reviewKey(finding)}:${finding.line} = ${finding.valueText}`);
  assert.deepEqual(unreviewed, [], `response bodies carrying a credential-named field: ${unreviewed.join(' | ')}`);
});

test('every REVIEWED entry still matches a finding (no stale allow-list rows)', () => {
  const found = new Set(scanProject().findings.filter((finding) => !finding.safe).map(reviewKey));
  const stale = Object.keys(REVIEWED).filter((key) => !found.has(key));
  assert.deepEqual(stale, [], `REVIEWED entries with no matching finding: ${stale.join(' | ')}`);
});

test('the escape predicate counts a response writer and not a client call', () => {
  const isWriterName = (name) => WRITER_NAME.test(name);
  assert.equal(responseWriterCalls('function h(res) { res.end(JSON.stringify({ ok: 1 })); }', 'x.js', isWriterName).length, 1,
    'the raw res.end(JSON.stringify(…)) shape must count');
  assert.equal(responseWriterCalls('client.json({ ok: 1 });', 'x.js', isWriterName).length, 0,
    'a writer NAME on a non-response receiver must not count');
  assert.equal(responseWriterCalls('function h(res, body) { res.end(body); }', 'x.js', isWriterName).length, 0,
    'a non-JSON body must not count (layer 1 does not read those either)');
});

test('no JSON response writer exists outside the scanned trees', () => {
  const unlisted = escapeScan().filter((entry) => !coveredByOutsideScanned(entry.file))
    .map((entry) => `${entry.file} (${entry.writers} writer${entry.writers === 1 ? '' : 's'})`);
  assert.deepEqual(unlisted, [],
    `response writers outside the censused trees and not on OUTSIDE_SCANNED: ${unlisted.join(' | ')}`);
});

test('every OUTSIDE_SCANNED entry still matches an outside writer (no stale rows)', () => {
  const covers = (key, file) => (key.endsWith('/') ? file.startsWith(key) : file === key);
  const outside = escapeScan().map((entry) => entry.file);
  // A row names a TREE of this project. What the pin is for: a row that outlived its tree because the
  // code it excused moved INTO the censused trees, which is why the two conditions are read together. A
  // tree this checkout does not carry is a different thing, not a stale row -- the OSS export ships the
  // evaluator's sample apps under `runtime/fixtures/**` (a row of their own) and keeps only the
  // evaluator's own modules under `eval/`, so `eval/` writes no response there and excuses nothing. A
  // row whose tree is censused, or whose tree this checkout still writes responses from, is unaffected.
  const censused = new Set(scanProject().sources.map((entry) => projectRel(entry.rel)));
  const stale = Object.keys(OUTSIDE_SCANNED)
    .filter((key) => !outside.some((file) => covers(key, file)) && [...censused].some((file) => covers(key, file)));
  assert.deepEqual(stale, [], `OUTSIDE_SCANNED entries with no outside writer: ${stale.join(' | ')}`);
});

test('every OUTSIDE_SCANNED row says why in ≥40 characters', () => {
  const thin = Object.entries(OUTSIDE_SCANNED).filter(([, reason]) => typeof reason !== 'string' || reason.length < 40)
    .map(([key]) => key);
  assert.deepEqual(thin, [], `OUTSIDE_SCANNED rows whose reason is missing or shorter than 40 characters: ${thin.join(' | ')}`);
});
