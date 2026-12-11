'use strict';

// The owner-routing decision, unit half.
//
// Pure by construction: `resolveReviewOwner` reads only the query and headers, so every branch is
// table-driven here with an INJECTED catalog (mirror lookup + machine rows), an injected identity
// (`deps.localInstanceId`) and, in the one test that needs it, an injected machine registry list.
// No server, no port, no DB, no wall clock.
//
//   All six branches, in order, including local-id-wins (a sessionId the local Map holds is
//          LOCAL even when a mirror row would name it) and the loop refusal.
//   `classifyReviewRoute` answers the documented class for all 35 route×method keys and
//          null for an unclassified path.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const route = require('../lib/review-owner-route');
const catalog = require('../lib/remote-machine-catalog');

const LOCAL_ID = 'hub-instance-1';
const BOX_ID = 'box-instance-1';
const BOX_A = 'box-instance-a';
const BOX_B = 'box-instance-b';
const MIRROR_ID = 'm-1';
const LOCAL_SESSION_ID = 'hub-local-1';

const BOX_ROW = Object.freeze({
  instanceId: BOX_ID, displayName: 'Laptop A', url: 'http://127.0.0.1:3999', health: 'reachable', enabled: true,
});
const BOX_A_ROW = Object.freeze({
  instanceId: BOX_A, displayName: 'Box Alpha', url: 'http://127.0.0.1:3998', health: 'reachable', enabled: true,
});
const BOX_B_ROW = Object.freeze({
  instanceId: BOX_B, displayName: 'Laptop', url: 'http://127.0.0.1:3997', health: 'reachable', enabled: true,
});

function mirrorFor(machineInstanceId, machineName = 'Laptop A') {
  return { machineInstanceId, machineName, health: 'reachable', source: 'catalog', at: 0 };
}

/**
 * The injected collaborators. `localSessions` models the catalog's LOCAL-Map-first rule: for those ids
 * `getMirrorSessionMachine` returns null (a local session is never a mirror), whatever the mirror rows say.
 */
function deps({ machines = [BOX_ROW], mirrors = new Map(), localSessions = [] } = {}) {
  const local = new Set(localSessions);
  return {
    localInstanceId: LOCAL_ID,
    catalog: {
      getMirrorSessionMachine: (id) => {
        if (!id || local.has(id)) return null;
        return mirrors.get(id) || null;
      },
      findMachine: (id) => machines.find((m) => m.instanceId === id) || null,
      machineRowForMirror: (mirror) => machines
        .find((m) => m.instanceId === mirror.machineInstanceId && m.enabled !== false && m.url) || null,
    },
  };
}

function reqFor({ method = 'GET', headers = {} } = {}) {
  return { method, headers };
}

function urlFor(path, query = {}) {
  const url = new URL(`http://hub.test${path}`);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return url;
}

// ---------------------------------------------------------------------------------------------
// The six branches, in order
// ---------------------------------------------------------------------------------------------

test('no machine and no session is LOCAL (branch 2/6)', () => {
  assert.deepEqual(route.resolveReviewOwner(reqFor(), urlFor('/api/reviews/document'), deps()), { kind: 'local' });
  // An explicit empty /api/reviews?machine= is the same "this instance" spelling.
  assert.deepEqual(
    route.resolveReviewOwner(reqFor(), urlFor('/api/reviews/document', { machine: '' }), deps()),
    { kind: 'local' },
  );
});

test('machine equal to this instance id is LOCAL, not a remote row (branch 2)', () => {
  assert.deepEqual(
    route.resolveReviewOwner(reqFor(), urlFor('/api/reviews/document', { machine: LOCAL_ID }), deps()),
    { kind: 'local' },
  );
});

test('a registered machine name routes REMOTE via the machine, resolved through the registry row (branch 3)', () => {
  const owner = route.resolveReviewOwner(reqFor(), urlFor('/api/reviews/document', { machine: BOX_ID }), deps());
  assert.equal(owner.kind, 'remote');
  assert.equal(owner.via, 'machine');
  assert.equal(owner.machine, BOX_ROW);
});

