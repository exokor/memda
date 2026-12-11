'use strict';

// Response-field credential census (layer 1) — CTM.
//
// The auth matrix records who may call a route, not what it RETURNS, so a handler can leak a
// credential in a response body without any authorization check catching it. This census is that
// guard: it AST-walks every HTTP handler source of
// this project, finds every call that writes a JSON response body, collects the property keys of
// the object it writes, and fails on any credential-named key whose value is not provably not a
// credential — unless the site is on the REVIEWED allow-list below with a written reason.
//
// It never executes a handler, binds a port or reads the DB: the only inputs are source TEXT.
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
//     for the setup / providers / auth groups only).
//
// The last test in this file is the ESCAPE CHECK: it scans every other server source of this project
// for a response writer and fails on any that is not in the scanned trees above, so a new directory
// cannot quietly start serving HTTP outside the census.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');
const { loadManifestIndex, readLogicalSource } = require('../../../tools/logical-source.js');
const { responseWriterCalls } = require('./helpers/credential-census-scan.js');

const CTM_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(CTM_ROOT, '../..');

// ---------------------------------------------------------------------------------------------
// Response writers: every project-local call shape that writes a JSON response body.
// ---------------------------------------------------------------------------------------------

const WRITER_HELPERS = [
  // `res.end(JSON.stringify(X))` — the raw shape (lib/api/usage-reporting.js:23, lib/api/setup.js).
  { name: 'res.end(JSON.stringify(…))', definedIn: '(inline)' },
  { name: 'jsonResponse', definedIn: 'api-reviews.js' },
  { name: '_jsonResponse', definedIn: 'api-reviews.js' },
  { name: 'sendJson', definedIn: 'lib/mobile-auth-api.js' },
  { name: 'sendJsonResponse', definedIn: 'lib/restart-outcome-truth.js' },
  { name: '_sendJson', definedIn: 'lib/remote-machine-catalog-forward.js' },
  { name: 'send', definedIn: 'lib/api/usage-reporting.js' },
  { name: '_send', definedIn: 'lib/api/host-stats.js' },
  { name: '_json', definedIn: 'lib/api/session-images.js' },
  { name: 'reply', definedIn: 'lib/api/painted-rows.js' },
  { name: 'respond', definedIn: 'lib/api/session-asks.js' },
  { name: 'respondJson', definedIn: '(local)' },
  { name: 'errorJson', definedIn: '(local)' },
  { name: 'sendError', definedIn: '(local)' },
  { name: 'fail', definedIn: 'lib/api/population.js' },
  { name: 'writeJson', definedIn: 'lib/api/session-asks.js' },
  { name: '_sendRemoteJson', definedIn: 'lib/api/remote-sessions/parts/01-functions.js' },
  { name: 'refuse', definedIn: 'lib/api/population-history.js' },
  { name: '_badRequest', definedIn: 'lib/api/reach.js' },
  { name: '_notFound', definedIn: '(local)' },
  { name: '_fail', definedIn: '(local)' },
];

const WRITER_NAMES = [
  'json', '_json', 'jsonResponse', '_jsonResponse', 'sendJson', 'sendJsonResponse', '_sendJson',
  'respondJson', 'errorJson', 'sendError', 'send', '_send', 'reply', 'respond', 'fail',
  'writeJson', '_sendRemoteJson', 'refuse', '_badRequest', '_notFound', '_fail',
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
  if (node.type === 'Literal') return typeof node.value === 'number';
  if (node.type === 'Identifier') return /^(status|statusCode|code|status_code)$/i.test(node.name);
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
  // A nested value that is an identifier is followed once per name, so an object a helper built
  // and handed back still reads as part of the response body.
  if (node.type === 'Identifier' && state && !state.seen.has(node.name)) {
    state.seen.add(node.name);
    const entry = state.resolve(node.name);
    if (entry) {
      for (const init of entry.initialisers) collectProperties(init, out, prefix, state);
      for (const assignment of entry.assignments) pushAssignment(assignment, out, prefix, state);
    }
  }
}

