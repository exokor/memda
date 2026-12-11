'use strict';

// Completeness of packages/agent/security/auth-matrix.json.
//
// "The census is the test, not a document" — the product coverage census
// design. This test re-derives the LIVE surface and fails on any
// drift in either direction:
//
//   * every HTTP route literal the live dispatch sources match against a request pathname, and
//     every tool the live MCP tool registry exposes, must appear in the matrix (naming the miss);
//   * every matrix entry with no live route/tool behind it must be removed (naming the stale row);
//   * every `auth: "public"` entry carries a non-empty justification.
//
// HTTP route enumeration is by parsing the real dispatch sources (server.js, api-memda.js and
// every packages/agent/http/*.js) for path-matching string literals at test time — NOT a hand-kept grep
// list, and never a literal list copied from the matrix. MCP tools come from the live registry
// (mcp-contract.js, which buildMcpToolRegistry composes), so a new Slack/iMessage/plugin tool
// changes the derived set without editing this test.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const MEMDA_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(MEMDA_ROOT, '../..');
const MATRIX = require('../security/auth-matrix.json');
const { PUBLIC_ROUTES } = require('../http/auth');
// The repo's own reader of the splitter's manifest (`lint/split-manifests/<slug>.json`),
// which records the emitted files (state, parts/, init/) of a mechanically split entry.
const { loadManifestIndex, repoRoot } = require('../../../tools/logical-source.js');

// The agent's HTTP namespace (`/api/<brand>`), read off the live public-route table, never
// spelled: it is the BRAND, not the directory (the OSS export moves the directory to
// `packages/agent` and re-spells the brand), and tools/layout-literal-lint.js reads a `packages/agent...`
// literal in a test as a repository-layout spelling. The health route is public in every tree.
const HEALTH_ROUTE = [...PUBLIC_ROUTES].find((route) => /^\/api\/[^/]+\/health$/.test(route));
const AGENT_API = HEALTH_ROUTE.slice(0, -'/health'.length);
const api = (rest) => `${AGENT_API}${rest}`;

// A plugin's tools join the live registry only where that plugin is installed (`plugins/<id>`);
// the OSS export ships no plugins. A matrix entry carrying `plugin` must be live where its plugin
// is installed and is not required elsewhere; every live tool, plugin or not, needs an entry.
function pluginInstalled(id) {
  return fs.existsSync(path.join(REPO_ROOT, 'plugins', id));
}

// ---------------------------------------------------------------------------------------------
// HTTP route enumeration — deterministic source scan of the live dispatch modules.
// ---------------------------------------------------------------------------------------------

// Strip // and /* */ comments while preserving string/template contents, so a path mentioned in
// prose never becomes a route but a path inside a comparison is kept.
function stripComments(source) {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') { while (i < n && source[i] !== '\n') i += 1; continue; }
    if (ch === '/' && next === '*') { i += 2; while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i += 1; i += 2; continue; }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      out += source[i++];
      while (i < n) {
        out += source[i];
        if (source[i] === '\\') { out += source[i + 1] || ''; i += 2; continue; }
        if (source[i] === quote) { i += 1; break; }
        i += 1;
      }
      continue;
    }
    out += source[i++];
  }
  return out;
}

// The split manifests of the tree, keyed by repo-relative entry path. A split file is now a
// GENERATED loader ("// Split entry loader for ... Do not edit by hand") whose statements are
// require()s of its emitted files, so the path literals a request is matched against live in the
// manifest's files — never in the loader. Reading the manifest is how this scan follows a split
// without naming today's parts, and why a FUTURE split (or a new part added to an existing one) is
// scanned instead of silently dropped: the loader-coverage test below fails on a file the manifest
// names but the scan never reads.
function splitManifests() {
  return loadManifestIndex(repoRoot());
}

function crossScopePath(repoRelative) {
  return path.relative(MEMDA_ROOT, path.join(REPO_ROOT, repoRelative));
}

// repo-relative file -> the manifest of the logical module it belongs to (the entry itself and each
// of its emitted files), so a source is expanded from the tree rather than from a hard-coded entry
// spelling.
function manifestOwnerIndex() {
  const owner = new Map();
  for (const manifest of splitManifests().values()) {
    for (const file of manifest.files) owner.set(file, manifest);
  }
  return owner;
}