test('the machine may ride the x-ctm-machine header instead of the query (branch 3)', () => {
  const owner = route.resolveReviewOwner(
    reqFor({ headers: { 'x-ctm-machine': BOX_ID } }), urlFor('/api/reviews/document'), deps(),
  );
  assert.equal(owner.kind, 'remote');
  assert.equal(owner.via, 'machine');
  assert.equal(owner.machine, BOX_ROW);
});

test('an unregistered machine name is refused 404 machine_unknown (branch 3)', () => {
  assert.deepEqual(
    route.resolveReviewOwner(reqFor(), urlFor('/api/reviews/document', { machine: 'nope-1' }), deps()),
    { kind: 'refuse', status: 404, code: 'machine_unknown', machine: 'nope-1' },
  );
});

test('a mirror sessionId with no machine routes REMOTE via the session (branch 4)', () => {
  const d = deps({ mirrors: new Map([[MIRROR_ID, mirrorFor(BOX_ID)]]) });
  const owner = route.resolveReviewOwner(reqFor(), urlFor('/api/reviews/document', { sessionId: MIRROR_ID }), d);
  assert.equal(owner.kind, 'remote');
  assert.equal(owner.via, 'session');
  assert.equal(owner.machine, BOX_ROW);
  assert.equal(owner.mirror.machineInstanceId, BOX_ID);
});

test('the session id may ride the `session` alias (branch 4)', () => {
  const d = deps({ mirrors: new Map([[MIRROR_ID, mirrorFor(BOX_ID)]]) });
  const owner = route.resolveReviewOwner(reqFor(), urlFor('/api/reviews/document', { session: MIRROR_ID }), d);
  assert.equal(owner.kind, 'remote');
  assert.equal(owner.via, 'session');
});

test('machine == this instance plus a mirror session still routes REMOTE via the session (branches 2 then 4)', () => {
  const d = deps({ mirrors: new Map([[MIRROR_ID, mirrorFor(BOX_ID)]]) });
  const owner = route.resolveReviewOwner(
    reqFor(), urlFor('/api/reviews/document', { machine: LOCAL_ID, sessionId: MIRROR_ID }), d,
  );
  assert.equal(owner.kind, 'remote');
  assert.equal(owner.via, 'session');
  assert.equal(owner.machine, BOX_ROW);
});

test('a mirror whose registry row is unusable is STILL remote (the refusal is the forwarder\'s machine_row_unavailable)', () => {
  // The mirror names a machine that no longer has a row: never a local read.
  const d = deps({ machines: [], mirrors: new Map([[MIRROR_ID, mirrorFor('box-gone')]]) });
  const owner = route.resolveReviewOwner(reqFor(), urlFor('/api/reviews/document', { sessionId: MIRROR_ID }), d);
  assert.equal(owner.kind, 'remote');
  assert.equal(owner.via, 'session');
  assert.equal(owner.machine, null);
  assert.equal(owner.mirror.machineInstanceId, 'box-gone');
});

test('both given and they disagree → 400 review_owner_conflict (branch 5)', () => {
  // BOX_A is registered (else the 404 machine_unknown branch fires first) but the session lives on BOX_B.
  const d = deps({ machines: [BOX_A_ROW, BOX_B_ROW], mirrors: new Map([[MIRROR_ID, mirrorFor(BOX_B)]]) });
  assert.deepEqual(
    route.resolveReviewOwner(
      reqFor(), urlFor('/api/reviews/document', { machine: BOX_A, sessionId: MIRROR_ID }), d,
    ),
    { kind: 'refuse', status: 400, code: 'review_owner_conflict', machine: BOX_A },
  );
  // Ordering: the unknown-machine 404 is decided BEFORE the conflict 400 (step 3 then step 5).
  assert.deepEqual(
    route.resolveReviewOwner(
      reqFor(), urlFor('/api/reviews/document', { machine: 'nope-1', sessionId: MIRROR_ID }), d,
    ),
    { kind: 'refuse', status: 404, code: 'machine_unknown', machine: 'nope-1' },
  );
});

test('both given and they AGREE routes remote via the machine (branches 3/5)', () => {
  const d = deps({ mirrors: new Map([[MIRROR_ID, mirrorFor(BOX_ID)]]) });
  const owner = route.resolveReviewOwner(
    reqFor(), urlFor('/api/reviews/document', { machine: BOX_ID, sessionId: MIRROR_ID }), d,
  );
  assert.equal(owner.kind, 'remote');
  assert.equal(owner.via, 'machine');
  assert.equal(owner.machine, BOX_ROW);
});

