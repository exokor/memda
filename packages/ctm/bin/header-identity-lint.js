#!/usr/bin/env node
'use strict';

// Header-identity ratchet lint.
//
// ONE rule: the peer identity of a machine-to-machine call is the PROVEN principal from the caller's
// Ed25519 RFC 9421 signature (lib/peer-sign.js `verifyPeerRequest`, surfaced on the auth context as
// `provenInstanceId` / `peerInstanceId`), never a raw `x-ctm-sync-peer` / `x-ctm-peer-id` header the
// caller writes about itself. The ONE place allowed to READ those headers is the auth wall itself
// (lib/auth-context.js), and even there only to record the CLAIMED id for audit and to refuse a claim
// that contradicts the proof (`peer_id_mismatch`). Every other module must read the proven id.
//
// So this lint fails when `x-ctm-sync-peer` / `x-ctm-peer-id` appears in a READ position in any file
// under `lib/**` outside lib/auth-context.js. Baseline 0: a new read outside the owner is a new
// identity decision made from a caller-supplied string.
//
// WHAT COUNTS AS A READ (and what deliberately does not):
//   * READ   `obj['x-ctm-sync-peer']` / `obj?.['x-ctm-peer-id']`  — a computed member access
//   * READ   `headers.get('x-ctm-sync-peer')` / `.has(...)`        — a WHATWG-Headers-style read
//   * READ   `const { 'x-ctm-sync-peer': claimed } = req.headers`  — a destructuring read
//   * WRITE  `{ 'x-ctm-sync-peer': id }`                           — an outbound object-literal KEY
//   * WRITE  `headers['x-ctm-peer-id'] = id`                       — an assignment target
//   * WRITE  `const SYNC_PEER_HEADER = 'x-ctm-sync-peer'`          — a name constant (a declaration,
//                                                                    not a read of a request)
// The write shapes are exactly how a sender names the header it sets (lib/pool-uplink.js,
// lib/remote-machine-create/parts/02-peer-credential.js) and how the outbound signer/plaintext guard
// name it (lib/peer-transport.js, lib/peer-sign.js). None of them decides identity from the header, so
// none is a site. If a genuine third READ appears, the lint fails and the reviewer decides: switch it
// to `req.ctmAuth.provenInstanceId`, or ledger the row (baseline) with its reason.
//
// Failure modes (documented on purpose): a read spelled through a helper that takes the header name as
// a non-literal (a variable holding 'x-ctm-sync-peer') is invisible to the member/get/destructuring
// rules; the helper that OWNS the literal is the site this lint can see. A read through a custom helper
// whose name is not one of HEADERS_READ_METHODS is likewise not a site: in particular
// `lib/peer-sign.js` `_outboundHeaderValue(headers, 'x-ctm-sync-peer')` reads the SENDER'S OWN claim to
// sign it (an outbound read, not an inbound identity decision), so it is deliberately not flagged.
//
// Why an AST scan and not `grep`: the two literals also appear in comments, in the constant that NAMES
// the outbound header (lib/peer-transport.js `SYNC_PEER_HEADER`), in an env help string
// (lib/env-flags.js) and in the outbound object literals senders build (lib/pool-uplink.js,
// lib/remote-machine-create/parts/02-peer-credential.js). A raw text match over `lib/**` therefore
// reports ~11 non-reads across 8 files -- a baseline that grandfathers exactly the code the rule exists
// to allow. Scanning read positions only keeps the baseline at 0, so a NEW read is a hard failure.
//
// CLI: `node bin/header-identity-lint.js [--report] [--write-baseline]`. Exit 0 clean, 1 a new read
// outside the owner (or a stale baseline row), 2 a usage/lint-internal error (nothing was decided).
// Fixtures pass their root to `scan(root)` / `scanSource(source, rel)`; there is no env-var override,
// so this file adds no `process.env` surface for the flag lints to register.

const fs = require('node:fs');
const path = require('node:path');

let acorn = null;
try {
  acorn = require('acorn');
} catch (_ctm) { /* expected: a checkout without the CTM package's dependencies installed; try the root copy */
  try { acorn = require('../../../node_modules/acorn'); } catch (_local) { acorn = null; /* expected: reported below */ }
}
if (!acorn) {
  process.stderr.write('[header-identity-lint] FATAL: acorn is not installed in packages/ctm/node_modules\n');
  process.exit(2);
}