// Every physical .js file under `dir`, recursively.
function collectJsFiles(dir) {
  const out = [];
  let names;
  try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const name of names) {
    const full = path.join(dir, name.name);
    if (name.isDirectory()) out.push(...collectJsFiles(full));
    else if (name.name.endsWith('.js')) out.push(full);
  }
  return out;
}

// The physical files of one logical dispatch module. A split records its emitted files in
// lint/split-manifests/<slug>.json (the manifest index). A SECTION split keeps them in a
// directory named for the entry (`api-memda.js` -> `api-memda/`), which the loader requires at boot.
// Both are followed, so a split is scanned however it was made — a part carrying routes can never be
// absent from the enumeration just because the splitter that made it writes no manifest.
function logicalEntryFiles(absEntry, owner) {
  const repoRel = path.relative(REPO_ROOT, absEntry);
  const manifest = owner.get(repoRel);
  if (manifest) return manifest.files;
  const sectionDir = absEntry.replace(/\.js$/, '');
  let isDir = false;
  try { isDir = fs.statSync(sectionDir).isDirectory(); } catch { /* expected: a tree with no section dir for this entry */ }
  const files = [repoRel];
  if (isDir) for (const full of collectJsFiles(sectionDir)) files.push(path.relative(REPO_ROOT, full));
  return files;
}

// The scanned dispatch modules: the entry files plus, for a split entry, every file its logical
// module owns (manifest files or A4 section files) — all one logical module, read as its physical
// files.
function dispatchSources() {
  const rel = ['server.js', 'api-memda.js'];
  for (const name of fs.readdirSync(path.join(MEMDA_ROOT, 'http'))) {
    if (name.endsWith('.js')) rel.push(`http/${name}`);
  }
  const owner = manifestOwnerIndex();
  const out = new Set();
  for (const source of rel) {
    for (const file of logicalEntryFiles(path.join(MEMDA_ROOT, source), owner)) out.add(crossScopePath(file));
  }
  return [...out].sort();
}