test('local-id-wins — a sessionId the local Map holds never resolves to a mirror (branch 6)', () => {
  // The mirror rows DO name it; the catalog's local-first rule is what returns null (injected here).
  const d = deps({
    mirrors: new Map([[LOCAL_SESSION_ID, mirrorFor(BOX_ID)]]),
    localSessions: [LOCAL_SESSION_ID],
  });
  assert.deepEqual(
    route.resolveReviewOwner(reqFor(), urlFor('/api/reviews/document', { sessionId: LOCAL_SESSION_ID }), d),
    { kind: 'local' },
  );
  // …and with a machine naming THIS instance too.
  assert.deepEqual(
    route.resolveReviewOwner(
      reqFor(), urlFor('/api/reviews/document', { machine: LOCAL_ID, sessionId: LOCAL_SESSION_ID }), d,
    ),
    { kind: 'local' },
  );
});

test('local-id-wins is the REAL catalog rule — a local session id beats a localMirror row', () => {
  // The production rule lives in lib/remote-machine-catalog.js: localSession() is consulted FIRST, so a
  // session this instance holds in its own Map is never a mirror even when a forwarded-create row names
  // it (the relay-hijack fix). This asserts the rule the route depends on, with that
  // module's own injected peers and no DB.
  const realDeps = {
    localSession: (id) => (id === LOCAL_SESSION_ID ? { id } : null),
    localMirror: (id) => (id === LOCAL_SESSION_ID ? { machineInstanceId: BOX_ID, at: 1 } : null),
    localInstanceId: () => LOCAL_ID,
  };
  assert.equal(catalog.getMirrorSessionMachine(LOCAL_SESSION_ID, realDeps), null,
    'a local session id resolves to NO mirror, whatever the forwarded-create map says');
});

test('the loop guard refuses a forwarded request naming a third machine (branch 1)', () => {
  const d = { ...deps(), forwardedByOf: (req) => req.headers['x-ctm-forwarded-by'] || '' };
  assert.deepEqual(
    route.resolveReviewOwner(
      reqFor({ headers: { 'x-ctm-forwarded-by': BOX_B, 'x-ctm-machine': BOX_A } }),
      urlFor('/api/reviews/document'),
      d,
    ),
    { kind: 'refuse', status: 400, code: 'machine_forward_loop', machine: BOX_A },
  );
  // The query spelling of the machine is the same refusal.
  assert.deepEqual(
    route.resolveReviewOwner(
      reqFor({ headers: { 'x-ctm-forwarded-by': BOX_B } }),
      urlFor('/api/reviews/document', { machine: BOX_A }),
      d,
    ),
    { kind: 'refuse', status: 400, code: 'machine_forward_loop', machine: BOX_A },
  );
});

test('a forwarded request naming THIS instance (or no machine) is not a loop', () => {
  const d = { ...deps(), forwardedByOf: (req) => req.headers['x-ctm-forwarded-by'] || '' };
  // Naming this instance = "run locally here" (the box's own spelling), never a loop.
  assert.deepEqual(
    route.resolveReviewOwner(
      reqFor({ headers: { 'x-ctm-forwarded-by': BOX_B, 'x-ctm-machine': LOCAL_ID } }),
      urlFor('/api/reviews/document'),
      d,
    ),
    { kind: 'local' },
  );
  // No machine named: a peer's direct request, unchanged by the guard.
  assert.deepEqual(
    route.resolveReviewOwner(
      reqFor({ headers: { 'x-ctm-forwarded-by': BOX_B } }), urlFor('/api/reviews/document'), d,
    ),
    { kind: 'local' },
  );
  // …and a mirror sessionId still wins over the "no machine" case.
  const withMirror = { ...deps({ mirrors: new Map([[MIRROR_ID, mirrorFor(BOX_ID)]]) }), forwardedByOf: () => BOX_B };
  const owner = route.resolveReviewOwner(
    reqFor(), urlFor('/api/reviews/document', { sessionId: MIRROR_ID }), withMirror,
  );
  assert.equal(owner.kind, 'remote');
  assert.equal(owner.via, 'session');
});