const ROOT = path.resolve(__dirname, '..');
const BASELINE_PATH = path.join(ROOT, 'lint', 'header-identity-baseline.json');
// The ONE owner: the auth wall records the CLAIM and refuses a claim that contradicts the proof.
const OWNER_REL = 'lib/auth-context.js';
// The header names a caller may use to NAME ITSELF (the wrong way) — the identity the audit forbids.
const HEADER_NAMES = Object.freeze(['x-ctm-sync-peer', 'x-ctm-peer-id']);
const READ_ROOTS = Object.freeze(['lib']);
const EXCLUDE = Object.freeze(['node_modules']);
const SOURCE_EXTENSIONS = new Set(['.js', '.cjs', '.mjs']);
// WHATWG-Headers read methods that take the header name as their first argument.
const HEADERS_READ_METHODS = new Set(['get', 'getAll', 'has']);

const posix = (value) => value.split(path.sep).join('/');
const isHeaderName = (value) => typeof value === 'string' && HEADER_NAMES.includes(value.toLowerCase());

function walk(current, files = []) {
  let entries;
  try {
    entries = fs.readdirSync(current, { withFileTypes: true });
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return files; // expected: raced with a concurrent teardown
    throw error;
  }
  for (const entry of entries) {
    if (entry.name === '.git' || EXCLUDE.includes(entry.name)) continue;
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

function literalString(node) {
  return node && node.type === 'Literal' && typeof node.value === 'string' ? node.value : null;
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

function walkAst(node, onNode) {
  if (!node || typeof node.type !== 'string') return;
  onNode(node);
  for (const child of childNodes(node)) walkAst(child, onNode);
}

/** Mark every Property node that sits in an ObjectPattern, so a destructuring key reads as a READ. */
function markPatternProperties(ast) {
  walkAst(ast, (node) => {
    if (node.type === 'ObjectPattern') {
      for (const property of node.properties || []) {
        if (property && (property.type === 'Property' || property.type === 'RestElement')) property.parentPattern = true;
      }
    }
  });
}

/** Mark every computed MemberExpression that is an ASSIGNMENT TARGET, so it is not read as a READ. */
function markWriteTargets(ast) {
  const mark = (node) => { if (node && node.type === 'MemberExpression' && node.computed) node.writeTarget = true; };
  walkAst(ast, (node) => {
    if (node.type === 'AssignmentExpression') mark(node.left);
    else if (node.type === 'UpdateExpression') mark(node.argument);
    else if (node.type === 'UnaryExpression' && node.operator === 'delete') mark(node.argument);
    else if (node.type === 'ForOfStatement' || node.type === 'ForInStatement') mark(node.left);
  });
}

/** Every READ of a peer-identity header in one parsed file. The owner file has none by definition. */
function collectReads(ast, rel) {
  const sites = [];
  const push = (node, name, shape) => sites.push({ rel, line: node.loc ? node.loc.start.line : 0, name, shape });
  walkAst(ast, (node) => {
    if (node.type === 'MemberExpression' && node.computed && node.writeTarget !== true) {
      const name = literalString(node.property);
      if (isHeaderName(name)) push(node, name.toLowerCase(), 'member');
      return;
    }
    if (node.type === 'Property' && node.parentPattern === true) {
      const name = literalString(node.key);
      if (isHeaderName(name)) push(node, name.toLowerCase(), 'destructure');
      return;
    }
    if (node.type === 'CallExpression' && node.callee && node.callee.type === 'MemberExpression'
      && !node.callee.computed && node.callee.property && node.callee.property.name
      && HEADERS_READ_METHODS.has(node.callee.property.name)) {
      const name = literalString(node.arguments && node.arguments[0]);
      if (isHeaderName(name)) push(node, name.toLowerCase(), 'headers-get');
    }
  });
  return sites;
}

/**
 * Every read of a peer-identity header in one source file (owner file => none).
 *
 * @param {string} source the file text
 * @param {string} rel the POSIX path of the file, relative to the project root (for reporting)
 * @returns {{rel:string, line:number, name:string, shape:string}[]}
 */
function scanSource(source, rel = '<fixture>') {
  if (rel === OWNER_REL) return [];
  const ast = parse(source);
  markPatternProperties(ast);
  markWriteTargets(ast);
  return collectReads(ast, rel);
}

/** Every read site under `<lintRoot>/lib/**`, minus the owner (which is never a site). */
function scan(lintRoot = ROOT) {
  const sites = [];
  for (const rel of READ_ROOTS) {
    const dir = path.join(lintRoot, rel);
    if (!fs.existsSync(dir)) continue;
    for (const file of walk(dir)) {
      const fileRel = posix(path.relative(lintRoot, file));
      if (fileRel === OWNER_REL) continue;
      sites.push(...scanSource(fs.readFileSync(file, 'utf8'), fileRel));
    }
  }
  return sites;
}

function readBaseline() {
  try {
    const parsed = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
    if (parsed?.version !== 1 || typeof parsed.files !== 'object' || parsed.files === null) {
      throw new Error(`invalid header-identity baseline: ${BASELINE_PATH}`);
    }
    return parsed;
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return { version: 1, files: {} };
    throw error;
  }
}

function baselineFromScan(sites) {
  const files = {};
  for (const site of sites) {
    if (!files[site.rel]) files[site.rel] = [];
    if (!files[site.rel].includes(site.name)) files[site.rel].push(site.name);
  }
  for (const rel of Object.keys(files)) files[rel].sort();
  return { version: 1, files };
}

function violations(sites, baseline) {
  const failures = [];
  const seen = new Set();
  for (const site of sites) {
    const allowed = new Set(baseline.files[site.rel] || []);
    seen.add(`${site.rel}\t${site.name}`);
    if (!allowed.has(site.name)) {
      failures.push(`${site.rel}:${site.line} read of ${site.name} outside ${OWNER_REL} (${site.shape}); read the PROVEN principal (req.ctmAuth.provenInstanceId / peerInstanceId), or ledger the row with its reason`);
    }
  }
  for (const [rel, names] of Object.entries(baseline.files)) {
    for (const name of names) {
      if (!seen.has(`${rel}\t${name}`)) failures.push(`${rel}: stale baseline row ${name} (no such read site any more)`);
    }
  }
  return failures;
}

function report() {
  const sites = scan();
  process.stdout.write('[header-identity-lint] inventory (owner file excluded)\n');
  if (!sites.length) process.stdout.write('  (no reads outside lib/auth-context.js)\n');
  for (const site of sites) process.stdout.write(`  ${site.rel}:${site.line} ${site.name} (${site.shape})\n`);
  process.stdout.write(`  total: ${sites.length}\n`);
}

function writeBaselineFile() {
  const next = baselineFromScan(scan());
  let existing = { version: 1, files: {} };
  try { existing = readBaseline(); } catch (error) {
    if (!/invalid header-identity baseline/.test(String(error?.message))) throw error;
  }
  const growth = [];
  for (const [rel, names] of Object.entries(next.files)) {
    const prior = new Set(existing.files[rel] || []);
    const added = names.filter((name) => !prior.has(name));
    if (added.length) growth.push(`${rel}: would ADD ${added.join(', ')}`);
  }
  if (growth.length) {
    throw new Error(`baseline update aborted; would grow (baseline unchanged):\n  - ${growth.join('\n  - ')}`);
  }
  fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
  fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(next, null, 2)}\n`);
  process.stdout.write(`[header-identity-lint] wrote ${path.relative(ROOT, BASELINE_PATH)}\n`);
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--report')) { report(); return; }
  if (args.includes('--write-baseline')) { writeBaselineFile(); return; }
  const baseline = readBaseline();
  const failures = violations(scan(), baseline);
  if (failures.length) {
    process.stderr.write('[header-identity-lint] failed\n');
    for (const failure of failures) process.stderr.write(`  - ${failure}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write('[header-identity-lint] ok (0 reads of a peer-identity header outside lib/auth-context.js)\n');
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[header-identity-lint] ${error.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = {
  ROOT,
  BASELINE_PATH,
  OWNER_REL,
  HEADER_NAMES,
  scanSource,
  scan,
  readBaseline,
  baselineFromScan,
  violations,
  main,
};