// One assignment (`X.prop = value`) as a collected property, folding in the object literal an
// object-valued assignment carries.
function pushAssignment(assignment, out, prefix, state) {
  const full = prefix ? `${prefix}.${assignment.property}` : assignment.property;
  out.push({ key: assignment.property, path: full, value: assignment.value });
  collectProperties(assignment.value, out, full, state);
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
  const scopes = new WeakMap();
  const sites = [];
  // Every declaration of a name in the file, and every `X.prop = …` assignment on it: the FALLBACK
  // resolution for a payload identifier whose object is built in a helper the writer call sits
  // outside of.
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
    scopes.set(node, current);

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
      if (payload) sites.push({ node, payload, scope: current, parent });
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
// Layer 1 used to scan only `api-*.js`, `lib/*-api.js`, `lib/api/**` and `server/parts/**`. The
// escape check found ~40 further product files that write a JSON response body (the model-proxy
// face, oauth-proxy.js, the owner-auth runtime, the workers' own HTTP servers, …), so the tree list
// below is now the whole product source. Reading it as one list is the point: a new directory either
// lands inside a scanned tree or fails the escape check.
// ---------------------------------------------------------------------------------------------

const CTM_SOURCE_EXCLUDE_DIRS = new Set([
  'tests', 'tests-integration', 'tests-e2e', 'tests-slow', 'public', 'node_modules', 'docs',
  'scripts', 'vendor', 'eval', 'bench', 'tooling', 'lint',
]);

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

// Every product source file of this project: the whole tree minus CTM_SOURCE_EXCLUDE_DIRS.
function sourceFiles() {
  const files = [];
  for (const entry of fs.readdirSync(CTM_ROOT, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const abs = path.join(CTM_ROOT, entry.name);
    if (entry.isDirectory()) {
      if (CTM_SOURCE_EXCLUDE_DIRS.has(entry.name)) continue;
      walkJs(abs, files);
    } else if (entry.name.endsWith('.js')) {
      files.push(abs);
    }
  }
  return files;
}

const repoRel = (abs) => path.relative(REPO_ROOT, abs).split(path.sep).join('/');

function scopeEntries() {
  // The dispatcher list is the module's own export, never a copy of it; the specifier is spelled
  // in the `path.join(__dirname, …)` form tools/dynamic-require-lint.js counts as a known specifier.
  const { MANUAL_DISPATCHERS } = require(path.join(__dirname, '..', 'lib', 'security', 'manual-dispatch-surface.js'));
  const candidates = new Set(sourceFiles());
  for (const dispatcher of MANUAL_DISPATCHERS) candidates.add(path.join(CTM_ROOT, dispatcher.file));

  const owners = manifestOwnerIndex();
  const entries = new Map();
  for (const abs of [...candidates].sort()) {
    const rel = repoRel(abs);
    const manifest = owners.get(rel);
    // A split module is read as its composed logical source, never through today's part names.
    const entryRel = manifest ? manifest.entry : rel;
    if (entries.has(entryRel)) continue;
    entries.set(entryRel, {
      rel: entryRel,
      projectRel: path.relative(CTM_ROOT, path.join(REPO_ROOT, entryRel)).split(path.sep).join('/'),
      source: manifest ? readLogicalSource(entryRel, { root: REPO_ROOT }) : fs.readFileSync(path.join(REPO_ROOT, entryRel), 'utf8'),
    });
  }
  return [...entries.values()].sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

// Reading ~2 200 product files is not free, and four tests want the same answer: scan once.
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
// each with the reason it is not a credential leak and the exact gate that confines it.
//
// A REAL credential reaching a response is never added here: `lib/api/setup-wizard-handlers.js
// #api_key@apiSetupDetectGeminiCli` is that case and is deliberately absent, so the census stays
// red until the product is fixed.
// ---------------------------------------------------------------------------------------------

const REVIEWED = {
  // The owner's own session row must carry its CSRF token: the token IS the proof that a later
  // request comes from the page that read this session, so the response is the only place it can
  // go. Refused unless `ownerPolicy.isVerifiedOwner(auth)` and sent `NO_STORE`
  // (microsoft-owner-runtime.js:665-675).
  'lib/microsoft-owner-runtime.js#csrfToken@handleOwnerApi':
    'the owner session\'s CSRF token, returned only to the verified owner and NO_STORE (microsoft-owner-runtime.js:665-675); by design it never leaves the browser that received it',
  // A lead-token registration MINTS the token it returns (`tokens.registerLeadToken`, then
  // `sendJson(200, { token: result.token })`) — the caller is the box that just registered, and the
  // proxy is loopback-only with its own per-process admin secret (oauth-proxy.js:217-229).
  'lib/model-proxy/lead-token-admin.js#token@handleLeadTokenRegistration':
    'token minted by this registration call and returned once to the registering box (lead-token-admin.js:63-67); the model-proxy face is loopback-only',
  'oauth-proxy.js#token@_handleAdmin':
    'worker token minted by POST /_admin/tokens for the caller that registered (oauth-proxy.js:389-420), behind x-ctm-proxy-admin == this server\'s own secret (:217-229)',

  // Pool rotation (lib/api/machine-pool.js:546-563). The caller is a pool peer
  // (`_refuseNonPeer` at :556) AND must present the PREVIOUS generation secret (:559): the route
  // exists to hand the current generation to a member that was asleep during the rotation, so it
  // returns a secret the caller's pool already shares. Judgement call — recorded in the results
  // file for the lead to overrule by deleting this row.
  'lib/api/machine-pool.js#token@handleRotationGet':
    'pool rotation handoff: peer bearer AND proof of the previous generation secret; returns the shared pool secret (machine-pool.js:556,559)',
  // Reach links: the attach token is minted here and returned exactly once, to the caller
  // that created the link; the store keeps its sha256 only (reach.js:620-623).
  'lib/api/reach.js#attachToken@handleLinksCreate':
    'reach-link attach token returned only on the creating call (reach.js:620-623); only its sha256 is stored',
  'lib/api/reach.js#attachToken@handleJoin':
    'reach-link attach token returned once to the joining peer (reach.js:698-701); only its sha256 is stored',
  // The `credential` key carries a projection, not a credential: publicCredential()
  // (lib/mobile-auth-api.js:180-190) copies id/rp_id/origin/transports/timestamps and never the
  // public key or any secret.
  'lib/mobile-auth-api.js#credential@finishClaimRecovery':
    'publicCredential() projection (mobile-auth-api.js:180-190): id/rp_id/origin/transports/timestamps only, no key material',
  'lib/mobile-auth-api.js#credential@registerPasskey':
    'publicCredential() projection (mobile-auth-api.js:180-190): id/rp_id/origin/transports/timestamps only, no key material',
  // The pairing capability secret is minted for the caller that opened the pairing request and
  // returned once; the store keeps `request_secret_hash` only (mobile-auth-store.js:114-137).
  'lib/mobile-auth-api.js#secret@createPairingRequest':
    'pairing-request capability secret, returned once to its creator (mobile-auth-api.js:719); store keeps request_secret_hash (mobile-auth-store.js:122)',
  // The desktop-browser owner credential's two once-only hand-offs, both in the doors module the
  // handlers moved to (lib/desktop-pairing-api.js). Same class as `secret@createPairingRequest`
  // above: the value is minted by the call that returns it, and only its sha256 is stored.
  'lib/desktop-pairing-api.js#poll_secret@desktopPairingCreate':
    'desktop-pairing poll secret, handed once to the proven machine that relayed the create and to nobody else (desktop-pairing-api.js:137; store keeps the sha256 only, desktop-pairing.js:250)',
  'lib/desktop-pairing-api.js#token@desktopPairingPoll':
    'desktop-browser raw token, returned exactly once to the proven machine that created the pairing (desktop-pairing-api.js:197; the row keeps the sha256 and the raw value is cleared on first poll, desktop-pairing.js:309-313)',
  // Reverse join: the pairing-request capability secret is minted by the create call and returned
  // exactly once to the PRE-AUTH caller
  // that must hold it to poll; the store keeps `secret_hash` (sha256) only
  // (machine-pairing-requests-store.js:180,195). Same class as `secret@createPairingRequest` above.
  'lib/api/machine-pairing-requests.js#secret@handleCreate':
    'reverse-join pairing capability secret, minted and returned once to the pre-auth caller that must hold it to poll (machine-pairing-requests.js:336); store keeps secret_hash only (machine-pairing-requests-store.js:180)',
  // The "restart when idle" intent's
  // `helper.start_token` is the detached helper's process START TIME, read by
  // @memda/shared/platform/proc-info.js#readProcessStartTimeSync (Linux `/proc/<pid>/stat` field 22 as
  // ticks; macOS `ps -o lstart`). It is a pid-REUSE discriminator — the DELETE handler compares it
  // before it SIGTERMs (restart-intent.js:290-292) — not a secret: it is world-readable on the box and
  // authenticates nothing. The response carries the same intent object the owner banner renders
  // (pid/state/deadline), and every door here is fenced by lib/restart-ledger.js#guardApiRestart. One
  // row per handler that returns that object.
  'lib/api/restart-intent.js#start_token@handlePost':
    'the helper pid\'s process start time (proc-info readProcessStartTimeSync), not a credential: a pid-reuse discriminator, built at restart-intent.js:261',
  'lib/api/restart-intent.js#start_token@handleGet':
    'the same helper process start time returned with the read intent (restart-intent.js:274), not a credential',
  'lib/api/restart-intent.js#start_token@handleDelete':
    'the same helper process start time returned with the cancelled intent (restart-intent.js:304); the DELETE handler compares it before it SIGTERMs (restart-intent.js:290-292)',
};

// NOT an allow-list: a case-(a) finding is never silenced by this map — it only names the route in
// the failure message. It is read only for a finding that is still present, so a fixed site leaves
// a row here inert.
// Route context for a finding that is a real leak, printed beside it while it is open. Empty when none
// is open: the first entry (GET /api/setup/detect-gemini-cli returning a minted Google key) was fixed in
// the same change that added this census -- the key now stays server-side behind the placeholder.
const OPEN_LEAK_NOTES = {};

const reviewKey = (finding) => `${finding.file}#${finding.key}@${finding.fn}`;

// ---------------------------------------------------------------------------------------------
// The escape check: every OTHER server source of this project.
//
// The tree list above is a list of intentions, and a new directory can quietly serve HTTP outside
// it. This pass reads every source file the project has — everything under packages/ctm/
// except tests*/, public/, node_modules/ and docs/ — and fails on any file that writes a JSON
// response body without being either inside a scanned tree or on OUTSIDE_SCANNED. `bin/` is IN this
// scan and in the scanned trees: bin/ctm-pool.js, bin/context-budget.js and
// bin/probe-refusal-scope.js all open an HTTP listener, so bin/ is part of the HTTP surface.
// ---------------------------------------------------------------------------------------------

const ESCAPE_EXCLUDE_DIRS = new Set(['tests', 'tests-integration', 'tests-e2e', 'tests-slow', 'public', 'node_modules', 'docs']);

function escapeSourceFiles() {
  const files = [];
  for (const entry of fs.readdirSync(CTM_ROOT, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const abs = path.join(CTM_ROOT, entry.name);
    if (entry.isDirectory()) {
      if (ESCAPE_EXCLUDE_DIRS.has(entry.name)) continue;
      walkJs(abs, files);
    } else if (entry.name.endsWith('.js')) {
      files.push(abs);
    }
  }
  return files;
}

// The project's own directory name, read from the tree rather than spelled (tools/layout-literal-lint.js
// refuses a test that writes its own layout as a literal).
const PROJECT_PREFIX = `${repoRel(CTM_ROOT)}/`;
const projectRel = (repoRelative) => repoRelative.slice(PROJECT_PREFIX.length);

let escape = null;
// `[{file, writers}]` — every unit outside the scanned trees that writes a response body.
function escapeScan() {
  if (escape) return escape;
  const scannedSet = new Set(scanProject().sources.map((entry) => entry.rel));
  const owners = manifestOwnerIndex();
  const isWriterName = (name) => WRITER_NAME.test(name);
  const outside = new Map();
  for (const abs of escapeSourceFiles()) {
    const rel = repoRel(abs);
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

// ---------------------------------------------------------------------------------------------
// OUTSIDE_SCANNED: a tree the scan above does NOT read, keyed `<projectRel>` for one file or
// `<projectRel>/` for a whole directory, each with the reason it cannot carry a credential-bearing
// response. An entry must be ≥40 characters and name WHY (not just "test"); a stale row fails, like
// REVIEWED. Trees that DO serve HTTP responses belong in CTM_SOURCE_EXCLUDE_DIRS' complement, not
// here — that is what the escape check below enforces.
// ---------------------------------------------------------------------------------------------

const OUTSIDE_SCANNED = {
  'scripts/': 'dev probes and fixture HTTP servers run by hand or by an interactive test, never mounted by the CTM service',
};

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
  assert.ok(result.sources.length > 80, `expected the HTTP handler sources to be enumerated, got ${result.sources.length}`);
  assert.ok(result.writers > 2000, `expected >2000 response writers (this census counted 2280), got ${result.writers}`);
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
    .map((finding) => {
      const note = OPEN_LEAK_NOTES[reviewKey(finding)];
      return `${reviewKey(finding)}:${finding.line} = ${finding.valueText}${note ? ` [${note}]` : ''}`;
    });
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
  const outside = escapeScan().map((entry) => entry.file);
  const stale = Object.keys(OUTSIDE_SCANNED).filter((key) => !outside.some((file) => (key.endsWith('/') ? file.startsWith(key) : file === key)));
  assert.deepEqual(stale, [], `OUTSIDE_SCANNED entries with no outside writer: ${stale.join(' | ')}`);
});

test('every OUTSIDE_SCANNED row says why in ≥40 characters', () => {
  const thin = Object.entries(OUTSIDE_SCANNED).filter(([, reason]) => typeof reason !== 'string' || reason.length < 40)
    .map(([key]) => key);
  assert.deepEqual(thin, [], `OUTSIDE_SCANNED rows whose reason is missing or shorter than 40 characters: ${thin.join(' | ')}`);
});

// ---------------------------------------------------------------------------------------------
// The desktop-browser cookie's lifetime is
// UNCHANGED by the presence work, and the credential survives a restart.
//
// The cookie is the only carrier of a desktop owner credential (never a JSON body — the census above
// pins the response fields). Two facts must hold at the wire and at the store:
//   * `Max-Age=7776000` (90 d) on the descriptor, which is the store's own absolute cap;
//   * a row WRITTEN by one store handle is still admitted by a FRESH handle on the same database —
//     a restart re-opens the file and must not lose the credential.
// The tests live here rather than in a new file because this file owns the response-surface
// invariants for the desktop credential door.
// ---------------------------------------------------------------------------------------------

test('the desktop cookie carries Max-Age=7776000 (90 d) and the store agrees', () => {
  const authStore = require('../lib/mobile-auth-store');
  const { desktopCookie } = require('../lib/desktop-pairing-api');

  assert.equal(authStore.deviceTokenAbsoluteMaxMs(), 7_776_000_000, 'the absolute cap is 90 days in ms');
  assert.equal(Math.floor(authStore.deviceTokenAbsoluteMaxMs() / 1000), 7_776_000);

  const secure = desktopCookie('raw-token', true);
  assert.match(secure, /^ctm_owner_device=raw-token; HttpOnly; Secure; SameSite=Strict; Path=\/; Max-Age=7776000$/);
  const plain = desktopCookie('raw-token', false);
  assert.match(plain, /^ctm_owner_device=raw-token; HttpOnly; SameSite=Strict; Path=\/; Max-Age=7776000$/);
  assert.equal(/Max-Age=\d+/.exec(plain)[0], 'Max-Age=7776000');
});

test('a desktop row written by one handle is admitted by a fresh handle on the same database', () => {
  const authStore = require('../lib/mobile-auth-store');
  const Database = require('better-sqlite3');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-desktop-cookie-'));
  const file = path.join(dir, 'desktop-cookie.sqlite');

  let token;
  try {
    // Handle 1: the pairing session that minted the cookie.
    const first = new Database(file);
    authStore.ensureMobileAuthSchema(first);
    const issued = authStore.createDesktopDeviceToken(first, { label: 'Browser', pairedViaInstanceId: 'hub' });
    token = issued.token;
    assert.ok(authStore.resolveDesktopToken(first, token), 'the minting handle admits it');
    first.close();

    // Handle 2: a fresh handle on the same file — the restart case.
    const second = new Database(file);
    try {
      const row = authStore.resolveDesktopToken(second, token);
      assert.ok(row, 'the credential survives the reopen');
      assert.equal(row.kind, 'desktop-browser');
      assert.equal(row.paired_via_instance_id, 'hub');
      assert.equal(authStore.resolveDeviceToken(second, token, {}).authenticated, false, 'and is still never a phone token');
    } finally {
      second.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