// ---------------------------------------------------------------------------------------------
// The closed table classifies all 35 keys, and nothing else
// ---------------------------------------------------------------------------------------------

test('classifyReviewRoute answers the documented class for all 35 route×method keys', () => {
  const SCOPED_RESOURCE = `/api/reviews/file-preview-resource/${'0'.repeat(32)}/style.css`;
  const KEYS = [
    // FORWARD — 30
    ['GET', '/api/reviews/documents'],
    ['GET', '/api/reviews/document'],
    ['POST', '/api/reviews/document-review'],
    ['GET', '/api/reviews/diff'],
    ['POST', '/api/reviews/verify-commits'],
    ['GET', '/api/reviews/diff-stat'],
    ['GET', '/api/reviews/base-info'],
    ['GET', '/api/reviews/file-lines'],
    ['GET', '/api/reviews/file-resolve'],
    ['GET', '/api/reviews/file-raw'],
    ['GET', '/api/reviews/text'],
    ['GET', '/api/reviews/source'],
    ['GET', '/api/reviews/commits'],
    ['GET', '/api/reviews/commit-log'],
    ['GET', '/api/reviews/branch'],
    ['GET', '/api/reviews/tracked-projects'],
    ['GET', '/api/reviews/file'],
    ['PUT', '/api/reviews/file'],
    ['GET', '/api/reviews/tree'],
    ['POST', '/api/reviews'],
    ['GET', '/api/reviews'],
    ['GET', '/api/reviews/7'],
    ['PUT', '/api/reviews/7'],
    ['DELETE', '/api/reviews/7'],
    ['POST', '/api/reviews/7/comments'],
    ['PUT', '/api/review-comments/7'],
    ['DELETE', '/api/review-comments/7'],
    ['GET', '/api/reviews/7/compose'],
    ['POST', '/api/reviews/refresh'],
    // The box-side plan route — forwarded, answered by the machine that owns the doc.
    ['GET', '/api/reviews/file-preview-scope'],
    // HUB-SHELL — 2
    ['GET', '/api/reviews/file-preview'],
    ['GET', '/api/reviews/serve-html'],
    // SCOPE-ROUTED — 1
    ['GET', SCOPED_RESOURCE],
    // REFUSE-REMOTE — 1
    ['POST', '/api/reviews/reveal'],
    // LOCAL-ONLY — 1
    ['POST', '/api/reviews/sources'],
  ];
  assert.equal(KEYS.length, 35, 'the census is 35 route×method keys');
  const expected = {
    ...Object.fromEntries(KEYS.slice(0, 30).map(([m, p]) => [`${m} ${p}`, 'forward'])),
    'GET /api/reviews/file-preview': 'hub-shell',
    'GET /api/reviews/serve-html': 'hub-shell',
    [`GET ${SCOPED_RESOURCE}`]: 'scope-routed',
    'POST /api/reviews/reveal': 'refuse-remote',
    'POST /api/reviews/sources': 'local-only',
  };
  for (const [method, pathname] of KEYS) {
    assert.equal(route.classifyReviewRoute(method, pathname), expected[`${method} ${pathname}`],
      `${method} ${pathname} must classify as documented`);
    // The verb is case-insensitive (the router upper-cases before matching).
    assert.equal(route.classifyReviewRoute(method.toLowerCase(), pathname), expected[`${method} ${pathname}`]);
  }
  // 33 rows cover the 35 keys (two rows cover 2 keys each).
  assert.equal(route.REVIEW_ROUTE_TABLE.length, 33);
  assert.deepEqual(route.REVIEW_RESPONSE_HEADERS, [
    'content-type', 'content-length', 'etag', 'cache-control', 'retry-after', 'x-content-type-options',
    'content-security-policy', 'referrer-policy',
  ]);
});