// A literal becomes a route only when it is compared against a request path (===, !==, ==,
// startsWith/endsWith, or a boolean conjunction on the same expression) — never a bare string.
const MATCH_CONTEXT = /(===|!==|startsWith\(|endsWith\(|==|&&|\|\|)\s*'(\/[A-Za-z0-9_\-./:]*)'/g;

// The same comparison, but with the path spelled as a module constant rather than a quoted literal
// (`const PROVIDER_EXPORT_PATH = '/api/memda/internal/provider-export'` … `url.pathname !==
// PROVIDER_EXPORT_PATH`). A scan that only reads quoted literals is blind to such a route — the
// dispatch source matches the path just as really, so the matrix must own it. Per scanned file we
// bind `const NAME = '<literal>'`, then read an UPPER_SNAKE identifier in the same comparison
// context as the literal it names. Scope stays per file, so two files may reuse a constant name.
const CONST_BINDING = /\bconst\s+([A-Z][A-Z0-9_]*)\s*=\s*'([^'\n]*)'/g;
const MATCH_CONTEXT_CONST = /(===|!==|startsWith\(|endsWith\(|==|&&|\|\|)\s*([A-Z][A-Z0-9_]*)\b/g;

function constPathLiterals(source) {
  const bindings = new Map();
  const re = new RegExp(CONST_BINDING.source, 'g');
  let m;
  while ((m = re.exec(source))) bindings.set(m[1], m[2]);
  return bindings;
}

function methodForLine(line) {
  const m = line.match(/\bm\s*===\s*'(GET|POST|PUT|DELETE|PATCH|OPTIONS)'/)
    || line.match(/req\.method\s*===\s*'(GET|POST|PUT|DELETE|PATCH|OPTIONS)'/);
  return m ? m[1] : '*';
}

function normalizeMethod(methods) {
  const set = [...methods];
  if (set.length === 0 || set.includes('*')) return '*';
  return set.sort().join(',');
}

function liveHttpRoutes() {
  const found = new Map();
  // The method is read off the LINE the match sits on, so a route matched through a constant keeps
  // the same rule as one matched through a literal (`methodForLine` reads only `===`, so a
  // `req.method !== 'GET'` leaf — the shape every /api/memda/internal/* leaf uses — stays `*`,
  // exactly as the existing matrix rows for those leaves are keyed).
  const record = (lit, index, source) => {
    if (!(lit.startsWith('/api/') || lit === '/mcp' || lit === '/healthz')) return;
    const lineStart = source.lastIndexOf('\n', index) + 1;
    let lineEnd = source.indexOf('\n', index);
    if (lineEnd < 0) lineEnd = source.length;
    const line = source.slice(lineStart, lineEnd);
    if (!found.has(lit)) found.set(lit, new Set());
    // Read the method from the `;`-delimited STATEMENT the match sits in, not the whole physical
    // line: two route ifs can be folded onto one line (`... defaults' && m === 'PUT') return ...;
    // if (p === '.../choice/resolve' && m === 'POST') ...`), and the first method literal on the
    // line belongs to the earlier statement, not this route. A method-first statement
    // (`m === 'POST' && p === '/api/x'`) keeps its method, since it is the same statement.
    const stmtStart = line.lastIndexOf(';', index - lineStart) + 1;
    found.get(lit).add(methodForLine(line.slice(stmtStart)));
  };
  for (const rel of dispatchSources()) {
    const source = stripComments(fs.readFileSync(path.join(MEMDA_ROOT, rel), 'utf8'));
    const re = new RegExp(MATCH_CONTEXT.source, 'g');
    let m;
    while ((m = re.exec(source))) record(m[2], m.index, source);
    const bindings = constPathLiterals(source);
    if (bindings.size === 0) continue;
    const reConst = new RegExp(MATCH_CONTEXT_CONST.source, 'g');
    while ((m = reConst.exec(source))) {
      const lit = bindings.get(m[2]);
      if (lit !== undefined) record(lit, m.index, source);
    }
  }
  return [...found.entries()]
    .map(([routePath, methods]) => `${normalizeMethod(methods)} ${routePath}`)
    .sort();
}

function liveMcpToolNames() {
  // The live registry: buildMcpToolRegistry composes base tools + the Slack/iMessage readers,
  // so this list grows with the tool surface, never with this file.
  const contract = require('../mcp-contract.js');
  return contract.MCP_TOOLS.map((tool) => tool.name).sort();
}

// ---------------------------------------------------------------------------------------------

function httpKey(entry) {
  return `${entry.method} ${entry.path}`;
}

function matrixHttpEntries() {
  return MATRIX.entries.filter((e) => e.surface === 'http');
}

function matrixMcpTools() {
  return MATRIX.entries.filter((e) => e.surface === 'mcp').map((e) => e.tool);
}

// The only public HTTP routes; each must be justified.
// Telemetry register is the token mint, so it is public by construction (no install holds a
// credential before it registers).
const EXPECTED_PUBLIC = new Set([api('/health'), api('/feedback/submit'), api('/telemetry/register')]);

test('the matrix is actually reading the live surface (sanity counts)', () => {
  const routes = liveHttpRoutes();
  const tools = liveMcpToolNames();
  assert.ok(routes.length > 150, `expected the live HTTP dispatch sources to enumerate many routes, got ${routes.length}`);
  assert.ok(tools.length > 50, `expected the live MCP registry to enumerate many tools, got ${tools.length}`);
  assert.ok(routes.includes(`GET ${api('/health')}`), `the ${api('/health')} route is missing from the enumeration`);
  assert.ok(tools.includes('memda_context_hint'), 'memda_context_hint is missing from the MCP registry enumeration');
});

// A split entry that this scan reads must have EVERY file its manifest names read too — otherwise a
// part carrying routes could be absent from the enumeration (and from the matrix) with no test
// complaint. Fails naming the loader and the unscanned file.
test('split coverage: every scanned split entry has all of its emitted files scanned', () => {
  const manifests = splitManifests();
  const scanned = new Set(dispatchSources());
  const missing = [];
  for (const [entry, manifest] of manifests) {
    const entryRel = crossScopePath(entry);
    if (!scanned.has(entryRel)) continue; // the loader itself is outside this scan's scope
    for (const file of manifest.files) {
      const rel = crossScopePath(file);
      if (!scanned.has(rel)) missing.push(`${entry} -> ${file}`);
    }
  }
  assert.deepEqual(missing, [], `split entry loader(s) whose emitted files are not scanned: ${missing.join(' | ')}`);
});

test('HTTP: every live route is in the matrix (missing routes are named)', () => {
  const live = new Set(liveHttpRoutes());
  const pinned = new Set(matrixHttpEntries().map(httpKey));
  const missing = [...live].filter((key) => !pinned.has(key));
  assert.deepEqual(missing, [], `live HTTP routes missing from security/auth-matrix.json: ${missing.join(' | ')}`);
});

test('HTTP: every matrix route is live (stale entries are named)', () => {
  const live = new Set(liveHttpRoutes());
  const stale = matrixHttpEntries().map(httpKey).filter((key) => !live.has(key));
  assert.deepEqual(stale, [], `security/auth-matrix.json entries with no live route: ${stale.join(' | ')}`);
});

test('MCP: the matrix covers exactly the live tool registry, both ways', () => {
  const live = new Set(liveMcpToolNames());
  const pinned = new Set(matrixMcpTools());
  const missing = [...live].filter((name) => !pinned.has(name));
  const notInstalled = new Set(MATRIX.entries
    .filter((e) => e.surface === 'mcp' && e.plugin && !pluginInstalled(e.plugin))
    .map((e) => e.tool));
  const stale = [...pinned].filter((name) => !live.has(name) && !notInstalled.has(name));
  assert.deepEqual(missing, [], `live MCP tools missing from security/auth-matrix.json: ${missing.join(' | ')}`);
  assert.deepEqual(stale, [], `security/auth-matrix.json tools with no live registry entry: ${stale.join(' | ')}`);
  // An unmarked plugin tool would read as stale in a tree without that plugin.
  const pluginTools = new Set(require('../lib/plugin-search-fanout').pluginMcpTools().map((tool) => tool.name));
  const unmarked = MATRIX.entries
    .filter((e) => e.surface === 'mcp' && pluginTools.has(e.tool) && !e.plugin)
    .map((e) => e.tool);
  assert.deepEqual(unmarked, [], `plugin-provided MCP tools need a "plugin" field in security/auth-matrix.json: ${unmarked.join(' | ')}`);
});

test('every matrix entry carries a valid auth class, csrf class and revoked-credential policy', () => {
  const AUTH = new Set(['public', 'bearer', 'local-or-bearer', 'loopback-internal-proof', 'webhook-secret', 'telemetry-secret', 'mcp-session']);
  const CSRF = new Set(['origin-check', 'token', 'n/a']);
  for (const entry of MATRIX.entries) {
    assert.ok(entry.surface === 'http' || entry.surface === 'mcp', `unknown surface: ${JSON.stringify(entry)}`);
    assert.ok(AUTH.has(entry.auth), `invalid auth class ${entry.auth} on ${JSON.stringify(entry)}`);
    assert.ok(CSRF.has(entry.csrf), `invalid csrf class ${entry.csrf} on ${JSON.stringify(entry)}`);
    assert.equal(entry.revokedCredential, 'refuse', `revokedCredential must be "refuse" on ${JSON.stringify(entry)}`);
    if (entry.surface === 'http') assert.ok(entry.path && entry.method, `http entry needs path+method: ${JSON.stringify(entry)}`);
    if (entry.surface === 'mcp') assert.equal(entry.auth, 'mcp-session', `mcp entry must be mcp-session: ${JSON.stringify(entry)}`);
  }
});

// The on-box internal routes state their REAL protection: each handler serves only a loopback
// peer (isLoopbackRequest) that ALSO carries the internal-caller proof token (hasInternalCallerProof);
// a bearer alone is refused 403. None does an origin check (the listener's rejectInvalidOriginRequest
// refuses only a MALFORMED Origin, never a cross-site one), so no row may claim one.
const LOOPBACK_PROOF_ROUTES = [
  { label: 'kv-pool', paths: (p) => p === api('/kv') || p.startsWith(`${api('/kv')}/`), source: ['http', 'kv-pool-api.js'] },
  { label: 'pool-credentials', paths: (p) => p.startsWith(api('/pool-credentials/')), source: ['http', 'pool-credentials-api.js'] },
  { label: 'brain-op', paths: (p) => p === api('/internal/brain-op'), source: ['api-memda.js'] },
  { label: 'delegate-defaults', paths: (p) => p === api('/internal/delegate-defaults'), source: ['http', 'model-proxy-providers.js'] },
  { label: 'model-proxy-providers', paths: (p) => p === api('/internal/model-proxy-providers'), source: ['http', 'model-proxy-providers.js'] },
];
for (const route of LOOPBACK_PROOF_ROUTES) {
  test(`the ${route.label} rows record loopback + internal-caller proof, not bearer/origin-check`, () => {
    const rows = matrixHttpEntries().filter((e) => route.paths(e.path));
    assert.ok(rows.length > 0, `no matrix rows for ${route.label}`);
    for (const entry of rows) {
      assert.equal(entry.auth, 'loopback-internal-proof', `${entry.path} must be loopback-internal-proof`);
      assert.notEqual(entry.csrf, 'origin-check', `${entry.path} is gated by a proof token, never an origin check`);
    }
    // The matrix must not drift from the code: the handler CALLS both gates (a bare import or a
    // prose mention is not enough). Read the whole logical module (entry + its split files), since
    // the handler may sit in any part of it. Comments are stripped first.
    const owner = manifestOwnerIndex();
    const files = logicalEntryFiles(path.join(MEMDA_ROOT, ...route.source), owner);
    const source = stripComments(files.map((file) => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')).join('\n'));
    assert.ok(/isLoopbackRequest\s*\(req\)/.test(source), `${route.source.join('/')} must call isLoopbackRequest(req)`);
    assert.ok(/hasInternalCallerProof\s*\(req/.test(source), `${route.source.join('/')} must call hasInternalCallerProof(req, ...)`);
  });
}

// Every public surface must say WHY it is public.
test('every auth:public entry has a non-empty justification', () => {
  const publics = MATRIX.entries.filter((e) => e.auth === 'public');
  assert.ok(publics.length > 0, 'no public entries found — the matrix no longer describes the public surface');
  for (const entry of publics) {
    assert.equal(typeof entry.justification, 'string', `public entry ${JSON.stringify(entry)} needs a justification string`);
    assert.ok(entry.justification.trim().length > 20, `public entry ${JSON.stringify(entry)} has an empty/too-short justification`);
  }
});

// The outer auth gate's PUBLIC_ROUTES is the live source of truth for what is public; every name
// in it must be represented in the matrix, and the matrix's own `public` set must match.
test('the matrix public set matches http/auth.js PUBLIC_ROUTES', () => {
  const matrixPaths = new Set(matrixHttpEntries().map((e) => e.path));
  for (const route of PUBLIC_ROUTES) {
    assert.ok(matrixPaths.has(route), `PUBLIC_ROUTES name ${route} is missing from security/auth-matrix.json`);
  }
  // The outer public set is honoured, but the matrix records the ENFORCED class: /webhook is
  // webhook-secret, the telemetry family is telemetry-secret, and only health, feedback/submit and
  // telemetry/register are classed `public`.
  const publicPaths = new Set(MATRIX.entries.filter((e) => e.auth === 'public').map((e) => e.path));
  assert.deepEqual([...publicPaths].sort(), [...EXPECTED_PUBLIC].sort(),
    'the matrix public set drifted from the three justified public routes');
  const webhook = MATRIX.entries.find((e) => e.path === api('/webhook'));
  assert.equal(webhook.auth, 'webhook-secret', `${api('/webhook')} must be webhook-secret (fails closed on MEMDA_WEBHOOK_SECRET)`);
  for (const entry of matrixHttpEntries().filter((e) => e.path.startsWith(api('/telemetry/')))) {
    const allowed = entry.path === api('/telemetry/register') ? ['public'] : ['telemetry-secret'];
    assert.ok(allowed.includes(entry.auth),
      `telemetry route ${entry.path} must be ${allowed.join(' or ')}, got ${entry.auth}`);
  }
});

test('counts block matches the entry list', () => {
  assert.equal(MATRIX.counts.http, matrixHttpEntries().length);
  assert.equal(MATRIX.counts.mcp, matrixMcpTools().length);
});