test('an unclassified review path (or verb) is null, so the local handler runs', () => {
  assert.equal(route.classifyReviewRoute('GET', '/api/reviews/zzz'), null);
  assert.equal(route.classifyReviewRoute('POST', '/api/reviews/documents'), null, 'the wrong verb is not a key');
  assert.equal(route.classifyReviewRoute('GET', '/api/reviews/7/comments'), null, 'comments are POST-only here');
  assert.equal(route.classifyReviewRoute('GET', '/api/review-comments/7'), null, 'comments are PUT/DELETE');
  assert.equal(route.classifyReviewRoute('GET', '/api/reviews/file-preview-resource/not-hex/style.css'), null,
    'a scope id that is not 32 hex is not the resource route');
  assert.equal(route.classifyReviewRoute('GET', '/api/reviews/file-preview-resource/'), null);
  assert.equal(route.classifyReviewRoute('PATCH', '/api/reviews'), null);
  assert.equal(route.classifyReviewRoute('GET', '/api/reviews/document/extra'), null, 'no prefix forwarding');
  assert.equal(route.classifyReviewRoute('GET', ''), null);
  assert.equal(route.classifyReviewRoute('', '/api/reviews/document'), null);
});

// ---------------------------------------------------------------------------------------------
// The registry seam the route reads through the catalog
// ---------------------------------------------------------------------------------------------

test('catalog.findMachine resolves a NAMED instance id from an injected registry list (the row the route forwards to)', () => {
  catalog._resetForTests();
  try {
    const findMachine = catalog.findMachine;
    assert.equal(typeof findMachine, 'function', 'the catalog must export findMachine for the route');
    const registry = { listMachines: () => ({ machines: [BOX_A_ROW, BOX_B_ROW] }) };
    assert.equal(findMachine(BOX_A, { registry }), BOX_A_ROW);
    assert.equal(findMachine(BOX_B, { registry }), BOX_B_ROW);
    assert.equal(findMachine('nope-1', { registry }), null);
    assert.equal(findMachine('', { registry }), null);
  } finally {
    catalog._resetForTests();
  }
});

// ---------------------------------------------------------------------------------------------
// Server census meta-test — folded into this file so the unit tier grows by
// tests, not files (tools/test-file-count-lint.js).
// The census that makes a review route impossible to ship unclassified.
//
// Acorn-walks the ONE dispatch entry point (api-reviews.js) plus the four lib/review-*-api.js
// dispatchers it folds in, and collects every route branch:
//   * `p === '/api/reviews/…' && m === 'GET'`               (and the `url.pathname === …` /
//     `req.method === …` spelling the lib modules use, and the `(a || b) && c` binary pair)
//   * `const xMatch = p.match(/^\/api\/reviews\/…/)` + `if (xMatch && m === 'GET')`
// For each collected branch the class must exist (`classifyReviewRoute(...) !== null`), and every
// REVIEW_ROUTE_TABLE row must be claimed by ≥1 collected branch. The mutation check proves the
// auditor actually detects a missing row — otherwise this file could pass by asserting nothing.
//
// The parser is the dependency the repo already pins (package.json acorn ^8.15.0 / acorn-walk
// ^8.3.4). Units only: no server, no port, no DB, no wall clock.
const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');
const walk = require('acorn-walk');


const PROJECT_ROOT = path.join(__dirname, '..');
// The single review dispatch entry point and the four modules it folds in. A new lib/review-*-api.js
// that registers routes elsewhere must be added here — and the "35 keys" assertion below is what
// makes that failure loud.
const SOURCES = Object.freeze([
  'api-reviews.js',
  'lib/review-sources-api.js',
  'lib/review-tree-api.js',
  'lib/review-documents-api.js',
  'lib/review-file-write-api.js',
]);

const REVIEW_PREFIX = '/api/review';
const CLASSES = new Set(['forward', 'hub-shell', 'scope-routed', 'refuse-remote', 'local-only']);
const PATH_ALIASES = new Set(['p', 'pathname']);
const METHOD_ALIASES = new Set(['m', 'method']);

// ---------------------------------------------------------------------------------------------
// Acorn census
// ---------------------------------------------------------------------------------------------

function memberName(node) {
  if (!node || node.type !== 'MemberExpression') return null;
  const key = node.property && (node.property.name || node.property.value);
  return typeof key === 'string' ? key : null;
}

function stringLiteral(node) {
  return node && node.type === 'Literal' && typeof node.value === 'string' ? node.value : null;
}

/** `url.pathname` (or the `p` alias in api-reviews.js / review-sources-api.js). */
function isPathExpr(node) {
  if (!node) return false;
  if (node.type === 'Identifier') return PATH_ALIASES.has(node.name);
  if (node.type === 'MemberExpression') return memberName(node) === 'pathname';
  return false;
}

/** `req.method` (or the `m` alias). */
function isMethodExpr(node) {
  if (!node) return false;
  if (node.type === 'Identifier') return METHOD_ALIASES.has(node.name);
  if (node.type === 'MemberExpression') return memberName(node) === 'method';
  return false;
}

/** Flatten an `&&`/`||` test into its atoms so `(a || b) && c` yields three. */
function atomsOf(node, out = []) {
  if (!node) return out;
  if (node.type === 'LogicalExpression' && (node.operator === '&&' || node.operator === '||')) {
    atomsOf(node.left, out);
    atomsOf(node.right, out);
    return out;
  }
  out.push(node);
  return out;
}

/** `p.match(/^\/api\/reviews\/(\d+)$/)` → the regex literal node, whatever the receiver alias. */
function matchArgOf(node) {
  if (!node || node.type !== 'CallExpression') return null;
  const callee = node.callee;
  if (!callee || callee.type !== 'MemberExpression' || memberName(callee) !== 'match') return null;
  if (!isPathExpr(callee.object)) return null;
  const arg = node.arguments && node.arguments[0];
  return arg && arg.type === 'Literal' && arg.regex ? arg.regex : null;
}

/**
 * The sample pathname for a route regex. Only the three group shapes the review sources actually use
 * are supported; anything else throws so the census fails loudly instead of silently skipping a route.
 */
function sampleFromPattern(pattern) {
  let out = String(pattern);
  out = out.replace(/^\^/, '').replace(/\$$/, '');
  out = out.replace(/\\\//g, '/');
  out = out.replace(/\(\\d\+\)/g, '7');
  out = out.replace(/\(\[a-f0-9\]\{32\}\)/g, '0'.repeat(32));
  out = out.replace(/\(\.\+\)/g, 'x');
  if (out.includes('(') || out.includes('\\')) {
    throw new Error(`census: cannot build a sample pathname from ${pattern}`);
  }
  return out;
}

/**
 * Every `(method, samplePathname)` route branch declared in `file`, with the line it lives on.
 * @returns {Array<{file:string, line:number, method:string, pathname:string}>}
 */
function censusSource(file) {
  const source = fs.readFileSync(path.join(PROJECT_ROOT, file), 'utf8');
  const ast = acorn.parse(source, { ecmaVersion: 2023, sourceType: 'script', locations: true });

  // Pass 1: `const xMatch = p.match(/^\/api\/reviews\/…/)` → the sample pathname it matches.
  const matchVars = new Map();
  walk.full(ast, (node) => {
    if (node.type !== 'VariableDeclarator') return;
    const pattern = matchArgOf(node.init);
    if (!pattern || !node.id || node.id.type !== 'Identifier') return;
    matchVars.set(node.id.name, sampleFromPattern(pattern.pattern));
  });

  // Pass 2: every guard that pairs a pathname test with a method test.
  const found = [];
  walk.full(ast, (node) => {
    if (node.type !== 'IfStatement') return;
    const atoms = atomsOf(node.test);
    const paths = [];
    let method = null;
    let viaMatchVar = null;
    for (const atom of atoms) {
      const left = stringLiteral(atom.left);
      const right = stringLiteral(atom.right);
      if (atom.type === 'BinaryExpression' && atom.operator === '===') {
        if (isPathExpr(atom.left) && right !== null) paths.push(right);
        else if (isPathExpr(atom.right) && left !== null) paths.push(left);
        else if (isMethodExpr(atom.left) && right !== null) method = right;
        else if (isMethodExpr(atom.right) && left !== null) method = left;
      } else if (atom.type === 'Identifier' && matchVars.has(atom.name)) {
        viaMatchVar = matchVars.get(atom.name);
      }
    }
    if (method === null) return;
    const candidates = viaMatchVar !== null ? [viaMatchVar] : paths;
    for (const pathname of candidates) {
      if (!pathname || typeof pathname !== 'string' || !pathname.startsWith(REVIEW_PREFIX)) continue;
      found.push({ file, line: node.loc.start.line, method: method.toUpperCase(), pathname });
    }
  });
  return found;
}

function census() {
  const perFile = new Map();
  const all = [];
  for (const file of SOURCES) {
    const rows = censusSource(file);
    perFile.set(file, rows);
    all.push(...rows);
  }
  return { perFile, all };
}

/**
 * The 1-based line of the first line in `file` containing `needle`. The census reports
 * `node.loc.start.line`, so a pin on a branch's own text is the same fact read a second way — and it
 * cannot go stale the way a bare literal does when lines move above the branch.
 * @returns {number}
 */
function sourceLineOf(file, needle) {
  const index = fs.readFileSync(path.join(PROJECT_ROOT, file), 'utf8').split('\n')
    .findIndex((line) => line.includes(needle));
  assert.ok(index >= 0, `${file} no longer contains ${JSON.stringify(needle)}`);
  return index + 1;
}

/**
 * The gate itself. A source branch with no class is a silent hub-local read waiting to happen; a table
 * row no source branch claims is a refusal that can never fire.
 *
 * `table` is a parameter (not read from the module) so the mutation check below audits a MUTATED table
 * against the same census — which is the only way to prove the gate would notice a missing row.
 */
function audit(censusRows, table = route.REVIEW_ROUTE_TABLE) {
  const classify = (method, pathname) => {
    const verb = String(method == null ? '' : method).toUpperCase();
    for (const [rowMethod, pattern, cls] of table) if (rowMethod === verb && pattern.test(pathname)) return cls;
    return null;
  };
  const uncoveredInSource = censusRows
    .filter((row) => classify(row.method, row.pathname) === null)
    .map((row) => `${row.method} ${row.pathname} (${row.file}:${row.line})`);
  const unclaimedRows = [];
  const classMismatch = [];
  for (const [method, matcher, cls] of table) {
    const claims = censusRows.filter((row) => row.method === method && matcher.test(row.pathname));
    if (claims.length === 0) {
      unclaimedRows.push(`${method} ${matcher.source}`);
      continue;
    }
    for (const claim of claims) {
      const actual = classify(claim.method, claim.pathname);
      if (actual !== cls) classMismatch.push(`${claim.method} ${claim.pathname} → ${actual}, table says ${cls}`);
    }
  }
  return { uncoveredInSource, unclaimedRows, classMismatch };
}

function keyOf(row) {
  return `${row.method} ${row.pathname}`;
}

// ---------------------------------------------------------------------------------------------
// The census, both directions
// ---------------------------------------------------------------------------------------------

test('every review route branch in api-reviews.js + lib/review-*-api.js carries a class, and every table row is claimed', () => {
  const { perFile, all } = census();
  assert.ok(all.length > 0, 'the census must find route branches at all');
  for (const file of SOURCES) {
    assert.ok(perFile.get(file).length >= 1, `the census found no route branch in ${file} — stale SOURCES list?`);
  }

  const report = audit(all);
  assert.deepEqual(report.uncoveredInSource, [], 'an unclassified review route would fall back to a silent hub-local read');
  assert.deepEqual(report.unclaimedRows, [], 'a table row no source branch claims is dead routing surface');
  assert.deepEqual(report.classMismatch, [], 'the source branch and its table row must agree on the class');

  // No duplicates: one key per route×method.
  const keySet = new Set(all.map(keyOf));
  assert.equal(keySet.size, all.length, 'a route branch is declared twice in the same method');
});

test('the census set is exactly the 35 route×method keys, and the table is 33 rows', () => {
  const { all } = census();
  assert.equal(all.length, 35, 'the census is 35 route×method keys');
  assert.equal(route.REVIEW_ROUTE_TABLE.length, 33, '33 rows cover the 35 keys (two rows cover 2 keys each)');

  for (const [method, matcher, cls] of route.REVIEW_ROUTE_TABLE) {
    assert.match(method, /^(GET|POST|PUT|DELETE)$/, 'a row method is one of the four verbs api-reviews.js dispatches');
    assert.ok(matcher instanceof RegExp);
    assert.ok(matcher.source.startsWith('^\\/api\\/review'), `row ${matcher.source} must be anchored on the review prefix`);
    assert.ok(matcher.source.endsWith('$'), `row ${matcher.source} must be anchored at both ends (no prefix forwarding)`);
    assert.ok(CLASSES.has(cls), `row ${matcher.source} has an unknown class ${cls}`);
  }
});

test('the census covers each route file exactly as expected (the count is the contract)', () => {
  const { perFile } = census();
  const counts = Object.fromEntries([...perFile].map(([file, rows]) => [file, rows.length]));
  assert.deepEqual(counts, {
    'api-reviews.js': 30,
    'lib/review-sources-api.js': 2, // POST refresh, POST sources
    'lib/review-tree-api.js': 1, // GET tree
    'lib/review-documents-api.js': 1, // GET documents
    'lib/review-file-write-api.js': 1, // PUT file
  });
});

test('mutation check: dropping a table row is DETECTED (this is what makes the census a gate)', () => {
  const { all } = census();
  assert.deepEqual(audit(all).uncoveredInSource, []);

  const dropped = route.REVIEW_ROUTE_TABLE.filter(([, matcher]) => matcher.source !== '^\\/api\\/reviews\\/refresh$');
  assert.equal(dropped.length, route.REVIEW_ROUTE_TABLE.length - 1, 'exactly one row is removed');
  const report = audit(all, dropped);
  // The line is derived from the branch's own text rather than pinned as a literal — the census reads the
  // same source, so this stays a real cross-check while the literal cannot rot when lines move above it.
  const refreshLine = sourceLineOf('lib/review-sources-api.js', "p === '/api/reviews/refresh' && m === 'POST'");
  assert.deepEqual(report.uncoveredInSource, [`POST /api/reviews/refresh (lib/review-sources-api.js:${refreshLine})`],
    'the auditor must name the now-unclassified source branch');
  assert.deepEqual(report.unclaimedRows, []);

  // …and the reverse mutation: a table row with no source branch behind it is DETECTED too.
  const invented = Object.freeze([...route.REVIEW_ROUTE_TABLE, ['POST', /^\/api\/reviews\/not-a-route$/, 'forward']]);
  const reverse = audit(all, invented);
  assert.deepEqual(reverse.uncoveredInSource, []);
  assert.deepEqual(reverse.unclaimedRows, ['POST ^\\/api\\/reviews\\/not-a-route$']);
});

test('mutation check: an unclassified branch is DETECTED (a route shipped without a row)', () => {
  const { all } = census();
  const ghost = { file: 'api-reviews.js', line: 1, method: 'POST', pathname: '/api/reviews/brand-new' };
  const report = audit([...all, ghost]);
  assert.deepEqual(report.uncoveredInSource, ['POST /api/reviews/brand-new (api-reviews.js:1)']);
  assert.deepEqual(report.classMismatch, []);
});

// ---------------------------------------------------------------------------------------------
// The hook itself — the census above is only meaningful if the hook runs FIRST
// ---------------------------------------------------------------------------------------------

test('api-reviews.js: the owner hook is the first statement after res._ctmRouteScope, before any local route', () => {
  const source = fs.readFileSync(path.join(PROJECT_ROOT, 'api-reviews.js'), 'utf8');
  const at = (needle) => {
    const index = source.indexOf(needle);
    assert.ok(index >= 0, `api-reviews.js no longer contains ${JSON.stringify(needle)}`);
    return index;
  };
  at("const reviewOwnerRoute = require('./lib/review-owner-route');");
  const handler = at('async function handleReviewApi(');
  const scope = at('res._ctmRouteScope');
  const hook = at('reviewOwnerRoute.maybeForwardReviewRequest(');
  const firstLocalRoute = at('if (await reviewSourcesApi.handleReviewSourcesRoutes(');
  const firstInlineRoute = at("if (p === '/api/reviews/document' && m === 'GET')");

  assert.ok(handler < scope, 'the scope line opens the handler');
  assert.ok(scope < hook, 'the hook comes after the scope tag');
  assert.ok(hook < firstLocalRoute, 'no local dispatcher may run before the owner decision');
  assert.ok(hook < firstInlineRoute, 'no inline local route may run before the owner decision');

  // The hook's line is the only statement between the scope tag and the first local route.
  const between = source.slice(scope, firstLocalRoute);
  assert.equal((between.match(/return true;/g) || []).length, 1,
    'exactly one early return sits between the scope tag and the first local dispatcher');

  // And it is called with the request untouched — no body reader on the local path before it.
  assert.equal(/readBody\(req\)/.test(source.slice(handler, hook)), false,
    'the owner decision must not read the body (query + headers only)');
});
